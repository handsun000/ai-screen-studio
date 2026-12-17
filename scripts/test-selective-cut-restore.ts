import assert from "node:assert/strict";
import * as fs from "fs";
import * as path from "path";
import { spawnSync } from "child_process";
import {
  mapCurrentSecToOrigSec,
  mapOrigSecToCurrentSec,
  readVideoEditHistory,
  subtractExistingCuts,
  type VideoEditHistoryEntry,
} from "../src/services/videoEditHistory";
import {
  cutVideoSegments,
  restoreSpecificVideoEdit,
} from "../src/services/videoEditorService";
import { getNarration, saveNarrationFile } from "../src/services/narrationService";

const ROOT_DIR = path.resolve(__dirname, "..");
const DATA_DIR = path.join(ROOT_DIR, "data");

function probeDurSec(mp4Path: string): number {
  const res = spawnSync(
    "ffprobe",
    ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", mp4Path],
    { encoding: "utf-8" }
  );
  return Number.parseFloat((res.stdout || "").trim()) || 0;
}

function testCoordinateMath() {
  console.log("=== 1. Non-Destructive Coordinate Math Unit Tests ===");
  const entries: VideoEditHistoryEntry[] = [
    { id: "c1", kind: "cut", origStartSec: 10, origEndSec: 15, createdAt: "" },
    { id: "e1", kind: "extend", origAtSec: 20, deltaSec: 3, createdAt: "" },
    { id: "c2", kind: "cut", origStartSec: 30, origEndSec: 36, createdAt: "" },
  ];

  // Orig -> Cur
  assert.equal(mapOrigSecToCurrentSec(8, entries), 8);
  assert.equal(mapOrigSecToCurrentSec(12, entries), 10); // inside cut c1 clamps to splice 10
  assert.equal(mapOrigSecToCurrentSec(20, entries), 15); // at extend boundary (not > 20)
  assert.equal(mapOrigSecToCurrentSec(25, entries), 23); // 25 - 5 + 3
  assert.equal(mapOrigSecToCurrentSec(40, entries), 32); // 40 - 5 + 3 - 6

  // Cur -> Orig round-trip
  assert.equal(mapCurrentSecToOrigSec(8, entries), 8);
  assert.equal(mapCurrentSecToOrigSec(15, entries), 20);
  assert.equal(mapCurrentSecToOrigSec(23, entries), 25);
  assert.equal(mapCurrentSecToOrigSec(32, entries), 40);

  // Disjoint subtraction
  const split = subtractExistingCuts(8, 22, entries);
  assert.deepEqual(split, [
    { origStartSec: 8, origEndSec: 10 },
    { origStartSec: 15, origEndSec: 22 },
  ]);
  console.log("  ✓ Coordinate mapping and disjoint cut subtraction passed");
}

async function testRealScenarioSelectiveRestore() {
  console.log("\n=== 2. Real Scenario Selective Cut Restore Integration Test ===");
  const srcSlug = "smw-concept-and-flow";
  const srcDir = path.join(DATA_DIR, srcSlug);
  assert.ok(fs.existsSync(path.join(srcDir, "recording.mp4")), "smw-concept-and-flow recording.mp4 required");

  const tmpSlug = "_tmp_test_selective_cut";
  const tmpDir = path.join(DATA_DIR, tmpSlug);
  const cleanup = () => {
    for (const p of [
      tmpDir,
      path.join(ROOT_DIR, "public", "videos", `${tmpSlug}.mp4`),
      path.join(ROOT_DIR, "public", "narration", tmpSlug),
      path.join(ROOT_DIR, "output", `${tmpSlug}.mp4`),
    ]) {
      if (fs.existsSync(p)) {
        try {
          fs.rmSync(p, { recursive: true, force: true });
        } catch {}
      }
    }
  };

  cleanup();
  fs.mkdirSync(tmpDir, { recursive: true });

  try {
    for (const f of ["recording.mp4", "moments.json", "edit-plan.json", "narration.json", "browse-plan.json"]) {
      const s = path.join(srcDir, f);
      if (fs.existsSync(s)) {
        fs.copyFileSync(s, path.join(tmpDir, f));
      }
    }

    const origDur = probeDurSec(path.join(tmpDir, "recording.mp4"));
    const origNarration = getNarration(tmpSlug)!;
    assert.ok(origNarration && origNarration.cues.length >= 5, "cloned narration should have >= 5 cues");

    const bakedEndSec = origNarration.introBakedIntoVideo
      ? Number(origNarration.bakedIntroDurationMs || 0) / 1000
      : 0;
    const safeMinSec = Math.max(2.0, bakedEndSec + 1.0);

    // Pick 3 disjoint cuts in the body; Cut #2 specifically spans an actual cue start
    const candidateCue = origNarration.cues.find(
      (c) => !c.isIntro && Number(c.videoStartMs ?? c.startMs) / 1000 >= safeMinSec + 4.0
    )!;
    assert.ok(candidateCue, "expected a body cue after intro");
    const cue2StartOrig = Number(candidateCue.videoStartMs ?? candidateCue.startMs) / 1000;

    const cut1Start = Number(safeMinSec.toFixed(2));
    const cut1End = Number((cut1Start + 2.0).toFixed(2));

    const cut2OrigStart = Number(Math.max(cut1End + 1.0, cue2StartOrig - 0.5).toFixed(2));
    const cut2OrigEnd = Number((cut2OrigStart + 2.5).toFixed(2));

    const cut3OrigStart = Number((cut2OrigEnd + 2.0).toFixed(2));
    const cut3OrigEnd = Number((cut3OrigStart + 2.0).toFixed(2));
    assert.ok(cut3OrigEnd < origDur - 2.0, "all 3 cuts must fit inside video duration");

    console.log(`  Orig dur=${origDur.toFixed(2)}s | Cut1=${cut1Start}~${cut1End}s | Cut2(orig)=${cut2OrigStart}~${cut2OrigEnd}s (cue at ${cue2StartOrig.toFixed(2)}s) | Cut3(orig)=${cut3OrigStart}~${cut3OrigEnd}s`);

    // Cut 1
    await cutVideoSegments(tmpSlug, [{ startSec: cut1Start, endSec: cut1End }], undefined, { fastSyncRendered: false });
    // Cut 2 (on current timeline, shifted by -2.0s)
    const cut2CurStart = Number((cut2OrigStart - 2.0).toFixed(2));
    const cut2CurEnd = Number((cut2OrigEnd - 2.0).toFixed(2));
    const resAfterCut2 = await cutVideoSegments(
      tmpSlug,
      [{ startSec: cut2CurStart, endSec: cut2CurEnd }],
      undefined,
      { fastSyncRendered: false }
    );
    const deletedCueGone = !resAfterCut2.narration?.cues?.some(
      (c: any) => c.text === candidateCue.text
    );
    assert.ok(deletedCueGone, "Cut #2 must delete the narration cue whose start fell inside the cut range");

    // Cut 3 (on current timeline, shifted by -4.5s)
    const cut3CurStart = Number((cut3OrigStart - 4.5).toFixed(2));
    const cut3CurEnd = Number((cut3OrigEnd - 4.5).toFixed(2));
    await cutVideoSegments(tmpSlug, [{ startSec: cut3CurStart, endSec: cut3CurEnd }], undefined, {
      fastSyncRendered: false,
    });

    const histBeforeRestore = readVideoEditHistory(tmpDir);
    assert.ok(histBeforeRestore && histBeforeRestore.entries.length === 3, "expected 3 cut entries in video-edits.json");
    const cut2Entry = histBeforeRestore.entries[1];

    // Simulate post-cut user edits: edit a surviving cue & add a blurRegion
    const curNarration = getNarration(tmpSlug)!;
    const survivingBodyCue = curNarration.cues.find((c) => !c.isIntro)!;
    const customEditedText = "사용자가 컷 이후 직접 다듬은 대본 문장입니다.";
    survivingBodyCue.text = customEditedText;
    saveNarrationFile(tmpSlug, curNarration);

    const epPath = path.join(tmpDir, "edit-plan.json");
    const ep = JSON.parse(fs.readFileSync(epPath, "utf-8"));
    ep.blurRegions = [
      {
        id: "blur_test_1",
        startSec: 1.5,
        endSec: 3.5,
        x: 0.1,
        y: 0.1,
        width: 0.2,
        height: 0.2,
        intensity: 18,
        style: "blur",
      },
    ];
    fs.writeFileSync(epPath, JSON.stringify(ep, null, 2), "utf-8");

    // Selectively restore ONLY Cut #2
    const restoreRes = await restoreSpecificVideoEdit(tmpSlug, cut2Entry.id, undefined, {
      fastSyncRendered: true,
    });

    const finalDur = probeDurSec(path.join(tmpDir, "recording.mp4"));
    const expectedDur = origDur - (cut1End - cut1Start) - (cut3OrigEnd - cut3OrigStart);
    console.log(`  After selective restore of Cut #2: dur=${finalDur.toFixed(2)}s (expected ~${expectedDur.toFixed(2)}s)`);
    assert.ok(Math.abs(finalDur - expectedDur) <= 0.45, `duration mismatch: got ${finalDur}, expected ${expectedDur}`);

    const histAfter = readVideoEditHistory(tmpDir);
    assert.ok(histAfter && histAfter.entries.length === 2, "only Cut #1 and Cut #3 should remain");

    const restoredNarration = getNarration(tmpSlug)!;
    const revivedCue = restoredNarration.cues.find((c) => c.text === candidateCue.text);
    assert.ok(revivedCue, "Cut #2's deleted narration cue must be revived after selective restore");
    const keptCustomEdit = restoredNarration.cues.find((c) => c.text === customEditedText);
    assert.ok(keptCustomEdit, "post-cut manual narration edit on surviving cue must be preserved");

    const finalEp = JSON.parse(fs.readFileSync(epPath, "utf-8"));
    assert.ok(Array.isArray(finalEp.blurRegions) && finalEp.blurRegions.length === 1, "post-cut blurRegion must be preserved");
    assert.ok(
      typeof restoreRes.renderInvalidateReason === "string" && restoreRes.renderInvalidateReason.includes("블러"),
      "blur change must safely invalidate stale render with clear reason"
    );

    console.log("  ✓ Selective cut restore + cue revival + edit/blur preservation + render guard passed!");
  } finally {
    cleanup();
  }
}

async function main() {
  testCoordinateMath();
  await testRealScenarioSelectiveRestore();
  console.log("\nALL SELECTIVE CUT RESTORE TESTS PASSED!");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
