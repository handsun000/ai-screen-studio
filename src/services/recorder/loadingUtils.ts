import type { Page } from "playwright";

export interface LoadingSpan {
  /** Wall-clock offset from recordingStart when loading overlay/spinner first appeared */
  startMs: number;
  /** Wall-clock offset from recordingStart when loading overlay/spinner cleared */
  endMs: number;
  /** Action index in browse-plan.json that triggered or observed the loading */
  actionIdx: number;
  /** Detected DOM selector or description reason */
  reason?: string;
}

export interface CutRangeSec {
  startSec: number;
  endSec: number;
}

export interface WaitForLoadingOptions {
  maxWaitMs?: number;
  preProbeMs?: number;
  pollIntervalMs?: number;
  postClearSettleMs?: number;
  recordingStartMs?: number;
}

export interface WaitForLoadingResult {
  busyWaited: boolean;
  waitedMs: number;
  loadingStartMs?: number;
  loadingEndMs?: number;
  reason?: string;
}

const KNOWN_LOADING_SELECTORS = [
  ".loading:not(.hidden):not(.loaded):not(.complete)",
  ".loading_lyr",
  ".loading_lyr .img_box",
  ".loading_box",
  ".loading_box > *",
  ".load_box",
  ".load_wrap",
  ".loading_wrap",
  ".loading_wrap > *",
  ".ajax_loading",
  ".spinner:not(.hidden)",
  ".spinner-border",
  ".spinner-grow",
  ".ant-spin-spinning",
  ".MuiCircularProgress-root",
  ".el-loading-mask",
  ".v-progress-circular",
  ".sk-spinner",
  ".lds-ring",
  "#loading",
  "[aria-busy='true']",
  "[role='progressbar'][aria-busy='true']",
  "button.btn_stop",
  "a.btn_stop",
  "button[title*='중지']",
  "button[title*='정지']",
  "button:has(i.ico_stop)",
].join(", ");

/**
 * Inspects the active DOM across all frames for genuinely visible loading spinners,
 * progress overlays, or streaming AI controls while rejecting false-positive chrome/badges.
 */
export async function detectPageLoadingReason(
  page: Page
): Promise<{ busy: boolean; reason: string }> {
  for (const f of page.frames()) {
    try {
      const res = await f.evaluate((knownSel: string) => {
        const vw = window.innerWidth || 1920;
        const vh = window.innerHeight || 944;

        const isShown = (el: Element): { shown: boolean; rect: DOMRect; style: CSSStyleDeclaration } => {
          let r = el.getBoundingClientRect();
          const s = window.getComputedStyle(el);
          // Zero-size fixed/absolute wrappers (e.g. .loading_lyr { width: 0; height: 0 }) can contain visible child .img_box
          if ((r.width <= 0 || r.height <= 0) && el.children.length > 0 && s.display !== "none" && s.visibility !== "hidden" && Number(s.opacity) > 0.05) {
            for (const ch of Array.from(el.children)) {
              const cr = ch.getBoundingClientRect();
              const cs = window.getComputedStyle(ch);
              if (cr.width > 0 && cr.height > 0 && cs.display !== "none" && cs.visibility !== "hidden" && Number(cs.opacity) > 0.05) {
                r = cr;
                break;
              }
            }
          }
          const shown =
            r.width > 0 &&
            r.height > 0 &&
            s.display !== "none" &&
            s.visibility !== "hidden" &&
            Number(s.opacity) > 0.05;
          return { shown, rect: r, style: s };
        };

        const isLikelyNavOrFormChrome = (el: Element): boolean => {
          return Boolean(el.closest("header, nav, .gnb, .snb, #layout_header, #svc_lst"));
        };

        // 1) Explicit known loading/spinner/stop-button selectors
        for (const el of Array.from(document.querySelectorAll(knownSel))) {
          const { shown, rect } = isShown(el);
          if (!shown) continue;
          const tag = el.tagName;
          const txt = ((el as HTMLElement).innerText || "").trim();
          // Guard against huge static wrapper containers whose class contains ".loading"
          if (txt.length > 80 && rect.width > vw * 0.5 && rect.height > vh * 0.5 && !el.matches("[aria-busy='true']")) {
            continue;
          }
          if (isLikelyNavOrFormChrome(el) && !el.matches("[aria-busy='true']")) {
            continue;
          }
          return { busy: true, reason: (el as HTMLElement).className || el.id || tag };
        }

        // 2) Legacy animated loading GIFs/WebPs/SVGs or custom class/id patterns
        for (const el of Array.from(
          document.querySelectorAll(
            "[class*='loading'], [id*='loading'], [class*='spinner'], [class*='loader'], img[src*='loading' i], img[src*='spinner' i], img[src*='loader' i]"
          )
        )) {
          if (el.matches("body, html, button, a, input, select, textarea")) continue;
          const cls = String((el as HTMLElement).className || "");
          if (/loaded|complete|done|hide|hidden|btn_/i.test(cls)) continue;
          if (isLikelyNavOrFormChrome(el)) continue;

          const { shown, rect, style } = isShown(el);
          if (!shown) continue;

          const txt = ((el as HTMLElement).innerText || "").trim();
          const isCompactBox = rect.width <= 240 && rect.height <= 240 && txt.length <= 40;
          const isBackdropOverlay =
            (style.position === "fixed" || style.position === "absolute") &&
            rect.width >= vw * 0.25 &&
            rect.height >= vh * 0.25 &&
            el.children.length <= 4 &&
            txt.length <= 60;
          const hasShortLoadingText =
            txt.length > 0 &&
            txt.length <= 50 &&
            /로딩\s*중|불러오는\s*중|처리\s*중|조회\s*중|잠시만\s*기다려\s*주세요|loading/i.test(txt);

          if (isCompactBox || isBackdropOverlay || hasShortLoadingText || el.tagName === "IMG") {
            return { busy: true, reason: cls || el.id || el.tagName };
          }
        }

        // 3) Centered infinite CSS/SVG overlay spinners or active streaming messages without loading class names
        for (const el of Array.from(document.querySelectorAll("div, span, svg, button"))) {
          const { shown, rect, style } = isShown(el);
          if (!shown) continue;
          const cls = String((el as HTMLElement).className || "");

          if (
            el.tagName === "BUTTON" &&
            /(?:^|\s)(?:btn_stop|ico_stop|ing|is-loading|spinner)(?:\s|$)/i.test(cls) &&
            !/count_ing|btn_count/i.test(cls)
          ) {
            if (rect.width >= 16 && rect.width <= 80 && rect.height >= 16 && rect.height <= 80) {
              return { busy: true, reason: `active button.${cls}` };
            }
          }

          if (
            (style.position === "fixed" || style.position === "absolute") &&
            style.animationName &&
            style.animationName !== "none" &&
            style.animationIterationCount === "infinite" &&
            rect.width >= 14 &&
            rect.width <= 160 &&
            rect.height >= 14 &&
            rect.height <= 160 &&
            !isLikelyNavOrFormChrome(el)
          ) {
            const cx = rect.left + rect.width / 2;
            const cy = rect.top + rect.height / 2;
            const nearCenter = cx >= vw * 0.15 && cx <= vw * 0.85 && cy >= vh * 0.15 && cy <= vh * 0.85;
            const zNum = Number(style.zIndex) || 0;
            if (nearCenter || zNum >= 50) {
              return { busy: true, reason: `css-spinner:${cls || el.tagName}` };
            }
          }

          if (rect.height <= 90 && el.children.length <= 2) {
            const txt = ((el as HTMLElement).innerText || "").trim();
            if (
              txt.length > 0 &&
              txt.length <= 60 &&
              /계획\s*실행\s*중|계획\s*수립\s*중|답변\s*생성\s*중|생성\s*중\.\.\.|처리\s*중\.\.\.|불러오는\s*중|로딩\s*중|잠시만\s*기다려\s*주세요/.test(
                txt
              )
            ) {
              return { busy: true, reason: txt };
            }
          }
        }

        return { busy: false, reason: "" };
      }, KNOWN_LOADING_SELECTORS);

      if (res?.busy) return res;
    } catch {}
  }
  return { busy: false, reason: "" };
}

/**
 * Waits until active loading spinners/overlays or async busy indicators clear,
 * re-verifying once after `postClearSettleMs` to catch back-to-back chained AJAX loaders.
 */
export async function waitForPageLoadingClear(
  page: Page,
  options: WaitForLoadingOptions = {}
): Promise<WaitForLoadingResult> {
  const maxWaitMs = options.maxWaitMs ?? 22000;
  const preProbeMs = options.preProbeMs ?? 0;
  const pollIntervalMs = options.pollIntervalMs ?? 140;
  const postClearSettleMs = options.postClearSettleMs ?? 280;
  const recordingStartMs = options.recordingStartMs ?? 0;

  let first = await detectPageLoadingReason(page);
  if (!first.busy && preProbeMs > 0) {
    await page.waitForTimeout(preProbeMs).catch(() => {});
    first = await detectPageLoadingReason(page);
  }
  if (!first.busy) {
    return { busyWaited: false, waitedMs: 0 };
  }

  const wallStart = Date.now();
  const loadingStartMs = recordingStartMs > 0 ? Math.max(0, wallStart - recordingStartMs) : undefined;
  console.log(`  ⏳ [로딩/비동기 진행 감지] 완료까지 대기 시작 (${first.reason})...`);

  while (Date.now() - wallStart < maxWaitMs) {
    await page.waitForTimeout(pollIntervalMs).catch(() => {});
    const cur = await detectPageLoadingReason(page);
    if (!cur.busy) {
      // Double-check after brief settle to catch multi-stage/chained widget spinners
      if (postClearSettleMs > 0) {
        await page.waitForTimeout(postClearSettleMs).catch(() => {});
      }
      const chained = await detectPageLoadingReason(page);
      if (chained.busy) {
        continue;
      }
      const wallEnd = Date.now();
      const waitedMs = wallEnd - wallStart;
      const loadingEndMs =
        recordingStartMs > 0
          ? Math.max(loadingStartMs ?? 0, wallEnd - recordingStartMs - Math.min(120, Math.round(postClearSettleMs * 0.4)))
          : undefined;
      console.log(`  ✅ [로딩 완료 감지] ${(waitedMs / 1000).toFixed(2)}초 대기 후 다음 단계 진행`);
      return {
        busyWaited: true,
        waitedMs,
        loadingStartMs,
        loadingEndMs,
        reason: first.reason,
      };
    }
  }

  const wallEnd = Date.now();
  const waitedMs = wallEnd - wallStart;
  console.log(`  ⏱️ [로딩 대기 상한] ${Math.round(maxWaitMs / 1000)}초 도달 — 다음 단계로 진행합니다.`);
  return {
    busyWaited: true,
    waitedMs,
    loadingStartMs,
    loadingEndMs: recordingStartMs > 0 ? Math.max(loadingStartMs ?? 0, wallEnd - recordingStartMs) : undefined,
    reason: first.reason,
  };
}

/**
 * Converts wall-clock loading spans captured during recording into safe video cut ranges,
 * keeping a short visual transition lead and preserving all recorded moment timestamps.
 */
export function buildAutoLoadingCutRanges(
  spans: LoadingSpan[],
  totalDurationSec: number,
  moments: Array<{ timestamp?: number }> = [],
  options: {
    startOffsetMs?: number;
    minSpanSec?: number;
    keepLeadSec?: number;
    momentGuardSec?: number;
  } = {}
): CutRangeSec[] {
  if (!Array.isArray(spans) || spans.length === 0 || !Number.isFinite(totalDurationSec) || totalDurationSec <= 1.5) {
    return [];
  }

  const startOffsetMs = Math.max(0, options.startOffsetMs ?? 0);
  const minSpanSec = options.minSpanSec ?? 0.85;
  const keepLeadSec = options.keepLeadSec ?? 0.16;
  const momentGuardSec = options.momentGuardSec ?? 0.14;

  const momentSecs = moments
    .map((m) => Number(m?.timestamp ?? 0) / 1000)
    .filter((t) => Number.isFinite(t) && t > 0)
    .sort((a, b) => a - b);

  const rawRanges: CutRangeSec[] = [];
  for (const sp of spans) {
    const startSecRaw = Math.max(0.25, (sp.startMs - startOffsetMs) / 1000 + keepLeadSec);
    const endSecRaw = Math.min(totalDurationSec - 0.35, (sp.endMs - startOffsetMs) / 1000);
    if (endSecRaw - startSecRaw < minSpanSec) continue;

    // Split or clamp around any moment timestamp so no action marker gets clipped
    let curStart = startSecRaw;
    for (const mSec of momentSecs) {
      if (mSec <= curStart - momentGuardSec) continue;
      if (mSec >= endSecRaw + momentGuardSec) break;
      const beforeEnd = Math.min(endSecRaw, mSec - momentGuardSec);
      if (beforeEnd - curStart >= minSpanSec) {
        rawRanges.push({ startSec: Number(curStart.toFixed(3)), endSec: Number(beforeEnd.toFixed(3)) });
      }
      curStart = Math.max(curStart, mSec + momentGuardSec);
    }
    if (endSecRaw - curStart >= minSpanSec) {
      rawRanges.push({ startSec: Number(curStart.toFixed(3)), endSec: Number(endSecRaw.toFixed(3)) });
    }
  }

  if (rawRanges.length === 0) return [];

  // Merge adjacent/overlapping cut ranges
  rawRanges.sort((a, b) => a.startSec - b.startSec);
  const merged: CutRangeSec[] = [{ ...rawRanges[0] }];
  for (let i = 1; i < rawRanges.length; i++) {
    const prev = merged[merged.length - 1];
    const next = rawRanges[i];
    if (next.startSec <= prev.endSec + 0.12) {
      prev.endSec = Math.max(prev.endSec, next.endSec);
    } else {
      merged.push({ ...next });
    }
  }

  return merged.filter((r) => r.endSec - r.startSec >= minSpanSec);
}
