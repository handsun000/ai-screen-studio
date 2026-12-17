import * as fs from "fs";
import * as path from "path";

export const VIDEO_EDITS_FILENAME = "video-edits.json";
export const VIDEO_EDITS_UNDO_FILENAME = "video-edits.undo.json";

export interface VideoEditHistoryEntry {
  id: string;
  kind: "cut" | "extend" | "insert" | "clip-cut";
  origStartSec?: number;
  origEndSec?: number;
  origAtSec?: number;
  deltaSec?: number;
  sourceSlug?: string;
  srcStartSec?: number;
  srcEndSec?: number;
  useBodyOnly?: boolean;
  includeNarration?: boolean;
  includeBlurs?: boolean;
  // kind === "clip-cut": cut range within a parent insert/extend clip [0 .. parent.deltaSec]
  parentEditId?: string;
  clipStartSec?: number;
  clipEndSec?: number;
  createdAt: string;
}

export interface VideoEditHistoryItemView extends VideoEditHistoryEntry {
  currentSpliceSec: number;
  durationSec: number;
  effectiveDurationSec?: number;
}

export interface VideoEditHistoryFile {
  version: 1;
  originalDurationSec: number;
  origBakedIntroSec?: number;
  entries: VideoEditHistoryEntry[];
}

function round3(n: number): number {
  return Number(Number(n || 0).toFixed(3));
}

export function readVideoEditHistory(sDir: string): VideoEditHistoryFile | null {
  const filePath = path.join(sDir, VIDEO_EDITS_FILENAME);
  if (!fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf-8"));
    if (!parsed || !Array.isArray(parsed.entries)) return null;
    return {
      version: 1,
      originalDurationSec: Number(parsed.originalDurationSec) || 0,
      ...(typeof parsed.origBakedIntroSec === "number" ? { origBakedIntroSec: parsed.origBakedIntroSec } : {}),
      entries: parsed.entries,
    };
  } catch {
    return null;
  }
}

export function writeVideoEditHistory(sDir: string, history: VideoEditHistoryFile): void {
  const filePath = path.join(sDir, VIDEO_EDITS_FILENAME);
  fs.writeFileSync(filePath, JSON.stringify(history, null, 2), "utf-8");
}

export function deleteVideoEditHistory(sDir: string): void {
  const filePath = path.join(sDir, VIDEO_EDITS_FILENAME);
  if (fs.existsSync(filePath)) {
    try {
      fs.unlinkSync(filePath);
    } catch {}
  }
}

function getNormalizedCuts(entries: VideoEditHistoryEntry[]): Array<{ origStartSec: number; origEndSec: number }> {
  return entries
    .filter((e) => e.kind === "cut" && Number(e.origEndSec) > Number(e.origStartSec))
    .map((e) => ({
      origStartSec: Number(e.origStartSec),
      origEndSec: Number(e.origEndSec),
    }))
    .sort((a, b) => a.origStartSec - b.origStartSec);
}

export function getClipCutsForParent(
  parentId: string,
  entries: VideoEditHistoryEntry[]
): Array<{ clipStartSec: number; clipEndSec: number }> {
  const valid = entries
    .filter(
      (e) =>
        e.kind === "clip-cut" &&
        e.parentEditId === parentId &&
        Number(e.clipEndSec) > Number(e.clipStartSec)
    )
    .map((e) => ({
      clipStartSec: Number(e.clipStartSec),
      clipEndSec: Number(e.clipEndSec),
    }))
    .sort((a, b) => a.clipStartSec - b.clipStartSec);

  const merged: Array<{ clipStartSec: number; clipEndSec: number }> = [];
  for (const r of valid) {
    const last = merged[merged.length - 1];
    if (last && r.clipStartSec <= last.clipEndSec + 0.02) {
      last.clipEndSec = round3(Math.max(last.clipEndSec, r.clipEndSec));
    } else {
      merged.push({ ...r });
    }
  }
  return merged;
}

export function getEffectiveSpliceDeltaSec(
  entry: VideoEditHistoryEntry,
  entries: VideoEditHistoryEntry[]
): number {
  const baseDelta = Math.max(0, Number(entry.deltaSec || 0));
  if (entry.kind !== "extend" && entry.kind !== "insert") return 0;
  const cuts = getClipCutsForParent(entry.id, entries);
  const cutSum = cuts.reduce((acc, c) => acc + Math.max(0, c.clipEndSec - c.clipStartSec), 0);
  return Math.max(0, round3(baseDelta - cutSum));
}

function mapClipSecToCurOffset(
  clipSec: number,
  clipCuts: Array<{ clipStartSec: number; clipEndSec: number }>
): number {
  let cur = Math.max(0, clipSec);
  for (const c of clipCuts) {
    if (clipSec >= c.clipEndSec) {
      cur -= c.clipEndSec - c.clipStartSec;
    } else if (clipSec > c.clipStartSec) {
      cur -= clipSec - c.clipStartSec;
    }
  }
  return Math.max(0, round3(cur));
}

function mapCurOffsetToClipSec(
  curOffset: number,
  clipCuts: Array<{ clipStartSec: number; clipEndSec: number }>
): number {
  let clip = Math.max(0, curOffset);
  for (const c of clipCuts) {
    if (clip >= c.clipStartSec) {
      clip += c.clipEndSec - c.clipStartSec;
    }
  }
  return round3(clip);
}

function getNormalizedInsertions(
  entries: VideoEditHistoryEntry[]
): Array<{ id: string; origAtSec: number; deltaSec: number; rawDeltaSec: number; orderIdx: number }> {
  return entries
    .map((e, idx) => ({ e, idx }))
    .filter(({ e }) => (e.kind === "extend" || e.kind === "insert") && Number(e.deltaSec) > 0)
    .map(({ e, idx }) => ({
      id: e.id,
      origAtSec: Number(e.origAtSec || 0),
      deltaSec: getEffectiveSpliceDeltaSec(e, entries),
      rawDeltaSec: Number(e.deltaSec),
      orderIdx: idx,
    }))
    .sort((a, b) => (a.origAtSec !== b.origAtSec ? a.origAtSec - b.origAtSec : a.orderIdx - b.orderIdx));
}

interface CurrentTimelineSegment {
  kind: "orig" | "splice";
  curStart: number;
  curEnd: number;
  origStart: number;
  origEnd: number;
  entryId?: string;
  rawDeltaSec?: number;
  clipCuts?: Array<{ clipStartSec: number; clipEndSec: number }>;
}

function buildCurrentTimelineSegments(entries: VideoEditHistoryEntry[]): CurrentTimelineSegment[] {
  const cuts = getNormalizedCuts(entries);
  const splices = getNormalizedInsertions(entries);
  type Ev =
    | { kind: "cut"; pos: number; end: number; order: number }
    | { kind: "splice"; pos: number; delta: number; id: string; rawDelta: number; order: number };

  const events: Ev[] = [
    ...cuts.map((c, i) => ({ kind: "cut" as const, pos: c.origStartSec, end: c.origEndSec, order: i })),
    ...splices.map((s) => ({
      kind: "splice" as const,
      pos: s.origAtSec,
      delta: s.deltaSec,
      id: s.id,
      rawDelta: s.rawDeltaSec,
      order: s.orderIdx,
    })),
  ];

  events.sort((a, b) => {
    if (a.pos !== b.pos) return a.pos - b.pos;
    if (a.kind !== b.kind) return a.kind === "splice" ? -1 : 1;
    return a.order - b.order;
  });

  const segments: CurrentTimelineSegment[] = [];
  let origCursor = 0;
  let curCursor = 0;

  for (const ev of events) {
    const gap = Math.max(0, round3(ev.pos - origCursor));
    if (gap > 0.0005) {
      segments.push({
        kind: "orig",
        curStart: curCursor,
        curEnd: round3(curCursor + gap),
        origStart: origCursor,
        origEnd: round3(origCursor + gap),
      });
      origCursor = round3(origCursor + gap);
      curCursor = round3(curCursor + gap);
    }

    if (ev.kind === "cut") {
      origCursor = Math.max(origCursor, ev.end);
    } else {
      segments.push({
        kind: "splice",
        curStart: curCursor,
        curEnd: round3(curCursor + ev.delta),
        origStart: origCursor,
        origEnd: origCursor,
        entryId: ev.id,
        rawDeltaSec: ev.rawDelta,
        clipCuts: getClipCutsForParent(ev.id, entries),
      });
      curCursor = round3(curCursor + ev.delta);
    }
  }

  segments.push({
    kind: "orig",
    curStart: curCursor,
    curEnd: Number.POSITIVE_INFINITY,
    origStart: origCursor,
    origEnd: Number.POSITIVE_INFINITY,
  });
  return segments;
}

export function mapOrigSecToCurrentSec(origSec: number, entries: VideoEditHistoryEntry[]): number {
  const t = Math.max(0, Number(origSec) || 0);
  let cur = t;

  for (const cut of getNormalizedCuts(entries)) {
    if (t >= cut.origEndSec) {
      cur -= cut.origEndSec - cut.origStartSec;
    } else if (t > cut.origStartSec) {
      cur -= t - cut.origStartSec;
    }
  }

  for (const ins of getNormalizedInsertions(entries)) {
    if (t > ins.origAtSec) {
      cur += ins.deltaSec;
    }
  }

  return Math.max(0, round3(cur));
}

export function mapCurrentSecToOrigSec(curSec: number, entries: VideoEditHistoryEntry[]): number {
  const targetCur = Math.max(0, Number(curSec) || 0);
  for (const seg of buildCurrentTimelineSegments(entries)) {
    if (targetCur <= seg.curEnd) {
      if (seg.kind === "splice") {
        return round3(seg.origStart);
      }
      return round3(seg.origStart + Math.max(0, targetCur - seg.curStart));
    }
  }
  return round3(targetCur);
}

export function subtractExistingCuts(
  origStartSec: number,
  origEndSec: number,
  existingEntries: VideoEditHistoryEntry[]
): Array<{ origStartSec: number; origEndSec: number }> {
  let segments: Array<{ origStartSec: number; origEndSec: number }> = [
    { origStartSec: round3(origStartSec), origEndSec: round3(origEndSec) },
  ];

  for (const cut of getNormalizedCuts(existingEntries)) {
    const nextSegments: Array<{ origStartSec: number; origEndSec: number }> = [];
    for (const seg of segments) {
      if (cut.origEndSec <= seg.origStartSec || cut.origStartSec >= seg.origEndSec) {
        nextSegments.push(seg);
        continue;
      }
      if (cut.origStartSec > seg.origStartSec) {
        nextSegments.push({ origStartSec: seg.origStartSec, origEndSec: round3(cut.origStartSec) });
      }
      if (cut.origEndSec < seg.origEndSec) {
        nextSegments.push({ origStartSec: round3(cut.origEndSec), origEndSec: seg.origEndSec });
      }
    }
    segments = nextSegments;
  }

  return segments.filter((s) => s.origEndSec - s.origStartSec >= 0.05);
}

function makeEditId(idx: number): string {
  const rand = Math.random().toString(36).slice(2, 6);
  return `edit_${Date.now()}_${idx}_${rand}`;
}

function loadOrInitHistory(
  sDir: string,
  originalDurationSec: number,
  slideInfo?: { origBakedIntroSec?: number; currentBakedIntroSec?: number }
): { existing: VideoEditHistoryFile; origIntro: number; slideShiftSec: number } {
  const existing = readVideoEditHistory(sDir) || {
    version: 1 as const,
    originalDurationSec: round3(originalDurationSec),
    ...(typeof slideInfo?.origBakedIntroSec === "number"
      ? { origBakedIntroSec: round3(slideInfo.origBakedIntroSec) }
      : {}),
    entries: [],
  };
  if (!existing.originalDurationSec && originalDurationSec > 0) {
    existing.originalDurationSec = round3(originalDurationSec);
  }
  if (existing.origBakedIntroSec === undefined && typeof slideInfo?.origBakedIntroSec === "number") {
    existing.origBakedIntroSec = round3(slideInfo.origBakedIntroSec);
  }

  const origIntro = Number(existing.origBakedIntroSec ?? slideInfo?.origBakedIntroSec ?? 0);
  const curIntro = Number(slideInfo?.currentBakedIntroSec ?? origIntro);
  const slideShiftSec = Math.abs(curIntro - origIntro) > 0.05 ? round3(curIntro - origIntro) : 0;
  return { existing, origIntro, slideShiftSec };
}

export function appendCutEntriesToHistory(
  sDir: string,
  originalDurationSec: number,
  currentCutRanges: Array<{ startSec: number; endSec: number }>,
  slideInfo?: { origBakedIntroSec?: number; currentBakedIntroSec?: number }
): VideoEditHistoryFile {
  const { existing, origIntro, slideShiftSec } = loadOrInitHistory(sDir, originalDurationSec, slideInfo);

  const nowIso = new Date().toISOString();
  const baseEntries = [...existing.entries];
  const newEntries: VideoEditHistoryEntry[] = [];
  let seq = 0;

  const segs = buildCurrentTimelineSegments(baseEntries);

  for (const r of currentCutRanges) {
    const adjStart = slideShiftSec !== 0 ? Math.max(origIntro, round3(r.startSec - slideShiftSec)) : r.startSec;
    const adjEnd = slideShiftSec !== 0 ? Math.max(adjStart, round3(r.endSec - slideShiftSec)) : r.endSec;
    if (adjEnd <= adjStart + 0.05) continue;

    for (const seg of segs) {
      const ovStart = Math.max(adjStart, seg.curStart);
      const ovEnd = Math.min(adjEnd, seg.curEnd);
      if (ovEnd - ovStart < 0.05) continue;

      if (seg.kind === "orig") {
        const rawOrigStart = round3(seg.origStart + (ovStart - seg.curStart));
        const rawOrigEnd = round3(seg.origStart + (ovEnd - seg.curStart));
        const pieces = subtractExistingCuts(rawOrigStart, rawOrigEnd, [...baseEntries, ...newEntries]);
        for (const p of pieces) {
          newEntries.push({
            id: makeEditId(seq++),
            kind: "cut",
            origStartSec: p.origStartSec,
            origEndSec: p.origEndSec,
            createdAt: nowIso,
          });
        }
      } else if (seg.kind === "splice" && seg.entryId) {
        const existingClipCuts = [
          ...(seg.clipCuts || []),
          ...newEntries
            .filter((e) => e.kind === "clip-cut" && e.parentEditId === seg.entryId)
            .map((e) => ({ clipStartSec: Number(e.clipStartSec), clipEndSec: Number(e.clipEndSec) })),
        ].sort((a, b) => a.clipStartSec - b.clipStartSec);
        const clipStartSec = mapCurOffsetToClipSec(round3(ovStart - seg.curStart), seg.clipCuts || []);
        const clipEndSec = Math.min(
          Number(seg.rawDeltaSec || 99999),
          mapCurOffsetToClipSec(round3(ovEnd - seg.curStart), seg.clipCuts || [])
        );
        if (clipEndSec - clipStartSec >= 0.05) {
          // Subtract any already-recorded clip cuts (in case multiple overlapping ranges were submitted)
          let clipPieces: Array<{ s: number; e: number }> = [{ s: clipStartSec, e: clipEndSec }];
          for (const cc of existingClipCuts) {
            const nextP: Array<{ s: number; e: number }> = [];
            for (const p of clipPieces) {
              if (cc.clipEndSec <= p.s || cc.clipStartSec >= p.e) {
                nextP.push(p);
              } else {
                if (cc.clipStartSec > p.s) nextP.push({ s: p.s, e: round3(cc.clipStartSec) });
                if (cc.clipEndSec < p.e) nextP.push({ s: round3(cc.clipEndSec), e: p.e });
              }
            }
            clipPieces = nextP;
          }
          for (const cp of clipPieces) {
            if (cp.e - cp.s >= 0.05) {
              newEntries.push({
                id: makeEditId(seq++),
                kind: "clip-cut",
                parentEditId: seg.entryId,
                clipStartSec: cp.s,
                clipEndSec: cp.e,
                createdAt: nowIso,
              });
            }
          }
        }
      }
    }
  }

  const updated: VideoEditHistoryFile = {
    version: 1,
    originalDurationSec: existing.originalDurationSec || round3(originalDurationSec),
    ...(existing.origBakedIntroSec !== undefined ? { origBakedIntroSec: existing.origBakedIntroSec } : {}),
    entries: [...baseEntries, ...newEntries],
  };
  writeVideoEditHistory(sDir, updated);
  return updated;
}

function appendSpliceEntryToHistory(
  sDir: string,
  kind: "extend" | "insert",
  originalDurationSec: number,
  currentAtSec: number,
  actualDeltaSec: number,
  extraFields: Partial<VideoEditHistoryEntry>,
  slideInfo?: { origBakedIntroSec?: number; currentBakedIntroSec?: number }
): VideoEditHistoryFile {
  const { existing, origIntro, slideShiftSec } = loadOrInitHistory(sDir, originalDurationSec, slideInfo);
  const adjAtSec = slideShiftSec !== 0 ? Math.max(origIntro, round3(currentAtSec - slideShiftSec)) : currentAtSec;
  const origAtSec = mapCurrentSecToOrigSec(adjAtSec, existing.entries);

  const entry: VideoEditHistoryEntry = {
    id: makeEditId(0),
    kind,
    origAtSec,
    deltaSec: round3(actualDeltaSec),
    ...extraFields,
    createdAt: new Date().toISOString(),
  };

  const updated: VideoEditHistoryFile = {
    version: 1,
    originalDurationSec: existing.originalDurationSec || round3(originalDurationSec),
    ...(existing.origBakedIntroSec !== undefined ? { origBakedIntroSec: existing.origBakedIntroSec } : {}),
    entries: [...existing.entries, entry],
  };
  writeVideoEditHistory(sDir, updated);
  return updated;
}

export function appendExtendEntryToHistory(
  sDir: string,
  originalDurationSec: number,
  currentAtSec: number,
  actualDeltaSec: number,
  slideInfo?: { origBakedIntroSec?: number; currentBakedIntroSec?: number }
): VideoEditHistoryFile {
  return appendSpliceEntryToHistory(sDir, "extend", originalDurationSec, currentAtSec, actualDeltaSec, {}, slideInfo);
}

export function appendInsertEntryToHistory(
  sDir: string,
  originalDurationSec: number,
  currentAtSec: number,
  actualDeltaSec: number,
  insertMeta: {
    sourceSlug: string;
    srcStartSec: number;
    srcEndSec: number;
    useBodyOnly: boolean;
    includeNarration: boolean;
    includeBlurs: boolean;
  },
  slideInfo?: { origBakedIntroSec?: number; currentBakedIntroSec?: number }
): VideoEditHistoryFile {
  return appendSpliceEntryToHistory(
    sDir,
    "insert",
    originalDurationSec,
    currentAtSec,
    actualDeltaSec,
    {
      sourceSlug: insertMeta.sourceSlug,
      srcStartSec: round3(insertMeta.srcStartSec),
      srcEndSec: round3(insertMeta.srcEndSec),
      useBodyOnly: insertMeta.useBodyOnly,
      includeNarration: insertMeta.includeNarration,
      includeBlurs: insertMeta.includeBlurs,
    },
    slideInfo
  );
}

export function buildVideoEditHistoryViews(
  entries: VideoEditHistoryEntry[],
  slideShiftSec: number = 0
): VideoEditHistoryItemView[] {
  const segs = buildCurrentTimelineSegments(entries);
  const spliceSegById = new Map<string, CurrentTimelineSegment>();
  for (const s of segs) {
    if (s.kind === "splice" && s.entryId) {
      spliceSegById.set(s.entryId, s);
    }
  }

  return entries.map((e) => {
    if (e.kind === "clip-cut") {
      const parentSeg = e.parentEditId ? spliceSegById.get(e.parentEditId) : undefined;
      const parent = entries.find((x) => x.id === e.parentEditId);
      const origAnchor = Number(parent?.origAtSec || 0);
      const shift = origAnchor >= 0.5 && Math.abs(slideShiftSec) > 0.05 ? slideShiftSec : 0;
      const clipStart = Number(e.clipStartSec || 0);
      const curOffset = parentSeg
        ? mapClipSecToCurOffset(clipStart, parentSeg.clipCuts || [])
        : 0;
      const baseSplice = parentSeg ? parentSeg.curStart : mapOrigSecToCurrentSec(origAnchor, entries);
      return {
        ...e,
        sourceSlug: parent?.sourceSlug,
        currentSpliceSec: Math.max(0, round3(baseSplice + curOffset + shift)),
        durationSec: Math.max(0, round3(Number(e.clipEndSec || 0) - clipStart)),
      };
    }

    if (e.kind === "extend" || e.kind === "insert") {
      const seg = spliceSegById.get(e.id);
      const origAnchor = Number(e.origAtSec || 0);
      const shift = origAnchor >= 0.5 && Math.abs(slideShiftSec) > 0.05 ? slideShiftSec : 0;
      const rawDur = Math.max(0, round3(Number(e.deltaSec || 0)));
      const effDur = seg ? Math.max(0, round3(seg.curEnd - seg.curStart)) : rawDur;
      const curSplice = seg ? seg.curStart : mapOrigSecToCurrentSec(origAnchor, entries);
      return {
        ...e,
        currentSpliceSec: Math.max(0, round3(curSplice + shift)),
        durationSec: rawDur,
        effectiveDurationSec: effDur,
      };
    }

    const origAnchor = Number(e.origStartSec || 0);
    const durationSec = Math.max(0, round3(Number(e.origEndSec || 0) - Number(e.origStartSec || 0)));
    const shift = origAnchor >= 0.5 && Math.abs(slideShiftSec) > 0.05 ? slideShiftSec : 0;
    return {
      ...e,
      currentSpliceSec: Math.max(0, round3(mapOrigSecToCurrentSec(origAnchor, entries) + shift)),
      durationSec,
    };
  });
}
