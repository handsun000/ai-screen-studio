import assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawnSync } from "child_process";
import {
  appendCutEntriesToHistory,
  appendExtendEntryToHistory,
  appendInsertEntryToHistory,
  mapCurrentSecToOrigSec,
  mapOrigSecToCurrentSec,
  readVideoEditHistory,
} from "../src/services/videoEditHistory";
import {
  getInsertableSourceInfo,
  insertVideoClip,
  cutVideoSegments,
  restoreSpecificVideoEdit,
} from "../src/services/videoEditorService";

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

function testMixedHistoryCoordinateMath() {
  console.log("=== 1. Mixed Cut + Extend + Insert Coordinate Math Tests ===");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sd-test-insert-hist-"));
  try {
    appendCutEntriesToHistory(tmpDir, 100, [{ startSec: 10, endSec: 15 }]);
    appendExtendEntryToHistory(tmpDir, 100, 25, 3);
    const hist = appendInsertEntryToHistory(tmpDir, 100, 50, 12, {
      sourceSlug: "src-clip",
      srcStartSec: 1.0,
      srcEndSec: 13.0,
      useBodyOnly: true,
      includeNarration: true,
      includeBlurs: true,
    });

    assert.equal(hist.entries.length, 3);
    assert.equal(hist.entries[2].kind, "insert");
    assert.equal(hist.entries[2].origAtSec, 52);

    assert.equal(mapOrigSecToCurrentSec(5, hist.entries), 5);
    assert.equal(mapCurrentSecToOrigSec(5, hist.entries), 5);
    assert.equal(mapOrigSecToCurrentSec(20, hist.entries), 15);
    assert.equal(mapCurrentSecToOrigSec(15, hist.entries), 20);
    assert.equal(mapOrigSecToCurrentSec(40, hist.entries), 38);
    assert.equal(mapCurrentSecToOrigSec(38, hist.entries), 40);
    assert.equal(mapCurrentSecToOrigSec(56, hist.entries), 52);
    assert.equal(mapOrigSecToCurrentSec(60, hist.entries), 70);
    assert.equal(mapCurrentSecToOrigSec(70, hist.entries), 60);
    console.log("  ✓ Mixed cut + extend + insert coordinate math passed");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function cloneScenario(srcSlug: string, dstSlug: string) {
  const srcDir = path.join(DATA_DIR, srcSlug);
  const dstDir = path.join(DATA_DIR, dstSlug);
  fs.mkdirSync(dstDir, { recursive: true });
  for (const f of [
    "recording.mp4",
    "recording.body.mp4",
    "moments.json",
    "moments.body.json",
    "edit-plan.json",
    "narration.json",
    "browse-plan.json",
  ]) {
    const s = path.join(srcDir, f);
    if (fs.existsSync(s)) {
      fs.copyFileSync(s, path.join(dstDir, f));
    }
  }
  const srcAudio = path.join(srcDir, "audio");
  if (fs.existsSync(srcAudio)) {
    const dstAudio = path.join(dstDir, "audio");
    fs.mkdirSync(dstAudio, { recursive: true });
    for (const af of fs.readdirSync(srcAudio)) {
      fs.copyFileSync(path.join(srcAudio, af), path.join(dstAudio, af));
    }
  }
  const srcPubAudio = path.join(ROOT_DIR, "public", "narration", srcSlug);
  if (fs.existsSync(srcPubAudio)) {
    const dstPubAudio = path.join(ROOT_DIR, "public", "narration", dstSlug);
    fs.mkdirSync(dstPubAudio, { recursive: true });
    for (const af of fs.readdirSync(srcPubAudio)) {
      fs.copyFileSync(path.join(srcPubAudio, af), path.join(dstPubAudio, af));
    }
  }
}

async function testRealInsertAndSelectiveRestore() {
  console.log("\n=== 2. Real Scenario Clip Insertion (Full Body, Partial Range & Selective Restore) ===");
  const baseTargetSlug = "unison-schedule";
  const baseSrcSlug = "unison-note";
  assert.ok(fs.existsSync(path.join(DATA_DIR, baseTargetSlug, "recording.mp4")), `${baseTargetSlug} required`);
  assert.ok(fs.existsSync(path.join(DATA_DIR, baseSrcSlug, "recording.mp4")), `${baseSrcSlug} required`);

  const targetSlug = "_tmp_test_insert_target";
  const srcSlug = "_tmp_test_insert_src";
  const staleOutMp4 = path.join(ROOT_DIR, "output", `${targetSlug}.mp4`);

  const cleanup = () => {
    for (const s of [targetSlug, srcSlug]) {
      for (const p of [
        path.join(DATA_DIR, s),
        path.join(ROOT_DIR, "public", "videos", `${s}.mp4`),
        path.join(ROOT_DIR, "public", "narration", s),
        path.join(ROOT_DIR, "output", `${s}.mp4`),
      ]) {
        if (fs.existsSync(p)) {
          try {
            fs.rmSync(p, { recursive: true, force: true });
          } catch {}
        }
      }
    }
  };

  cleanup();
  try {
    cloneScenario(baseTargetSlug, targetSlug);
    cloneScenario(baseSrcSlug, srcSlug);

    const targetDir = path.join(DATA_DIR, targetSlug);
    const srcDir = path.join(DATA_DIR, srcSlug);
    const origDur = probeDurSec(path.join(targetDir, "recording.mp4"));
    const srcInfo = getInsertableSourceInfo(srcSlug);
    assert.ok(srcInfo.hasBodyVideo && srcInfo.bodyDurationSec > 10, "expected body video on cloned source");
    assert.ok(srcInfo.nonIntroCueCount >= 2, "expected non-intro cues on cloned source");

    const origNar = JSON.parse(fs.readFileSync(path.join(targetDir, "narration.json"), "utf-8"));
    const bakedSec = origNar.introBakedIntoVideo ? Number(origNar.bakedIntroDurationMs || 0) / 1000 : 0;
    const insertAtSec = Number(Math.min(origDur - 3.0, Math.max(bakedSec + 2.5, 20.0)).toFixed(2));

    // Inject a straddling blur into target edit-plan.json & a source blur inside src range
    const targetEpPath = path.join(targetDir, "edit-plan.json");
    const targetEp = JSON.parse(fs.readFileSync(targetEpPath, "utf-8"));
    targetEp.blurRegions = [
      {
        id: "blur_straddle_test",
        name: "straddling blur",
        x: 0.1,
        y: 0.1,
        width: 0.2,
        height: 0.1,
        startSec: Number((insertAtSec - 2.0).toFixed(2)),
        endSec: Number((insertAtSec + 3.0).toFixed(2)),
        style: "blur",
        intensity: 18,
      },
    ];
    fs.writeFileSync(targetEpPath, JSON.stringify(targetEp, null, 2), "utf-8");

    const srcEpPath = path.join(srcDir, "edit-plan.json");
    const srcEp = JSON.parse(fs.readFileSync(srcEpPath, "utf-8"));
    srcEp.blurRegions = [
      {
        id: "src_blur_test",
        name: "source body blur",
        x: 0.25,
        y: 0.25,
        width: 0.18,
        height: 0.08,
        startSec: Number((srcInfo.bakedIntroSec + 1.5).toFixed(2)),
        endSec: Number((srcInfo.bakedIntroSec + 5.5).toFixed(2)),
        style: "blur",
        intensity: 16,
      },
    ];
    fs.writeFileSync(srcEpPath, JSON.stringify(srcEp, null, 2), "utf-8");

    // Seed fake stale rendered output to assert invalidation on insert
    fs.mkdirSync(path.dirname(staleOutMp4), { recursive: true });
    fs.copyFileSync(path.join(targetDir, "recording.mp4"), staleOutMp4);

    // 2A) Full pure body insertion (excluding source opening slide)
    const fullRes = await insertVideoClip(targetSlug, {
      atSec: insertAtSec,
      sourceSlug: srcSlug,
      useBodyOnly: true,
      includeNarration: true,
      includeBlurs: true,
    });

    const afterFullDur = probeDurSec(path.join(targetDir, "recording.mp4"));
    const expectedFullDur = origDur + srcInfo.bodyDurationSec;
    console.log(
      `  Full body insert at ${insertAtSec}s (+${srcInfo.bodyDurationSec.toFixed(2)}s): dur=${afterFullDur.toFixed(2)}s (expected ~${expectedFullDur.toFixed(2)}s)`
    );
    assert.ok(
      Math.abs(afterFullDur - expectedFullDur) <= 0.65,
      `Duration mismatch after full body insert: got ${afterFullDur}, expected ~${expectedFullDur}`
    );
    assert.equal(fullRes.renderedVideoUpdated, false, "stale rendered output must be invalidated");
    assert.ok(fullRes.renderInvalidateReason, "renderInvalidateReason should be returned");
    assert.equal(fs.existsSync(staleOutMp4), false, "stale output mp4 should be removed");

    // Verify straddling blur was split around [insertAtSec, insertAtSec + actualInsertSec] + source blur merged
    const epAfterFull = JSON.parse(fs.readFileSync(targetEpPath, "utf-8"));
    const blursAfterFull: any[] = epAfterFull.blurRegions || [];
    const targetSplitPieces = blursAfterFull.filter((b) => String(b.name || "").includes("straddling"));
    const mergedSrcBlurs = blursAfterFull.filter((b) => String(b.name || "").includes("source body"));
    assert.equal(targetSplitPieces.length, 2, "straddling target blur must split into 2 pieces");
    assert.ok(targetSplitPieces[0].endSec <= insertAtSec + 0.05, "first split piece must end at insertAtSec");
    assert.ok(
      targetSplitPieces[1].startSec >= insertAtSec + srcInfo.bodyDurationSec - 0.6,
      "second split piece must resume after inserted clip"
    );
    assert.equal(mergedSrcBlurs.length, 1, "source blur inside body should be merged");
    assert.ok(
      mergedSrcBlurs[0].startSec >= insertAtSec + 1.0 &&
        mergedSrcBlurs[0].endSec <= insertAtSec + 6.0,
      `merged source blur time unexpected: ${mergedSrcBlurs[0].startSec}~${mergedSrcBlurs[0].endSec}`
    );

    // Verify inserted narration cues and independent MP3 copies
    const narAfterFull = JSON.parse(fs.readFileSync(path.join(targetDir, "narration.json"), "utf-8"));
    const origNonIntroCount = origNar.cues.filter((c: any) => !c.isIntro).length;
    const insertedNonIntroCues = (narAfterFull.cues || []).filter((c: any) =>
      String(c.audioFile || "").includes("ins_")
    );
    assert.ok(
      narAfterFull.cues.filter((c: any) => !c.isIntro).length > origNonIntroCount,
      "target cues should include inserted source cues"
    );
    assert.ok(insertedNonIntroCues.length >= 1, "expected copied ins_*.mp3 audioFile references");
    for (const ic of insertedNonIntroCues) {
      assert.ok(
        String(ic.audioFile).startsWith(`narration/${targetSlug}/ins_`),
        `unexpected inserted audioFile format: ${ic.audioFile}`
      );
      const baseName = path.basename(ic.audioFile);
      assert.ok(fs.existsSync(path.join(targetDir, "audio", baseName)), `missing copied audio in data/${targetSlug}/audio`);
      assert.ok(
        fs.existsSync(path.join(ROOT_DIR, "public", "narration", targetSlug, baseName)),
        `missing copied audio in public/narration/${targetSlug}`
      );
    }

    const histAfterFull = readVideoEditHistory(targetDir)!;
    assert.equal(histAfterFull.entries.length, 1);
    assert.equal(histAfterFull.entries[0].kind, "insert");
    const fullInsertEditId = histAfterFull.entries[0].id;

    // 2B) Cut INSIDE + ACROSS the inserted clip boundary, verify clip-cut + orig cut tracking!
    const crossCutStart = Number((insertAtSec + 6.0).toFixed(2));
    const crossCutEnd = Number((insertAtSec + srcInfo.bodyDurationSec + 3.0).toFixed(2));
    await cutVideoSegments(targetSlug, [{ startSec: crossCutStart, endSec: crossCutEnd }]);
    const afterCrossCutDur = probeDurSec(path.join(targetDir, "recording.mp4"));
    const histAfterCrossCut = readVideoEditHistory(targetDir)!;
    const clipCuts = histAfterCrossCut.entries.filter((e) => e.kind === "clip-cut");
    const origCuts = histAfterCrossCut.entries.filter((e) => e.kind === "cut");
    assert.ok(clipCuts.length >= 1, "cut inside inserted clip must be recorded as kind='clip-cut'");
    assert.ok(origCuts.length >= 1, "portion after inserted clip must be recorded as kind='cut'");
    console.log(
      `  Cross-boundary cut [${crossCutStart}~${crossCutEnd}s]: clip-cuts=${clipCuts.length}, orig-cuts=${origCuts.length}, dur=${afterCrossCutDur.toFixed(2)}s`
    );

    // 2C) Partial range insert [2.0s ~ 6.0s] (4.0s clip) without blurs/narration
    const partialRes = await insertVideoClip(targetSlug, {
      atSec: Number((afterCrossCutDur - 2.0).toFixed(2)),
      sourceSlug: srcSlug,
      srcStartSec: 2.0,
      srcEndSec: 6.0,
      useBodyOnly: true,
      includeNarration: false,
      includeBlurs: false,
    });
    const afterPartialDur = probeDurSec(path.join(targetDir, "recording.mp4"));
    const partialAdded = afterPartialDur - afterCrossCutDur;
    console.log(`  Partial range [2.0~6.0s] insert: +${partialAdded.toFixed(2)}s (expected ~4.00s)`);
    assert.ok(Math.abs(partialAdded - 4.0) <= 0.55, `Expected ~4.0s partial insert, got ${partialAdded}`);
    assert.equal(partialRes.success, true);

    // 2D) Selective restore removing ONLY the first full insert (also cleans up its clip-cut, keeping orig cut + partial insert!)
    await restoreSpecificVideoEdit(targetSlug, fullInsertEditId);
    const afterRestoreDur = probeDurSec(path.join(targetDir, "recording.mp4"));
    const origCutRemoved = origCuts.reduce((acc, c) => acc + (Number(c.origEndSec) - Number(c.origStartSec)), 0);
    const expectedAfterRestoreDur = origDur - origCutRemoved + partialAdded;
    console.log(
      `  After selective restore of full insert (keeping orig cut -${origCutRemoved.toFixed(2)}s & 4s partial insert): dur=${afterRestoreDur.toFixed(2)}s (expected ~${expectedAfterRestoreDur.toFixed(2)}s)`
    );
    assert.ok(
      Math.abs(afterRestoreDur - expectedAfterRestoreDur) <= 0.85,
      `Selective restore duration mismatch: got ${afterRestoreDur}, expected ~${expectedAfterRestoreDur}`
    );

    const histAfterRestore = readVideoEditHistory(targetDir)!;
    assert.equal(histAfterRestore.entries.filter((e) => e.kind === "clip-cut").length, 0, "orphaned clip-cut must be removed with parent insert");
    const survivingInserts = histAfterRestore.entries.filter((e) => e.kind === "insert");
    assert.equal(survivingInserts.length, 1);
    assert.equal(survivingInserts[0].srcStartSec, 2);
    assert.equal(survivingInserts[0].srcEndSec, 6);

    console.log("  ✓ Full body insert, partial range insert, blur split/merge, MP3 copy, and selective restore passed!");
  } finally {
    cleanup();
  }
}

async function main() {
  testMixedHistoryCoordinateMath();
  await testRealInsertAndSelectiveRestore();
  console.log("\nALL INSERT CLIP TESTS PASSED!");
}

main().catch((err) => {
  console.error("\nTEST FAILED:", err);
  process.exit(1);
});
