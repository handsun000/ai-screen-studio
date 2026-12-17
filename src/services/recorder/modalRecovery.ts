import type { Frame, Locator, Page } from "playwright";
import type { BrowsePlan, BrowsePlanAction } from "../../types";
import { triggerClickVisualizer } from "./actionSafety";

export interface ModalRecoveryResult {
  recovered: boolean;
  insertedActions: BrowsePlanAction[];
  closedDialogTitle?: string;
  clickedSelector?: string;
  frameSelector?: string;
}

const DESTRUCTIVE_DIALOG_REGEX =
  /삭제|제거|폐기|탈퇴|로그아웃|초기화|저장하지\s*않고|취소하시겠습니까|중단하시겠습니까|정말\s*닫으시겠습니까/;

const DESTRUCTIVE_BUTTON_REGEX = /삭제|제거|취소|아니오|거부|로그아웃|중단|폐기/;

const SAFE_CONFIRM_TEXTS = new Set(["확인", "닫기", "ok", "예", "알겠습니다"]);

const DIALOG_CONTAINER_SELECTOR =
  ".ui-dialog, .modal, [role='dialog'], #alert_lyr, #confirm_lyr, .layer_pop, .layer_wrap";

interface CandidateFrameInfo {
  frame: Frame;
  frameSelector?: string;
}

async function collectCandidateFrames(page: Page, preferredIframe?: string): Promise<CandidateFrameInfo[]> {
  const result: CandidateFrameInfo[] = [];
  const seenFrames = new Set<Frame>();

  const frameEntries = await page
    .evaluate(() => {
      const list: Array<{ index: number; selector: string }> = [];
      const iframes = Array.from(document.querySelectorAll("iframe"));
      iframes.forEach((el, idx) => {
        const rect = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        if (rect.width <= 0 || rect.height <= 0 || style.display === "none" || style.visibility === "hidden") {
          return;
        }
        const id = el.id ? el.id.trim() : "";
        const name = el.getAttribute("name")?.trim() || "";
        const selector = id ? `iframe#${id}` : name ? `iframe[name='${name}']` : `iframe:visible >> nth=${idx}`;
        list.push({ index: idx, selector });
      });
      return list;
    })
    .catch(() => [] as Array<{ index: number; selector: string }>);

  const iframeLocatorEls = page.locator("iframe");
  const resolvedIframeEntries: CandidateFrameInfo[] = [];

  for (const entry of frameEntries) {
    try {
      const handle = await iframeLocatorEls.nth(entry.index).elementHandle({ timeout: 500 });
      const cf = await handle?.contentFrame();
      if (cf && !seenFrames.has(cf)) {
        resolvedIframeEntries.push({ frame: cf, frameSelector: entry.selector });
      }
    } catch {}
  }

  // Prioritize preferredIframe if specified
  if (preferredIframe) {
    const matched = resolvedIframeEntries.find(
      (item) => item.frameSelector && (preferredIframe.includes(item.frameSelector) || item.frameSelector.includes(preferredIframe))
    );
    if (matched) {
      seenFrames.add(matched.frame);
      result.push(matched);
    }
  }

  // Then check main frame
  const main = page.mainFrame();
  if (!seenFrames.has(main)) {
    seenFrames.add(main);
    result.push({ frame: main, frameSelector: undefined });
  }

  // Then remaining visible iframes
  for (const item of resolvedIframeEntries) {
    if (!seenFrames.has(item.frame)) {
      seenFrames.add(item.frame);
      result.push(item);
    }
  }

  return result;
}

function isActionTargetingModalItself(action: BrowsePlanAction): boolean {
  const sel = (action.selector || "").toLowerCase();
  const desc = (action.description || "").toLowerCase();
  if (
    sel.includes(".ui-dialog") ||
    sel.includes(".modal") ||
    sel.includes("#alert_lyr") ||
    sel.includes("#confirm_lyr") ||
    sel.includes("naon-cmm-alert-confirm") ||
    sel.includes("naon-cmm-confirm-ok")
  ) {
    return true;
  }
  if (
    (desc.includes("알림") || desc.includes("팝업") || desc.includes("모달") || desc.includes("다이얼로그")) &&
    (desc.includes("확인") || desc.includes("닫기") || desc.includes("취소"))
  ) {
    return true;
  }
  return false;
}

async function targetExistsInsideDialog(dialogLoc: Locator, action: BrowsePlanAction): Promise<boolean> {
  if (!action.selector) return false;
  const parts = action.selector
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  for (const part of parts.slice(0, 5)) {
    const clean = part
      .replace(/^\.ui-dialog:visible\s*/i, "")
      .replace(/^\.modal:visible\s*/i, "")
      .replace(/>>\s*nth=-?\d+\s*$/i, "")
      .trim();
    if (!clean) continue;
    try {
      const inside = dialogLoc.locator(clean).first();
      if (await inside.isVisible().catch(() => false)) {
        return true;
      }
    } catch {}
  }
  return false;
}

/**
 * Layer 1 deterministic recovery:
 * Scans main page and all visible iframes for simple blocking alert/confirm dialogs
 * (no form inputs, no destructive text/buttons, and not containing the intended action target),
 * safely clicks the confirm/close button, verifies dismissal, and records inserted actions.
 */
export async function recoverBlockingModal(
  page: Page,
  action: BrowsePlanAction,
  moments: any[],
  startTime: number,
  options?: {
    plan?: BrowsePlan;
    saveHealedPlanFn?: (dataDir: string, plan: BrowsePlan) => void;
    dataDir?: string;
  }
): Promise<ModalRecoveryResult> {
  if (!action || action.type === "wait" || action.type === "navigate" || action.type === "closePopup") {
    return { recovered: false, insertedActions: [] };
  }

  // Only attempt when action isn't explicitly targeting an alert/confirm modal itself
  const explicitModalTarget = isActionTargetingModalItself(action);
  const candidateFrames = await collectCandidateFrames(page, action.iframe);

  for (const { frame, frameSelector } of candidateFrames) {
    try {
      const dialogInfos = await frame
        .evaluate((containerSel) => {
          const nodes = Array.from(document.querySelectorAll(containerSel));
          const visible = nodes
            .map((el, domIdx) => {
              const rect = el.getBoundingClientRect();
              const style = window.getComputedStyle(el);
              if (
                rect.width < 80 ||
                rect.height < 40 ||
                style.display === "none" ||
                style.visibility === "hidden" ||
                style.opacity === "0"
              ) {
                return null;
              }
              const zIndex = parseInt(style.zIndex, 10) || 0;
              return { el, domIdx, zIndex };
            })
            .filter(Boolean) as Array<{ el: Element; domIdx: number; zIndex: number }>;

          visible.sort((a, b) => (b.zIndex !== a.zIndex ? b.zIndex - a.zIndex : b.domIdx - a.domIdx));

          return visible.map(({ el, domIdx, zIndex }) => {
            const titleEl = el.querySelector(".ui-dialog-title, .modal-title, .tit, .tit_bar h3, h3, h4, .title");
            const title = (titleEl?.textContent || "").replace(/\s+/g, " ").trim();
            const fullText = ((el as HTMLElement).innerText || el.textContent || "").replace(/\s+/g, " ").trim();

            const hasFormInput = Array.from(
              el.querySelectorAll("input, textarea, select, [contenteditable='true'], [contenteditable='']")
            ).some((inp) => {
              const r = inp.getBoundingClientRect();
              const s = window.getComputedStyle(inp);
              if (r.width <= 0 || r.height <= 0 || s.display === "none" || s.visibility === "hidden") return false;
              const t = ((inp as HTMLInputElement).type || "").toLowerCase();
              return !["hidden", "button", "submit", "reset", "checkbox", "radio"].includes(t);
            });

            const buttons = Array.from(el.querySelectorAll("button, a.btn, input[type='button'], input[type='submit']")).map(
              (btn) => {
                const br = btn.getBoundingClientRect();
                const bs = window.getComputedStyle(btn);
                const visibleBtn = br.width > 0 && br.height > 0 && bs.display !== "none" && bs.visibility !== "hidden";
                const text = ((btn as HTMLElement).innerText || (btn as HTMLInputElement).value || btn.textContent || "")
                  .replace(/\s+/g, " ")
                  .trim();
                const id = btn.id ? btn.id.trim() : "";
                const cls = typeof btn.className === "string" ? btn.className.trim() : "";
                return { visibleBtn, text, id, cls };
              }
            );

            return {
              domIdx,
              zIndex,
              id: el.id ? el.id.trim() : "",
              title,
              fullText: fullText.slice(0, 500),
              hasFormInput,
              buttons: buttons.filter((b) => b.visibleBtn),
            };
          });
        }, DIALOG_CONTAINER_SELECTOR)
        .catch(() => []);

      if (dialogInfos.length === 0) continue;

      // Inspect topmost dialog in this frame
      const topInfo = dialogInfos[0];
      const topDialogLoc = frame.locator(DIALOG_CONTAINER_SELECTOR).nth(topInfo.domIdx);

      // Guard 1: Never close a dialog that contains a form input or has long content
      if (topInfo.hasFormInput || topInfo.fullText.length > 350) {
        continue;
      }

      // Guard 2: Never close a dialog containing destructive keywords
      if (DESTRUCTIVE_DIALOG_REGEX.test(`${topInfo.title} ${topInfo.fullText}`)) {
        continue;
      }

      // Guard 3: Never close if the current action explicitly targets a modal OR its target element is inside this modal
      if (explicitModalTarget || (await targetExistsInsideDialog(topDialogLoc, action))) {
        continue;
      }

      // Find safe confirm/close button
      const safeBtn =
        topInfo.buttons.find((b) => b.id === "naon-cmm-alert-confirm" || b.id === "naon-cmm-confirm-ok") ||
        topInfo.buttons.find(
          (b) =>
            !DESTRUCTIVE_BUTTON_REGEX.test(b.text) &&
            SAFE_CONFIRM_TEXTS.has(b.text.toLowerCase()) &&
            (b.cls.includes("_confirm") || b.cls.includes("btn_pri") || b.cls.includes("_close"))
        ) ||
        topInfo.buttons.find((b) => !DESTRUCTIVE_BUTTON_REGEX.test(b.text) && SAFE_CONFIRM_TEXTS.has(b.text.toLowerCase()));

      if (!safeBtn) continue;

      const btnSelector = safeBtn.id
        ? `#${safeBtn.id}:visible`
        : topInfo.id
        ? `#${topInfo.id}:visible button:has-text('${safeBtn.text}'):visible, #${topInfo.id}:visible a.btn:has-text('${safeBtn.text}'):visible`
        : `.ui-dialog:visible button:has-text('${safeBtn.text}'):visible, .modal:visible button:has-text('${safeBtn.text}'):visible, button:text-is('${safeBtn.text}'):visible`;

      const btnLoc = safeBtn.id
        ? frame.locator(`#${safeBtn.id}:visible`).first()
        : topDialogLoc
            .locator(`button:has-text('${safeBtn.text}'):visible, a.btn:has-text('${safeBtn.text}'):visible, input[value='${safeBtn.text}']:visible`)
            .first();

      if (!(await btnLoc.isVisible().catch(() => false))) continue;

      const box = await btnLoc.boundingBox().catch(() => null);
      if (box) {
        const cx = Math.round(box.x + box.width / 2);
        const cy = Math.round(box.y + box.height / 2);
        await triggerClickVisualizer(page, cx, cy).catch(() => {});
        moments.push({
          id: moments.length + 1,
          timestamp: Date.now() - startTime,
          type: "click",
          selector: btnSelector,
          description: `차단 알림 팝업 [${safeBtn.text}] 자동 닫기`,
          cursor: { x: cx, y: cy },
          target: {
            x: Math.round(Math.max(0, box.x)),
            y: Math.round(Math.max(0, box.y)),
            width: Math.round(box.width),
            height: Math.round(box.height),
          },
        });
      }

      console.log(
        `  [🛡️ Layer 1 팝업 자동 해제] ${frameSelector ? `${frameSelector} 내부 ` : ""}차단 알림("${topInfo.title || topInfo.fullText.slice(0, 30)}")의 [${safeBtn.text}] 버튼을 자동 클릭합니다.`
      );
      await btnLoc.click({ timeout: 2500 });

      // Verify dialog actually dismissed
      let dismissed = false;
      for (let w = 0; w < 15; w++) {
        await page.waitForTimeout(100);
        if (!(await topDialogLoc.isVisible().catch(() => false))) {
          dismissed = true;
          break;
        }
      }

      if (!dismissed) {
        console.warn(`  [⚠️ Layer 1 팝업 해제 미완료] 클릭 후에도 다이얼로그가 유지되어 AI 자가 치유로 넘깁니다.`);
        continue;
      }

      await page.waitForTimeout(400);

      const insertedActions: BrowsePlanAction[] = [
        {
          type: "click",
          selector: btnSelector,
          ...(frameSelector ? { iframe: frameSelector } : {}),
          description: `차단 알림 팝업 [${safeBtn.text}] 자동 닫기`,
          autoInsertedByHealer: true,
        },
        {
          type: "wait",
          ms: 600,
          description: "알림 팝업 닫힘 대기",
          autoInsertedByHealer: true,
        },
      ];

      (action as any)._insertBefore = [...((action as any)._insertBefore || []), ...insertedActions];
      if (options?.plan && options?.dataDir && options?.saveHealedPlanFn) {
        options.saveHealedPlanFn(options.dataDir, options.plan);
      }

      return {
        recovered: true,
        insertedActions,
        closedDialogTitle: topInfo.title || topInfo.fullText.slice(0, 30),
        clickedSelector: btnSelector,
        frameSelector,
      };
    } catch {}
  }

  return { recovered: false, insertedActions: [] };
}
