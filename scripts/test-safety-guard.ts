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
import { buildNarrationWindows } from "../src/services/narrationService";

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
    console.log("[1/9] Testing NTFS hardlink snapshot & full restore...");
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
    console.log("\n[2/9] Testing max-5 snapshot rotation...");
    for (let i = 0; i < 6; i++) {
      createScenarioSnapshot(tmpSlug, "manual");
      await new Promise((r) => setTimeout(r, 15));
    }
    const afterPrune = listScenarioSnapshots(tmpSlug);
    assert(afterPrune.length === 5, `Prunes oldest snapshots to keep max 5 (got ${afterPrune.length})`);
    assert(deleteScenarioSnapshot(tmpSlug, afterPrune[0].id) === true, "deleteScenarioSnapshot removes target snapshot");

    // 3. Scenario Lock
    console.log("\n[3/9] Testing scenario lock & preservation across saveBrowsePlan...");
    assert(isScenarioLocked(tmpSlug) === false, "Initially unlocked");
    setScenarioLocked(tmpSlug, true);
    assert(isScenarioLocked(tmpSlug) === true, "setScenarioLocked(true) locks scenario");
    saveBrowsePlan(tmpSlug, { url: "https://example.com", viewport: { width: 1920, height: 944 }, actions: [] });
    assert(isScenarioLocked(tmpSlug) === true, "Lock flag preserved across saveBrowsePlan");
    setScenarioLocked(tmpSlug, false);
    assert(isScenarioLocked(tmpSlug) === false, "setScenarioLocked(false) unlocks scenario");

    // 4. Cross-file UI & Server API alignment
    console.log("\n[4/9] Checking cross-file DOM IDs and server 423 guards...");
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

    console.log("\n[5/9] Checking getSafeConfig() strips all raw API keys...");
    const safeCfg = getSafeConfig() as unknown as Record<string, unknown>;
    for (const secretField of ["geminiApiKey", "openaiApiKey", "anthropicApiKey", "customApiKey"]) {
      assert(!(secretField in safeCfg), `getSafeConfig() must NOT expose raw '${secretField}'`);
    }
    assert("geminiApiKeyPreview" in safeCfg && "hasGeminiKey" in safeCfg, "getSafeConfig() preserves masked preview & boolean flags");

    // 6. Password redaction across UI helpers, JSON, narrationService, and elementSelfHealer
    console.log("\n[6/9] Checking password redaction across UI, JSON, narration & self-healer...");
    // @ts-ignore JS ES module imported dynamically for runtime parity check
    const { isPasswordLikeAction, collectKnownPasswords, redactPasswordString } = await import("../dashboard/modules/studio-state.js");
    const fixtureSecret = "S3cr3t!Pass#2026";
    const fixtureBrowsePlan = {
      url: "https://example.com/login",
      viewport: { width: 1920, height: 944 },
      actions: [
        {
          type: "type",
          selector: "input#userId:visible",
          text: "demo_user_01",
          description: "'아이디' 입력창에 'demo_user_01' 입력",
          targetHtml: '<input id="userId" name="userId" type="text">',
        },
        {
          type: "type",
          selector: "input#password:visible",
          text: fixtureSecret,
          description: `'PASSWORD' 입력창에 '${fixtureSecret}' 입력`,
          targetHtml: '<input id="password" name="password" type="password">',
        },
      ],
    };
    const fixtureMoments = {
      metadata: { totalDurationMs: 6000 },
      moments: [
        {
          id: 1,
          timestamp: 1000,
          type: "type",
          selector: "input#userId:visible",
          keys: "demo_user_01",
          description: "'아이디' 입력창에 'demo_user_01' 입력",
        },
        {
          id: 2,
          timestamp: 2500,
          type: "type",
          selector: "input#password:visible",
          keys: fixtureSecret,
          description: `'PASSWORD' 입력창에 '${fixtureSecret}' 입력`,
        },
      ],
    };
    const fixtureEditPlan = {
      segments: [
        {
          description: `Typing: demo_user_01 + typing: ${fixtureSecret} + Click at (1017, 206)`,
        },
      ],
    };

    const knownPwds = collectKnownPasswords({
      browsePlan: fixtureBrowsePlan,
      moments: fixtureMoments,
      editPlan: fixtureEditPlan,
    });
    assert(knownPwds.includes(fixtureSecret), "collectKnownPasswords extracts password literal");
    assert(isPasswordLikeAction(fixtureBrowsePlan.actions[1]) === true, "isPasswordLikeAction detects password input");
    assert(isPasswordLikeAction(fixtureBrowsePlan.actions[0]) === false, "isPasswordLikeAction ignores username input");

    const redactedEditDesc = redactPasswordString(fixtureEditPlan.segments[0].description, knownPwds, false);
    const redactedMomentDesc = redactPasswordString(fixtureMoments.moments[1].description, knownPwds, true);
    const keptUserText = redactPasswordString("demo_user_01", knownPwds, false);
    assert(
      !redactedEditDesc.includes(fixtureSecret) && redactedEditDesc.includes("••••••••"),
      "redactPasswordString masks password inside edit-plan description"
    );
    assert(
      !redactedMomentDesc.includes(fixtureSecret) && redactedMomentDesc.includes("••••••••"),
      "redactPasswordString masks password inside moment description"
    );
    assert(keptUserText === "demo_user_01", "redactPasswordString preserves non-password username intact");

    const narrationWins = buildNarrationWindows(fixtureMoments as any, fixtureBrowsePlan as any, "tmp-pwd-test", "manual");
    const winStepsText = JSON.stringify(narrationWins.flatMap((w) => w.stepsInWindow));
    const winNotesText = JSON.stringify(narrationWins.map((w) => w.contextNotes || []));
    const winFallbackText = JSON.stringify(narrationWins.map((w) => w.fallbackLine || ""));
    assert(
      !winStepsText.includes(fixtureSecret) &&
        !winNotesText.includes(fixtureSecret) &&
        !winFallbackText.includes(fixtureSecret),
      "buildNarrationWindows leaks zero password literals into LLM prompt fields"
    );

    const appJsOnly = fs.readFileSync(path.resolve("dashboard/app.js"), "utf-8");
    const planEditorJs = fs.readFileSync(path.resolve("dashboard/modules/plan-editor.js"), "utf-8");
    const timelinePlayerJs = fs.readFileSync(path.resolve("dashboard/modules/timeline-player.js"), "utf-8");
    for (const [label, src] of [
      ["dashboard/app.js", appJsOnly],
      ["dashboard/modules/plan-editor.js", planEditorJs],
      ["dashboard/modules/timeline-player.js", timelinePlayerJs],
    ] as const) {
      assert(
        src.includes("redactPasswordString") && src.includes("collectKnownPasswords"),
        `${label} wires shared password redaction helpers`
      );
    }

    const healerSrc = fs.readFileSync(path.resolve("src/services/elementSelfHealer.ts"), "utf-8");
    assert(
      (healerSrc.match(/redactSecretForPrompt\(/g) || []).length >= 4,
      "elementSelfHealer redacts prompt step descriptions and input values"
    );
    assert(
      (healerSrc.match(/const isPwdInput =/g) || []).length === 2,
      "elementSelfHealer masks password input values in both extractLiveCandidates loops"
    );

    // 7. Server route security guards
    console.log("\n[7/9] Checking server route slug & lock guards...");
    const extractRouteBlock = (signature: string): string => {
      const start = serverSrc.indexOf(signature);
      assert(start !== -1, `Route found: ${signature}`);
      const nextApp = serverSrc.indexOf("\napp.", start + signature.length);
      return serverSrc.slice(start, nextApp === -1 ? serverSrc.length : nextApp);
    };
    const delSnapBlock = extractRouteBlock('app.delete("/api/scenarios/:slug/snapshots/:snapshotId"');
    assert(
      delSnapBlock.includes("isScenarioLocked(slug)") && delSnapBlock.includes("res.status(423)"),
      "DELETE /api/scenarios/:slug/snapshots/:snapshotId enforces 423 lock guard"
    );
    const stopRenderBlock = extractRouteBlock('app.post("/api/render/stop"');
    assert(
      stopRenderBlock.includes("isValidSlug") && stopRenderBlock.includes("res.status(400)"),
      "POST /api/render/stop enforces 400 slug guard"
    );
    const siteBrandBlock = extractRouteBlock('app.post("/api/site-brands/:slug"');
    assert(
      siteBrandBlock.includes("isValidSlug(slug)") &&
        siteBrandBlock.includes("res.status(400)") &&
        siteBrandBlock.includes("bakeSlide && isScenarioLocked(slug)") &&
        siteBrandBlock.includes("res.status(423)"),
      "POST /api/site-brands/:slug enforces 400 slug & 423 bakeSlide lock guards"
    );
    const genScenarioBlock = extractRouteBlock('app.post("/api/scenarios/generate"');
    assert(
      genScenarioBlock.includes("isValidSlug") && genScenarioBlock.includes("res.status(400)"),
      "POST /api/scenarios/generate enforces 400 slug guard"
    );

    // 8. Conditional groupware catalog gating
    console.log("\n[8/9] Checking conditional groupware catalog gating...");
    const plannerSrc = fs.readFileSync(path.resolve("src/services/geminiPlanner.ts"), "utf-8");
    assert(
      healerSrc.includes("function shouldIncludeGroupwareCatalogForHealer") &&
        /shouldIncludeGroupwareCatalogForHealer\([^)]+\)\s*\?\s*getGroupwarePromptContext/.test(healerSrc),
      "elementSelfHealer gates getGroupwarePromptContext by target URL"
    );
    assert(
      /includeGroupwareCatalog\s*\?\s*getGroupwarePromptContext/.test(plannerSrc),
      "geminiPlanner gates getGroupwarePromptContext by includeGroupwareCatalog"
    );

    // 9. Runtime child process windowsHide: true scanner
    console.log("\n[9/9] Scanning runtime spawn/spawnSync/execSync calls for windowsHide: true...");
    const walkCodeFiles = (dir: string): string[] => {
      const out: string[] = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...walkCodeFiles(full));
        else if (/\.(ts|js)$/.test(entry.name)) out.push(full);
      }
      return out;
    };
    const scanTargets = [...walkCodeFiles(path.resolve("src/services")), path.resolve("scripts/dashboard-server.ts")];
    const missingWindowsHide: string[] = [];
    for (const filePath of scanTargets) {
      const src = fs.readFileSync(filePath, "utf-8");
      const re = /(?<![.\w])(spawn|spawnSync|execSync|execFileSync)\s*\(/g;
      let match: RegExpExecArray | null;
      while ((match = re.exec(src)) !== null) {
        let depth = 1;
        let idx = re.lastIndex;
        while (idx < src.length && depth > 0) {
          const ch = src[idx];
          if (ch === "(") depth++;
          else if (ch === ")") depth--;
          idx++;
        }
        const callBody = src.slice(match.index, idx);
        if (!callBody.includes("windowsHide")) {
          const line = src.slice(0, match.index).split(/\r?\n/).length;
          missingWindowsHide.push(`${path.relative(process.cwd(), filePath)}:${line}`);
        }
      }
    }
    assert(
      missingWindowsHide.length === 0,
      `All runtime child process calls set windowsHide: true (missing: ${missingWindowsHide.join(", ") || "none"})`
    );

    console.log("\n=======================================================");
    console.log("🎉 All 9 Safety, Security & Runtime Guard checks passed! (0 errors)");
    console.log("=======================================================\n");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
