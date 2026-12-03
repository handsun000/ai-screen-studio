import type { Locator, Page } from "playwright";
import type { BrowsePlan, BrowsePlanAction } from "../../types";

/**
 * Waits until an element's bounding box coordinates stabilize (stops moving).
 * Critical for dynamic UI elements (jQuery UI modals, sliding panels, dropdown animations).
 */
export async function getSettledBoundingBox(
  el: Locator,
  timeoutMs = 1200
): Promise<{ x: number; y: number; width: number; height: number } | null> {
  const start = Date.now();
  let prevBox: { x: number; y: number; width: number; height: number } | null = null;

  while (Date.now() - start < timeoutMs) {
    const box = await el.boundingBox({ timeout: 400 }).catch(() => null);
    if (!box) {
      await new Promise((r) => setTimeout(r, 60));
      continue;
    }
    if (prevBox) {
      const dx = Math.abs(box.x - prevBox.x);
      const dy = Math.abs(box.y - prevBox.y);
      const dw = Math.abs(box.width - prevBox.width);
      const dh = Math.abs(box.height - prevBox.height);
      if (dx < 1.5 && dy < 1.5 && dw < 1.5 && dh < 1.5) {
        return box;
      }
    }
    prevBox = box;
    await new Promise((r) => setTimeout(r, 80));
  }
  return prevBox || (await el.boundingBox({ timeout: 400 }).catch(() => null));
}

/**
 * Atomic Interactive Leaf Element Finder.
 * Prevents clicking empty white space in huge wrapper containers (div, form, wide labels, table rows).
 * If the element is a container and contains a smaller, actual interactive child, returns that leaf child.
 */
export async function resolveAtomicTarget(
  locator: Locator,
  isTypeAction: boolean = false,
  desc: string = "",
  isEyedropper: boolean = false
): Promise<{ locator: Locator; box: { x: number; y: number; width: number; height: number } | null }> {
  await locator.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
  const box = await getSettledBoundingBox(locator, 1000);
  if (!box) {
    return { locator, box: null };
  }

  // Respect exact DOM element captured by Eyedropper for click actions — never substitute a child link/button!
  if (isEyedropper && !isTypeAction) {
    return { locator, box };
  }

  try {
    const isContainer = await locator.evaluate((node) => {
      const tag = node.tagName.toLowerCase();
      const rect = node.getBoundingClientRect();
      if ((node as HTMLElement).isContentEditable) {
        return false;
      }
      if (
        ["a", "button", "input", "textarea", "select", "label"].includes(tag) ||
        node.getAttribute("role") === "button" ||
        node.getAttribute("role") === "tab"
      ) {
        return false;
      }
      if (tag === "article" || tag === "main" || tag === "aside" || (rect.width > 500 && rect.height > 250)) {
        return false;
      }
      const style = window.getComputedStyle(node);
      if (style && style.cursor === "pointer" && rect.height <= 120) {
        return false;
      }
      const isLarge = rect.width > 280 || rect.height > 80;
      const isWrapper = ["div", "form", "section", "li", "tr", "td", "p", "ul", "ol"].includes(tag);
      return isLarge || isWrapper;
    });

    if (isContainer) {
      const descLower = (desc || "").toLowerCase();
      const isCheckboxIntent = descLower.includes("체크") || descLower.includes("checkbox");
      const isNonButtonElementClick = !isTypeAction && !isCheckboxIntent && descLower.includes("요소 클릭");

      if (isNonButtonElementClick) {
        return { locator, box };
      }

      const candidateQuery = isTypeAction
        ? "textarea:visible, input[type='text']:visible, input:not([type='button']):not([type='submit']):not([type='checkbox']):not([type='radio']):not([type='hidden']):visible, [contenteditable='true']:visible, [contenteditable='']:visible, .note-editable:visible, .ce-paragraph:visible, div[role='textbox']:visible, .editor_body:visible, p:visible"
        : isCheckboxIntent
        ? "input[type='checkbox']:visible, span.dynatree-checkbox:visible, label.chkbox:visible, .input_chk:visible, input:visible"
        : "button:not(.star_chk):not([class*='star']):not([class*='fav']):not(.btn_close):visible, a:not(.star_chk):not([class*='star']):not([class*='fav']):not(._hideHis):not(.btn_close):visible, .thmb:visible, .info:visible, .sub:visible, strong:visible, .fc-title:visible, .fc-event-title:visible, [class*='title']:visible, [class*='subject']:visible, input[type='button']:visible, input[type='submit']:visible, [role='button']:visible, input:visible, textarea:visible, select:visible, span.txt:visible, i.ico:visible";

      const childCandidates = locator.locator(candidateQuery);
      const count = await childCandidates.count().catch(() => 0);
      if (count > 0) {
        for (let i = 0; i < Math.min(count, 3); i++) {
          const candidate = childCandidates.nth(i);
          const childBox = await getSettledBoundingBox(candidate, 400);
          if (childBox && childBox.width > 0 && childBox.height > 0) {
            if (childBox.width < box.width || childBox.height < box.height) {
              return { locator: candidate, box: childBox };
            }
          }
        }
      }
    }
  } catch {}

  return { locator, box };
}

/**
 * Injects a visual ripple animation into the page at (x, y) right when a click occurs.
 */
export async function triggerClickVisualizer(page: Page, x: number, y: number): Promise<void> {
  try {
    await page.evaluate(
      ({ cx, cy }) => {
        const ripple = document.createElement("div");
        ripple.className = "__demo_click_visualizer__";
        ripple.style.position = "fixed";
        ripple.style.left = `${cx}px`;
        ripple.style.top = `${cy}px`;
        ripple.style.width = "26px";
        ripple.style.height = "26px";
        ripple.style.marginLeft = "-13px";
        ripple.style.marginTop = "-13px";
        ripple.style.borderRadius = "50%";
        ripple.style.border = "3px solid rgba(59, 130, 246, 0.9)";
        ripple.style.backgroundColor = "rgba(147, 197, 253, 0.35)";
        ripple.style.boxShadow = "0 0 10px rgba(59, 130, 246, 0.6)";
        ripple.style.pointerEvents = "none";
        ripple.style.zIndex = "2147483647";
        ripple.style.transform = "scale(0.5)";
        ripple.style.opacity = "1";
        ripple.style.transition = "transform 0.35s cubic-bezier(0, 0, 0.2, 1), opacity 0.35s ease-out";
        document.body.appendChild(ripple);
        requestAnimationFrame(() => {
          ripple.style.transform = "scale(1.8)";
          ripple.style.opacity = "0";
        });
        setTimeout(() => {
          ripple.remove();
        }, 400);
      },
      { cx: x, cy: y }
    );
  } catch {}
}

/**
 * Accurately determines if an element is genuinely disabled in the DOM.
 */
export async function isElementDisabled(el: Locator): Promise<boolean> {
  try {
    return await el.evaluate((node) => {
      const elem = node as HTMLElement;
      if (!elem) return false;
      if (elem.hasAttribute("disabled")) return true;
      if (elem.classList.contains("disabled") || elem.classList.contains("fc-state-disabled")) return true;
      if (elem.getAttribute("aria-disabled") === "true") return true;
      const parentBtn = elem.closest("button");
      if (parentBtn && parentBtn.disabled) return true;
      return false;
    });
  } catch {
    return false;
  }
}

export function isOptionalAction(action: BrowsePlanAction, momentId?: number, totalActions?: number): boolean {
  if (action.optional === true) return true;
  if (action.recordedByEyedropper) return false;
  if (momentId !== undefined && totalActions !== undefined && momentId >= totalActions - 2) {
    const descLower = (action.description || "").toLowerCase();
    if (
      descLower.includes("닫기") ||
      descLower.includes("종료") ||
      descLower.includes("아웃트로") ||
      descLower.includes("확인")
    ) {
      return true;
    }
  }
  const desc = (action.description || "").toLowerCase();
  return (
    desc.includes("존재 시") ||
    desc.includes("존재시") ||
    desc.includes("있을 경우") ||
    desc.includes("있는 경우") ||
    desc.includes("노출 시") ||
    desc.includes("노출시") ||
    desc.includes("표시 시") ||
    desc.includes("표시시") ||
    desc.includes("필요 시") ||
    desc.includes("필요시") ||
    desc.includes("선택적") ||
    desc.includes("선택 단계") ||
    desc.includes("(선택)") ||
    desc.includes("(옵션)") ||
    desc.includes("경우에만")
  );
}

export function isCriticalAction(action: BrowsePlanAction): boolean {
  if (action.optional === true) return false;
  if (action.type === "hover") return false;
  if (action.recordedByEyedropper) return true;

  const desc = (action.description || "").toLowerCase();
  const sel = (action.selector || "").toLowerCase();

  if (desc.includes("완료 확인") || desc.includes("알림 팝업") || desc.includes("확인 알림") || desc.includes("완료 알림")) {
    return false;
  }

  if (
    desc.includes("저장") ||
    desc.includes("상신") ||
    desc.includes("등록 버튼") ||
    desc.includes("발행") ||
    desc.includes("완료") ||
    sel.includes("savebtn") ||
    sel.includes("btn_save") ||
    sel.includes("btn_submit") ||
    sel.includes("_draftbtn") ||
    sel.includes("_draft") ||
    sel.includes("_confirmbtn") ||
    sel.includes("workwritebtn") ||
    sel.includes("reg_shedule")
  ) {
    return true;
  }

  if (
    (desc.includes("제목") || sel.includes("subject") || sel.includes("title")) &&
    (action.type === "type" || desc.includes("입력") || desc.includes("작성") || desc.includes("클릭"))
  ) {
    return true;
  }

  if (
    (desc.includes("본문") || desc.includes("내용") || sel.includes("editor") || sel.includes("cn") || sel.includes("content")) &&
    (action.type === "type" || desc.includes("입력") || desc.includes("작성") || desc.includes("클릭"))
  ) {
    return true;
  }

  if (desc.includes("전체메뉴") || sel.includes("btn_svc_open") || desc.includes("포탈 전체메뉴")) {
    return true;
  }

  if (
    (desc.includes("문서함") || desc.includes("게시판") || desc.includes("캘린더") || desc.includes("폴더") || desc.includes("양식")) &&
    (desc.includes("선택") || desc.includes("클릭") || desc.includes("지정"))
  ) {
    return true;
  }

  if (
    action.type === "dragAndDrop" ||
    desc.includes("검색") ||
    desc.includes("조회") ||
    desc.includes("드래그") ||
    desc.includes("결재선") ||
    desc.includes("합의") ||
    desc.includes("돋보기")
  ) {
    return true;
  }

  return false;
}

export function isNonCriticalSubOption(action: BrowsePlanAction): boolean {
  if (action.recordedByEyedropper) return false;
  const desc = (action.description || "").toLowerCase();
  const sel = (action.selector || "").toLowerCase();

  const subOptionKeywords = [
    "보존기간",
    "보존 기간",
    "보존연한",
    "공개범위",
    "공개 범위",
    "공개여부",
    "공개 여부",
    "태그",
    "tag",
    "키워드",
    "keyword",
    "개요",
    "상세 옵션",
    "상세옵션",
    "상세 설정",
    "상세설정",
    "추가 옵션",
    "추가옵션",
    "부가 옵션",
    "부가옵션",
    "알림 설정",
    "알림",
    "중요도",
    "우선순위",
    "장소",
    "종일",
    "체크박스",
    "첨부",
    "파일첨부",
    "설명 입력",
  ];

  return subOptionKeywords.some((kw) => desc.includes(kw) || sel.includes(kw));
}

export function canSafelySkipFailedAction(
  action: BrowsePlanAction,
  momentId?: number,
  totalActions?: number,
  selfHealReason?: string
): boolean {
  if (action.recordedByEyedropper && action.optional !== true) {
    return action.type === "hover";
  }

  if (isCriticalAction(action)) {
    if (momentId !== undefined && totalActions !== undefined && momentId >= totalActions - 1) {
      return true;
    }
    return false;
  }

  if (isOptionalAction(action, momentId, totalActions)) {
    return true;
  }

  if (isNonCriticalSubOption(action)) {
    return true;
  }

  if (selfHealReason) {
    const r = selfHealReason.toLowerCase();
    if (r.includes("선택적 옵션") || r.includes("비필수 옵션") || r.includes("생략 가능")) {
      return true;
    }
  }

  if (momentId !== undefined && totalActions !== undefined && momentId >= totalActions - 2) {
    return true;
  }

  return false;
}

export function markActionAndFollowupWaitForPruning(
  plan: BrowsePlan,
  actionIdx: number,
  action: BrowsePlanAction
): void {
  (action as any)._wasSkipped = true;
  if (action.recordedByEyedropper || plan.recordedByEyedropper) {
    return;
  }
  (action as any)._shouldPrune = true;
  if (actionIdx + 1 < plan.actions.length && plan.actions[actionIdx + 1].type === "wait") {
    (plan.actions[actionIdx + 1] as any)._shouldPrune = true;
  }
}
