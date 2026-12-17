/**
 * Screen Demo Studio - Self-Healing & Modal Recovery Regression Tests
 *
 * Verifies with real Playwright browser & local HTML fixtures:
 * 1. Layer 1 modalRecovery detects & dismisses blocking alert inside iframe + persists INSERT_BEFORE into browse-plan.json
 * 2. Destructive confirmation dialogs ("삭제하시겠습니까?") are NEVER auto-dismissed
 * 3. Form dialogs containing input fields are NEVER auto-dismissed
 * 4. extractLiveCandidates collects activeDialogs & inModal candidates inside iframes
 * 5. saveHealedPlan persists _insertBefore cleanly and strips all transient flags
 */

import fs from "fs";
import path from "path";
import { chromium } from "playwright";
import { recoverBlockingModal } from "../src/services/recorder/modalRecovery";
import { extractLiveCandidates, saveHealedPlan } from "../src/services/elementSelfHealer";
import type { BrowsePlan, BrowsePlanAction } from "../src/types";

function assert(condition: boolean, message: string) {
  if (!condition) {
    throw new Error(`[FAIL] ${message}`);
  }
  console.log(`  ✓ ${message}`);
}

async function run() {
  console.log("\n=======================================================");
  console.log("🧪 Running Self-Healing & Modal Recovery Verification");
  console.log("=======================================================\n");

  const tmpDir = path.resolve(__dirname, "..", "data", `tmp-heal-test-${Date.now()}`);
  fs.mkdirSync(tmpDir, { recursive: true });

  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });

    // 1. Test iframe alert dialog auto-recovery + browse-plan.json persistence
    console.log("[1/5] Testing iframe blocking alert recovery & plan persistence...");
    const iframeHtml = `
      <!DOCTYPE html><html><body style="margin:0;padding:20px;">
        <button id="bgBtn">배경 버튼</button>
        <div class="ui-widget-overlay" style="position:fixed;inset:0;background:rgba(0,0,0,0.3);z-index:100;"></div>
        <div class="ui-dialog" style="position:fixed;left:200px;top:150px;width:320px;height:140px;background:#fff;z-index:101;">
          <div class="ui-dialog-title">알림</div>
          <div class="ui-dialog-content">복사되었습니다.</div>
          <div class="ui-dialog-buttonset">
            <button id="alertOk" class="_confirm" onclick="document.querySelector('.ui-dialog').style.display='none';document.querySelector('.ui-widget-overlay').style.display='none';">확인</button>
          </div>
        </div>
      </body></html>
    `;
    const mainHtml = `
      <!DOCTYPE html><html><body>
        <iframe id="chat_iframe" style="width:900px;height:600px;border:0;" srcdoc="${iframeHtml.replace(/"/g, "&quot;")}"></iframe>
      </body></html>
    `;
    await page.setContent(mainHtml, { waitUntil: "load" });
    await page.waitForTimeout(300);

    const targetAction: BrowsePlanAction = {
      type: "click",
      selector: "#bgBtn",
      iframe: "iframe#chat_iframe",
      description: "배경 버튼 클릭",
      recordedByEyedropper: true,
    };
    const plan: BrowsePlan = {
      url: "https://example.com",
      viewport: { width: 1280, height: 800 },
      recordedByEyedropper: true,
      actions: [targetAction],
    };
    fs.writeFileSync(path.join(tmpDir, "browse-plan.json"), JSON.stringify(plan, null, 2));

    // Check extractLiveCandidates detects iframe activeDialog before dismissal
    const liveBefore = await extractLiveCandidates(page, targetAction, undefined, { reason: "OVERLAY_INTERCEPTED" });
    assert(
      liveBefore.activeDialogs.length === 1 && liveBefore.activeDialogs[0].frame === "iframe#chat_iframe",
      "extractLiveCandidates detects activeDialog inside iframe#chat_iframe"
    );
    assert(
      liveBefore.candidates.some((c) => c.id === "alertOk" && Boolean(c.inModal)),
      "extractLiveCandidates marks iframe dialog button with inModal"
    );

    const moments: any[] = [];
    const recRes = await recoverBlockingModal(page, targetAction, moments, Date.now(), {
      plan,
      dataDir: tmpDir,
      saveHealedPlanFn: saveHealedPlan,
    });
    assert(recRes.recovered === true, "recoverBlockingModal auto-dismisses simple iframe alert");
    assert(recRes.frameSelector === "iframe#chat_iframe", "recoverBlockingModal identifies iframe#chat_iframe");

    const savedPlan: BrowsePlan = JSON.parse(fs.readFileSync(path.join(tmpDir, "browse-plan.json"), "utf-8"));
    assert(
      savedPlan.actions.length === 3 && savedPlan.actions[0].autoInsertedByHealer === true,
      `browse-plan.json permanently persisted inserted prerequisite (${savedPlan.actions.length} actions)`
    );

    // 2. Test destructive confirmation guard
    console.log("\n[2/5] Testing destructive confirmation guard...");
    await page.setContent(`
      <!DOCTYPE html><html><body>
        <button id="bgBtn">배경 버튼</button>
        <div class="ui-dialog" style="position:fixed;left:200px;top:150px;width:320px;height:140px;background:#fff;z-index:101;">
          <div class="ui-dialog-title">삭제 확인</div>
          <div class="ui-dialog-content">선택한 항목을 정말 삭제하시겠습니까?</div>
          <button id="delOk">확인</button>
          <button id="delCancel">취소</button>
        </div>
      </body></html>
    `);
    const destructiveCheck = await recoverBlockingModal(
      page,
      { type: "click", selector: "#bgBtn", description: "배경 버튼 클릭" },
      [],
      Date.now()
    );
    assert(destructiveCheck.recovered === false, "Destructive confirmation dialog is NEVER auto-clicked");

    // 3. Test form modal guard
    console.log("\n[3/5] Testing form modal guard...");
    await page.setContent(`
      <!DOCTYPE html><html><body>
        <button id="bgBtn">배경 버튼</button>
        <div class="ui-dialog" style="position:fixed;left:200px;top:150px;width:360px;height:200px;background:#fff;z-index:101;">
          <div class="ui-dialog-title">일정 등록</div>
          <input type="text" id="titleInput" />
          <button id="saveBtn">확인</button>
        </div>
      </body></html>
    `);
    const formCheck = await recoverBlockingModal(
      page,
      { type: "click", selector: "#bgBtn", description: "배경 버튼 클릭" },
      [],
      Date.now()
    );
    assert(formCheck.recovered === false, "Form dialog containing text input is NEVER auto-dismissed");

    // 4. Test transient flag cleanup in saveHealedPlan
    console.log("\n[4/5] Testing saveHealedPlan transient flag stripping...");
    const dirtyAction: any = {
      type: "click",
      selector: "#ok",
      description: "확인",
      _attemptedInsertBefore: true,
      _healLoopDepth: 1,
      _lastHealReason: "test",
      _insertBefore: [{ type: "wait", ms: 500, description: "대기", _attemptedInsertBefore: true }],
    };
    saveHealedPlan(tmpDir, {
      url: "https://example.com",
      viewport: { width: 1280, height: 800 },
      actions: [dirtyAction],
    });
    const cleanedRaw = fs.readFileSync(path.join(tmpDir, "browse-plan.json"), "utf-8");
    assert(!cleanedRaw.includes("_attemptedInsertBefore"), "No _attemptedInsertBefore leaked to JSON");
    assert(!cleanedRaw.includes("_healLoopDepth"), "No _healLoopDepth leaked to JSON");
    assert(!cleanedRaw.includes("_lastHealReason"), "No _lastHealReason leaked to JSON");

    // 5. Summary check
    console.log("\n[5/5] All self-healing regression checks passed!\n");
  } finally {
    await browser.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
