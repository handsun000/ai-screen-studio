import express, { type Request, type Response } from "express";
import cors from "cors";
import * as path from "path";
import * as fs from "fs";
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
} from "../src/services/scenarioManager";
import { recordRunner } from "../src/services/recordRunner";
import { renderRunner } from "../src/services/renderRunner";
import { getConfig, getSafeConfig, updateConfig, analyzeProject } from "../src/services/configManager";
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
} from "../src/services/authManager";
import { actionRecorderService } from "../src/services/actionRecorderService";
import {
  getVideoEditStatus,
  cutVideoSegment,
  restoreVideoBackup,
  mergeRenderedVideos,
} from "../src/services/videoEditorService";
import { getStorageStats, optimizeStorage } from "../src/services/storageOptimizerService";
import {
  generateNarrationScript,
  getNarration,
  saveNarrationFile,
  synthesizeNarrationAudio,
} from "../src/services/narrationService";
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

app.use(cors());
app.use(express.json({ limit: "10mb" }));
app.use("/api", (_req: Request, res: Response, next) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  res.setHeader("Pragma", "no-cache");
  next();
});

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
    availableClis: detectAvailableClis(),
    targetProjectPath: safeConfig.targetProjectPath,
    targetProjectExists: analysis.exists,
    targetBaseUrl: safeConfig.targetBaseUrl,
    hasAuthSession: hasAuth,
    authSessionPath: existingAuth,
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
  });
});

app.post("/api/ai-api-config", (req: Request, res: Response) => {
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

    updateConfig(updates);
    const safeConfig = getSafeConfig();
    res.json({ success: true, config: safeConfig });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post("/api/ai-usage/reset", (_req: Request, res: Response) => {
  res.json(resetAiUsageStore());
});

app.post("/api/ai-mode", (req: Request, res: Response) => {
  try {
    const { aiMode, aiCliProvider, aiCliModel, geminiModel, aiApiProvider } = req.body || {};
    const updated = updateConfig({
      aiMode,
      aiCliProvider,
      aiCliModel,
      geminiModel,
      aiApiProvider,
    });
    console.log(
      `[Dashboard AI Mode] 실행 모드 변경: ${updated.aiMode.toUpperCase()} (${
        updated.aiMode === "cli" ? `${updated.aiCliProvider}/${updated.aiCliModel}` : `${updated.aiApiProvider || "gemini"}`
      })`
    );
    res.json({
      success: true,
      config: getSafeConfig(),
      availableClis: detectAvailableClis(),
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

    if (aiApiKey && typeof aiApiKey === "string" && aiApiKey.trim()) {
      const cleanKey = aiApiKey.trim();
      const prov = aiApiProvider || "gemini";
      if (prov === "openai") process.env.OPENAI_API_KEY = cleanKey;
      else if (prov === "anthropic") process.env.ANTHROPIC_API_KEY = cleanKey;
      else if (prov === "custom") {
        process.env.CUSTOM_API_KEY = cleanKey;
        if (aiCustomBaseUrl) process.env.CUSTOM_BASE_URL = aiCustomBaseUrl.trim();
      } else {
        process.env.GEMINI_API_KEY = cleanKey;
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
    const url = (req.query.url as string) || config.targetBaseUrl || "";
    if (!url) {
      res.json({ authenticated: false, message: "접속 URL이 지정되지 않았습니다." });
      return;
    }
    const slug = (req.query.slug as string) || undefined;
    const authPath = findExistingAuthSession(slug);

    if (!authPath) {
      res.json({ authenticated: false, message: "저장된 인증 세션이 없습니다." });
      return;
    }

    const valid = await isSessionValid(url, authPath);
    res.json({
      authenticated: valid,
      authPath,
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
    const url = normalizeTargetUrl(rawUrl || config.targetBaseUrl || "http://gwdev.apple21.co.kr/");

    // Automatically persist the new targetBaseUrl if changed
    if (rawUrl && url !== config.targetBaseUrl) {
      updateConfig({ targetBaseUrl: url });
      console.log(`[Dashboard Config] 타겟 접속 URL 동기화 및 갱신: ${url}`);
    }

    const slug = req.body.slug;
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
    res.json({ scenarios: list, activeSlug: getActiveSlug() });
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
    const status = await actionRecorderService.startRecordingSession({ url, slug });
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
    const { customTitleHint, slug, directingStyle } = req.body || {};
    const result = await actionRecorderService.stopAndBuildScenario({ customTitleHint, slug, directingStyle });
    if (result.events && result.events.length > 0 && result.suggestedSlug && result.plan) {
      try {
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

// 4. Gemini AI Plan Generation API (supports dynamic project path, URL overrides, and directing style)
app.post("/api/scenarios/generate", async (req: Request, res: Response) => {
  try {
    const { prompt, slug, moduleHint, targetProjectPath, targetUrl, directingStyle, depth, bypassCache } = req.body;
    if (!prompt) {
      res.status(400).json({ error: "시나리오 설명(prompt)을 입력해주세요." });
      return;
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

    const saved = saveBrowsePlan(slug, plan);
    try {
      ensureSessionForSlug(slug);
    } catch {}
    res.json(saved);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// 6. Record Pipeline Execution API
app.post("/api/scenarios/record", (req: Request, res: Response) => {
  try {
    const { slug, headed, login } = req.body;
    if (!slug) {
      res.status(400).json({ error: "slug가 필요합니다." });
      return;
    }

    // Ensure session is propagated to the scenario folder before recording starts
    try {
      ensureSessionForSlug(slug);
    } catch {}

    const task = recordRunner.startRecord(slug, { headed, login });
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

    const targetFps: 30 | 60 = Number(fps) === 60 ? 60 : 30;
    const task = renderRunner.startRender(slug, { fps: targetFps });
    res.json({ success: true, task, queue: renderRunner.getQueue() });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

app.post("/api/render/stop", (req: Request, res: Response) => {
  const { slug } = req.body || {};
  const stopped = renderRunner.stopCurrentTask(typeof slug === "string" ? slug : undefined);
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

  recordRunner.on("log", recordLogHandler);
  recordRunner.on("status", recordStatusHandler);
  renderRunner.on("log", renderLogHandler);
  renderRunner.on("status", renderStatusHandler);

  req.on("close", () => {
    recordRunner.off("log", recordLogHandler);
    recordRunner.off("status", recordStatusHandler);
    renderRunner.off("log", renderLogHandler);
    renderRunner.off("status", renderStatusHandler);
  });
});

// 7. Activate Scenario in Root.tsx
app.post("/api/scenarios/activate", (req: Request, res: Response) => {
  try {
    const { slug } = req.body;
    if (!slug) {
      res.status(400).json({ error: "slug가 필요합니다." });
      return;
    }
    const success = setActiveSlug(slug);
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

app.post("/api/narration/:slug/generate", async (req: Request, res: Response) => {
  try {
    const slug = req.params.slug as string;
    const { voice, rate, pitch, style, enabled, showSubtitles, showIntroToc } = req.body || {};
    await ensureRenderedBaseVideo(slug).catch(() => {});
    const narration = await generateNarrationScript(slug, {
      voice,
      rate,
      pitch,
      style,
      enabled,
      showSubtitles,
      showIntroToc,
      synthesizeAudio: true,
    });
    const fastRender = await fastApplyNarrationToRenderedMp4(slug).catch(() => ({ updated: false }));
    const finalNarration = getNarration(slug) || narration;
    const editPlanPath = path.join(DATA_DIR, slug, "edit-plan.json");
    const momentsPath = path.join(DATA_DIR, slug, "moments.json");
    const editPlan = fs.existsSync(editPlanPath) ? JSON.parse(fs.readFileSync(editPlanPath, "utf-8")) : undefined;
    const moments = fs.existsSync(momentsPath) ? JSON.parse(fs.readFileSync(momentsPath, "utf-8")) : undefined;
    res.json({
      success: true,
      narration: finalNarration,
      editPlan,
      moments,
      renderedVideoUpdated: fastRender.updated,
    });
  } catch (err: any) {
    console.error("[Narration Generate Error]", err);
    res.status(500).json({ error: err.message || "AI 대본 생성 중 오류가 발생했습니다." });
  }
});

app.post("/api/narration/:slug/save", async (req: Request, res: Response) => {
  try {
    const slug = req.params.slug as string;
    const { narration, synthesize, bakeSlide } = req.body || {};
    if (!narration) {
      res.status(400).json({ error: "저장할 대본 데이터가 없습니다." });
      return;
    }
    await ensureRenderedBaseVideo(slug).catch(() => {});
    let saved = saveNarrationFile(slug, narration);
    if (synthesize !== false) {
      saved = synthesizeNarrationAudio(slug, saved.voice, saved.rate, saved.pitch) || saved;
      await bakeOpeningSlideIntoRecording(slug, { force: Boolean(bakeSlide) });
      saved = getNarration(slug) || saved;
    } else if (bakeSlide) {
      await bakeOpeningSlideIntoRecording(slug, { force: true });
      saved = getNarration(slug) || saved;
    }
    const fastRender = await fastApplyNarrationToRenderedMp4(slug).catch(() => ({ updated: false }));
    saved = getNarration(slug) || saved;
    const editPlanPath = path.join(DATA_DIR, slug, "edit-plan.json");
    const momentsPath = path.join(DATA_DIR, slug, "moments.json");
    const editPlan = fs.existsSync(editPlanPath) ? JSON.parse(fs.readFileSync(editPlanPath, "utf-8")) : undefined;
    const moments = fs.existsSync(momentsPath) ? JSON.parse(fs.readFileSync(momentsPath, "utf-8")) : undefined;
    res.json({
      success: true,
      narration: saved,
      editPlan,
      moments,
      renderedVideoUpdated: fastRender.updated,
    });
  } catch (err: any) {
    console.error("[Narration Save Error]", err);
    res.status(500).json({ error: err.message || "대본 저장 및 음성 합성 중 오류가 발생했습니다." });
  }
});

app.post("/api/narration/:slug/bake-slide", async (req: Request, res: Response) => {
  try {
    const slug = req.params.slug as string;
    const { narration } = req.body || {};
    await ensureRenderedBaseVideo(slug).catch(() => {});
    if (narration) {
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
    const slug = req.params.slug as string;
    const {
      siteName,
      manualBadge,
      primaryColor,
      secondaryColor,
      accentColor,
      propagateToBaseDomain,
      bakeSlide,
    } = req.body || {};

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
    const { blurRegions } = req.body || {};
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
    res.json({ success: true, blurRegions: editPlan.blurRegions });
  } catch (err: any) {
    res.status(500).json({ error: err.message || "블러 영역 저장 실패" });
  }
});

app.get("/api/scenarios/:slug/blurs/suggest", (req: Request, res: Response) => {
  try {
    const slug = req.params.slug as string;
    const dirPath = path.join(DATA_DIR, slug);
    const browsePlanPath = path.join(dirPath, "browse-plan.json");
    const momentsPath = path.join(dirPath, "moments.json");
    const suggestions: any[] = [];

    let actions: any[] = [];
    let moments: any[] = [];
    let sensitiveElementsFromMoments: any[] = [];
    let totalDurationMs = 0;

    if (fs.existsSync(momentsPath)) {
      try {
        const rawMoments = JSON.parse(fs.readFileSync(momentsPath, "utf-8"));
        moments = rawMoments.moments || [];
        sensitiveElementsFromMoments = rawMoments.sensitiveElements || [];
        totalDurationMs = rawMoments.metadata?.totalDurationMs || 0;
      } catch {}
    }
    if (fs.existsSync(browsePlanPath)) {
      try {
        actions = JSON.parse(fs.readFileSync(browsePlanPath, "utf-8")).actions || [];
      } catch {}
    }

    // 1. If recorded with real-time DOM sensitive element tracking, use high-precision candidates
    if (Array.isArray(sensitiveElementsFromMoments) && sensitiveElementsFromMoments.length > 0) {
      sensitiveElementsFromMoments.forEach((s: any, idx: number) => {
        suggestions.push({
          id: `suggest-${idx + 1}`,
          name: s.name || "민감 입력 필드",
          selector: s.selector || "",
          x: Math.max(0, Math.round(s.x - 4)),
          y: Math.max(0, Math.round(s.y - 4)),
          width: Math.round(s.width + 8),
          height: Math.round(s.height + 8),
          startMs: Math.max(0, s.startMs),
          endMs: Math.max(s.startMs + 500, s.endMs),
          blurRadius: 16,
          style: "blur",
          label: s.reason ? `PROTECTED (${s.reason})` : "PROTECTED",
          reason: s.reason || "비밀번호",
          inModal: Boolean(s.inModal),
        });
      });
    } else {
      // 2. Fallback for pre-recorded legacy scenarios: calculate precise timestamps from actions & moments
      const SENSITIVE_REGEX = /password|pwd|pass|ssn|resident|rrn|security|pin|secret|auth|credit|card/i;

      actions.forEach((act: any, actIdx: number) => {
        const targetHtml = act.targetHtml || "";
        const selector = act.selector || "";
        const desc = act.description || "";
        const isSensitive =
          SENSITIVE_REGEX.test(targetHtml) ||
          SENSITIVE_REGEX.test(selector) ||
          (act.type === "type" && SENSITIVE_REGEX.test(desc));

        if (isSensitive) {
          const matchingMoment = moments.find(
            (m: any, mIdx: number) =>
              Math.abs(mIdx - actIdx) <= 1 && m.target && m.target.width && m.target.height
          );
          if (matchingMoment && matchingMoment.target) {
            const t = matchingMoment.target;
            const startMs = Math.max(0, matchingMoment.timestamp - 400);

            // Determine accurate endMs: check if in modal and find when modal closed or next navigation occurred
            const isInsideModal =
              selector.includes(".ui-dialog") ||
              selector.includes(".modal") ||
              selector.includes(".layer_pop") ||
              desc.includes("모달") ||
              desc.includes("팝업");

            let calculatedEndMs = startMs + 3000;
            if (isInsideModal) {
              // Search subsequent actions for modal closing actions (확인, 저장, 닫기, 취소)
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
                    calculatedEndMs = closeMoment.timestamp + 500; // close moment + 500ms transition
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
              // Non-modal: check next navigation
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

            suggestions.push({
              id: `suggest-${suggestions.length + 1}`,
              name: act.description ? `${act.description} (자동감지)` : "민감 입력 필드",
              selector: selector,
              x: Math.max(0, Math.round(t.x - 4)),
              y: Math.max(0, Math.round(t.y - 4)),
              width: Math.round(t.width + 8),
              height: Math.round(t.height + 8),
              startMs,
              endMs: Math.max(startMs + 600, calculatedEndMs),
              blurRadius: 16,
              style: "blur",
              label: "PROTECTED",
              reason: /pass|pwd/i.test(selector + desc) ? "비밀번호" : "개인인증정보",
              inModal: isInsideModal,
            });
          }
        }
      });
    }

    res.json({ suggestions });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// 12. Direct Video Cut & Undo/Restore APIs
app.get("/api/video-edit/:slug/status", (req: Request, res: Response) => {
  try {
    const slug = req.params.slug as string;
    res.json({ status: getVideoEditStatus(slug) });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/video-edit/:slug/cut", (req: Request, res: Response) => {
  try {
    const slug = req.params.slug as string;
    const { startSec, endSec } = req.body || {};
    const result = cutVideoSegment(slug, Number(startSec), Number(endSec));
    res.json(result);
  } catch (err: any) {
    console.error("[Video Cut Error]", err);
    res.status(400).json({ error: err.message || "구간 잘라내기 중 오류가 발생했습니다." });
  }
});

app.post("/api/video-edit/:slug/restore", (req: Request, res: Response) => {
  try {
    const slug = req.params.slug as string;
    const mode = req.body?.mode === "orig" ? "orig" : "undo";
    const result = restoreVideoBackup(slug, mode);
    res.json(result);
  } catch (err: any) {
    console.error("[Video Restore Error]", err);
    res.status(400).json({ error: err.message || "영상 복원 중 오류가 발생했습니다." });
  }
});

// 13. Rendered Videos Lossless Chapter Merge (Concat) API
app.post("/api/video-edit/merge", async (req: Request, res: Response) => {
  try {
    const { slugs, outputSlug, mergeMode } = req.body || {};
    const result = await mergeRenderedVideos({ slugs, outputSlug, mergeMode });
    res.json(result);
  } catch (err: any) {
    console.error("[Video Merge Error]", err);
    res.status(400).json({ error: err.message || "렌더링된 영상 합치기 중 오류가 발생했습니다." });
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
    // 재감지된 최신 CLI 목록 함께 반환
    const availableClis = detectAvailableClis(true);
    res.json({
      ...result,
      availableClis,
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
  console.log(`\n======================================================`);
  console.log(`🎬 Screen Demo AI Studio Web Dashboard Started!`);
  console.log(`👉 http://localhost:${PORT}`);
  console.log(`   - Google AI Studio: ${config.geminiModel} (Connected)`);
  console.log(`   - Target Project:   ${config.targetProjectPath || '(None - Live URL Direct Mode)'}`);
  console.log(`   - Target URL:       ${config.targetBaseUrl}`);
  console.log(`======================================================\n`);
});
