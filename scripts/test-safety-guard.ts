/**
 * Screen Demo Studio - 4-Layer Overwrite Protection & Snapshot Restore Tests
 */

import fs from "fs";
import path from "path";
import {
  createScenarioSnapshot,
  listScenarioSnapshots,
  restoreScenarioSnapshot,
  deleteScenarioSnapshot,
} from "../src/services/snapshotManager";
import {
  isScenarioLocked,
  setScenarioLocked,
  saveBrowsePlan,
} from "../src/services/scenarioManager";
import { getSafeConfig } from "../src/services/configManager";

function assert(condition: boolean, message: string) {
  if (!condition) {
    throw new Error(`[FAIL] ${message}`);
  }
  console.log(`  ✓ ${message}`);
}

async function run() {
  console.log("\n=======================================================");
  console.log("🧪 Running 4-Layer Overwrite Protection Verification");
  console.log("=======================================================\n");

  const tmpSlug = `tmp-safety-${Date.now()}`;
  const tmpDir = path.resolve(__dirname, "..", "data", tmpSlug);

  try {
    fs.mkdirSync(path.join(tmpDir, "audio"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, "browse-plan.json"),
      JSON.stringify({ url: "https://example.com", viewport: { width: 1920, height: 944 }, actions: [{ type: "wait", ms: 500, description: "원본 액션" }] }, null, 2)
    );
    fs.writeFileSync(path.join(tmpDir, "recording.mp4"), "ORIGINAL_MP4_BYTES_12345");
    fs.writeFileSync(path.join(tmpDir, "moments.json"), JSON.stringify({ metadata: {}, moments: [{ id: 1 }] }));
    fs.writeFileSync(path.join(tmpDir, "audio", "cue-01.mp3"), "ORIGINAL_MP3");

    // 1. Snapshot creation & overwrite survival
    console.log("[1/5] Testing NTFS hardlink snapshot & full restore...");
    const snap = createScenarioSnapshot(tmpSlug, "before_eyedropper");
    assert(Boolean(snap) && snap!.files.includes("browse-plan.json") && snap!.files.includes("recording.mp4"), "Snapshot created with plan and recording");

    // Simulate accidental overwrite (unlink destination before writing new content, as record.ts/saveBrowsePlan do)
    fs.unlinkSync(path.join(tmpDir, "recording.mp4"));
    fs.writeFileSync(path.join(tmpDir, "recording.mp4"), "CORRUPTED_NEW_BYTES");
    fs.writeFileSync(
      path.join(tmpDir, "browse-plan.json"),
      JSON.stringify({ url: "https://example.com", viewport: { width: 1920, height: 944 }, actions: [] })
    );

    const snaps = listScenarioSnapshots(tmpSlug);
    assert(snaps.length === 1 && snaps[0].id === snap!.id, "listScenarioSnapshots returns created snapshot");

    const restoreRes = restoreScenarioSnapshot(tmpSlug, snap!.id);
    assert(restoreRes.restoredFiles.includes("recording.mp4") && Boolean(restoreRes.backupId), "restoreScenarioSnapshot restored files and created before_restore safety backup");
    assert(fs.readFileSync(path.join(tmpDir, "recording.mp4"), "utf-8") === "ORIGINAL_MP4_BYTES_12345", "Restored recording.mp4 matches original byte-for-byte");

    const restoredPlan = JSON.parse(fs.readFileSync(path.join(tmpDir, "browse-plan.json"), "utf-8"));
    assert(restoredPlan.actions.length === 1 && restoredPlan.actions[0].description === "원본 액션", "Restored browse-plan.json matches original");

    // 2. Snapshot pruning (max 5)
    console.log("\n[2/5] Testing max-5 snapshot rotation...");
    for (let i = 0; i < 6; i++) {
      createScenarioSnapshot(tmpSlug, "manual");
      await new Promise((r) => setTimeout(r, 15));
    }
    const afterPrune = listScenarioSnapshots(tmpSlug);
    assert(afterPrune.length === 5, `Prunes oldest snapshots to keep max 5 (got ${afterPrune.length})`);
    assert(deleteScenarioSnapshot(tmpSlug, afterPrune[0].id) === true, "deleteScenarioSnapshot removes target snapshot");

    // 3. Scenario Lock
    console.log("\n[3/5] Testing scenario lock & preservation across saveBrowsePlan...");
    assert(isScenarioLocked(tmpSlug) === false, "Initially unlocked");
    setScenarioLocked(tmpSlug, true);
    assert(isScenarioLocked(tmpSlug) === true, "setScenarioLocked(true) locks scenario");
    saveBrowsePlan(tmpSlug, { url: "https://example.com", viewport: { width: 1920, height: 944 }, actions: [] });
    assert(isScenarioLocked(tmpSlug) === true, "Lock flag preserved across saveBrowsePlan");
    setScenarioLocked(tmpSlug, false);
    assert(isScenarioLocked(tmpSlug) === false, "setScenarioLocked(false) unlocks scenario");

    // 4. Cross-file UI & Server API alignment
    console.log("\n[4/5] Checking cross-file DOM IDs and server 423 guards...");
    const serverSrc = fs.readFileSync(path.resolve("scripts/dashboard-server.ts"), "utf-8");
    const indexHtml = fs.readFileSync(path.resolve("dashboard/index.html"), "utf-8");
    const modsDir = path.resolve("dashboard/modules");
    const modSources = fs.existsSync(modsDir)
      ? fs
          .readdirSync(modsDir)
          .filter((f) => f.endsWith(".js"))
          .map((f) => fs.readFileSync(path.join(modsDir, f), "utf-8"))
          .join("\n")
      : "";
    const appJs = fs.readFileSync(path.resolve("dashboard/app.js"), "utf-8") + "\n" + modSources;
    const recordSrc = fs.readFileSync(path.resolve("scripts/record.ts"), "utf-8");

    assert(serverSrc.includes("res.status(423)") && serverSrc.includes("/api/scenarios/:slug/snapshots/restore"), "dashboard-server enforces 423 Locked and exposes snapshot APIs");
    assert(recordSrc.includes("rawPlan.locked") && recordSrc.includes('createScenarioSnapshot(slug, "before_record")'), "record.ts enforces lock and creates before_record snapshot");
    assert(
      indexHtml.includes('id="snapshot-modal-overlay"') &&
        indexHtml.includes('id="eyedropper-guard-modal-overlay"') &&
        appJs.includes("promptEyedropperOverwriteGuard") &&
        appJs.includes("openSnapshotRestoreModal"),
      "Dashboard HTML & app.js bind snapshot restore and eyedropper overwrite guard modals"
    );

    console.log("\n[5/5] Checking getSafeConfig() strips all raw API keys...");
    const safeCfg = getSafeConfig() as unknown as Record<string, unknown>;
    for (const secretField of ["geminiApiKey", "openaiApiKey", "anthropicApiKey", "customApiKey"]) {
      assert(!(secretField in safeCfg), `getSafeConfig() must NOT expose raw '${secretField}'`);
    }
    assert("geminiApiKeyPreview" in safeCfg && "hasGeminiKey" in safeCfg, "getSafeConfig() preserves masked preview & boolean flags");

    console.log("\n=======================================================");
    console.log("🎉 All 5 Safety & Overwrite Protection checks passed! (0 errors)");
    console.log("=======================================================\n");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
