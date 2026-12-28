import type { Locator, Page } from "playwright";

/**
 * Computes a specificity score for candidate selectors.
 * Specific text matches (:has-text) and unique IDs are given highest priority,
 * while broad catch-all classes (.fc-event:visible, tr:visible, a:visible) are penalized
 * so they act only as true last-resort fallbacks.
 */
export function computeSelectorSpecificityScore(s: string): number {
  let score = 0;
  const lower = s.toLowerCase().trim();

  if (/#([a-zA-Z0-9_-]+)/.test(s)) {
    score += 160;
  }
  if (/\[[a-zA-Z0-9_-]+(=|\*=|\^=|\$=)/.test(s)) {
    score += 130;
  }
  if (s.includes(">")) {
    score += 110;
  }
  if (lower.includes(":has-text(") || lower.includes(":text(") || lower.includes(":text-is(")) {
    score += 90;
  }
  if (lower.includes(".ui-dialog") || lower.includes(".modal") || lower.includes("#snb") || lower.includes("header")) {
    score += 25;
  }
  if (
    lower.includes(":first-child") ||
    lower.includes(":last-child") ||
    lower.includes(":nth-child") ||
    lower.includes(":nth-of-type")
  ) {
    score += 20;
  }

  const classMatches = s.match(/\.[a-zA-Z0-9_-]+/g);
  if (classMatches) {
    score += Math.min(20, classMatches.length * 5);
  }

  if (
    /^\.fc-event(:visible)?$/.test(lower) ||
    /^\.fc-day-grid-event(:visible)?$/.test(lower) ||
    /^\.fc-time-grid-event(:visible)?$/.test(lower)
  ) {
    score -= 60;
  }
  if (/^\.item(:visible)?$/.test(lower) || /^\.row(:visible)?$/.test(lower) || /^\.card(:visible)?$/.test(lower)) {
    score -= 60;
  }
  if (/^(a|button|input|div|tr|td|li|span|p)(:visible)?$/.test(lower)) {
    score -= 80;
  }

  return score;
}

export function sortSelectorsBySpecificity(parts: string[]): string[] {
  return [...parts].sort((a, b) => computeSelectorSpecificityScore(b) - computeSelectorSpecificityScore(a));
}

export interface TargetHtmlFingerprint {
  tag: string;
  id: string;
  attrs: Record<string, string>;
  classes: string[];
  childHooks: string[];
  childDataAttrs: Record<string, string>;
  text: string;
  compactText: string;
}

export function parseTargetHtmlFingerprint(
  rawTargetHtml?: string,
  runtimeEntityIdMap?: Map<string, string>
): TargetHtmlFingerprint | null {
  if (!rawTargetHtml || typeof rawTargetHtml !== "string") return null;
  let targetHtml = rawTargetHtml;
  if (runtimeEntityIdMap) {
    for (const [oldId, newId] of runtimeEntityIdMap.entries()) {
      if (oldId && newId && oldId !== newId && targetHtml.includes(oldId)) {
        targetHtml = targetHtml.split(oldId).join(newId);
      }
    }
  }
  const decoded = targetHtml
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&gt;|&#62;/gi, ">")
    .replace(/&lt;|&#60;/gi, "<")
    .replace(/&quot;|&#34;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;|&#38;/gi, "&")
    .trim();
  const openTagMatch = decoded.match(/^<([a-zA-Z0-9]+)([^<>]*)/);
  if (!openTagMatch) return null;
  const tag = openTagMatch[1].toLowerCase();
  const rawAttrs = openTagMatch[2]
    .replace(/\s+(?:oldtitle|data-original-title|data-qtip|aria-describedby)=["'][^"']*["']/gi, "")
    .replace(/\s+(?:oldtitle|data-original-title|data-qtip|aria-describedby)=["'][^"']*$/gi, "");
  const innerHtml = decoded.slice(openTagMatch[0].length);

  const idMatch = rawAttrs.match(/(?:^|\s)id=["']([^"']+)["']/i);
  const rawId = idMatch ? idMatch[1].trim() : "";
  const isUnstableId =
    /^(ui-id-|jqg|ext-gen|select2-|mceu_|cke_|tinymce|mentiony-|th\d+$|dp\d+$|ADRGR\d+$|[0-9]+$)/i.test(rawId) ||
    /[0-9a-f]{8,}/i.test(rawId);
  const id = !isUnstableId ? rawId : "";

  const ignoredDataAttrRegex =
    /^data-(?:toggle|dismiss|backdrop|keyboard|spy|ride|slide|placement|original-title|qtip|tooltip|placeholder|i18n|bind|reactid|v-)/i;
  const attrs: Record<string, string> = {};
  for (const attrKey of ["name", "title", "aria-label", "type", "value", "role", "placeholder", "for"]) {
    const m = rawAttrs.match(new RegExp(`(?:^|\\s)${attrKey}=["']([^"']+)["']`, "i"));
    if (m && m[1].trim()) {
      attrs[attrKey] = m[1].trim();
    }
  }
  for (const dm of rawAttrs.matchAll(/\b(data-[a-zA-Z0-9_-]+)=["']([^"']+)["']/gi)) {
    const k = dm[1].toLowerCase();
    const v = dm[2].trim();
    if (!ignoredDataAttrRegex.test(k) && v && v.toLowerCase() !== "empty") {
      attrs[k] = v;
    }
  }

  const transientClsRegex =
    /^(?:active|hover|focus|open|on|selected|disabled|chkbox_on|rdobtn_on|ico_chk_on|dynatree-expanded|dynatree-active|dynatree-focused|dynatree-selected|ui-state-hover|ui-state-focus|ui-state-active|_toolTip)$/i;
  const clsMatch = rawAttrs.match(/\bclass=["']([^"']+)["']/i);
  const classes = clsMatch
    ? clsMatch[1]
        .split(/\s+/)
        .map((c) => c.trim())
        .filter((c) => c && !transientClsRegex.test(c))
    : [];

  const childHooks: string[] = [];
  for (const cm of innerHtml.matchAll(/\bclass=["']([^"']+)["']/gi)) {
    for (const tok of cm[1].split(/\s+/)) {
      if (
        /^(?:scvr\d+|plt_\d+|_[a-zA-Z0-9_-]{3,})$/.test(tok) &&
        !/^_(?:search_option|search|blind|hide|hidden|punchHandle|appendBtn|writeBtn|lineSelect|addBtn|delBtn|selectBtn|setProcess|write|toolTip)$/i.test(
          tok
        )
      ) {
        if (!childHooks.includes(tok)) childHooks.push(tok);
      }
    }
  }

  const childDataAttrs: Record<string, string> = {};
  for (const cdm of innerHtml.matchAll(/\b(data-[a-zA-Z0-9_-]+)=["']([^"']+)["']/gi)) {
    const k = cdm[1].toLowerCase();
    const v = cdm[2].trim();
    if (!ignoredDataAttrRegex.test(k) && v && v.toLowerCase() !== "empty") {
      childDataAttrs[k] = v;
    }
  }

  const text = decoded
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const compactText = text.replace(/\s+/g, "");

  return { tag, id, attrs, classes, childHooks, childDataAttrs, text, compactText };
}

export function hasStandaloneJQueryLastPseudo(sel: string): boolean {
  return /:last(?![\w-])/.test(sel || "");
}

export function stripStandaloneJQueryFirstLastPseudo(sel: string): string {
  return (sel || "").replace(/:(first|last)(?![\w-])/g, "").trim();
}

export interface ClickCoordsHint {
  clickCoords?: { x: number; y: number };
  recordedViewport?: { width: number; height: number };
}

export async function pickBestVisibleCandidateByViewportAndCoords(
  loc: Locator,
  visibleIndices: number[],
  coordsHint?: ClickCoordsHint
): Promise<{ locator: Locator; inViewportCount: number }> {
  if (visibleIndices.length <= 1) {
    return { locator: loc.nth(visibleIndices[0] ?? 0), inViewportCount: visibleIndices.length };
  }
  try {
    const evalRes = await loc.evaluateAll(
      (els, { indices, coordsHint }) => {
        const inVp: number[] = [];
        const vw = window.innerWidth || document.documentElement.clientWidth || 0;
        const vh = window.innerHeight || document.documentElement.clientHeight || 0;
        for (const idx of indices) {
          const el = els[idx] as HTMLElement | undefined;
          if (!el) continue;
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) continue;
          if (vw > 0 && (r.right < 2 || r.left > vw - 2)) continue;
          if (vh > 0 && (r.bottom < 2 || r.top > vh - 2)) continue;
          let visibleInScroll = true;
          let cur = el.parentElement;
          while (cur && cur !== document.body && cur !== document.documentElement) {
            const cs = window.getComputedStyle(cur);
            const oy = (cs.overflowY || "").toLowerCase();
            const ox = (cs.overflowX || "").toLowerCase();
            const checkY = oy === "auto" || oy === "scroll" || oy === "hidden" || oy === "clip";
            const checkX = ox === "auto" || ox === "scroll" || ox === "hidden" || ox === "clip";
            if (checkY || checkX) {
              const pr = cur.getBoundingClientRect();
              if (checkY && (r.bottom < pr.top + 2 || r.top > pr.bottom - 2)) {
                visibleInScroll = false;
                break;
              }
              if (checkX && (r.right < pr.left + 2 || r.left > pr.right - 2)) {
                visibleInScroll = false;
                break;
              }
            }
            cur = cur.parentElement;
          }
          if (visibleInScroll) {
            inVp.push(idx);
          }
        }
        const pool = inVp.length > 0 ? inVp : indices;
        let bestIdx = pool[0];

        if (
          pool.length > 1 &&
          coordsHint?.clickCoords &&
          (coordsHint.clickCoords.x > 0 || coordsHint.clickCoords.y > 0)
        ) {
          const isTopFrame = window === window.top;
          const recW = isTopFrame ? (coordsHint.recordedViewport?.width || 0) : 0;
          const recH = isTopFrame ? (coordsHint.recordedViewport?.height || 0) : 0;
          const scaleX = recW > 0 && window.innerWidth > 0 ? window.innerWidth / recW : 1;
          const scaleY = recH > 0 && window.innerHeight > 0 ? window.innerHeight / recH : 1;
          const tx = coordsHint.clickCoords.x * scaleX;
          const ty = coordsHint.clickCoords.y * scaleY;

          let minEdgeDist = Infinity;
          let minCenterDist = Infinity;
          for (const idx of pool) {
            const el = els[idx] as HTMLElement | undefined;
            if (!el || !el.getBoundingClientRect) continue;
            const r = el.getBoundingClientRect();
            const dxEdge = Math.max(r.left - tx, 0, tx - r.right);
            const dyEdge = Math.max(r.top - ty, 0, ty - r.bottom);
            const edgeDist = Math.hypot(dxEdge, dyEdge);
            const centerDist = Math.hypot((r.left + r.right) / 2 - tx, (r.top + r.bottom) / 2 - ty);
            if (
              edgeDist < minEdgeDist - 0.5 ||
              (Math.abs(edgeDist - minEdgeDist) <= 0.5 && centerDist < minCenterDist)
            ) {
              minEdgeDist = edgeDist;
              minCenterDist = centerDist;
              bestIdx = idx;
            }
          }
        }

        return { bestIdx, inViewportCount: inVp.length };
      },
      { indices: visibleIndices, coordsHint }
    );
    return {
      locator: loc.nth(typeof evalRes?.bestIdx === "number" ? evalRes.bestIdx : visibleIndices[0]),
      inViewportCount: Number(evalRes?.inViewportCount || 0),
    };
  } catch {
    return { locator: loc.nth(visibleIndices[0]), inViewportCount: 0 };
  }
}

export async function evaluateVisibleCandidatesByTargetHtml(
  loc: Locator,
  visibleIndices: number[],
  fp: TargetHtmlFingerprint,
  preferNewEntityIdOverOldDemoId: boolean = false,
  coordsHint?: ClickCoordsHint
): Promise<{ locator: Locator; isUniqueWinner: boolean }> {
  if (visibleIndices.length <= 1) {
    return { locator: loc.nth(visibleIndices[0] ?? 0), isUniqueWinner: true };
  }
  try {
    const evalRes = await loc.evaluateAll(
      (els, { fp, indices, preferNewEntityIdOverOldDemoId, coordsHint }) => {
        const scored: Array<{ idx: number; score: number }> = [];
        let bestIdx = indices[0];
        let bestScore = -9999;
        let bestScoreCount = 0;

        for (const idx of indices) {
          const el = els[idx] as HTMLElement | undefined;
          if (!el) continue;
          let score = 0;

          if (fp.id) {
            if (el.id === fp.id) score += 500;
            else score -= 300;
          }

          for (const [k, v] of Object.entries(fp.attrs)) {
            const actual = (el.getAttribute(k) || "").trim();
            if (k.startsWith("data-")) {
              const isEntityIdAttr =
                k.endsWith("-id") && k !== "data-menu-id" && k !== "data-folder-id" && k !== "data-up-page-id";
              if (preferNewEntityIdOverOldDemoId && isEntityIdAttr) {
                if (actual && actual !== v) score += 350;
                else if (actual === v) score -= 250;
              } else {
                if (actual === v) score += 350;
                else if (actual) score -= 300;
                else score -= 120;
              }
            } else if (k === "name" || k === "for" || k === "value") {
              if (actual === v) score += 240;
              else if (actual) score -= 180;
            } else if (k === "title" || k === "placeholder" || k === "aria-label") {
              const oldTitle = (el.getAttribute("data-original-title") || el.getAttribute("oldtitle") || "").trim();
              if (actual === v || oldTitle === v) score += 200;
              else if (actual && actual !== v) score -= 150;
            } else if (actual === v) {
              score += 50;
            }
          }

          for (const cls of fp.classes) {
            if (el.classList && el.classList.contains(cls)) {
              score += 25;
            }
          }

          for (const chCls of fp.childHooks) {
            if (el.querySelector && el.querySelector(`.${chCls}`)) {
              score += 280;
            } else {
              score -= 120;
            }
          }

          for (const [ck, cv] of Object.entries(fp.childDataAttrs)) {
            try {
              if (el.querySelector && el.querySelector(`[${ck}='${cv.replace(/'/g, "\\'")}']`)) {
                score += 280;
              }
            } catch {}
          }

          if (fp.compactText && el.tagName.toLowerCase() !== "input" && el.tagName.toLowerCase() !== "textarea") {
            const rawElText = (el.innerText || el.textContent || "").replace(/\s+/g, "");
            if (rawElText === fp.compactText) {
              score += 220;
            } else if (rawElText && (rawElText.includes(fp.compactText) || fp.compactText.includes(rawElText))) {
              score += 90;
            } else if (rawElText) {
              score -= 120;
            }
          }

          scored.push({ idx, score });
          if (score > bestScore) {
            bestScore = score;
            bestIdx = idx;
            bestScoreCount = 1;
          } else if (score === bestScore) {
            bestScoreCount++;
          }
        }

        // Viewport-first + coordinate tie-breaker: when multiple visible elements have identical semantic scores,
        // prefer those actually visible inside all ancestor scroll containers & viewport, then closest to recorded clickCoords.
        // Keep isUniqueWinner=false so caller can still prefer a later explicit 1-of-1 selector.
        if (bestScoreCount > 1) {
          const vw = window.innerWidth || document.documentElement.clientWidth || 0;
          const vh = window.innerHeight || document.documentElement.clientHeight || 0;
          const tied = scored.filter((item) => item.score === bestScore);
          const tiedInVp: Array<{ idx: number; score: number }> = [];
          for (const item of tied) {
            const el = els[item.idx] as HTMLElement | undefined;
            if (!el) continue;
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) continue;
            if (vw > 0 && (r.right < 2 || r.left > vw - 2)) continue;
            if (vh > 0 && (r.bottom < 2 || r.top > vh - 2)) continue;
            let visibleInScroll = true;
            let cur = el.parentElement;
            while (cur && cur !== document.body && cur !== document.documentElement) {
              const cs = window.getComputedStyle(cur);
              const oy = (cs.overflowY || "").toLowerCase();
              const ox = (cs.overflowX || "").toLowerCase();
              const checkY = oy === "auto" || oy === "scroll" || oy === "hidden" || oy === "clip";
              const checkX = ox === "auto" || ox === "scroll" || ox === "hidden" || ox === "clip";
              if (checkY || checkX) {
                const pr = cur.getBoundingClientRect();
                if (checkY && (r.bottom < pr.top + 2 || r.top > pr.bottom - 2)) {
                  visibleInScroll = false;
                  break;
                }
                if (checkX && (r.right < pr.left + 2 || r.left > pr.right - 2)) {
                  visibleInScroll = false;
                  break;
                }
              }
              cur = cur.parentElement;
            }
            if (visibleInScroll) {
              tiedInVp.push(item);
            }
          }
          const narrowed = tiedInVp.length > 0 ? tiedInVp : tied;
          bestIdx = narrowed[0].idx;

          if (
            narrowed.length > 1 &&
            coordsHint?.clickCoords &&
            (coordsHint.clickCoords.x > 0 || coordsHint.clickCoords.y > 0)
          ) {
            const isTopFrame = window === window.top;
            const recW = isTopFrame ? (coordsHint.recordedViewport?.width || 0) : 0;
            const recH = isTopFrame ? (coordsHint.recordedViewport?.height || 0) : 0;
            const scaleX = recW > 0 && window.innerWidth > 0 ? window.innerWidth / recW : 1;
            const scaleY = recH > 0 && window.innerHeight > 0 ? window.innerHeight / recH : 1;
            const tx = coordsHint.clickCoords.x * scaleX;
            const ty = coordsHint.clickCoords.y * scaleY;

            let minEdgeDist = Infinity;
            let minCenterDist = Infinity;
            for (const item of narrowed) {
              const el = els[item.idx] as HTMLElement | undefined;
              if (!el || !el.getBoundingClientRect) continue;
              const r = el.getBoundingClientRect();
              const dxEdge = Math.max(r.left - tx, 0, tx - r.right);
              const dyEdge = Math.max(r.top - ty, 0, ty - r.bottom);
              const edgeDist = Math.hypot(dxEdge, dyEdge);
              const centerDist = Math.hypot((r.left + r.right) / 2 - tx, (r.top + r.bottom) / 2 - ty);
              if (
                edgeDist < minEdgeDist - 0.5 ||
                (Math.abs(edgeDist - minEdgeDist) <= 0.5 && centerDist < minCenterDist)
              ) {
                minEdgeDist = edgeDist;
                minCenterDist = centerDist;
                bestIdx = item.idx;
              }
            }
          }
        }

        return {
          bestIdx,
          isUniqueWinner: bestScore > 0 && bestScoreCount === 1,
        };
      },
      { fp, indices: visibleIndices, preferNewEntityIdOverOldDemoId, coordsHint }
    );
    return {
      locator: loc.nth(typeof evalRes?.bestIdx === "number" ? evalRes.bestIdx : visibleIndices[0]),
      isUniqueWinner: Boolean(evalRes?.isUniqueWinner),
    };
  } catch {
    return { locator: loc.nth(visibleIndices[0]), isUniqueWinner: false };
  }
}

export async function pickBestVisibleCandidateByTargetHtml(
  loc: Locator,
  visibleIndices: number[],
  fp: TargetHtmlFingerprint,
  preferNewEntityIdOverOldDemoId: boolean = false
): Promise<Locator> {
  const res = await evaluateVisibleCandidatesByTargetHtml(loc, visibleIndices, fp, preferNewEntityIdOverOldDemoId);
  return res.locator;
}

export function clampToViewport(x: number, y: number, vw: number, vh: number): { x: number; y: number } {
  return {
    x: Math.max(0, Math.min(vw, x)),
    y: Math.max(0, Math.min(vh, y)),
  };
}

export async function findVisibleInPageOrFrames(
  page: Page,
  selector: string,
  preferLast: boolean = false
): Promise<Locator | null> {
  try {
    const mainLoc = preferLast ? page.locator(selector).last() : page.locator(selector).first();
    if (await mainLoc.isVisible().catch(() => false)) {
      return mainLoc;
    }
  } catch {}
  for (const frame of page.frames()) {
    if (frame === page.mainFrame() || frame.isDetached()) continue;
    try {
      const fLoc = preferLast ? frame.locator(selector).last() : frame.locator(selector).first();
      if (await fLoc.isVisible().catch(() => false)) {
        return fLoc;
      }
    } catch {}
  }
  return null;
}
