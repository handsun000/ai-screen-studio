/**
 * Screen Demo Studio - Dynamic Daily-Once AI Model Catalog Verification Suite
 *
 * Verifies:
 * 1. Pure parsers (agy, ollama, gemini, openai, anthropic, openai-compatible) & stale-model non-resurrection
 * 2. Daily-once cache lifecycle (Day 1 first run -> same-day skip -> Day 2 rollover -> force refresh -> offline preservation)
 * 3. Live environment refresh + persisted data/ai-models-cache.json + fast same-day cache hit
 * 4. Cross-file alignment (dashboard-server.ts <-> dashboard/app.js <-> aiClient.ts <-> .gitignore)
 */

import fs from "fs";
import os from "os";
import path from "path";
import {
  ensureDailyModelCatalogRefresh,
  getLocalDateKey,
  getModelCatalogSummary,
  parseAgyModelsOutput,
  parseAnthropicApiModelsResponse,
  parseGeminiApiModelsResponse,
  parseOllamaListOutput,
  parseOpenAiApiModelsResponse,
  parseOpenAiCompatibleModelsResponse,
  setModelCatalogCachePathForTesting,
} from "../src/services/modelCatalogService";
import { detectAvailableClis } from "../src/services/aiClient";

const ROOT_DIR = path.resolve(__dirname, "..");

function assert(condition: boolean, message: string) {
  if (!condition) {
    throw new Error(`[FAIL] ${message}`);
  }
  console.log(`  ✓ ${message}`);
}

async function runTests() {
  console.log("\n=======================================================");
  console.log("🧪 Running Dynamic AI Model Catalog Verification Suite");
  console.log("=======================================================\n");

  // -------------------------------------------------------------------------
  // [1/4] Pure Parsers & Filtering Verification
  // -------------------------------------------------------------------------
  console.log("[1/4] Verifying pure model output/API parsers...");

  const sampleAgyOut = [
    "Fetching available models...",
    "gemini-4-neon-high\tGemini 4 Neon (High)",
    "gemini-4-neon-low\tGemini 4 Neon (Low)",
    "claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)",
    "gemini-4-neon-high\tDuplicate Should Be Ignored",
  ].join("\n");
  const parsedAgy = parseAgyModelsOutput(sampleAgyOut);
  assert(parsedAgy.length === 3, `Parsed ${parsedAgy.length} unique agy models (deduped & ignored status line)`);
  assert(parsedAgy[0].id === "gemini-4-neon-high", "agy preserves CLI order without injecting stale models");
  assert(
    !parsedAgy.some((m) => m.id === "gemini-3.8-flash-low"),
    "agy parser does NOT resurrect removed gemini-3.8-flash-low"
  );

  const sampleOllamaOut = [
    "NAME                       ID              SIZE      MODIFIED",
    "qwen3:8b                   a1b2c3d4e5f6    5.2 GB    2 days ago",
    "llama3.3:latest            f6e5d4c3b2a1    42 GB     1 week ago",
  ].join("\n");
  const parsedOllama = parseOllamaListOutput(sampleOllamaOut);
  assert(parsedOllama.length === 2, `Parsed ${parsedOllama.length} ollama models`);
  assert(parsedOllama[0].id === "qwen3:8b" && parsedOllama[0].label.includes("5.2 GB"), "ollama size label formatted");

  const parsedGemini = parseGeminiApiModelsResponse({
    models: [
      { name: "models/gemini-2.0-flash", displayName: "Gemini 2.0 Flash", supportedGenerationMethods: ["generateContent"] },
      { name: "models/gemini-2.5-pro", displayName: "Gemini 2.5 Pro", supportedGenerationMethods: ["generateContent"] },
      { name: "models/gemini-2.5-flash", displayName: "Gemini 2.5 Flash", supportedGenerationMethods: ["generateContent"] },
      { name: "models/gemini-3.1-flash-lite-preview", displayName: "Gemini 3.1 Flash Lite", supportedGenerationMethods: ["generateContent"] },
      { name: "models/text-embedding-004", displayName: "Embedding", supportedGenerationMethods: ["embedContent"] },
      { name: "models/gemini-embedding-001", displayName: "Gemini Embedding", supportedGenerationMethods: ["embedContent", "generateContent"] },
      { name: "models/imagen-3.0-generate-002", displayName: "Imagen", supportedGenerationMethods: ["generateContent"] },
    ],
  });
  assert(parsedGemini.length === 4, `Gemini parser kept ${parsedGemini.length} chat/multimodal models & filtered embedding/imagen`);
  assert(parsedGemini[0].id === "gemini-3.1-flash-lite-preview", "Gemini newest version sorted first");
  assert(parsedGemini[1].id === "gemini-2.5-flash", "Gemini 2.5 Flash prioritized over 2.5 Pro");

  const parsedOpenAi = parseOpenAiApiModelsResponse({
    data: [
      { id: "gpt-4o", created: 1715000000 },
      { id: "gpt-5", created: 1750000000 },
      { id: "gpt-4o-realtime-preview", created: 1740000000 },
      { id: "tts-1", created: 1700000000 },
      { id: "text-embedding-3-large", created: 1705000000 },
      { id: "o4-mini", created: 1745000000 },
    ],
  });
  assert(parsedOpenAi.length === 3, `OpenAI parser kept ${parsedOpenAi.length} chat/reasoning models`);
  assert(parsedOpenAi[0].id === "gpt-5" && parsedOpenAi[1].id === "o4-mini", "OpenAI sorted by created desc");

  const parsedAnthropic = parseAnthropicApiModelsResponse({
    data: [{ id: "claude-sonnet-4-6", display_name: "Claude Sonnet 4.6" }],
  });
  assert(
    parsedAnthropic.length === 1 && parsedAnthropic[0].label === "Claude Sonnet 4.6 (claude-sonnet-4-6)",
    "Anthropic parser formats display_name"
  );

  const parsedCompat = parseOpenAiCompatibleModelsResponse({
    data: [{ id: "deepseek-chat" }, { id: "deepseek-reasoner" }],
  });
  assert(parsedCompat.length === 2, "OpenAI-compatible parser maps data[] IDs");

  // -------------------------------------------------------------------------
  // [2/4] Daily-Once Lifecycle & Offline Preservation (Isolated Temp Cache)
  // -------------------------------------------------------------------------
  console.log("\n[2/4] Testing daily-once refresh policy & offline preservation...");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sd-model-catalog-test-"));
  const tmpCachePath = path.join(tmpDir, "ai-models-cache.json");

  try {
    setModelCatalogCachePathForTesting(tmpCachePath);

    let apiFetchCount = 0;
    let cliFetchCount = 0;
    let shouldFail = false;

    const mockHooks = {
      fetchApi: async (prov: string) => {
        apiFetchCount++;
        if (shouldFail) throw new Error("network offline");
        return [{ id: `${prov}-live-v1`, label: `${prov} Live v1` }];
      },
      fetchCli: async (prov: string) => {
        cliFetchCount++;
        if (shouldFail) throw new Error("cli unavailable");
        return [{ id: `${prov}-cli-v1`, label: `${prov} CLI v1` }];
      },
    };

    const todayKey = getLocalDateKey();

    // Day 1 first run
    const cat1 = await ensureDailyModelCatalogRefresh({ force: false }, mockHooks);
    assert(apiFetchCount === 4 && cliFetchCount === 7, "Day 1 first run invokes API(4) + CLI(7) fetchers once");
    assert(cat1.lastRefreshDateKey === todayKey, `Cache lastRefreshDateKey set to today (${todayKey})`);
    assert(cat1.cli.agy.source === "live" && cat1.cli.agy.models[0].id === "agy-cli-v1", "agy live models saved");

    // Day 1 second run (same day -> MUST skip all fetchers!)
    const prevApiCount = apiFetchCount;
    const prevCliCount = cliFetchCount;
    const cat2 = await ensureDailyModelCatalogRefresh({ force: false }, mockHooks);
    assert(
      apiFetchCount === prevApiCount && cliFetchCount === prevCliCount,
      "Same-day second run skipped ALL external queries (0 fetcher calls)"
    );
    assert(cat2.lastRefreshDateKey === todayKey, "Same-day cache retained");

    // Day 2 rollover simulation: patch cache file lastRefreshDateKey to yesterday/past date
    const rawCached = JSON.parse(fs.readFileSync(tmpCachePath, "utf-8"));
    rawCached.lastRefreshDateKey = "2020-01-01";
    fs.writeFileSync(tmpCachePath, JSON.stringify(rawCached, null, 2), "utf-8");
    setModelCatalogCachePathForTesting(tmpCachePath);

    const catDay2 = await ensureDailyModelCatalogRefresh({ force: false }, mockHooks);
    assert(
      apiFetchCount === prevApiCount + 4 && cliFetchCount === prevCliCount + 7,
      "New day rollover triggered exactly 1 refresh"
    );
    assert(catDay2.lastRefreshDateKey === todayKey, "Day 2 rollover updated lastRefreshDateKey to today");

    // Force refresh on same day + offline error preservation
    shouldFail = true;
    const catOffline = await ensureDailyModelCatalogRefresh({ force: true }, mockHooks);
    assert(
      apiFetchCount === prevApiCount + 8 && cliFetchCount === prevCliCount + 14,
      "Force refresh executed even on same day"
    );
    assert(
      catOffline.cli.agy.source === "cache" && catOffline.cli.agy.models[0].id === "agy-cli-v1",
      "Offline error preserved prior live models as source='cache' instead of regressing to fallback"
    );
  } finally {
    setModelCatalogCachePathForTesting(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // -------------------------------------------------------------------------
  // [3/4] Real Environment Live Run & Disk Cache Persistence
  // -------------------------------------------------------------------------
  console.log("\n[3/4] Testing live local environment catalog refresh & same-day hit...");
  const liveCat = await ensureDailyModelCatalogRefresh({ force: true });
  const realCacheFile = path.join(ROOT_DIR, "data", "ai-models-cache.json");
  assert(fs.existsSync(realCacheFile), "Real data/ai-models-cache.json written to disk");
  const todayKey = getLocalDateKey();
  assert(liveCat.lastRefreshDateKey === todayKey, `Real cache lastRefreshDateKey === ${todayKey}`);

  const clis = detectAvailableClis(true);
  const agyCli = clis.find((c) => c.id === "agy");
  if (agyCli?.installed) {
    assert(
      liveCat.cli.agy.source === "live" && liveCat.cli.agy.models.length > 0,
      `agy live models queried (${liveCat.cli.agy.models.length} models)`
    );
    assert(
      !liveCat.cli.agy.models.some((m) => m.id === "gemini-3.8-flash-low"),
      "agy live catalog has NO stale gemini-3.8-flash-low"
    );
  } else {
    console.log("  ℹ️ agy not installed in this environment — skipped agy live assertion");
  }

  const t0 = Date.now();
  const hitCat = await ensureDailyModelCatalogRefresh({ force: false });
  const hitMs = Date.now() - t0;
  assert(
    hitCat.lastRefreshAt === liveCat.lastRefreshAt && hitMs < 100,
    `Same-day subsequent call served instantly from cache (${hitMs}ms, unchanged timestamp)`
  );
  const summary = getModelCatalogSummary();
  assert(summary.isTodayFresh === true, "getModelCatalogSummary().isTodayFresh === true");

  // -------------------------------------------------------------------------
  // [4/4] Cross-file Alignment Check
  // -------------------------------------------------------------------------
  console.log("\n[4/4] Checking cross-file alignment (server <-> app.js <-> aiClient <-> .gitignore)...");
  const serverCode = fs.readFileSync(path.join(ROOT_DIR, "scripts", "dashboard-server.ts"), "utf-8");
  const modsDir = path.join(ROOT_DIR, "dashboard", "modules");
  const modSources = fs.existsSync(modsDir)
    ? fs
        .readdirSync(modsDir)
        .filter((f) => f.endsWith(".js"))
        .map((f) => fs.readFileSync(path.join(modsDir, f), "utf-8"))
        .join("\n")
    : "";
  const appJsCode = fs.readFileSync(path.join(ROOT_DIR, "dashboard", "app.js"), "utf-8") + "\n" + modSources;
  const aiClientCode = fs.readFileSync(path.join(ROOT_DIR, "src", "services", "aiClient.ts"), "utf-8");
  const gitignoreCode = fs.readFileSync(path.join(ROOT_DIR, ".gitignore"), "utf-8");

  assert(serverCode.includes('app.get("/api/ai-models"'), "server exposes GET /api/ai-models");
  assert(serverCode.includes('app.post("/api/ai-models/refresh"'), "server exposes POST /api/ai-models/refresh");
  assert(serverCode.includes("modelCatalog: getModelCatalogSummary()"), "server includes modelCatalog in responses");

  assert(!appJsCode.includes("fullCliCatalog"), "app.js removed hardcoded fullCliCatalog");
  assert(appJsCode.includes('"/api/ai-models/refresh"'), "app.js calls /api/ai-models/refresh");
  assert(appJsCode.includes('"#btn-refresh-ai-models"'), "app.js binds #btn-refresh-ai-models");
  assert(appJsCode.includes('"#ai-model-catalog-meta"'), "app.js updates #ai-model-catalog-meta");
  assert(appJsCode.includes('"#modal-api-model-select"'), "app.js uses #modal-api-model-select");
  assert(appJsCode.includes('"#modal-api-model-input"'), "app.js preserves #modal-api-model-input");

  assert(!aiClientCode.includes("DEFAULT_AGY_MODELS"), "aiClient.ts removed hardcoded DEFAULT_AGY_MODELS");
  assert(gitignoreCode.includes("data/ai-models-cache.json"), ".gitignore ignores data/ai-models-cache.json");

  console.log("\n=======================================================");
  console.log("🎉 All 4 dynamic model catalog verification suites passed! (0 errors)");
  console.log("=======================================================\n");
}

runTests().catch((err) => {
  console.error("\n❌ Model Catalog Test Suite Failed:", err);
  process.exit(1);
});
