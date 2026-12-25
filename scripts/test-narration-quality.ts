import assert from "node:assert/strict";
import * as fs from "fs";
import * as path from "path";
import {
  buildNarrationWindows,
  buildVideoIntentPromptBlock,
  getNarration,
  resolveEffectiveVideoIntent,
  saveNarrationFile,
  stripInsertedMomentPrefix,
} from "../src/services/narrationService";
import {
  buildStyleGuidePromptBlock,
  extractStyleGuideFromEdits,
  getNarrationStyleGuide,
} from "../src/services/narrationStyleStore";
import { lintNarrationQuality } from "../src/services/narrationQualityLint";
import type { BrowsePlan, MomentsFile, NarrationFile } from "../src/types";

const DATA_DIR = path.resolve(__dirname, "..", "data");

function loadJson<T>(p: string): T {
  return JSON.parse(fs.readFileSync(p, "utf-8"));
}

function run() {
  console.log("=== 1. Real Scenario Windowing Check (ai-agent-verify-manage) ===");
  const verifyDir = path.join(DATA_DIR, "ai-agent-verify-manage");
  const verifyMomentsPath = fs.existsSync(path.join(verifyDir, "moments.orig.json"))
    ? path.join(verifyDir, "moments.orig.json")
    : fs.existsSync(path.join(verifyDir, "moments.body.json"))
    ? path.join(verifyDir, "moments.body.json")
    : path.join(verifyDir, "moments.json");
  const verifyMoments = loadJson<MomentsFile>(verifyMomentsPath);
  const verifyPlan = loadJson<BrowsePlan>(path.join(verifyDir, "browse-plan.json"));

  const windows = buildNarrationWindows(verifyMoments, verifyPlan, "ai-agent-verify-manage", "manual");
  assert.ok(windows.length > 0, "windows should not be empty");
  assert.ok(windows[0].isIntro === true, "first window must be intro");
  assert.ok(windows[windows.length - 1].isClosing === true, "last window must be marked isClosing");

  const obsWindows = windows.filter((w) => w.isObservation);
  console.log(`  Total windows: ${windows.length}, Observation windows: ${obsWindows.length}`);
  assert.ok(obsWindows.length >= 3, `expected >= 3 observation windows for long AI waits, got ${obsWindows.length}`);

  let maxWindowGapMs = 0;
  for (let i = 0; i < windows.length - 1; i++) {
    const gap = windows[i + 1].startMs - windows[i].startMs;
    if (gap > maxWindowGapMs) maxWindowGapMs = gap;
  }
  console.log(`  Max window-to-window start gap: ${(maxWindowGapMs / 1000).toFixed(1)}s`);
  assert.ok(maxWindowGapMs < 20000, `max window gap should be < 20s after 2-way split, got ${maxWindowGapMs}ms`);

  console.log("\n=== 2. Filter Toggle Merging & Close Absorption (smw-concept-and-flow / ai-agent-build-wiki-file) ===");
  const smwDir = path.join(DATA_DIR, "smw-concept-and-flow");
  if (fs.existsSync(path.join(smwDir, "moments.json"))) {
    const smwMoments = loadJson<MomentsFile>(path.join(smwDir, "moments.json"));
    const smwPlan = fs.existsSync(path.join(smwDir, "browse-plan.json"))
      ? loadJson<BrowsePlan>(path.join(smwDir, "browse-plan.json"))
      : null;
    const smwWindows = buildNarrationWindows(smwMoments, smwPlan, "smw-concept-and-flow", "manual");
    console.log(`  smw-concept-and-flow windows: ${smwWindows.length}`);
    assert.ok(smwWindows.length >= 3 && smwWindows.length <= 13, "expected compact grouped windows");
  }

  console.log("\n=== 3. Style Guide Extraction from User Edits ===");
  const extracted = extractStyleGuideFromEdits();
  console.log(
    `  Scanned ${extracted.scannedScenarios} edited scenarios -> extracted ${extracted.extractedExamplesCount} few-shot examples, ${extracted.guide.glossary.length} glossary terms`
  );
  assert.ok(extracted.scannedScenarios >= 10, "expected >= 10 edited scenarios scanned");
  assert.ok(extracted.extractedExamplesCount >= 4, "expected >= 4 few-shot examples extracted");
  const styleBlock = buildStyleGuidePromptBlock();
  assert.ok(styleBlock.includes("사용자 누적 스타일 가이드"), "style guide prompt block should be populated");
  const reloaded = getNarrationStyleGuide();
  assert.ok(reloaded.examples.length === extracted.guide.examples.length, "saved style guide should reload identically");

  console.log("\n=== 4. Narration Quality Lint Verification ===");
  const syntheticGapped: NarrationFile = {
    slug: "test-gap",
    voice: "ko-KR-SunHiNeural",
    rate: "+5%",
    enabled: true,
    showSubtitles: true,
    updatedAt: new Date().toISOString(),
    cues: [
      { id: 1, startMs: 200, endMs: 4200, text: "창을 닫고 돌아옵니다." },
      { id: 2, startMs: 26000, endMs: 29500, text: "결과를 확인합니다." },
    ],
  };
  const lintBefore = lintNarrationQuality(syntheticGapped, 32000);
  console.log(
    `  Synthetic gapped lint: gaps>=15s=${lintBefore.silenceGapsOver15s.length}, antiPatterns=${lintBefore.antiPatternHits.length}, maxSilence=${(lintBefore.maxSilenceGapMs / 1000).toFixed(1)}s`
  );
  assert.ok(lintBefore.silenceGapsOver15s.length > 0, "lint should catch >15s silence gaps");
  assert.ok(lintBefore.antiPatternHits.length > 0, "lint should catch anti-patterns");

  const syntheticClean: NarrationFile = {
    slug: "test",
    voice: "ko-KR-SunHiNeural",
    rate: "+5%",
    enabled: true,
    showSubtitles: true,
    updatedAt: new Date().toISOString(),
    introToc: {
      enabled: true,
      badge: "사용 매뉴얼",
      title: "테스트 안내",
      summary: "주요 기능 사용 방법을 안내합니다.",
      items: [{ title: "기능 확인", description: "기능 사용 절차를 안내합니다." }],
    },
    cues: [
      { id: 1, startMs: 200, endMs: 4200, text: "주요 기능을 안내합니다." },
      { id: 2, startMs: 4500, endMs: 9000, text: "원하는 기준의 필터를 선택하여 목록을 조회할 수 있습니다." },
    ],
  };
  const lintClean = lintNarrationQuality(syntheticClean, 12000);
  assert.strictEqual(lintClean.warnings.length, 0, `expected 0 warnings on clean script, got ${lintClean.warnings.join("; ")}`);

  console.log("\n=== 5. UI In-Place Sync & Server SSOT Protection Verification ===");
  const rootDir = path.resolve(__dirname, "..");
  const modsDir = path.join(rootDir, "dashboard", "modules");
  const modSources = fs.existsSync(modsDir)
    ? fs
        .readdirSync(modsDir)
        .filter((f) => f.endsWith(".js"))
        .map((f) => fs.readFileSync(path.join(modsDir, f), "utf-8"))
        .join("\n")
    : "";
  const appJs = fs.readFileSync(path.join(rootDir, "dashboard", "app.js"), "utf-8") + "\n" + modSources;
  assert.ok(appJs.includes("rEl.dataset.syncedVideoStartMs = String(nextRawStartMs)"), "app.js in-place update must sync syncedVideoStartMs");
  assert.ok(appJs.includes("startInput.value = nextAnchorSec"), "app.js in-place update must sync .cue-start-input value");
  assert.ok(appJs.includes("startInputUnchanged"), "app.js collectNarrationFromUI must preserve ms precision when start input is untouched");

  const srvTs = fs.readFileSync(path.join(rootDir, "scripts", "dashboard-server.ts"), "utf-8");
  assert.ok(srvTs.includes("existingDiskNarration.bakedIntroDurationMs"), "dashboard-server.ts /save must guard bakedIntroDurationMs from stale client payloads");

  // Verify ai-agent-verify-manage restored sync aligns cue #2..#27 with moments.json
  const verifyCurNarration = loadJson<NarrationFile>(path.join(verifyDir, "narration.json"));
  const verifyCurMoments = loadJson<MomentsFile>(path.join(verifyDir, "moments.json"));
  const firstClick = (verifyCurMoments.moments || []).find((m) => m.type === "click");
  assert.ok(firstClick, "expected first click in ai-agent-verify-manage moments.json");
  const cue2Start = Number(verifyCurNarration.cues?.[1]?.videoStartMs || 0);
  assert.ok(
    Math.abs(cue2Start - firstClick!.timestamp) <= 1000,
    `cue #2 (${cue2Start}ms) should align within 1s of first body click (${firstClick!.timestamp}ms)`
  );
  console.log(`  ✓ ai-agent-verify-manage cue #2 (${(cue2Start / 1000).toFixed(2)}s) aligns with first click (${(firstClick!.timestamp / 1000).toFixed(2)}s)`);

  console.log("\n=== 6. Video Intent Priority, Prompt Injection & Clear Persistence ===");
  assert.strictEqual(
    resolveEffectiveVideoIntent("수정 의도", "플랜 의도", "구 의도"),
    "수정 의도",
    "explicit options.briefHint should win"
  );
  assert.strictEqual(
    resolveEffectiveVideoIntent("", "플랜 의도", "구 의도"),
    "",
    "explicit empty options.briefHint should clear intent"
  );
  assert.strictEqual(
    resolveEffectiveVideoIntent(undefined, "플랜 의도", "구 의도"),
    "플랜 의도",
    "browsePlan.videoIntent should win over stale narration.briefHint"
  );
  assert.strictEqual(
    resolveEffectiveVideoIntent(undefined, undefined, "구 의도"),
    "구 의도",
    "existing.briefHint should be used as fallback"
  );

  const promptBlock = buildVideoIntentPromptBlock("결재선 지정 주의사항 강조");
  assert.ok(promptBlock.includes("[🎯 최우선 기획 기준"), "promptBlock must include priority header");
  assert.ok(promptBlock.includes("결재선 지정 주의사항 강조"), "promptBlock must include intent text");
  assert.strictEqual(buildVideoIntentPromptBlock(""), "", "empty intent must produce empty promptBlock");

  const tmpSlug = "__tmp_intent_test__";
  const tmpDir = path.join(DATA_DIR, tmpSlug);
  try {
    fs.mkdirSync(tmpDir, { recursive: true });
    const baseNar: NarrationFile = {
      slug: tmpSlug,
      voice: "ko-KR-SunHiNeural",
      rate: "+5%",
      pitch: "+0Hz",
      style: "manual",
      enabled: true,
      showSubtitles: true,
      showIntroToc: true,
      briefHint: "초기 의도",
      updatedAt: new Date().toISOString(),
      cues: [{ id: 1, startMs: 200, endMs: 2200, videoStartMs: 200, videoEndMs: 2200, text: "테스트 대본" }],
    };
    saveNarrationFile(tmpSlug, baseNar);
    assert.strictEqual(getNarration(tmpSlug)?.briefHint, "초기 의도");

    saveNarrationFile(tmpSlug, { ...baseNar, briefHint: "" });
    assert.strictEqual(
      getNarration(tmpSlug)?.briefHint,
      undefined,
      "saving with empty briefHint must delete briefHint on disk instead of resurrecting stale value"
    );
    console.log("  ✓ Video intent priority, prompt injection & clear persistence verified");
  } finally {
    if (fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  console.log("\n[7] Testing inserted clip moment prefix stripping...");
  assert.strictEqual(
    stripInsertedMomentPrefix("[삽입:smwcreateform] '저장' 버튼 클릭"),
    "'저장' 버튼 클릭",
    "must strip [삽입:<slug>] prefix cleanly"
  );
  assert.strictEqual(
    stripInsertedMomentPrefix("[삽입:smwcreateform]"),
    "",
    "prefix-only inserted marker must become empty string"
  );
  assert.strictEqual(
    stripInsertedMomentPrefix("'업무 흐름' 탭 클릭"),
    "'업무 흐름' 탭 클릭",
    "native moment description must remain unchanged"
  );
  console.log("  ✓ Inserted clip moment prefix stripping verified");

  console.log("\nALL NARRATION QUALITY TESTS PASSED!");
}

run();
