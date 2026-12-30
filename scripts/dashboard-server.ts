import express, { type Request, type Response } from "express";
import cors from "cors";
import * as path from "path";
import * as fs from "fs";
import * as os from "os";
import { spawnSync } from "child_process";
import { EventEmitter } from "events";
import * as dotenv from "dotenv";
import {
  generateBrowsePlanWithGemini,
  normalizeUserPrompt,
  polishPromptWithAI,
} from "../src/services/geminiPlanner";
import {
  listScenarios,
  getScenarioDetails,
  saveBrowsePlan,
  deleteScenario,
  setActiveSlug,
  getActiveSlug,
  loadScenarioLabelsMap,
  saveScenarioLabels,
  listAllScenarioLabels,
  isScenarioLocked,
  setScenarioLocked,
} from "../src/services/scenarioManager";
import {
  createScenarioSnapshot,
  listScenarioSnapshots,
  restoreScenarioSnapshot,
  deleteScenarioSnapshot,
} from "../src/services/snapshotManager";
import { recordRunner } from "../src/services/recordRunner";
import { renderRunner } from "../src/services/renderRunner";
import {
  getConfig,
  getSafeConfig,
  updateConfig,
  analyzeProject,
  type AiApiProvider,
  type AiCliProvider,
} from "../src/services/configManager";
import { UNIVERSAL_TUTORIAL_TEMPLATES } from "../src/services/tutorialTemplates";

import {
  findExistingAuthSession,
  isSessionValid,
  launchInteractiveLogin,
  getAuthFilePath,
  ensureSessionForSlug,
  syncAuthSession,
  triggerLoginComplete,
  normalizeTargetUrl,
  tryAutoLoginWithEnv,
} from "../src/services/authManager";
import { actionRecorderService } from "../src/services/actionRecorderService";
import {
  getVideoEditStatus,
  getInsertableSourceInfo,
  cutVideoSegment,
  cutVideoSegments,
  extendVideoSegment,
  insertVideoClip,
  restoreVideoBackup,
  restoreSpecificVideoEdit,
  mergeRenderedVideos,
  stopActiveMerge,
  getActiveMergeStatus,
} from "../src/services/videoEditorService";
import { getStorageStats, optimizeStorage } from "../src/services/storageOptimizerService";
import {
  generateNarrationScript,
  getNarration,
  saveNarrationFile,
  synthesizeNarrationAudioAsync,
} from "../src/services/narrationService";
import {
  extractStyleGuideFromEdits,
  getNarrationStyleGuide,
  saveNarrationStyleGuide,
} from "../src/services/narrationStyleStore";
import { lintNarrationQuality } from "../src/services/narrationQualityLint";
import {
  bakeOpeningSlideIntoRecording,
  ensureRenderedBaseVideo,
  fastApplyNarrationToRenderedMp4,
} from "../src/services/slideVideoComposer";
import {
  getBaseDomainFromHostKey,
  listAllSiteBrands,
  resolveSiteBrandForScenario,
  updateSiteBrandForScenario,
} from "../src/services/siteBrandService";
import { getAiUsageSummary, resetAiUsageStore } from "../src/services/aiUsageTracker";
import { detectAvailableClis, generateAiContent, getGeminiApiKeys } from "../src/services/aiClient";
import {
  ensureDailyModelCatalogRefresh,
  getModelCatalogSummary,
  refreshSingleApiProviderModels,
  triggerDailyRefreshInBackground,
} from "../src/services/modelCatalogService";
import { appUpdateService } from "../src/services/appUpdateService";
import { cliInstallerService } from "../src/services/cliInstallerService";

dotenv.config({ override: true });

const ROOT_DIR = path.resolve(__dirname, "..");
// Injects bundled portable dependencies (Python, FFmpeg, Playwright Chromium) into PATH
try {
  const { setupBundledEnvironment } = require("./bundled-env.cjs");
  setupBundledEnvironment(ROOT_DIR);
} catch {}

const app = express();
const PORT = process.env.DASHBOARD_PORT || 3333;
const DATA_DIR = path.join(ROOT_DIR, "data");
const studioJobBus = new EventEmitter();

function emitStudioJobProgress(
  jobType: "video-cut" | "video-extend" | "video-insert" | "video-restore-edit" | "narration-save" | "video-merge",
  slug: string,
  percent: number,
  stage: string,
  done: boolean = false,
  extra: {
    status?: "running" | "completed" | "stopped" | "failed";
    startTime?: number;
    endTime?: number;
    error?: string;
    mergeMode?: "single" | "chapters";
    slugs?: string[];
    logs?: string[];
    outputSizeBytes?: number;
  } = {}
) {
  studioJobBus.emit("progress", { jobType, slug, percent, stage, done, ...extra });
}

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin || origin === "null" || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) {
        callback(null, true);
      } else {
        callback(new Error(`허용되지 않은 CORS 출처입니다: ${origin}`));
      }
    },
  })
);
app.use(express.json({ limit: "10mb" }));

const SAFE_SLUG_REGEX = /^[a-zA-Z0-9가-힣][a-zA-Z0-9가-힣_-]*$/;
function isValidSlug(raw: unknown): raw is string {
  return typeof raw === "string" && SAFE_SLUG_REGEX.test(raw.trim());
}

app.param("slug", (req: Request, res: Response, next, value: string) => {
  const trimmed = String(value || "").trim();
  if (!isValidSlug(trimmed)) {
    res.status(400).json({ error: `유효하지 않은 시나리오 ID(slug)입니다: '${trimmed}'` });
    return;
  }
  req.params.slug = trimmed;
  next();
});
app.use("/api", (_req: Request, res: Response, next) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  res.setHeader("Pragma", "no-cache");
  next();
});

function getAutoLoginMeta(): { configured: boolean; hosts: string[] } {
  const hosts = String(process.env.AUTO_LOGIN_HOST || "")
    .split(",")
    .map((h) => h.trim())
    .filter(Boolean);
  const configured = Boolean(
    hosts.length > 0 &&
      String(process.env.AUTO_LOGIN_USER || "").trim() &&
      String(process.env.AUTO_LOGIN_PASSWORD || "")
  );
  return { configured, hosts };
}

function getFileMtimeIso(filePath?: string | null): string | null {
  if (!filePath) return null;
  try {
    if (fs.existsSync(filePath)) {
      return fs.statSync(filePath).mtime.toISOString();
    }
  } catch {}
  return null;
}

// 1. Health & Config Status API
app.get("/api/status", (_req: Request, res: Response) => {
  const apiKey = getGeminiApiKeys()[0] || "";
  const config = getConfig();
  const analysis = analyzeProject(config.targetProjectPath);

  const existingAuth = findExistingAuthSession();
  let hasAuth = false;
  if (existingAuth && fs.existsSync(existingAuth)) {
    try {
      const raw = JSON.parse(fs.readFileSync(existingAuth, "utf-8"));
      const cookies = raw.cookies || [];
      hasAuth = cookies.length > 0;
    } catch {
      hasAuth = false;
    }
  }
  const authSessionUpdatedAt = hasAuth ? getFileMtimeIso(existingAuth) : null;
  const autoMeta = getAutoLoginMeta();

  const safeConfig = getSafeConfig();
  res.json({
    geminiApiKeySet: safeConfig.hasGeminiKey,
    geminiApiKeyPreview: safeConfig.geminiApiKeyPreview,
    geminiModel: safeConfig.geminiModel,
    openaiApiKeySet: safeConfig.hasOpenaiKey,
    openaiApiKeyPreview: safeConfig.openaiApiKeyPreview,
    openaiModel: safeConfig.openaiModel,
    anthropicApiKeySet: safeConfig.hasAnthropicKey,
    anthropicApiKeyPreview: safeConfig.anthropicApiKeyPreview,
    anthropicModel: safeConfig.anthropicModel,
    customApiKeySet: safeConfig.hasCustomKey,
    customApiKeyPreview: safeConfig.customApiKeyPreview,
    customBaseUrl: safeConfig.customBaseUrl,
    customModel: safeConfig.customModel,
    aiApiProvider: safeConfig.aiApiProvider,
    aiMode: safeConfig.aiMode,
    aiCliProvider: safeConfig.aiCliProvider,
    aiCliModel: safeConfig.aiCliModel,
    aiCliFallbackProvider: safeConfig.aiCliFallbackProvider,
    aiCliFallbackModel: safeConfig.aiCliFallbackModel,
    availableClis: detectAvailableClis(),
    modelCatalog: getModelCatalogSummary(),
    targetProjectPath: safeConfig.targetProjectPath,
    targetProjectExists: analysis.exists,
    targetBaseUrl: safeConfig.targetBaseUrl,
    hasAuthSession: hasAuth,
    authSessionPath: existingAuth,
    authSessionUpdatedAt,
    autoLoginConfigured: autoMeta.configured,
    autoLoginHosts: autoMeta.hosts,
    activeSlug: getActiveSlug(),
    analysis,
    aiUsage: getAiUsageSummary(),
  });
});

// 1-B. AI Token Usage, Cost & Execution Mode APIs
app.get("/api/ai-usage", (_req: Request, res: Response) => {
  const safeConfig = getSafeConfig();
  res.json({
    ...getAiUsageSummary(),
    aiMode: safeConfig.aiMode,
    aiCliProvider: safeConfig.aiCliProvider,
    aiCliModel: safeConfig.aiCliModel,
    aiCliFallbackProvider: safeConfig.aiCliFallbackProvider,
    aiCliFallbackModel: safeConfig.aiCliFallbackModel,
    aiApiProvider: safeConfig.aiApiProvider || "gemini",
    geminiModel: safeConfig.geminiModel,
    geminiApiKeySet: safeConfig.hasGeminiKey,
    geminiApiKeyPreview: safeConfig.geminiApiKeyPreview,
    openaiModel: safeConfig.openaiModel,
    openaiApiKeySet: safeConfig.hasOpenaiKey,
    openaiApiKeyPreview: safeConfig.openaiApiKeyPreview,
    anthropicModel: safeConfig.anthropicModel,
    anthropicApiKeySet: safeConfig.hasAnthropicKey,
    anthropicApiKeyPreview: safeConfig.anthropicApiKeyPreview,
    customApiKeySet: safeConfig.hasCustomKey,
    customApiKeyPreview: safeConfig.customApiKeyPreview,
    customBaseUrl: safeConfig.customBaseUrl,
    customModel: safeConfig.customModel,
    availableClis: detectAvailableClis(),
    modelCatalog: getModelCatalogSummary(),
  });
});

app.get("/api/ai-models", (_req: Request, res: Response) => {
  triggerDailyRefreshInBackground();
  res.json({
    modelCatalog: getModelCatalogSummary(),
    availableClis: detectAvailableClis(),
  });
});

app.post("/api/ai-models/refresh", async (req: Request, res: Response) => {
  try {
    const { scope, apiProvider, cliProvider } = req.body || {};
    await ensureDailyModelCatalogRefresh({
      force: true,
      scope: scope === "api" || scope === "cli" ? scope : "all",
      apiProviders: apiProvider ? [apiProvider as AiApiProvider] : undefined,
      cliProviders: cliProvider ? [cliProvider as AiCliProvider] : undefined,
    });
    const availableClis = detectAvailableClis(true);
    res.json({
      success: true,
      modelCatalog: getModelCatalogSummary(),
      availableClis,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message || "모델 목록 새로고침 실패" });
  }
});

app.post("/api/ai-api-config", async (req: Request, res: Response) => {
  try {
    const {
      aiApiProvider,
      geminiApiKey,
      geminiModel,
      openaiApiKey,
      openaiModel,
      anthropicApiKey,
      anthropicModel,
      customApiKey,
      customBaseUrl,
      customModel,
    } = req.body || {};

    const updates: any = {};
    if (aiApiProvider) updates.aiApiProvider = aiApiProvider;
    if (geminiApiKey !== undefined) updates.geminiApiKey = geminiApiKey;
    if (geminiModel !== undefined) updates.geminiModel = geminiModel;
    if (openaiApiKey !== undefined) updates.openaiApiKey = openaiApiKey;
    if (openaiModel !== undefined) updates.openaiModel = openaiModel;
    if (anthropicApiKey !== undefined) updates.anthropicApiKey = anthropicApiKey;
    if (anthropicModel !== undefined) updates.anthropicModel = anthropicModel;
    if (customApiKey !== undefined) updates.customApiKey = customApiKey;
    if (customBaseUrl !== undefined) updates.customBaseUrl = customBaseUrl;
    if (customModel !== undefined) updates.customModel = customModel;

    const updated = updateConfig(updates);

    // Refresh model list immediately when an API key or custom base URL is saved/updated
    const shouldRefreshModels = Boolean(
      (geminiApiKey !== undefined && String(geminiApiKey).trim()) ||
      (openaiApiKey !== undefined && String(openaiApiKey).trim()) ||
      (anthropicApiKey !== undefined && String(anthropicApiKey).trim()) ||
      (customApiKey !== undefined && String(customApiKey).trim()) ||
      (customBaseUrl !== undefined && String(customBaseUrl).trim())
    );
    if (shouldRefreshModels) {
      const targetProvider: AiApiProvider = (aiApiProvider || updated.aiApiProvider || "gemini") as AiApiProvider;
      try {
        await refreshSingleApiProviderModels(targetProvider);
      } catch {
        // Non-fatal: keep config saved even if model discovery fails
      }
    }

    const safeConfig = getSafeConfig();
    res.json({
      success: true,
      config: safeConfig,
      modelCatalog: getModelCatalogSummary(),
      availableClis: detectAvailableClis(true),
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post("/api/ai-usage/reset", (_req: Request, res: Response) => {
  res.json(resetAiUsageStore());
});

app.post("/api/ai-mode", (req: Request, res: Response) => {
  try {
    const {
      aiMode,
      aiCliProvider,
      aiCliModel,
      aiCliFallbackProvider,
      aiCliFallbackModel,
      geminiModel,
      aiApiProvider,
    } = req.body || {};
    const updated = updateConfig({
      aiMode,
      aiCliProvider,
      aiCliModel,
      aiCliFallbackProvider,
      aiCliFallbackModel,
      geminiModel,
      aiApiProvider,
    });
    const fbLabel =
      updated.aiMode === "cli" && updated.aiCliFallbackProvider !== "none"
        ? ` · 폴백: ${updated.aiCliFallbackProvider}/${updated.aiCliFallbackModel || "default"}`
        : "";
    console.log(
      `[Dashboard AI Mode] 실행 모드 변경: ${updated.aiMode.toUpperCase()} (${
        updated.aiMode === "cli" ? `${updated.aiCliProvider}/${updated.aiCliModel}${fbLabel}` : `${updated.aiApiProvider || "gemini"}`
      })`
    );
    res.json({
      success: true,
      config: getSafeConfig(),
      availableClis: detectAvailableClis(),
      modelCatalog: getModelCatalogSummary(),
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/ai-mode/test", async (req: Request, res: Response) => {
  try {
    const {
      aiMode,
      aiCliProvider,
      aiCliModel,
      aiApiProvider,
      aiApiKey,
      aiApiModel,
      aiCustomBaseUrl,
    } = req.body || {};

    const envBackup: Array<[string, string | undefined]> = [];
    const setTempEnv = (key: string, val: string) => {
      envBackup.push([key, process.env[key]]);
      process.env[key] = val;
    };

    try {
      if (aiApiKey && typeof aiApiKey === "string" && aiApiKey.trim()) {
        const cleanKey = aiApiKey.trim();
        const prov = aiApiProvider || "gemini";
        if (prov === "openai") setTempEnv("OPENAI_API_KEY", cleanKey);
        else if (prov === "anthropic") setTempEnv("ANTHROPIC_API_KEY", cleanKey);
        else if (prov === "custom") {
          setTempEnv("CUSTOM_API_KEY", cleanKey);
          if (aiCustomBaseUrl) setTempEnv("CUSTOM_BASE_URL", aiCustomBaseUrl.trim());
        } else {
          setTempEnv("GEMINI_API_KEY", cleanKey);
        }
      }

      const startMs = Date.now();
      const result = await generateAiContent({
        feature: "AI 연결 테스트",
        prompt: 'Respond with ONLY this JSON object: {"status":"ok","engine":"ready"}',
        temperature: 0,
        jsonMode: true,
        forceMode: aiMode,
        cliProviderOverride: aiCliProvider,
        cliModelOverride: aiCliModel,
        apiProviderOverride: aiApiProvider,
        apiModelOverride: aiApiModel,
        disableCliFallback: true,
        timeoutMs: 30_000,
      });
      res.json({
        success: true,
        elapsedMs: Date.now() - startMs,
        mode: result.mode,
        modelUsed: result.modelUsed,
        responseText: result.text,
      });
    } finally {
      for (let i = envBackup.length - 1; i >= 0; i--) {
        const [k, prev] = envBackup[i];
        if (prev === undefined) delete process.env[k];
        else process.env[k] = prev;
      }
    }
  } catch (err: any) {
    res.status(500).json({
      success: false,
      error: err.message || "AI 연결 테스트 실패",
    });
  }
});

// Auth Session Management APIs
app.get("/api/auth/status", async (req: Request, res: Response) => {
  try {
    const config = getConfig();
    const rawUrl = String(req.query.url || config.targetBaseUrl || "").trim();
    const autoMeta = getAutoLoginMeta();
    if (!rawUrl) {
      res.json({
        authenticated: false,
        autoRenewed: false,
        autoLoginConfigured: autoMeta.configured,
        updatedAt: null,
        message: "접속 URL이 지정되지 않았습니다.",
      });
      return;
    }
    const url = normalizeTargetUrl(rawUrl);
    const rawSlug = typeof req.query.slug === "string" ? req.query.slug.trim() : "";
    if (rawSlug && !isValidSlug(rawSlug)) {
      res.status(400).json({ error: `유효하지 않은 시나리오 ID(slug)입니다: '${rawSlug}'` });
      return;
    }
    const slug = rawSlug || undefined;
    const noAutoRenew = String(req.query.noAutoRenew || "") === "1" || String(req.query.noAutoRenew || "").toLowerCase() === "true";

    let authPath = findExistingAuthSession(slug);
    let valid = authPath ? await isSessionValid(url, authPath) : false;

    if (!valid && !noAutoRenew) {
      const targetPath = authPath || getAuthFilePath(slug);
      const autoRenewed = await tryAutoLoginWithEnv(url, targetPath);
      if (autoRenewed) {
        authPath = targetPath;
        valid = true;
        res.json({
          authenticated: true,
          autoRenewed: true,
          autoLoginConfigured: autoMeta.configured,
          authPath,
          updatedAt: getFileMtimeIso(authPath),
          message: "자동 로그인(.env)으로 세션이 갱신되었습니다.",
        });
        return;
      }
    }

    if (!authPath) {
      res.json({
        authenticated: false,
        autoRenewed: false,
        autoLoginConfigured: autoMeta.configured,
        updatedAt: null,
        message: "저장된 인증 세션이 없습니다.",
      });
      return;
    }

    res.json({
      authenticated: valid,
      autoRenewed: false,
      autoLoginConfigured: autoMeta.configured,
      authPath,
      updatedAt: getFileMtimeIso(authPath),
      message: valid ? "로그인 세션이 유효합니다." : "로그인 세션이 만료되었습니다.",
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/auth/login", async (req: Request, res: Response) => {
  try {
    const rawUrl = (req.body.url || "").trim();
    const config = getConfig();
    const effectiveRawUrl = rawUrl || config.targetBaseUrl || "";
    if (!effectiveRawUrl) {
      res.status(400).json({ error: "접속 대상 서비스 URL을 먼저 입력하거나 설정해 주세요." });
      return;
    }
    const url = normalizeTargetUrl(effectiveRawUrl);

    // Automatically persist the new targetBaseUrl if changed
    if (rawUrl && url !== config.targetBaseUrl) {
      updateConfig({ targetBaseUrl: url });
      console.log(`[Dashboard Config] 타겟 접속 URL 동기화 및 갱신: ${url}`);
    }

    const rawSlug = req.body.slug;
    if (rawSlug !== undefined && rawSlug !== "" && !isValidSlug(rawSlug)) {
      res.status(400).json({ error: `유효하지 않은 시나리오 ID(slug)입니다: '${rawSlug}'` });
      return;
    }
    const slug = rawSlug ? String(rawSlug).trim() : undefined;
    const targetAuth = getAuthFilePath(slug);

    console.log(`\n======================================================`);
    console.log(`🌐 [로그인 창 실행 요청]`);
    console.log(`   - 접속 URL: ${url}`);
    console.log(`   - 세션 파일: ${targetAuth}`);
    console.log(`======================================================`);

    const success = await launchInteractiveLogin(
      url,
      targetAuth,
      (msg) => console.log(`[Auth Login] ${msg}`),
      { isServer: true }
    );

    res.json({
      success,
      authPath: targetAuth,
      message: success ? "로그인이 성공적으로 완료되었습니다." : "로그인이 완료되지 않았습니다.",
    });
  } catch (err: any) {
    console.error(`[Auth API 오류]`, err);
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/auth/auto-login", async (req: Request, res: Response) => {
  try {
    const rawUrl = String(req.body?.url || "").trim();
    const config = getConfig();
    const effectiveRawUrl = rawUrl || config.targetBaseUrl || "";
    if (!effectiveRawUrl) {
      res.status(400).json({ error: "접속 대상 서비스 URL을 먼저 입력하거나 설정해 주세요." });
      return;
    }
    const url = normalizeTargetUrl(effectiveRawUrl);

    const rawSlug = req.body?.slug;
    if (rawSlug !== undefined && rawSlug !== "" && !isValidSlug(rawSlug)) {
      res.status(400).json({ error: `유효하지 않은 시나리오 ID(slug)입니다: '${rawSlug}'` });
      return;
    }
    const slug = rawSlug ? String(rawSlug).trim() : undefined;
    const autoMeta = getAutoLoginMeta();
    if (!autoMeta.configured) {
      res.status(400).json({
        success: false,
        error: ".env에 AUTO_LOGIN_HOST / AUTO_LOGIN_USER / AUTO_LOGIN_PASSWORD 설정이 없습니다.",
      });
      return;
    }

    const targetAuth = findExistingAuthSession(slug) || getAuthFilePath(slug);
    const success = await tryAutoLoginWithEnv(url, targetAuth);
    const updatedAt = success ? getFileMtimeIso(targetAuth) : null;
    res.json({
      success,
      authPath: targetAuth,
      updatedAt,
      message: success
        ? "자동 로그인(.env)으로 세션이 성공적으로 갱신되었습니다."
        : "자동 로그인 갱신에 실패했습니다. 대상 호스트(.env AUTO_LOGIN_HOST) 또는 계정 정보를 확인해 주세요.",
    });
  } catch (err: any) {
    console.error(`[Auth Auto-Login API 오류]`, err);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post("/api/auth/complete", (_req: Request, res: Response) => {
  const triggered = triggerLoginComplete();
  res.json({ success: triggered, message: triggered ? "로그인 완료 신호가 전송되었습니다." : "대기 중인 로그인 창이 없습니다." });
});

// Dynamic Config Management APIs
app.get("/api/config", (_req: Request, res: Response) => {
  const safeConfig = getSafeConfig();
  const analysis = analyzeProject(safeConfig.targetProjectPath);
  res.json({ config: safeConfig, analysis });
});

app.post("/api/config", (req: Request, res: Response) => {
  try {
    const updated = updateConfig(req.body);
    const safeConfig = getSafeConfig();
    const analysis = analyzeProject(updated.targetProjectPath);
    console.log(`[Dashboard Config] 타겟 설정 변경: ${updated.targetProjectPath || '(Live URL 모드)'} (${updated.targetBaseUrl || 'URL 미설정'})`);
    res.json({ success: true, config: safeConfig, analysis });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/project/validate", (req: Request, res: Response) => {
  const { path: checkPath } = req.body;
  const analysis = analyzeProject(checkPath);
  res.json({ analysis });
});

// Universal Tutorial Scenario Templates API
app.get("/api/templates", (_req: Request, res: Response) => {
  res.json({ templates: UNIVERSAL_TUTORIAL_TEMPLATES });
});

// 2. Scenario List API
app.get("/api/scenarios", (_req: Request, res: Response) => {
  try {
    const list = listScenarios();
    res.json({ scenarios: list, activeSlug: getActiveSlug(), allLabels: listAllScenarioLabels() });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/scenario-labels", (_req: Request, res: Response) => {
  try {
    res.json({
      labelsBySlug: loadScenarioLabelsMap(),
      allLabels: listAllScenarioLabels(),
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/scenarios/:slug/labels", (req: Request, res: Response) => {
  try {
    const slug = String(req.params.slug || "").trim();
    const rawLabels = req.body?.labels;
    if (!Array.isArray(rawLabels)) {
      res.status(400).json({ error: "labels 배열이 필요합니다." });
      return;
    }
    const labels = saveScenarioLabels(slug, rawLabels);
    res.json({
      success: true,
      slug,
      labels,
      allLabels: listAllScenarioLabels(),
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// 3. Scenario Details & Delete API
app.get("/api/scenarios/:slug", (req: Request, res: Response) => {
  try {
    const slug = req.params.slug as string;
    const details = getScenarioDetails(slug);
    res.json({ ...details, videoEditStatus: getVideoEditStatus(slug) });
  } catch (err: any) {
    res.status(404).json({ error: err.message });
  }
});

app.delete("/api/scenarios/:slug", (req: Request, res: Response) => {
  try {
    const slug = (req.params.slug as string || "").trim();
    if (!slug) {
      res.status(400).json({ error: "삭제할 시나리오 ID가 필요합니다." });
      return;
    }
    if (isScenarioLocked(slug)) {
      res.status(423).json({ error: `🔒 '${slug}' 시나리오는 잠금 보호 상태입니다. 먼저 잠금을 해제한 뒤 삭제해주세요.` });
      return;
    }

    const activeRecord = recordRunner.getCurrentTask();
    if (activeRecord && activeRecord.status === "running" && activeRecord.slug === slug) {
      res.status(400).json({ error: `현재 '${slug}' 시나리오가 녹화 실행 중입니다. 먼저 녹화를 중단한 뒤 삭제해주세요.` });
      return;
    }

    // If this scenario is currently rendering or queued in background, cancel its render first
    renderRunner.stopCurrentTask(slug);

    const result = deleteScenario(slug);
    res.json(result);
  } catch (err: any) {
    res.status(400).json({ error: err.message || "시나리오 삭제 실패" });
  }
});

// Scenario Lock & Snapshot Backup/Restore APIs
app.post("/api/scenarios/:slug/lock", (req: Request, res: Response) => {
  try {
    const slug = String(req.params.slug || "").trim();
    if (!isValidSlug(slug)) {
      res.status(400).json({ error: `유효하지 않은 시나리오 ID(slug)입니다: '${slug}'` });
      return;
    }
    const locked = Boolean(req.body?.locked);
    const result = setScenarioLocked(slug, locked);
    res.json(result);
  } catch (err: any) {
    res.status(400).json({ error: err.message || "잠금 상태 변경 실패" });
  }
});

app.get("/api/scenarios/:slug/snapshots", (req: Request, res: Response) => {
  try {
    const slug = String(req.params.slug || "").trim();
    if (!isValidSlug(slug)) {
      res.status(400).json({ error: `유효하지 않은 시나리오 ID(slug)입니다: '${slug}'` });
      return;
    }
    const snapshots = listScenarioSnapshots(slug);
    res.json({ slug, snapshots });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/scenarios/:slug/snapshots/restore", (req: Request, res: Response) => {
  try {
    const slug = String(req.params.slug || "").trim();
    const snapshotId = String(req.body?.snapshotId || "").trim();
    if (!isValidSlug(slug) || !snapshotId) {
      res.status(400).json({ error: "유효한 slug와 snapshotId가 필요합니다." });
      return;
    }
    if (isScenarioLocked(slug)) {
      res.status(423).json({ error: `🔒 '${slug}' 시나리오는 잠금 보호 상태입니다. 복원하려면 먼저 잠금을 해제해주세요.` });
      return;
    }
    const activeRecord = recordRunner.getCurrentTask();
    if (activeRecord && activeRecord.status === "running" && activeRecord.slug === slug) {
      res.status(400).json({ error: `현재 '${slug}' 녹화가 실행 중입니다. 중단 후 복원해주세요.` });
      return;
    }
    renderRunner.stopCurrentTask(slug);
    const result = restoreScenarioSnapshot(slug, snapshotId);
    res.json({ success: true, slug, snapshotId, ...result });
  } catch (err: any) {
    res.status(400).json({ error: err.message || "스냅샷 복원 실패" });
  }
});

app.delete("/api/scenarios/:slug/snapshots/:snapshotId", (req: Request, res: Response) => {
  try {
    const slug = String(req.params.slug || "").trim();
    const snapshotId = String(req.params.snapshotId || "").trim();
    if (!isValidSlug(slug) || !snapshotId) {
      res.status(400).json({ error: "유효한 slug와 snapshotId가 필요합니다." });
      return;
    }
    if (isScenarioLocked(slug)) {
      res.status(423).json({ error: `🔒 '${slug}' 시나리오는 잠금 보호 상태입니다. 스냅샷을 삭제하려면 먼저 잠금을 해제해주세요.` });
      return;
    }
    const ok = deleteScenarioSnapshot(slug, snapshotId);
    res.json({ success: ok });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

let currentAiProgress = "";
const aiProgressListeners = new Set<(msg: string) => void>();

function notifyAiProgress(msg: string) {
  currentAiProgress = msg;
  for (const listener of aiProgressListeners) {
    try {
      listener(msg);
    } catch {}
  }
}

// SSE stream for AI generation progress
app.get("/api/gemini/stream-progress", (req: Request, res: Response) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();

  if (currentAiProgress) {
    res.write(`data: ${JSON.stringify({ progress: currentAiProgress })}\n\n`);
  }

  const listener = (msg: string) => {
    res.write(`data: ${JSON.stringify({ progress: msg })}\n\n`);
  };

  aiProgressListeners.add(listener);
  req.on("close", () => {
    aiProgressListeners.delete(listener);
  });
});

// 3.5 Prompt Polishing & Step-Chain Normalizer API
app.post("/api/ai/polish-prompt", async (req: Request, res: Response) => {
  try {
    const rawPrompt = (req.body.prompt || "").trim();
    if (!rawPrompt) {
      res.status(400).json({ error: "다듬을 시나리오 문장을 입력해주세요." });
      return;
    }
    const result = await polishPromptWithAI(rawPrompt);
    res.json(result);
  } catch (err: any) {
    const fallback = normalizeUserPrompt(req.body.prompt || "");
    res.json(fallback);
  }
});

// 3.6 Way A: Live Eyedropper & Action Demonstration Recorder APIs
app.post("/api/recorder/start", async (req: Request, res: Response) => {
  try {
    const { url, slug } = req.body || {};
    if (slug !== undefined && String(slug).trim() !== "" && !isValidSlug(slug)) {
      res.status(400).json({ error: `유효하지 않은 시나리오 ID(slug)입니다: '${slug}'` });
      return;
    }
    const cleanRecSlug = slug ? String(slug).trim() : "";
    if (cleanRecSlug && isScenarioLocked(cleanRecSlug)) {
      res.status(423).json({ error: `🔒 '${cleanRecSlug}' 시나리오는 잠금 보호 상태입니다. 새 시나리오 ID로 진행하거나 잠금을 해제해주세요.` });
      return;
    }
    const status = await actionRecorderService.startRecordingSession({
      url,
      slug: slug ? String(slug).trim() : undefined,
    });
    res.json({ success: true, status });
  } catch (err: any) {
    console.error("[Recorder Start Error]", err);
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/recorder/status", (_req: Request, res: Response) => {
  res.json(actionRecorderService.getStatus());
});

app.get("/api/recorder/stream", (req: Request, res: Response) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();

  res.write(`data: ${JSON.stringify(actionRecorderService.getStatus())}\n\n`);

  const unsubscribe = actionRecorderService.onStatusChange((status) => {
    res.write(`data: ${JSON.stringify(status)}\n\n`);
  });

  req.on("close", () => {
    unsubscribe();
  });
});

app.post("/api/recorder/stop", async (req: Request, res: Response) => {
  try {
    const { customTitleHint, slug, directingStyle, videoIntent } = req.body || {};
    const targetStopSlug = slug ? String(slug).trim() : "";
    if (targetStopSlug && !isValidSlug(targetStopSlug)) {
      res.status(400).json({ error: `유효하지 않은 시나리오 ID(slug)입니다: '${targetStopSlug}'` });
      return;
    }
    if (targetStopSlug && isScenarioLocked(targetStopSlug)) {
      res.status(423).json({ error: `🔒 '${targetStopSlug}' 시나리오는 잠금 보호 상태라 덮어쓸 수 없습니다. 새 시나리오 ID로 저장해주세요.` });
      return;
    }
    const result = await actionRecorderService.stopAndBuildScenario({ customTitleHint, slug, directingStyle });
    if (result.events && result.events.length > 0 && result.suggestedSlug && result.plan) {
      if (!isValidSlug(result.suggestedSlug)) {
        res.status(400).json({ error: `유효하지 않은 생성 시나리오 ID(slug)입니다: '${result.suggestedSlug}'` });
        return;
      }
      try {
        if (isScenarioLocked(result.suggestedSlug)) {
          res.status(423).json({ error: `🔒 '${result.suggestedSlug}' 시나리오는 잠금 보호 상태입니다.` });
          return;
        }
        createScenarioSnapshot(result.suggestedSlug, "before_eyedropper");
        if (typeof videoIntent === "string" && videoIntent.trim()) {
          result.plan.videoIntent = videoIntent.trim();
        }
        saveBrowsePlan(result.suggestedSlug, result.plan);
        ensureSessionForSlug(result.suggestedSlug);
      } catch (saveErr: any) {
        console.warn("[Recorder Auto-Save Warning]", saveErr.message);
      }
    }
    res.json({ success: true, ...result });
  } catch (err: any) {
    console.error("[Recorder Stop Error]", err);
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/recorder/cancel", async (_req: Request, res: Response) => {
  try {
    await actionRecorderService.stopRecordingSession(false);
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/recorder/undo", (_req: Request, res: Response) => {
  try {
    const result = actionRecorderService.undoLastEvent();
    res.json({ success: true, ...result });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/recorder/events/:seq", (req: Request, res: Response) => {
  const seq = Number(req.params.seq);
  if (!Number.isInteger(seq) || seq <= 0) {
    res.status(400).json({ error: "유효하지 않은 동작 번호(seq)입니다." });
    return;
  }
  try {
    const result = actionRecorderService.removeEventBySeq(seq);
    res.json({ success: true, ...result });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// 4. Gemini AI Plan Generation API (supports dynamic project path, URL overrides, and directing style)
app.post("/api/scenarios/generate", async (req: Request, res: Response) => {
  try {
    const { prompt, slug, moduleHint, targetProjectPath, targetUrl, directingStyle, depth, bypassCache } = req.body;
    if (!prompt) {
      res.status(400).json({ error: "시나리오 설명(prompt)을 입력해주세요." });
      return;
    }
    const preGenSlug = slug ? String(slug).trim() : "";
    if (preGenSlug && !isValidSlug(preGenSlug)) {
      res.status(400).json({ error: `유효하지 않은 시나리오 ID(slug)입니다: '${preGenSlug}'` });
      return;
    }
    if (preGenSlug && isScenarioLocked(preGenSlug)) {
      res.status(423).json({ error: `🔒 '${preGenSlug}' 시나리오는 잠금 보호 상태입니다. 새 시나리오 ID를 입력하거나 잠금을 해제해주세요.` });
      return;
    }
    if (preGenSlug) {
      createScenarioSnapshot(preGenSlug, "before_ai_plan");
    }

    const currentConfig = getConfig();
    const effectivePath = targetProjectPath !== undefined ? targetProjectPath : currentConfig.targetProjectPath;
    const effectiveUrl = targetUrl || currentConfig.targetBaseUrl;

    console.log(`\n[Dashboard API] Generating plan:`);
    console.log(`  - Prompt: "${prompt}"`);
    console.log(`  - Directing Style: ${directingStyle || "standard"}`);
    console.log(`  - Scenario Depth:  ${depth || "standard"}`);
    console.log(`  - Target Path: ${effectivePath || "(None - Live URL Direct Mode)"}`);
    console.log(`  - Target URL:  ${effectiveUrl}`);
    console.log(`  - Bypass Cache: ${!!bypassCache}`);

    notifyAiProgress("🚀 [시작] Gemini 2단계 AI 에이전트 초기화 중...");

    const result = await generateBrowsePlanWithGemini({
      prompt,
      slug,
      moduleHint,
      targetProjectPath: effectivePath,
      targetUrl: effectiveUrl,
      directingStyle,
      depth,
      bypassCache: !!bypassCache,
      onProgress: (msg) => {
        console.log(`[AI Pipeline] ${msg}`);
        notifyAiProgress(msg);
        recordRunner.emit("log", { taskId: "ai-pipeline", line: msg });
      },
    });

    notifyAiProgress("✅ [완료] 브라우징 플랜 및 연출 시퀀스 생성 완료!");
    if (result && result.suggestedSlug) {
      try {
        ensureSessionForSlug(result.suggestedSlug);
      } catch {}
    }
    res.json(result);
  } catch (err: any) {
    console.error("[Dashboard API] Generate error:", err);
    notifyAiProgress(`❌ [오류] 시나리오 생성 실패: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// 5. Save Browse Plan API
app.post("/api/scenarios/save", (req: Request, res: Response) => {
  try {
    const { slug, plan } = req.body;
    if (!slug || !plan) {
      res.status(400).json({ error: "slug와 plan이 모두 필요합니다." });
      return;
    }
    if (!isValidSlug(slug)) {
      res.status(400).json({ error: `유효하지 않은 시나리오 ID(slug)입니다: '${slug}'` });
      return;
    }
    const cleanSlug = slug.trim();
    if (isScenarioLocked(cleanSlug)) {
      res.status(423).json({ error: `🔒 '${cleanSlug}' 시나리오는 잠금 보호 상태입니다. 재녹화하려면 먼저 잠금을 해제해주세요.` });
      return;
    }

    const saved = saveBrowsePlan(cleanSlug, plan);
    if (plan && typeof plan === "object" && "videoIntent" in plan) {
      syncVideoIntentToNarration(cleanSlug, plan.videoIntent ?? "");
    }
    try {
      ensureSessionForSlug(cleanSlug);
    } catch {}
    res.json(saved);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// 6. Record Pipeline Execution API
app.post("/api/scenarios/record", (req: Request, res: Response) => {
  try {
    const { slug, headed, login, generateNarration, generateSlide } = req.body;
    if (!slug) {
      res.status(400).json({ error: "slug가 필요합니다." });
      return;
    }
    if (!isValidSlug(slug)) {
      res.status(400).json({ error: `유효하지 않은 시나리오 ID(slug)입니다: '${slug}'` });
      return;
    }
    const cleanSlug = slug.trim();
    const bpPath = path.join(DATA_DIR, cleanSlug, "browse-plan.json");
    if (!fs.existsSync(bpPath)) {
      res.status(404).json({ error: `'${cleanSlug}' 시나리오의 browse-plan.json 파일이 없습니다. 먼저 플랜을 저장해주세요.` });
      return;
    }
    if (isScenarioLocked(cleanSlug)) {
      res.status(423).json({ error: `🔒 '${cleanSlug}' 시나리오는 잠금 보호 상태입니다. 재녹화하려면 먼저 잠금을 해제해주세요.` });
      return;
    }

    // Ensure session is propagated to the scenario folder before recording starts
    try {
      ensureSessionForSlug(cleanSlug);
    } catch {}

    let effectiveNar = typeof generateNarration === "boolean" ? generateNarration : undefined;
    let effectiveSlide = typeof generateSlide === "boolean" ? generateSlide : undefined;
    if (effectiveNar === undefined || effectiveSlide === undefined) {
      try {
        const bpPath = path.join(DATA_DIR, cleanSlug, "browse-plan.json");
        if (fs.existsSync(bpPath)) {
          const bp = JSON.parse(fs.readFileSync(bpPath, "utf-8"));
          if (effectiveNar === undefined && typeof bp?.recordOptions?.generateNarration === "boolean") {
            effectiveNar = bp.recordOptions.generateNarration;
          }
          if (effectiveSlide === undefined && typeof bp?.recordOptions?.generateSlide === "boolean") {
            effectiveSlide = bp.recordOptions.generateSlide;
          }
        }
      } catch {}
    }

    const task = recordRunner.startRecord(cleanSlug, {
      headed,
      login,
      generateNarration: effectiveNar !== false,
      generateSlide: effectiveSlide !== false,
    });
    res.json({ success: true, task });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// Stop current recording task (isolated from background rendering)
app.post("/api/scenarios/stop", (_req: Request, res: Response) => {
  const recordStopped = recordRunner.stopCurrentTask();
  res.json({ success: recordStopped });
});

// Render Video with Remotion APIs (Scenario-Isolated Background Queue)
app.post("/api/render/start", (req: Request, res: Response) => {
  try {
    const { slug, fps } = req.body || {};
    if (!slug) {
      res.status(400).json({ error: "slug가 필요합니다." });
      return;
    }
    if (!isValidSlug(slug)) {
      res.status(400).json({ error: `유효하지 않은 시나리오 ID(slug)입니다: '${slug}'` });
      return;
    }

    const targetFps: 30 | 60 = Number(fps) === 60 ? 60 : 30;
    const task = renderRunner.startRender(slug.trim(), { fps: targetFps });
    res.json({ success: true, task, queue: renderRunner.getQueue() });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

app.post("/api/render/start-outdated", (req: Request, res: Response) => {
  try {
    const { fps, slugs } = req.body || {};
    const targetFps: 30 | 60 = Number(fps) === 60 ? 60 : 30;
    const all = listScenarios();
    const candidateSlugs = Array.isArray(slugs) && slugs.length > 0
      ? slugs.filter((s: unknown) => isValidSlug(s)).map((s: string) => s.trim())
      : all.filter((s) => s.isOutdatedRender && s.hasVideo && s.hasEditPlan).map((s) => s.slug);

    const queuedTasks = [];
    const errors: Array<{ slug: string; error: string }> = [];
    for (const s of candidateSlugs) {
      try {
        queuedTasks.push(renderRunner.startRender(s, { fps: targetFps }));
      } catch (err: any) {
        errors.push({ slug: s, error: err?.message || String(err) });
      }
    }

    res.json({
      success: true,
      queuedCount: queuedTasks.length,
      tasks: queuedTasks,
      errors,
      task: renderRunner.getCurrentTask(),
      queue: renderRunner.getQueue(),
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message || "구버전 일괄 렌더링 등록 실패" });
  }
});

app.post("/api/render/stop", (req: Request, res: Response) => {
  const { slug } = req.body || {};
  if (slug !== undefined && String(slug).trim() !== "" && !isValidSlug(String(slug).trim())) {
    res.status(400).json({ error: "유효하지 않은 시나리오 slug입니다." });
    return;
  }
  const normalizedSlug = typeof slug === "string" && slug.trim() ? slug.trim() : undefined;
  const stopped = renderRunner.stopCurrentTask(normalizedSlug);
  res.json({
    success: stopped,
    task: renderRunner.getCurrentTask(),
    queue: renderRunner.getQueue(),
  });
});

app.get("/api/render/status", (_req: Request, res: Response) => {
  const task = renderRunner.getCurrentTask();
  const queue = renderRunner.getQueue();
  res.json({ task, queue });
});

app.get("/api/render/info/:slug", (req: Request, res: Response) => {
  const slug = req.params.slug as string;
  const info = renderRunner.getRenderInfo(slug);
  res.json(info);
});

// Get current recording task status
app.get("/api/record/status", (_req: Request, res: Response) => {
  const task = recordRunner.getCurrentTask();
  res.json({ task });
});

// Send Input (Enter / Text) to Record Process
app.post("/api/record/input", (req: Request, res: Response) => {
  try {
    const { input } = req.body || {};
    const success = recordRunner.sendInput(input !== undefined ? input : "\n");
    if (success) {
      res.json({ success: true, message: "입력이 프로세스로 전송되었습니다." });
    } else {
      res.status(400).json({
        success: false,
        error: "현재 실행 중인 녹화 프로세스가 없거나 입력을 받을 수 없는 상태입니다.",
      });
    }
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// SSE Stream for Live Recording & Isolated Background Rendering Events
app.get("/api/record/stream", (req: Request, res: Response) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();

  // Send current recording task snapshot first
  const currentRecordTask = recordRunner.getCurrentTask();
  if (currentRecordTask) {
    res.write(`data: ${JSON.stringify({ type: "snapshot", task: currentRecordTask })}\n\n`);
  }

  // Send current background render snapshot separately
  const currentRenderTask = renderRunner.getCurrentTask();
  const currentRenderQueue = renderRunner.getQueue();
  if (currentRenderTask || currentRenderQueue.length > 0) {
    res.write(
      `data: ${JSON.stringify({
        type: "render-snapshot",
        task: currentRenderTask,
        queue: currentRenderQueue,
      })}\n\n`
    );
  }
  const currentMergeJob = getActiveMergeStatus();
  if (currentMergeJob && currentMergeJob.status === "running") {
    res.write(
      `data: ${JSON.stringify({
        type: "studio-job-progress",
        jobType: "video-merge",
        slug: currentMergeJob.outputSlug,
        percent: currentMergeJob.percent,
        stage: currentMergeJob.stage,
        status: currentMergeJob.status,
        startTime: currentMergeJob.startTime,
        done: false,
      })}\n\n`
    );
  }

  const recordLogHandler = (data: { taskId: string; line: string }) => {
    res.write(`data: ${JSON.stringify({ type: "log", ...data })}\n\n`);
  };

  const recordStatusHandler = (task: any) => {
    res.write(`data: ${JSON.stringify({ type: "status", task })}\n\n`);
  };

  const renderLogHandler = (data: {
    taskId: string;
    slug?: string;
    line: string;
    isProgress?: boolean;
    percent?: number;
    renderedFrames?: number;
    totalFrames?: number;
  }) => {
    if (data.isProgress) {
      res.write(
        `data: ${JSON.stringify({
          type: "render-progress",
          ...data,
          task: renderRunner.getCurrentTask(),
          queue: renderRunner.getQueue(),
        })}\n\n`
      );
    } else {
      res.write(
        `data: ${JSON.stringify({
          type: "render-log",
          ...data,
          task: renderRunner.getCurrentTask(),
          queue: renderRunner.getQueue(),
        })}\n\n`
      );
    }
  };

  const renderStatusHandler = (task: any) => {
    res.write(
      `data: ${JSON.stringify({
        type: "render-status",
        task,
        queue: renderRunner.getQueue(),
      })}\n\n`
    );
  };

  const studioJobProgressHandler = (payload: {
    jobType: string;
    slug: string;
    percent: number;
    stage: string;
    done?: boolean;
    status?: string;
    startTime?: number;
    endTime?: number;
    error?: string;
  }) => {
    res.write(`data: ${JSON.stringify({ type: "studio-job-progress", ...payload })}\n\n`);
  };

  recordRunner.on("log", recordLogHandler);
  recordRunner.on("status", recordStatusHandler);
  renderRunner.on("log", renderLogHandler);
  renderRunner.on("status", renderStatusHandler);
  studioJobBus.on("progress", studioJobProgressHandler);

  req.on("close", () => {
    recordRunner.off("log", recordLogHandler);
    recordRunner.off("status", recordStatusHandler);
    renderRunner.off("log", renderLogHandler);
    renderRunner.off("status", renderStatusHandler);
    studioJobBus.off("progress", studioJobProgressHandler);
  });
});

// 7. Activate Scenario in Root.tsx
app.post("/api/scenarios/activate", (req: Request, res: Response) => {
  try {
    const { slug } = req.body;
    if (!slug || !isValidSlug(slug)) {
      res.status(400).json({ error: "유효한 slug가 필요합니다." });
      return;
    }
    const success = setActiveSlug(slug.trim());
    res.json({ success, activeSlug: getActiveSlug() });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

function streamMp4File(filePath: string, req: Request, res: Response) {
  if (!fs.existsSync(filePath)) {
    res.status(404).send("비디오 파일을 찾을 수 없습니다.");
    return;
  }

  const stat = fs.statSync(filePath);
  const fileSize = stat.size;
  const range = req.headers.range;

  if (range) {
    const parts = range.replace(/bytes=/, "").split("-");
    const start = parseInt(parts[0], 10);
    let end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;
    if (end >= fileSize) end = fileSize - 1;

    if (isNaN(start) || start >= fileSize || start < 0 || end < start) {
      res.writeHead(416, {
        "Content-Range": `bytes */${fileSize}`,
      });
      res.end();
      return;
    }

    const chunksize = end - start + 1;
    const file = fs.createReadStream(filePath, { start, end });
    file.on("error", () => {
      if (!res.headersSent) res.status(404).end();
    });
    const head = {
      "Content-Range": `bytes ${start}-${end}/${fileSize}`,
      "Accept-Ranges": "bytes",
      "Content-Length": chunksize,
      "Content-Type": "video/mp4",
      "Cache-Control": "no-store, no-cache, must-revalidate",
    };
    res.writeHead(206, head);
    file.pipe(res);
  } else {
    const head = {
      "Content-Length": fileSize,
      "Content-Type": "video/mp4",
      "Cache-Control": "no-store, no-cache, must-revalidate",
    };
    res.writeHead(200, head);
    const file = fs.createReadStream(filePath);
    file.on("error", () => {
      if (!res.headersSent) res.status(404).end();
    });
    file.pipe(res);
  }
}

// 8. Stream Raw Recording Video
app.get("/api/video/:slug", (req: Request, res: Response) => {
  const slug = req.params.slug as string;
  const videoPath = path.join(DATA_DIR, slug, "recording.mp4");
  streamMp4File(videoPath, req, res);
});

// 9. Stream Rendered (Final Composed) Video
app.get("/api/rendered-video/:slug", (req: Request, res: Response) => {
  const slug = req.params.slug as string;
  const renderedPath = path.join(ROOT_DIR, "output", `${slug}.mp4`);
  streamMp4File(renderedPath, req, res);
});

// 10. Direct Download Final MP4
app.get("/api/download/:slug", (req: Request, res: Response) => {
  const slug = req.params.slug as string;
  const renderedPath = path.join(ROOT_DIR, "output", `${slug}.mp4`);

  if (!fs.existsSync(renderedPath)) {
    res.status(404).send(`렌더링된 최종 영상 'output/${slug}.mp4'를 찾을 수 없습니다. 먼저 렌더링을 실행해주세요.`);
    return;
  }

  const filename = `${slug}-final.mp4`;
  res.download(renderedPath, filename, (err) => {
    if (err) {
      console.error("다운로드 에러:", err);
      if (!res.headersSent) res.status(500).send("다운로드 중 오류가 발생했습니다.");
    }
  });
});

// 11. AI Narration Script & Edge Neural TTS APIs
app.get("/api/narration/:slug", (req: Request, res: Response) => {
  try {
    const slug = req.params.slug as string;
    const narration = getNarration(slug);
    res.json({ narration });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

function syncVideoIntentToBrowsePlan(slug: string, intent: unknown): void {
  if (typeof intent !== "string") return;
  const bpPath = path.join(DATA_DIR, slug, "browse-plan.json");
  if (!fs.existsSync(bpPath)) return;
  try {
    const bp = JSON.parse(fs.readFileSync(bpPath, "utf-8"));
    const trimmed = intent.trim();
    if (trimmed) {
      bp.videoIntent = trimmed;
    } else {
      delete bp.videoIntent;
    }
    fs.writeFileSync(bpPath, JSON.stringify(bp, null, 2), "utf-8");
  } catch {}
}

function syncVideoIntentToNarration(slug: string, intent: unknown): void {
  if (typeof intent !== "string") return;
  const narPath = path.join(DATA_DIR, slug, "narration.json");
  if (!fs.existsSync(narPath)) return;
  try {
    const nar = JSON.parse(fs.readFileSync(narPath, "utf-8"));
    const trimmed = intent.trim();
    if (trimmed) {
      nar.briefHint = trimmed;
    } else {
      delete nar.briefHint;
    }
    fs.writeFileSync(narPath, JSON.stringify(nar, null, 2), "utf-8");
  } catch {}
}

app.get("/api/narration-style", (_req: Request, res: Response) => {
  try {
    res.json({ success: true, guide: getNarrationStyleGuide() });
  } catch (err: any) {
    res.status(500).json({ error: err.message || "스타일 가이드 조회 실패" });
  }
});

app.put("/api/narration-style", (req: Request, res: Response) => {
  try {
    const guide = saveNarrationStyleGuide(req.body || {});
    res.json({ success: true, guide });
  } catch (err: any) {
    res.status(500).json({ error: err.message || "스타일 가이드 저장 실패" });
  }
});

app.post("/api/narration-style/extract", (_req: Request, res: Response) => {
  try {
    const result = extractStyleGuideFromEdits();
    res.json({ success: true, ...result });
  } catch (err: any) {
    res.status(500).json({ error: err.message || "수정 이력 스타일 추출 실패" });
  }
});

const activeNarrationSaveSlugs = new Set<string>();

app.post("/api/narration/:slug/generate", async (req: Request, res: Response) => {
  const slug = req.params.slug as string;
  let lockAcquired = false;
  try {
    if (isScenarioLocked(slug)) {
      res.status(423).json({
        error: `🔒 '${slug}' 시나리오는 잠금 보호 상태입니다. 대본을 다시 생성하려면 먼저 잠금을 해제해주세요.`,
      });
      return;
    }
    if (activeNarrationSaveSlugs.has(slug)) {
      res.status(409).json({
        error: `'${slug}' 시나리오의 대본/슬라이드 재합성이 이미 진행 중입니다. 완료된 후 다시 시도해 주세요.`,
      });
      return;
    }
    activeNarrationSaveSlugs.add(slug);
    lockAcquired = true;
    const { voice, rate, pitch, style, enabled, showSubtitles, showIntroToc, briefHint } = req.body || {};
    if (typeof briefHint === "string") {
      syncVideoIntentToBrowsePlan(slug, briefHint);
    }
    await ensureRenderedBaseVideo(slug).catch(() => {});
    const narration = await generateNarrationScript(slug, {
      voice,
      rate,
      pitch,
      style,
      enabled,
      showSubtitles,
      showIntroToc,
      briefHint,
      synthesizeAudio: true,
    });
    const fastRender = await fastApplyNarrationToRenderedMp4(slug).catch(() => ({ updated: false }));
    const finalNarration = getNarration(slug) || narration;
    const editPlanPath = path.join(DATA_DIR, slug, "edit-plan.json");
    const momentsPath = path.join(DATA_DIR, slug, "moments.json");
    const editPlan = fs.existsSync(editPlanPath) ? JSON.parse(fs.readFileSync(editPlanPath, "utf-8")) : undefined;
    const moments = fs.existsSync(momentsPath) ? JSON.parse(fs.readFileSync(momentsPath, "utf-8")) : undefined;
    const lintReport = lintNarrationQuality(finalNarration, moments?.metadata?.totalDurationMs);
    res.json({
      success: true,
      narration: finalNarration,
      editPlan,
      moments,
      lintReport,
      renderedVideoUpdated: fastRender.updated,
    });
  } catch (err: any) {
    console.error("[Narration Generate Error]", err);
    res.status(500).json({ error: err.message || "AI 대본 생성 중 오류가 발생했습니다." });
  } finally {
    if (lockAcquired) {
      activeNarrationSaveSlugs.delete(slug);
    }
  }
});

app.post("/api/narration/:slug/save", async (req: Request, res: Response) => {
  const slug = req.params.slug as string;
  const silentProgress = Boolean(req.body?.silentProgress);
  const emitSaveProgress = (percent: number, stage: string, done: boolean = false) => {
    if (!silentProgress) {
      emitStudioJobProgress("narration-save", slug, percent, stage, done);
    }
  };
  let lockAcquired = false;
  try {
    const { narration, synthesize, bakeSlide, skipFastSync } = req.body || {};
    if (!narration) {
      res.status(400).json({ error: "저장할 대본 데이터가 없습니다." });
      return;
    }
    if (isScenarioLocked(slug)) {
      res.status(423).json({
        error: `🔒 '${slug}' 시나리오는 잠금 보호 상태입니다. 대본을 저장/재합성하려면 먼저 잠금을 해제해주세요.`,
      });
      return;
    }
    if (activeNarrationSaveSlugs.has(slug)) {
      res.status(409).json({
        error: `'${slug}' 시나리오의 대본 재합성이 이미 진행 중입니다. 완료된 후 다시 시도해 주세요.`,
      });
      return;
    }
    activeNarrationSaveSlugs.add(slug);
    lockAcquired = true;
    emitSaveProgress(10, "1/4 수정된 대본 저장 중...");
    if (!skipFastSync) {
      await ensureRenderedBaseVideo(slug).catch(() => {});
    }
    const existingDiskNarration = getNarration(slug);
    if (existingDiskNarration) {
      if (existingDiskNarration.introBakedIntoVideo !== undefined) {
        narration.introBakedIntoVideo = existingDiskNarration.introBakedIntoVideo;
      }
      if (existingDiskNarration.bakedIntroDurationMs !== undefined) {
        narration.bakedIntroDurationMs = existingDiskNarration.bakedIntroDurationMs;
      }
      if ((existingDiskNarration as any)._bakedSlideSig !== undefined) {
        (narration as any)._bakedSlideSig = (existingDiskNarration as any)._bakedSlideSig;
      }
    }
    let saved = saveNarrationFile(slug, narration);
    if (typeof narration?.briefHint === "string") {
      syncVideoIntentToBrowsePlan(slug, narration.briefHint);
    }
    if (synthesize !== false) {
      emitSaveProgress(30, "2/4 Edge-TTS 변경 구간 음성 합성 중...");
      saved = (await synthesizeNarrationAudioAsync(slug, saved.voice, saved.rate, saved.pitch)) || saved;
      emitSaveProgress(65, "3/4 오프닝 슬라이드 및 본문 싱크 확인 중...");
      await bakeOpeningSlideIntoRecording(slug, { force: Boolean(bakeSlide) });
      saved = getNarration(slug) || saved;
    } else if (bakeSlide) {
      emitSaveProgress(65, "3/4 오프닝 슬라이드 재합성 중...");
      await bakeOpeningSlideIntoRecording(slug, { force: true });
      saved = getNarration(slug) || saved;
    }
    emitSaveProgress(85, "4/4 최종 MP4 자막·음성 재합성 준비 중...");
    let lastFastPct = 85;
    const fastRender = skipFastSync
      ? { updated: false }
      : await fastApplyNarrationToRenderedMp4(slug, {
          onProgress: (ratio) => {
            const clampedRatio = Math.max(0, Math.min(1, Number(ratio) || 0));
            const p = Math.min(99, Math.max(85, Math.round(85 + clampedRatio * 14)));
            if (p > lastFastPct) {
              lastFastPct = p;
              emitSaveProgress(
                p,
                `4/4 최종 MP4 자막·음성 재합성 중 (${Math.round(clampedRatio * 100)}%)...`
              );
            }
          },
        }).catch(() => ({ updated: false }));
    saved = getNarration(slug) || saved;
    const editPlanPath = path.join(DATA_DIR, slug, "edit-plan.json");
    const momentsPath = path.join(DATA_DIR, slug, "moments.json");
    const editPlan = fs.existsSync(editPlanPath) ? JSON.parse(fs.readFileSync(editPlanPath, "utf-8")) : undefined;
    const moments = fs.existsSync(momentsPath) ? JSON.parse(fs.readFileSync(momentsPath, "utf-8")) : undefined;
    emitSaveProgress(100, "대본 저장 및 재합성 완료!", true);
    res.json({
      success: true,
      narration: saved,
      editPlan,
      moments,
      renderedVideoUpdated: fastRender.updated,
    });
  } catch (err: any) {
    emitSaveProgress(100, "오류로 작업 중단", true);
    console.error("[Narration Save Error]", err);
    res.status(500).json({ error: err.message || "대본 저장 및 음성 합성 중 오류가 발생했습니다." });
  } finally {
    if (lockAcquired) {
      activeNarrationSaveSlugs.delete(slug);
    }
  }
});

app.post("/api/narration/:slug/bake-slide", async (req: Request, res: Response) => {
  const slug = req.params.slug as string;
  let lockAcquired = false;
  try {
    if (isScenarioLocked(slug)) {
      res.status(423).json({
        error: `🔒 '${slug}' 시나리오는 잠금 보호 상태입니다. 오프닝 슬라이드를 재합성하려면 먼저 잠금을 해제해주세요.`,
      });
      return;
    }
    if (activeNarrationSaveSlugs.has(slug)) {
      res.status(409).json({
        error: `'${slug}' 시나리오의 대본/슬라이드 재합성이 이미 진행 중입니다. 완료된 후 다시 시도해 주세요.`,
      });
      return;
    }
    activeNarrationSaveSlugs.add(slug);
    lockAcquired = true;
    const { narration } = req.body || {};
    await ensureRenderedBaseVideo(slug).catch(() => {});
    if (narration) {
      const existingDiskNarration = getNarration(slug);
      if (existingDiskNarration) {
        if (existingDiskNarration.introBakedIntoVideo !== undefined) {
          narration.introBakedIntoVideo = existingDiskNarration.introBakedIntoVideo;
        }
        if (existingDiskNarration.bakedIntroDurationMs !== undefined) {
          narration.bakedIntroDurationMs = existingDiskNarration.bakedIntroDurationMs;
        }
        if ((existingDiskNarration as any)._bakedSlideSig !== undefined) {
          (narration as any)._bakedSlideSig = (existingDiskNarration as any)._bakedSlideSig;
        }
      }
      saveNarrationFile(slug, narration);
    }
    const bakeResult = await bakeOpeningSlideIntoRecording(slug, { force: true });
    const fastRender = await fastApplyNarrationToRenderedMp4(slug).catch(() => ({ updated: false }));
    const updatedNarration = getNarration(slug);
    const editPlanPath = path.join(DATA_DIR, slug, "edit-plan.json");
    const momentsPath = path.join(DATA_DIR, slug, "moments.json");
    const editPlan = fs.existsSync(editPlanPath) ? JSON.parse(fs.readFileSync(editPlanPath, "utf-8")) : undefined;
    const moments = fs.existsSync(momentsPath) ? JSON.parse(fs.readFileSync(momentsPath, "utf-8")) : undefined;
    res.json({
      success: true,
      baked: bakeResult.baked,
      introDurationMs: bakeResult.introDurationMs,
      narration: updatedNarration,
      editPlan,
      moments,
      renderedVideoUpdated: fastRender.updated,
    });
  } catch (err: any) {
    console.error("[Narration Bake Slide Error]", err);
    res.status(500).json({ error: err.message || "오프닝 슬라이드 영상 합성 중 오류가 발생했습니다." });
  } finally {
    if (lockAcquired) {
      activeNarrationSaveSlugs.delete(slug);
    }
  }
});

app.get("/api/narration/audio/:slug/:filename", (req: Request, res: Response) => {
  const slug = req.params.slug as string;
  const filename = path.basename(req.params.filename as string);
  const audioPath = path.join(DATA_DIR, slug, "audio", filename);
  if (!fs.existsSync(audioPath)) {
    res.status(404).send("오디오 파일을 찾을 수 없습니다.");
    return;
  }
  res.setHeader("Content-Type", "audio/mpeg");
  res.setHeader("Cache-Control", "no-store");
  fs.createReadStream(audioPath).pipe(res);
});

// 11-B. Site Brand (Theme Color, Logo, Institution Name, Base-Domain Inheritance) APIs
app.get("/api/site-brands", (_req: Request, res: Response) => {
  try {
    res.json({ brands: listAllSiteBrands() });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/site-brands/:slug", (req: Request, res: Response) => {
  try {
    const slug = req.params.slug as string;
    const brand = resolveSiteBrandForScenario(slug);
    const baseDomain = getBaseDomainFromHostKey(brand.hostKey || brand.originUrl);
    res.json({ brand, baseDomain });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/site-brands/:slug", async (req: Request, res: Response) => {
  try {
    const slug = String(req.params.slug || "").trim();
    const {
      siteName,
      manualBadge,
      primaryColor,
      secondaryColor,
      accentColor,
      propagateToBaseDomain,
      bakeSlide,
    } = req.body || {};

    if (!isValidSlug(slug)) {
      res.status(400).json({ error: "유효하지 않은 시나리오 slug입니다." });
      return;
    }
    if (bakeSlide && isScenarioLocked(slug)) {
      res.status(423).json({ error: `🔒 '${slug}' 시나리오는 잠금 보호 상태입니다. 오프닝 슬라이드를 다시 합성하려면 먼저 잠금을 해제해주세요.` });
      return;
    }

    const updatedBrand = updateSiteBrandForScenario(slug, {
      siteName,
      manualBadge,
      primaryColor,
      secondaryColor,
      accentColor,
      propagateToBaseDomain: propagateToBaseDomain !== false,
    });
    const baseDomain = getBaseDomainFromHostKey(updatedBrand.hostKey || updatedBrand.originUrl);

    let renderedVideoUpdated = false;
    if (bakeSlide) {
      await ensureRenderedBaseVideo(slug).catch(() => {});
      await bakeOpeningSlideIntoRecording(slug, { force: true });
      const fastRender = await fastApplyNarrationToRenderedMp4(slug).catch(() => ({ updated: false }));
      renderedVideoUpdated = Boolean(fastRender.updated);
    }

    const updatedNarration = getNarration(slug);
    const editPlanPath = path.join(DATA_DIR, slug, "edit-plan.json");
    const momentsPath = path.join(DATA_DIR, slug, "moments.json");
    const editPlan = fs.existsSync(editPlanPath) ? JSON.parse(fs.readFileSync(editPlanPath, "utf-8")) : undefined;
    const moments = fs.existsSync(momentsPath) ? JSON.parse(fs.readFileSync(momentsPath, "utf-8")) : undefined;

    res.json({
      success: true,
      brand: updatedBrand,
      baseDomain,
      narration: updatedNarration,
      editPlan,
      moments,
      renderedVideoUpdated,
    });
  } catch (err: any) {
    console.error("[Site Brand Update Error]", err);
    res.status(500).json({ error: err.message || "사이트 브랜드 설정 저장 중 오류가 발생했습니다." });
  }
});

// 11-C. Video Partial Blur & Masking Regions APIs
app.get("/api/scenarios/:slug/blurs", (req: Request, res: Response) => {
  try {
    const slug = req.params.slug as string;
    const editPlanPath = path.join(DATA_DIR, slug, "edit-plan.json");
    if (!fs.existsSync(editPlanPath)) {
      res.json({ blurRegions: [] });
      return;
    }
    const editPlan = JSON.parse(fs.readFileSync(editPlanPath, "utf-8"));
    res.json({ blurRegions: editPlan.blurRegions || [] });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/scenarios/:slug/blurs", (req: Request, res: Response) => {
  try {
    const slug = req.params.slug as string;
    if (isScenarioLocked(slug)) {
      res.status(423).json({ error: `🔒 '${slug}' 시나리오는 잠금 보호 상태입니다. 편집하려면 먼저 잠금을 해제해주세요.` });
      return;
    }
    const { blurRegions, applyRender, fps } = req.body || {};
    if (!Array.isArray(blurRegions)) {
      res.status(400).json({ error: "blurRegions 배열 데이터가 필요합니다." });
      return;
    }
    const editPlanPath = path.join(DATA_DIR, slug, "edit-plan.json");
    if (!fs.existsSync(editPlanPath)) {
      res.status(404).json({ error: `edit-plan.json 을 찾을 수 없습니다 (${slug})` });
      return;
    }
    const editPlan = JSON.parse(fs.readFileSync(editPlanPath, "utf-8"));
    editPlan.blurRegions = blurRegions;
    fs.writeFileSync(editPlanPath, JSON.stringify(editPlan, null, 2), "utf-8");

    const hasOutMp4 = fs.existsSync(path.join(ROOT_DIR, "output", `${slug}.mp4`));
    let renderTask: any = null;
    if (applyRender) {
      const targetFps: 30 | 60 | undefined = Number(fps) === 60 ? 60 : Number(fps) === 30 ? 30 : undefined;
      renderTask = renderRunner.startRender(slug, targetFps ? { fps: targetFps } : undefined);
    }

    const renderInfoAfterSave = renderRunner.getRenderInfo(slug);
    res.json({
      success: true,
      blurRegions: editPlan.blurRegions,
      isOutdatedRender: hasOutMp4 && Boolean(renderInfoAfterSave.isOutdated),
      blurOutdated: Boolean(renderInfoAfterSave.blurOutdated),
      renderStarted: Boolean(renderTask),
      renderTask,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message || "블러 영역 저장 실패" });
  }
});

function inferBlurCategory(item: any): string {
  if (item?.category) return String(item.category);
  const text = `${item?.reason || ""} ${item?.name || ""} ${item?.selector || ""}`;
  if (/password|passwd|pwd|pass|pin|otp|token|비밀번호|인증/i.test(text)) return "credential";
  if (/avatar|profile|portrait|photo|face|사진|아바타/i.test(text)) return "avatar";
  if (/article|mail_view|mail-body|message-body|msg_body|read_cont|view_content|본문|메시지/i.test(text)) return "content";
  if (/person|user_?name|emp_?name|author|sender|recipient|성명|이름|작성자|담당자|결재자|발신자|수신자/i.test(text)) return "person";
  return "contact";
}

async function detectSensitiveBatchWithVisionAi(params: {
  slug: string;
  dirPath: string;
  sec: number;
  visionScope: "all" | "current";
  moments: any[];
  viewportWidth: number;
  viewportHeight: number;
  totalDurationMs: number;
  bakedIntroMs: number;
  categories: string[];
  customKeywords: string[];
}): Promise<any[]> {
  const {
    slug,
    dirPath,
    sec,
    visionScope,
    moments,
    viewportWidth,
    viewportHeight,
    totalDurationMs,
    bakedIntroMs,
    categories,
    customKeywords,
  } = params;
  const mp4Path = path.join(dirPath, "recording.mp4");
  if (!fs.existsSync(mp4Path)) return [];

  let probedDurMs = totalDurationMs;
  if (probedDurMs <= 0) {
    try {
      const pr = spawnSync(
        "ffprobe",
        ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", mp4Path],
        { encoding: "utf-8", windowsHide: true }
      );
      const secVal = parseFloat((pr.stdout || "0").trim());
      if (Number.isFinite(secVal) && secVal > 0) probedDurMs = Math.round(secVal * 1000);
    } catch {}
  }

  // Build scene sample windows across the entire recording (or single frame when current-only)
  interface SceneSample {
    sampleMs: number;
    startMs: number;
    endMs: number;
  }
  const scenes: SceneSample[] = [];
  if (visionScope === "current" || probedDurMs <= 0) {
    const tMs = Math.max(0, Math.round((Number(sec) || 0) * 1000));
    scenes.push({
      sampleMs: tMs,
      startMs: Math.max(0, tMs - 1200),
      endMs: probedDurMs > 0 ? Math.min(probedDurMs, tMs + 3200) : tMs + 3200,
    });
  } else {
    const minStartMs = Math.min(Math.max(0, bakedIntroMs > 400 ? bakedIntroMs + 350 : 200), Math.max(200, probedDurMs - 500));
    const candidateMs: number[] = [minStartMs];
    const interactiveMoments = Array.isArray(moments)
      ? moments.filter((m) => m && m.timestamp > minStartMs && m.type !== "wait")
      : [];
    for (const m of interactiveMoments) {
      const ts = Math.min(Math.max(minStartMs, Number(m.timestamp || 0) + 350), Math.max(minStartMs, probedDurMs - 300));
      if (ts - candidateMs[candidateMs.length - 1] >= 2500) {
        candidateMs.push(ts);
      }
      if (candidateMs.length >= 8) break;
    }
    if (candidateMs.length < 4 && probedDurMs - minStartMs > 4000) {
      const step = Math.round((probedDurMs - minStartMs) / 5);
      for (let t = minStartMs + step; t < probedDurMs - 400 && candidateMs.length < 6; t += step) {
        if (!candidateMs.some((c) => Math.abs(c - t) < 1800)) {
          candidateMs.push(t);
        }
      }
      candidateMs.sort((a, b) => a - b);
    }

    for (let i = 0; i < candidateMs.length; i++) {
      const startMs = candidateMs[i];
      const endMs = i < candidateMs.length - 1 ? candidateMs[i + 1] : probedDurMs;
      scenes.push({
        sampleMs: startMs,
        startMs: Math.max(0, startMs - 200),
        endMs: Math.max(startMs + 800, endMs),
      });
    }
  }

  const catLabels: Record<string, string> = {
    credential: "credentials/passwords/pins/keys",
    contact: "email addresses, phone numbers, national/resident IDs, bank card/account numbers",
    person: "human personal names, author/sender/recipient/assignee/user full names (NEVER blur generic UI menus, folder names, or system titles)",
    avatar: "human face photos, profile avatars, portrait thumbnails (NEVER blur site brand logos or generic UI icons)",
    content: "private message/document/mail body content blocks",
    custom: "user-specified protected terms",
  };
  const requestedDesc = categories
    .filter((c) => catLabels[c])
    .map((c) => `- ${c}: ${catLabels[c]}`)
    .join("\n");
  const kwLine =
    customKeywords.length > 0
      ? `\nAlso detect any visible occurrence of these user-specified protected keywords: ${customKeywords.join(", ")}.`
      : "";

  const prompt = `Analyze this screenshot (${viewportWidth}x${viewportHeight} viewport) of ANY web application and identify ONLY visible regions containing sensitive/personal information requested below:
${requestedDesc || Object.values(catLabels).join("\n")}${kwLine}

Return strictly valid JSON array:
[
  {
    "name": "short descriptive Korean label (e.g., 발신자 성명, 프로필 사진, 연락처)",
    "category": "credential|contact|person|avatar|content|custom",
    "reason": "short Korean reason tag",
    "x": 0,
    "y": 0,
    "width": 100,
    "height": 30
  }
]
Rules:
- Coordinates x, y, width, height MUST be integers in the ${viewportWidth}x${viewportHeight} pixel coordinate space (top-left origin).
- Keep boxes tight around the sensitive content only. Never invent boxes if none exist (return []).`;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `sd-blur-batch-${slug}-`));
  const rawDetections: any[] = [];

  try {
    const BATCH_CONCURRENCY = 3;
    for (let i = 0; i < scenes.length; i += BATCH_CONCURRENCY) {
      const slice = scenes.slice(i, i + BATCH_CONCURRENCY);
      const batchResults = await Promise.all(
        slice.map(async (sc, offset) => {
          const sceneIdx = i + offset;
          const pngPath = path.join(tmpDir, `scene_${sceneIdx + 1}.png`);
          const targetSec = (sc.sampleMs / 1000).toFixed(2);
          const ff = spawnSync(
            "ffmpeg",
            ["-y", "-v", "error", "-ss", targetSec, "-i", mp4Path, "-vframes", "1", "-q:v", "2", pngPath],
            { encoding: "utf-8", windowsHide: true }
          );
          if (ff.status !== 0 || !fs.existsSync(pngPath)) return [];
          const base64 = fs.readFileSync(pngPath).toString("base64");
          try {
            const aiRes = await generateAiContent({
              feature: "blur-vision-detect",
              slug,
              prompt,
              imagesBase64: [{ mimeType: "image/png", data: base64 }],
              jsonMode: true,
              temperature: 0.1,
              timeoutMs: 60_000,
            });
            const parsed = JSON.parse(aiRes.text);
            const items = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.regions) ? parsed.regions : [];
            return items
              .filter((it: any) => Number(it?.width) >= 12 && Number(it?.height) >= 8)
              .map((it: any) => ({
                name: String(it.name || "AI 감지 민감영역"),
                category: inferBlurCategory(it),
                reason: String(it.reason || "AI 화면감지"),
                x: Math.max(0, Math.round(Number(it.x) || 0)),
                y: Math.max(0, Math.round(Number(it.y) || 0)),
                width: Math.min(viewportWidth, Math.round(Number(it.width) || 40)),
                height: Math.min(viewportHeight, Math.round(Number(it.height) || 24)),
                startMs: sc.startMs,
                endMs: sc.endMs,
              }));
          } catch {
            return [];
          }
        })
      );
      for (const items of batchResults) rawDetections.push(...items);
    }

    // Merge identical or nearby boxes spanning adjacent scenes into continuous regions (preserving keyframes if shifted)
    rawDetections.sort((a, b) => a.startMs - b.startMs);
    const merged: any[] = [];
    for (const det of rawDetections) {
      const match = merged.find(
        (m) =>
          m.category === det.category &&
          det.startMs <= m.endMs + 1200 &&
          Math.hypot(m.lastX - det.x, m.lastY - det.y) <= 32 &&
          Math.abs(m.lastW - det.width) <= 32 &&
          Math.abs(m.lastH - det.height) <= 32
      );
      if (match) {
        match.endMs = Math.max(match.endMs, det.endMs);
        if (Math.hypot(match.lastX - det.x, match.lastY - det.y) >= 4) {
          match.keyframes.push({ ms: det.startMs, x: det.x, y: det.y, width: det.width, height: det.height, visible: true });
        }
        match.lastX = det.x;
        match.lastY = det.y;
        match.lastW = det.width;
        match.lastH = det.height;
      } else {
        merged.push({
          ...det,
          lastX: det.x,
          lastY: det.y,
          lastW: det.width,
          lastH: det.height,
          keyframes: [{ ms: det.startMs, x: det.x, y: det.y, width: det.width, height: det.height, visible: true }],
        });
      }
    }

    return merged.map((m, idx) => ({
      id: `vision-${Date.now()}-${idx + 1}`,
      name: `${m.name} [AI ${scenes.length}장면 일괄감지]`,
      category: m.category,
      selector: "",
      x: m.x,
      y: m.y,
      width: m.width,
      height: m.height,
      startMs: m.startMs,
      endMs: m.endMs,
      keyframes: m.keyframes.length >= 2 ? m.keyframes : undefined,
      blurRadius: 16,
      style: "blur",
      label: m.reason ? `PROTECTED (${m.reason})` : "PROTECTED (AI)",
      reason: m.reason,
      source: "vision-ai",
    }));
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
}

async function handleSuggestScenarioBlurs(req: Request, res: Response) {
  try {
    const slug = req.params.slug as string;
    const dirPath = path.join(DATA_DIR, slug);
    const browsePlanPath = path.join(dirPath, "browse-plan.json");
    const momentsPath = path.join(dirPath, "moments.json");
    const narrationPath = path.join(dirPath, "narration.json");
    const body = req.body || {};
    const requestedCats: string[] = Array.isArray(body.categories) && body.categories.length > 0
      ? body.categories.map(String)
      : ["credential", "contact", "person", "avatar", "content", "custom"];
    const customKeywords: string[] = Array.isArray(body.customKeywords)
      ? body.customKeywords.map((s: any) => String(s).trim()).filter(Boolean)
      : typeof body.customKeywords === "string"
      ? body.customKeywords.split(",").map((s: string) => s.trim()).filter(Boolean)
      : [];
    const useVisionAi = Boolean(body.useVisionAi);
    const visionScope: "all" | "current" = body.visionScope === "current" ? "current" : "all";
    const scanFrameAtSec = Number.isFinite(Number(body.scanFrameAtSec)) ? Number(body.scanFrameAtSec) : 0;

    let suggestions: any[] = [];
    let actions: any[] = [];
    let moments: any[] = [];
    let sensitiveElementsFromMoments: any[] = [];
    let totalDurationMs = 0;
    let viewportWidth = 1920;
    let viewportHeight = 1080;
    let bakedIntroMs = 0;

    if (fs.existsSync(momentsPath)) {
      try {
        const rawMoments = JSON.parse(fs.readFileSync(momentsPath, "utf-8"));
        moments = rawMoments.moments || [];
        sensitiveElementsFromMoments = rawMoments.sensitiveElements || [];
        totalDurationMs = rawMoments.metadata?.totalDurationMs || 0;
        if (rawMoments.metadata?.viewportWidth) viewportWidth = Number(rawMoments.metadata.viewportWidth);
        if (rawMoments.metadata?.viewportHeight) viewportHeight = Number(rawMoments.metadata.viewportHeight);
      } catch {}
    }
    if (fs.existsSync(narrationPath)) {
      try {
        const rawNar = JSON.parse(fs.readFileSync(narrationPath, "utf-8"));
        if (rawNar?.introBakedIntoVideo && rawNar?.bakedIntroDurationMs) {
          bakedIntroMs = Number(rawNar.bakedIntroDurationMs) || 0;
        }
      } catch {}
    }
    if (fs.existsSync(browsePlanPath)) {
      try {
        actions = JSON.parse(fs.readFileSync(browsePlanPath, "utf-8")).actions || [];
      } catch {}
    }

    if (useVisionAi) {
      const visionSuggestions = await detectSensitiveBatchWithVisionAi({
        slug,
        dirPath,
        sec: scanFrameAtSec,
        visionScope,
        moments,
        viewportWidth,
        viewportHeight,
        totalDurationMs,
        bakedIntroMs,
        categories: requestedCats,
        customKeywords,
      });
      const safeVisionSuggestions = visionSuggestions.map((s: any) => ({
        ...s,
        name: redactSensitiveSuggestionName(s.name, s.category),
      }));
      res.json({ suggestions: safeVisionSuggestions, mode: "vision-ai" });
      return;
    }

    // 1. Real-time DOM sensitive element tracking (supports scroll keyframes)
    if (Array.isArray(sensitiveElementsFromMoments) && sensitiveElementsFromMoments.length > 0) {
      sensitiveElementsFromMoments.forEach((s: any, idx: number) => {
        const category = inferBlurCategory(s);
        suggestions.push({
          id: `suggest-${idx + 1}`,
          name: s.name || "민감 입력 필드",
          category,
          selector: s.selector || "",
          x: Math.max(0, Math.round(s.x - 4)),
          y: Math.max(0, Math.round(s.y - 4)),
          width: Math.round(s.width + 8),
          height: Math.round(s.height + 8),
          startMs: Math.max(0, s.startMs),
          endMs: Math.max(s.startMs + 500, s.endMs),
          keyframes: Array.isArray(s.keyframes)
            ? s.keyframes.map((k: any) => ({
                ms: Number(k.ms || 0),
                x: Math.round(Number(k.x || 0) - 4),
                y: Math.round(Number(k.y || 0) - 4),
                width: Math.round(Number(k.width || 0) + 8),
                height: Math.round(Number(k.height || 0) + 8),
                visible: k.visible !== false,
              }))
            : undefined,
          blurRadius: 16,
          style: "blur",
          label: s.reason ? `PROTECTED (${s.reason})` : "PROTECTED",
          reason: s.reason || "비밀번호",
          inModal: Boolean(s.inModal),
          source: "dom-track",
        });
      });
    } else {
      // 2. Fallback for pre-recorded legacy scenarios: match actions & custom keywords
      const CRED_REGEX = /password|pwd|pass|pin|secret|token|security/i;
      const CONTACT_REGEX = /ssn|resident|rrn|credit|card|phone|mobile|e-?mail|account|auth/i;
      const PERSON_REGEX = /\b(full[_\s-]?name|user[_\s-]?name|emp[_\s-]?name|author|sender|recipient)\b|성명|작성자|담당자|결재자|발신자|수신자/i;

      actions.forEach((act: any, actIdx: number) => {
        const targetHtml = act.targetHtml || "";
        const selector = act.selector || "";
        const desc = act.description || "";
        const typedText = act.text || "";
        const allText = `${targetHtml} ${selector} ${desc} ${typedText}`;
        const matchesCustom = customKeywords.length > 0 && customKeywords.some((kw) => allText.includes(kw));

        let matchedCategory: string | null = null;
        if (CRED_REGEX.test(targetHtml) || CRED_REGEX.test(selector) || (act.type === "type" && CRED_REGEX.test(desc))) {
          matchedCategory = "credential";
        } else if (CONTACT_REGEX.test(allText)) {
          matchedCategory = "contact";
        } else if (PERSON_REGEX.test(allText)) {
          matchedCategory = "person";
        } else if (matchesCustom) {
          matchedCategory = "custom";
        }

        if (matchedCategory) {
          const matchingMoment = moments.find(
            (m: any, mIdx: number) =>
              Math.abs(mIdx - actIdx) <= 1 && m.target && m.target.width && m.target.height
          );
          if (matchingMoment && matchingMoment.target) {
            const t = matchingMoment.target;
            const startMs = Math.max(0, matchingMoment.timestamp - 400);
            const isInsideModal =
              selector.includes(".ui-dialog") ||
              selector.includes(".modal") ||
              selector.includes(".layer_pop") ||
              desc.includes("모달") ||
              desc.includes("팝업");

            let calculatedEndMs = startMs + 3000;
            if (isInsideModal) {
              for (let nextIdx = actIdx + 1; nextIdx < actions.length; nextIdx++) {
                const nextAct = actions[nextIdx];
                const nextDesc = (nextAct.description || "").toLowerCase();
                const nextSel = (nextAct.selector || "").toLowerCase();
                const isCloseAction =
                  nextAct.type === "click" &&
                  (nextDesc.includes("확인") ||
                    nextDesc.includes("저장") ||
                    nextDesc.includes("닫기") ||
                    nextDesc.includes("취소") ||
                    nextDesc.includes("적용") ||
                    nextSel.includes("close") ||
                    nextSel.includes("btn_confirm") ||
                    nextSel.includes("btn_save"));
                if (isCloseAction) {
                  const closeMoment = moments.find((m: any, mIdx: number) => Math.abs(mIdx - nextIdx) <= 1);
                  if (closeMoment && closeMoment.timestamp > startMs) {
                    calculatedEndMs = closeMoment.timestamp + 500;
                    break;
                  }
                }
                if (nextAct.type === "navigate") {
                  const navMoment = moments.find((m: any, mIdx: number) => Math.abs(mIdx - nextIdx) <= 1);
                  if (navMoment && navMoment.timestamp > startMs) {
                    calculatedEndMs = navMoment.timestamp;
                    break;
                  }
                }
              }
            } else {
              for (let nextIdx = actIdx + 1; nextIdx < actions.length; nextIdx++) {
                if (actions[nextIdx].type === "navigate") {
                  const navMoment = moments.find((m: any, mIdx: number) => Math.abs(mIdx - nextIdx) <= 1);
                  if (navMoment && navMoment.timestamp > startMs) {
                    calculatedEndMs = navMoment.timestamp;
                    break;
                  }
                }
              }
            }

            if (totalDurationMs > 0) {
              calculatedEndMs = Math.min(calculatedEndMs, totalDurationMs);
            }

            const reason =
              matchedCategory === "credential"
                ? "비밀번호/인증"
                : matchedCategory === "person"
                ? "이름/사용자"
                : matchedCategory === "custom"
                ? "보호 키워드"
                : "식별/연락정보";

            suggestions.push({
              id: `suggest-${suggestions.length + 1}`,
              name: act.description ? `${act.description} (자동감지)` : "민감 입력 필드",
              category: matchedCategory,
              selector,
              x: Math.max(0, Math.round(t.x - 4)),
              y: Math.max(0, Math.round(t.y - 4)),
              width: Math.round(t.width + 8),
              height: Math.round(t.height + 8),
              startMs,
              endMs: Math.max(startMs + 600, calculatedEndMs),
              blurRadius: 16,
              style: "blur",
              label: "PROTECTED",
              reason,
              inModal: isInsideModal,
              source: "action-plan",
            });
          }
        }
      });
    }

    suggestions = suggestions
      .filter((s) => {
        const matchesCat = requestedCats.includes(s.category);
        const matchesKw = customKeywords.length > 0 && customKeywords.some((kw) => String(s.name || "").includes(kw));
        return matchesCat || matchesKw;
      })
      .map((s) => ({
        ...s,
        name: redactSensitiveSuggestionName(s.name, s.category),
      }));

    res.json({ suggestions, mode: sensitiveElementsFromMoments.length > 0 ? "dom-track" : "action-plan" });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
}

function redactSensitiveSuggestionName(rawName: unknown, category: string): string {
  const s = String(rawName || "민감 입력 필드");
  if (category !== "credential" && !/password|비밀번호|패스워드|암호/i.test(s)) {
    return s;
  }
  return s
    .replace(/(입력창에|필드에|란에|에)\s*(['"])([^'"]+)\2/g, "$1 $2••••••••$2")
    .replace(/\((['"])([^'"]+)\1\)/g, "($1••••••••$1)");
}

app.get("/api/scenarios/:slug/blurs/suggest", handleSuggestScenarioBlurs);
app.post("/api/scenarios/:slug/blurs/suggest", handleSuggestScenarioBlurs);

// 12. Direct Video Cut & Undo/Restore APIs (register static /merge* routes BEFORE parameterized /:slug/* routes)
app.get("/api/video-edit/merge/status", (_req: Request, res: Response) => {
  res.json({ job: getActiveMergeStatus() });
});

app.post("/api/video-edit/merge/stop", (_req: Request, res: Response) => {
  const stopRes = stopActiveMerge();
  if (stopRes.stopped && stopRes.state) {
    emitStudioJobProgress(
      "video-merge",
      stopRes.state.outputSlug,
      stopRes.state.percent,
      stopRes.state.stage,
      true,
      {
        status: "stopped",
        startTime: stopRes.state.startTime,
        endTime: stopRes.state.endTime,
      }
    );
  }
  res.json({
    success: true,
    ...stopRes,
  });
});

app.get("/api/video-edit/:slug/status", (req: Request, res: Response) => {
  try {
    const slug = req.params.slug as string;
    res.json({ status: getVideoEditStatus(slug) });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/video-edit/:slug/cut", async (req: Request, res: Response) => {
  const slug = req.params.slug as string;
  if (isScenarioLocked(slug)) {
    res.status(423).json({ error: `🔒 '${slug}' 시나리오는 잠금 보호 상태입니다. 편집하려면 먼저 잠금을 해제해주세요.` });
    return;
  }
  try {
    const { startSec, endSec, ranges, fastSyncRendered } = req.body || {};
    const cutRanges =
      Array.isArray(ranges) && ranges.length > 0
        ? ranges.map((r: any) => ({ startSec: Number(r?.startSec), endSec: Number(r?.endSec) }))
        : [{ startSec: Number(startSec), endSec: Number(endSec) }];
    const result = await cutVideoSegments(
      slug,
      cutRanges,
      (pct, stage) => {
        emitStudioJobProgress("video-cut", slug, pct, stage, pct >= 100);
      },
      { fastSyncRendered: fastSyncRendered !== false }
    );
    res.json(result);
  } catch (err: any) {
    emitStudioJobProgress("video-cut", slug, 100, "구간 잘라내기 중단", true);
    console.error("[Video Cut Error]", err);
    res.status(400).json({ error: err.message || "구간 잘라내기 중 오류가 발생했습니다." });
  }
});

app.post("/api/video-edit/:slug/extend", async (req: Request, res: Response) => {
  const slug = req.params.slug as string;
  if (isScenarioLocked(slug)) {
    res.status(423).json({ error: `🔒 '${slug}' 시나리오는 잠금 보호 상태입니다. 편집하려면 먼저 잠금을 해제해주세요.` });
    return;
  }
  try {
    const { atSec, extendSec, fastSyncRendered } = req.body || {};
    const result = await extendVideoSegment(
      slug,
      Number(atSec),
      Number(extendSec),
      (pct, stage) => {
        emitStudioJobProgress("video-extend", slug, pct, stage, pct >= 100);
      },
      { fastSyncRendered: fastSyncRendered !== false }
    );
    res.json(result);
  } catch (err: any) {
    emitStudioJobProgress("video-extend", slug, 100, "구간 늘리기 중단", true);
    console.error("[Video Extend Error]", err);
    res.status(400).json({ error: err.message || "구간 늘리기 중 오류가 발생했습니다." });
  }
});

app.get("/api/video-edit/:slug/source-info", (req: Request, res: Response) => {
  try {
    const slug = req.params.slug as string;
    res.json({ info: getInsertableSourceInfo(slug) });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/video-edit/:slug/insert", async (req: Request, res: Response) => {
  const slug = req.params.slug as string;
  if (isScenarioLocked(slug)) {
    res.status(423).json({ error: `🔒 '${slug}' 시나리오는 잠금 보호 상태입니다. 편집하려면 먼저 잠금을 해제해주세요.` });
    return;
  }
  try {
    const { atSec, sourceSlug, srcStartSec, srcEndSec, useBodyOnly, includeNarration, includeBlurs } = req.body || {};
    if (!isValidSlug(sourceSlug)) {
      res.status(400).json({ error: "유효한 삽입 소스 시나리오를 선택해주세요." });
      return;
    }
    const result = await insertVideoClip(
      slug,
      {
        atSec: Number(atSec),
        sourceSlug: String(sourceSlug).trim(),
        srcStartSec:
          srcStartSec !== undefined && srcStartSec !== null && srcStartSec !== "" ? Number(srcStartSec) : undefined,
        srcEndSec: srcEndSec !== undefined && srcEndSec !== null && srcEndSec !== "" ? Number(srcEndSec) : undefined,
        useBodyOnly: useBodyOnly !== false,
        includeNarration: includeNarration !== false,
        includeBlurs: includeBlurs !== false,
      },
      (pct, stage) => {
        emitStudioJobProgress("video-insert", slug, pct, stage, pct >= 100);
      }
    );
    res.json(result);
  } catch (err: any) {
    emitStudioJobProgress("video-insert", slug, 100, "녹화 구간 끼워넣기 중단", true);
    console.error("[Video Insert Error]", err);
    res.status(400).json({ error: err.message || "녹화 구간 끼워넣기 중 오류가 발생했습니다." });
  }
});

app.post("/api/video-edit/:slug/restore", (req: Request, res: Response) => {
  try {
    const slug = req.params.slug as string;
    if (isScenarioLocked(slug)) {
      res.status(423).json({ error: `🔒 '${slug}' 시나리오는 잠금 보호 상태입니다. 편집하려면 먼저 잠금을 해제해주세요.` });
      return;
    }
    const mode = req.body?.mode === "orig" ? "orig" : "undo";
    const result = restoreVideoBackup(slug, mode);
    res.json(result);
  } catch (err: any) {
    console.error("[Video Restore Error]", err);
    res.status(400).json({ error: err.message || "영상 복원 중 오류가 발생했습니다." });
  }
});

app.post("/api/video-edit/:slug/restore-edit", async (req: Request, res: Response) => {
  const slug = req.params.slug as string;
  if (isScenarioLocked(slug)) {
    res.status(423).json({ error: `🔒 '${slug}' 시나리오는 잠금 보호 상태입니다. 편집하려면 먼저 잠금을 해제해주세요.` });
    return;
  }
  try {
    const { editId, fastSyncRendered } = req.body || {};
    if (!editId || typeof editId !== "string") {
      res.status(400).json({ error: "복원할 편집 구간 ID(editId)가 필요합니다." });
      return;
    }
    const result = await restoreSpecificVideoEdit(
      slug,
      editId,
      (pct, stage) => {
        emitStudioJobProgress("video-restore-edit", slug, pct, stage, pct >= 100);
      },
      { fastSyncRendered: fastSyncRendered !== false }
    );
    res.json(result);
  } catch (err: any) {
    emitStudioJobProgress("video-restore-edit", slug, 100, "선택 구간 복원 중단", true);
    console.error("[Video Selective Restore Error]", err);
    res.status(400).json({ error: err.message || "선택 구간 복원 중 오류가 발생했습니다." });
  }
});

// 13. Rendered Videos Lossless Chapter Merge (Concat) API
app.post("/api/video-edit/merge", async (req: Request, res: Response) => {
  req.setTimeout(0);
  res.setTimeout(0);
  const startedAt = Date.now();
  let lastProgressSlug = "";
  try {
    const { slugs, outputSlug, mergeMode } = req.body || {};
    if (!Array.isArray(slugs) || slugs.length < 2 || slugs.some((s) => !isValidSlug(s))) {
      res.status(400).json({ error: "병합하려면 유효한 시나리오 ID(slug) 2개 이상이 필요합니다." });
      return;
    }
    if (outputSlug !== undefined && String(outputSlug).trim() !== "" && !isValidSlug(outputSlug)) {
      res.status(400).json({ error: `유효하지 않은 출력 시나리오 ID(outputSlug)입니다: '${outputSlug}'` });
      return;
    }
    const cleanOutputSlug = outputSlug ? String(outputSlug).trim() : undefined;
    if (cleanOutputSlug && isScenarioLocked(cleanOutputSlug)) {
      res.status(423).json({ error: `🔒 '${cleanOutputSlug}' 시나리오는 잠금 보호 상태라 병합 결과로 덮어쓸 수 없습니다.` });
      return;
    }
    lastProgressSlug = cleanOutputSlug || "merged-demo";
    const initMergeMode = mergeMode === "chapters" ? "chapters" : mergeMode === "single" ? "single" : undefined;
    const initSlugs = slugs.map((s: string) => s.trim());
    emitStudioJobProgress("video-merge", lastProgressSlug, 3, "병합 작업 시작 중...", false, {
      status: "running",
      startTime: startedAt,
      mergeMode: initMergeMode,
      slugs: initSlugs,
      logs: ["[3%] 병합 작업 시작 중..."],
    });
    const result = await mergeRenderedVideos({
      slugs: initSlugs,
      outputSlug: cleanOutputSlug,
      mergeMode,
      onProgress: (percent, stage) => {
        const st = getActiveMergeStatus();
        lastProgressSlug = st?.outputSlug || lastProgressSlug;
        emitStudioJobProgress("video-merge", lastProgressSlug, percent, stage, false, {
          status: "running",
          startTime: st?.startTime || startedAt,
          mergeMode: st?.mergeMode || initMergeMode,
          slugs: st?.slugs || initSlugs,
          logs: st?.logs,
        });
      },
    });
    const completedSt = getActiveMergeStatus();
    emitStudioJobProgress("video-merge", result.outputSlug, 100, `'${result.outputSlug}' 영상 병합 완료`, true, {
      status: "completed",
      startTime: completedSt?.startTime || startedAt,
      endTime: completedSt?.endTime || Date.now(),
      mergeMode: completedSt?.mergeMode || initMergeMode,
      slugs: completedSt?.slugs || initSlugs,
      logs: completedSt?.logs,
      outputSizeBytes: result.fileSizeBytes ?? completedSt?.outputSizeBytes,
    });
    res.json(result);
  } catch (err: any) {
    const st = getActiveMergeStatus();
    const finalSlug = st?.outputSlug || lastProgressSlug || "merged-demo";
    const isStopped = st?.status === "stopped" || /중지/.test(err?.message || "");
    emitStudioJobProgress(
      "video-merge",
      finalSlug,
      st?.percent || 0,
      err?.message || "렌더링된 영상 합치기 중 오류가 발생했습니다.",
      true,
      {
        status: isStopped ? "stopped" : "failed",
        startTime: st?.startTime || startedAt,
        endTime: Date.now(),
        error: err?.message,
        mergeMode: st?.mergeMode,
        slugs: st?.slugs,
        logs: st?.logs,
      }
    );
    console.error("[Video Merge Error]", err);
    res.status(400).json({
      error: err.message || "렌더링된 영상 합치기 중 오류가 발생했습니다.",
      stopped: isStopped,
    });
  }
});

// 14. Disk Storage Optimizer & One-Click Cleanup APIs
app.get("/api/storage/stats", (_req: Request, res: Response) => {
  try {
    res.json({ stats: getStorageStats() });
  } catch (err: any) {
    res.status(500).json({ error: err.message || "디스크 용량 분석 중 오류가 발생했습니다." });
  }
});

app.post("/api/storage/cleanup", (req: Request, res: Response) => {
  try {
    const {
      deduplicateHardlinks,
      cleanTempFiles,
      cleanOrphanOutputs,
      cleanUndoBackups,
    } = req.body || {};
    const result = optimizeStorage({
      deduplicateHardlinks: deduplicateHardlinks !== false,
      cleanTempFiles: cleanTempFiles !== false,
      cleanOrphanOutputs: cleanOrphanOutputs !== false,
      cleanUndoBackups: Boolean(cleanUndoBackups),
    });
    res.json(result);
  } catch (err: any) {
    console.error("[Storage Cleanup Error]", err);
    res.status(500).json({ error: err.message || "디스크 용량 최적화 중 오류가 발생했습니다." });
  }
});

// App Version & In-App Auto Update APIs (Antigravity Style)
app.get("/api/app-update/status", (_req: Request, res: Response) => {
  res.json(appUpdateService.getState());
});

app.post("/api/app-update/check", async (_req: Request, res: Response) => {
  try {
    const info = await appUpdateService.checkForUpdates(true);
    res.json(info);
  } catch (err: any) {
    res.status(500).json({ error: err.message || "업데이트 확인 실패" });
  }
});

app.post("/api/app-update/simulate", (req: Request, res: Response) => {
  try {
    const { targetVersion } = req.body || {};
    const info = appUpdateService.simulateUpdate(targetVersion);
    res.json(info);
  } catch (err: any) {
    res.status(500).json({ error: err.message || "시뮬레이션 시작 실패" });
  }
});

app.post("/api/app-update/simulate-download", (_req: Request, res: Response) => {
  try {
    appUpdateService.simulateDownloadProgress();
    res.json({ message: "시뮬레이션 다운로드가 시작되었습니다.", state: appUpdateService.getState() });
  } catch (err: any) {
    res.status(500).json({ error: err.message || "다운로드 시뮬레이션 실패" });
  }
});

app.post("/api/app-update/reset", (_req: Request, res: Response) => {
  res.json(appUpdateService.resetState());
});

// CLI Tools Auto-Installer APIs
app.get("/api/cli-tools/recipes", (_req: Request, res: Response) => {
  res.json(cliInstallerService.getRecipes());
});

app.post("/api/cli-tools/install", async (req: Request, res: Response) => {
  try {
    const { cliId } = req.body || {};
    if (!cliId) {
      return res.status(400).json({ error: "cliId 파라미터가 필요합니다." });
    }
    const result = await cliInstallerService.installCli(cliId);
    try {
      await ensureDailyModelCatalogRefresh({
        force: true,
        scope: "cli",
        cliProviders: [cliId as AiCliProvider],
      });
    } catch {
      // Non-fatal
    }
    // 재감지된 최신 CLI 목록 함께 반환
    const availableClis = detectAvailableClis(true);
    res.json({
      ...result,
      availableClis,
      modelCatalog: getModelCatalogSummary(),
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message || "CLI 설치 실패" });
  }
});

app.post("/api/cli-tools/simulate", (req: Request, res: Response) => {
  try {
    const { cliId } = req.body || {};
    const result = cliInstallerService.simulateInstall(cliId || "claude");
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: err.message || "시뮬레이션 실패" });
  }
});

// Static frontend & public assets serving (with no-store so UI and brand assets never serve stale)
const DASHBOARD_DIR = path.join(ROOT_DIR, "dashboard");
const PUBLIC_DIR = path.join(ROOT_DIR, "public");
app.use(
  "/assets",
  express.static(path.join(PUBLIC_DIR, "assets"), {
    setHeaders: (res) => {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    },
  })
);
app.use(
  express.static(DASHBOARD_DIR, {
    setHeaders: (res) => {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    },
  })
);

// Fallback to index.html for SPA routing
app.use((_req: Request, res: Response) => {
  const indexPath = path.join(DASHBOARD_DIR, "index.html");
  if (fs.existsSync(indexPath)) {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    res.sendFile(indexPath);
  } else {
    res.send("Dashboard UI is building. Please refresh in a moment.");
  }
});

app.listen(PORT, () => {
  const config = getConfig();
  const refreshStarted = triggerDailyRefreshInBackground();
  const summary = getModelCatalogSummary();
  console.log(`\n======================================================`);
  console.log(`🎬 Screen Demo AI Studio Web Dashboard Started!`);
  console.log(`👉 http://localhost:${PORT}`);
  console.log(`   - Google AI Studio: ${config.geminiModel} (Connected)`);
  console.log(
    `   - AI Model Catalog: ${
      refreshStarted
        ? `오늘(${summary.todayKey}) 최초 모델 목록 백그라운드 조회 시작`
        : `오늘(${summary.lastRefreshDateKey}) 이미 조회 완료 — 캐시 사용`
    }`
  );
  console.log(`   - Target Project:   ${config.targetProjectPath || '(None - Live URL Direct Mode)'}`);
  console.log(`   - Target URL:       ${config.targetBaseUrl}`);
  console.log(`======================================================\n`);
});
