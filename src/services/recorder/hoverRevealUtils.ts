import type { Locator, Page } from "playwright";

/**
 * Playwright's isVisible() treats opacity:0 elements as "visible", causing instant clicks
 * before CSS :hover reveal animations finish.
 *
 * - Normal visible buttons (effectiveOpacity >= 0.25): returns false immediately (0ms overhead).
 * - Hover-revealed hidden buttons (effectiveOpacity < 0.25): moves mouse onto the target /
 *   visible parent container, waits for opacity to ramp up, holds ~550ms for viewer readability,
 *   and returns true so the caller can refresh boundingBox before clicking.
 */
export async function revealOpacityHiddenElementBeforeClick(
  page: Page,
  el: Locator,
  targetPoint?: { x: number; y: number }
): Promise<boolean> {
  const initialState = await el
    .evaluate((node) => {
      let cur: HTMLElement | null = node as HTMLElement;
      let depth = 0;
      let effectiveOpacity = 1;
      let visibleAncestorDepth = 0;
      while (cur && cur !== document.body && depth < 8) {
        const st = window.getComputedStyle(cur);
        const parsed = parseFloat(st.opacity || "1");
        const op = Number.isFinite(parsed) ? parsed : 1;
        effectiveOpacity *= op;
        if (visibleAncestorDepth === 0 && depth > 0 && op >= 0.5) {
          const r = cur.getBoundingClientRect();
          if (r.width >= 40 && r.height >= 20 && r.width <= 1900 && r.height <= 550) {
            visibleAncestorDepth = depth;
          }
        }
        cur = cur.parentElement;
        depth++;
      }
      return {
        effectiveOpacity,
        visibleAncestorDepth,
      };
    })
    .catch(() => null);

  if (!initialState || initialState.effectiveOpacity >= 0.25) {
    return false;
  }

  const readOpacity = async (): Promise<number> => {
    const val = await el
      .evaluate((node) => {
        let cur: HTMLElement | null = node as HTMLElement;
        let depth = 0;
        let eff = 1;
        while (cur && cur !== document.body && depth < 8) {
          const st = window.getComputedStyle(cur);
          const parsed = parseFloat(st.opacity || "1");
          eff *= Number.isFinite(parsed) ? parsed : 1;
          cur = cur.parentElement;
          depth++;
        }
        return eff;
      })
      .catch(() => initialState.effectiveOpacity);
    return Number.isFinite(val) ? val : initialState.effectiveOpacity;
  };

  if (targetPoint && Number.isFinite(targetPoint.x) && Number.isFinite(targetPoint.y)) {
    await page.mouse.move(targetPoint.x, targetPoint.y, { steps: 4 }).catch(() => {});
  } else {
    await el.hover({ timeout: 1000, force: true }).catch(() => {});
  }

  let currentOpacity = initialState.effectiveOpacity;
  const phase1Start = Date.now();
  while (Date.now() - phase1Start < 250) {
    await page.waitForTimeout(60);
    currentOpacity = await readOpacity();
    if (currentOpacity >= 0.5) break;
  }

  if (currentOpacity < 0.5 && initialState.visibleAncestorDepth > 0) {
    const parentLoc = el.locator(`xpath=ancestor::*[${initialState.visibleAncestorDepth}]`).first();
    await parentLoc.hover({ timeout: 1000, force: true }).catch(() => {});
    if (targetPoint && Number.isFinite(targetPoint.x) && Number.isFinite(targetPoint.y)) {
      await page.mouse.move(targetPoint.x, targetPoint.y, { steps: 5 }).catch(() => {});
    }
    const phase2Start = Date.now();
    while (Date.now() - phase2Start < 350) {
      await page.waitForTimeout(60);
      currentOpacity = await readOpacity();
      if (currentOpacity >= 0.75) break;
    }
  }

  // Give viewers a clear ~550ms beat to see the revealed hover button before clicking it
  await page.waitForTimeout(550);
  const afterOpacity = await readOpacity();
  console.log(
    `  [✨ 투명 호버 버튼 선노출] 클릭 전 마우스 호버로 숨겨져 있던 버튼(opacity=${initialState.effectiveOpacity.toFixed(2)} -> ${afterOpacity.toFixed(2)})을 화면에 충분히 노출시켰습니다.`
  );
  return true;
}
