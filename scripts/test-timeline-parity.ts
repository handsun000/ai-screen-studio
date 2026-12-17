/**
 * Screen Demo Studio - Timeline & Coordinate Parity Test
 *
 * Verifies 1:1 numerical parity between:
 * - Backend Remotion TS (src/components/FrameMapper.ts)
 * - Frontend ESM JS (dashboard/modules/timeline-adapter.js)
 * across single-scenario timeRegions, merged scenarios (1:1 pass-through),
 * and real scenario data (data/first & single scenario).
 */

import fs from "fs";
import path from "path";
import { pathToFileURL } from "url";
import {
  frameToVideoTime,
  videoFrameToCompFrameExact as tsVideoFrameToCompFrameExact,
  videoTimeMsToCompTimeMs as tsVideoTimeMsToCompTimeMs,
} from "../src/components/FrameMapper";
import type { EditPlan } from "../src/types";

const ROOT_DIR = path.resolve(__dirname, "..");

function assert(condition: boolean, message: string) {
  if (!condition) {
    throw new Error(`[FAIL] ${message}`);
  }
  console.log(`  ✓ ${message}`);
}

async function runTests() {
  console.log("\n=======================================================");
  console.log("🧪 Running Timeline & Coordinate Parity Test Suite");
  console.log("=======================================================\n");

  const adapterUrl = pathToFileURL(path.join(ROOT_DIR, "dashboard", "modules", "timeline-adapter.js")).href;
  const adapter = await import(adapterUrl);

  const requiredExports = [
    "isMergedScenarioDetails",
    "getTimelineMode",
    "videoFrameToCompFrame",
    "videoFrameToCompFrameExact",
    "videoTimeMsToCompTimeMs",
    "compTimeMsToVideoTimeMs",
    "playerSecToRawSec",
    "rawMsToPlayerSec",
    "computeTimeRegionsAndSyncCuesJS",
    "getFloatingWindowDims",
    "getCameraStateAtCompTime",
  ];
  for (const fnName of requiredExports) {
    assert(typeof adapter[fnName] === "function", `timeline-adapter.js exports ${fnName}`);
  }

  // [1/3] Single-scenario FrameMapper.ts <-> timeline-adapter.js exact parity
  console.log("\n[1/3] Checking single-scenario FrameMapper.ts <-> timeline-adapter.js parity...");
  const singleEditPlan: EditPlan = {
    fps: 60,
    defaultZoom: 1,
    rawDurationFrames: 600,
    totalDurationFrames: 780,
    segments: [],
    timeRegions: [
      { videoStartFrame: 0, videoEndFrame: 120, compStartFrame: 0, compEndFrame: 120, speed: 1.0 },
      { videoStartFrame: 120, videoEndFrame: 126, compStartFrame: 120, compEndFrame: 246, speed: 6 / 126, cueId: 1 },
      { videoStartFrame: 126, videoEndFrame: 360, compStartFrame: 246, compEndFrame: 480, speed: 1.0 },
      { videoStartFrame: 360, videoEndFrame: 366, compStartFrame: 480, compEndFrame: 546, speed: 6 / 66, cueId: 2 },
      { videoStartFrame: 366, videoEndFrame: 600, compStartFrame: 546, compEndFrame: 780, speed: 1.0 },
    ],
  };
  const singleDetails = { editPlan: singleEditPlan, narration: { cues: [] }, browsePlan: {} };
  assert(adapter.isMergedScenarioDetails(singleDetails) === false, "Single scenario isMergedScenarioDetails === false");
  assert(adapter.getTimelineMode(singleDetails, "rendered") === "rendered-single", "getTimelineMode === rendered-single");
  assert(adapter.getTimelineMode(singleDetails, "raw") === "raw", "getTimelineMode === raw");

  const sampleRawMs = [0, 500, 2000, 2050, 2100, 4500, 6000, 6050, 6100, 9500];
  for (const rawMs of sampleRawMs) {
    const rawFrame = (rawMs / 1000) * 60;
    const tsCompF = tsVideoFrameToCompFrameExact(rawFrame, singleEditPlan);
    const jsCompF = adapter.videoFrameToCompFrameExact(rawFrame, singleEditPlan);
    assert(Math.abs(tsCompF - jsCompF) < 1e-6, `Frame parity @ rawMs=${rawMs}: TS=${tsCompF.toFixed(3)} JS=${jsCompF.toFixed(3)}`);

    const tsCompMs = tsVideoTimeMsToCompTimeMs(rawMs, singleEditPlan);
    const jsCompMs = adapter.videoTimeMsToCompTimeMs(rawMs, singleEditPlan);
    assert(Math.abs(tsCompMs - jsCompMs) < 1e-3, `CompMs parity @ rawMs=${rawMs}: TS=${tsCompMs.toFixed(2)} JS=${jsCompMs.toFixed(2)}`);

    // Round-trip: rawMs -> playerSec (rendered) -> rawSec
    const playerSec = adapter.rawMsToPlayerSec(rawMs, singleDetails, "rendered");
    const backRawSec = adapter.playerSecToRawSec(playerSec, singleDetails, "rendered");
    // Inside hold regions (rawMs 2050, 6050), rawFrame rounding to compFrame can quantize within ~1 frame
    const tolSec = 0.06;
    assert(
      Math.abs(backRawSec - rawMs / 1000) <= tolSec,
      `Round-trip raw->rendered->raw @ ${rawMs}ms: back=${(backRawSec * 1000).toFixed(1)}ms`
    );
  }

  const tsVidAtHold = frameToVideoTime(183, singleEditPlan);
  const jsVidAtHoldMs = adapter.compTimeMsToVideoTimeMs((183 / 60) * 1000, singleEditPlan);
  assert(
    Math.abs(tsVidAtHold * 1000 - jsVidAtHoldMs) < 1,
    `Inverse hold midpoint parity @ compFrame=183: TS=${(tsVidAtHold * 1000).toFixed(2)}ms JS=${jsVidAtHoldMs.toFixed(2)}ms`
  );

  // [2/3] Merged scenario 1:1 invariance even when legacy timeRegions exist
  console.log("\n[2/3] Checking merged-scenario 1:1 timeline invariance...");
  const mergedDetails = {
    editPlan: singleEditPlan,
    narration: { mergedFromSlugs: ["chap-1", "chap-2"], cues: [] },
    browsePlan: { mergedFromSlugs: ["chap-1", "chap-2"] },
  };
  assert(adapter.isMergedScenarioDetails(mergedDetails) === true, "Merged scenario isMergedScenarioDetails === true");
  assert(adapter.getTimelineMode(mergedDetails, "raw") === "rendered-merged", "Merged raw mode -> rendered-merged");
  assert(adapter.getTimelineMode(mergedDetails, "rendered") === "rendered-merged", "Merged rendered mode -> rendered-merged");

  for (const ms of [0, 2050, 4500, 9500]) {
    const pSec = adapter.rawMsToPlayerSec(ms, mergedDetails, "rendered");
    const rSec = adapter.playerSecToRawSec(pSec, mergedDetails, "rendered");
    const cMs = adapter.videoTimeMsToCompTimeMs(ms, mergedDetails);
    const vMs = adapter.compTimeMsToVideoTimeMs(ms, mergedDetails);
    assert(
      Math.abs(pSec - ms / 1000) < 1e-6 &&
        Math.abs(rSec - ms / 1000) < 1e-6 &&
        Math.abs(cMs - ms) < 1e-6 &&
        Math.abs(vMs - ms) < 1e-6,
      `Merged 1:1 pass-through intact @ ${ms}ms`
    );
  }

  // [3/3] Real scenario JSON validation (data/first merged + single scenario)
  console.log("\n[3/3] Checking real scenario JSON round-trip (data/first & single scenario)...");
  const loadJsonIfExists = (p: string) => (fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf-8")) : null);
  const firstDir = path.join(ROOT_DIR, "data", "first");
  if (fs.existsSync(firstDir)) {
    const firstDetails = {
      editPlan: loadJsonIfExists(path.join(firstDir, "edit-plan.json")),
      narration: loadJsonIfExists(path.join(firstDir, "narration.json")),
      browsePlan: loadJsonIfExists(path.join(firstDir, "browse-plan.json")),
    };
    assert(adapter.isMergedScenarioDetails(firstDetails) === true, "Real data/first detected as merged");
    const blurs: any[] = firstDetails.editPlan?.blurRegions || [];
    for (const b of blurs.slice(0, 10)) {
      const startMs = Number(b.startMs || 0);
      const pSec = adapter.rawMsToPlayerSec(startMs, firstDetails, "rendered");
      const rSec = adapter.playerSecToRawSec(pSec, firstDetails, "rendered");
      assert(Math.abs(rSec - startMs / 1000) < 0.05, `data/first blur '${b.id}' round-trip < 0.05s`);
    }
  } else {
    console.log("  (skip data/first: directory not present)");
  }

  const singleDir = path.join(ROOT_DIR, "data", "ai-agent-verify-manage");
  if (fs.existsSync(singleDir)) {
    const sDetails = {
      editPlan: loadJsonIfExists(path.join(singleDir, "edit-plan.json")),
      narration: loadJsonIfExists(path.join(singleDir, "narration.json")),
      browsePlan: loadJsonIfExists(path.join(singleDir, "browse-plan.json")),
    };
    assert(adapter.isMergedScenarioDetails(sDetails) === false, "Real data/ai-agent-verify-manage detected as single");
    const cues: any[] = sDetails.narration?.cues || [];
    for (const c of cues.slice(0, 10)) {
      const vStartMs = Number(c.videoStartMs ?? c.startMs ?? 0);
      const pSec = adapter.rawMsToPlayerSec(vStartMs, sDetails, "rendered");
      const rSec = adapter.playerSecToRawSec(pSec, sDetails, "rendered");
      assert(Math.abs(rSec - vStartMs / 1000) < 0.05, `ai-agent-verify-manage cue #${c.id} round-trip < 0.05s`);
    }
  } else {
    console.log("  (skip data/ai-agent-verify-manage: directory not present)");
  }

  console.log("\n=======================================================");
  console.log("🎉 All Timeline & Coordinate Parity checks passed! (0 errors)");
  console.log("=======================================================\n");
}

runTests().catch((err) => {
  console.error("\n❌ Timeline Parity Test Failed:", err);
  process.exit(1);
});
