import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execFile, execSync } from "child_process";
import { promisify } from "util";
import { AiApiProvider, AiCliProvider, getConfig } from "./configManager";

const execFileAsync = promisify(execFile);

export interface ModelOption {
  id: string;
  label: string;
}

export type ModelCatalogSource = "live" | "cache" | "fallback";

export interface ProviderModelCatalogEntry {
  models: ModelOption[];
  source: ModelCatalogSource;
  checkedAt: string;
  dateKey: string;
  error?: string;
}

export interface AiModelCatalogCache {
  version: 1;
  lastRefreshDateKey: string;
  lastRefreshAt: string;
  api: Record<AiApiProvider, ProviderModelCatalogEntry>;
  cli: Record<AiCliProvider, ProviderModelCatalogEntry>;
}

export interface ModelCatalogSummary {
  lastRefreshDateKey: string;
  lastRefreshAt: string;
  todayKey: string;
  isTodayFresh: boolean;
  refreshing: boolean;
  api: Record<AiApiProvider, ProviderModelCatalogEntry>;
  cli: Record<AiCliProvider, ProviderModelCatalogEntry>;
}

export interface RefreshModelCatalogOptions {
  force?: boolean;
  scope?: "all" | "api" | "cli";
  apiProviders?: AiApiProvider[];
  cliProviders?: AiCliProvider[];
  now?: Date;
}

export interface ModelCatalogFetcherHooks {
  fetchApi?: (provider: AiApiProvider) => Promise<ModelOption[]>;
  fetchCli?: (
    provider: AiCliProvider,
    apiEntries: Record<AiApiProvider, ProviderModelCatalogEntry>
  ) => Promise<ModelOption[]>;
}

const API_PROVIDERS: AiApiProvider[] = ["gemini", "openai", "anthropic", "custom"];
const CLI_PROVIDERS: AiCliProvider[] = ["agy", "naoncode", "claude", "gemini", "codex", "ollama", "copilot"];

const DEFAULT_CACHE_PATH = path.resolve(process.cwd(), "data", "ai-models-cache.json");
let customCachePathForTesting: string | null = null;
let memoryCatalogCache: AiModelCatalogCache | null = null;
let inFlightRefresh: Promise<AiModelCatalogCache> | null = null;

export function setModelCatalogCachePathForTesting(customPath: string | null): void {
  customCachePathForTesting = customPath;
  memoryCatalogCache = null;
  inFlightRefresh = null;
}

function getCacheFilePath(): string {
  return customCachePathForTesting || DEFAULT_CACHE_PATH;
}

export function getLocalDateKey(d = new Date()): string {
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

// -----------------------------------------------------------------------------
// Minimal fallback seeds (ONLY used when no live fetch and no prior cache exist)
// -----------------------------------------------------------------------------
const FALLBACK_API_MODELS: Record<AiApiProvider, ModelOption[]> = {
  gemini: [
    { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash" },
    { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro" },
  ],
  openai: [
    { id: "gpt-4o-mini", label: "GPT-4o mini" },
    { id: "gpt-4o", label: "GPT-4o" },
  ],
  anthropic: [
    { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
    { id: "claude-haiku-4-5", label: "Claude Haiku 4.5" },
  ],
  custom: [
    { id: "deepseek-chat", label: "DeepSeek Chat" },
    { id: "deepseek-reasoner", label: "DeepSeek Reasoner" },
  ],
};

const FALLBACK_CLI_MODELS: Record<AiCliProvider, ModelOption[]> = {
  agy: [{ id: "default", label: "Antigravity 기본 모델 (Default · 목록 조회 전)" }],
  naoncode: [{ id: "qwen38-fn-NAON", label: "Qwen38-fn-NAON (NAON AI Gateway · 기본)" }],
  claude: [
    { id: "default", label: "Claude 기본 모델 (Default)" },
    { id: "sonnet", label: "Claude Sonnet (표준 · 별칭)" },
    { id: "haiku", label: "Claude Haiku (초고속 · 별칭)" },
    { id: "opus", label: "Claude Opus (최고성능 · 별칭)" },
  ],
  gemini: [
    { id: "default", label: "Gemini CLI 기본 모델 (Default)" },
    { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash" },
    { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro" },
  ],
  codex: [
    { id: "default", label: "Codex 기본 모델 (Default)" },
    { id: "gpt-5-codex", label: "GPT-5 Codex" },
    { id: "o4-mini", label: "o4-mini" },
  ],
  ollama: [
    { id: "qwen3:8b", label: "Qwen 3 (8B)" },
    { id: "llama3.3:latest", label: "Llama 3.3 (Latest)" },
  ],
  copilot: [
    { id: "default", label: "Copilot 기본 모델 (Default)" },
    { id: "claude-sonnet-4.5", label: "Claude Sonnet 4.5 (Copilot)" },
    { id: "gpt-5", label: "GPT-5 (Copilot)" },
  ],
};

const CLI_TIMELESS_ALIASES: Partial<Record<AiCliProvider, ModelOption[]>> = {
  claude: [
    { id: "default", label: "Claude 기본 모델 (Default)" },
    { id: "sonnet", label: "Claude Sonnet (표준 · 별칭)" },
    { id: "haiku", label: "Claude Haiku (초고속 · 별칭)" },
    { id: "opus", label: "Claude Opus (최고성능 · 별칭)" },
  ],
  gemini: [{ id: "default", label: "Gemini CLI 기본 모델 (Default)" }],
  codex: [{ id: "default", label: "Codex 기본 모델 (Default)" }],
  copilot: [
    { id: "default", label: "Copilot 기본 모델 (Default)" },
    { id: "claude-sonnet-4.5", label: "Claude Sonnet 4.5 (Copilot)" },
    { id: "gpt-5", label: "GPT-5 (Copilot)" },
  ],
};

function createFallbackEntry(models: ModelOption[]): ProviderModelCatalogEntry {
  return {
    models: models.map((m) => ({ ...m })),
    source: "fallback",
    checkedAt: "",
    dateKey: "",
  };
}

function createEmptyCatalog(): AiModelCatalogCache {
  const api = {} as Record<AiApiProvider, ProviderModelCatalogEntry>;
  for (const p of API_PROVIDERS) {
    api[p] = createFallbackEntry(FALLBACK_API_MODELS[p]);
  }
  const cli = {} as Record<AiCliProvider, ProviderModelCatalogEntry>;
  for (const c of CLI_PROVIDERS) {
    cli[c] = createFallbackEntry(FALLBACK_CLI_MODELS[c]);
  }
  return {
    version: 1,
    lastRefreshDateKey: "",
    lastRefreshAt: "",
    api,
    cli,
  };
}

function cloneEntry(entry: ProviderModelCatalogEntry): ProviderModelCatalogEntry {
  return {
    models: entry.models.map((m) => ({ ...m })),
    source: entry.source,
    checkedAt: entry.checkedAt,
    dateKey: entry.dateKey,
    ...(entry.error ? { error: entry.error } : {}),
  };
}

function cloneCatalog(cat: AiModelCatalogCache): AiModelCatalogCache {
  const api = {} as Record<AiApiProvider, ProviderModelCatalogEntry>;
  for (const p of API_PROVIDERS) {
    api[p] = cloneEntry(cat.api[p]);
  }
  const cli = {} as Record<AiCliProvider, ProviderModelCatalogEntry>;
  for (const c of CLI_PROVIDERS) {
    cli[c] = cloneEntry(cat.cli[c]);
  }
  return {
    version: 1,
    lastRefreshDateKey: cat.lastRefreshDateKey,
    lastRefreshAt: cat.lastRefreshAt,
    api,
    cli,
  };
}

function normalizeEntry(raw: any, fallbackModels: ModelOption[]): ProviderModelCatalogEntry {
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.models) || raw.models.length === 0) {
    return createFallbackEntry(fallbackModels);
  }
  const cleanModels: ModelOption[] = [];
  const seen = new Set<string>();
  for (const item of raw.models) {
    const id = String(item?.id || "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    cleanModels.push({
      id,
      label: String(item?.label || id).trim() || id,
    });
  }
  if (cleanModels.length === 0) {
    return createFallbackEntry(fallbackModels);
  }
  const source: ModelCatalogSource =
    raw.source === "live" || raw.source === "cache" || raw.source === "fallback" ? raw.source : "cache";
  return {
    models: cleanModels,
    source,
    checkedAt: typeof raw.checkedAt === "string" ? raw.checkedAt : "",
    dateKey: typeof raw.dateKey === "string" ? raw.dateKey : "",
    ...(typeof raw.error === "string" && raw.error ? { error: raw.error } : {}),
  };
}

function loadCatalogFromDisk(): AiModelCatalogCache {
  const base = createEmptyCatalog();
  const filePath = getCacheFilePath();
  try {
    if (!fs.existsSync(filePath)) {
      return base;
    }
    const raw = JSON.parse(fs.readFileSync(filePath, "utf-8"));
    if (!raw || typeof raw !== "object") {
      return base;
    }
    base.lastRefreshDateKey = typeof raw.lastRefreshDateKey === "string" ? raw.lastRefreshDateKey : "";
    base.lastRefreshAt = typeof raw.lastRefreshAt === "string" ? raw.lastRefreshAt : "";
    for (const p of API_PROVIDERS) {
      base.api[p] = normalizeEntry(raw.api?.[p], FALLBACK_API_MODELS[p]);
    }
    for (const c of CLI_PROVIDERS) {
      base.cli[c] = normalizeEntry(raw.cli?.[c], FALLBACK_CLI_MODELS[c]);
    }
  } catch {
    // Ignore corrupt cache and start cleanly from fallback seeds
  }
  return base;
}

function saveCatalogToDisk(catalog: AiModelCatalogCache): void {
  const filePath = getCacheFilePath();
  try {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(filePath, JSON.stringify(catalog, null, 2), "utf-8");
  } catch (err: any) {
    console.warn(`[Model Catalog] 캐시 파일 저장 실패 (${filePath}):`, err?.message || err);
  }
}

export function getCachedModelCatalog(): AiModelCatalogCache {
  if (!memoryCatalogCache) {
    memoryCatalogCache = loadCatalogFromDisk();
  }
  return cloneCatalog(memoryCatalogCache);
}

export function needsDailyModelCatalogRefresh(now = new Date()): boolean {
  const cat = getCachedModelCatalog();
  return cat.lastRefreshDateKey !== getLocalDateKey(now);
}

// -----------------------------------------------------------------------------
// CLI Binary Discovery (shared with aiClient.ts)
// -----------------------------------------------------------------------------
export function findExecutablePath(candidates: string[], whichName: string): string {
  for (const c of candidates) {
    if (c && fs.existsSync(c)) {
      return c;
    }
  }
  try {
    const cmd = process.platform === "win32" ? `where.exe ${whichName}` : `which ${whichName}`;
    const out = execSync(cmd, { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], timeout: 2500, windowsHide: true }).trim();
    const firstLine = out.split(/\r?\n/)[0]?.trim();
    if (firstLine && fs.existsSync(firstLine)) {
      return firstLine;
    }
  } catch {
    // ignore
  }
  return "";
}

export function resolveNaoncodeEntryPath(appData: string, localAppData: string): string {
  const directCandidates = [
    path.join(appData, "npm", "node_modules", "naoncode", "dist", "index.js"),
    path.join(localAppData, "npm", "node_modules", "naoncode", "dist", "index.js"),
  ];
  for (const c of directCandidates) {
    if (c && fs.existsSync(c)) {
      return c;
    }
  }
  const foundBin = findExecutablePath(
    [
      path.join(appData, "npm", "naoncode.cmd"),
      path.join(localAppData, "npm", "naoncode.cmd"),
    ],
    "naoncode"
  );
  if (foundBin) {
    const adjacentEntry = path.join(path.dirname(foundBin), "node_modules", "naoncode", "dist", "index.js");
    if (fs.existsSync(adjacentEntry)) {
      return adjacentEntry;
    }
    return foundBin;
  }
  return "";
}

export function discoverCliBinaries(): Record<AiCliProvider, string> {
  const home = os.homedir();
  const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");

  return {
    agy: findExecutablePath(
      [
        path.join(localAppData, "agy", "bin", "agy.exe"),
        path.join(localAppData, "Programs", "Antigravity", "bin", "agy.exe"),
      ],
      "agy"
    ),
    naoncode: resolveNaoncodeEntryPath(appData, localAppData),
    claude: findExecutablePath(
      [
        path.join(home, ".local", "bin", "claude.exe"),
        path.join(appData, "npm", "claude.cmd"),
        path.join(localAppData, "Programs", "claude", "claude.exe"),
      ],
      "claude"
    ),
    gemini: findExecutablePath(
      [
        path.join(appData, "npm", "gemini.cmd"),
        path.join(localAppData, "npm", "gemini.cmd"),
      ],
      "gemini"
    ),
    codex: findExecutablePath(
      [
        path.join(appData, "npm", "codex.cmd"),
        path.join(localAppData, "npm", "codex.cmd"),
        path.join(home, ".local", "bin", "codex.exe"),
      ],
      "codex"
    ),
    ollama: findExecutablePath(
      [
        path.join(localAppData, "Programs", "Ollama", "ollama.exe"),
        "C:\\Program Files\\Ollama\\ollama.exe",
      ],
      "ollama"
    ),
    copilot: findExecutablePath(
      [
        path.join(appData, "npm", "copilot.cmd"),
        path.join(localAppData, "Programs", "GitHub Copilot CLI", "copilot.exe"),
        path.join(home, ".local", "bin", "copilot.exe"),
      ],
      "copilot"
    ),
  };
}

// -----------------------------------------------------------------------------
// Pure Parsers (exported for unit tests)
// -----------------------------------------------------------------------------
export function parseAgyModelsOutput(rawOutput: string): ModelOption[] {
  const parsed: ModelOption[] = [];
  const seen = new Set<string>();

  for (const rawLine of String(rawOutput || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^fetching\b/i.test(line)) continue;
    const m = line.match(/^([a-z0-9._-]+)\t+(.+)$/i);
    if (m) {
      const id = m[1].trim();
      const label = m[2].trim();
      if (id && !seen.has(id)) {
        seen.add(id);
        parsed.push({ id, label: label || id });
      }
    }
  }
  return parsed;
}

export function parseOllamaListOutput(rawOutput: string): ModelOption[] {
  const lines = String(rawOutput || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const models: ModelOption[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < lines.length; i++) {
    if (i === 0 && /^NAME\s+ID/i.test(lines[i])) continue;
    const cols = lines[i].split(/\s{2,}/);
    const modelId = cols[0]?.trim();
    const sizeStr = cols[2]?.trim();
    if (modelId && !seen.has(modelId)) {
      seen.add(modelId);
      models.push({
        id: modelId,
        label: sizeStr ? `${modelId} (${sizeStr} · 로컬 설치됨)` : `${modelId} (로컬 설치됨)`,
      });
    }
  }
  return models;
}

function parseGeminiVersionTuple(id: string): [number, number] {
  const m = id.match(/^gemini-(\d+)(?:\.(\d+))?/i);
  if (!m) return [0, 0];
  return [Number(m[1]) || 0, Number(m[2]) || 0];
}

function getGeminiTierWeight(id: string): number {
  const lower = id.toLowerCase();
  if (lower.includes("flash") && !lower.includes("lite")) return 3;
  if (lower.includes("pro")) return 2;
  if (lower.includes("lite")) return 1;
  return 0;
}

export function parseGeminiApiModelsResponse(payload: any): ModelOption[] {
  const list = Array.isArray(payload?.models) ? payload.models : [];
  const models: ModelOption[] = [];
  const seen = new Set<string>();

  for (const item of list) {
    const methods: string[] = Array.isArray(item?.supportedGenerationMethods)
      ? item.supportedGenerationMethods
      : [];
    if (!methods.includes("generateContent")) continue;

    const rawName = String(item?.name || "").trim();
    const id = rawName.replace(/^models\//i, "").trim();
    if (!id || seen.has(id)) continue;

    const lower = id.toLowerCase();
    if (!lower.startsWith("gemini-")) continue;
    if (
      /embedding|aqa|imagen|veo|tts|robotics|gemini-1\.0/.test(lower)
    ) {
      continue;
    }

    seen.add(id);
    const displayName = String(item?.displayName || "").trim();
    const label = displayName && displayName.toLowerCase() !== id.toLowerCase()
      ? `${displayName} (${id})`
      : id;
    models.push({ id, label });
  }

  models.sort((a, b) => {
    const [majA, minA] = parseGeminiVersionTuple(a.id);
    const [majB, minB] = parseGeminiVersionTuple(b.id);
    if (majA !== majB) return majB - majA;
    if (minA !== minB) return minB - minA;

    const datedA = /-\d{3,}$/.test(a.id) ? 1 : 0;
    const datedB = /-\d{3,}$/.test(b.id) ? 1 : 0;
    if (datedA !== datedB) return datedA - datedB;

    const tierDiff = getGeminiTierWeight(b.id) - getGeminiTierWeight(a.id);
    if (tierDiff !== 0) return tierDiff;

    return a.id.localeCompare(b.id);
  });

  return models;
}

export function parseOpenAiApiModelsResponse(payload: any): ModelOption[] {
  const list = Array.isArray(payload?.data) ? payload.data : [];
  const candidates: Array<{ id: string; created: number }> = [];
  const seen = new Set<string>();

  for (const item of list) {
    const id = String(item?.id || "").trim();
    if (!id || seen.has(id)) continue;
    if (!/^(gpt-|o[1-9]|chatgpt-)/i.test(id)) continue;
    if (
      /audio|realtime|tts|transcribe|whisper|dall-e|image|moderation|embedding|search|instruct|babbage|davinci/i.test(
        id
      )
    ) {
      continue;
    }
    seen.add(id);
    candidates.push({
      id,
      created: Number(item?.created) || 0,
    });
  }

  candidates.sort((a, b) => {
    if (b.created !== a.created) return b.created - a.created;
    return a.id.localeCompare(b.id);
  });

  return candidates.map((c) => ({ id: c.id, label: c.id }));
}

export function parseAnthropicApiModelsResponse(payload: any): ModelOption[] {
  const list = Array.isArray(payload?.data) ? payload.data : [];
  const models: ModelOption[] = [];
  const seen = new Set<string>();

  for (const item of list) {
    const id = String(item?.id || "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const displayName = String(item?.display_name || "").trim();
    models.push({
      id,
      label: displayName ? `${displayName} (${id})` : id,
    });
  }
  return models;
}

export function parseOpenAiCompatibleModelsResponse(payload: any): ModelOption[] {
  const list = Array.isArray(payload?.data) ? payload.data : [];
  const models: ModelOption[] = [];
  const seen = new Set<string>();

  for (const item of list) {
    const id = String(item?.id || "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push({ id, label: id });
  }
  return models;
}

// -----------------------------------------------------------------------------
// Async Live Fetchers
// -----------------------------------------------------------------------------
function collectGeminiKeys(): string[] {
  const cfg = getConfig();
  const keys: string[] = [];
  if (cfg.geminiApiKey) keys.push(cfg.geminiApiKey.trim());
  if (process.env.GEMINI_API_KEY) {
    const k = process.env.GEMINI_API_KEY.trim();
    if (k && !keys.includes(k)) keys.push(k);
  }
  if (process.env.GEMINI_API_KEYS) {
    for (const part of process.env.GEMINI_API_KEYS.split(",")) {
      const k = part.trim();
      if (k && !keys.includes(k)) keys.push(k);
    }
  }
  for (let i = 2; i <= 10; i++) {
    const k = process.env[`GEMINI_API_KEY_${i}`]?.trim();
    if (k && !keys.includes(k)) keys.push(k);
  }
  return keys.filter(Boolean);
}

async function fetchJsonWithTimeout(url: string, headers: Record<string, string> = {}, timeoutMs = 6000): Promise<any> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "GET",
      headers,
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function isLocalOrLanBaseUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    if (host === "localhost" || host === "127.0.0.1" || host === "::1") return true;
    if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)) return true;
  } catch {
    return false;
  }
  return false;
}

async function fetchLiveApiModels(provider: AiApiProvider): Promise<ModelOption[]> {
  const cfg = getConfig();

  if (provider === "gemini") {
    const keys = collectGeminiKeys();
    if (keys.length === 0) return [];
    let lastErr: any = null;
    for (const key of keys) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models?pageSize=100&key=${encodeURIComponent(key)}`;
        const json = await fetchJsonWithTimeout(url, {}, 6000);
        const models = parseGeminiApiModelsResponse(json);
        if (models.length > 0) return models;
      } catch (err) {
        lastErr = err;
      }
    }
    if (lastErr) throw lastErr;
    return [];
  }

  if (provider === "openai") {
    const key = (cfg.openaiApiKey || process.env.OPENAI_API_KEY || "").trim();
    if (!key) return [];
    const json = await fetchJsonWithTimeout(
      "https://api.openai.com/v1/models",
      { Authorization: `Bearer ${key}` },
      6000
    );
    return parseOpenAiApiModelsResponse(json);
  }

  if (provider === "anthropic") {
    const key = (cfg.anthropicApiKey || process.env.ANTHROPIC_API_KEY || "").trim();
    if (!key) return [];
    const json = await fetchJsonWithTimeout(
      "https://api.anthropic.com/v1/models?limit=100",
      {
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
      },
      6000
    );
    return parseAnthropicApiModelsResponse(json);
  }

  // custom (OpenAI compatible)
  const baseUrl = (cfg.customBaseUrl || process.env.CUSTOM_BASE_URL || "").trim().replace(/\/+$/, "");
  const key = (cfg.customApiKey || process.env.CUSTOM_API_KEY || "").trim();
  if (!baseUrl) return [];
  if (!key && !isLocalOrLanBaseUrl(baseUrl)) return [];

  const headers: Record<string, string> = {};
  if (key) headers.Authorization = `Bearer ${key}`;
  const json = await fetchJsonWithTimeout(`${baseUrl}/models`, headers, 6000);
  return parseOpenAiCompatibleModelsResponse(json);
}

async function execCliOutput(binaryPath: string, args: string[], timeout: number): Promise<string> {
  const lower = binaryPath.toLowerCase();
  const useShell = process.platform === "win32" && (lower.endsWith(".cmd") || lower.endsWith(".bat"));
  try {
    const res = await execFileAsync(binaryPath, args, {
      encoding: "utf-8",
      timeout,
      windowsHide: true,
      shell: useShell,
    });
    return `${res.stdout || ""}\n${res.stderr || ""}`;
  } catch (err: any) {
    const combined = `${err?.stdout || ""}\n${err?.stderr || ""}`.trim();
    if (combined) {
      return combined;
    }
    throw err;
  }
}

function readNaoncodeLocalModels(home: string): ModelOption[] {
  const selectedIds: string[] = [];
  const selectedFiles = [
    path.join(home, ".naoncode", "selected-model"),
    path.join(home, ".nmscode", "selected-model"),
  ];
  for (const file of selectedFiles) {
    try {
      if (fs.existsSync(file)) {
        const val = fs.readFileSync(file, "utf-8").trim();
        if (val && !selectedIds.includes(val)) {
          selectedIds.push(val);
        }
      }
    } catch {
      // ignore
    }
  }

  const parsedFromModelsJson: ModelOption[] = [];
  const modelsJsonPath = path.join(home, ".naoncode", "models.json");
  try {
    if (fs.existsSync(modelsJsonPath)) {
      const raw = JSON.parse(fs.readFileSync(modelsJsonPath, "utf-8"));
      const list = Array.isArray(raw)
        ? raw
        : Array.isArray(raw?.models)
        ? raw.models
        : Array.isArray(raw?.data)
        ? raw.data
        : [];
      for (const item of list) {
        if (typeof item === "string" && item.trim()) {
          parsedFromModelsJson.push({ id: item.trim(), label: `${item.trim()} (NAON AI Gateway)` });
        } else if (item && typeof item === "object") {
          const id = String(item.id || item.name || "").trim();
          if (id) {
            const label = String(item.label || item.displayName || "").trim();
            parsedFromModelsJson.push({ id, label: label || `${id} (NAON AI Gateway)` });
          }
        }
      }
    }
  } catch {
    // ignore malformed models.json
  }

  const models: ModelOption[] = [];
  const seen = new Set<string>();
  const primarySelected = selectedIds[0];

  for (const id of selectedIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    const fromJson = parsedFromModelsJson.find((m) => m.id === id);
    const baseLabel = fromJson ? fromJson.label : `${id} (NAON AI Gateway)`;
    models.push({
      id,
      label: id === primarySelected ? `${baseLabel} · 현재 선택됨` : baseLabel,
    });
  }

  for (const m of parsedFromModelsJson) {
    if (!seen.has(m.id)) {
      seen.add(m.id);
      models.push(m);
    }
  }

  // Ensure default gateway model is available if only secondary selection was present
  if (models.length > 0 && !seen.has("qwen38-fn-NAON")) {
    models.push({ id: "qwen38-fn-NAON", label: "Qwen38-fn-NAON (NAON AI Gateway · 기본)" });
  }

  return models;
}

function mergeCliAliasesWithApiEntry(
  cliProvider: AiCliProvider,
  apiEntry?: ProviderModelCatalogEntry
): ModelOption[] {
  const aliases = CLI_TIMELESS_ALIASES[cliProvider] || [];
  const hasLiveApi = apiEntry && apiEntry.source === "live" && apiEntry.models.length > 0;
  if (!hasLiveApi) {
    return [];
  }
  const merged: ModelOption[] = [];
  const seen = new Set<string>();
  for (const a of aliases) {
    if (!seen.has(a.id)) {
      seen.add(a.id);
      merged.push({ ...a });
    }
  }
  for (const m of apiEntry.models) {
    if (!seen.has(m.id)) {
      seen.add(m.id);
      merged.push({ ...m });
    }
  }
  return merged;
}

async function fetchLiveCliModels(
  provider: AiCliProvider,
  binaries: Record<AiCliProvider, string>,
  apiEntries: Record<AiApiProvider, ProviderModelCatalogEntry>
): Promise<ModelOption[]> {
  if (provider === "agy") {
    const bin = binaries.agy;
    if (!bin) return [];
    const output = await execCliOutput(bin, ["models"], 6000);
    return parseAgyModelsOutput(output);
  }

  if (provider === "ollama") {
    const bin = binaries.ollama;
    if (!bin) return [];
    const output = await execCliOutput(bin, ["list"], 4000);
    return parseOllamaListOutput(output);
  }

  if (provider === "naoncode") {
    return readNaoncodeLocalModels(os.homedir());
  }

  if (provider === "claude") {
    return mergeCliAliasesWithApiEntry("claude", apiEntries.anthropic);
  }
  if (provider === "gemini") {
    return mergeCliAliasesWithApiEntry("gemini", apiEntries.gemini);
  }
  if (provider === "codex") {
    return mergeCliAliasesWithApiEntry("codex", apiEntries.openai);
  }

  return [];
}

// -----------------------------------------------------------------------------
// Refresh Orchestration (Daily-once + On-Demand)
// -----------------------------------------------------------------------------
function applyEntryFailureOrEmpty(
  prevEntry: ProviderModelCatalogEntry,
  errorMsg: string | undefined,
  dateKey: string,
  checkedAt: string
): ProviderModelCatalogEntry {
  // Preserve prior live/cached models as "cache" so offline/transient failures never regress to fallback
  if ((prevEntry.source === "live" || prevEntry.source === "cache") && prevEntry.models.length > 0) {
    return {
      models: prevEntry.models.map((m) => ({ ...m })),
      source: "cache",
      checkedAt,
      dateKey,
      ...(errorMsg ? { error: errorMsg } : {}),
    };
  }
  return {
    models: prevEntry.models.map((m) => ({ ...m })),
    source: "fallback",
    checkedAt,
    dateKey,
    ...(errorMsg ? { error: errorMsg } : {}),
  };
}

export async function refreshModelCatalogWithFetchers(
  options: RefreshModelCatalogOptions = {},
  hooks?: ModelCatalogFetcherHooks
): Promise<AiModelCatalogCache> {
  const now = options.now || new Date();
  const todayKey = getLocalDateKey(now);
  const current = getCachedModelCatalog();

  if (!options.force && current.lastRefreshDateKey === todayKey) {
    return current;
  }

  const scope = options.scope || "all";
  const targetApis: AiApiProvider[] =
    scope === "cli"
      ? []
      : options.apiProviders && options.apiProviders.length > 0
      ? options.apiProviders
      : API_PROVIDERS;
  const targetClis: AiCliProvider[] =
    scope === "api"
      ? []
      : options.cliProviders && options.cliProviders.length > 0
      ? options.cliProviders
      : CLI_PROVIDERS;

  const checkedAt = now.toISOString();
  const next = cloneCatalog(current);

  // 1. Refresh API providers first so CLI providers (claude/gemini/codex) can reuse live API models
  await Promise.all(
    targetApis.map(async (prov) => {
      try {
        const models = hooks?.fetchApi ? await hooks.fetchApi(prov) : await fetchLiveApiModels(prov);
        if (Array.isArray(models) && models.length > 0) {
          next.api[prov] = {
            models: models.map((m) => ({ id: m.id, label: m.label || m.id })),
            source: "live",
            checkedAt,
            dateKey: todayKey,
          };
        } else {
          next.api[prov] = applyEntryFailureOrEmpty(current.api[prov], undefined, todayKey, checkedAt);
        }
      } catch (err: any) {
        next.api[prov] = applyEntryFailureOrEmpty(
          current.api[prov],
          String(err?.message || err || "조회 실패"),
          todayKey,
          checkedAt
        );
      }
    })
  );

  // 2. Refresh CLI providers
  const binaries = hooks?.fetchCli ? ({} as Record<AiCliProvider, string>) : discoverCliBinaries();
  await Promise.all(
    targetClis.map(async (prov) => {
      try {
        const models = hooks?.fetchCli
          ? await hooks.fetchCli(prov, next.api)
          : await fetchLiveCliModels(prov, binaries, next.api);
        if (Array.isArray(models) && models.length > 0) {
          next.cli[prov] = {
            models: models.map((m) => ({ id: m.id, label: m.label || m.id })),
            source: "live",
            checkedAt,
            dateKey: todayKey,
          };
        } else {
          next.cli[prov] = applyEntryFailureOrEmpty(current.cli[prov], undefined, todayKey, checkedAt);
        }
      } catch (err: any) {
        next.cli[prov] = applyEntryFailureOrEmpty(
          current.cli[prov],
          String(err?.message || err || "조회 실패"),
          todayKey,
          checkedAt
        );
      }
    })
  );

  const isFullRefresh =
    scope === "all" && !options.apiProviders?.length && !options.cliProviders?.length;
  if (isFullRefresh || !next.lastRefreshDateKey) {
    next.lastRefreshDateKey = todayKey;
    next.lastRefreshAt = checkedAt;
  }

  memoryCatalogCache = next;
  saveCatalogToDisk(next);
  return cloneCatalog(next);
}

export async function ensureDailyModelCatalogRefresh(
  options: RefreshModelCatalogOptions = {},
  hooks?: ModelCatalogFetcherHooks
): Promise<AiModelCatalogCache> {
  const now = options.now || new Date();
  const todayKey = getLocalDateKey(now);
  const current = getCachedModelCatalog();

  if (!options.force && current.lastRefreshDateKey === todayKey) {
    return current;
  }

  if (inFlightRefresh && !options.force) {
    return inFlightRefresh;
  }

  const runPromise = refreshModelCatalogWithFetchers(options, hooks).finally(() => {
    if (inFlightRefresh === runPromise) {
      inFlightRefresh = null;
    }
  });

  if (!options.force) {
    inFlightRefresh = runPromise;
  }

  return runPromise;
}

export async function refreshSingleApiProviderModels(
  provider: AiApiProvider
): Promise<ProviderModelCatalogEntry> {
  const cliMirrorMap: Partial<Record<AiApiProvider, AiCliProvider>> = {
    anthropic: "claude",
    gemini: "gemini",
    openai: "codex",
  };
  const mirrorCli = cliMirrorMap[provider];
  const updated = await ensureDailyModelCatalogRefresh({
    force: true,
    scope: mirrorCli ? "all" : "api",
    apiProviders: [provider],
    cliProviders: mirrorCli ? [mirrorCli] : undefined,
  });
  return cloneEntry(updated.api[provider]);
}

export function triggerDailyRefreshInBackground(): boolean {
  if (!needsDailyModelCatalogRefresh()) {
    return false;
  }
  if (inFlightRefresh) {
    return true;
  }
  void ensureDailyModelCatalogRefresh({ force: false })
    .then((cat) => {
      const agyCount = cat.cli.agy?.models?.length || 0;
      console.log(
        `  🔄 [Model Catalog] 오늘(${cat.lastRefreshDateKey}) AI 모델 목록 최초 조회 및 캐시 저장 완료 (agy ${agyCount}종)`
      );
    })
    .catch((err) => {
      console.warn("  ⚠️ [Model Catalog] 백그라운드 모델 목록 조회 실패:", err?.message || err);
    });
  return true;
}

// -----------------------------------------------------------------------------
// Convenience Getters
// -----------------------------------------------------------------------------
export function getApiModelOptions(provider: AiApiProvider): ModelOption[] {
  const cat = getCachedModelCatalog();
  const entry = cat.api[provider];
  if (entry && entry.models.length > 0) {
    return entry.models.map((m) => ({ ...m }));
  }
  return FALLBACK_API_MODELS[provider].map((m) => ({ ...m }));
}

export function getCliModelOptions(provider: AiCliProvider): ModelOption[] {
  const cat = getCachedModelCatalog();
  const entry = cat.cli[provider];
  if (entry && entry.models.length > 0) {
    return entry.models.map((m) => ({ ...m }));
  }
  return FALLBACK_CLI_MODELS[provider].map((m) => ({ ...m }));
}

export function getDefaultModelForApiProvider(provider: AiApiProvider): string {
  const options = getApiModelOptions(provider);
  return options[0]?.id || FALLBACK_API_MODELS[provider][0]?.id || "";
}

export function getDefaultModelForCliProvider(provider: AiCliProvider): string {
  const options = getCliModelOptions(provider);
  return options[0]?.id || FALLBACK_CLI_MODELS[provider][0]?.id || "default";
}

export function getGeminiFallbackModels(primaryModel: string): string[] {
  const options = getApiModelOptions("gemini");
  const result: string[] = [];
  const pushUnique = (id: string) => {
    const trimmed = String(id || "").trim();
    if (trimmed && !result.includes(trimmed)) {
      result.push(trimmed);
    }
  };

  pushUnique(primaryModel);

  const flashModels = options
    .map((m) => m.id)
    .filter((id) => id.toLowerCase().includes("flash"));
  for (const fm of flashModels.slice(0, 3)) {
    pushUnique(fm);
  }

  for (const seed of FALLBACK_API_MODELS.gemini) {
    if (result.length >= 4) break;
    pushUnique(seed.id);
  }

  return result;
}

export function getModelCatalogSummary(): ModelCatalogSummary {
  const cat = getCachedModelCatalog();
  const todayKey = getLocalDateKey();
  return {
    lastRefreshDateKey: cat.lastRefreshDateKey,
    lastRefreshAt: cat.lastRefreshAt,
    todayKey,
    isTodayFresh: Boolean(cat.lastRefreshDateKey && cat.lastRefreshDateKey === todayKey),
    refreshing: Boolean(inFlightRefresh),
    api: cat.api,
    cli: cat.cli,
  };
}
