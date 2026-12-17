import type { NarrationFile } from "../types";

export interface NarrationLintReport {
  cueCount: number;
  maxSilenceGapMs: number;
  silenceGapsOver15s: Array<{ afterCueId: number; gapSec: number }>;
  antiPatternHits: Array<{ cueId: number; matched: string }>;
  autoHoldCueCount: number;
  introTocIssues: string[];
  warnings: string[];
}

const ANTI_PATTERN_REGEXES: Array<{ label: string; re: RegExp }> = [
  { label: "기계적 닫기/복귀 중계", re: /(창|패널|레이어)을?\s*닫고\s*(돌아옵니다|나갑니다|복귀합니다|마칩니다)/ },
  { label: "공허한 수식어(본격적으로)", re: /본격적으로/ },
];

export function lintNarrationQuality(
  narration: NarrationFile,
  totalDurationMs?: number
): NarrationLintReport {
  const cues = Array.isArray(narration?.cues) ? narration.cues : [];
  const silenceGapsOver15s: Array<{ afterCueId: number; gapSec: number }> = [];
  const antiPatternHits: Array<{ cueId: number; matched: string }> = [];
  const introTocIssues: string[] = [];

  let maxSilenceGapMs = 0;
  let autoHoldCueCount = 0;

  for (let i = 0; i < cues.length; i++) {
    const c = cues[i];
    const start = Number(c.compStartMs ?? c.startMs ?? 0);
    const dur = Number(c.audioDurationMs || Math.max(1500, (c.text || "").length * 140));
    const end = Number(c.compEndMs ?? c.endMs ?? start + dur);

    if (Number(c.autoHoldMs || 0) >= 1500) {
      autoHoldCueCount++;
    }

    const txt = (c.text || "").trim();
    for (const ap of ANTI_PATTERN_REGEXES) {
      if (ap.re.test(txt)) {
        antiPatternHits.push({ cueId: c.id, matched: ap.label });
      }
    }

    if (i + 1 < cues.length) {
      const nextStart = Number(cues[i + 1].compStartMs ?? cues[i + 1].startMs ?? 0);
      const gapMs = Math.max(0, nextStart - end);
      if (gapMs > maxSilenceGapMs) maxSilenceGapMs = gapMs;
      if (gapMs >= 15000) {
        silenceGapsOver15s.push({ afterCueId: c.id, gapSec: Number((gapMs / 1000).toFixed(1)) });
      }
    } else if (totalDurationMs && totalDurationMs > end) {
      const tailGap = totalDurationMs - end;
      if (tailGap > maxSilenceGapMs) maxSilenceGapMs = tailGap;
      if (tailGap >= 15000) {
        silenceGapsOver15s.push({ afterCueId: c.id, gapSec: Number((tailGap / 1000).toFixed(1)) });
      }
    }
  }

  const toc = narration?.introToc;
  if (toc && toc.enabled !== false) {
    const texts = [
      toc.badge || "",
      toc.title || "",
      toc.summary || "",
      ...(toc.items || []).flatMap((it) => [it.title || "", it.description || ""]),
    ].join(" ");
    if (/이번\s*(영상|시간)|지금부터/.test(texts)) {
      introTocIssues.push("오프닝 목차(introToc)에 구어체 표현이 포함되어 있습니다.");
    }
    if (/Ver\.?\s*\d|v\d+\.\d+/i.test(texts)) {
      introTocIssues.push("오프닝 목차(introToc)에 버전 정보가 포함되어 있습니다.");
    }
  }

  const warnings: string[] = [];
  if (silenceGapsOver15s.length > 0) {
    warnings.push(
      `15초 이상 무음 공백 ${silenceGapsOver15s.length}건 (${silenceGapsOver15s.map((g) => `#${g.afterCueId} 뒤 ${g.gapSec}s`).join(", ")})`
    );
  }
  if (antiPatternHits.length > 0) {
    warnings.push(
      `권장하지 않는 표현 ${antiPatternHits.length}건 (${antiPatternHits.map((a) => `#${a.cueId} ${a.matched}`).join(", ")})`
    );
  }
  if (introTocIssues.length > 0) {
    warnings.push(...introTocIssues);
  }

  return {
    cueCount: cues.length,
    maxSilenceGapMs,
    silenceGapsOver15s,
    antiPatternHits,
    autoHoldCueCount,
    introTocIssues,
    warnings,
  };
}
