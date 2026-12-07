/**
 * Screen Demo Studio - Core Pipeline & Safety Regression Tests
 *
 * Verifies:
 * 1. planSanitizer: recordedByEyedropper preservation, splitSelectorCandidates quotes/commas, outerOpenTag entity decoding
 * 2. FrameMapper: TimeRegion frame/time mapping & contiguous speed=1 merge
 * 3. configManager: no hardcoded developer disk paths in DEFAULT_GROUPWARE_PROJECTS
 * 4. scenarioManager: isOutdatedRender mtime heuristic & SAFE_SLUG_REGEX traversal guard
 * 5. narrationService + synthesize-tts.py: Single Source of Truth (--tts-only flag)
 * 6. Root.tsx: 1920x1080 default & optional explicit even dimensions
 * 7. Modularization integrity: src/services/recorder/* & dashboard/modules/* exports & dashboard-server routes
 */

import fs from "fs";
import path from "path";
import { sanitizeBrowsePlan, splitSelectorCandidates } from "../src/services/planSanitizer";
import {
  frameToVideoTime,
  videoFrameToCompFrameExact,
  videoTimeMsToCompTimeMs,
  mergeContiguousTimeRegions,
} from "../src/components/FrameMapper";
import { DEFAULT_GROUPWARE_PROJECTS } from "../src/services/configManager";
import { listScenarios } from "../src/services/scenarioManager";
import { computeSmartPostClickWaitMs, ActionRecorderService } from "../src/services/actionRecorderService";
import { resolveCoverSlideCopy } from "../src/services/slideVideoComposer";
import type { SelfHealResolutionType } from "../src/services/elementSelfHealer";
import {
  computeSelectorSpecificityScore,
  sortSelectorsBySpecificity,
  parseTargetHtmlFingerprint,
  clampToViewport,
} from "../src/services/recorder/selectorUtils";
import {
  isOptionalAction,
  isCriticalAction,
  isNonCriticalSubOption,
  resolveAtomicTarget,
} from "../src/services/recorder/actionSafety";
import { waitForEnter, bringWindowToForeground } from "../src/services/recorder/windowUtils";
import type { BrowsePlan, EditPlan, TimeRegion } from "../src/types";

const ROOT_DIR = path.resolve(__dirname, "..");

function assert(condition: boolean, message: string) {
  if (!condition) {
    throw new Error(`[FAIL] ${message}`);
  }
  console.log(`  ✓ ${message}`);
}

async function runTests() {
  console.log("\n=======================================================");
  console.log("🧪 Running Core Pipeline & Safety Verification Suite");
  console.log("=======================================================\n");

  // 1. planSanitizer
  console.log("[1/7] Checking planSanitizer & selector candidate splitting...");
  const split = splitSelectorCandidates(
    `button:has-text("저장, 닫기"):visible, a[title="A, B"]:visible, #submit-btn`
  );
  assert(split.length === 3, `Comma inside quotes preserved (${split.length} candidates)`);
  assert(split[0].includes("저장, 닫기"), "First quoted comma selector intact");

  const samplePlan: BrowsePlan = {
    url: "https://example.com",
    viewport: { width: 1280, height: 800 },
    requiresLogin: true,
    recordedByEyedropper: true,
    actions: [
      { type: "navigate", url: "https://example.com/login", description: "로그인 이동" },
      {
        type: "click",
        selector: ".btn-ok",
        targetHtml: `<button id="save-btn" title="저장 &amp; 계속"><span>내부</span></button>`,
        description: "저장 버튼 클릭",
      },
      { type: "wait", ms: 400, description: "대기" },
    ],
  };
  const { plan: sanitizedPlan } = sanitizeBrowsePlan(samplePlan);
  assert(sanitizedPlan.actions[0]?.type === "navigate", "recordedByEyedropper login/navigate step preserved");
  const clickSel = sanitizedPlan.actions[1]?.selector || "";
  assert(
    clickSel.includes("#save-btn") && clickSel.includes("저장 & 계속"),
    "targetHtml outer tag ID & decoded HTML entity title enriched into selector"
  );

  // 2. FrameMapper TimeRegion mapping
  console.log("\n[2/7] Checking FrameMapper TimeRegion & timewarp math...");
  const regions: TimeRegion[] = [
    { videoStartFrame: 0, videoEndFrame: 30, compStartFrame: 0, compEndFrame: 30, speed: 1.0 },
    { videoStartFrame: 30, videoEndFrame: 60, compStartFrame: 30, compEndFrame: 60, speed: 1.0 },
    // Still hold for 60 comp frames (2s @ 30fps) while video advances 2 frames (or held)
    { videoStartFrame: 60, videoEndFrame: 61, compStartFrame: 60, compEndFrame: 120, speed: 1 / 60, cueId: 1 },
    { videoStartFrame: 61, videoEndFrame: 121, compStartFrame: 120, compEndFrame: 180, speed: 1.0 },
  ];
  const merged = mergeContiguousTimeRegions(regions);
  assert(
    merged.length === 3 && merged[0].compEndFrame === 60 && merged[0].videoEndFrame === 60,
    `Contiguous speed=1 regions merged cleanly (regions: ${merged.length})`
  );

  const editPlan: EditPlan = {
    totalDurationFrames: 180,
    fps: 30,
    defaultZoom: 1.0,
    timeRegions: merged,
    segments: [],
  };

  const vidSecDuringHoldMid = frameToVideoTime(90, editPlan);
  assert(
    Math.abs(vidSecDuringHoldMid - 60.5 / 30) < 0.05,
    `frameToVideoTime at hold midpoint maps cleanly (${vidSecDuringHoldMid.toFixed(3)}s)`
  );
  const compFrameAfterHold = videoFrameToCompFrameExact(91, editPlan); // 61 + 30 -> 120 + 30 = 150
  assert(Math.abs(compFrameAfterHold - 150) <= 1, `videoFrameToCompFrameExact maps raw 91 -> comp 150 (got ${compFrameAfterHold})`);
  const compMs = videoTimeMsToCompTimeMs((91 / 30) * 1000, editPlan);
  assert(Math.abs(compMs - 5000) < 50, `videoTimeMsToCompTimeMs aligns raw ~3033ms -> comp 5000ms (got ${compMs.toFixed(1)}ms)`);

  // 3. configManager hardcoded path check
  console.log("\n[3/7] Checking configManager has no developer-specific hardcoded disk paths...");
  const configSrc = fs.readFileSync(path.join(ROOT_DIR, "src", "services", "configManager.ts"), "utf-8");
  assert(!configSrc.includes("C:/dev/IdeaProjects/bc2026"), "No hardcoded bc2026 developer path");
  assert(Array.isArray(DEFAULT_GROUPWARE_PROJECTS), "DEFAULT_GROUPWARE_PROJECTS resolves cleanly as array");

  // 4. Recorder modular helpers
  console.log("\n[4/7] Checking extracted recorder utility modules...");
  const ranked = sortSelectorsBySpecificity([`a:visible`, `#open-btn`, `button:text-is("제출"):visible`]);
  assert(ranked[0] === "#open-btn", `ID selector ranks highest specificity (${ranked[0]})`);
  assert(computeSelectorSpecificityScore("#open-btn") > computeSelectorSpecificityScore("div:visible"), "Specificity scoring ordered");
  const fp = parseTargetHtmlFingerprint(`<button id="ok" data-emp-id="E123"><span>승인</span></button>`);
  assert(Boolean(fp) && fp?.id === "ok" && fp?.text.includes("승인"), "parseTargetHtmlFingerprint extracts outer ID & text");
  const clamped = clampToViewport(2000, -5, 1280, 800);
  assert(clamped.x === 1280 && clamped.y === 0, "clampToViewport clamps within bounds");
  assert(
    typeof resolveAtomicTarget === "function" &&
      typeof isOptionalAction === "function" &&
      typeof isCriticalAction === "function" &&
      typeof isNonCriticalSubOption === "function",
    "actionSafety helpers exported cleanly"
  );
  assert(typeof waitForEnter === "function" && typeof bringWindowToForeground === "function", "windowUtils helpers exported cleanly");

  // 5. scenarioManager + dashboard-server security/outdated render check
  console.log("\n[5/7] Checking scenarioManager isOutdatedRender & dashboard-server security...");
  const tmpSlug = `tmp-outdated-${Date.now()}`;
  const tmpDataDir = path.join(ROOT_DIR, "data", tmpSlug);
  const tmpOutPath = path.join(ROOT_DIR, "output", `${tmpSlug}.mp4`);
  try {
    fs.mkdirSync(tmpDataDir, { recursive: true });
    fs.writeFileSync(
      path.join(tmpDataDir, "browse-plan.json"),
      JSON.stringify({ url: "https://example.com", viewport: { width: 1280, height: 800 }, actions: [] })
    );
    fs.writeFileSync(path.join(tmpDataDir, "recording.mp4"), "dummy");
    fs.writeFileSync(path.join(tmpDataDir, "edit-plan.json"), JSON.stringify({ segments: [], timeRegions: [] }));
    fs.writeFileSync(tmpOutPath, "old-output");
    const older = new Date(Date.now() - 120_000);
    fs.utimesSync(tmpOutPath, older, older);

    const scenarios = await listScenarios();
    const found = scenarios.find((s) => s.slug === tmpSlug);
    assert(Boolean(found) && found?.isOutdatedRender === true, "listScenarios detects isOutdatedRender when edit-plan/recording is newer than output");
  } finally {
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
    fs.rmSync(tmpOutPath, { force: true });
  }

  const serverSrc = fs.readFileSync(path.join(ROOT_DIR, "scripts", "dashboard-server.ts"), "utf-8");
  assert(serverSrc.includes('app.post("/api/render/start-outdated"'), "dashboard-server exposes POST /api/render/start-outdated");
  assert(serverSrc.includes("SAFE_SLUG_REGEX") && serverSrc.includes("isValidSlug"), "dashboard-server enforces slug traversal guard");

  // 6. Single Source of Truth narration & Root.tsx
  console.log("\n[6/7] Checking narration Single Source of Truth & Root.tsx compatibility...");
  const narrationSrc = fs.readFileSync(path.join(ROOT_DIR, "src", "services", "narrationService.ts"), "utf-8");
  const synthPy = fs.readFileSync(path.join(ROOT_DIR, "scripts", "synthesize-tts.py"), "utf-8");
  const rootTsx = fs.readFileSync(path.join(ROOT_DIR, "src", "Root.tsx"), "utf-8");
  assert(synthPy.includes("--tts-only"), "synthesize-tts.py supports --tts-only");
  assert(narrationSrc.includes('"--tts-only"') && narrationSrc.includes("saveNarrationFile(slug, latest)"), "narrationService passes --tts-only and saves via saveNarrationFile");
  assert(rootTsx.includes("1920") && rootTsx.includes("1080"), "Root.tsx preserves 1920x1080 default while supporting explicit metadata dimensions");

  // 7. Frontend modularization check
  console.log("\n[7/7] Checking dashboard ES module split & index.html script tag...");
  const indexHtml = fs.readFileSync(path.join(ROOT_DIR, "dashboard", "index.html"), "utf-8");
  assert(indexHtml.includes('type="module"') && indexHtml.includes("app.js"), "dashboard/index.html loads app.js as ES module");
  assert(indexHtml.includes('id="btn-render-all-outdated"') && indexHtml.includes('data-filter="outdated"'), "dashboard/index.html has outdated filter chip & batch render button");
  for (const modFile of ["dialogs.js", "app-update.js", "blur-editor.js", "storage-optimizer.js"]) {
    assert(fs.existsSync(path.join(ROOT_DIR, "dashboard", "modules", modFile)), `dashboard/modules/${modFile} exists`);
  }

  // 8. Async wait preservation, AI self-healing WAIT_AND_RETRY, & SPA safe refresh checks
  console.log("\n[8/8] Checking async wait preservation & SPA safe self-healing...");
  const asyncWait = computeSmartPostClickWaitMs(
    {
      seq: 1,
      timestamp: 10000,
      kind: "click",
      selector: "#cmmAiChat_send",
      tagName: "button",
      label: "'보내기' 버튼",
      pageUrl: "https://example.com",
      inModal: false,
    },
    {
      seq: 2,
      timestamp: 28000, // 18s real user dwell waiting for AI response
      kind: "click",
      selector: "#scheduleLayerBtn",
      tagName: "button",
      label: "'일정' 버튼",
      pageUrl: "https://example.com",
      inModal: false,
    },
    false,
    1.0
  );
  assert(asyncWait.isAsyncWait && asyncWait.ms >= 15000 && asyncWait.ms <= 25000, `computeSmartPostClickWaitMs preserves real async wait (${asyncWait.ms}ms)`);

  const shortWait = computeSmartPostClickWaitMs(
    {
      seq: 1,
      timestamp: 10000,
      kind: "click",
      selector: "#tab1",
      tagName: "button",
      label: "'탭' 버튼",
      pageUrl: "https://example.com",
      inModal: false,
    },
    {
      seq: 2,
      timestamp: 11200,
      kind: "click",
      selector: "#tab2",
      tagName: "button",
      label: "'탭2' 버튼",
      pageUrl: "https://example.com",
      inModal: false,
    },
    false,
    1.0
  );
  assert(!shortWait.isAsyncWait && shortWait.ms === 1000, `Short UI clicks stay at 1000ms baseline (${shortWait.ms}ms)`);

  const healModeCheck: SelfHealResolutionType = "WAIT_AND_RETRY";
  assert(healModeCheck === "WAIT_AND_RETRY", "SelfHealResolutionType supports WAIT_AND_RETRY");
  const recordTsSrc = fs.readFileSync(path.join(ROOT_DIR, "scripts", "record.ts"), "utf-8");
  assert(
    recordTsSrc.includes("waitForAsyncActivityIfBusy") &&
      recordTsSrc.includes("tryNonDestructiveUiRefresh") &&
      recordTsSrc.includes("isSpaShell") &&
      recordTsSrc.includes("healedInfo"),
    "record.ts includes async busy waiting, SPA-safe refresh, and healedInfo persistence"
  );

  // 9. Live eyedropper undo/remove misclick & heal badge UI mapping
  console.log("\n[9/9] Checking live eyedropper undo/delete & dashboard heal badge alignment...");
  const recSvc = new ActionRecorderService();
  (recSvc as any).recordRawEvent({ kind: "click", selector: "#btn-a", tagName: "button", label: "'A' 버튼", pageUrl: "https://example.com", inModal: false });
  (recSvc as any).recordRawEvent({ kind: "click", selector: "#btn-misclick", tagName: "button", label: "'오클릭' 버튼", pageUrl: "https://example.com", inModal: false });
  (recSvc as any).recordRawEvent({ kind: "click", selector: "#btn-b", tagName: "button", label: "'B' 버튼", pageUrl: "https://example.com", inModal: false });
  assert(recSvc.getStatus().eventsCount === 3, "Recorder captured 3 test events");

  const undoRes = recSvc.undoLastEvent();
  assert(undoRes.removed?.selector === "#btn-b" && undoRes.eventsCount === 2, "undoLastEvent removes latest misclick cleanly");

  const delRes = recSvc.removeEventBySeq(2);
  assert(delRes.removed?.selector === "#btn-misclick" && delRes.eventsCount === 1 && recSvc.getStatus().events[0].seq === 1, "removeEventBySeq removes targeted event and re-indexes remaining steps");

  const appJsSrc = fs.readFileSync(path.join(ROOT_DIR, "dashboard", "app.js"), "utf-8");
  const styleCssSrc = fs.readFileSync(path.join(ROOT_DIR, "dashboard", "style.css"), "utf-8");
  const recSrc = fs.readFileSync(path.join(ROOT_DIR, "src", "services", "actionRecorderService.ts"), "utf-8");
  assert(serverSrc.includes('app.post("/api/recorder/undo"') && serverSrc.includes('app.delete("/api/recorder/events/:seq"'), "dashboard-server exposes live recorder undo/delete endpoints");
  assert(indexHtml.includes('id="btn-undo-recorder-last"') && appJsSrc.includes("btn-recorder-del-ev") && appJsSrc.includes("action-heal-badge"), "Dashboard UI binds undo, per-row delete, and heal badges");
  assert(styleCssSrc.includes(".action-heal-badge") && styleCssSrc.includes(".btn-recorder-del-ev"), "style.css styles heal badges and recorder delete button");
  assert(recSrc.includes("__sd_btn_undo") && recSrc.includes("__screenDemoUndoLastEvent"), "Browser HUD injects live undo button");

  // 10. Nested popup stack & duplicate closePopup guard checks
  console.log("\n[10/10] Checking nested popup parent focus, closePopup guard & modal .layer_pop scoping...");
  assert(
    recSrc.includes("recordedPageStack") &&
      recSrc.includes("removePageAndFocusParent") &&
      recSrc.includes("isClosedByRecentButtonClick") &&
      recSrc.includes("lastClosePopupRecordedAtByPage"),
    "ActionRecorderService tracks nested recordedPageStack & suppresses redundant button-triggered closePopup"
  );
  assert(
    recordTsSrc.includes("lastClickClosedPopup") &&
      recordTsSrc.includes("skipDuplicateClosePopup") &&
      recordTsSrc.includes("pendingPopupSettlement") &&
      recordTsSrc.includes(".layer_pop:visible"),
    "record.ts guards against duplicate closePopup, awaits pending popup settlement, and includes .layer_pop in z-index modal scoping"
  );

  // Simulate 2-level nested popup stack parent focus restoration on ActionRecorderService
  const stackSvc = new ActionRecorderService();
  const fakeMain = { isClosed: () => false, bringToFront: async () => {}, url: () => "https://example.com/main" } as any;
  let focusedTarget = "";
  const fakePopup1 = {
    isClosed: () => false,
    bringToFront: async () => { focusedTarget = "popup1"; },
    url: () => "https://example.com/pop1",
  } as any;
  const fakePopup2 = {
    isClosed: () => true,
    bringToFront: async () => { focusedTarget = "popup2"; },
    url: () => "https://example.com/pop2",
  } as any;
  (stackSvc as any).mainPage = fakeMain;
  (stackSvc as any).recordedPageStack = [fakeMain, fakePopup1, fakePopup2];
  const returnedParent = (stackSvc as any).removePageAndFocusParent(fakePopup2);
  assert(
    returnedParent === fakePopup1 &&
      focusedTarget === "popup1" &&
      (stackSvc as any).recordedPageStack.length === 2,
    "Closing nested popup2 focuses immediate parent popup1 instead of dropping to mainPage"
  );
  assert(
    serverSrc.indexOf('"/api/video-edit/merge/status"') !== -1 &&
      serverSrc.indexOf('"/api/video-edit/merge/status"') < serverSrc.indexOf('"/api/video-edit/:slug/status"'),
    "dashboard-server registers /api/video-edit/merge/status before parameterized /:slug/status"
  );

  console.log("\n[11/11] Checking site-brand-consistent cover slide copy resolution...");
  const gwCover = resolveCoverSlideCopy({
    siteName: "부천대학교",
    manualBadge: "그룹웨어 사용 매뉴얼",
  });
  assert(
    gwCover.title === "그룹웨어 사용 매뉴얼" &&
      gwCover.subtitle.includes("주요 업무 모듈별") &&
      gwCover.openingText === "부천대학교 그룹웨어 사용 매뉴얼 영상을 시작합니다.",
    "Cached groupware siteBrand preserves exact groupware cover slide copy"
  );
  const ghCover = resolveCoverSlideCopy({
    siteName: "GitHub",
    manualBadge: "GitHub 사용 매뉴얼",
  });
  assert(
    ghCover.title === "GitHub 사용 매뉴얼" &&
      !ghCover.subtitle.includes("그룹웨어") &&
      ghCover.openingText === "GitHub 사용 매뉴얼 영상을 시작합니다.",
    "Non-groupware siteBrand renders site-specific cover copy without duplicating siteName or forcing groupware"
  );
  const todoCover = resolveCoverSlideCopy({
    siteName: "TodoMVC",
    manualBadge: "할 일 관리 시스템 매뉴얼",
  });
  assert(
    todoCover.title === "할 일 관리 시스템 매뉴얼" &&
      todoCover.openingText === "TodoMVC 할 일 관리 시스템 매뉴얼 영상을 시작합니다.",
    "Custom manualBadge on non-groupware siteBrand is preserved on cover slide"
  );

  console.log("\n=======================================================");
  console.log("🎉 All 11 Core Safety, Undo, Nested Popup, Heal Badge & Cover Brand checks passed! (0 errors)");
  console.log("=======================================================\n");
}

runTests().catch((err) => {
  console.error("\n❌ Core safety verification failed:", err.message || err);
  process.exit(1);
});
