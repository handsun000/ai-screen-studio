/**
 * Screen Demo Studio - CLI Auto-Installer E2E & Unit Test Runner
 *
 * Verifies:
 * 1. CLI install recipes registry completeness (claude, gemini, codex, copilot, ollama, naoncode, agy)
 * 2. npm/winget command and arguments formatting
 * 3. Simulation install state handling
 * 4. Cache invalidation & live CLI re-detection integration
 * 5. Cross-file endpoint and DOM ID alignment (dashboard-server.ts <-> app.js)
 */

import fs from "fs";
import path from "path";
import { cliInstallerService, CLI_INSTALL_RECIPES } from "../src/services/cliInstallerService";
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
  console.log("🧪 Running CLI Auto-Installer Verification Suite");
  console.log("=======================================================\n");

  // Step 1: Check recipes registry completeness
  console.log("[1/5] Checking CLI install recipes completeness...");
  const recipes = cliInstallerService.getRecipes();
  assert(recipes.length >= 7, `Total ${recipes.length} CLI recipes registered`);

  const expectedCliIds = ["claude", "gemini", "codex", "copilot", "ollama", "naoncode", "agy"];
  for (const id of expectedCliIds) {
    const r = cliInstallerService.getRecipe(id);
    assert(Boolean(r), `Recipe for '${id}' exists`);
    assert(Boolean(r?.docsUrl), `Recipe '${id}' has docsUrl: ${r?.docsUrl}`);
  }

  // Step 2: Validate command & arguments
  console.log("\n[2/5] Validating npm / winget commands and args...");
  const claudeRecipe = CLI_INSTALL_RECIPES["claude"];
  assert(claudeRecipe.installType === "npm", "claude installType is npm");
  assert(claudeRecipe.args.includes("@anthropic-ai/claude-code"), "claude args include package name");

  const geminiRecipe = CLI_INSTALL_RECIPES["gemini"];
  assert(geminiRecipe.installType === "npm", "gemini installType is npm");
  assert(geminiRecipe.args.includes("@google/gemini-cli"), "gemini args include package name");

  const ollamaRecipe = CLI_INSTALL_RECIPES["ollama"];
  assert(ollamaRecipe.installType === "winget", "ollama installType is winget");
  assert(ollamaRecipe.args.includes("Ollama.Ollama"), "ollama args include winget package ID");

  // Step 3: Test simulation install
  console.log("\n[3/5] Testing simulation install flow...");
  const simResult = cliInstallerService.simulateInstall("claude");
  assert(simResult.success === true, "Simulate install returns success = true");
  assert(simResult.message.includes("Claude Code CLI"), "Message mentions Claude Code CLI");
  assert(simResult.output.includes("@anthropic-ai/claude-code"), "Output includes package name");

  // Step 4: Test live CLI detection & cache invalidation
  console.log("\n[4/5] Testing live CLI detection & cache invalidation...");
  const initialClis = detectAvailableClis(false);
  assert(Array.isArray(initialClis) && initialClis.length > 0, "Initial availableClis detected");
  const forceRefreshed = detectAvailableClis(true);
  assert(Array.isArray(forceRefreshed) && forceRefreshed.length > 0, "Force-refreshed availableClis detected");

  // Step 5: Cross-file DOM ID & Endpoint alignment
  console.log("\n[5/5] Checking cross-file DOM ID & API endpoint alignment...");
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

  assert(serverCode.includes('app.get("/api/cli-tools/recipes"'), "server has GET /api/cli-tools/recipes");
  assert(serverCode.includes('app.post("/api/cli-tools/install"'), "server has POST /api/cli-tools/install");
  assert(serverCode.includes('app.post("/api/cli-tools/simulate"'), "server has POST /api/cli-tools/simulate");

  assert(appJsCode.includes('"/api/cli-tools/install"'), "app.js calls /api/cli-tools/install");
  assert(appJsCode.includes('"#btn-install-cli"'), "app.js selects #btn-install-cli");
  assert(appJsCode.includes('id="btn-install-cli"'), "app.js injects #btn-install-cli markup");
  assert(appJsCode.includes('"#modal-cli-provider-select"'), "app.js handles #modal-cli-provider-select");
  assert(appJsCode.includes('"#modal-cli-test-result"'), "app.js updates #modal-cli-test-result");

  console.log("\n=======================================================");
  console.log("🎉 All 5 CLI installer verification suites passed! (0 errors)");
  console.log("=======================================================\n");
}

runTests().catch((err) => {
  console.error("\n❌ CLI Installer Test Suite Failed:", err);
  process.exit(1);
});
