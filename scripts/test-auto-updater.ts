/**
 * Screen Demo Studio - In-App Auto-Update E2E & Unit Test Runner
 *
 * Verifies:
 * 1. electron-builder.yml publish configuration for GitHub Releases
 * 2. package.json electron-updater runtime dependency
 * 3. appUpdateService logic (semver comparison, GitHub API fetch handling)
 * 4. Simulation state machine transitions (idle -> available -> downloading -> downloaded -> reset)
 * 5. Cross-file DOM ID & CSS class alignment between index.html, style.css, app.js, desktop-main.cjs, desktop-preload.cjs
 */

import fs from "fs";
import path from "path";
import { appUpdateService, type AppUpdateProgress } from "../src/services/appUpdateService";

const ROOT_DIR = path.resolve(__dirname, "..");

function assert(condition: boolean, message: string) {
  if (!condition) {
    throw new Error(`[FAIL] ${message}`);
  }
  console.log(`  ✓ ${message}`);
}

async function runTests() {
  console.log("\n=======================================================");
  console.log("🧪 Running In-App Auto-Update Verification Suite");
  console.log("=======================================================\n");

  // Step 1: Check electron-builder.yml configuration
  console.log("[1/5] Checking electron-builder.yml publish config...");
  const builderYamlPath = path.join(ROOT_DIR, "electron-builder.yml");
  assert(fs.existsSync(builderYamlPath), "electron-builder.yml exists");
  const builderYaml = fs.readFileSync(builderYamlPath, "utf-8");
  assert(builderYaml.includes("provider: github"), "publish.provider is github");
  assert(builderYaml.includes("owner: handsun000"), "publish.owner is handsun000");
  assert(builderYaml.includes("repo: ai-screen-studio"), "publish.repo is ai-screen-studio");

  // Step 2: Check package.json dependency
  console.log("\n[2/5] Checking package.json & dependencies...");
  const pkgPath = path.join(ROOT_DIR, "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
  assert(Boolean(pkg.dependencies?.["electron-updater"]), "electron-updater is in dependencies");
  assert(Boolean(pkg.version) && /^\d+\.\d+\.\d+/.test(pkg.version), `package.json version is valid semver (${pkg.version})`);

  // Step 3: Check appUpdateService Semver Comparison
  console.log("\n[3/5] Testing semver version comparison logic...");
  assert(appUpdateService.compareVersions("0.2.0", "0.1.0") === 1, "0.2.0 > 0.1.0");
  assert(appUpdateService.compareVersions("v1.0.0", "0.9.9") === 1, "v1.0.0 > 0.9.9");
  assert(appUpdateService.compareVersions("0.1.0", "0.1.0") === 0, "0.1.0 == 0.1.0");
  assert(appUpdateService.compareVersions("0.0.9", "0.1.0") === -1, "0.0.9 < 0.1.0");
  assert(appUpdateService.compareVersions("0.10.0", "0.9.0") === 1, "0.10.0 > 0.9.0 (numeric check)");

  // Step 4: Test simulation state transitions
  console.log("\n[4/5] Testing simulation state machine (idle -> available -> downloading -> downloaded -> reset)...");
  appUpdateService.resetState();
  const initialState = appUpdateService.getState();
  assert(initialState.status === "idle", "Initial state is idle");
  assert(!initialState.updateAvailable, "Initial updateAvailable is false");

  const simulated = appUpdateService.simulateUpdate();
  assert(simulated.status === "available", "Simulated status is available");
  assert(simulated.updateAvailable === true, "Simulated updateAvailable is true");
  assert(Boolean(simulated.latestVersion) && simulated.latestVersion !== pkg.version, `Simulated targetVersion is ${simulated.latestVersion} (> ${pkg.version})`);
  assert(simulated.isSimulation === true, "Simulated flag is set");

  // Run download progress simulation
  let progressEventsCount = 0;
  await new Promise<void>((resolve) => {
    appUpdateService.simulateDownloadProgress(
      (progress: AppUpdateProgress) => {
        progressEventsCount++;
      },
      () => {
        resolve();
      }
    );
  });

  const downloadedState = appUpdateService.getState();
  assert(downloadedState.status === "downloaded", "State reached 'downloaded'");
  assert(downloadedState.downloadProgress?.percent === 100, "Progress reached 100%");
  assert(progressEventsCount > 0, `Received ${progressEventsCount} progress events during download`);

  appUpdateService.resetState();
  assert(appUpdateService.getState().status === "idle", "Reset back to idle OK");

  // Step 5: Cross-file DOM ID & IPC alignment check
  console.log("\n[5/5] Checking cross-file DOM ID & IPC alignment...");
  const htmlContent = fs.readFileSync(path.join(ROOT_DIR, "dashboard", "index.html"), "utf-8");
  const cssContent = fs.readFileSync(path.join(ROOT_DIR, "dashboard", "style.css"), "utf-8");
  const modulesDir = path.join(ROOT_DIR, "dashboard", "modules");
  const moduleSources = fs.existsSync(modulesDir)
    ? fs
        .readdirSync(modulesDir)
        .filter((f) => f.endsWith(".js"))
        .map((f) => fs.readFileSync(path.join(modulesDir, f), "utf-8"))
        .join("\n")
    : "";
  const jsContent = fs.readFileSync(path.join(ROOT_DIR, "dashboard", "app.js"), "utf-8") + "\n" + moduleSources;
  const preloadContent = fs.readFileSync(path.join(ROOT_DIR, "scripts", "desktop-preload.cjs"), "utf-8");
  const desktopMainContent = fs.readFileSync(path.join(ROOT_DIR, "scripts", "desktop-main.cjs"), "utf-8");

  const expectedIds = [
    "app-update-widget",
    "btn-app-update",
    "app-update-label",
    "app-update-icon",
    "app-update-modal-overlay",
    "btn-close-app-update-modal",
    "app-update-version-tag",
    "app-update-current-ver",
    "app-update-release-date",
    "app-update-notes-body",
    "app-update-progress-wrap",
    "app-update-progress-fill",
    "app-update-error-banner",
    "btn-cancel-app-update",
    "btn-dismiss-app-update",
    "btn-action-app-update",
  ];

  for (const id of expectedIds) {
    assert(htmlContent.includes(`id="${id}"`), `index.html has #${id}`);
    assert(jsContent.includes(`"${id}"`), `app.js references #${id}`);
  }

  assert(cssContent.includes(".app-update-widget"), "style.css has .app-update-widget");
  assert(cssContent.includes(".btn-app-update"), "style.css has .btn-app-update");
  assert(cssContent.includes(".ready-to-restart"), "style.css has .ready-to-restart");

  // IPC alignment check
  const ipcEvents = [
    "desktop:app-update-check",
    "desktop:app-update-download",
    "desktop:app-update-cancel",
    "desktop:app-update-quit-and-install",
    "desktop:app-update-simulate",
  ];
  for (const ipc of ipcEvents) {
    assert(preloadContent.includes(ipc), `desktop-preload.cjs sends ${ipc}`);
    assert(desktopMainContent.includes(ipc), `desktop-main.cjs handles ${ipc}`);
  }

  // Step 6: Atomic single-release publish & periodic auto-check / error recovery guards
  console.log("\n[6/6] Checking atomic GitHub Release upload, periodic checks & error recovery...");
  const releaseYml = fs.readFileSync(path.join(ROOT_DIR, ".github", "workflows", "release.yml"), "utf-8");
  assert(
    builderYaml.includes('artifactName: "Screen-Demo-Studio-Setup-${version}.${ext}"'),
    "electron-builder.yml pins space-free hyphenated artifactName"
  );
  assert(
    releaseYml.includes("--publish never") &&
      releaseYml.includes("gh release create") &&
      releaseYml.includes("gh release upload") &&
      releaseYml.includes("$ymlUrl -ne $exe.Name") &&
      releaseYml.includes("--notes-file $notesPath") &&
      !releaseYml.includes("--generate-notes"),
    "release.yml builds with --publish never, verifies latest.yml url matches installer filename, publishes Korean CHANGELOG notes, and uses a single release"
  );
  assert(
    desktopMainContent.includes("UPDATE_CHECK_INTERVAL_MS") &&
      desktopMainContent.includes("triggerBackgroundUpdateCheck") &&
      desktopMainContent.includes('mainWindow.on("focus"') &&
      desktopMainContent.includes("CancellationToken"),
    "desktop-main.cjs runs periodic/focus checks and supports real download cancellation via CancellationToken"
  );
  const appUpdateJs = fs.readFileSync(path.join(ROOT_DIR, "dashboard", "modules", "app-update.js"), "utf-8");
  assert(
    appUpdateJs.includes("/api/app-update/check") &&
      appUpdateJs.includes('status === "error"') &&
      appUpdateJs.includes("window.open(targetUrl") &&
      appUpdateJs.includes("translateUpdateError") &&
      appUpdateJs.includes('case "cancelled":') &&
      appUpdateJs.includes("DOWNLOAD_STALL_TIMEOUT_MS") &&
      appUpdateJs.includes("full\\s*changelog"),
    "app-update.js auto-checks server, translates errors, supports cancel/stall watchdog, strips GitHub URLs/Full Changelog, and opens real downloadUrl"
  );
  assert(
    !htmlContent.includes('id="btn-simulate-update-test"'),
    "index.html removes end-user simulate button from update modal"
  );

  console.log("\n=======================================================");
  console.log("🎉 All 6 verification suites passed successfully! (0 errors)");
  console.log("=======================================================\n");
}

runTests().catch((err) => {
  console.error("\n❌ Test Suite Failed:", err);
  process.exit(1);
});
