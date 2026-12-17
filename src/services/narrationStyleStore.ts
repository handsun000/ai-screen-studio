import * as fs from "fs";
import * as path from "path";
import type { NarrationCue, NarrationFile } from "../types";

const ROOT_DIR = path.resolve(__dirname, "..", "..");
const DATA_DIR = path.join(ROOT_DIR, "data");
const STYLE_GUIDE_PATH = path.join(DATA_DIR, "_narration_style.json");

export interface StyleGlossaryItem {
  from: string;
  to: string;
}

export interface StyleExampleItem {
  orig: string;
  edit: string;
  note?: string;
}

export interface NarrationStyleGuide {
  glossary: StyleGlossaryItem[];
  customRules: string[];
  examples: StyleExampleItem[];
  updatedAt: string;
}

function defaultStyleGuide(): NarrationStyleGuide {
  return {
    glossary: [],
    customRules: [],
    examples: [],
    updatedAt: "",
  };
}

export function getNarrationStyleGuide(): NarrationStyleGuide {
  if (!fs.existsSync(STYLE_GUIDE_PATH)) {
    return defaultStyleGuide();
  }
  try {
    const raw = JSON.parse(fs.readFileSync(STYLE_GUIDE_PATH, "utf-8"));
    return {
      glossary: Array.isArray(raw?.glossary)
        ? raw.glossary
            .filter((g: any) => g && typeof g.from === "string" && typeof g.to === "string")
            .map((g: any) => ({ from: g.from.trim(), to: g.to.trim() }))
            .filter((g: StyleGlossaryItem) => g.from && g.to)
        : [],
      customRules: Array.isArray(raw?.customRules)
        ? raw.customRules.map((r: any) => String(r || "").trim()).filter(Boolean)
        : [],
      examples: Array.isArray(raw?.examples)
        ? raw.examples
            .filter((e: any) => e && typeof e.orig === "string" && typeof e.edit === "string")
            .map((e: any) => ({
              orig: e.orig.trim(),
              edit: e.edit.trim(),
              note: typeof e.note === "string" ? e.note.trim() : undefined,
            }))
            .filter((e: StyleExampleItem) => e.orig && e.edit)
        : [],
      updatedAt: typeof raw?.updatedAt === "string" ? raw.updatedAt : "",
    };
  } catch {
    return defaultStyleGuide();
  }
}

export function saveNarrationStyleGuide(input: Partial<NarrationStyleGuide>): NarrationStyleGuide {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  const current = getNarrationStyleGuide();
  const next: NarrationStyleGuide = {
    glossary: Array.isArray(input.glossary)
      ? input.glossary
          .filter((g) => g && typeof g.from === "string" && typeof g.to === "string")
          .map((g) => ({ from: g.from.trim(), to: g.to.trim() }))
          .filter((g) => g.from && g.to)
      : current.glossary,
    customRules: Array.isArray(input.customRules)
      ? input.customRules.map((r) => String(r || "").trim()).filter(Boolean)
      : current.customRules,
    examples: Array.isArray(input.examples)
      ? input.examples
          .filter((e) => e && typeof e.orig === "string" && typeof e.edit === "string")
          .map((e) => ({
            orig: e.orig.trim(),
            edit: e.edit.trim(),
            note: typeof e.note === "string" && e.note.trim() ? e.note.trim() : undefined,
          }))
          .filter((e) => e.orig && e.edit)
          .slice(0, 10)
      : current.examples,
    updatedAt: new Date().toISOString(),
  };

  fs.writeFileSync(STYLE_GUIDE_PATH, JSON.stringify(next, null, 2), "utf-8");
  return next;
}

/**
 * data/* 폴더 내의 narration.orig.json vs narration.json 수정 이력을 스캔하여
 * 사용자가 선호하는 표현 패턴(Few-Shot 예시)과 용어 치환 후보를 자동 추출합니다.
 */
export function extractStyleGuideFromEdits(): {
  guide: NarrationStyleGuide;
  extractedExamplesCount: number;
  scannedScenarios: number;
} {
  const existing = getNarrationStyleGuide();
  if (!fs.existsSync(DATA_DIR)) {
    return { guide: existing, extractedExamplesCount: 0, scannedScenarios: 0 };
  }

  const dirs = fs
    .readdirSync(DATA_DIR)
    .filter((d) => !d.startsWith("_") && fs.statSync(path.join(DATA_DIR, d)).isDirectory());

  const candidateExamples: Array<StyleExampleItem & { score: number }> = [];
  const termDiffCounts = new Map<string, number>();
  let scannedScenarios = 0;

  for (const slug of dirs) {
    const curPath = path.join(DATA_DIR, slug, "narration.json");
    const origPath = path.join(DATA_DIR, slug, "narration.orig.json");
    if (!fs.existsSync(curPath) || !fs.existsSync(origPath)) continue;

    scannedScenarios++;
    try {
      const cur: NarrationFile = JSON.parse(fs.readFileSync(curPath, "utf-8"));
      const orig: NarrationFile = JSON.parse(fs.readFileSync(origPath, "utf-8"));
      const curCues: NarrationCue[] = cur.cues || [];
      const origCues: NarrationCue[] = orig.cues || [];
      const curTextSet = new Set(curCues.map((c) => (c.text || "").trim()));
      const origTextSet = new Set(origCues.map((c) => (c.text || "").trim()));
      const matchedCurIds = new Set<number>();

      for (const oc of origCues) {
        const ot = (oc.text || "").trim();
        if (!ot || curTextSet.has(ot)) continue;

        let best: NarrationCue | null = null;
        let bestDiff = 2201;
        for (const cc of curCues) {
          const ct = (cc.text || "").trim();
          if (!ct || origTextSet.has(ct) || matchedCurIds.has(cc.id)) continue;
          const diff = Math.abs((cc.videoStartMs ?? cc.startMs) - (oc.videoStartMs ?? oc.startMs));
          if (diff < bestDiff) {
            bestDiff = diff;
            best = cc;
          }
        }
        if (!best) continue;
        matchedCurIds.add(best.id);
        const et = (best.text || "").trim();
        if (et.length < 12 || ot.length < 12) continue;

        // 점수화: '수 있습니다' 전환, 불필요한 닫기 표현 제거, 용어 정정 등 교육용 가치가 높은 수정 우선
        let score = 0;
        let note = "사용자 교정";
        if (!/수 있습니다/.test(ot) && /수 있습니다/.test(et)) {
          score += 3;
          note = "선택 기능 → 가능성 안내(~할 수 있습니다)";
        }
        if (/닫고|돌아옵니다|나갑니다|복귀/.test(ot) && !/닫고|돌아옵니다|나갑니다/.test(et)) {
          score += 2;
          note = "불필요한 닫기/복귀 중계 제거";
        }
        if (/타임라인/.test(ot) && /진행내역/.test(et)) {
          termDiffCounts.set("타임라인=>진행내역", (termDiffCounts.get("타임라인=>진행내역") || 0) + 1);
          score += 3;
          note = "실제 UI 용어 통일";
        }
        if (/협업 모듈/.test(ot) && /협업 도구/.test(et)) {
          termDiffCounts.set("협업 모듈=>협업 도구", (termDiffCounts.get("협업 모듈=>협업 도구") || 0) + 1);
          score += 2;
          note = "자연스러운 용어 순화";
        }
        if (ot.length > et.length + 12 && et.length >= 18) {
          score += 1;
        }
        if (score > 0) {
          candidateExamples.push({ orig: ot, edit: et, note, score });
        }
      }
    } catch {
      // ignore malformed scenario
    }
  }

  candidateExamples.sort((a, b) => b.score - a.score);

  const mergedExamples: StyleExampleItem[] = [...existing.examples];
  const seenEdits = new Set(mergedExamples.map((e) => e.edit));
  for (const cand of candidateExamples) {
    if (mergedExamples.length >= 6) break;
    if (!seenEdits.has(cand.edit)) {
      seenEdits.add(cand.edit);
      mergedExamples.push({ orig: cand.orig, edit: cand.edit, note: cand.note });
    }
  }

  const mergedGlossary: StyleGlossaryItem[] = [...existing.glossary];
  const seenFrom = new Set(mergedGlossary.map((g) => g.from));
  for (const [pairKey] of termDiffCounts.entries()) {
    const [from, to] = pairKey.split("=>");
    if (from && to && !seenFrom.has(from)) {
      seenFrom.add(from);
      mergedGlossary.push({ from, to });
    }
  }

  const defaultCustomRules =
    existing.customRules.length > 0
      ? existing.customRules
      : [
          "선택 가능한 필터·정렬·보기 옵션은 시연 선택값을 단정하지 말고 '~할 수 있습니다'로 안내한다.",
          "단순 창/패널 닫기나 홈 복귀 동작은 별도 문장으로 중계하지 않는다.",
        ];

  const saved = saveNarrationStyleGuide({
    glossary: mergedGlossary,
    customRules: defaultCustomRules,
    examples: mergedExamples,
  });

  return {
    guide: saved,
    extractedExamplesCount: mergedExamples.length,
    scannedScenarios,
  };
}

export function buildStyleGuidePromptBlock(): string {
  const guide = getNarrationStyleGuide();
  const sections: string[] = [];

  if (guide.glossary.length > 0) {
    sections.push(
      `- 용어 통일 사전:\n${guide.glossary.map((g) => `  * "${g.from}" → "${g.to}"`).join("\n")}`
    );
  }
  if (guide.customRules.length > 0) {
    sections.push(
      `- 사용자 선호 문체 규칙:\n${guide.customRules.map((r) => `  * ${r}`).join("\n")}`
    );
  }
  if (guide.examples.length > 0) {
    sections.push(
      `- 실제 사용자 교정 예시 (Before → After 톤을 그대로 따르세요):\n${guide.examples
        .slice(0, 6)
        .map(
          (e, i) =>
            `  ${i + 1}) [Before] ${e.orig}\n     [After]  ${e.edit}${e.note ? `  (${e.note})` : ""}`
        )
        .join("\n")}`
    );
  }

  if (sections.length === 0) return "";
  return `\n[사용자 누적 스타일 가이드 (과거 수정 이력 학습)]\n${sections.join("\n")}\n`;
}
