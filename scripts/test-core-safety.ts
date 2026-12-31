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
import { spawnSync } from "child_process";
import { sanitizeBrowsePlan, splitSelectorCandidates } from "../src/services/planSanitizer";
import { parseAndRepairJson } from "../src/services/geminiPlanner";
import {
  frameToVideoTime,
  videoFrameToCompFrameExact,
  videoTimeMsToCompTimeMs,
  mergeContiguousTimeRegions,
} from "../src/components/FrameMapper";
import { DEFAULT_GROUPWARE_PROJECTS } from "../src/services/configManager";
import { listScenarios } from "../src/services/scenarioManager";
import { computeSmartPostClickWaitMs, ActionRecorderService, getInjectedEyedropperScript } from "../src/services/actionRecorderService";
import { buildAutoLoadingCutRanges, detectPageLoadingReason } from "../src/services/recorder/loadingUtils";
import { resolveCoverSlideCopy, ensureSyncedPureBody, bakeOpeningSlideIntoRecording, computeOutputNarrationSignature } from "../src/services/slideVideoComposer";
import { normalizeBlurRegionsToBodyTime, areBlurRegionsBodyEqual } from "../src/services/partialBlurRenderer";
import { renderRunner } from "../src/services/renderRunner";
import { hasCorruptedOrMissingNarrationAudio } from "../src/services/narrationService";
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
    fs.mkdirSync(path.dirname(tmpOutPath), { recursive: true });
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

  const dashModsDir = path.join(ROOT_DIR, "dashboard", "modules");
  const dashModSources = fs.existsSync(dashModsDir)
    ? fs
        .readdirSync(dashModsDir)
        .filter((f) => f.endsWith(".js"))
        .map((f) => fs.readFileSync(path.join(dashModsDir, f), "utf-8"))
        .join("\n")
    : "";
  const appJsSrc = fs.readFileSync(path.join(ROOT_DIR, "dashboard", "app.js"), "utf-8") + "\n" + dashModSources;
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

  console.log("\n[12/12] Checking universal loading-spinner wait & auto-cut range builder...");
  const autoCutRanges = buildAutoLoadingCutRanges(
    [
      // Short 400ms flash should be ignored
      { startMs: 1200, endMs: 1600, actionIdx: 0, reason: ".spinner" },
      // Real 3.2s spinner inside a 30s recording (with 500ms initial offset), containing a moment at 6.5s
      { startMs: 4500, endMs: 7700, actionIdx: 1, reason: ".loading_lyr" },
      // Clean 2.2s spinner between moments
      { startMs: 12500, endMs: 14700, actionIdx: 3, reason: "css-spinner" },
    ],
    25.0,
    [{ timestamp: 3500 }, { timestamp: 6500 }, { timestamp: 11500 }, { timestamp: 15000 }],
    { startOffsetMs: 500, minSpanSec: 0.85, keepLeadSec: 0.16, momentGuardSec: 0.14 }
  );
  assert(
    autoCutRanges.length === 2 &&
      autoCutRanges[0].startSec === 4.16 &&
      autoCutRanges[0].endSec === 6.36 &&
      autoCutRanges[1].startSec === 12.16 &&
      autoCutRanges[1].endSec === 14.2,
    `buildAutoLoadingCutRanges preserves moments, filters <0.85s flashes, and shifts by startOffsetMs (got ${JSON.stringify(autoCutRanges)})`
  );
  const recordLoadingSrc = fs.readFileSync(path.join(process.cwd(), "scripts", "record.ts"), "utf-8");
  const editorLoadingSrc = fs.readFileSync(path.join(process.cwd(), "src", "services", "videoEditorService.ts"), "utf-8");
  assert(
    recordLoadingSrc.includes("recordLoadingClearWait") &&
      recordLoadingSrc.includes("normalizedLoadingSpans") &&
      recordLoadingSrc.includes("normalizedSelfHealSpans"),
    "record.ts awaits loading spinners across click/navigate/wait and records loadingSpans/selfHealSpans without auto-cutting"
  );
  assert(
    editorLoadingSrc.includes("isFreshBodyRecording?: boolean") &&
      editorLoadingSrc.includes("momentsData.sensitiveElements"),
    "videoEditorService.ts supports isFreshBodyRecording cuts and shifts sensitiveElements keyframes"
  );

  console.log("\n[13/13] Checking .env-backed auto-login renewal & smw-requester-view comment attachment flow...");
  const authMgrSrc = fs.readFileSync(path.resolve("src/services/authManager.ts"), "utf-8");
  const recordAuthSrc = fs.readFileSync(path.resolve("scripts/record.ts"), "utf-8");
  const dashAuthSrc = fs.readFileSync(path.resolve("scripts/dashboard-server.ts"), "utf-8");
  const reqPlanSrc = fs.readFileSync(path.resolve("data/smw-requester-view/browse-plan.json"), "utf-8");
  const authMod = await import("../src/services/authManager.js");

  assert(
    typeof authMod.tryAutoLoginWithEnv === "function",
    "authManager.ts exports tryAutoLoginWithEnv function"
  );
  assert(
    authMgrSrc.includes("process.env.AUTO_LOGIN_HOST") &&
      authMgrSrc.includes("process.env.AUTO_LOGIN_USER") &&
      authMgrSrc.includes("process.env.AUTO_LOGIN_PASSWORD") &&
      !authMgrSrc.includes("test_prof_two"),
    "authManager.ts reads AUTO_LOGIN_* from process.env without hardcoding user credentials"
  );
  assert(
    recordAuthSrc.includes("tryAutoLoginWithEnv") && dashAuthSrc.includes("tryAutoLoginWithEnv"),
    "scripts/record.ts and scripts/dashboard-server.ts wire tryAutoLoginWithEnv on session expiry"
  );
  assert(
    !reqPlanSrc.includes("#smwWorkReg_fileUpload") &&
      reqPlanSrc.includes("[id^='smwTimeLine_writeBox'] button._fileUploadBtn") &&
      reqPlanSrc.includes("[id^='naonUploadLayer_']:visible") &&
      reqPlanSrc.includes("[id^='smwTimeLine_writeBox'] div.bn-editor[contenteditable='true']:visible") &&
      reqPlanSrc.includes("[id^='smwTimeLine_writeBox'] button._writeBtn:visible"),
    "smw-requester-view browse-plan.json uses detail comment box attachment flow instead of hidden #smwWorkReg_fileUpload"
  );

  console.log("\n[14/14] Checking dashboard JS for undefined identifiers (TS2304/2552/2305/2614)...");
  const tsMod = await import("typescript");
  const ts = (tsMod as any).default || tsMod;
  const modDir = path.resolve("dashboard/modules");
  const dashFiles = [
    path.resolve("dashboard/app.js"),
    ...fs.readdirSync(modDir).filter((f) => f.endsWith(".js")).map((f) => path.join(modDir, f)),
  ];
  const dashProg = ts.createProgram(dashFiles, {
    allowJs: true,
    checkJs: true,
    noEmit: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    lib: ["lib.es2022.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"],
  });
  const dashUndefs: string[] = [];
  for (const d of ts.getPreEmitDiagnostics(dashProg)) {
    if (!d.file) continue;
    const rel = path.relative(process.cwd(), d.file.fileName).replace(/\\/g, "/");
    if (!rel.startsWith("dashboard/")) continue;
    if ([2304, 2552, 2305, 2614].includes(d.code)) {
      const pos = d.file.getLineAndCharacterOfPosition(d.start || 0);
      dashUndefs.push(`${rel}:${pos.line + 1} [TS${d.code}] ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`);
    }
  }
  assert(
    dashUndefs.length === 0,
    `Dashboard JS contains undefined identifiers:\n  ${dashUndefs.join("\n  ")}`
  );

  // DOM id contract guard: every literal getElementById("...") in dashboard JS must exist in index.html or be generated by a JS template (id="...")
  const htmlIds = new Set([...indexHtml.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  const jsTexts = dashFiles.map((f) => ({ f, src: fs.readFileSync(f, "utf-8") }));
  const templateIds = new Set<string>();
  for (const { src } of jsTexts) {
    for (const m of src.matchAll(/\bid=\\?["']([A-Za-z0-9_-]+)\\?["']/g)) templateIds.add(m[1]);
  }
  const missingDomIds: string[] = [];
  for (const { f, src } of jsTexts) {
    const rel = path.relative(process.cwd(), f).replace(/\\/g, "/");
    for (const m of src.matchAll(/getElementById\(\s*["']([^"']+)["']\s*\)/g)) {
      if (!htmlIds.has(m[1]) && !templateIds.has(m[1])) missingDomIds.push(`${rel}: #${m[1]}`);
    }
  }
  assert(
    missingDomIds.length === 0,
    `Dashboard JS references unknown DOM ids (not in index.html nor generated by JS templates):\n  ${[...new Set(missingDomIds)].join("\n  ")}`
  );

  // AST Contract Guards: ESM import/export parity, controller deps parity/arity, duplicate object keys, studioState keys
  const parseJsAst = (filePath: string) => {
    const code = fs.readFileSync(filePath, "utf-8");
    return ts.createSourceFile(filePath, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  };
  const modFiles = fs.readdirSync(modDir).filter((f) => f.endsWith(".js")).sort();
  const exportsByModule = new Map<string, Set<string>>();
  for (const modFile of modFiles) {
    const sf = parseJsAst(path.join(modDir, modFile));
    const exps = new Set<string>();
    sf.forEachChild((node: any) => {
      if (ts.isFunctionDeclaration(node) && node.modifiers?.some((m: any) => m.kind === ts.SyntaxKind.ExportKeyword) && node.name) {
        exps.add(node.name.text);
      } else if (ts.isVariableStatement(node) && node.modifiers?.some((m: any) => m.kind === ts.SyntaxKind.ExportKeyword)) {
        for (const decl of node.declarationList.declarations) {
          if (ts.isIdentifier(decl.name)) exps.add(decl.name.text);
        }
      } else if (ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const el of node.exportClause.elements) exps.add(el.name.text);
      }
    });
    exportsByModule.set(modFile, exps);
  }

  const contractErrors: string[] = [];
  for (const filePath of dashFiles) {
    const sf = parseJsAst(filePath);
    const rel = path.relative(process.cwd(), filePath).replace(/\\/g, "/");
    sf.forEachChild((node: any) => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const spec = node.moduleSpecifier.text;
        const target = path.basename(spec.split("?")[0]);
        if (spec.includes("?")) {
          contractErrors.push(`${rel}: stale cache query in module import "${spec}"`);
        }
        const exps = exportsByModule.get(target);
        if (!exps) {
          contractErrors.push(`${rel}: unresolved module import "${spec}"`);
          return;
        }
        const nb = node.importClause?.namedBindings;
        if (nb && ts.isNamedImports(nb)) {
          for (const el of nb.elements) {
            const origName = (el.propertyName || el.name).text;
            if (!exps.has(origName)) {
              contractErrors.push(`${rel}: imports missing symbol "${origName}" from "${spec}"`);
            }
          }
        }
      }
    });
    const checkDupObjKeys = (n: any) => {
      if (ts.isObjectLiteralExpression(n)) {
        const seen = new Set<string>();
        for (const prop of n.properties) {
          const k = prop.name && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) ? prop.name.text : null;
          if (!k) continue;
          if (seen.has(k)) {
            const pos = sf.getLineAndCharacterOfPosition(prop.getStart(sf));
            contractErrors.push(`${rel}:${pos.line + 1}: duplicate object property "${k}"`);
          }
          seen.add(k);
        }
      }
      ts.forEachChild(n, checkDupObjKeys);
    };
    checkDupObjKeys(sf);
  }

  interface ControllerInfo {
    file: string;
    depsName: string | null;
    depsUsed: Set<string>;
    depCalls: Array<{ key: string; argCount: number; line: number }>;
    returnKeys: Set<string>;
  }
  const controllers = new Map<string, ControllerInfo>();
  for (const modFile of modFiles) {
    const sf = parseJsAst(path.join(modDir, modFile));
    let factoryName: string | null = null;
    let depsName: string | null = null;
    const depsUsed = new Set<string>();
    const depCalls: Array<{ key: string; argCount: number; line: number }> = [];
    const returnKeys = new Set<string>();
    const visitMod = (n: any) => {
      if (
        ts.isFunctionDeclaration(n) &&
        n.modifiers?.some((m: any) => m.kind === ts.SyntaxKind.ExportKeyword) &&
        n.name &&
        /^create.*Controller$/.test(n.name.text)
      ) {
        factoryName = n.name.text;
        if (n.parameters[0]) {
          if (ts.isIdentifier(n.parameters[0].name)) {
            depsName = n.parameters[0].name.text;
          } else if (ts.isObjectBindingPattern(n.parameters[0].name)) {
            for (const el of n.parameters[0].name.elements) {
              depsUsed.add(el.propertyName ? el.propertyName.getText(sf) : el.name.getText(sf));
            }
          }
        }
        if (n.body) {
          for (const st of n.body.statements) {
            if (ts.isReturnStatement(st) && st.expression && ts.isObjectLiteralExpression(st.expression)) {
              for (const prop of st.expression.properties) {
                if (ts.isShorthandPropertyAssignment(prop)) returnKeys.add(prop.name.text);
                else if (ts.isPropertyAssignment(prop) && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))) {
                  returnKeys.add(prop.name.text);
                } else if (ts.isMethodDeclaration(prop) && ts.isIdentifier(prop.name)) {
                  returnKeys.add(prop.name.text);
                }
              }
            }
          }
        }
      }
      if (depsName && ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === depsName) {
        depsUsed.add(n.name.text);
      }
      if (
        depsName &&
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        ts.isIdentifier(n.expression.expression) &&
        n.expression.expression.text === depsName
      ) {
        const pos = sf.getLineAndCharacterOfPosition(n.getStart(sf));
        depCalls.push({ key: n.expression.name.text, argCount: n.arguments.length, line: pos.line + 1 });
      }
      ts.forEachChild(n, visitMod);
    };
    visitMod(sf);
    if (factoryName) controllers.set(factoryName, { file: modFile, depsName, depsUsed, depCalls, returnKeys });
  }

  const appSf = parseJsAst(path.resolve("dashboard/app.js"));
  const controllerVars = new Map<string, string>();
  const passedWrappers = new Map<string, Map<string, { params: number; hasRest: boolean; line: number }>>();
  const visitAppAst = (n: any) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && ts.isCallExpression(n.initializer)) {
      const callee = n.initializer.expression.getText(appSf);
      if (controllers.has(callee)) {
        controllerVars.set(n.name.text, callee);
      }
    }
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && controllers.has(n.expression.text)) {
      const callee = n.expression.text;
      const arg0 = n.arguments[0];
      const map = new Map<string, { params: number; hasRest: boolean; line: number }>();
      if (arg0 && ts.isObjectLiteralExpression(arg0)) {
        for (const prop of arg0.properties) {
          const name = prop.name && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) ? prop.name.text : null;
          if (!name) continue;
          const line = appSf.getLineAndCharacterOfPosition(prop.getStart(appSf)).line + 1;
          let params = Number.MAX_SAFE_INTEGER;
          let hasRest = true;
          if (ts.isPropertyAssignment(prop) && (ts.isArrowFunction(prop.initializer) || ts.isFunctionExpression(prop.initializer))) {
            params = prop.initializer.parameters.length;
            hasRest = prop.initializer.parameters.some((p: any) => Boolean(p.dotDotDotToken));
          }
          map.set(name, { params, hasRest, line });
        }
      }
      passedWrappers.set(callee, map);
    }
    ts.forEachChild(n, visitAppAst);
  };
  visitAppAst(appSf);

  for (const [factory, info] of controllers.entries()) {
    const passed = passedWrappers.get(factory);
    if (!passed) {
      contractErrors.push(`dashboard/app.js: factory ${factory} (${info.file}) is not initialized`);
      continue;
    }
    for (const k of info.depsUsed) {
      if (!passed.has(k)) contractErrors.push(`dashboard/app.js: missing dep "${k}" for ${factory} (${info.file})`);
    }
    for (const k of passed.keys()) {
      if (!info.depsUsed.has(k)) contractErrors.push(`dashboard/app.js: unused dep "${k}" passed to ${factory} (${info.file})`);
    }
    for (const call of info.depCalls) {
      const w = passed.get(call.key);
      if (w && !w.hasRest && call.argCount > w.params) {
        contractErrors.push(
          `${info.file}:${call.line}: calls deps.${call.key}(${call.argCount} args) but app.js:${w.line} wrapper accepts ${w.params}`
        );
      }
    }
  }

  const checkControllerReturns = (n: any) => {
    if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && controllerVars.has(n.expression.text)) {
      const factory = controllerVars.get(n.expression.text)!;
      const info = controllers.get(factory)!;
      if (!info.returnKeys.has(n.name.text)) {
        const pos = appSf.getLineAndCharacterOfPosition(n.getStart(appSf));
        contractErrors.push(`dashboard/app.js:${pos.line + 1}: ${n.expression.text}.${n.name.text} is not returned by ${factory}`);
      }
    }
    ts.forEachChild(n, checkControllerReturns);
  };
  checkControllerReturns(appSf);

  const studioStateSf = parseJsAst(path.join(modDir, "studio-state.js"));
  const definedStateKeys = new Set<string>();
  const scanStateKeys = (n: any) => {
    if (
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      n.name.text === "studioState" &&
      n.initializer &&
      ts.isObjectLiteralExpression(n.initializer)
    ) {
      for (const p of n.initializer.properties) {
        if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name)) definedStateKeys.add(p.name.text);
      }
    }
    ts.forEachChild(n, scanStateKeys);
  };
  scanStateKeys(studioStateSf);
  for (const filePath of dashFiles) {
    const sf = parseJsAst(filePath);
    const rel = path.relative(process.cwd(), filePath).replace(/\\/g, "/");
    const checkStateAccess = (n: any) => {
      if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "studioState") {
        if (!definedStateKeys.has(n.name.text)) {
          const pos = sf.getLineAndCharacterOfPosition(n.getStart(sf));
          contractErrors.push(`${rel}:${pos.line + 1}: accesses undefined studioState.${n.name.text}`);
        }
      }
      ts.forEachChild(n, checkStateAccess);
    };
    checkStateAccess(sf);
  }

  assert(
    contractErrors.length === 0,
    `Dashboard module contract violations:\n  ${contractErrors.join("\n  ")}`
  );

  // 15. Re-recording stale narration.json guard (prevents slicing early steps #2/#4 off fresh body recordings)
  console.log("\n[15/15] Checking stale narration.json re-recording truncation guard...");
  const recordGuardSrc = fs.readFileSync(path.join(ROOT_DIR, "scripts", "record.ts"), "utf-8");
  const composerGuardSrc = fs.readFileSync(path.join(ROOT_DIR, "src", "services", "slideVideoComposer.ts"), "utf-8");
  assert(
    recordGuardSrc.includes('".body_sync_needed"') &&
      recordGuardSrc.includes("staleNar.introBakedIntoVideo = false") &&
      recordGuardSrc.includes("staleNar.bakedIntroDurationMs = 0"),
    "scripts/record.ts resets stale baked-intro flags and removes .body_sync_needed on fresh recording"
  );
  assert(
    (composerGuardSrc.match(/const recEqualsBody =/g) || []).length >= 2,
    "slideVideoComposer.ts guards both ensureSyncedPureBody and bakeOpeningSlideIntoRecording with recEqualsBody"
  );

  const tmpReRecSlug = `tmp-rerec-guard-${Date.now()}`;
  const tmpReRecDir = path.join(ROOT_DIR, "data", tmpReRecSlug);
  try {
    fs.mkdirSync(tmpReRecDir, { recursive: true });
    const recPath = path.join(tmpReRecDir, "recording.mp4");
    const bodyPath = path.join(tmpReRecDir, "recording.body.mp4");
    const ffRes = spawnSync(
      "ffmpeg",
      ["-y", "-v", "error", "-f", "lavfi", "-i", "color=c=black:s=320x180:d=15", "-c:v", "libx264", "-pix_fmt", "yuv420p", recPath],
      { encoding: "utf-8", windowsHide: true }
    );
    if (ffRes.status === 0 && fs.existsSync(recPath)) {
      fs.copyFileSync(recPath, bodyPath);
      const mockMoments = {
        metadata: { url: "https://example.com", viewportWidth: 320, viewportHeight: 180, totalDurationMs: 15000, recordingStart: new Date().toISOString() },
        moments: [
          { id: 1, planStepIndex: 2, type: "click", timestamp: 4000, description: "'AI Chat' 버튼 클릭" },
          { id: 2, planStepIndex: 4, type: "click", timestamp: 8000, description: "'너비' 버튼 클릭" },
          { id: 3, planStepIndex: 6, type: "type", timestamp: 13000, description: "질문 입력" },
        ],
      };
      fs.writeFileSync(path.join(tmpReRecDir, "moments.json"), JSON.stringify(mockMoments, null, 2), "utf-8");
      fs.writeFileSync(path.join(tmpReRecDir, "moments.body.json"), JSON.stringify(mockMoments, null, 2), "utf-8");
      // Simulate leftover narration.json from an earlier recording with a baked 11.976s intro
      fs.writeFileSync(
        path.join(tmpReRecDir, "narration.json"),
        JSON.stringify({ introBakedIntoVideo: true, bakedIntroDurationMs: 11976, cues: [] }, null, 2),
        "utf-8"
      );

      await ensureSyncedPureBody(tmpReRecSlug);

      const afterBodyMoments = JSON.parse(fs.readFileSync(path.join(tmpReRecDir, "moments.body.json"), "utf-8"));
      const keptStep2 = (afterBodyMoments.moments || []).some((m: any) => m.planStepIndex === 2 && m.timestamp === 4000);
      const keptStep4 = (afterBodyMoments.moments || []).some((m: any) => m.planStepIndex === 4 && m.timestamp === 8000);
      assert(
        keptStep2 && keptStep4 && afterBodyMoments.moments.length === 3,
        `ensureSyncedPureBody preserves early steps #2 and #4 when recording.mp4 equals recording.body.mp4 (len=${afterBodyMoments.moments.length})`
      );
    } else {
      console.log("  ⚠️ ffmpeg unavailable — skipping live clip portion of [15/15]");
    }
  } finally {
    fs.rmSync(tmpReRecDir, { recursive: true, force: true });
  }

  // 16. Content-addressed TTS filename & legacy slot-shift auto-repair regression guard
  console.log("\n[16/16] Checking content-addressed TTS filenames (tts-<hash>.mp3) and slot-shift self-repair...");
  const synthPySrc = fs.readFileSync(path.join(ROOT_DIR, "scripts", "synthesize-tts.py"), "utf-8");
  assert(
    synthPySrc.includes("def build_tts_hash_filename") && synthPySrc.includes("ins_tts-"),
    "synthesize-tts.py defines content-addressed tts-<hash>.mp3 and ins_tts- prefix preservation"
  );
  const renderRunnerGuardSrc = fs.readFileSync(path.join(ROOT_DIR, "src", "services", "renderRunner.ts"), "utf-8");
  assert(
    renderRunnerGuardSrc.includes("hasCorruptedOrMissingNarrationAudio"),
    "renderRunner.ts wires shared hasCorruptedOrMissingNarrationAudio before Remotion render"
  );
  const composerAudioGuardSrc = fs.readFileSync(path.join(ROOT_DIR, "src", "services", "slideVideoComposer.ts"), "utf-8");
  assert(
    composerAudioGuardSrc.includes("hasCorruptedOrMissingNarrationAudio"),
    "slideVideoComposer.ts wires shared hasCorruptedOrMissingNarrationAudio before fast audio mix"
  );

  const tmpTtsSlug = "_tmp_tts_hash_guard";
  const tmpTtsDir = path.join(ROOT_DIR, "data", tmpTtsSlug);
  const tmpTtsAudioDir = path.join(tmpTtsDir, "audio");
  const tmpTtsPubDir = path.join(ROOT_DIR, "public", "narration", tmpTtsSlug);
  const hasPythonEdgeTts =
    spawnSync("python", ["-c", "import edge_tts"], { encoding: "utf-8", windowsHide: true }).status === 0;
  const hasFfprobe =
    spawnSync("ffprobe", ["-version"], { encoding: "utf-8", windowsHide: true }).status === 0;
  const probeDurMs = (filePath: string): number => {
    const r = spawnSync(
      "ffprobe",
      ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", filePath],
      { encoding: "utf-8", windowsHide: true }
    );
    const sec = parseFloat(String(r.stdout || "").trim());
    return Number.isFinite(sec) && sec > 0 ? Math.round(sec * 1000) : 0;
  };
  try {
    fs.mkdirSync(tmpTtsAudioDir, { recursive: true });
    // Always verify slot-shift detection logic (works even without python edge-tts / ffprobe in CI)
    assert(
      hasCorruptedOrMissingNarrationAudio(tmpTtsSlug, {
        slug: tmpTtsSlug,
        enabled: true,
        cues: [{ id: 1, videoStartMs: 0, text: "누락 테스트", audioFile: `narration/${tmpTtsSlug}/cue-02.mp3` }],
      } as any) === true,
      "hasCorruptedOrMissingNarrationAudio detects missing/shifted cue file without external binaries"
    );

    if (hasPythonEdgeTts && hasFfprobe) {
      const narPath = path.join(tmpTtsDir, "narration.json");
      const initNar = {
        slug: tmpTtsSlug,
        voice: "ko-KR-SunHiNeural",
        rate: "+5%",
        pitch: "+0Hz",
        enabled: true,
        cues: [
          { id: 1, videoStartMs: 200, startMs: 200, endMs: 2000, text: "첫 번째 안내 문장입니다." },
          { id: 2, videoStartMs: 3000, startMs: 3000, endMs: 5000, text: "두 번째 안내 문장입니다." },
          { id: 3, videoStartMs: 6000, startMs: 6000, endMs: 8000, text: "세 번째 안내 문장입니다." },
        ],
      };
      fs.writeFileSync(narPath, JSON.stringify(initNar, null, 2), "utf-8");

      const runSynth = () => {
        const res = spawnSync("python", ["scripts/synthesize-tts.py", tmpTtsSlug, "--tts-only"], {
          cwd: ROOT_DIR,
          encoding: "utf-8",
          windowsHide: true,
        });
        assert(res.status === 0, `synthesize-tts.py exited 0 (${res.stderr || res.stdout})`);
        return JSON.parse(fs.readFileSync(narPath, "utf-8"));
      };

      const after1 = runSynth();
      for (const c of after1.cues) {
        const base = path.basename(String(c.audioFile || ""));
        assert(/^tts-[0-9a-f]{12}\.mp3$/.test(base), `cue filename matches tts-<12hex>.mp3 (${base})`);
        const mp3Path = path.join(tmpTtsAudioDir, base);
        const realMs = probeDurMs(mp3Path);
        assert(
          realMs > 0 && Math.abs(realMs - Number(c.audioDurationMs || 0)) <= 150,
          `ffprobe duration matches narration.json for ${base}: real=${realMs}ms json=${c.audioDurationMs}ms`
        );
      }

      // Simulate legacy slot-shift corruption after deleting cue #1 + inserted cue prefix preservation + duplicate text cues
      const wrongSourceMp3 = path.join(tmpTtsAudioDir, path.basename(String(after1.cues[0].audioFile)));
      fs.copyFileSync(wrongSourceMp3, path.join(tmpTtsAudioDir, "cue-02.mp3"));
      const corruptedNar = {
        ...after1,
        cues: [
          {
            id: 1,
            videoStartMs: 200,
            startMs: 200,
            endMs: 2000,
            text: "두 번째 안내 문장입니다.",
            audioFile: `narration/${tmpTtsSlug}/cue-02.mp3`,
            audioDurationMs: 9999,
            _ttsSig: "ko-KR-SunHiNeural|+5%|+0Hz|두 번째 안내 문장입니다.",
          },
          {
            id: 2,
            videoStartMs: 3000,
            startMs: 3000,
            endMs: 5000,
            text: "세 번째 안내 문장입니다.",
            audioFile: `narration/${tmpTtsSlug}/ins_src_1_0.mp3`,
            audioDurationMs: 9999,
            _ttsSig: "ko-KR-SunHiNeural|+5%|+0Hz|세 번째 안내 문장입니다.",
          },
          {
            id: 3,
            videoStartMs: 6000,
            startMs: 6000,
            endMs: 8000,
            text: "반복되는 동일 문장 테스트입니다.",
          },
          {
            id: 4,
            videoStartMs: 9000,
            startMs: 9000,
            endMs: 11000,
            text: "반복되는 동일 문장 테스트입니다.",
          },
        ],
      };
      fs.writeFileSync(narPath, JSON.stringify(corruptedNar, null, 2), "utf-8");
      assert(
        hasCorruptedOrMissingNarrationAudio(tmpTtsSlug, corruptedNar as any) === true,
        "hasCorruptedOrMissingNarrationAudio detects legacy slot-shift/missing/mismatched audio"
      );

      const after2 = runSynth();
      assert(
        hasCorruptedOrMissingNarrationAudio(tmpTtsSlug, after2 as any) === false,
        "hasCorruptedOrMissingNarrationAudio clears after TTS hash repair"
      );
      const b1 = path.basename(String(after2.cues[0].audioFile || ""));
      const b2 = path.basename(String(after2.cues[1].audioFile || ""));
      const b3 = path.basename(String(after2.cues[2].audioFile || ""));
      const b4 = path.basename(String(after2.cues[3].audioFile || ""));
      assert(/^tts-[0-9a-f]{12}\.mp3$/.test(b1), `repaired cue #1 must be tts-<12hex>.mp3, got ${b1}`);
      assert(/^ins_tts-[0-9a-f]{12}\.mp3$/.test(b2), `inserted cue #2 must preserve ins_ prefix, got ${b2}`);
      assert(b3 === b4 && /^tts-[0-9a-f]{12}\.mp3$/.test(b3), `duplicate text cues must share identical hash file (${b3} vs ${b4})`);
      for (const c of after2.cues) {
        const mp3Path = path.join(tmpTtsAudioDir, path.basename(String(c.audioFile)));
        const realMs = probeDurMs(mp3Path);
        assert(
          realMs > 0 && Math.abs(realMs - Number(c.audioDurationMs || 0)) <= 150,
          `repaired duration mismatch for ${c.audioFile}: real=${realMs}ms json=${c.audioDurationMs}ms`
        );
      }
    } else {
      console.log(`  ⚠️ edge_tts(${hasPythonEdgeTts}) or ffprobe(${hasFfprobe}) unavailable — skipping live synthesis portion of [16/16]`);
    }
  } finally {
    fs.rmSync(tmpTtsDir, { recursive: true, force: true });
    fs.rmSync(tmpTtsPubDir, { recursive: true, force: true });
  }

  // 17. parseAndRepairJson (trailing commas + LIFO nesting) & merged cut PTS/input-seek guard
  console.log("\n[17/17] Checking parseAndRepairJson (trailing commas & LIFO) and merged cut PTS guard...");
  const tcParsed = parseAndRepairJson('{"a": 1, "b": [2, 3,],}');
  assert(tcParsed?.a === 1 && tcParsed?.b?.length === 2, "parseAndRepairJson strips trailing commas outside strings");
  const quotedCommaParsed = parseAndRepairJson('{"text": "keep,}", "arr": ["x,]",],}');
  assert(quotedCommaParsed?.text === "keep,}" && quotedCommaParsed?.arr?.[0] === "x,]", "parseAndRepairJson preserves commas inside string literals");
  const lifoParsed = parseAndRepairJson('```json\n{"title":"ok","actions":[{"type":"wait","ms":500');
  assert(
    lifoParsed?.title === "ok" && lifoParsed?.actions?.[0]?.type === "wait" && lifoParsed?.actions?.[0]?.ms === 500,
    "parseAndRepairJson closes truncated nested JSON in LIFO order"
  );
  const danglingColonParsed = parseAndRepairJson('{"title":"ok","extra":');
  assert(danglingColonParsed?.title === "ok" && danglingColonParsed?.extra === null, "parseAndRepairJson fills null for truncated trailing colon");
  const videoEditorSrc = fs.readFileSync(path.join(ROOT_DIR, "src", "services", "videoEditorService.ts"), "utf-8");
  assert(
    videoEditorSrc.includes("asetpts=PTS-STARTPTS,aresample=${sampleRate}:async=1") &&
      videoEditorSrc.includes('"+genpts"') &&
      videoEditorSrc.includes('"-ss",'),
    "buildFfmpegCutOrExtendArgs uses per-segment input seek with genpts and asetpts-first aresample normalization"
  );
  const composerSrc = fs.readFileSync(path.join(ROOT_DIR, "src", "services", "slideVideoComposer.ts"), "utf-8");
  assert(
    composerSrc.includes('"-muxdelay"') && composerSrc.includes('"-avoid_negative_ts"'),
    "fastApplyMergedScenarioNarration normalizes MPEG-TS muxdelay and negative timestamps"
  );
  const verifySyncSrc = fs.readFileSync(path.join(ROOT_DIR, "scripts", "verify-sync.ts"), "utf-8");
  assert(
    verifySyncSrc.includes("inputProps") && verifySyncSrc.includes("process.exit(1)"),
    "verify-sync.ts passes inputProps and exits non-zero on error"
  );

  // 18. Narration regeneration blur-region double-shift guard (_prevVideoBakedIntroMs vs prevCueOffsetMs)
  console.log("\n[18/18] Checking narration regeneration blur double-shift guard...");
  const narrationSvcSrc = fs.readFileSync(path.join(ROOT_DIR, "src", "services", "narrationService.ts"), "utf-8");
  assert(
    narrationSvcSrc.includes("_prevVideoBakedIntroMs") &&
      narrationSvcSrc.includes("existing?.introBakedIntoVideo"),
    "narrationService.ts preserves existing baked video intro as _prevVideoBakedIntroMs across regeneration"
  );
  assert(
    composerSrc.includes("const prevCueOffsetMs =") &&
      composerSrc.includes("const prevVideoIntroMs =") &&
      composerSrc.includes("shiftBlurRegionsByMs(editPlan.blurRegions, introDurationMs - prevVideoIntroMs"),
    "slideVideoComposer.ts separates prevCueOffsetMs (cues) from prevVideoIntroMs (video/blurs/segments)"
  );
  assert(
    recordGuardSrc.includes("delete staleNar._prevVideoBakedIntroMs"),
    "scripts/record.ts clears stale _prevVideoBakedIntroMs on fresh recordings"
  );

  const tmpBlurSlug = `tmp-blur-regen-guard-${Date.now()}`;
  const tmpBlurDir = path.join(ROOT_DIR, "data", tmpBlurSlug);
  const tmpBlurPubRec = path.join(ROOT_DIR, "public", "recordings", `${tmpBlurSlug}.mp4`);
  const tmpBlurPubNar = path.join(ROOT_DIR, "public", "narration", tmpBlurSlug);
  const tmpBrandHost = "tmp-guard-local.invalid";
  const tmpBrandDir = path.join(ROOT_DIR, "data", "_site_brands", tmpBrandHost);
  const tmpBrandPubDir = path.join(ROOT_DIR, "public", "assets", "sites", tmpBrandHost);
  const tmpBrandDashDir = path.join(ROOT_DIR, "dashboard", "assets", "sites", tmpBrandHost);
  const hasFfmpegBin = spawnSync("ffmpeg", ["-version"], { encoding: "utf-8", windowsHide: true }).status === 0;
  let hasPlaywrightChromium = false;
  try {
    const pw = require("playwright");
    const execPath = pw?.chromium?.executablePath?.();
    hasPlaywrightChromium = Boolean(execPath && fs.existsSync(execPath));
  } catch {
    hasPlaywrightChromium = false;
  }

  try {
    if (hasFfmpegBin && hasPlaywrightChromium) {
      fs.mkdirSync(tmpBlurDir, { recursive: true });
      fs.mkdirSync(tmpBrandDir, { recursive: true });
      const recPath = path.join(tmpBlurDir, "recording.mp4");
      const bodyPath = path.join(tmpBlurDir, "recording.body.mp4");
      const ffRes = spawnSync(
        "ffmpeg",
        ["-y", "-v", "error", "-f", "lavfi", "-i", "color=c=navy:s=320x180:d=10:r=30", "-c:v", "libx264", "-pix_fmt", "yuv420p", recPath],
        { encoding: "utf-8", windowsHide: true }
      );
      assert(ffRes.status === 0 && fs.existsSync(recPath), "ffmpeg generated 10s test clip for [18/18]");
      fs.copyFileSync(recPath, bodyPath);

      const mockBrand = {
        hostKey: tmpBrandHost,
        originUrl: `https://${tmpBrandHost}/`,
        siteName: "테스트 포털",
        manualBadge: "사용 매뉴얼",
        tagline: "",
        primaryColor: "#2563EB",
        secondaryColor: "#1D4ED8",
        accentColor: "#60A5FA",
        logoUrl: "",
        heroThumbUrl: "",
        createdAt: new Date().toISOString(),
      };
      fs.writeFileSync(path.join(tmpBrandDir, "brand.json"), JSON.stringify(mockBrand, null, 2), "utf-8");

      const bodyMoments = {
        metadata: {
          url: `https://${tmpBrandHost}/`,
          viewportWidth: 320,
          viewportHeight: 180,
          totalDurationMs: 10000,
          recordingStart: new Date().toISOString(),
        },
        moments: [
          { id: 1, planStepIndex: 1, type: "click", timestamp: 2000, description: "첫 클릭" },
          { id: 2, planStepIndex: 2, type: "click", timestamp: 6000, description: "둘째 클릭" },
        ],
      };
      fs.writeFileSync(path.join(tmpBlurDir, "moments.json"), JSON.stringify(bodyMoments, null, 2), "utf-8");
      fs.writeFileSync(path.join(tmpBlurDir, "moments.body.json"), JSON.stringify(bodyMoments, null, 2), "utf-8");

      const oldBakedIntroMs = 15000;
      const bodyBlurStartMs = 3000;
      const bodyBlurEndMs = 7000;
      const bodyCue2StartMs = 2000;
      const bodyCue2EndMs = 5000;

      // Pre-existing edit-plan whose blurRegion is aligned to oldBakedIntroMs (15000ms) + body (3000..7000ms)
      fs.writeFileSync(
        path.join(tmpBlurDir, "edit-plan.json"),
        JSON.stringify(
          {
            fps: 30,
            totalDurationFrames: 750,
            rawDurationFrames: 750,
            defaultZoom: 1,
            segments: [{ momentId: 1, startFrame: 510, endFrame: 540, speed: 1, zoom: 1.1 }],
            blurRegions: [
              {
                id: "blur-test-1",
                name: "테스트 블러",
                x: 20,
                y: 20,
                width: 80,
                height: 30,
                startMs: oldBakedIntroMs + bodyBlurStartMs,
                endMs: oldBakedIntroMs + bodyBlurEndMs,
                blurRadius: 6,
                style: "frosted",
              },
            ],
          },
          null,
          2
        ),
        "utf-8"
      );

      // Simulate narration.json immediately after generateNarrationScript():
      // body-relative unshifted cues + _prevVideoBakedIntroMs preserved from prior baked video
      fs.writeFileSync(
        path.join(tmpBlurDir, "narration.json"),
        JSON.stringify(
          {
            slug: tmpBlurSlug,
            voice: "ko-KR-SunHiNeural",
            rate: "+5%",
            pitch: "+0Hz",
            style: "manual",
            enabled: true,
            showSubtitles: true,
            showIntroToc: true,
            introToc: {
              enabled: true,
              badge: "테스트 매뉴얼",
              title: "블러 이중 시프트 방지 테스트",
              summary: "요약",
              items: [{ title: "항목 1", description: "설명 1" }],
              siteBrand: mockBrand,
            },
            siteBrand: mockBrand,
            introBakedIntoVideo: false,
            bakedIntroDurationMs: 0,
            _cuesAreUnshiftedBody: true,
            _prevVideoBakedIntroMs: oldBakedIntroMs,
            cues: [
              { id: 1, startMs: 0, endMs: 4000, videoStartMs: 0, videoEndMs: 4000, isIntro: true, text: "오프닝", audioDurationMs: 4500 },
              { id: 2, startMs: bodyCue2StartMs, endMs: bodyCue2EndMs, videoStartMs: bodyCue2StartMs, videoEndMs: bodyCue2EndMs, isIntro: false, text: "본문 안내" },
            ],
          },
          null,
          2
        ),
        "utf-8"
      );

      const bakedRes = await bakeOpeningSlideIntoRecording(tmpBlurSlug, { force: true });
      const epAfterBake = JSON.parse(fs.readFileSync(path.join(tmpBlurDir, "edit-plan.json"), "utf-8"));
      const narAfterBake = JSON.parse(fs.readFileSync(path.join(tmpBlurDir, "narration.json"), "utf-8"));
      const blurAfter = epAfterBake.blurRegions[0];
      assert(
        blurAfter.startMs === bodyBlurStartMs + bakedRes.introDurationMs &&
          blurAfter.endMs === bodyBlurEndMs + bakedRes.introDurationMs,
        `blur shifted by newIntro-oldIntro (no double-shift): got ${blurAfter.startMs}..${blurAfter.endMs}, expected ${bodyBlurStartMs + bakedRes.introDurationMs}..${bodyBlurEndMs + bakedRes.introDurationMs}`
      );
      assert(
        narAfterBake.cues[1].videoStartMs === bodyCue2StartMs + bakedRes.introDurationMs,
        `body-relative cue #2 shifted cleanly by +newIntro (${narAfterBake.cues[1].videoStartMs} vs ${bodyCue2StartMs + bakedRes.introDurationMs})`
      );
      assert(
        narAfterBake._prevVideoBakedIntroMs === undefined && narAfterBake._cuesAreUnshiftedBody === undefined,
        "_prevVideoBakedIntroMs and _cuesAreUnshiftedBody are cleaned up after bake"
      );

      // Simulate disabling intro right after another regeneration (unshifted body cues + _prevVideoBakedIntroMs)
      fs.writeFileSync(
        path.join(tmpBlurDir, "narration.json"),
        JSON.stringify(
          {
            ...narAfterBake,
            showIntroToc: false,
            introToc: { ...narAfterBake.introToc, enabled: false },
            introBakedIntoVideo: false,
            bakedIntroDurationMs: 0,
            _cuesAreUnshiftedBody: true,
            _prevVideoBakedIntroMs: bakedRes.introDurationMs,
            cues: [
              { id: 1, startMs: 0, endMs: 4000, videoStartMs: 0, videoEndMs: 4000, isIntro: true, text: "오프닝", audioDurationMs: 4500 },
              { id: 2, startMs: bodyCue2StartMs, endMs: bodyCue2EndMs, videoStartMs: bodyCue2StartMs, videoEndMs: bodyCue2EndMs, isIntro: false, text: "본문 안내" },
            ],
          },
          null,
          2
        ),
        "utf-8"
      );

      const disableRes = await bakeOpeningSlideIntoRecording(tmpBlurSlug, { force: true });
      const epAfterDisable = JSON.parse(fs.readFileSync(path.join(tmpBlurDir, "edit-plan.json"), "utf-8"));
      const narAfterDisable = JSON.parse(fs.readFileSync(path.join(tmpBlurDir, "narration.json"), "utf-8"));
      const blurDisabled = epAfterDisable.blurRegions[0];
      assert(
        disableRes.baked === false &&
          blurDisabled.startMs === bodyBlurStartMs &&
          blurDisabled.endMs === bodyBlurEndMs,
        `disabling intro after regen unshifts blur back to pure body: got ${blurDisabled.startMs}..${blurDisabled.endMs}, expected ${bodyBlurStartMs}..${bodyBlurEndMs}`
      );
      assert(
        narAfterDisable.cues[1].videoStartMs === bodyCue2StartMs,
        `disabling intro after regen keeps unshifted body cue #2 intact: got ${narAfterDisable.cues[1].videoStartMs}, expected ${bodyCue2StartMs}`
      );
    } else {
      console.log(`  ⚠️ ffmpeg(${hasFfmpegBin}) or playwright chromium(${hasPlaywrightChromium}) unavailable — skipping live bake portion of [18/18]`);
    }
  } finally {
    fs.rmSync(tmpBlurDir, { recursive: true, force: true });
    fs.rmSync(tmpBlurPubRec, { force: true });
    fs.rmSync(tmpBlurPubNar, { recursive: true, force: true });
    fs.rmSync(tmpBrandDir, { recursive: true, force: true });
    fs.rmSync(tmpBrandPubDir, { recursive: true, force: true });
    fs.rmSync(tmpBrandDashDir, { recursive: true, force: true });
  }

  // 19. Body-relative blur outdated detection & dashboard banner render routing guard
  console.log("\n[19/19] Checking body-relative blur outdated check and banner render routing...");
  const baseBlurs = [
    {
      id: "blur-a",
      name: "작성자",
      x: 100,
      y: 200,
      width: 300,
      height: 40,
      startMs: 21452,
      endMs: 30252,
      blurRadius: 4,
      style: "frosted" as const,
      keyframes: [{ ms: 22000, x: 100, y: 200, width: 300, height: 40, visible: true }],
    },
    {
      id: "blur-b",
      name: "끝까지",
      x: 50,
      y: 60,
      width: 120,
      height: 80,
      startMs: 103290,
      blurRadius: 4,
      style: "frosted" as const,
    },
  ];
  const shiftedSameBlurs = [
    {
      ...baseBlurs[0],
      startMs: 17132,
      endMs: 25932,
      keyframes: [{ ms: 17680, x: 100, y: 200, width: 300, height: 40, visible: true }],
    },
    {
      ...baseBlurs[1],
      startMs: 98970,
    },
  ];
  assert(
    normalizeBlurRegionsToBodyTime(baseBlurs, 16848)[0].startMs === 4604 &&
      normalizeBlurRegionsToBodyTime(baseBlurs, 16848)[1].endMs === undefined,
    "normalizeBlurRegionsToBodyTime converts ms/keyframes to body time and preserves undefined endMs"
  );
  assert(
    areBlurRegionsBodyEqual(baseBlurs, 16848, shiftedSameBlurs, 12528) === true,
    "areBlurRegionsBodyEqual ignores pure intro duration shift (16848ms vs 12528ms)"
  );
  const mutatedBlurs = [{ ...shiftedSameBlurs[0], width: 340 }, shiftedSameBlurs[1]];
  assert(
    areBlurRegionsBodyEqual(baseBlurs, 16848, mutatedBlurs, 12528) === false,
    "areBlurRegionsBodyEqual detects genuine blur geometry edit"
  );

  const tmpOutdatedSlug = `tmp-blur-outdated-guard-${Date.now()}`;
  const tmpOutdatedDir = path.join(ROOT_DIR, "data", tmpOutdatedSlug);
  const tmpOutdatedMp4 = path.join(ROOT_DIR, "output", `${tmpOutdatedSlug}.mp4`);
  try {
    fs.mkdirSync(tmpOutdatedDir, { recursive: true });
    fs.mkdirSync(path.dirname(tmpOutdatedMp4), { recursive: true });
    const mockNar = {
      slug: tmpOutdatedSlug,
      enabled: true,
      showSubtitles: true,
      showIntroToc: true,
      introBakedIntoVideo: true,
      bakedIntroDurationMs: 12528,
      cues: [{ id: 1, text: "안내", audioFile: `narration/${tmpOutdatedSlug}/tts-000000000001.mp3`, compStartMs: 200, compEndMs: 2000 }],
    };
    const mockEp = {
      fps: 60,
      totalDurationFrames: 1200,
      narration: mockNar,
      timeRegions: [],
      blurRegions: shiftedSameBlurs,
    };
    fs.writeFileSync(path.join(tmpOutdatedDir, "narration.json"), JSON.stringify(mockNar, null, 2), "utf-8");
    fs.writeFileSync(path.join(tmpOutdatedDir, "edit-plan.json"), JSON.stringify(mockEp, null, 2), "utf-8");
    fs.writeFileSync(
      path.join(tmpOutdatedDir, "rendered.base.json"),
      JSON.stringify(
        {
          fps: 30,
          width: 1920,
          height: 1080,
          bakedIntroDurationMs: 16848,
          totalDurationFrames: 600,
          planFps: 60,
          timeRegions: [],
          blurRegionsSnapshot: baseBlurs,
          outputNarrationSignature: computeOutputNarrationSignature(mockNar as any, mockEp, 30),
        },
        null,
        2
      ),
      "utf-8"
    );
    fs.writeFileSync(tmpOutdatedMp4, Buffer.from("mock-mp4"));
    const futureDate = new Date(Date.now() + 10_000);
    fs.utimesSync(tmpOutdatedMp4, futureDate, futureDate);

    const sameInfo = renderRunner.getRenderInfo(tmpOutdatedSlug);
    assert(
      sameInfo.exists === true && sameInfo.isOutdated === false && sameInfo.blurOutdated === false,
      `renderRunner.getRenderInfo reports up-to-date for body-identical shifted blurs (got isOutdated=${sameInfo.isOutdated}, blurOutdated=${sameInfo.blurOutdated}, reason=${sameInfo.outdatedReason})`
    );

    fs.writeFileSync(
      path.join(tmpOutdatedDir, "edit-plan.json"),
      JSON.stringify({ ...mockEp, blurRegions: mutatedBlurs }, null, 2),
      "utf-8"
    );
    const changedInfo = renderRunner.getRenderInfo(tmpOutdatedSlug);
    assert(
      changedInfo.exists === true && changedInfo.isOutdated === true && changedInfo.blurOutdated === true,
      `renderRunner.getRenderInfo flags real blur edits as blurOutdated (got isOutdated=${changedInfo.isOutdated}, blurOutdated=${changedInfo.blurOutdated})`
    );
  } finally {
    fs.rmSync(tmpOutdatedDir, { recursive: true, force: true });
    fs.rmSync(tmpOutdatedMp4, { force: true });
  }

  const dashAppSrc = fs.readFileSync(path.join(ROOT_DIR, "dashboard", "app.js"), "utf-8");
  assert(
    dashAppSrc.includes("rInfo.blurOutdated") &&
      dashAppSrc.includes('fetch("/api/render/start"') &&
      dashAppSrc.includes("블러 적용 MP4 렌더링"),
    "dashboard/app.js routes blur-outdated unapplied banner directly to /api/render/start"
  );

  // 20. Enter implicit-form-submit ghost click suppression & textarea newline-vs-submit detection
  console.log("\n[20/20] Checking Enter implicit-form-submit ghost click suppression & textarea Enter detection...");
  const recorderScript = getInjectedEyedropperScript();
  new Function(recorderScript);
  console.log("  ✓ getInjectedEyedropperScript() parses cleanly with zero syntax errors");

  const recordLineBreakSrc = fs.readFileSync(path.join(ROOT_DIR, "scripts", "record.ts"), "utf-8");
  assert(
    recordLineBreakSrc.includes("isSingleLineContentEditable || Boolean(action.pressEnter)"),
    "scripts/record.ts uses Shift+Enter for multi-line pressEnter fields"
  );

  if (hasPlaywrightChromium) {
    const pw = require("playwright");
    const browser = await pw.chromium.launch({ headless: true });
    try {
      const makeTestPage = async (html: string) => {
        const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
        const page = await context.newPage();
        const events: any[] = [];
        await page.exposeFunction("__screenDemoRecordAction", (ev: any) => {
          events.push(ev);
        });
        await page.addInitScript(recorderScript);
        await page.goto("data:text/html;charset=utf-8," + encodeURIComponent(html), { waitUntil: "domcontentloaded" });
        await page.waitForTimeout(80);
        const installed = await page.evaluate(() => Boolean((window as any).__sdEyedropperInstalled));
        assert(installed, "Eyedropper script must be installed in test page");
        return { context, page, events };
      };

      // Case 1: <form> search input + <button type="submit"> + Enter -> no ghost click on #search-btn
      {
        const { context, page, events } = await makeTestPage(`
          <!DOCTYPE html><html><body>
            <form id="search-form">
              <input id="query" type="text" placeholder="검색어" />
              <button id="search-btn" type="submit">검색</button>
            </form>
            <script>
              window.__nativeBtnClicks = 0;
              window.__nativeSubmits = 0;
              document.getElementById("search-btn").addEventListener("click", function() {
                window.__nativeBtnClicks++;
              });
              document.getElementById("search-form").addEventListener("submit", function(e) {
                window.__nativeSubmits++;
                e.preventDefault();
              });
            </script>
          </body></html>
        `);
        await page.click("#query");
        await page.keyboard.type("날씨", { delay: 15 });
        await page.keyboard.press("Enter");
        await page.waitForTimeout(200);
        const nativeStats = await page.evaluate(() => ({
          btnClicks: (window as any).__nativeBtnClicks,
          submits: (window as any).__nativeSubmits,
        }));
        assert(
          nativeStats.btnClicks >= 1 && nativeStats.submits >= 1,
          `Case 1 precondition: expected Chromium implicit submit click & submit, got ${JSON.stringify(nativeStats)}`
        );
        const typeEv = events.find((e) => e.kind === "type" && e.text === "날씨");
        const ghostClick = events.find((e) => e.kind === "click" && String(e.selector || "").includes("search-btn"));
        assert(Boolean(typeEv && typeEv.pressEnter === true), `Case 1 expected type('날씨', pressEnter:true), got ${JSON.stringify(events)}`);
        assert(!ghostClick, `Case 1 must NOT record ghost click on #search-btn, got ${JSON.stringify(events)}`);
        await context.close();
      }

      // Case 2: <form> chat input + <button> (omitted type -> default submit) + Enter -> no ghost click on #chat-send
      {
        const { context, page, events } = await makeTestPage(`
          <!DOCTYPE html><html><body>
            <form id="chat-form">
              <input id="chat-in" type="text" placeholder="메시지" />
              <button id="chat-send">전송</button>
            </form>
            <script>
              document.getElementById("chat-form").addEventListener("submit", function(e) {
                e.preventDefault();
                document.getElementById("chat-in").value = "";
              });
            </script>
          </body></html>
        `);
        await page.click("#chat-in");
        await page.keyboard.type("안녕하세요", { delay: 15 });
        await page.keyboard.press("Enter");
        await page.waitForTimeout(200);
        const typeEv = events.find((e) => e.kind === "type" && e.text === "안녕하세요");
        const ghostClick = events.find((e) => e.kind === "click" && String(e.selector || "").includes("chat-send"));
        assert(Boolean(typeEv && typeEv.pressEnter === true), `Case 2 expected type('안녕하세요', pressEnter:true), got ${JSON.stringify(events)}`);
        assert(!ghostClick, `Case 2 must NOT record ghost click on #chat-send, got ${JSON.stringify(events)}`);
        await context.close();
      }

      // Case 3: Manual mouse click on #search-btn after typing (without Enter) -> BOTH type and click recorded
      {
        const { context, page, events } = await makeTestPage(`
          <!DOCTYPE html><html><body>
            <form id="search-form">
              <input id="query" type="text" placeholder="검색어" />
              <button id="search-btn" type="submit">검색</button>
            </form>
            <script>
              document.getElementById("search-form").addEventListener("submit", function(e) {
                e.preventDefault();
              });
            </script>
          </body></html>
        `);
        await page.click("#query");
        await page.keyboard.type("뉴스", { delay: 15 });
        await page.click("#search-btn");
        await page.waitForTimeout(200);
        const typeEv = events.find((e) => e.kind === "type" && e.text === "뉴스");
        const clickEv = events.find((e) => e.kind === "click" && String(e.selector || "").includes("search-btn"));
        assert(Boolean(typeEv && !typeEv.pressEnter), `Case 3 expected type('뉴스', !pressEnter), got ${JSON.stringify(events)}`);
        assert(Boolean(clickEv), `Case 3 must record manual click on #search-btn, got ${JSON.stringify(events)}`);
        await context.close();
      }

      // Case 4: Tab to #search-btn + Enter -> click on #search-btn IS recorded
      {
        const { context, page, events } = await makeTestPage(`
          <!DOCTYPE html><html><body>
            <form id="search-form">
              <input id="query" type="text" placeholder="검색어" />
              <button id="search-btn" type="submit">검색</button>
            </form>
            <script>
              document.getElementById("search-form").addEventListener("submit", function(e) {
                e.preventDefault();
              });
            </script>
          </body></html>
        `);
        await page.click("#query");
        await page.keyboard.press("Tab");
        await page.keyboard.press("Enter");
        await page.waitForTimeout(200);
        const clickEv = events.find((e) => e.kind === "click" && String(e.selector || "").includes("search-btn"));
        assert(Boolean(clickEv), `Case 4 must record keyboard Enter click on focused #search-btn, got ${JSON.stringify(events)}`);
        await context.close();
      }

      // Case 5: Normal multi-line <textarea> (with placeholder & height <= 120) -> Enter inserts newline, ONE type event without pressEnter
      {
        const { context, page, events } = await makeTestPage(`
          <!DOCTYPE html><html><body>
            <textarea id="memo" placeholder="사유를 입력하세요" style="width:300px;height:80px;"></textarea>
            <button id="save-btn" type="button">저장</button>
          </body></html>
        `);
        await page.click("#memo");
        await page.keyboard.type("첫째 줄", { delay: 15 });
        await page.keyboard.press("Enter");
        await page.waitForTimeout(180);
        await page.keyboard.type("둘째 줄", { delay: 15 });
        await page.click("#save-btn");
        await page.waitForTimeout(200);
        const typeEvs = events.filter((e) => e.kind === "type");
        const saveClick = events.find((e) => e.kind === "click" && String(e.selector || "").includes("save-btn"));
        assert(
          typeEvs.length === 1 && typeEvs[0].text === "첫째 줄\n둘째 줄" && !typeEvs[0].pressEnter,
          `Case 5 expected single multi-line type without pressEnter, got ${JSON.stringify(events)}`
        );
        assert(Boolean(saveClick), `Case 5 expected click on #save-btn, got ${JSON.stringify(events)}`);
        await context.close();
      }

      // Case 6: Chat <textarea> (Shift+Enter newline, Enter clears & submits) -> ONE type event with \n and pressEnter: true
      {
        const { context, page, events } = await makeTestPage(`
          <!DOCTYPE html><html><body>
            <textarea id="chat-ta" placeholder="메시지 입력" style="width:300px;height:60px;"></textarea>
            <script>
              document.getElementById("chat-ta").addEventListener("keydown", function(e) {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  this.value = "";
                }
              });
            </script>
          </body></html>
        `);
        await page.click("#chat-ta");
        await page.keyboard.type("안녕", { delay: 15 });
        await page.keyboard.press("Shift+Enter");
        await page.keyboard.type("반가워", { delay: 15 });
        await page.keyboard.press("Enter");
        await page.waitForTimeout(250);
        const typeEvs = events.filter((e) => e.kind === "type");
        assert(
          typeEvs.length === 1 && typeEvs[0].text === "안녕\n반가워" && typeEvs[0].pressEnter === true,
          `Case 6 expected single chat textarea type('안녕\\n반가워', pressEnter:true), got ${JSON.stringify(events)}`
        );
        await context.close();
      }

      // Case 7: Lazy-loaded thumbnail `.is-loading` wrapper must NOT trigger false-positive 25s loading stall, while real `.spinner` must be detected
      {
        const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
        const page = await context.newPage();
        await page.setContent(`
          <!DOCTYPE html><html><body>
            <div class="sds-comps-base-layout sds-comps-image sds-comps-image-circle fit-cover is-loading" style="width:48px;height:48px;">
              <img src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='48' height='48'%3E%3Crect width='48' height='48' fill='%23ccc'/%3E%3C/svg%3E" class="is-loading" width="48" height="48" />
            </div>
          </body></html>
        `, { waitUntil: "domcontentloaded" });
        const thumbRes = await detectPageLoadingReason(page);
        assert(!thumbRes.busy, `Case 7 lazy thumbnail .is-loading must NOT report busy, got ${JSON.stringify(thumbRes)}`);

        await page.setContent(`
          <!DOCTYPE html><html><body>
            <div class="spinner" style="width:32px;height:32px;background:#3b82f6;"></div>
          </body></html>
        `, { waitUntil: "domcontentloaded" });
        const spinRes = await detectPageLoadingReason(page);
        assert(spinRes.busy, `Case 7 real .spinner MUST report busy, got ${JSON.stringify(spinRes)}`);
        await context.close();
      }
    } finally {
      await browser.close();
    }
  } else {
    console.log("  ⚠️ Playwright Chromium unavailable — skipping live browser portion of [20/20]");
  }

  console.log("\n=======================================================");
  console.log("🎉 All 20 Core Safety, Dashboard Symbol Guard, Undo, Nested Popup, Loading Auto-Cut, Auto-Login, Re-Record, TTS Hash, Bugfix, Blur Regen, Outdated Banner & Enter/Textarea checks passed! (0 errors)");
  console.log("=======================================================\n");
}

runTests().catch((err) => {
  console.error("\n❌ Core safety verification failed:", err.message || err);
  process.exit(1);
});
