/**
 * Screen Demo Studio - Universal Selector & Disambiguation Verification Suite
 *
 * Tests all 4 universalization phases against real Chromium DOM:
 * 1. Tag-agnostic repeating <div> workflow cards (smwcreateform reproduction):
 *    clicking left/right '없음' in '접수 검토' row (below '완료' row) must produce 1-of-1 selectors
 *    matching the exact clicked button — never the '완료' row.
 * 2. Deep 9-level repeating <section>/<article> with identical text & no #id:
 *    dynamic depth expansion must climb past depth 6 to produce a 1-of-1 selector matching index 3 of 4.
 * 3. Playback coordinate tie-breaker (evaluateVisibleCandidatesByTargetHtml):
 *    when 4 visible buttons have 100% identical HTML, clickCoords must disambiguate to the exact target row
 *    while keeping isUniqueWinner=false.
 * 4. planSanitizer UUID/ephemeral label[for='...'] filtering & stable [for] preservation.
 * 5. Non-jQuery modals (.modal, [role='dialog']), [aria-label], .sr-only text filtering,
 *    and elementSelfHealer non-groupware landmark scoping (no fake #snb/#header/.ui-dialog).
 */

import { chromium } from "playwright";
import { getInjectedEyedropperScript } from "../src/services/actionRecorderService";
import {
  evaluateVisibleCandidatesByTargetHtml,
  pickBestVisibleCandidateByViewportAndCoords,
  hasStandaloneJQueryLastPseudo,
  stripStandaloneJQueryFirstLastPseudo,
  parseTargetHtmlFingerprint,
} from "../src/services/recorder/selectorUtils";
import { sanitizeBrowsePlan, splitSelectorCandidates } from "../src/services/planSanitizer";
import { extractLiveCandidates } from "../src/services/elementSelfHealer";
import { revealOpacityHiddenElementBeforeClick } from "../src/services/recorder/hoverRevealUtils";
import type { BrowsePlan, BrowsePlanAction } from "../src/types";

function assert(cond: boolean, msg: string) {
  if (!cond) {
    throw new Error(`[FAIL] ${msg}`);
  }
  console.log(`  ✓ ${msg}`);
}

async function run() {
  console.log("\n=======================================================");
  console.log("🧪 Running Universal Selector & Disambiguation Tests");
  console.log("=======================================================\n");

  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const capturedEvents: any[] = [];
    await page.exposeFunction("__screenDemoRecordAction", (ev: any) => {
      capturedEvents.push(ev);
    });
    await page.exposeFunction("__screenDemoIsChildPopupPage", () => false);

    const scriptSource = getInjectedEyedropperScript();
    const installAndReset = async (html: string) => {
      capturedEvents.length = 0;
      await page.setContent(html, { waitUntil: "load" });
      await page.evaluate((src) => {
        delete (window as any).__sdEyedropperInstalled;
        (0, eval)(src);
      }, scriptSource);
    };

    // ------------------------------------------------------------------
    // Test 1: smwcreateform-like repeating <div> workflow cards (8 levels deep, NO #id)
    // ------------------------------------------------------------------
    console.log("[1/5] Testing repeating <div> workflow cards ('완료' vs '접수 검토')...");
    const workflowHtml = `
      <!DOCTYPE html><html><body style="margin:0;padding:16px;font-family:sans-serif;">
        <div class="flowchart_wrap">
          <div class="flow_box">
            <div class="flow_list">
              ${[
                { name: "등록", link: "실선", next: "대기", idx: 0 },
                { name: "대기", link: "실선", next: "접수 검토", idx: 1 },
                { name: "진행", link: "실선", next: "완료", idx: 2 },
                { name: "완료", link: "없음", next: "없음", idx: 3 },
                { name: "접수 검토", link: "없음", next: "없음", idx: 4 },
              ]
                .map(
                  (row) => `
                <div class="flow_block flow_node" data-row-check="${row.name}" style="display:flex;align-items:center;gap:8px;height:44px;border-bottom:1px solid #ddd;">
                  <div class="flow_head"><button type="button" class="node_btn">${row.name}</button></div>
                  <div class="flow_link_sort">
                    <div class="flow_link">
                      <div class="link_div">
                        <div class="link_style">
                          <div class="combobox">
                            <button type="button" data-toggle="dropdown" class="select_code" data-marker="${row.name}-left">${row.link}</button>
                          </div>
                        </div>
                      </div>
                      <div class="next_node">
                        <div class="combobox">
                          <button type="button" data-toggle="dropdown" class="select_code" data-marker="${row.name}-right">${row.next}</button>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>`
                )
                .join("")}
            </div>
          </div>
        </div>
      </body></html>
    `;

    await installAndReset(workflowHtml);

    // Strip data-marker ONLY during capture test so we reproduce real HTML where all 4 '없음' buttons are identical
    await page.evaluate(() => {
      document.querySelectorAll("[data-row-check]").forEach((el) => el.removeAttribute("data-row-check"));
      document.querySelectorAll("button.select_code").forEach((b) => {
        (b as any).__testMarker = b.getAttribute("data-marker");
        b.removeAttribute("data-marker");
      });
    });

    await page.click("button.select_code >> nth=8"); // 접수 검토 left ('없음')
    await page.waitForTimeout(100);
    const evLeft = capturedEvents.filter((e) => e.kind === "click").pop();
    assert(Boolean(evLeft && evLeft.selector), `Captured left '없음' selector: ${evLeft?.selector}`);
    const leftTopSel = splitSelectorCandidates(evLeft.selector)[0];
    const leftResolved = await page.locator(leftTopSel).evaluateAll((els) => ({
      count: els.length,
      markers: els.map((e) => (e as any).__testMarker),
    }));
    assert(
      leftResolved.count === 1 && leftResolved.markers[0] === "접수 검토-left",
      `Left top selector matches exact 1-of-1 '접수 검토-left' (got count=${leftResolved.count}, markers=${JSON.stringify(leftResolved.markers)}, sel=${leftTopSel})`
    );

    await page.click("button.select_code >> nth=9"); // 접수 검토 right ('없음')
    await page.waitForTimeout(100);
    const evRight = capturedEvents.filter((e) => e.kind === "click").pop();
    const rightTopSel = splitSelectorCandidates(evRight.selector)[0];
    const rightResolved = await page.locator(rightTopSel).evaluateAll((els) => ({
      count: els.length,
      markers: els.map((e) => (e as any).__testMarker),
    }));
    assert(
      rightResolved.count === 1 && rightResolved.markers[0] === "접수 검토-right",
      `Right top selector matches exact 1-of-1 '접수 검토-right' (got count=${rightResolved.count}, markers=${JSON.stringify(rightResolved.markers)}, sel=${rightTopSel})`
    );

    // Also verify ALL returned candidates match index 0 === exact target (none match '완료' first)
    for (const cand of splitSelectorCandidates(evLeft.selector)) {
      const m = await page.locator(cand).evaluateAll((els) => (els[0] as any)?.__testMarker);
      assert(m === "접수 검토-left", `Every left candidate resolves first to '접수 검토-left' (got ${m} for ${cand})`);
    }

    // ------------------------------------------------------------------
    // Test 2: Deep 9-level repeating <section>/<article> with identical text & no #id
    // ------------------------------------------------------------------
    console.log("\n[2/5] Testing deep 9-level nesting past old depth=6 cutoff...");
    const deepHtml = `
      <!DOCTYPE html><html><body style="margin:0;padding:16px;">
        <div class="l1"><div class="l2"><div class="l3">
          ${[0, 1, 2, 3]
            .map(
              (idx) => `
            <section class="card" style="padding:8px;">
              <article class="inner"><div class="wrap"><div class="slot"><div class="ctrl"><div class="btnbox">
                <button type="button" class="act" data-idx-hidden="${idx}">실행</button>
              </div></div></div></div></article>
            </section>`
            )
            .join("")}
        </div></div></div>
      </body></html>
    `;
    await installAndReset(deepHtml);
    await page.evaluate(() => {
      document.querySelectorAll("button.act").forEach((b) => {
        (b as any).__testIdx = b.getAttribute("data-idx-hidden");
        b.removeAttribute("data-idx-hidden");
      });
    });

    await page.click("button.act >> nth=2"); // 3rd card (idx=2)
    await page.waitForTimeout(100);
    const evDeep = capturedEvents.filter((e) => e.kind === "click").pop();
    const deepTopSel = splitSelectorCandidates(evDeep.selector)[0];
    const deepResolved = await page.locator(deepTopSel).evaluateAll((els) => ({
      count: els.length,
      idxs: els.map((e) => (e as any).__testIdx),
    }));
    assert(
      deepResolved.count === 1 && deepResolved.idxs[0] === "2",
      `Deep 9-level top selector uniquely matches idx='2' (got count=${deepResolved.count}, idxs=${JSON.stringify(deepResolved.idxs)}, sel=${deepTopSel})`
    );

    // ------------------------------------------------------------------
    // Test 3: Phase 2 coordinate tie-breaker on identical multi-matches
    // ------------------------------------------------------------------
    console.log("\n[3/5] Testing playback coordinate tie-breaker on identical buttons...");
    await page.setContent(workflowHtml, { waitUntil: "load" });
    const leftTargetBox = (await page.locator("button[data-marker='접수 검토-left']").boundingBox())!;
    const rightTargetBox = (await page.locator("button[data-marker='접수 검토-right']").boundingBox())!;
    // Strip markers so all 4 '없음' buttons have 100% identical HTML
    await page.evaluate(() => {
      document.querySelectorAll("[data-row-check]").forEach((el) => el.removeAttribute("data-row-check"));
      document.querySelectorAll("button.select_code").forEach((b) => {
        (b as any).__testMarker = b.getAttribute("data-marker");
        b.removeAttribute("data-marker");
      });
    });

    const ambigLoc = page.locator("div.combobox button.select_code:text-is('없음'):visible");
    const fp = parseTargetHtmlFingerprint(`<button type="button" data-toggle="dropdown" class="select_code">없음</button>`)!;

    const resLeft = await evaluateVisibleCandidatesByTargetHtml(
      ambigLoc,
      [0, 1, 2, 3],
      fp,
      false,
      {
        clickCoords: { x: leftTargetBox.x + leftTargetBox.width / 2, y: leftTargetBox.y + leftTargetBox.height / 2 },
        recordedViewport: { width: 1280, height: 800 },
      }
    );
    const chosenLeft = await resLeft.locator.evaluate((el) => (el as any).__testMarker);
    assert(
      chosenLeft === "접수 검토-left" && resLeft.isUniqueWinner === false,
      `Tie-breaker picked '접수 검토-left' with isUniqueWinner=false (got ${chosenLeft}, unique=${resLeft.isUniqueWinner})`
    );

    const resRight = await evaluateVisibleCandidatesByTargetHtml(
      ambigLoc,
      [0, 1, 2, 3],
      fp,
      false,
      {
        clickCoords: { x: rightTargetBox.x + rightTargetBox.width / 2, y: rightTargetBox.y + rightTargetBox.height / 2 },
        recordedViewport: { width: 1280, height: 800 },
      }
    );
    const chosenRight = await resRight.locator.evaluate((el) => (el as any).__testMarker);
    assert(
      chosenRight === "접수 검토-right" && resRight.isUniqueWinner === false,
      `Tie-breaker picked '접수 검토-right' with isUniqueWinner=false (got ${chosenRight}, unique=${resRight.isUniqueWinner})`
    );

    // ------------------------------------------------------------------
    // Test 4: Phase 3 planSanitizer UUID label[for='...'] filtering
    // ------------------------------------------------------------------
    console.log("\n[4/5] Testing planSanitizer UUID label[for] filtering...");
    const testPlan: BrowsePlan = {
      url: "https://example.com",
      viewport: { width: 1280, height: 800 },
      recordedByEyedropper: true,
      actions: [
        {
          type: "click",
          selector: "label[for='line_39bb6835-fa38-6ad9-9c44-cc77be4103ce_1']:visible, div.link_style > div.combobox > ul.drop_menu > li:nth-of-type(1) > label:visible",
          targetHtml: `<label for="line_39bb6835-fa38-6ad9-9c44-cc77be4103ce_1"><span class="ls ls_solid1">실선(화살표)</span></label>`,
          description: "'실선(화살표)' 요소 클릭",
          recordedByEyedropper: true,
        },
        {
          type: "click",
          selector: "ul.drop_menu label:has-text('세로형 차트'):visible",
          targetHtml: `<label for="al2">세로형 차트</label>`,
          description: "'세로형 차트' 요소 클릭",
          recordedByEyedropper: true,
        },
      ],
    };
    const { plan: sanitized } = sanitizeBrowsePlan(testPlan);
    assert(
      !sanitized.actions[0].selector!.includes("39bb6835-fa38-6ad9"),
      `UUID label[for] stripped from selector (${sanitized.actions[0].selector})`
    );
    assert(
      sanitized.actions[1].selector!.startsWith("label[for='al2']:visible"),
      `Stable label[for='al2'] preserved first (${sanitized.actions[1].selector})`
    );

    // ------------------------------------------------------------------
    // Test 5: Phase 4 non-jQuery modals, aria-label, .sr-only, & selfHealer landmarks
    // ------------------------------------------------------------------
    console.log("\n[5/5] Testing non-jQuery modals, aria-label, sr-only & selfHealer landmarks...");
    const modernHtml = `
      <!DOCTYPE html><html><body style="margin:0;padding:16px;">
        <header style="padding:10px;"><button type="button" aria-label="Open settings" class="icon-btn">⚙<span class="sr-only">Hidden label</span></button></header>
        <aside style="width:180px;padding:10px;"><button type="button" class="side-link">Dashboard</button></aside>
        <div class="modal" style="position:fixed;left:200px;top:120px;width:300px;height:140px;background:#fff;">
          <button type="button" class="confirm-bs">Save BS</button>
        </div>
        <div role="dialog" style="position:fixed;left:560px;top:120px;width:300px;height:140px;background:#fff;">
          <button type="button" class="confirm-aria" aria-label="Confirm dialog">OK</button>
        </div>
      </body></html>
    `;
    await installAndReset(modernHtml);

    await page.click("button.confirm-bs");
    await page.waitForTimeout(80);
    const evBs = capturedEvents.filter((e) => e.kind === "click").pop();
    assert(
      evBs.selector.includes(".modal:visible") &&
        !evBs.selector.includes(".ui-dialog:visible") &&
        !evBs.selector.includes(".modal:visible div.modal"),
      `Bootstrap .modal uses .modal:visible prefix without doubling (${evBs.selector})`
    );

    await page.click("button.confirm-aria");
    await page.waitForTimeout(80);
    const evAria = capturedEvents.filter((e) => e.kind === "click").pop();
    assert(
      evAria.selector.includes("[role='dialog']:visible") &&
        evAria.selector.includes("[aria-label='Confirm dialog']") &&
        !evAria.selector.includes(".ui-dialog:visible"),
      `ARIA dialog uses [role='dialog']:visible & aria-label (${evAria.selector})`
    );

    await page.click("button.icon-btn");
    await page.waitForTimeout(80);
    const evHdr = capturedEvents.filter((e) => e.kind === "click").pop();
    assert(
      evHdr.selector.includes("[aria-label='Open settings']") && !evHdr.selector.includes("Hidden label"),
      `aria-label captured & .sr-only text excluded (${evHdr.selector})`
    );

    const mockAction: BrowsePlanAction = { type: "click", selector: ".missing", description: "missing" };
    const healerOut = await extractLiveCandidates(page, mockAction);
    const hdrCand = healerOut.candidates.find((c) => c.ariaLabel === "Open settings");
    const sideCand = healerOut.candidates.find((c) => c.text === "Dashboard");
    const bsCand = healerOut.candidates.find((c) => c.text === "Save BS");
    const ariaCand = healerOut.candidates.find((c) => c.text === "OK");

    assert(
      Boolean(hdrCand && hdrCand.suggestedSelector.startsWith("header ") && !hdrCand.suggestedSelector.includes("#header")),
      `selfHealer uses 'header ' not fake '#header ' (got ${hdrCand?.suggestedSelector})`
    );
    assert(
      Boolean(sideCand && sideCand.suggestedSelector.startsWith("aside ") && !sideCand.suggestedSelector.includes("#snb")),
      `selfHealer uses 'aside ' not fake '#snb ' (got ${sideCand?.suggestedSelector})`
    );
    assert(
      Boolean(bsCand && bsCand.suggestedSelector.startsWith(".modal:visible ")),
      `selfHealer uses '.modal:visible ' for Bootstrap modal (got ${bsCand?.suggestedSelector})`
    );
    assert(
      Boolean(ariaCand && ariaCand.suggestedSelector.startsWith("[role='dialog']:visible ")),
      `selfHealer uses '[role=dialog]:visible ' for ARIA dialog (got ${ariaCand?.suggestedSelector})`
    );

    // ------------------------------------------------------------------
    // Test 6: Audit regressions (aria-label fingerprint, sanitizer modalPrefix, iframe local clickCoords)
    // ------------------------------------------------------------------
    console.log("\n[6/7] Testing audit edge cases (aria-label fingerprint, modalPrefix, iframe coords)...");
    const ariaFp = parseTargetHtmlFingerprint(`<button type="button" aria-label="Close panel">X</button>`);
    assert(
      Boolean(ariaFp && ariaFp.attrs["aria-label"] === "Close panel"),
      `parseTargetHtmlFingerprint extracts aria-label (got ${JSON.stringify(ariaFp?.attrs)})`
    );

    const modalSanPlan: BrowsePlan = {
      url: "https://example.com",
      viewport: { width: 1280, height: 800 },
      recordedByEyedropper: true,
      actions: [
        {
          type: "click",
          selector: ".modal:visible button.save-btn:visible",
          targetHtml: `<button type="button" class="save-btn" aria-label="Save changes">Save</button>`,
          description: "Save changes",
          recordedByEyedropper: true,
        },
        {
          type: "click",
          selector: "[role='dialog']:visible button.ok-btn:visible",
          targetHtml: `<button type="button" class="ok-btn" aria-label="Confirm action">OK</button>`,
          description: "Confirm action",
          recordedByEyedropper: true,
        },
      ],
    };
    const { plan: modalSanitized } = sanitizeBrowsePlan(modalSanPlan);
    assert(
      modalSanitized.actions[0].selector!.startsWith(".modal:visible button[aria-label='Save changes']:visible"),
      `planSanitizer keeps .modal:visible prefix on aria-label (${modalSanitized.actions[0].selector})`
    );
    assert(
      modalSanitized.actions[1].selector!.startsWith("[role='dialog']:visible button[aria-label='Confirm action']:visible"),
      `planSanitizer keeps [role='dialog']:visible prefix on aria-label (${modalSanitized.actions[1].selector})`
    );

    // Inside a 600x400 iframe with recordedViewport=1920x1080, local iframe clickCoords must NOT be scaled down by 600/1920
    const iframeHtml = `
      <!DOCTYPE html><html><body style="margin:0;padding:10px;">
        ${[0, 1, 2, 3]
          .map(
            (i) =>
              `<div style="height:40px;display:flex;align-items:center;"><button type="button" class="same-btn" data-row="${i}">없음</button></div>`
          )
          .join("")}
      </body></html>
    `;
    await page.setContent(
      `<!DOCTYPE html><html><body><iframe id="sub" style="width:600px;height:400px;border:0;" srcdoc="${iframeHtml.replace(/"/g, "&quot;")}"></iframe></body></html>`,
      { waitUntil: "load" }
    );
    const frame = page.frameLocator("iframe#sub");
    const row3Box = (await frame.locator("button[data-row='3']").boundingBox())!;
    const iframeElBox = (await page.locator("iframe#sub").boundingBox())!;
    const localX = row3Box.x - iframeElBox.x + row3Box.width / 2;
    const localY = row3Box.y - iframeElBox.y + row3Box.height / 2;
    await frame.locator("button.same-btn").evaluateAll((els) => {
      els.forEach((el) => {
        (el as any).__rowMarker = el.getAttribute("data-row");
        el.removeAttribute("data-row");
      });
    });
    const iframeRes = await evaluateVisibleCandidatesByTargetHtml(
      frame.locator("button.same-btn:visible"),
      [0, 1, 2, 3],
      parseTargetHtmlFingerprint(`<button type="button" class="same-btn">없음</button>`)!,
      false,
      {
        clickCoords: { x: localX, y: localY },
        recordedViewport: { width: 1920, height: 1080 },
      }
    );
    const iframeWinner = await iframeRes.locator.evaluate((el) => (el as any).__rowMarker);
    assert(
      iframeWinner === "3" && iframeRes.isUniqueWinner === false,
      `iframe coordinate tie-breaker picks row '3' without viewport distortion (got ${iframeWinner}, unique=${iframeRes.isUniqueWinner})`
    );

    // ------------------------------------------------------------------
    // Test 7: Pseudo-class preservation, in-scroll-viewport multi-match & tall card scoping
    // ------------------------------------------------------------------
    console.log("\n[7/7] Testing :last-of-type preservation, in-viewport multi-match & tall card scoping...");

    // 7a. Pure pseudo-class helper assertions
    assert(hasStandaloneJQueryLastPseudo("div.msg_answer:last-of-type button._source") === false, "hasStandaloneJQueryLastPseudo ignores :last-of-type");
    assert(hasStandaloneJQueryLastPseudo("div.msg_answer:last-child button._source") === false, "hasStandaloneJQueryLastPseudo ignores :last-child");
    assert(hasStandaloneJQueryLastPseudo("button._source:last") === true, "hasStandaloneJQueryLastPseudo detects standalone :last");
    assert(hasStandaloneJQueryLastPseudo("button._source:last:visible") === true, "hasStandaloneJQueryLastPseudo detects standalone :last:visible");
    assert(
      stripStandaloneJQueryFirstLastPseudo("div#chat .msg_answer:last-of-type button._source:visible") ===
        "div#chat .msg_answer:last-of-type button._source:visible",
      "stripStandaloneJQueryFirstLastPseudo preserves :last-of-type verbatim"
    );
    assert(
      stripStandaloneJQueryFirstLastPseudo("div#chat .msg_answer:first-of-type button._source:visible") ===
        "div#chat .msg_answer:first-of-type button._source:visible",
      "stripStandaloneJQueryFirstLastPseudo preserves :first-of-type verbatim"
    );
    assert(
      stripStandaloneJQueryFirstLastPseudo("div#chat .msg_answer:last-child button._source:visible") ===
        "div#chat .msg_answer:last-child button._source:visible",
      "stripStandaloneJQueryFirstLastPseudo preserves :last-child verbatim"
    );
    assert(
      stripStandaloneJQueryFirstLastPseudo("div#chat .msg_answer:first-child button._source:visible") ===
        "div#chat .msg_answer:first-child button._source:visible",
      "stripStandaloneJQueryFirstLastPseudo preserves :first-child verbatim"
    );
    assert(
      stripStandaloneJQueryFirstLastPseudo("button._source:last") === "button._source",
      "stripStandaloneJQueryFirstLastPseudo strips standalone :last"
    );
    assert(
      stripStandaloneJQueryFirstLastPseudo("button._source:first:visible") === "button._source:visible",
      "stripStandaloneJQueryFirstLastPseudo strips standalone :first before :visible"
    );

    // 7b. Tall scrollable chat container with 3 repeating answers (each 650px > 75% of 800px viewport)
    await page.setViewportSize({ width: 1280, height: 800 });
    const tallChatHtml = `
      <!DOCTYPE html><html><body style="margin:0;padding:20px;">
        <div id="chat" style="width:420px;height:420px;overflow-y:auto;border:1px solid #ccc;position:relative;">
          <div class="msg_answer" style="height:650px;display:flex;flex-direction:column;justify-content:space-between;border-bottom:1px solid #eee;padding:16px;box-sizing:border-box;">
            <div><h3>교직원 교육 안내</h3><p>첫 번째 답변 본문입니다.</p></div>
            <div><button type="button" class="_source">검토한 정보</button></div>
          </div>
          <div class="msg_answer" style="height:650px;display:flex;flex-direction:column;justify-content:space-between;border-bottom:1px solid #eee;padding:16px;box-sizing:border-box;">
            <div><h3>교원 기술연수 신청</h3><p>두 번째 답변 본문입니다.</p></div>
            <div><button type="button" class="_source">검토한 정보</button></div>
          </div>
          <div class="msg_answer" style="height:650px;display:flex;flex-direction:column;justify-content:space-between;padding:16px;box-sizing:border-box;">
            <div><h3>학칙 개정 요약</h3><p>세 번째 답변 본문입니다.</p></div>
            <div><button type="button" class="_source">검토한 정보</button></div>
          </div>
        </div>
      </body></html>
    `;
    await installAndReset(tallChatHtml);

    // Scroll so ONLY answer #2's button is visible inside #chat scroll viewport (answer #1 above, #3 below)
    await page.evaluate(() => {
      const chat = document.getElementById("chat")!;
      chat.scrollTop = 920; // answer #2 bottom button at y=1300-padding inside #chat (visible around 920..1340)
    });
    await page.waitForTimeout(100);

    const srcLoc = page.locator("div#chat button._source:visible");
    const pickedMiddle = await pickBestVisibleCandidateByViewportAndCoords(srcLoc, [0, 1, 2]);
    const middleIdx = await pickedMiddle.locator.evaluate((el) => {
      return Array.from(document.querySelectorAll("div#chat button._source")).indexOf(el);
    });
    assert(
      middleIdx === 1 && pickedMiddle.inViewportCount === 1,
      `pickBestVisibleCandidateByViewportAndCoords picks middle #2 button in scroll viewport (got idx=${middleIdx}, inVp=${pickedMiddle.inViewportCount})`
    );

    const evalMiddle = await evaluateVisibleCandidatesByTargetHtml(
      srcLoc,
      [0, 1, 2],
      parseTargetHtmlFingerprint(`<button type="button" class="_source">검토한 정보</button>`)!,
      false
    );
    const evalMiddleIdx = await evalMiddle.locator.evaluate((el) => {
      return Array.from(document.querySelectorAll("div#chat button._source")).indexOf(el);
    });
    assert(
      evalMiddleIdx === 1,
      `evaluateVisibleCandidatesByTargetHtml (tied score, no coords) picks middle #2 button in scroll viewport (got idx=${evalMiddleIdx})`
    );

    // Eyedropper click on tall middle #2 answer button must capture a 1-of-1 unique selector resolving strictly to #2
    await page.locator("div#chat .msg_answer").nth(1).locator("button._source").click();
    await page.waitForTimeout(100);
    const evTall2 = capturedEvents.filter((e) => e.kind === "click").pop();
    const firstTallSel = splitSelectorCandidates(evTall2.selector)[0];
    const tallMatches = await page.locator(firstTallSel).count();
    const tallMatchedIdx =
      tallMatches === 1
        ? await page.locator(firstTallSel).first().evaluate((el) => {
            return Array.from(document.querySelectorAll("div#chat button._source")).indexOf(el);
          })
        : -1;
    assert(
      tallMatches === 1 && tallMatchedIdx === 1,
      `Eyedropper scopes tall (>75% vh) answer #2 uniquely (matches=${tallMatches}, idx=${tallMatchedIdx}, sel=${firstTallSel})`
    );

    // Scroll to bottom answer #3 and verify preserved :last-of-type & in-viewport selection both pick #3
    await page.evaluate(() => {
      const chat = document.getElementById("chat")!;
      chat.scrollTop = chat.scrollHeight;
    });
    await page.waitForTimeout(100);

    const lastOfTypeSel = stripStandaloneJQueryFirstLastPseudo("div#chat .msg_answer:last-of-type button._source:visible");
    const lastOfTypeCount = await page.locator(lastOfTypeSel).count();
    const lastOfTypeIdx =
      lastOfTypeCount === 1
        ? await page.locator(lastOfTypeSel).first().evaluate((el) => {
            return Array.from(document.querySelectorAll("div#chat button._source")).indexOf(el);
          })
        : -1;
    assert(
      lastOfTypeCount === 1 && lastOfTypeIdx === 2,
      `Preserved :last-of-type matches strictly button #3 (count=${lastOfTypeCount}, idx=${lastOfTypeIdx})`
    );

    const pickedLast = await pickBestVisibleCandidateByViewportAndCoords(srcLoc, [0, 1, 2]);
    const lastIdx = await pickedLast.locator.evaluate((el) => {
      return Array.from(document.querySelectorAll("div#chat button._source")).indexOf(el);
    });
    assert(
      lastIdx === 2,
      `pickBestVisibleCandidateByViewportAndCoords picks bottom #3 button in scroll viewport (got idx=${lastIdx})`
    );

    // ------------------------------------------------------------------
    // Test 8: opacity: 0 hover-revealed button pre-click reveal (normal, iframe, pointer-events:none wrapper)
    // ------------------------------------------------------------------
    console.log("\n[8/8] Testing opacity:0 hover-revealed button pre-click reveal (including iframe & pointer-events:none)...");
    const hoverHtml = `
      <!DOCTYPE html><html><body style="margin:0;padding:24px;font-family:sans-serif;">
        <button type="button" id="normal-btn" style="padding:10px 18px;">Normal Button</button>
        <div class="card-pe" style="margin-top:24px;width:360px;padding:16px;border:1px solid #ccc;display:flex;justify-content:space-between;align-items:center;">
          <span>Card Row</span>
          <div class="pe-wrap" style="opacity:0;pointer-events:none;transition:opacity 0.12s ease;">
            <button type="button" id="pe-btn" style="padding:6px 12px;">Hidden PE Btn</button>
          </div>
        </div>
        <style>
          .card-pe:hover .pe-wrap { opacity: 1 !important; pointer-events: auto !important; }
        </style>
        <iframe id="chat-frame" style="margin-top:24px;width:480px;height:180px;border:1px solid #999;"></iframe>
      </body></html>
    `;
    await page.setContent(hoverHtml, { waitUntil: "load" });
    await page.evaluate(() => {
      const f = document.getElementById("chat-frame") as HTMLIFrameElement;
      const doc = f.contentDocument!;
      doc.open();
      doc.write(`
        <!DOCTYPE html><html><body style="margin:0;padding:16px;font-family:sans-serif;">
          <style>
            .msg_box { padding:16px; border:1px solid #ddd; display:flex; justify-content:space-between; align-items:center; }
            .btn_temp { opacity: 0; transition: opacity 0.15s ease; padding: 6px 12px; }
            .msg_box:hover .btn_temp { opacity: 1; }
          </style>
          <div class="msg_box">
            <span>AI Answer</span>
            <button type="button" class="btn_temp">자주 쓰는 요청</button>
          </div>
        </body></html>
      `);
      doc.close();
    });

    // Case A: normal button (opacity: 1) -> returns false immediately (<150ms)
    const normalBtn = page.locator("#normal-btn");
    const nBox = (await normalBtn.boundingBox())!;
    const t0A = Date.now();
    const resA = await revealOpacityHiddenElementBeforeClick(page, normalBtn, {
      x: nBox.x + nBox.width / 2,
      y: nBox.y + nBox.height / 2,
    });
    const elapsedA = Date.now() - t0A;
    assert(
      resA === false && elapsedA < 150,
      `Case A: normal opacity=1 button bypasses hover reveal immediately (res=${resA}, elapsed=${elapsedA}ms)`
    );

    // Case B: iframe button hidden via opacity:0 until parent .msg_box:hover
    const frameBtn = page.frameLocator("#chat-frame").locator("button.btn_temp");
    const fBox = (await frameBtn.boundingBox())!;
    const opBeforeB = await frameBtn.evaluate((el) => parseFloat(window.getComputedStyle(el).opacity || "1"));
    assert(opBeforeB < 0.05, `Case B: iframe button initially hidden (opacity=${opBeforeB})`);
    const t0B = Date.now();
    const resB = await revealOpacityHiddenElementBeforeClick(page, frameBtn, {
      x: fBox.x + fBox.width / 2,
      y: fBox.y + fBox.height / 2,
    });
    const elapsedB = Date.now() - t0B;
    const opAfterB = await frameBtn.evaluate((el) => parseFloat(window.getComputedStyle(el).opacity || "1"));
    assert(
      resB === true && opAfterB >= 0.8 && elapsedB >= 500,
      `Case B: iframe hover button revealed before click (res=${resB}, opacity=${opAfterB.toFixed(2)}, elapsed=${elapsedB}ms)`
    );

    // Move mouse away to reset hover states before Case C
    await page.mouse.move(10, 10);
    await page.waitForTimeout(250);

    // Case C: opacity:0; pointer-events:none wrapper revealed by parent .card-pe:hover
    const peBtn = page.locator("#pe-btn");
    const pBox = (await peBtn.boundingBox())!;
    const opBeforeC = await peBtn.evaluate((el) => {
      let cur: HTMLElement | null = el as HTMLElement;
      let eff = 1;
      while (cur && cur !== document.body) {
        eff *= parseFloat(window.getComputedStyle(cur).opacity || "1");
        cur = cur.parentElement;
      }
      return eff;
    });
    assert(opBeforeC < 0.05, `Case C: pointer-events:none wrapped button initially hidden (effOpacity=${opBeforeC})`);
    const resC = await revealOpacityHiddenElementBeforeClick(page, peBtn, {
      x: pBox.x + pBox.width / 2,
      y: pBox.y + pBox.height / 2,
    });
    const opAfterC = await peBtn.evaluate((el) => {
      let cur: HTMLElement | null = el as HTMLElement;
      let eff = 1;
      while (cur && cur !== document.body) {
        eff *= parseFloat(window.getComputedStyle(cur).opacity || "1");
        cur = cur.parentElement;
      }
      return eff;
    });
    assert(
      resC === true && opAfterC >= 0.8,
      `Case C: pointer-events:none wrapped button revealed via parent hover (res=${resC}, effOpacity=${opAfterC.toFixed(2)})`
    );

    console.log("\n=======================================================");
    console.log("🎉 All 8 Universal Selector & Hover Reveal Tests PASSED! (0 errors)");
    console.log("=======================================================\n");
  } finally {
    await browser.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
