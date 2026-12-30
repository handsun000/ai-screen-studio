import * as fs from "fs";
import * as path from "path";
import { spawn, spawnSync, type ChildProcess } from "child_process";
import { getNarration, saveNarrationFile } from "./narrationService";
import { ensureSiteBrandForScenario } from "./siteBrandService";
import {
  bakeOpeningSlideIntoRecording,
  buildCoverSlideHtmlDocument,
  buildSlideHtmlDocument,
  encodeSlidePngToMp4Async,
  ensureRenderedBaseVideo,
  ensureSyncedPureBody,
  fastApplyNarrationToRenderedMp4,
  renderSlideHtmlToPng,
  resolveCoverSlideCopy,
  type RenderedBaseMeta,
} from "./slideVideoComposer";
import { videoTimeMsToCompTimeMs } from "../components/FrameMapper";
import { linkOrCopyFileSafe, replaceFileSafeWithNewInode } from "./storageOptimizerService";
import {
  VIDEO_EDITS_FILENAME,
  VIDEO_EDITS_UNDO_FILENAME,
  type VideoEditHistoryItemView,
  appendCutEntriesToHistory,
  appendExtendEntryToHistory,
  appendInsertEntryToHistory,
  buildVideoEditHistoryViews,
  deleteVideoEditHistory,
  getClipCutsForParent,
  mapCurrentSecToOrigSec,
  mapOrigSecToCurrentSec,
  readVideoEditHistory,
  writeVideoEditHistory,
} from "./videoEditHistory";
import type { IntroTocConfig, IntroTocItem } from "../types";

const ROOT_DIR = path.resolve(__dirname, "..", "..");
const DATA_DIR = path.join(ROOT_DIR, "data");
const PUBLIC_DIR = path.join(ROOT_DIR, "public");

function runCommandAsync(
  command: string,
  args: string[],
  options: {
    cwd?: string;
    timeoutMs?: number;
    onStdoutChunk?: (chunk: string) => void;
    onSpawn?: (child: ChildProcess | null) => void;
  } = {}
): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd || ROOT_DIR,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    options.onSpawn?.(child);
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timer: NodeJS.Timeout | null = null;
    if (options.timeoutMs && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        options.onSpawn?.(null);
        try {
          child.kill();
        } catch {}
        resolve({ status: -1, stdout, stderr: `${stderr}\nCommand timed out after ${options.timeoutMs}ms`.trim() });
      }, options.timeoutMs);
    }
    child.stdout?.on("data", (d) => {
      const s = d.toString();
      stdout += s;
      options.onStdoutChunk?.(s);
    });
    child.stderr?.on("data", (d) => {
      stderr += d.toString();
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      options.onSpawn?.(null);
      if (timer) clearTimeout(timer);
      resolve({ status: -1, stdout, stderr: err.message });
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      options.onSpawn?.(null);
      if (timer) clearTimeout(timer);
      resolve({ status: code ?? 1, stdout, stderr });
    });
  });
}

export interface VideoEditStatus {
  hasOriginalBackup: boolean;
  hasUndoBackup: boolean;
  durationSec: number;
  originalDurationSec?: number;
  edits?: VideoEditHistoryItemView[];
}

export interface VideoCutResult {
  success: boolean;
  oldDurationSec: number;
  newDurationSec: number;
  cutDurationSec: number;
  extendDurationSec?: number;
  renderedVideoUpdated?: boolean;
  renderInvalidateReason?: string;
  zoomJumpDetected?: boolean;
  editStatus: VideoEditStatus;
  moments?: any;
  editPlan?: any;
  narration?: any;
}

export interface InsertableSourceInfo {
  slug: string;
  hasVideo: boolean;
  hasBodyVideo: boolean;
  fullDurationSec: number;
  bodyDurationSec: number;
  bakedIntroSec: number;
  nonIntroCueCount: number;
  blurCount: number;
}

export interface InsertVideoClipOptions {
  atSec: number;
  sourceSlug: string;
  srcStartSec?: number;
  srcEndSec?: number;
  useBodyOnly?: boolean;
  includeNarration?: boolean;
  includeBlurs?: boolean;
  skipHistoryAndBackup?: boolean;
}

export interface VideoMergeResult {
  success: boolean;
  outputSlug: string;
  mergedSlugs: string[];
  totalDurationSec: number;
  fileSizeBytes: number;
  videoUrl: string;
  downloadUrl: string;
  usedFastCopy: boolean;
}

export interface ActiveMergeJobState {
  outputSlug: string;
  slugs: string[];
  mergeMode?: "single" | "chapters";
  status: "running" | "completed" | "stopped" | "failed";
  percent: number;
  stage: string;
  startTime: number;
  endTime?: number;
  error?: string;
  logs?: string[];
  outputSizeBytes?: number;
}

function appendMergeJobLog(job: ActiveMergeJobState | null, percent: number, stage: string): void {
  if (!job || !stage) return;
  const cleanStage = String(stage).trim();
  if (!cleanStage) return;
  if (!Array.isArray(job.logs)) job.logs = [];
  const line = `[${Math.max(0, Math.min(100, Math.round(percent)))}%] ${cleanStage}`;
  if (job.logs[job.logs.length - 1] === line) return;
  job.logs.push(line);
  if (job.logs.length > 200) {
    job.logs.splice(0, job.logs.length - 200);
  }
}

let activeMergeChild: ChildProcess | null = null;
let activeMergeCancelled = false;
let activeMergeJob: ActiveMergeJobState | null = null;

function killChildProcessTree(child: ChildProcess | null) {
  if (!child) return;
  try {
    if (process.platform === "win32" && child.pid) {
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
    }
  } catch {}
  try {
    child.kill("SIGKILL");
  } catch {}
}

export function getActiveMergeStatus(): ActiveMergeJobState | null {
  if (!activeMergeJob) return null;
  return {
    ...activeMergeJob,
    slugs: Array.isArray(activeMergeJob.slugs) ? [...activeMergeJob.slugs] : [],
    logs: Array.isArray(activeMergeJob.logs) ? [...activeMergeJob.logs] : [],
  };
}

export function stopActiveMerge(): { stopped: boolean; state: ActiveMergeJobState | null } {
  if (!activeMergeJob || activeMergeJob.status !== "running") {
    return { stopped: false, state: getActiveMergeStatus() };
  }
  activeMergeCancelled = true;
  activeMergeJob.status = "stopped";
  activeMergeJob.stage = "사용자에 의해 영상 병합이 중지되었습니다.";
  activeMergeJob.endTime = Date.now();
  appendMergeJobLog(activeMergeJob, activeMergeJob.percent, activeMergeJob.stage);
  const child = activeMergeChild;
  activeMergeChild = null;
  killChildProcessTree(child);
  return { stopped: true, state: getActiveMergeStatus() };
}

function throwIfMergeCancelled() {
  if (activeMergeCancelled) {
    throw new Error("사용자에 의해 영상 병합이 중지되었습니다.");
  }
}

function extractFfmpegProgressRatio(chunk: string, expectedOutMs: number): number | null {
  const matches = chunk.match(/out_time_us=(\d+)|out_time_ms=(\d+)/g);
  if (!matches || matches.length === 0) return null;
  const last = matches[matches.length - 1];
  const m = last.match(/out_time_us=(\d+)|out_time_ms=(\d+)/);
  if (!m) return null;
  const rawUs = Number(m[1] || m[2] || 0);
  const curMs = rawUs / 1000;
  const safeExpectedMs = Math.max(1000, expectedOutMs);
  return Math.max(0, Math.min(1, curMs / safeExpectedMs));
}

function probeVideoDurationSec(mp4Path: string): number {
  if (!fs.existsSync(mp4Path)) return 0;
  try {
    const res = spawnSync(
      "ffprobe",
      [
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "format=duration",
        "-of",
        "default=noprint_wrappers=1:nokey=1",
        mp4Path,
      ],
      { encoding: "utf-8", windowsHide: true }
    );
    if (res.status === 0 && res.stdout) {
      const val = parseFloat(res.stdout.trim());
      if (Number.isFinite(val) && val > 0) {
        return Number(val.toFixed(3));
      }
    }
  } catch {}
  return 0;
}

export function getVideoEditStatus(slug: string): VideoEditStatus {
  const sDir = path.join(DATA_DIR, slug);
  const mp4Path = path.join(sDir, "recording.mp4");
  const origMp4Path = path.join(sDir, "recording.orig.mp4");
  const undoMp4Path = path.join(sDir, "recording.undo.mp4");

  const hasOriginalBackup = fs.existsSync(origMp4Path);
  const hasUndoBackup = fs.existsSync(undoMp4Path);
  const durationSec = probeVideoDurationSec(mp4Path);
  const originalDurationSec = hasOriginalBackup ? probeVideoDurationSec(origMp4Path) : undefined;
  const history = readVideoEditHistory(sDir);
  let slideShiftSec = 0;
  if (history && history.entries.length > 0) {
    try {
      const curNar = getNarration(slug);
      const origNarPath = path.join(sDir, "narration.orig.json");
      const origNar = fs.existsSync(origNarPath) ? JSON.parse(fs.readFileSync(origNarPath, "utf-8")) : null;
      const origIntroSec = Number(
        history.origBakedIntroSec ?? ((origNar?.introBakedIntoVideo ? Number(origNar?.bakedIntroDurationMs || 0) : 0) / 1000)
      );
      const curIntroSec = curNar?.introBakedIntoVideo ? Number(curNar?.bakedIntroDurationMs || 0) / 1000 : origIntroSec;
      if (Math.abs(curIntroSec - origIntroSec) > 0.05) {
        slideShiftSec = Number((curIntroSec - origIntroSec).toFixed(3));
      }
    } catch {}
  }

  return {
    hasOriginalBackup,
    hasUndoBackup,
    durationSec,
    originalDurationSec,
    edits: history ? buildVideoEditHistoryViews(history.entries, slideShiftSec) : [],
  };
}

function backupFilesBeforeEdit(sDir: string, slug: string) {
  const files = ["recording.mp4", "moments.json", "edit-plan.json", "narration.json", "rendered.base.mp4", "rendered.base.json"];
  const outputMp4 = path.join(ROOT_DIR, "output", `${slug}.mp4`);

  const copyBackupFile = (src: string, dst: string) => {
    if (!fs.existsSync(src)) return;
    if (src.endsWith(".mp4")) {
      linkOrCopyFileSafe(src, dst);
      return;
    }
    try {
      if (fs.existsSync(dst)) fs.unlinkSync(dst);
    } catch {}
    fs.copyFileSync(src, dst);
  };

  // 1) Save untouched original backup (.orig) on very first edit
  const origMp4 = path.join(sDir, "recording.orig.mp4");
  if (!fs.existsSync(origMp4) && fs.existsSync(path.join(sDir, "recording.mp4"))) {
    for (const f of files) {
      const src = path.join(sDir, f);
      const ext = path.extname(f);
      const base = path.basename(f, ext);
      const dst = path.join(sDir, `${base}.orig${ext}`);
      copyBackupFile(src, dst);
    }
    copyBackupFile(outputMp4, path.join(sDir, "rendered.orig.mp4"));
  }

  // 2) Save single-step undo backup (.undo) before every edit
  for (const f of files) {
    const src = path.join(sDir, f);
    const ext = path.extname(f);
    const base = path.basename(f, ext);
    const dst = path.join(sDir, `${base}.undo${ext}`);
    if (fs.existsSync(src)) {
      copyBackupFile(src, dst);
    } else if (fs.existsSync(dst)) {
      try {
        fs.unlinkSync(dst);
      } catch {}
    }
  }
  const undoOutDst = path.join(sDir, "rendered.undo.mp4");
  if (fs.existsSync(outputMp4)) {
    copyBackupFile(outputMp4, undoOutDst);
  } else if (fs.existsSync(undoOutDst)) {
    try {
      fs.unlinkSync(undoOutDst);
    } catch {}
  }
  const editsSrc = path.join(sDir, VIDEO_EDITS_FILENAME);
  const editsUndoDst = path.join(sDir, VIDEO_EDITS_UNDO_FILENAME);
  if (fs.existsSync(editsSrc)) {
    copyBackupFile(editsSrc, editsUndoDst);
  } else if (fs.existsSync(editsUndoDst)) {
    try {
      fs.unlinkSync(editsUndoDst);
    } catch {}
  }
}

function syncPublicRecordingCopy(slug: string, mp4Path: string) {
  try {
    const pubVideosDir = path.join(PUBLIC_DIR, "videos");
    fs.mkdirSync(pubVideosDir, { recursive: true });
    linkOrCopyFileSafe(mp4Path, path.join(pubVideosDir, `${slug}.mp4`));
  } catch {}
}

/**
 * Safely replaces targetPath with tmpPath on Windows without failing with EPERM/EBUSY
 * when the browser <video> element or an HTTP Range stream holds a read handle on targetPath,
 * while detaching any existing hardlink inode first.
 */
function replaceFileSafeWindows(tmpPath: string, targetPath: string) {
  replaceFileSafeWithNewInode(tmpPath, targetPath);
}

async function runFfmpegWithProgress(
  ffmpegArgs: string[],
  expectedOutMs: number,
  progressLabel: string,
  errorLabel: string,
  tmpOut: string,
  onProgress?: (percent: number, stage: string) => void
) {
  const ffProgArgs = [
    ffmpegArgs[0],
    ffmpegArgs[1],
    ffmpegArgs[2],
    "-progress",
    "pipe:1",
    "-nostats",
    ...ffmpegArgs.slice(3),
  ];
  let lastReportedPct = 18;
  const ffRes = await runCommandAsync("ffmpeg", ffProgArgs, {
    onStdoutChunk: (chunk) => {
      const ratio = extractFfmpegProgressRatio(chunk, expectedOutMs);
      if (ratio !== null) {
        const pct = Math.min(72, Math.max(20, Math.round(18 + ratio * 54)));
        if (pct >= lastReportedPct + 4) {
          lastReportedPct = pct;
          onProgress?.(
            pct,
            `${progressLabel} (${Math.min(100, Math.round(ratio * 100))}%)`
          );
        }
      }
    },
  });
  if (ffRes.status !== 0 || !fs.existsSync(tmpOut)) {
    throw new Error(`${errorLabel}: ${ffRes.stderr || "알 수 없는 오류"}`);
  }
}

export interface CutRange {
  startSec: number;
  endSec: number;
}

type RippleEditOp =
  | { mode: "cut"; startSec: number; endSec: number }
  | { mode: "cuts"; ranges: CutRange[] }
  | { mode: "extend"; atSec: number; deltaSec: number };

function normalizeCutRangesInternal(
  rawRanges: CutRange[],
  totalDurSec: number,
  options?: { minSegmentSec?: number; mergeGapSec?: number }
): CutRange[] {
  const minSeg = options?.minSegmentSec ?? 0.2;
  const mergeGap = options?.mergeGapSec ?? 0.08;
  const valid = (rawRanges || [])
    .map((r) => {
      const s = Math.max(0, Math.min(totalDurSec, Number(Number(r?.startSec || 0).toFixed(3))));
      const e = Math.max(0, Math.min(totalDurSec, Number(Number(r?.endSec || 0).toFixed(3))));
      return { startSec: s, endSec: e };
    })
    .filter((r) => Number.isFinite(r.startSec) && Number.isFinite(r.endSec) && r.endSec - r.startSec >= minSeg)
    .sort((a, b) => a.startSec - b.startSec);

  const merged: CutRange[] = [];
  for (const r of valid) {
    const last = merged[merged.length - 1];
    if (last && r.startSec <= last.endSec + mergeGap) {
      last.endSec = Number(Math.max(last.endSec, r.endSec).toFixed(3));
    } else {
      merged.push({ ...r });
    }
  }
  return merged;
}

function getCutRangesFromOp(op: RippleEditOp): CutRange[] {
  if (op.mode === "cut") return [{ startSec: op.startSec, endSec: op.endSec }];
  if (op.mode === "cuts") return op.ranges;
  return [];
}

function remapMsAcrossCutRanges(
  rawMs: number,
  ranges: CutRange[],
  newDurMs: number
): { kept: boolean; ms: number } {
  let removedBeforeMs = 0;
  for (const r of ranges) {
    const startMs = Math.round(r.startSec * 1000);
    const endMs = Math.round(r.endSec * 1000);
    if (rawMs <= startMs) {
      break;
    }
    if (rawMs < endMs) {
      return {
        kept: false,
        ms: Math.min(newDurMs, Math.max(0, startMs - removedBeforeMs)),
      };
    }
    removedBeforeMs += Math.max(0, endMs - startMs);
  }
  return {
    kept: true,
    ms: Math.min(newDurMs, Math.max(0, rawMs - removedBeforeMs)),
  };
}

function shiftKeyframesForEdit(keyframes: any[] | undefined, op: RippleEditOp, newDurMs: number): any[] | undefined {
  if (!Array.isArray(keyframes) || keyframes.length === 0) return keyframes;
  const cutRanges = getCutRangesFromOp(op);
  if (cutRanges.length > 0) {
    const out: any[] = [];
    for (const kf of keyframes) {
      const mapped = remapMsAcrossCutRanges(Number(kf?.ms ?? 0), cutRanges, newDurMs);
      if (mapped.kept) {
        out.push({ ...kf, ms: mapped.ms });
      }
    }
    return out;
  }
  if (op.mode === "extend") {
    const atMs = Math.round(op.atSec * 1000);
    const deltaMs = Math.round(op.deltaSec * 1000);
    return keyframes.map((kf) => {
      const ms = Number(kf?.ms ?? 0);
      return ms > atMs ? { ...kf, ms: Math.min(newDurMs, ms + deltaMs) } : { ...kf };
    });
  }
  return keyframes;
}

function rippleShiftBlurRegions(blurRegions: any[], op: RippleEditOp, newDurSec: number): any[] {
  if (!Array.isArray(blurRegions) || blurRegions.length === 0) return [];
  const newDurMs = Math.round(newDurSec * 1000);
  const cutRanges = getCutRangesFromOp(op);

  if (cutRanges.length > 0) {
    const totalCutSec = cutRanges.reduce((acc, r) => acc + Math.max(0, r.endSec - r.startSec), 0);
    const out: any[] = [];

    for (const r of blurRegions) {
      const usesMs = r?.startMs != null || r?.endMs != null;
      const s = usesMs ? (r.startMs != null && r.startMs > 0 ? Number(r.startMs) / 1000 : 0) : Number(r?.startSec ?? 0);
      const e = usesMs
        ? r.endMs != null && r.endMs > 0
          ? Number(r.endMs) / 1000
          : newDurSec + totalCutSec
        : Number(r?.endSec ?? newDurSec + totalCutSec);

      const shiftedKfs = shiftKeyframesForEdit(r?.keyframes, op, newDurMs);
      let overlapTotal = 0;
      for (const cr of cutRanges) {
        overlapTotal += Math.max(0, Math.min(cr.endSec, e) - Math.max(cr.startSec, s));
      }
      const span = Math.max(0.1, e - s);
      if (overlapTotal / span >= 0.85) continue;

      const mappedS = remapMsAcrossCutRanges(Math.round(s * 1000), cutRanges, newDurMs);
      const mappedE = remapMsAcrossCutRanges(Math.round(e * 1000), cutRanges, newDurMs);
      const newS = Number((mappedS.ms / 1000).toFixed(2));
      const newE = Number((mappedE.ms / 1000).toFixed(2));

      if (newE > newS + 0.05) {
        const next: any = { ...r };
        if (shiftedKfs) next.keyframes = shiftedKfs;
        if (usesMs) {
          if (r.startMs != null && r.startMs > 0) next.startMs = Math.round(Math.max(0, mappedS.ms));
          if (r.endMs != null && r.endMs > 0) {
            next.endMs = Math.max(Math.min(newDurMs, Math.round(mappedE.ms)), (next.startMs || 0) + 100);
          } else {
            delete next.endMs;
          }
        } else {
          next.startSec = Math.max(0, newS);
          next.endSec = Math.min(newDurSec, Math.max(0, newE));
        }
        out.push(next);
      }
    }
    return out;
  }

  if (op.mode !== "extend") {
    return blurRegions;
  }

  const out: any[] = [];
  for (const r of blurRegions) {
    const usesMs = r?.startMs != null || r?.endMs != null;
    const s = usesMs ? (r.startMs != null && r.startMs > 0 ? Number(r.startMs) / 1000 : 0) : Number(r?.startSec ?? 0);
    const e = usesMs
      ? r.endMs != null && r.endMs > 0
        ? Number(r.endMs) / 1000
        : newDurSec
      : Number(r?.endSec ?? newDurSec);
    const shiftedKfs = shiftKeyframesForEdit(r?.keyframes, op, newDurMs);

    const next: any = { ...r };
    if (shiftedKfs) next.keyframes = shiftedKfs;
    if (e < op.atSec) {
      out.push(next);
    } else if (s > op.atSec) {
      if (usesMs) {
        if (r.startMs != null && r.startMs > 0) next.startMs = Math.round(Math.min(newDurSec, s + op.deltaSec) * 1000);
        if (r.endMs != null && r.endMs > 0) next.endMs = Math.round(Math.min(newDurSec, e + op.deltaSec) * 1000);
      } else {
        next.startSec = Number(Math.min(newDurSec, s + op.deltaSec).toFixed(2));
        next.endSec = Number(Math.min(newDurSec, e + op.deltaSec).toFixed(2));
      }
      out.push(next);
    } else {
      if (usesMs) {
        if (r.endMs != null && r.endMs > 0) next.endMs = Math.round(Math.min(newDurSec, e + op.deltaSec) * 1000);
      } else {
        next.endSec = Number(Math.min(newDurSec, e + op.deltaSec).toFixed(2));
      }
      out.push(next);
    }
  }
  return out;
}

function buildFfmpegCutOrExtendArgs(
  srcMp4Path: string,
  outMp4Path: string,
  totalDurSec: number,
  editOp: RippleEditOp
): string[] {
  const srcMeta = probeClipMeta(srcMp4Path);
  const targetFps = parseFrameRateNum(srcMeta.rFrameRate) >= 50 ? 60 : 30;
  const targetPixFmt = srcMeta.pixFmt === "yuvj420p" ? "yuvj420p" : "yuv420p";
  const sampleRate = srcMeta.sampleRate || 48000;

  const cutRanges = getCutRangesFromOp(editOp);
  if (cutRanges.length > 0) {
    const keepSegments: CutRange[] = [];
    let cursor = 0;
    for (const r of cutRanges) {
      if (r.startSec - cursor > 0.08) {
        keepSegments.push({ startSec: Number(cursor.toFixed(3)), endSec: Number(r.startSec.toFixed(3)) });
      }
      cursor = Math.max(cursor, r.endSec);
    }
    if (totalDurSec - cursor > 0.08) {
      keepSegments.push({ startSec: Number(cursor.toFixed(3)), endSec: Number(totalDurSec.toFixed(3)) });
    }

    if (keepSegments.length === 1) {
      const seg = keepSegments[0];
      if (seg.startSec > 0.08 && seg.endSec >= totalDurSec - 0.08) {
        return [
          "-y",
          "-v",
          "error",
          "-fflags",
          "+genpts",
          "-ss",
          seg.startSec.toFixed(3),
          "-i",
          srcMp4Path,
          "-vf",
          `fps=${targetFps},setpts=PTS-STARTPTS`,
          "-c:v",
          "libx264",
          "-preset",
          "veryfast",
          "-crf",
          "18",
          "-pix_fmt",
          targetPixFmt,
          "-g",
          String(targetFps),
          ...(srcMeta.hasAudio
            ? ["-af", `asetpts=PTS-STARTPTS,aresample=${sampleRate}:async=1`, "-c:a", "aac", "-b:a", "192k"]
            : ["-an"]),
          "-movflags",
          "+faststart",
          outMp4Path,
        ];
      }
      if (seg.startSec <= 0.08 && seg.endSec < totalDurSec - 0.08) {
        return [
          "-y",
          "-v",
          "error",
          "-fflags",
          "+genpts",
          "-i",
          srcMp4Path,
          "-t",
          seg.endSec.toFixed(3),
          "-vf",
          `fps=${targetFps},setpts=PTS-STARTPTS`,
          "-c:v",
          "libx264",
          "-preset",
          "veryfast",
          "-crf",
          "18",
          "-pix_fmt",
          targetPixFmt,
          "-g",
          String(targetFps),
          ...(srcMeta.hasAudio
            ? ["-af", `asetpts=PTS-STARTPTS,aresample=${sampleRate}:async=1`, "-c:a", "aac", "-b:a", "192k"]
            : ["-an"]),
          "-movflags",
          "+faststart",
          outMp4Path,
        ];
      }
    }

    // Per-segment input seeking avoids FFmpeg single-input trim/concat dropping frames
    // on merged MPEG-TS FastCopy MP4s with PTS jumps or non-zero start_time.
    const inputArgs: string[] = [];
    const filterParts: string[] = [];
    const concatInputs: string[] = [];
    keepSegments.forEach((seg, idx) => {
      const segDur = Math.max(0.08, seg.endSec - seg.startSec);
      inputArgs.push(
        "-fflags",
        "+genpts",
        "-ss",
        seg.startSec.toFixed(3),
        "-t",
        segDur.toFixed(3),
        "-i",
        srcMp4Path
      );
      filterParts.push(`[${idx}:v]fps=${targetFps},setpts=PTS-STARTPTS[v${idx}]`);
      if (srcMeta.hasAudio) {
        filterParts.push(
          `[${idx}:a]asetpts=PTS-STARTPTS,aresample=${sampleRate}:async=1[a${idx}]`
        );
        concatInputs.push(`[v${idx}][a${idx}]`);
      } else {
        concatInputs.push(`[v${idx}]`);
      }
    });

    if (keepSegments.length === 1) {
      filterParts.push(`[v0]null[outv]`);
      if (srcMeta.hasAudio) filterParts.push(`[a0]anull[outa]`);
    } else if (srcMeta.hasAudio) {
      filterParts.push(
        `${concatInputs.join("")}concat=n=${keepSegments.length}:v=1:a=1[outv][outa]`
      );
    } else {
      filterParts.push(`${concatInputs.join("")}concat=n=${keepSegments.length}:v=1:a=0[outv]`);
    }

    const filterComplex = filterParts.join(";");
    return [
      "-y",
      "-v",
      "error",
      ...inputArgs,
      "-filter_complex",
      filterComplex,
      "-map",
      "[outv]",
      ...(srcMeta.hasAudio ? ["-map", "[outa]", "-c:a", "aac", "-b:a", "192k"] : []),
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-crf",
      "18",
      "-pix_fmt",
      targetPixFmt,
      "-g",
      String(targetFps),
      "-movflags",
      "+faststart",
      outMp4Path,
    ];
  }

  if (editOp.mode !== "extend") {
    throw new Error("유효하지 않은 구간 편집 작업입니다.");
  }

  const atSec = editOp.atSec;
  const durStr = editOp.deltaSec.toFixed(3);
  const atStr = atSec.toFixed(3);
  const channelLayout = srcMeta.channels === 1 ? "mono" : "stereo";

  let filterComplex = "";
  if (atSec <= 0.08) {
    filterComplex = srcMeta.hasAudio
      ? `[0:v]tpad=start_mode=clone:start_duration=${durStr},fps=${targetFps}[outv];anullsrc=channel_layout=${channelLayout}:sample_rate=${sampleRate},atrim=duration=${durStr},asetpts=PTS-STARTPTS[asil];[asil][0:a]concat=n=2:v=0:a=1[outa]`
      : `[0:v]tpad=start_mode=clone:start_duration=${durStr},fps=${targetFps}[outv]`;
  } else if (atSec >= totalDurSec - 0.08) {
    filterComplex = srcMeta.hasAudio
      ? `[0:v]tpad=stop_mode=clone:stop_duration=${durStr},fps=${targetFps}[outv];[0:a]apad=pad_dur=${durStr}[outa]`
      : `[0:v]tpad=stop_mode=clone:stop_duration=${durStr},fps=${targetFps}[outv]`;
  } else {
    filterComplex = srcMeta.hasAudio
      ? `[0:v]split=2[vh0][vh1];[vh0]trim=start=0:end=${atStr},setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop_duration=${durStr}[v0];[vh1]trim=start=${atStr},setpts=PTS-STARTPTS[v1];[v0][v1]concat=n=2:v=1:a=0,fps=${targetFps}[outv];[0:a]asplit=2[ah0][ah1];[ah0]atrim=start=0:end=${atStr},asetpts=PTS-STARTPTS[a0];anullsrc=channel_layout=${channelLayout}:sample_rate=${sampleRate},atrim=duration=${durStr},asetpts=PTS-STARTPTS[asil];[ah1]atrim=start=${atStr},asetpts=PTS-STARTPTS[a1];[a0][asil][a1]concat=n=3:v=0:a=1[outa]`
      : `[0:v]split=2[vh0][vh1];[vh0]trim=start=0:end=${atStr},setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop_duration=${durStr}[v0];[vh1]trim=start=${atStr},setpts=PTS-STARTPTS[v1];[v0][v1]concat=n=2:v=1:a=0,fps=${targetFps}[outv]`;
  }

  return [
    "-y",
    "-v",
    "error",
    "-i",
    srcMp4Path,
    "-filter_complex",
    filterComplex,
    "-map",
    "[outv]",
    ...(srcMeta.hasAudio ? ["-map", "[outa]", "-c:a", "aac", "-b:a", "192k"] : ["-an"]),
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "18",
    "-pix_fmt",
    targetPixFmt,
    "-g",
    String(targetFps),
    "-movflags",
    "+faststart",
    outMp4Path,
  ];
}

function getZoomLevelAtSec(segments: any[] | undefined, fps: number, sec: number, fallbackZoom: number = 1.0): number {
  if (!Array.isArray(segments) || segments.length === 0) return fallbackZoom;
  const f = sec * fps;
  let best: any = null;
  let bestSpan = Infinity;
  for (const s of segments) {
    if (f >= Number(s.startFrame || 0) && f <= Number(s.endFrame || 0)) {
      const span = Number(s.endFrame || 0) - Number(s.startFrame || 0);
      if (span < bestSpan) {
        best = s;
        bestSpan = span;
      }
    }
  }
  return Number(best?.zoom || fallbackZoom);
}

function transformBaseMetaAfterEdit(
  prevBaseMeta: RenderedBaseMeta,
  rawOp: RippleEditOp,
  compOp: RippleEditOp,
  newBaseDurSec: number,
  nextBakedIntroMs?: number
): RenderedBaseMeta {
  const planFps = Number(prevBaseMeta.planFps || 60);
  const oldRegions = Array.isArray(prevBaseMeta.timeRegions) ? prevBaseMeta.timeRegions : [];
  const nextRegions: RenderedBaseMeta["timeRegions"] = [];

  const rawCutRanges = getCutRangesFromOp(rawOp);
  const compCutRanges = getCutRangesFromOp(compOp);

  if (rawCutRanges.length > 0 && compCutRanges.length > 0) {
    let working = oldRegions.map((r) => ({ ...r }));
    const pairCount = Math.min(rawCutRanges.length, compCutRanges.length);
    for (let i = pairCount - 1; i >= 0; i--) {
      const rOp = rawCutRanges[i];
      const cOp = compCutRanges[i];
      const rDelta = Math.max(0, Math.round(rOp.endSec * planFps) - Math.round(rOp.startSec * planFps));
      const cS = Math.round(cOp.startSec * planFps);
      const cE = Math.round(cOp.endSec * planFps);
      const sliced: RenderedBaseMeta["timeRegions"] = [];
      let cCursor = 0;

      for (const r of working) {
        if (r.compEndFrame <= cS) {
          const cSpan = Math.max(1, r.compEndFrame - r.compStartFrame);
          sliced.push({
            ...r,
            compStartFrame: cCursor,
            compEndFrame: cCursor + cSpan,
          });
          cCursor += cSpan;
          continue;
        }
        if (r.compStartFrame >= cE) {
          const cSpan = Math.max(1, r.compEndFrame - r.compStartFrame);
          sliced.push({
            videoStartFrame: Math.max(0, r.videoStartFrame - rDelta),
            videoEndFrame: Math.max(1, r.videoEndFrame - rDelta),
            compStartFrame: cCursor,
            compEndFrame: cCursor + cSpan,
            speed: r.speed,
          });
          cCursor += cSpan;
          continue;
        }
        if (r.compStartFrame >= cS && r.compEndFrame <= cE) {
          continue;
        }

        const preComp = r.compStartFrame < cS ? cS - r.compStartFrame : 0;
        const postComp = r.compEndFrame > cE ? r.compEndFrame - cE : 0;
        const keptComp = Math.max(1, preComp + postComp);
        const origRawSpan = Math.max(1, r.videoEndFrame - r.videoStartFrame);
        const origCompSpan = Math.max(1, r.compEndFrame - r.compStartFrame);
        const keptRaw =
          r.speed < 0.25
            ? Math.min(origRawSpan, keptComp)
            : Math.max(1, Math.round(origRawSpan * (keptComp / origCompSpan)));
        const newVStart = r.compStartFrame < cS ? r.videoStartFrame : Math.max(0, r.videoStartFrame - rDelta);
        sliced.push({
          videoStartFrame: newVStart,
          videoEndFrame: newVStart + keptRaw,
          compStartFrame: cCursor,
          compEndFrame: cCursor + keptComp,
          speed: Number((keptRaw / keptComp).toFixed(5)),
        });
        cCursor += keptComp;
      }
      working = sliced;
    }
    nextRegions.push(...working);
  } else if (rawOp.mode === "extend" && compOp.mode === "extend") {
    const cAt = Math.round(compOp.atSec * planFps);
    const extF = Math.max(1, Math.round(compOp.deltaSec * planFps));
    let vShift = 0;
    let cCursor = 0;
    let inserted = false;

    for (const r of oldRegions) {
      if (!inserted && r.compEndFrame <= cAt) {
        const cSpan = Math.max(1, r.compEndFrame - r.compStartFrame);
        nextRegions.push({
          ...r,
          compStartFrame: cCursor,
          compEndFrame: cCursor + cSpan,
        });
        cCursor += cSpan;
        continue;
      }
      if (!inserted && r.compStartFrame >= cAt) {
        nextRegions.push({
          videoStartFrame: r.videoStartFrame,
          videoEndFrame: r.videoStartFrame + extF,
          compStartFrame: cCursor,
          compEndFrame: cCursor + extF,
          speed: 1.0,
        });
        cCursor += extF;
        vShift += extF;
        inserted = true;
      }
      if (!inserted && r.compStartFrame < cAt && r.compEndFrame > cAt) {
        const origRawSpan = Math.max(1, r.videoEndFrame - r.videoStartFrame);
        const origCompSpan = Math.max(1, r.compEndFrame - r.compStartFrame);
        if (r.speed >= 0.5 || cAt <= r.compStartFrame + origRawSpan) {
          const newVSpan = origRawSpan + extF;
          const newCSpan = origCompSpan + extF;
          nextRegions.push({
            videoStartFrame: r.videoStartFrame,
            videoEndFrame: r.videoStartFrame + newVSpan,
            compStartFrame: cCursor,
            compEndFrame: cCursor + newCSpan,
            speed: Number((newVSpan / newCSpan).toFixed(5)),
          });
          cCursor += newCSpan;
          vShift += extF;
          inserted = true;
          continue;
        }
        const firstCompSpan = Math.max(1, cAt - r.compStartFrame);
        nextRegions.push({
          videoStartFrame: r.videoStartFrame,
          videoEndFrame: r.videoStartFrame + Math.min(origRawSpan, firstCompSpan),
          compStartFrame: cCursor,
          compEndFrame: cCursor + firstCompSpan,
          speed: Number((Math.min(origRawSpan, firstCompSpan) / firstCompSpan).toFixed(5)),
        });
        cCursor += firstCompSpan;
        const freezeVStart = r.videoEndFrame;
        nextRegions.push({
          videoStartFrame: freezeVStart,
          videoEndFrame: freezeVStart + extF,
          compStartFrame: cCursor,
          compEndFrame: cCursor + extF,
          speed: 1.0,
        });
        cCursor += extF;
        vShift += extF;
        const remCompSpan = Math.max(1, r.compEndFrame - cAt);
        nextRegions.push({
          videoStartFrame: freezeVStart + extF,
          videoEndFrame: freezeVStart + extF + 1,
          compStartFrame: cCursor,
          compEndFrame: cCursor + remCompSpan,
          speed: Number((1 / remCompSpan).toFixed(5)),
        });
        cCursor += remCompSpan;
        inserted = true;
        continue;
      }

      const cSpan = Math.max(1, r.compEndFrame - r.compStartFrame);
      nextRegions.push({
        videoStartFrame: r.videoStartFrame + vShift,
        videoEndFrame: r.videoEndFrame + vShift,
        compStartFrame: cCursor,
        compEndFrame: cCursor + cSpan,
        speed: r.speed,
      });
      cCursor += cSpan;
    }
    if (!inserted && oldRegions.length > 0) {
      const lastV = oldRegions[oldRegions.length - 1].videoEndFrame;
      nextRegions.push({
        videoStartFrame: lastV,
        videoEndFrame: lastV + extF,
        compStartFrame: cCursor,
        compEndFrame: cCursor + extF,
        speed: 1.0,
      });
    }
  }

  return {
    ...prevBaseMeta,
    bakedIntroDurationMs:
      typeof nextBakedIntroMs === "number" ? nextBakedIntroMs : prevBaseMeta.bakedIntroDurationMs,
    totalDurationFrames: Math.max(1, Math.round(newBaseDurSec * Number(prevBaseMeta.fps || 30))),
    timeRegions: nextRegions,
  };
}

async function fastPatchRenderedBaseAndOutput(params: {
  slug: string;
  sDir: string;
  prevBaseMeta: RenderedBaseMeta;
  prevEditPlan: any;
  appliedOp: RippleEditOp;
  compOp: RippleEditOp;
  baseDurSec: number;
  nextBakedIntroMs?: number;
  zoomJumpDetected: boolean;
  onProgress?: (percent: number, stage: string) => void;
}): Promise<boolean> {
  const {
    slug,
    sDir,
    prevBaseMeta,
    prevEditPlan,
    appliedOp,
    compOp,
    baseDurSec,
    nextBakedIntroMs,
    onProgress,
  } = params;

  const baseMp4Path = path.join(sDir, "rendered.base.mp4");
  const baseJsonPath = path.join(sDir, "rendered.base.json");
  const tmpBaseOut = path.join(sDir, "rendered_base_patch_tmp.mp4");

  try {
    const compCutList = getCutRangesFromOp(compOp);
    const compCutTotalSec = compCutList.reduce((acc, r) => acc + Math.max(0, r.endSec - r.startSec), 0);
    const compExpectedMs =
      compCutList.length > 0
        ? Math.max(1000, Math.round((baseDurSec - compCutTotalSec) * 1000))
        : Math.max(1000, Math.round((baseDurSec + (compOp.mode === "extend" ? compOp.deltaSec : 0)) * 1000));

    onProgress?.(82, "3/4 렌더링 베이스(줌·커서) 동시 고속 패치 중...");
    const baseFfmpegArgs = buildFfmpegCutOrExtendArgs(baseMp4Path, tmpBaseOut, baseDurSec, compOp);
    await runFfmpegWithProgress(
      baseFfmpegArgs,
      compExpectedMs,
      "3/4 렌더링 베이스 고속 패치 중...",
      "렌더링 베이스 고속 패치 실패",
      tmpBaseOut
    );

    const actualNewBaseDurSec =
      probeVideoDurationSec(tmpBaseOut) || Math.max(1, compExpectedMs / 1000);
    replaceFileSafeWindows(tmpBaseOut, baseMp4Path);

    const exactCompOp: RippleEditOp =
      compOp.mode === "extend"
        ? {
            mode: "extend",
            atSec: compOp.atSec,
            deltaSec: Math.max(0.2, Number((actualNewBaseDurSec - baseDurSec).toFixed(3))) || compOp.deltaSec,
          }
        : compOp;

    const updatedBaseMeta = transformBaseMetaAfterEdit(
      prevBaseMeta,
      appliedOp,
      exactCompOp,
      actualNewBaseDurSec,
      nextBakedIntroMs
    );
    fs.writeFileSync(baseJsonPath, JSON.stringify(updatedBaseMeta, null, 2), "utf-8");

    onProgress?.(94, "4/4 자막·TTS 음성 초고속 재조립 중...");
    const fastRes = await fastApplyNarrationToRenderedMp4(slug);
    return Boolean(fastRes?.updated);
  } catch (err) {
    console.warn("[VideoEdit] 렌더링 베이스 고속 패치 실패 -> 풀 재렌더링 폴백:", err);
    try {
      if (fs.existsSync(tmpBaseOut)) fs.unlinkSync(tmpBaseOut);
    } catch {}
    for (const stalePath of [
      path.join(ROOT_DIR, "output", `${slug}.mp4`),
      baseMp4Path,
      baseJsonPath,
    ]) {
      if (fs.existsSync(stalePath)) {
        try {
          fs.unlinkSync(stalePath);
        } catch {}
      }
    }
    return false;
  }
}

async function finalizeModifiedRecordingAndRippleSync(params: {
  slug: string;
  sDir: string;
  mp4Path: string;
  tmpOut: string;
  oldDurSec: number;
  fallbackNewDurSec: number;
  editOp: RippleEditOp;
  completeMessage: string;
  fastSyncRendered?: boolean;
  isFreshBodyRecording?: boolean;
  skipFastSyncReason?: string;
  onProgress?: (percent: number, stage: string) => void;
}): Promise<VideoCutResult> {
  const {
    slug,
    sDir,
    mp4Path,
    tmpOut,
    oldDurSec,
    fallbackNewDurSec,
    editOp,
    completeMessage,
    fastSyncRendered = true,
    isFreshBodyRecording = false,
    skipFastSyncReason,
    onProgress,
  } = params;
  const editPlanPath = path.join(sDir, "edit-plan.json");
  const baseMp4Path = path.join(sDir, "rendered.base.mp4");
  const baseJsonPath = path.join(sDir, "rendered.base.json");

  let prevEditPlan: any = null;
  let prevBlurRegions: any[] = [];
  if (fs.existsSync(editPlanPath)) {
    try {
      prevEditPlan = JSON.parse(fs.readFileSync(editPlanPath, "utf-8"));
      if (Array.isArray(prevEditPlan?.blurRegions)) {
        prevBlurRegions = prevEditPlan.blurRegions;
      }
    } catch {}
  }

  let prevBaseMeta: RenderedBaseMeta | null = null;
  if (fs.existsSync(baseJsonPath)) {
    try {
      prevBaseMeta = JSON.parse(fs.readFileSync(baseJsonPath, "utf-8"));
    } catch {}
  }

  onProgress?.(74, "3/4 편집 파일 교체 및 모멘트·줌 키프레임 재계산 중...");
  replaceFileSafeWindows(tmpOut, mp4Path);
  syncPublicRecordingCopy(slug, mp4Path);
  if (!isFreshBodyRecording) {
    try {
      fs.writeFileSync(path.join(sDir, ".body_sync_needed"), String(Date.now()), "utf-8");
    } catch {}
  }

  const bpCutCheckPath = path.join(sDir, "browse-plan.json");
  let isMergedScenario = false;
  if (fs.existsSync(bpCutCheckPath)) {
    try {
      const bpObj = JSON.parse(fs.readFileSync(bpCutCheckPath, "utf-8"));
      if (Array.isArray(bpObj?.mergedFromSlugs) && bpObj.mergedFromSlugs.length > 0) {
        isMergedScenario = true;
      }
    } catch {}
  }

  const newDurSec = probeVideoDurationSec(mp4Path) || Math.max(1, Number(fallbackNewDurSec.toFixed(3)));
  const newDurMs = Math.round(newDurSec * 1000);
  const oldDurMs = Math.round(oldDurSec * 1000);
  const actualExtendMs = Math.max(0, newDurMs - oldDurMs);
  const actualExtendSec = Number((actualExtendMs / 1000).toFixed(3));

  const appliedOp: RippleEditOp =
    editOp.mode === "extend"
      ? { mode: "extend", atSec: editOp.atSec, deltaSec: actualExtendSec || editOp.deltaSec }
      : editOp;

  const cutRanges = getCutRangesFromOp(appliedOp);
  const isCutEdit = cutRanges.length > 0;
  const totalCutDurMs = cutRanges.reduce(
    (acc, r) => acc + Math.max(0, Math.round(r.endSec * 1000) - Math.round(r.startSec * 1000)),
    0
  );
  const atMs = appliedOp.mode === "extend" ? Math.round(appliedOp.atSec * 1000) : 0;
  const deltaMs = appliedOp.mode === "extend" ? Math.max(Math.round(appliedOp.deltaSec * 1000), actualExtendMs) : 0;

  // 1) Ripple-update moments.json
  const momentsPath = path.join(sDir, "moments.json");
  let momentsData: any = null;
  if (fs.existsSync(momentsPath)) {
    try {
      momentsData = JSON.parse(fs.readFileSync(momentsPath, "utf-8"));
      if (Array.isArray(momentsData.moments)) {
        const updatedMoments: any[] = [];
        for (const m of momentsData.moments) {
          const ts = Number(m.timestamp || 0);
          if (isCutEdit) {
            const mapped = remapMsAcrossCutRanges(ts, cutRanges, newDurMs);
            if (mapped.kept) {
              updatedMoments.push({ ...m, timestamp: mapped.ms });
            }
          } else {
            updatedMoments.push({
              ...m,
              timestamp: ts > atMs ? Math.min(newDurMs, ts + deltaMs) : ts,
            });
          }
        }
        momentsData.moments = updatedMoments.map((m, idx) => ({
          ...m,
          id: idx + 1,
        }));
      }
      if (Array.isArray(momentsData.sensitiveElements)) {
        momentsData.sensitiveElements = momentsData.sensitiveElements
          .map((se: any) => {
            if (isCutEdit) {
              const s = remapMsAcrossCutRanges(Number(se.startMs || 0), cutRanges, newDurMs).ms;
              const e = remapMsAcrossCutRanges(Number(se.endMs || 0), cutRanges, newDurMs).ms;
              const kfs = Array.isArray(se.keyframes)
                ? se.keyframes.map((kf: any) => ({
                    ...kf,
                    ms: remapMsAcrossCutRanges(Number(kf.ms || 0), cutRanges, newDurMs).ms,
                  }))
                : se.keyframes;
              return { ...se, startMs: s, endMs: Math.max(s + 100, e), keyframes: kfs };
            }
            const rawS = Number(se.startMs || 0);
            const rawE = Number(se.endMs || 0);
            const kfs = Array.isArray(se.keyframes)
              ? se.keyframes.map((kf: any) => {
                  const km = Number(kf?.ms || 0);
                  return { ...kf, ms: km > atMs ? Math.min(newDurMs, km + deltaMs) : km };
                })
              : se.keyframes;
            return {
              ...se,
              startMs: rawS > atMs ? Math.min(newDurMs, rawS + deltaMs) : rawS,
              endMs: rawE > atMs ? Math.min(newDurMs, rawE + deltaMs) : rawE,
              keyframes: kfs,
            };
          })
          .filter((se: any) => Number(se.endMs) > Number(se.startMs));
      }
      for (const spanKey of ["loadingSpans", "selfHealSpans"] as const) {
        if (Array.isArray(momentsData[spanKey])) {
          momentsData[spanKey] = momentsData[spanKey]
            .map((sp: any) => {
              const rawS = Number(sp.startMs || 0);
              const rawE = Number(sp.endMs || 0);
              if (isCutEdit) {
                const s = remapMsAcrossCutRanges(rawS, cutRanges, newDurMs).ms;
                const e = remapMsAcrossCutRanges(rawE, cutRanges, newDurMs).ms;
                return { ...sp, startMs: s, endMs: e };
              }
              return {
                ...sp,
                startMs: rawS > atMs ? Math.min(newDurMs, rawS + deltaMs) : rawS,
                endMs: rawE > atMs ? Math.min(newDurMs, rawE + deltaMs) : rawE,
              };
            })
            .filter((sp: any) => Number(sp.endMs) > Number(sp.startMs) + 50);
        }
      }
      momentsData.metadata = {
        ...(momentsData.metadata || {}),
        totalDurationMs: newDurMs,
        calibratedToVideoDurationMs: newDurMs,
      };
      fs.writeFileSync(momentsPath, JSON.stringify(momentsData, null, 2), "utf-8");
    } catch (e) {
      console.warn("[VideoEdit] moments.json 업데이트 경고:", e);
    }
  }

  // 2) Rebuild edit-plan.json zoom segments & rawDurationFrames while keeping shifted blurRegions
  const existingNarration = getNarration(slug);
  await runCommandAsync("python", [path.join(ROOT_DIR, "scripts", "build-edit-plan.py"), slug, "--keep-last"], {
    cwd: ROOT_DIR,
  });

  let editPlan: any = null;
  if (fs.existsSync(editPlanPath)) {
    try {
      editPlan = JSON.parse(fs.readFileSync(editPlanPath, "utf-8"));
      const fps = Number(editPlan.fps || 60);
      const exactRawFrames = Math.max(60, Math.round(newDurSec * fps));
      editPlan.rawDurationFrames = exactRawFrames;
      editPlan.totalDurationFrames = exactRawFrames;
      if (prevBlurRegions.length > 0) {
        editPlan.blurRegions = rippleShiftBlurRegions(prevBlurRegions, appliedOp, newDurSec);
      }
      delete editPlan.timeRegions;
      fs.writeFileSync(editPlanPath, JSON.stringify(editPlan, null, 2), "utf-8");
    } catch {}
  }

  // 3) Ripple-update narration.json if present (skip when trimming a fresh pre-narration recording)
  onProgress?.(78, "4/4 대본 타임라인 및 타임워프 싱크 재정렬 중...");
  let updatedNarration: any = null;
  if (!isFreshBodyRecording && existingNarration && Array.isArray(existingNarration.cues) && existingNarration.cues.length > 0) {
    const origCues = existingNarration.cues;
    const filteredCues = isCutEdit
      ? origCues.filter((c, idx) => {
          if (origCues.length <= 1) return true;
          const vStart = Number(c.videoStartMs ?? c.startMs ?? 0);
          const nextStart =
            idx < origCues.length - 1
              ? Number(origCues[idx + 1].videoStartMs ?? origCues[idx + 1].startMs ?? vStart + 2500)
              : oldDurSec * 1000;
          const vEnd = Number(c.videoEndMs ?? Math.max(vStart + 500, nextStart));
          const span = Math.max(200, vEnd - vStart);
          const speechSpan = Math.max(
            400,
            Number(c.audioDurationMs || (Number(c.endMs) > Number(c.startMs) ? Number(c.endMs) - Number(c.startMs) : 2000))
          );
          const speechEnd = Math.min(vEnd, vStart + speechSpan);
          let overlapMs = 0;
          let speechOverlapMs = 0;
          let anchorInsideCut = false;
          for (const cr of cutRanges) {
            const cStartMs = Math.round(cr.startSec * 1000);
            const cEndMs = Math.round(cr.endSec * 1000);
            overlapMs += Math.max(0, Math.min(cEndMs, vEnd) - Math.max(cStartMs, vStart));
            speechOverlapMs += Math.max(0, Math.min(cEndMs, speechEnd) - Math.max(cStartMs, vStart));
            if (vStart >= cStartMs - 150 && vStart < cEndMs - 100) {
              anchorInsideCut = true;
            }
          }
          if (!c.isIntro && (anchorInsideCut || overlapMs / span >= 0.5 || speechOverlapMs / speechSpan >= 0.5)) {
            return false;
          }
          return true;
        })
      : origCues;

    const shiftedCues = filteredCues.map((c, idx) => {
      const vStart = Number(c.videoStartMs ?? c.startMs ?? 0);
      let newVStart = vStart;
      let nextHoldStart = c.holdStartVideoMs;
      let nextHoldEnd = c.holdEndVideoMs;
      if (isCutEdit) {
        newVStart = Math.min(Math.max(0, newDurMs - 300), remapMsAcrossCutRanges(vStart, cutRanges, newDurMs).ms);
        if (typeof nextHoldStart === "number" && typeof nextHoldEnd === "number") {
          const hs = remapMsAcrossCutRanges(nextHoldStart, cutRanges, newDurMs);
          const he = remapMsAcrossCutRanges(nextHoldEnd, cutRanges, newDurMs);
          if (hs.kept && he.kept && he.ms > hs.ms) {
            nextHoldStart = hs.ms;
            nextHoldEnd = he.ms;
          } else {
            nextHoldStart = undefined;
            nextHoldEnd = undefined;
          }
        }
      } else {
        if (!c.isIntro && vStart > atMs) {
          newVStart = Math.min(Math.max(0, newDurMs - 300), vStart + deltaMs);
        }
        if (typeof nextHoldStart === "number" && typeof nextHoldEnd === "number" && nextHoldStart > atMs) {
          nextHoldStart = Math.min(newDurMs, nextHoldStart + deltaMs);
          nextHoldEnd = Math.min(newDurMs, nextHoldEnd + deltaMs);
        }
      }
      return {
        ...c,
        id: idx + 1,
        videoStartMs: newVStart,
        startMs: newVStart,
        holdStartVideoMs: nextHoldStart,
        holdEndVideoMs: nextHoldEnd,
      };
    });

    const nextNarration = {
      ...existingNarration,
      cues: shiftedCues,
    };
    if (
      appliedOp.mode === "extend" &&
      nextNarration.introBakedIntoVideo &&
      Number(nextNarration.bakedIntroDurationMs || 0) > 0 &&
      atMs < Number(nextNarration.bakedIntroDurationMs) - 50
    ) {
      nextNarration.bakedIntroDurationMs = Number(nextNarration.bakedIntroDurationMs) + deltaMs;
    }
    updatedNarration = saveNarrationFile(slug, nextNarration);
  }

  // 4) Dual-track sync: patch rendered.base.mp4 + fast-compose output/<slug>.mp4 OR clean stale output
  let renderedVideoUpdated = false;
  let zoomJumpDetected = false;
  const staleRendered = path.join(ROOT_DIR, "output", `${slug}.mp4`);

  if (isMergedScenario) {
    try {
      linkOrCopyFileSafe(mp4Path, staleRendered);
      linkOrCopyFileSafe(mp4Path, path.join(sDir, "merged.orig.mp4"));
      renderedVideoUpdated = true;
    } catch {}
  } else if (!skipFastSyncReason && fastSyncRendered && prevBaseMeta && fs.existsSync(baseMp4Path)) {
    const baseDurSec = probeVideoDurationSec(baseMp4Path);
    const planFps = Number(prevBaseMeta.planFps || prevEditPlan?.fps || 60);
    const mappingPlan = {
      timeRegions:
        prevBaseMeta.timeRegions?.length
          ? prevBaseMeta.timeRegions
          : Array.isArray(prevEditPlan?.timeRegions)
          ? prevEditPlan.timeRegions
          : [],
      fps: planFps,
    } as any;

    let compOp: RippleEditOp | null = null;
    let pairedRawRangesForMeta: CutRange[] = [];
    if (isCutEdit && baseDurSec > 1.0) {
      const mappedCompRanges: CutRange[] = [];
      const validRawPairs: CutRange[] = [];
      for (const rr of cutRanges) {
        const cStart =
          mappingPlan.timeRegions.length > 0
            ? videoTimeMsToCompTimeMs(rr.startSec * 1000, mappingPlan) / 1000
            : rr.startSec;
        const cEnd =
          mappingPlan.timeRegions.length > 0
            ? videoTimeMsToCompTimeMs(rr.endSec * 1000, mappingPlan) / 1000
            : rr.endSec;
        const clampedStart = Math.max(0, Math.min(baseDurSec, Number(cStart.toFixed(3))));
        const clampedEnd = Math.max(clampedStart, Math.min(baseDurSec, Number(cEnd.toFixed(3))));
        if (clampedEnd - clampedStart >= 0.2) {
          mappedCompRanges.push({ startSec: clampedStart, endSec: clampedEnd });
          validRawPairs.push(rr);
          const zStart = getZoomLevelAtSec(prevEditPlan?.segments, planFps, rr.startSec, Number(prevEditPlan?.defaultZoom || 1));
          const zEnd = getZoomLevelAtSec(prevEditPlan?.segments, planFps, rr.endSec, Number(prevEditPlan?.defaultZoom || 1));
          if (Math.abs(zStart - zEnd) >= 0.08) zoomJumpDetected = true;
        }
      }
      const mergedComp = normalizeCutRangesInternal(mappedCompRanges, baseDurSec, { minSegmentSec: 0.2, mergeGapSec: 0.08 });
      const totalCompCut = mergedComp.reduce((acc, cr) => acc + Math.max(0, cr.endSec - cr.startSec), 0);
      if (mergedComp.length > 0 && baseDurSec - totalCompCut >= 1.0) {
        compOp =
          mergedComp.length === 1
            ? { mode: "cut", startSec: mergedComp[0].startSec, endSec: mergedComp[0].endSec }
            : { mode: "cuts", ranges: mergedComp };
        pairedRawRangesForMeta = mergedComp.length === validRawPairs.length ? validRawPairs : cutRanges;
      }
    } else if (appliedOp.mode === "extend" && baseDurSec > 0.5) {
      const cAt =
        mappingPlan.timeRegions.length > 0
          ? videoTimeMsToCompTimeMs(appliedOp.atSec * 1000, mappingPlan) / 1000
          : appliedOp.atSec;
      compOp = {
        mode: "extend",
        atSec: Math.max(0, Math.min(baseDurSec, Number(cAt.toFixed(3)))),
        deltaSec: appliedOp.deltaSec,
      };
    }

    if (compOp) {
      const metaRawOp: RippleEditOp =
        pairedRawRangesForMeta.length > 1
          ? { mode: "cuts", ranges: pairedRawRangesForMeta }
          : pairedRawRangesForMeta.length === 1
          ? { mode: "cut", startSec: pairedRawRangesForMeta[0].startSec, endSec: pairedRawRangesForMeta[0].endSec }
          : appliedOp;
      renderedVideoUpdated = await fastPatchRenderedBaseAndOutput({
        slug,
        sDir,
        prevBaseMeta,
        prevEditPlan,
        appliedOp: metaRawOp,
        compOp,
        baseDurSec,
        nextBakedIntroMs: updatedNarration?.bakedIntroDurationMs,
        zoomJumpDetected,
        onProgress,
      });
    } else {
      for (const stalePath of [staleRendered, baseMp4Path, baseJsonPath]) {
        if (fs.existsSync(stalePath)) {
          try {
            fs.unlinkSync(stalePath);
          } catch {}
        }
      }
    }
  } else {
    for (const stalePath of [staleRendered, baseMp4Path, baseJsonPath]) {
      if (fs.existsSync(stalePath)) {
        try {
          fs.unlinkSync(stalePath);
        } catch {}
      }
    }
  }

  if (fs.existsSync(editPlanPath)) {
    try {
      editPlan = JSON.parse(fs.readFileSync(editPlanPath, "utf-8"));
    } catch {}
  }

  onProgress?.(
    100,
    renderedVideoUpdated
      ? `${completeMessage} (최종 MP4 고속 반영됨)`
      : completeMessage
  );
  return {
    success: true,
    oldDurationSec: oldDurSec,
    newDurationSec: newDurSec,
    cutDurationSec: isCutEdit ? Number((totalCutDurMs / 1000).toFixed(3)) : 0,
    extendDurationSec: appliedOp.mode === "extend" ? Number((deltaMs / 1000).toFixed(3)) : 0,
    renderedVideoUpdated,
    ...(skipFastSyncReason && !renderedVideoUpdated ? { renderInvalidateReason: skipFastSyncReason } : {}),
    zoomJumpDetected,
    editStatus: getVideoEditStatus(slug),
    moments: momentsData,
    editPlan,
    narration: updatedNarration,
  };
}

export async function cutVideoSegments(
  slug: string,
  rawRanges: CutRange[],
  onProgress?: (percent: number, stage: string) => void,
  options?: {
    fastSyncRendered?: boolean;
    isFreshBodyRecording?: boolean;
    skipHistoryAndBackup?: boolean;
    skipFastSyncReason?: string;
  }
): Promise<VideoCutResult> {
  onProgress?.(5, "1/4 원본 영상 분석 및 편집 백업 준비 중...");
  const sDir = path.join(DATA_DIR, slug);
  const mp4Path = path.join(sDir, "recording.mp4");
  if (!fs.existsSync(mp4Path)) {
    throw new Error(`'${slug}' 시나리오의 원본 녹화 파일(recording.mp4)이 존재하지 않습니다.`);
  }

  const totalDurSec = probeVideoDurationSec(mp4Path);
  if (totalDurSec <= 0.5) {
    throw new Error("비디오 길이를 확인할 수 없거나 영상이 너무 짧습니다.");
  }

  const normalizedRanges = normalizeCutRangesInternal(rawRanges, totalDurSec, {
    minSegmentSec: 0.2,
    mergeGapSec: 0.08,
  });
  if (normalizedRanges.length === 0) {
    throw new Error("잘라낼 구간은 최소 0.2초 이상이어야 합니다.");
  }

  const cutDurSec = Number(
    normalizedRanges.reduce((acc, r) => acc + Math.max(0, r.endSec - r.startSec), 0).toFixed(3)
  );
  if (totalDurSec - cutDurSec < 1.0) {
    throw new Error("영상을 모두 잘라낼 수 없습니다. 최소 1초 이상의 영상이 남아야 합니다.");
  }

  const isFreshBodyRecording = Boolean(options?.isFreshBodyRecording);
  if (!isFreshBodyRecording && !options?.skipHistoryAndBackup) {
    // Opening slide protection guard
    const existingNarration = getNarration(slug);
    const bakedIntroMs = existingNarration?.introBakedIntoVideo
      ? Number(existingNarration?.bakedIntroDurationMs || 0)
      : 0;
    if (bakedIntroMs > 500 && normalizedRanges[0].startSec < bakedIntroMs / 1000 - 0.15) {
      const introEndStr = (bakedIntroMs / 1000).toFixed(1);
      throw new Error(
        `오프닝 소개 슬라이드 구간(0.0s ~ ${introEndStr}s)은 대본 스튜디오의 [오프닝 목차 표시] 설정이나 오프닝 대본 수정으로 조절해주세요. (${introEndStr}s 이후 본문 구간만 자르기 가능)`
      );
    }

    backupFilesBeforeEdit(sDir, slug);
  }

  const editOp: RippleEditOp =
    normalizedRanges.length === 1
      ? { mode: "cut", startSec: normalizedRanges[0].startSec, endSec: normalizedRanges[0].endSec }
      : { mode: "cuts", ranges: normalizedRanges };

  const tmpOut = path.join(sDir, "recording_cut_tmp.mp4");
  const ffmpegArgs = buildFfmpegCutOrExtendArgs(mp4Path, tmpOut, totalDurSec, editOp);

  const keptExpectedMs = Math.max(1000, Math.round((totalDurSec - cutDurSec) * 1000));
  const stageMsg =
    normalizedRanges.length > 1
      ? `2/4 FFmpeg ${normalizedRanges.length}개 구간 일괄 잘라내기 및 재인코딩 중...`
      : "2/4 FFmpeg 선택 구간 잘라내기 및 재인코딩 중...";
  onProgress?.(18, stageMsg);
  await runFfmpegWithProgress(
    ffmpegArgs,
    keptExpectedMs,
    normalizedRanges.length > 1 ? `2/4 FFmpeg ${normalizedRanges.length}개 구간 편집 중...` : "2/4 FFmpeg 선택 구간 편집 중...",
    "FFmpeg 컷 편집 실패",
    tmpOut,
    onProgress
  );

  if (!isFreshBodyRecording && !options?.skipHistoryAndBackup) {
    const origMp4Path = path.join(sDir, "recording.orig.mp4");
    const origDurSec = fs.existsSync(origMp4Path) ? probeVideoDurationSec(origMp4Path) || totalDurSec : totalDurSec;
    let origBakedIntroSec: number | undefined;
    let currentBakedIntroSec: number | undefined;
    try {
      const curNar = getNarration(slug);
      currentBakedIntroSec = curNar?.introBakedIntoVideo ? Number(curNar?.bakedIntroDurationMs || 0) / 1000 : 0;
      const origNarPath = path.join(sDir, "narration.orig.json");
      const origNar = fs.existsSync(origNarPath) ? JSON.parse(fs.readFileSync(origNarPath, "utf-8")) : null;
      origBakedIntroSec = origNar?.introBakedIntoVideo
        ? Number(origNar?.bakedIntroDurationMs || 0) / 1000
        : currentBakedIntroSec;
    } catch {}
    appendCutEntriesToHistory(sDir, origDurSec, normalizedRanges, {
      origBakedIntroSec,
      currentBakedIntroSec,
    });
  }

  return finalizeModifiedRecordingAndRippleSync({
    slug,
    sDir,
    mp4Path,
    tmpOut,
    oldDurSec: totalDurSec,
    fallbackNewDurSec: totalDurSec - cutDurSec,
    editOp,
    completeMessage:
      normalizedRanges.length > 1
        ? `${normalizedRanges.length}개 구간 일괄 잘라내기 및 타임라인 동기화 완료!`
        : "구간 잘라내기 및 타임라인 동기화 완료!",
    fastSyncRendered: options?.fastSyncRendered !== false,
    isFreshBodyRecording,
    skipFastSyncReason: options?.skipFastSyncReason,
    onProgress,
  });
}

export async function cutVideoSegment(
  slug: string,
  rawStartSec: number,
  rawEndSec: number,
  onProgress?: (percent: number, stage: string) => void,
  options?: { fastSyncRendered?: boolean }
): Promise<VideoCutResult> {
  return cutVideoSegments(slug, [{ startSec: rawStartSec, endSec: rawEndSec }], onProgress, options);
}

export async function extendVideoSegment(
  slug: string,
  rawAtSec: number,
  rawExtendSec: number,
  onProgress?: (percent: number, stage: string) => void,
  options?: { fastSyncRendered?: boolean; skipHistoryAndBackup?: boolean; skipFastSyncReason?: string }
): Promise<VideoCutResult> {
  onProgress?.(5, "1/4 원본 영상 분석 및 정지 프레임 삽입 백업 준비 중...");
  const sDir = path.join(DATA_DIR, slug);
  const mp4Path = path.join(sDir, "recording.mp4");
  if (!fs.existsSync(mp4Path)) {
    throw new Error(`'${slug}' 시나리오의 원본 녹화 파일(recording.mp4)이 존재하지 않습니다.`);
  }

  const totalDurSec = probeVideoDurationSec(mp4Path);
  if (totalDurSec <= 0.5) {
    throw new Error("비디오 길이를 확인할 수 없거나 영상이 너무 짧습니다.");
  }

  const atSec = Math.max(0, Math.min(totalDurSec, Number(Number(rawAtSec || 0).toFixed(3))));
  const extendDurSec = Number(Number(rawExtendSec || 0).toFixed(3));
  if (!Number.isFinite(extendDurSec) || extendDurSec < 0.2 || extendDurSec > 30.0) {
    throw new Error("늘릴 시간(초)은 0.2초 이상 30.0초 이하로 지정해야 합니다.");
  }

  if (!options?.skipHistoryAndBackup) {
    // Opening slide protection guard
    const existingNarration = getNarration(slug);
    const bakedIntroMs = existingNarration?.introBakedIntoVideo
      ? Number(existingNarration?.bakedIntroDurationMs || 0)
      : 0;
    if (bakedIntroMs > 500 && atSec < bakedIntroMs / 1000 - 0.15) {
      const introEndStr = (bakedIntroMs / 1000).toFixed(1);
      throw new Error(
        `오프닝 소개 슬라이드 구간(0.0s ~ ${introEndStr}s)은 대본 스튜디오의 [오프닝 목차 표시] 설정이나 오프닝 대본 수정으로 조절해주세요. (${introEndStr}s 이후 본문 구간만 연장 가능)`
      );
    }

    backupFilesBeforeEdit(sDir, slug);
  }

  const tmpOut = path.join(sDir, "recording_extend_tmp.mp4");
  const ffmpegArgs = buildFfmpegCutOrExtendArgs(mp4Path, tmpOut, totalDurSec, {
    mode: "extend",
    atSec,
    deltaSec: extendDurSec,
  });

  const expectedOutMs = Math.max(1000, Math.round((totalDurSec + extendDurSec) * 1000));
  onProgress?.(18, `2/4 FFmpeg 정지 프레임 +${extendDurSec.toFixed(1)}s 삽입 및 재인코딩 중...`);
  await runFfmpegWithProgress(
    ffmpegArgs,
    expectedOutMs,
    `2/4 FFmpeg 정지 구간 +${extendDurSec.toFixed(1)}s 삽입 중...`,
    "FFmpeg 구간 늘리기 실패",
    tmpOut,
    onProgress
  );

  if (!options?.skipHistoryAndBackup) {
    const probedExtendDur = probeVideoDurationSec(tmpOut);
    const actualDeltaSec =
      probedExtendDur > totalDurSec ? Number((probedExtendDur - totalDurSec).toFixed(3)) : extendDurSec;
    const origMp4Path = path.join(sDir, "recording.orig.mp4");
    const origDurSec = fs.existsSync(origMp4Path) ? probeVideoDurationSec(origMp4Path) || totalDurSec : totalDurSec;
    let origBakedIntroSec: number | undefined;
    let currentBakedIntroSec: number | undefined;
    try {
      const curNar = getNarration(slug);
      currentBakedIntroSec = curNar?.introBakedIntoVideo ? Number(curNar?.bakedIntroDurationMs || 0) / 1000 : 0;
      const origNarPath = path.join(sDir, "narration.orig.json");
      const origNar = fs.existsSync(origNarPath) ? JSON.parse(fs.readFileSync(origNarPath, "utf-8")) : null;
      origBakedIntroSec = origNar?.introBakedIntoVideo
        ? Number(origNar?.bakedIntroDurationMs || 0) / 1000
        : currentBakedIntroSec;
    } catch {}
    appendExtendEntryToHistory(sDir, origDurSec, atSec, actualDeltaSec, {
      origBakedIntroSec,
      currentBakedIntroSec,
    });
  }

  return finalizeModifiedRecordingAndRippleSync({
    slug,
    sDir,
    mp4Path,
    tmpOut,
    oldDurSec: totalDurSec,
    fallbackNewDurSec: totalDurSec + extendDurSec,
    editOp: { mode: "extend", atSec, deltaSec: extendDurSec },
    completeMessage: `구간 늘리기(+${extendDurSec.toFixed(1)}s) 및 타임라인 동기화 완료!`,
    fastSyncRendered: options?.fastSyncRendered !== false,
    skipFastSyncReason: options?.skipFastSyncReason,
    onProgress,
  });
}

function resolveInsertSourcePaths(sourceSlug: string, useBodyOnly: boolean) {
  const srcDir = path.join(DATA_DIR, sourceSlug);
  const srcMp4Path = path.join(srcDir, "recording.mp4");
  const srcBodyMp4Path = path.join(srcDir, "recording.body.mp4");
  const srcMomentsJsonPath = path.join(srcDir, "moments.json");
  const srcMomentsBodyJsonPath = path.join(srcDir, "moments.body.json");
  const srcEditPlanPath = path.join(srcDir, "edit-plan.json");
  const srcNarration = getNarration(sourceSlug);
  const srcBakedIntroSec = srcNarration?.introBakedIntoVideo
    ? Number(srcNarration?.bakedIntroDurationMs || 0) / 1000
    : 0;

  if (!fs.existsSync(srcMp4Path) && !fs.existsSync(srcBodyMp4Path)) {
    throw new Error(`삽입할 소스 시나리오 '${sourceSlug}'의 녹화 영상 파일이 존재하지 않습니다.`);
  }

  const hasBodyVideo = fs.existsSync(srcBodyMp4Path);
  const fullDurationSec = fs.existsSync(srcMp4Path) ? probeVideoDurationSec(srcMp4Path) : 0;

  if (useBodyOnly && hasBodyVideo) {
    const bodyDurationSec = probeVideoDurationSec(srcBodyMp4Path);
    const hasMomentsBody = fs.existsSync(srcMomentsBodyJsonPath);
    return {
      srcDir,
      srcVideoPath: srcBodyMp4Path,
      availDurSec: bodyDurationSec,
      srcFileBaseOffsetSec: 0,
      srcMetaOffsetSec: srcBakedIntroSec,
      srcMomentsPath: hasMomentsBody ? srcMomentsBodyJsonPath : srcMomentsJsonPath,
      srcMomentsOffsetSec: hasMomentsBody ? 0 : srcBakedIntroSec,
      srcEditPlanPath,
      srcNarration,
      srcBakedIntroSec,
      hasBodyVideo,
      fullDurationSec: fullDurationSec || bodyDurationSec,
    };
  }

  if (useBodyOnly && srcBakedIntroSec > 0.3) {
    const availDurSec = Math.max(0, Number((fullDurationSec - srcBakedIntroSec).toFixed(3)));
    return {
      srcDir,
      srcVideoPath: srcMp4Path,
      availDurSec,
      srcFileBaseOffsetSec: srcBakedIntroSec,
      srcMetaOffsetSec: srcBakedIntroSec,
      srcMomentsPath: srcMomentsJsonPath,
      srcMomentsOffsetSec: srcBakedIntroSec,
      srcEditPlanPath,
      srcNarration,
      srcBakedIntroSec,
      hasBodyVideo,
      fullDurationSec,
    };
  }

  return {
    srcDir,
    srcVideoPath: fs.existsSync(srcMp4Path) ? srcMp4Path : srcBodyMp4Path,
    availDurSec: fullDurationSec || probeVideoDurationSec(srcBodyMp4Path),
    srcFileBaseOffsetSec: 0,
    srcMetaOffsetSec: 0,
    srcMomentsPath: srcMomentsJsonPath,
    srcMomentsOffsetSec: 0,
    srcEditPlanPath,
    srcNarration,
    srcBakedIntroSec,
    hasBodyVideo,
    fullDurationSec,
  };
}

export function getInsertableSourceInfo(sourceSlug: string): InsertableSourceInfo {
  const srcDir = path.join(DATA_DIR, sourceSlug);
  const srcMp4Path = path.join(srcDir, "recording.mp4");
  const srcBodyMp4Path = path.join(srcDir, "recording.body.mp4");
  const hasVideo = fs.existsSync(srcMp4Path) || fs.existsSync(srcBodyMp4Path);
  const hasBodyVideo = fs.existsSync(srcBodyMp4Path);
  const fullDurationSec = fs.existsSync(srcMp4Path) ? probeVideoDurationSec(srcMp4Path) : 0;
  const srcNarration = getNarration(sourceSlug);
  const bakedIntroSec = srcNarration?.introBakedIntoVideo
    ? Number((Number(srcNarration?.bakedIntroDurationMs || 0) / 1000).toFixed(3))
    : 0;
  const hasBodySyncMarker = fs.existsSync(path.join(srcDir, ".body_sync_needed"));
  const bodyDurationSec =
    hasBodyVideo && !hasBodySyncMarker
      ? probeVideoDurationSec(srcBodyMp4Path)
      : Math.max(0, Number((fullDurationSec - bakedIntroSec).toFixed(3)));
  const nonIntroCueCount = Array.isArray(srcNarration?.cues)
    ? srcNarration.cues.filter((c: any) => !c?.isIntro).length
    : 0;

  let blurCount = 0;
  try {
    const epPath = path.join(srcDir, "edit-plan.json");
    if (fs.existsSync(epPath)) {
      const ep = JSON.parse(fs.readFileSync(epPath, "utf-8"));
      if (Array.isArray(ep?.blurRegions)) blurCount = ep.blurRegions.length;
    }
  } catch {}

  return {
    slug: sourceSlug,
    hasVideo,
    hasBodyVideo,
    fullDurationSec: Number((fullDurationSec || bodyDurationSec).toFixed(3)),
    bodyDurationSec: Number(bodyDurationSec.toFixed(3)),
    bakedIntroSec,
    nonIntroCueCount,
    blurCount,
  };
}

function getBlurTimeBoundsSec(r: any, fallbackEndSec: number): { usesMs: boolean; startSec: number; endSec: number } {
  const usesMs = r?.startMs != null || r?.endMs != null;
  const startSec = usesMs ? (r.startMs != null && r.startMs > 0 ? Number(r.startMs) / 1000 : 0) : Number(r?.startSec ?? 0);
  const endSec = usesMs
    ? r.endMs != null && r.endMs > 0
      ? Number(r.endMs) / 1000
      : fallbackEndSec
    : Number(r?.endSec ?? fallbackEndSec);
  return { usesMs, startSec, endSec };
}

function assignBlurTimeBounds(region: any, usesMs: boolean, startSec: number, endSec: number) {
  const next = { ...region };
  if (usesMs) {
    next.startMs = Math.round(Math.max(0, startSec) * 1000);
    next.endMs = Math.max(next.startMs + 100, Math.round(endSec * 1000));
  } else {
    next.startSec = Number(Math.max(0, startSec).toFixed(2));
    next.endSec = Number(Math.max(next.startSec + 0.05, endSec).toFixed(2));
  }
  return next;
}

function shiftAndSplitBlurRegionsForInsert(
  blurRegions: any[],
  atSec: number,
  insertSec: number,
  oldDurSec: number,
  newDurSec: number
): any[] {
  if (!Array.isArray(blurRegions) || blurRegions.length === 0) return [];
  const atMs = Math.round(atSec * 1000);
  const insertMs = Math.round(insertSec * 1000);
  const out: any[] = [];

  for (let i = 0; i < blurRegions.length; i++) {
    const r = blurRegions[i];
    const { usesMs, startSec, endSec } = getBlurTimeBoundsSec(r, oldDurSec);
    if (endSec <= startSec + 0.05) continue;

    if (endSec <= atSec + 0.02) {
      const kfs = Array.isArray(r?.keyframes)
        ? r.keyframes.filter((kf: any) => Number(kf?.ms ?? 0) <= atMs)
        : undefined;
      out.push({ ...r, ...(kfs ? { keyframes: kfs } : {}) });
    } else if (startSec >= atSec - 0.02) {
      const kfs = Array.isArray(r?.keyframes)
        ? r.keyframes.map((kf: any) => ({ ...kf, ms: Number(kf?.ms ?? 0) + insertMs }))
        : undefined;
      const shifted = assignBlurTimeBounds(
        { ...r, ...(kfs ? { keyframes: kfs } : {}) },
        usesMs,
        Math.min(newDurSec, startSec + insertSec),
        Math.min(newDurSec, endSec + insertSec)
      );
      out.push(shifted);
    } else {
      // Split blur region straddling insertion boundary so it never leaks across the inserted clip
      const kfsBefore = Array.isArray(r?.keyframes)
        ? r.keyframes.filter((kf: any) => Number(kf?.ms ?? 0) <= atMs)
        : undefined;
      if (atSec - startSec >= 0.1) {
        out.push(
          assignBlurTimeBounds({ ...r, ...(kfsBefore ? { keyframes: kfsBefore } : {}) }, usesMs, startSec, atSec)
        );
      }
      const kfsAfter = Array.isArray(r?.keyframes)
        ? r.keyframes
            .filter((kf: any) => Number(kf?.ms ?? 0) > atMs)
            .map((kf: any) => ({ ...kf, ms: Number(kf?.ms ?? 0) + insertMs }))
        : undefined;
      if (endSec - atSec >= 0.1) {
        out.push(
          assignBlurTimeBounds(
            {
              ...r,
              id: `${r?.id || `blur_${i}`}_split_${Date.now()}_${i}`,
              ...(kfsAfter ? { keyframes: kfsAfter } : {}),
            },
            usesMs,
            atSec + insertSec,
            Math.min(newDurSec, endSec + insertSec)
          )
        );
      }
    }
  }
  return out;
}

function extractSourceBlurRegionsForInsert(
  srcEditPlanPath: string,
  srcMetaOffsetSec: number,
  availDurSec: number,
  srcStartSec: number,
  srcEndSec: number,
  atSec: number,
  actualInsertSec: number
): any[] {
  if (!fs.existsSync(srcEditPlanPath)) return [];
  try {
    const srcPlan = JSON.parse(fs.readFileSync(srcEditPlanPath, "utf-8"));
    const srcBlurs: any[] = Array.isArray(srcPlan?.blurRegions) ? srcPlan.blurRegions : [];
    const out: any[] = [];
    const stamp = Date.now();
    const srcMetaOffsetMs = Math.round(srcMetaOffsetSec * 1000);
    const srcStartMs = Math.round(srcStartSec * 1000);
    const srcEndMs = Math.round(srcEndSec * 1000);
    const atMs = Math.round(atSec * 1000);

    for (let idx = 0; idx < srcBlurs.length; idx++) {
      const r = srcBlurs[idx];
      const { usesMs, startSec, endSec } = getBlurTimeBoundsSec(r, availDurSec + srcMetaOffsetSec);
      const bodyStart = Math.max(0, startSec - srcMetaOffsetSec);
      const bodyEnd = Math.max(bodyStart, endSec - srcMetaOffsetSec);
      const clampedStart = Math.max(srcStartSec, bodyStart);
      const clampedEnd = Math.min(srcEndSec, bodyEnd);
      if (clampedEnd - clampedStart < 0.08) continue;

      const mappedStart = Number((atSec + (clampedStart - srcStartSec)).toFixed(2));
      const mappedEnd = Number(
        Math.min(atSec + actualInsertSec, atSec + (clampedEnd - srcStartSec)).toFixed(2)
      );
      if (mappedEnd <= mappedStart + 0.05) continue;

      const mappedKfs = Array.isArray(r?.keyframes)
        ? r.keyframes
            .map((kf: any) => {
              const bodyKfMs = Number(kf?.ms ?? 0) - srcMetaOffsetMs;
              return { ...kf, bodyKfMs };
            })
            .filter((kf: any) => kf.bodyKfMs >= srcStartMs - 50 && kf.bodyKfMs <= srcEndMs + 50)
            .map(({ bodyKfMs, ...rest }: any) => ({
              ...rest,
              ms: Math.max(atMs, atMs + (bodyKfMs - srcStartMs)),
            }))
        : undefined;

      const normalizedItem: any = {
        ...r,
        id: `ins_${stamp}_${idx}`,
        ...(mappedKfs && mappedKfs.length > 0 ? { keyframes: mappedKfs } : {}),
      };
      if (!usesMs || (r.startSec != null && r.endSec != null)) {
        normalizedItem.startSec = mappedStart;
        normalizedItem.endSec = mappedEnd;
        delete normalizedItem.startMs;
        delete normalizedItem.endMs;
      } else {
        normalizedItem.startMs = Math.round(mappedStart * 1000);
        normalizedItem.endMs = Math.round(mappedEnd * 1000);
      }
      out.push(normalizedItem);
    }
    return out;
  } catch {
    return [];
  }
}

export async function insertVideoClip(
  slug: string,
  options: InsertVideoClipOptions,
  onProgress?: (percent: number, stage: string) => void
): Promise<VideoCutResult> {
  onProgress?.(5, "1/4 대상 영상 및 삽입 클립 분석 중...");
  const sourceSlug = String(options?.sourceSlug || "").trim();
  if (!sourceSlug) {
    throw new Error("삽입할 소스 시나리오를 선택해주세요.");
  }
  if (sourceSlug === slug) {
    throw new Error("자기 자신의 녹화 영상은 끼워넣을 수 없습니다.");
  }

  const sDir = path.join(DATA_DIR, slug);
  const targetMp4Path = path.join(sDir, "recording.mp4");
  if (!fs.existsSync(targetMp4Path)) {
    throw new Error(`'${slug}' 시나리오의 녹화 파일(recording.mp4)이 존재하지 않습니다.`);
  }

  const targetDurSec = probeVideoDurationSec(targetMp4Path);
  if (targetDurSec <= 0.5) {
    throw new Error("대상 영상 길이를 확인할 수 없거나 영상이 너무 짧습니다.");
  }

  const atSec = Math.max(0, Math.min(targetDurSec, Number(Number(options.atSec || 0).toFixed(3))));
  const useBodyOnly = options.useBodyOnly !== false;
  const includeNarration = options.includeNarration !== false;
  const includeBlurs = options.includeBlurs !== false;

  await ensureSyncedPureBody(sourceSlug);
  const srcPaths = resolveInsertSourcePaths(sourceSlug, useBodyOnly);
  if (srcPaths.availDurSec < 0.2) {
    throw new Error(`소스 시나리오 '${sourceSlug}'의 사용 가능한 영상 길이가 너무 짧습니다.`);
  }

  const rawStart =
    options.srcStartSec != null && Number.isFinite(Number(options.srcStartSec))
      ? Number(options.srcStartSec)
      : 0;
  const rawEnd =
    options.srcEndSec != null && Number.isFinite(Number(options.srcEndSec))
      ? Number(options.srcEndSec)
      : srcPaths.availDurSec;
  const srcStartSec = Math.max(0, Math.min(srcPaths.availDurSec, Number(rawStart.toFixed(3))));
  const srcEndSec = Math.max(0, Math.min(srcPaths.availDurSec, Number(rawEnd.toFixed(3))));
  const clipDurSec = Number((srcEndSec - srcStartSec).toFixed(3));
  if (!Number.isFinite(clipDurSec) || clipDurSec < 0.2) {
    throw new Error("삽입할 소스 구간은 최소 0.2초 이상이어야 합니다.");
  }

  const existingNarration = getNarration(slug);
  if (!options.skipHistoryAndBackup) {
    const bakedIntroMs = existingNarration?.introBakedIntoVideo
      ? Number(existingNarration?.bakedIntroDurationMs || 0)
      : 0;
    if (bakedIntroMs > 500 && atSec < bakedIntroMs / 1000 - 0.15) {
      const introEndStr = (bakedIntroMs / 1000).toFixed(1);
      throw new Error(
        `오프닝 소개 슬라이드 구간(0.0s ~ ${introEndStr}s) 안에는 다른 녹화를 끼워넣을 수 없습니다. (${introEndStr}s 이후 본문 위치 지정)`
      );
    }
    backupFilesBeforeEdit(sDir, slug);
  }

  const targetMeta = probeClipMeta(targetMp4Path);
  const srcMeta = probeClipMeta(srcPaths.srcVideoPath);
  const targetW = targetMeta.width || 1920;
  const targetH = targetMeta.height || 1080;
  const targetFps = parseFrameRateNum(targetMeta.rFrameRate) >= 50 ? 60 : 30;
  const targetPixFmt = targetMeta.pixFmt === "yuvj420p" ? "yuvj420p" : "yuv420p";

  const keepBefore = atSec > 0.05;
  const keepAfter = targetDurSec - atSec > 0.05;
  const trimStart = Number((srcPaths.srcFileBaseOffsetSec + srcStartSec).toFixed(3));
  const trimEnd = Number((srcPaths.srcFileBaseOffsetSec + srcEndSec).toFixed(3));

  const filterParts: string[] = [];
  const concatPairs: string[] = [];
  const hasAudioOut = targetMeta.hasAudio;
  const targetSampleRate = targetMeta.sampleRate > 0 ? targetMeta.sampleRate : 44100;

  if (keepBefore) {
    filterParts.push(`[0:v]trim=start=0:end=${atSec.toFixed(3)},setpts=PTS-STARTPTS,fps=${targetFps},setsar=1,format=${targetPixFmt}[v0]`);
    concatPairs.push("[v0]");
    if (hasAudioOut) {
      filterParts.push(
        `[0:a]atrim=start=0:end=${atSec.toFixed(3)},asetpts=PTS-STARTPTS,aformat=sample_rates=${targetSampleRate}:channel_layouts=stereo[a0]`
      );
      concatPairs.push("[a0]");
    }
  }

  filterParts.push(
    `[1:v]trim=start=${trimStart.toFixed(3)}:end=${trimEnd.toFixed(3)},setpts=PTS-STARTPTS,scale=${targetW}:${targetH}:force_original_aspect_ratio=decrease,pad=${targetW}:${targetH}:(ow-iw)/2:(oh-ih)/2:color=black,fps=${targetFps},setsar=1,format=${targetPixFmt}[v1]`
  );
  concatPairs.push("[v1]");
  if (hasAudioOut) {
    if (srcMeta.hasAudio) {
      filterParts.push(
        `[1:a]atrim=start=${trimStart.toFixed(3)}:end=${trimEnd.toFixed(3)},asetpts=PTS-STARTPTS,aresample=async=1,aformat=sample_rates=${targetSampleRate}:channel_layouts=stereo[a1]`
      );
    } else {
      filterParts.push(
        `anullsrc=channel_layout=stereo:sample_rate=${targetSampleRate},atrim=duration=${clipDurSec.toFixed(3)},asetpts=PTS-STARTPTS[a1]`
      );
    }
    concatPairs.push("[a1]");
  }

  if (keepAfter) {
    filterParts.push(`[0:v]trim=start=${atSec.toFixed(3)},setpts=PTS-STARTPTS,fps=${targetFps},setsar=1,format=${targetPixFmt}[v2]`);
    concatPairs.push("[v2]");
    if (hasAudioOut) {
      filterParts.push(
        `[0:a]atrim=start=${atSec.toFixed(3)},asetpts=PTS-STARTPTS,aformat=sample_rates=${targetSampleRate}:channel_layouts=stereo[a2]`
      );
      concatPairs.push("[a2]");
    }
  }

  const segCount = (keepBefore ? 1 : 0) + 1 + (keepAfter ? 1 : 0);
  filterParts.push(`${concatPairs.join("")}concat=n=${segCount}:v=1:a=${hasAudioOut ? 1 : 0}[vout]${hasAudioOut ? "[aout]" : ""}`);

  const tmpOut = path.join(sDir, "recording_insert_tmp.mp4");
  const ffmpegArgs = [
    "-y",
    "-v",
    "error",
    "-i",
    targetMp4Path,
    "-i",
    srcPaths.srcVideoPath,
    "-filter_complex",
    filterParts.join(";"),
    "-map",
    "[vout]",
    ...(hasAudioOut ? ["-map", "[aout]", "-c:a", "aac", "-b:a", "192k"] : ["-an"]),
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "18",
    "-pix_fmt",
    targetPixFmt,
    "-g",
    String(targetFps),
    "-movflags",
    "+faststart",
    tmpOut,
  ];

  onProgress?.(18, `2/4 FFmpeg 클립 삽입 및 포맷 정합 인코딩 중 (${sourceSlug}, +${clipDurSec.toFixed(1)}s)...`);
  await runFfmpegWithProgress(
    ffmpegArgs,
    Math.max(1000, Math.round((targetDurSec + clipDurSec) * 1000)),
    `2/4 FFmpeg '${sourceSlug}' 클립 삽입 중...`,
    "FFmpeg 클립 삽입 실패",
    tmpOut,
    onProgress
  );

  const editPlanPath = path.join(sDir, "edit-plan.json");
  let prevBlurRegions: any[] = [];
  if (fs.existsSync(editPlanPath)) {
    try {
      const prevEditPlan = JSON.parse(fs.readFileSync(editPlanPath, "utf-8"));
      if (Array.isArray(prevEditPlan?.blurRegions)) {
        prevBlurRegions = prevEditPlan.blurRegions;
      }
    } catch {}
  }

  onProgress?.(74, "3/4 모멘트 · 블러 · 줌 타임라인 동기화 중...");
  replaceFileSafeWindows(tmpOut, targetMp4Path);
  syncPublicRecordingCopy(slug, targetMp4Path);
  try {
    fs.writeFileSync(path.join(sDir, ".body_sync_needed"), String(Date.now()), "utf-8");
  } catch {}

  const newDurSec = probeVideoDurationSec(targetMp4Path) || Number((targetDurSec + clipDurSec).toFixed(3));
  const actualInsertSec = newDurSec > targetDurSec ? Number((newDurSec - targetDurSec).toFixed(3)) : clipDurSec;
  const newDurMs = Math.round(newDurSec * 1000);
  const atMs = Math.round(atSec * 1000);
  const actualInsertMs = Math.round(actualInsertSec * 1000);
  const srcStartMs = Math.round(srcStartSec * 1000);
  const srcEndMs = Math.round(srcEndSec * 1000);
  const srcMomentsOffsetMs = Math.round(srcPaths.srcMomentsOffsetSec * 1000);

  if (!options.skipHistoryAndBackup) {
    const origMp4Path = path.join(sDir, "recording.orig.mp4");
    const origDurSec = fs.existsSync(origMp4Path) ? probeVideoDurationSec(origMp4Path) || targetDurSec : targetDurSec;
    let origBakedIntroSec: number | undefined;
    let currentBakedIntroSec: number | undefined;
    try {
      currentBakedIntroSec = existingNarration?.introBakedIntoVideo
        ? Number(existingNarration?.bakedIntroDurationMs || 0) / 1000
        : 0;
      const origNarPath = path.join(sDir, "narration.orig.json");
      const origNar = fs.existsSync(origNarPath) ? JSON.parse(fs.readFileSync(origNarPath, "utf-8")) : null;
      origBakedIntroSec = origNar?.introBakedIntoVideo
        ? Number(origNar?.bakedIntroDurationMs || 0) / 1000
        : currentBakedIntroSec;
    } catch {}
    appendInsertEntryToHistory(
      sDir,
      origDurSec,
      atSec,
      actualInsertSec,
      {
        sourceSlug,
        srcStartSec,
        srcEndSec,
        useBodyOnly,
        includeNarration,
        includeBlurs,
      },
      { origBakedIntroSec, currentBakedIntroSec }
    );
  }

  // 1) Splice & shift moments.json
  const momentsPath = path.join(sDir, "moments.json");
  let momentsData: any = null;
  if (fs.existsSync(momentsPath)) {
    try {
      momentsData = JSON.parse(fs.readFileSync(momentsPath, "utf-8"));
      const targetMoments: any[] = Array.isArray(momentsData?.moments) ? momentsData.moments : [];
      const shiftedTargetMoments = targetMoments.map((m: any) => {
        const ts = Number(m?.timestamp || 0);
        return {
          ...m,
          timestamp: ts >= atMs ? Math.min(newDurMs, ts + actualInsertMs) : ts,
        };
      });

      const insertedMoments: any[] = [];
      if (fs.existsSync(srcPaths.srcMomentsPath)) {
        try {
          const srcMomentsJson = JSON.parse(fs.readFileSync(srcPaths.srcMomentsPath, "utf-8"));
          const rawSrcMoments: any[] = Array.isArray(srcMomentsJson?.moments) ? srcMomentsJson.moments : [];
          for (const sm of rawSrcMoments) {
            const bBodyMs = Number(sm?.timestamp || 0) - srcMomentsOffsetMs;
            if (bBodyMs < srcStartMs - 100 || bBodyMs > srcEndMs + 100) continue;
            const mappedTs = Math.max(
              atMs,
              Math.min(atMs + actualInsertMs, atMs + Math.max(0, bBodyMs - srcStartMs))
            );
            insertedMoments.push({
              ...sm,
              timestamp: mappedTs,
              description: sm?.description ? `[삽입:${sourceSlug}] ${sm.description}` : `[삽입:${sourceSlug}]`,
            });
          }
        } catch {}
      }

      const combinedMoments = [...shiftedTargetMoments, ...insertedMoments]
        .sort((a, b) => Number(a.timestamp || 0) - Number(b.timestamp || 0))
        .map((m, idx) => ({ ...m, id: idx + 1 }));
      momentsData.moments = combinedMoments;

      if (Array.isArray(momentsData.sensitiveElements)) {
        momentsData.sensitiveElements = momentsData.sensitiveElements.map((se: any) => {
          const s = Number(se.startMs || 0);
          const e = Number(se.endMs || 0);
          const kfs = Array.isArray(se.keyframes)
            ? se.keyframes.map((kf: any) => {
                const km = Number(kf?.ms || 0);
                return { ...kf, ms: km >= atMs ? Math.min(newDurMs, km + actualInsertMs) : km };
              })
            : se.keyframes;
          return {
            ...se,
            startMs: s >= atMs ? Math.min(newDurMs, s + actualInsertMs) : s,
            endMs: e >= atMs ? Math.min(newDurMs, e + actualInsertMs) : e,
            keyframes: kfs,
          };
        });
      }

      for (const spanKey of ["loadingSpans", "selfHealSpans"] as const) {
        if (Array.isArray(momentsData[spanKey])) {
          momentsData[spanKey] = momentsData[spanKey].map((sp: any) => {
            const rawS = Number(sp.startMs || 0);
            const rawE = Number(sp.endMs || 0);
            return {
              ...sp,
              startMs: rawS >= atMs ? Math.min(newDurMs, rawS + actualInsertMs) : rawS,
              endMs: rawE >= atMs ? Math.min(newDurMs, rawE + actualInsertMs) : rawE,
            };
          });
        }
      }

      momentsData.metadata = {
        ...(momentsData.metadata || {}),
        totalDurationMs: newDurMs,
        calibratedToVideoDurationMs: newDurMs,
      };
      fs.writeFileSync(momentsPath, JSON.stringify(momentsData, null, 2), "utf-8");
    } catch (e) {
      console.warn("[VideoInsert] moments.json 업데이트 경고:", e);
    }
  }

  // 2) Rebuild edit-plan.json zoom segments + split/merge blurRegions
  await runCommandAsync("python", [path.join(ROOT_DIR, "scripts", "build-edit-plan.py"), slug, "--keep-last"], {
    cwd: ROOT_DIR,
  });

  let editPlan: any = null;
  if (fs.existsSync(editPlanPath)) {
    try {
      editPlan = JSON.parse(fs.readFileSync(editPlanPath, "utf-8"));
      const fps = Number(editPlan.fps || 60);
      const exactRawFrames = Math.max(60, Math.round(newDurSec * fps));
      editPlan.rawDurationFrames = exactRawFrames;
      editPlan.totalDurationFrames = exactRawFrames;

      const shiftedTargetBlurs = shiftAndSplitBlurRegionsForInsert(
        prevBlurRegions,
        atSec,
        actualInsertSec,
        targetDurSec,
        newDurSec
      );
      const extractedSrcBlurs = includeBlurs
        ? extractSourceBlurRegionsForInsert(
            srcPaths.srcEditPlanPath,
            srcPaths.srcMetaOffsetSec,
            srcPaths.availDurSec,
            srcStartSec,
            srcEndSec,
            atSec,
            actualInsertSec
          )
        : [];
      const mergedBlurs = [...shiftedTargetBlurs, ...extractedSrcBlurs];
      if (mergedBlurs.length > 0) {
        editPlan.blurRegions = mergedBlurs;
      }
      delete editPlan.timeRegions;
      fs.writeFileSync(editPlanPath, JSON.stringify(editPlan, null, 2), "utf-8");
    } catch {}
  }

  // 3) Shift target narration + copy source cues & MP3s independently
  onProgress?.(84, "4/4 대본 및 음성 MP3 병합 동기화 중...");
  const srcMetaOffsetMs = Math.round(srcPaths.srcMetaOffsetSec * 1000);
  const srcRawCues: any[] =
    includeNarration && Array.isArray(srcPaths.srcNarration?.cues)
      ? srcPaths.srcNarration.cues.filter((c: any) => (useBodyOnly ? !c?.isIntro : true))
      : [];
  const extractedSrcCues: any[] = [];
  if (srcRawCues.length > 0) {
    const srcAudioDir = path.join(srcPaths.srcDir, "audio");
    const srcPubDir = path.join(PUBLIC_DIR, "narration", sourceSlug);
    const dstAudioDir = path.join(sDir, "audio");
    const dstPubDir = path.join(PUBLIC_DIR, "narration", slug);
    const stamp = Date.now();

    for (let idx = 0; idx < srcRawCues.length; idx++) {
      const c = srcRawCues[idx];
      const vStart = Number(c.videoStartMs ?? c.startMs ?? 0);
      const bBodyStartMs = vStart - srcMetaOffsetMs;
      if (bBodyStartMs < srcStartMs - 150 || bBodyStartMs > srcEndMs - 50) continue;

      const mappedVStart = Math.round(
        atMs + Math.max(0, Math.min(Math.max(0, actualInsertMs - 200), bBodyStartMs - srcStartMs))
      );

      let nextHoldStart = c.holdStartVideoMs;
      let nextHoldEnd = c.holdEndVideoMs;
      if (typeof nextHoldStart === "number" && typeof nextHoldEnd === "number") {
        const hsBody = nextHoldStart - srcMetaOffsetMs;
        const heBody = nextHoldEnd - srcMetaOffsetMs;
        nextHoldStart = Math.round(atMs + Math.max(0, Math.min(actualInsertMs, hsBody - srcStartMs)));
        nextHoldEnd = Math.round(atMs + Math.max(0, Math.min(actualInsertMs, heBody - srcStartMs)));
        if (nextHoldEnd <= nextHoldStart) {
          nextHoldStart = undefined;
          nextHoldEnd = undefined;
        }
      }

      let copiedAudioFile: string | undefined;
      if (c.audioFile) {
        const audioBaseName = path.basename(String(c.audioFile));
        const candidates = [path.join(srcAudioDir, audioBaseName), path.join(srcPubDir, audioBaseName)];
        const existingAudioSrc = candidates.find((p) => fs.existsSync(p));
        if (existingAudioSrc) {
          const ext = path.extname(audioBaseName) || ".mp3";
          const safeSrcTag = sourceSlug.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 24) || "clip";
          const newFileName = `ins_${safeSrcTag}_${stamp}_${idx}${ext}`;
          fs.mkdirSync(dstAudioDir, { recursive: true });
          fs.mkdirSync(dstPubDir, { recursive: true });
          // Always copy (never hardlink) across scenarios so edits stay isolated
          fs.copyFileSync(existingAudioSrc, path.join(dstAudioDir, newFileName));
          fs.copyFileSync(existingAudioSrc, path.join(dstPubDir, newFileName));
          copiedAudioFile = `narration/${slug}/${newFileName}`;
        }
      }

      extractedSrcCues.push({
        ...c,
        videoStartMs: mappedVStart,
        startMs: mappedVStart,
        audioFile: copiedAudioFile,
        holdStartVideoMs: nextHoldStart,
        holdEndVideoMs: nextHoldEnd,
      });
    }
  }

  let updatedNarration: any = existingNarration || null;
  if (existingNarration || extractedSrcCues.length > 0) {
    const baseNar = existingNarration || {
      slug,
      voice: srcPaths.srcNarration?.voice || "ko-KR-SunHiNeural",
      rate: srcPaths.srcNarration?.rate || "+0%",
      pitch: srcPaths.srcNarration?.pitch || "+0Hz",
      style: srcPaths.srcNarration?.style || "friendly",
      enabled: true,
      showSubtitles: true,
      cues: [],
      updatedAt: new Date().toISOString(),
    };
    const origCues: any[] = Array.isArray(baseNar.cues) ? baseNar.cues : [];
    const shiftedTargetCues = origCues.map((c: any) => {
      const vStart = Number(c.videoStartMs ?? c.startMs ?? 0);
      const shouldShift = !c.isIntro && vStart >= atMs;
      const newVStart = shouldShift ? Math.min(Math.max(0, newDurMs - 300), vStart + actualInsertMs) : vStart;
      let nextHoldStart = c.holdStartVideoMs;
      let nextHoldEnd = c.holdEndVideoMs;
      if (typeof nextHoldStart === "number" && typeof nextHoldEnd === "number" && nextHoldStart >= atMs) {
        nextHoldStart = Math.min(newDurMs, nextHoldStart + actualInsertMs);
        nextHoldEnd = Math.min(newDurMs, nextHoldEnd + actualInsertMs);
      }
      return {
        ...c,
        videoStartMs: newVStart,
        startMs: newVStart,
        holdStartVideoMs: nextHoldStart,
        holdEndVideoMs: nextHoldEnd,
      };
    });

    const introCues = shiftedTargetCues.filter((c: any) => Boolean(c.isIntro));
    const bodyCues = [...shiftedTargetCues.filter((c: any) => !c.isIntro), ...extractedSrcCues].sort(
      (a, b) => Number(a.videoStartMs ?? a.startMs ?? 0) - Number(b.videoStartMs ?? b.startMs ?? 0)
    );
    const mergedCues = [...introCues, ...bodyCues].map((c, idx) => ({ ...c, id: idx + 1 }));
    updatedNarration = saveNarrationFile(slug, { ...baseNar, cues: mergedCues });
  }

  // 4) Clean stale rendered MP4 outputs (newly inserted frames require full render)
  let renderedVideoUpdated = false;
  let isMergedScenario = false;
  const bpCheckPath = path.join(sDir, "browse-plan.json");
  if (fs.existsSync(bpCheckPath)) {
    try {
      const bpObj = JSON.parse(fs.readFileSync(bpCheckPath, "utf-8"));
      if (Array.isArray(bpObj?.mergedFromSlugs) && bpObj.mergedFromSlugs.length > 0) {
        isMergedScenario = true;
      }
    } catch {}
  }

  const staleRendered = path.join(ROOT_DIR, "output", `${slug}.mp4`);
  const baseMp4Path = path.join(sDir, "rendered.base.mp4");
  const baseJsonPath = path.join(sDir, "rendered.base.json");
  if (isMergedScenario) {
    try {
      linkOrCopyFileSafe(targetMp4Path, staleRendered);
      linkOrCopyFileSafe(targetMp4Path, path.join(sDir, "merged.orig.mp4"));
      renderedVideoUpdated = true;
    } catch {}
  } else {
    for (const stalePath of [staleRendered, baseMp4Path, baseJsonPath]) {
      if (fs.existsSync(stalePath)) {
        try {
          fs.unlinkSync(stalePath);
        } catch {}
      }
    }
  }

  if (fs.existsSync(editPlanPath)) {
    try {
      editPlan = JSON.parse(fs.readFileSync(editPlanPath, "utf-8"));
    } catch {}
  }

  const renderInvalidateReason = !renderedVideoUpdated
    ? "새 녹화 구간이 끼워넣어져 최종 MP4 재렌더링이 필요합니다."
    : undefined;
  onProgress?.(100, `클립 삽입 완료! ('${sourceSlug}' +${actualInsertSec.toFixed(1)}s)`);
  return {
    success: true,
    oldDurationSec: targetDurSec,
    newDurationSec: newDurSec,
    cutDurationSec: 0,
    extendDurationSec: actualInsertSec,
    renderedVideoUpdated,
    ...(renderInvalidateReason ? { renderInvalidateReason } : {}),
    editStatus: getVideoEditStatus(slug),
    moments: momentsData,
    editPlan,
    narration: updatedNarration,
  };
}

export function restoreVideoBackup(slug: string, mode: "undo" | "orig"): VideoCutResult {
  const sDir = path.join(DATA_DIR, slug);
  const suffix = mode === "orig" ? ".orig" : ".undo";
  const srcMp4 = path.join(sDir, `recording${suffix}.mp4`);

  if (!fs.existsSync(srcMp4)) {
    throw new Error(
      mode === "orig"
        ? "복원할 최초 원본 백업 파일이 없습니다."
        : "되돌릴 직전 편집 백업 파일이 없습니다."
    );
  }

  const mp4Path = path.join(sDir, "recording.mp4");
  const oldDurSec = probeVideoDurationSec(mp4Path);

  const files = ["recording.mp4", "moments.json", "edit-plan.json", "narration.json"];
  const restoreBackupPair = (backupFile: string, targetFile: string) => {
    if (!fs.existsSync(backupFile)) return false;
    if (backupFile.endsWith(".mp4")) {
      if (mode === "undo") {
        replaceFileSafeWithNewInode(backupFile, targetFile);
      } else {
        linkOrCopyFileSafe(backupFile, targetFile);
      }
      return true;
    }
    if (mode === "undo") {
      replaceFileSafeWithNewInode(backupFile, targetFile);
    } else {
      try {
        if (fs.existsSync(targetFile)) fs.unlinkSync(targetFile);
      } catch {}
      fs.copyFileSync(backupFile, targetFile);
    }
    return true;
  };

  for (const f of files) {
    const ext = path.extname(f);
    const base = path.basename(f, ext);
    const backupFile = path.join(sDir, `${base}${suffix}${ext}`);
    const targetFile = path.join(sDir, f);
    restoreBackupPair(backupFile, targetFile);
  }

  const bpRestoreCheckPath = path.join(sDir, "browse-plan.json");
  let isMergedOnRestore = false;
  if (fs.existsSync(bpRestoreCheckPath)) {
    try {
      const bpObj = JSON.parse(fs.readFileSync(bpRestoreCheckPath, "utf-8"));
      if (Array.isArray(bpObj?.mergedFromSlugs) && bpObj.mergedFromSlugs.length > 0) {
        isMergedOnRestore = true;
      }
    } catch {}
  }

  syncPublicRecordingCopy(slug, mp4Path);
  try {
    fs.writeFileSync(path.join(sDir, ".body_sync_needed"), new Date().toISOString(), "utf-8");
  } catch {}

  const staleRenderedOnRestore = path.join(ROOT_DIR, "output", `${slug}.mp4`);
  const renderedBackupPath = path.join(sDir, `rendered${suffix}.mp4`);
  const baseMp4BackupPath = path.join(sDir, `rendered.base${suffix}.mp4`);
  const baseJsonBackupPath = path.join(sDir, `rendered.base${suffix}.json`);
  let renderedVideoUpdated = false;

  if (isMergedOnRestore) {
    try {
      linkOrCopyFileSafe(mp4Path, staleRenderedOnRestore);
      linkOrCopyFileSafe(mp4Path, path.join(sDir, "merged.orig.mp4"));
      renderedVideoUpdated = true;
    } catch {}
  } else if (fs.existsSync(renderedBackupPath) && fs.existsSync(baseMp4BackupPath) && fs.existsSync(baseJsonBackupPath)) {
    restoreBackupPair(baseMp4BackupPath, path.join(sDir, "rendered.base.mp4"));
    restoreBackupPair(baseJsonBackupPath, path.join(sDir, "rendered.base.json"));
    restoreBackupPair(renderedBackupPath, staleRenderedOnRestore);
    renderedVideoUpdated = fs.existsSync(staleRenderedOnRestore);
  } else {
    for (const stalePath of [
      staleRenderedOnRestore,
      path.join(sDir, "rendered.base.mp4"),
      path.join(sDir, "rendered.base.json"),
    ]) {
      if (fs.existsSync(stalePath)) {
        try {
          fs.unlinkSync(stalePath);
        } catch {}
      }
    }
  }

  // If restored to original, clean up both .orig and .undo backups so state is clean
  if (mode === "orig") {
    deleteVideoEditHistory(sDir);
    const editsUndo = path.join(sDir, VIDEO_EDITS_UNDO_FILENAME);
    if (fs.existsSync(editsUndo)) {
      try {
        fs.unlinkSync(editsUndo);
      } catch {}
    }
    const allBackupBases = [...files, "rendered.base.mp4", "rendered.base.json", "rendered.mp4"];
    for (const sfx of [".orig", ".undo"]) {
      for (const f of allBackupBases) {
        const ext = path.extname(f);
        const base = path.basename(f, ext);
        const bf = path.join(sDir, `${base}${sfx}${ext}`);
        if (fs.existsSync(bf)) {
          try {
            fs.unlinkSync(bf);
          } catch {}
        }
      }
    }
  } else {
    const editsUndo = path.join(sDir, VIDEO_EDITS_UNDO_FILENAME);
    const editsCur = path.join(sDir, VIDEO_EDITS_FILENAME);
    if (fs.existsSync(editsUndo)) {
      replaceFileSafeWithNewInode(editsUndo, editsCur);
    } else {
      deleteVideoEditHistory(sDir);
    }
  }
  const newDurSec = probeVideoDurationSec(mp4Path);

  const readJsonSafe = (p: string) => {
    if (!fs.existsSync(p)) return undefined;
    try {
      return JSON.parse(fs.readFileSync(p, "utf-8"));
    } catch {
      return undefined;
    }
  };

  return {
    success: true,
    oldDurationSec: oldDurSec,
    newDurationSec: newDurSec,
    cutDurationSec: Number((oldDurSec - newDurSec).toFixed(3)),
    renderedVideoUpdated,
    editStatus: getVideoEditStatus(slug),
    moments: readJsonSafe(path.join(sDir, "moments.json")),
    editPlan: readJsonSafe(path.join(sDir, "edit-plan.json")),
    narration: readJsonSafe(path.join(sDir, "narration.json")),
  };
}

function areBlurListsEquivalent(a: any[], b: any[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const ba = a[i] || {};
    const bb = b[i] || {};
    if (
      Math.abs(Number(ba.startSec || 0) - Number(bb.startSec || 0)) > 0.12 ||
      Math.abs(Number(ba.endSec || 0) - Number(bb.endSec || 0)) > 0.12 ||
      Math.abs(Number(ba.x || 0) - Number(bb.x || 0)) > 0.005 ||
      Math.abs(Number(ba.y || 0) - Number(bb.y || 0)) > 0.005 ||
      Math.abs(Number(ba.width || 0) - Number(bb.width || 0)) > 0.005 ||
      Math.abs(Number(ba.height || 0) - Number(bb.height || 0)) > 0.005 ||
      String(ba.style || "blur") !== String(bb.style || "blur") ||
      Number(ba.intensity ?? 18) !== Number(bb.intensity ?? 18)
    ) {
      return false;
    }
  }
  return true;
}

export async function restoreSpecificVideoEdit(
  slug: string,
  editId: string,
  onProgress?: (percent: number, stage: string) => void,
  options?: { fastSyncRendered?: boolean }
): Promise<VideoCutResult> {
  const sDir = path.join(DATA_DIR, slug);
  const mp4Path = path.join(sDir, "recording.mp4");
  const origMp4Path = path.join(sDir, "recording.orig.mp4");
  const origMomentsPath = path.join(sDir, "moments.orig.json");
  const origEditPlanPath = path.join(sDir, "edit-plan.orig.json");
  const origNarrationPath = path.join(sDir, "narration.orig.json");

  if (!fs.existsSync(origMp4Path)) {
    throw new Error("복원할 최초 원본 백업(recording.orig.mp4)이 없습니다.");
  }
  const history = readVideoEditHistory(sDir);
  if (!history || history.entries.length === 0) {
    throw new Error("개별 복원할 편집 이력(video-edits.json)이 없습니다.");
  }
  const targetEntry = history.entries.find((e) => e.id === editId);
  if (!targetEntry) {
    throw new Error("선택한 편집 구간을 찾을 수 없습니다.");
  }

  onProgress?.(6, "1/4 선택 복원 준비 및 현재 편집 상태 백업 중...");
  const oldDurSec = probeVideoDurationSec(mp4Path);
  const oldEntries = history.entries;
  const remainingEntries = oldEntries.filter(
    (e) => e.id !== editId && !(e.kind === "clip-cut" && e.parentEditId === editId)
  );

  // Pre-validate remaining insert entries before modifying active files
  for (const rem of remainingEntries) {
    if (rem.kind === "insert") {
      const remSource = String(rem.sourceSlug || "").trim();
      const srcDir = path.join(DATA_DIR, remSource);
      if (
        !remSource ||
        (!fs.existsSync(path.join(srcDir, "recording.mp4")) && !fs.existsSync(path.join(srcDir, "recording.body.mp4")))
      ) {
        throw new Error(
          `함께 유지해야 할 삽입 소스 시나리오 '${remSource || "(알 수 없음)"}'의 녹화 파일이 없어 선택 복원을 진행할 수 없습니다.`
        );
      }
    }
  }

  // Save .undo snapshot of current state so this selective restore itself can be undone
  backupFilesBeforeEdit(sDir, slug);

  // Capture post-cut user modifications (blurRegions + edited narration cues) mapped back to .orig coordinates
  const readJsonSafe = (p: string) => {
    if (!fs.existsSync(p)) return undefined;
    try {
      return JSON.parse(fs.readFileSync(p, "utf-8"));
    } catch {
      return undefined;
    }
  };

  const curEditPlan = readJsonSafe(path.join(sDir, "edit-plan.json"));
  const origEditPlan = readJsonSafe(origEditPlanPath);
  const curBlurs: any[] = Array.isArray(curEditPlan?.blurRegions) ? curEditPlan.blurRegions : [];
  const origBlurs: any[] = Array.isArray(origEditPlan?.blurRegions) ? origEditPlan.blurRegions : [];
  const origDurSec = probeVideoDurationSec(origMp4Path) || history.originalDurationSec || oldDurSec;

  const curNarration = getNarration(slug);
  const origNarration = readJsonSafe(origNarrationPath);
  const origBakedSec = Number(
    history.origBakedIntroSec ?? ((origNarration?.introBakedIntoVideo ? Number(origNarration?.bakedIntroDurationMs || 0) : 0) / 1000)
  );
  const curBakedSec = curNarration?.introBakedIntoVideo ? Number(curNarration?.bakedIntroDurationMs || 0) / 1000 : origBakedSec;
  const slideShiftSec = Math.abs(curBakedSec - origBakedSec) > 0.05 ? Number((curBakedSec - origBakedSec).toFixed(3)) : 0;
  const mapCurBodySecToOrig = (curSec: number) => {
    const adj = slideShiftSec !== 0 && curSec >= curBakedSec - 0.1 ? Math.max(origBakedSec, curSec - slideShiftSec) : curSec;
    return mapCurrentSecToOrigSec(adj, oldEntries);
  };

  const remappedOrigBlurs = curBlurs
    .map((b: any) => {
      const { usesMs, startSec: rawS, endSec: rawE } = getBlurTimeBoundsSec(b, oldDurSec);
      const sOrig = mapCurBodySecToOrig(rawS);
      const eOrig = mapCurBodySecToOrig(rawE);
      const clampedS = Number(Math.max(0, Math.min(origDurSec, sOrig)).toFixed(2));
      const clampedE = Number(Math.max(0, Math.min(origDurSec, eOrig)).toFixed(2));
      const mappedKfs = Array.isArray(b.keyframes)
        ? b.keyframes.map((kf: any) => ({
            ...kf,
            ms: Math.round(Math.max(0, Math.min(origDurSec, mapCurBodySecToOrig(Number(kf?.ms ?? 0) / 1000))) * 1000),
          }))
        : undefined;
      const nextBlur: any = {
        ...b,
        ...(mappedKfs ? { keyframes: mappedKfs } : {}),
      };
      if (usesMs && b.startSec == null && b.endSec == null) {
        nextBlur.startMs = Math.round(clampedS * 1000);
        nextBlur.endMs = Math.round(clampedE * 1000);
      } else {
        nextBlur.startSec = clampedS;
        nextBlur.endSec = clampedE;
        delete nextBlur.startMs;
        delete nextBlur.endMs;
      }
      return nextBlur;
    })
    .filter((b: any) => {
      const bounds = getBlurTimeBoundsSec(b, origDurSec);
      return bounds.endSec > bounds.startSec + 0.05;
    });

  const normalizedOrigBlursForCompare = origBlurs.map((b: any) => {
    const bounds = getBlurTimeBoundsSec(b, origDurSec);
    return { ...b, startSec: bounds.startSec, endSec: bounds.endSec };
  });
  const normalizedRemappedForCompare = remappedOrigBlurs.map((b: any) => {
    const bounds = getBlurTimeBoundsSec(b, origDurSec);
    return { ...b, startSec: bounds.startSec, endSec: bounds.endSec };
  });
  const blurChangedSinceOrig = !areBlurListsEquivalent(normalizedRemappedForCompare, normalizedOrigBlursForCompare);

  let narrationTextModified = false;
  const origSlideSig = (origNarration as any)?._bakedSlideSig;
  const curSlideSig = (curNarration as any)?._bakedSlideSig;
  const slideNeedsRebake = Boolean(
    curNarration &&
      origNarration &&
      (slideShiftSec !== 0 ||
        (curSlideSig && origSlideSig && curSlideSig !== origSlideSig) ||
        Boolean(curNarration.introBakedIntoVideo) !== Boolean(origNarration.introBakedIntoVideo))
  );

  const preservedCueEdits: Array<{ origMs: number; cue: any }> = [];
  if (curNarration && Array.isArray(curNarration.cues)) {
    for (const c of curNarration.cues) {
      const curSec = Number(c.videoStartMs ?? c.startMs ?? 0) / 1000;
      const origMs = Math.round(mapCurBodySecToOrig(curSec) * 1000);
      preservedCueEdits.push({ origMs, cue: c });
    }
  }

  // Restore .orig master files onto active files (keeping .orig intact for future selective restores)
  linkOrCopyFileSafe(origMp4Path, mp4Path);
  for (const [srcP, dstP] of [
    [origMomentsPath, path.join(sDir, "moments.json")],
    [origEditPlanPath, path.join(sDir, "edit-plan.json")],
    [origNarrationPath, path.join(sDir, "narration.json")],
    [path.join(sDir, "rendered.base.orig.json"), path.join(sDir, "rendered.base.json")],
  ] as const) {
    if (fs.existsSync(srcP)) {
      try {
        if (fs.existsSync(dstP)) fs.unlinkSync(dstP);
      } catch {}
      fs.copyFileSync(srcP, dstP);
    }
  }
  const origBaseMp4 = path.join(sDir, "rendered.base.orig.mp4");
  const curBaseMp4 = path.join(sDir, "rendered.base.mp4");
  if (fs.existsSync(origBaseMp4)) {
    linkOrCopyFileSafe(origBaseMp4, curBaseMp4);
  } else if (fs.existsSync(curBaseMp4)) {
    try {
      fs.unlinkSync(curBaseMp4);
    } catch {}
  }

  // Merge preserved blurRegions back onto restored .orig edit-plan.json
  const activeEditPlanPath = path.join(sDir, "edit-plan.json");
  const restoredEditPlan = readJsonSafe(activeEditPlanPath);
  if (restoredEditPlan && blurChangedSinceOrig) {
    restoredEditPlan.blurRegions = remappedOrigBlurs;
    fs.writeFileSync(activeEditPlanPath, JSON.stringify(restoredEditPlan, null, 2), "utf-8");
  }

  // Merge preserved narration settings & surviving cue edits back onto restored .orig narration.json
  let mergedOrigNarration: any = origNarration ? { ...origNarration } : undefined;
  if (mergedOrigNarration && curNarration) {
    mergedOrigNarration = {
      ...mergedOrigNarration,
      voice: curNarration.voice ?? mergedOrigNarration.voice,
      rate: curNarration.rate ?? mergedOrigNarration.rate,
      pitch: curNarration.pitch ?? mergedOrigNarration.pitch,
      style: curNarration.style ?? mergedOrigNarration.style,
      enabled: curNarration.enabled ?? mergedOrigNarration.enabled,
      showSubtitles: curNarration.showSubtitles ?? mergedOrigNarration.showSubtitles,
      showIntroToc: curNarration.showIntroToc ?? mergedOrigNarration.showIntroToc,
      introToc: curNarration.introToc ?? mergedOrigNarration.introToc,
      siteBrand: curNarration.siteBrand ?? mergedOrigNarration.siteBrand,
      briefHint: curNarration.briefHint ?? mergedOrigNarration.briefHint,
    };
    if (Array.isArray(mergedOrigNarration.cues)) {
      const usedIdx = new Set<number>();
      mergedOrigNarration.cues = mergedOrigNarration.cues.map((oc: any) => {
        const ocMs = Number(oc.videoStartMs ?? oc.startMs ?? 0);
        let bestIdx = -1;
        let bestDist = 801;
        for (let i = 0; i < preservedCueEdits.length; i++) {
          if (usedIdx.has(i)) continue;
          const p = preservedCueEdits[i];
          if (Boolean(p.cue.isIntro) !== Boolean(oc.isIntro)) continue;
          const d = Math.abs(p.origMs - ocMs);
          if (d < bestDist) {
            bestDist = d;
            bestIdx = i;
          }
        }
        if (bestIdx >= 0) {
          usedIdx.add(bestIdx);
          const edited = preservedCueEdits[bestIdx].cue;
          if ((edited.text || "").trim() !== (oc.text || "").trim()) {
            narrationTextModified = true;
          }
          return {
            ...oc,
            text: edited.text,
            audioFile: edited.audioFile ?? oc.audioFile,
            audioDurationMs: edited.audioDurationMs ?? oc.audioDurationMs,
            _ttsSig: edited._ttsSig ?? oc._ttsSig,
            extraHoldMs: edited.extraHoldMs ?? oc.extraHoldMs,
            holdAtStart: edited.holdAtStart ?? oc.holdAtStart,
          };
        }
        return oc;
      });
      // Preserve newly added user cues that weren't part of original .orig cues (excluding cues copied from deleted inserts)
      for (let i = 0; i < preservedCueEdits.length; i++) {
        if (usedIdx.has(i)) continue;
        const p = preservedCueEdits[i];
        const audioStr = String(p.cue.audioFile || "");
        if (audioStr.includes("/ins_") || p.cue.isIntro) continue;
        narrationTextModified = true;
        mergedOrigNarration.cues.push({
          ...p.cue,
          videoStartMs: p.origMs,
          startMs: p.origMs,
        });
      }
      mergedOrigNarration.cues.sort(
        (a: any, b: any) => Number(a.videoStartMs ?? a.startMs ?? 0) - Number(b.videoStartMs ?? b.startMs ?? 0)
      );
      mergedOrigNarration.cues = mergedOrigNarration.cues.map((c: any, idx: number) => ({ ...c, id: idx + 1 }));
    }
    saveNarrationFile(slug, mergedOrigNarration);
  }

  const bpCheck = readJsonSafe(path.join(sDir, "browse-plan.json"));
  const isMergedScenario = Array.isArray(bpCheck?.mergedFromSlugs) && bpCheck.mergedFromSlugs.length > 0;
  const skipFastSyncReason = blurChangedSinceOrig
    ? "편집 이후 블러 영역이 변경되어 렌더링된 영상의 고속 패치를 건너뛰었습니다. 재렌더링이 필요합니다."
    : undefined;

  if (remainingEntries.length === 0) {
    deleteVideoEditHistory(sDir);
    syncPublicRecordingCopy(slug, mp4Path);
    try {
      fs.writeFileSync(path.join(sDir, ".body_sync_needed"), new Date().toISOString(), "utf-8");
    } catch {}

    if (slideNeedsRebake && !isMergedScenario) {
      try {
        await bakeOpeningSlideIntoRecording(slug, { force: true });
      } catch (e) {
        console.warn("[SelectiveRestore] 오프닝 슬라이드 재합성 경고:", e);
      }
    }

    const outputMp4 = path.join(ROOT_DIR, "output", `${slug}.mp4`);
    const origRendered = path.join(sDir, "rendered.orig.mp4");
    let renderedVideoUpdated = false;
    let renderInvalidateReason = skipFastSyncReason;

    if (isMergedScenario) {
      try {
        linkOrCopyFileSafe(mp4Path, outputMp4);
        linkOrCopyFileSafe(mp4Path, path.join(sDir, "merged.orig.mp4"));
        renderedVideoUpdated = true;
      } catch {}
    } else if (!skipFastSyncReason && options?.fastSyncRendered !== false) {
      if (!narrationTextModified && !slideNeedsRebake && fs.existsSync(origRendered)) {
        linkOrCopyFileSafe(origRendered, outputMp4);
        renderedVideoUpdated = fs.existsSync(outputMp4);
      } else if (fs.existsSync(curBaseMp4) && fs.existsSync(path.join(sDir, "rendered.base.json"))) {
        const fastRes = await fastApplyNarrationToRenderedMp4(slug).catch(() => ({ updated: false }));
        renderedVideoUpdated = Boolean(fastRes?.updated);
        if (!renderedVideoUpdated) {
          renderInvalidateReason = "대본/홀드/슬라이드 변경으로 렌더링된 MP4 고속 재조립이 불가해 재렌더링이 필요합니다.";
        }
      }
    }

    if (!renderedVideoUpdated && !isMergedScenario) {
      for (const stalePath of [outputMp4, curBaseMp4, path.join(sDir, "rendered.base.json")]) {
        if (fs.existsSync(stalePath)) {
          try {
            fs.unlinkSync(stalePath);
          } catch {}
        }
      }
    }

    const newDurSec = probeVideoDurationSec(mp4Path);
    onProgress?.(100, renderedVideoUpdated ? "선택 구간 복원 완료 (최종 MP4 반영됨)" : "선택 구간 복원 완료!");
    return {
      success: true,
      oldDurationSec: oldDurSec,
      newDurationSec: newDurSec,
      cutDurationSec: Number((oldDurSec - newDurSec).toFixed(3)),
      renderedVideoUpdated,
      ...(renderInvalidateReason ? { renderInvalidateReason } : {}),
      editStatus: getVideoEditStatus(slug),
      moments: readJsonSafe(path.join(sDir, "moments.json")),
      editPlan: readJsonSafe(path.join(sDir, "edit-plan.json")),
      narration: readJsonSafe(path.join(sDir, "narration.json")),
    };
  }

  // Replay remaining edits from clean .orig state in a single pass for cuts + sequential extends/inserts
  const remainingCuts = remainingEntries
    .filter((e) => e.kind === "cut" && Number(e.origEndSec) > Number(e.origStartSec))
    .sort((a, b) => Number(a.origStartSec) - Number(b.origStartSec));
  const remainingInsertions = remainingEntries
    .filter((e) => (e.kind === "extend" || e.kind === "insert") && Number(e.deltaSec) > 0)
    .sort((a, b) => Number(a.origAtSec || 0) - Number(b.origAtSec || 0));

  const hasRemainingInserts = remainingInsertions.some((e) => e.kind === "insert");
  let latestResult: VideoCutResult | null = null;
  const wantFastSync = options?.fastSyncRendered !== false && !skipFastSyncReason && !hasRemainingInserts;
  const effectiveSkipReason =
    skipFastSyncReason ||
    (hasRemainingInserts ? "삽입된 녹화 구간이 포함되어 있어 최종 MP4 재렌더링이 필요합니다." : undefined);

  if (remainingCuts.length > 0) {
    latestResult = await cutVideoSegments(
      slug,
      remainingCuts.map((c) => ({ startSec: Number(c.origStartSec), endSec: Number(c.origEndSec) })),
      onProgress,
      {
        fastSyncRendered: remainingInsertions.length === 0 && wantFastSync,
        skipHistoryAndBackup: true,
        skipFastSyncReason: effectiveSkipReason,
      }
    );
  }

  let addedDeltaSoFar = 0;
  for (let i = 0; i < remainingInsertions.length; i++) {
    const ins = remainingInsertions[i];
    const mappedAt = mapOrigSecToCurrentSec(Number(ins.origAtSec || 0), remainingCuts) + addedDeltaSoFar;
    const isLast = i === remainingInsertions.length - 1;
    const clipCuts = getClipCutsForParent(ins.id, remainingEntries);
    if (ins.kind === "insert") {
      latestResult = await insertVideoClip(
        slug,
        {
          atSec: mappedAt,
          sourceSlug: String(ins.sourceSlug || ""),
          srcStartSec: ins.srcStartSec,
          srcEndSec: ins.srcEndSec,
          useBodyOnly: ins.useBodyOnly,
          includeNarration: ins.includeNarration,
          includeBlurs: ins.includeBlurs,
          skipHistoryAndBackup: true,
        },
        onProgress
      );
    } else {
      latestResult = await extendVideoSegment(slug, mappedAt, Number(ins.deltaSec), onProgress, {
        fastSyncRendered: isLast && clipCuts.length === 0 && wantFastSync,
        skipHistoryAndBackup: true,
        skipFastSyncReason: effectiveSkipReason,
      });
    }
    let thisEffectiveDelta = Number(latestResult.extendDurationSec ?? ins.deltaSec ?? 0);
    if (clipCuts.length > 0) {
      const cutRangesForThisClip = clipCuts.map((cc) => ({
        startSec: Number((mappedAt + cc.clipStartSec).toFixed(3)),
        endSec: Number((mappedAt + cc.clipEndSec).toFixed(3)),
      }));
      latestResult = await cutVideoSegments(slug, cutRangesForThisClip, onProgress, {
        fastSyncRendered: isLast && wantFastSync,
        skipHistoryAndBackup: true,
        skipFastSyncReason: effectiveSkipReason,
      });
      const cutRemoved = clipCuts.reduce((acc, cc) => acc + Math.max(0, cc.clipEndSec - cc.clipStartSec), 0);
      thisEffectiveDelta = Math.max(0, thisEffectiveDelta - cutRemoved);
    }
    addedDeltaSoFar += thisEffectiveDelta;
  }

  writeVideoEditHistory(sDir, {
    version: 1,
    originalDurationSec: origDurSec,
    ...(history.origBakedIntroSec !== undefined
      ? { origBakedIntroSec: history.origBakedIntroSec }
      : { origBakedIntroSec: origBakedSec }),
    entries: remainingEntries,
  });

  if (!latestResult) {
    throw new Error("남은 편집 이력을 재적용하지 못했습니다.");
  }

  if (slideNeedsRebake && !isMergedScenario) {
    try {
      fs.writeFileSync(path.join(sDir, ".body_sync_needed"), new Date().toISOString(), "utf-8");
      await bakeOpeningSlideIntoRecording(slug, { force: true });
      if (wantFastSync && fs.existsSync(curBaseMp4) && fs.existsSync(path.join(sDir, "rendered.base.json"))) {
        const fastRes = await fastApplyNarrationToRenderedMp4(slug).catch(() => ({ updated: false }));
        latestResult.renderedVideoUpdated = Boolean(fastRes?.updated);
      } else {
        latestResult.renderedVideoUpdated = false;
      }
      if (!latestResult.renderedVideoUpdated) {
        const outputMp4 = path.join(ROOT_DIR, "output", `${slug}.mp4`);
        for (const stalePath of [outputMp4, curBaseMp4, path.join(sDir, "rendered.base.json")]) {
          if (fs.existsSync(stalePath)) {
            try {
              fs.unlinkSync(stalePath);
            } catch {}
          }
        }
        if (!latestResult.renderInvalidateReason) {
          latestResult.renderInvalidateReason =
            "오프닝 슬라이드 변경으로 렌더링된 MP4 고속 재조립이 불가해 재렌더링이 필요합니다.";
        }
      }
      latestResult.newDurationSec = probeVideoDurationSec(mp4Path);
      latestResult.moments = readJsonSafe(path.join(sDir, "moments.json"));
      latestResult.editPlan = readJsonSafe(path.join(sDir, "edit-plan.json"));
      latestResult.narration = readJsonSafe(path.join(sDir, "narration.json"));
    } catch (e) {
      console.warn("[SelectiveRestore] 남은 컷 후 오프닝 슬라이드 재합성 경고:", e);
    }
  }

  return {
    ...latestResult,
    oldDurationSec: oldDurSec,
    cutDurationSec: Number((oldDurSec - latestResult.newDurationSec).toFixed(3)),
    editStatus: getVideoEditStatus(slug),
  };
}

interface ProbedStreamMeta {
  durationSec: number;
  width: number;
  height: number;
  videoCodec: string;
  pixFmt: string;
  rFrameRate: string;
  timeBase: string;
  hasAudio: boolean;
  audioCodec: string;
  sampleRate: number;
  channels: number;
}

function parseFrameRateNum(rFrameRate: string): number {
  const raw = String(rFrameRate || "").trim();
  if (!raw) return 60;
  const parts = raw.split("/");
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
      return num / den;
    }
  }
  const f = Number(raw);
  return Number.isFinite(f) && f > 0 ? f : 60;
}

function parseTimeBaseTimescale(timeBase: string): number | undefined {
  const m = String(timeBase || "").trim().match(/^1\/(\d+)$/);
  if (!m) return undefined;
  const ts = Number(m[1]);
  return Number.isFinite(ts) && ts > 0 ? ts : undefined;
}

function resolveTargetMergeFps(metas: ProbedStreamMeta[]): 30 | 60 {
  const all30 = metas.length > 0 && metas.every((m) => parseFrameRateNum(m.rFrameRate) <= 35);
  return all30 ? 30 : 60;
}

function probeClipMeta(mp4Path: string): ProbedStreamMeta {
  const durationSec = probeVideoDurationSec(mp4Path);
  let width = 1920;
  let height = 1080;
  let videoCodec = "h264";
  let pixFmt = "yuv420p";
  let rFrameRate = "30/1";
  let timeBase = "";
  let hasAudio = false;
  let audioCodec = "";
  let sampleRate = 0;
  let channels = 0;

  try {
    const res = spawnSync(
      "ffprobe",
      [
        "-v",
        "error",
        "-show_entries",
        "stream=codec_name,codec_type,width,height,pix_fmt,r_frame_rate,time_base,sample_rate,channels",
        "-of",
        "json",
        mp4Path,
      ],
      { encoding: "utf-8", windowsHide: true }
    );
    if (res.status === 0 && res.stdout) {
      const parsed = JSON.parse(res.stdout);
      const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
      for (const s of streams) {
        if (s.codec_type === "video") {
          width = Number(s.width || 1920);
          height = Number(s.height || 1080);
          videoCodec = String(s.codec_name || "h264");
          if (s.pix_fmt) pixFmt = String(s.pix_fmt);
          if (s.r_frame_rate) rFrameRate = String(s.r_frame_rate);
          if (s.time_base) timeBase = String(s.time_base);
        } else if (s.codec_type === "audio") {
          hasAudio = true;
          if (s.codec_name) audioCodec = String(s.codec_name);
          if (s.sample_rate) sampleRate = Number(s.sample_rate);
          if (s.channels) channels = Number(s.channels);
        }
      }
    }
  } catch {}

  return { durationSec, width, height, videoCodec, pixFmt, rFrameRate, timeBase, hasAudio, audioCodec, sampleRate, channels };
}

export function canUseFastCopyConcat(
  clips: { meta: ProbedStreamMeta }[],
  targetW: number,
  targetH: number,
  targetFps: 30 | 60
): boolean {
  if (!Array.isArray(clips) || clips.length < 2) return false;
  const first = clips[0].meta;
  if (!first.timeBase) return false;
  for (const c of clips) {
    const m = c.meta;
    if (m.width !== targetW || m.height !== targetH) return false;
    if (m.videoCodec !== "h264" || m.pixFmt !== first.pixFmt) return false;
    if (m.timeBase !== first.timeBase) return false;
    if (Math.abs(parseFrameRateNum(m.rFrameRate) - targetFps) > 1.5) return false;
    if (!m.hasAudio || m.audioCodec !== "aac" || m.sampleRate !== 48000 || m.channels !== 2) {
      return false;
    }
  }
  return true;
}

async function concatClipsFastOrReencode(params: {
  clips: { slug: string; mp4Path: string; meta: ProbedStreamMeta }[];
  tmpOutPath: string;
  targetW: number;
  targetH: number;
  targetFps: 30 | 60;
  errorLabel: string;
  onProgress?: (percent: number, stage: string) => void;
  progressRange?: [number, number];
  registerChild?: (child: ChildProcess | null) => void;
}): Promise<{ usedFastCopy: boolean }> {
  const {
    clips,
    tmpOutPath,
    targetW,
    targetH,
    targetFps,
    errorLabel,
    onProgress,
    progressRange = [38, 90],
    registerChild,
  } = params;
  const expectedDurSec = clips.reduce((acc, c) => acc + Math.max(0, c.meta.durationSec), 0);
  const expectedOutMs = Math.max(1000, expectedDurSec * 1000);
  const [startPct, endPct] = progressRange;

  throwIfMergeCancelled();

  if (canUseFastCopyConcat(clips, targetW, targetH, targetFps)) {
    const concatListPath = `${tmpOutPath}.concat.txt`;
    const listLines = clips.map((c) => `file '${c.mp4Path.replace(/'/g, "'\\''")}'`);
    fs.writeFileSync(concatListPath, listLines.join("\n"), "utf-8");
    onProgress?.(startPct, "무손실 고속 병합(FastCopy) 진행 중...");
    try {
      const fastRes = await runCommandAsync(
        "ffmpeg",
        [
          "-y",
          "-v",
          "error",
          "-f",
          "concat",
          "-safe",
          "0",
          "-i",
          concatListPath,
          "-c",
          "copy",
          "-movflags",
          "+faststart",
          tmpOutPath,
        ],
        { onSpawn: registerChild }
      );
      throwIfMergeCancelled();
      if (fastRes.status === 0 && fs.existsSync(tmpOutPath)) {
        const fastDur = probeVideoDurationSec(tmpOutPath);
        const tolSec = Math.max(2.0, clips.length * 0.8);
        if (fastDur > 0.5 && Math.abs(fastDur - expectedDurSec) <= tolSec) {
          onProgress?.(endPct, "무손실 고속 병합(FastCopy) 완료");
          return { usedFastCopy: true };
        }
        console.warn(
          `[Video Merge FastCopy] 길이 검증 편차로 재인코딩 전환 (actual=${fastDur}s, expected=${expectedDurSec.toFixed(2)}s)`
        );
      } else {
        console.warn(`[Video Merge FastCopy] 실패로 재인코딩 전환:`, fastRes.stderr || `code=${fastRes.status}`);
      }
      try {
        if (fs.existsSync(tmpOutPath)) fs.unlinkSync(tmpOutPath);
      } catch {}
    } finally {
      try {
        if (fs.existsSync(concatListPath)) fs.unlinkSync(concatListPath);
      } catch {}
    }
  }

  throwIfMergeCancelled();
  onProgress?.(startPct, `영상 재인코딩 병합 중 (0% · 0/${Math.round(expectedDurSec)}초)`);

  const inputArgs: string[] = ["-y", "-v", "error", "-progress", "pipe:1", "-nostats"];
  for (const item of clips) {
    inputArgs.push("-i", item.mp4Path);
  }

  const filterParts: string[] = [];
  const concatInputs: string[] = [];

  clips.forEach((item, idx) => {
    filterParts.push(
      `[${idx}:v]scale=${targetW}:${targetH}:force_original_aspect_ratio=decrease,pad=${targetW}:${targetH}:(ow-iw)/2:(oh-ih)/2,fps=${targetFps},format=yuv420p,setpts=PTS-STARTPTS[v${idx}]`
    );
    if (item.meta.hasAudio) {
      filterParts.push(
        `[${idx}:a]aformat=sample_rates=48000:channel_layouts=stereo,asetpts=PTS-STARTPTS[a${idx}]`
      );
    } else {
      const dur = Math.max(0.2, item.meta.durationSec).toFixed(3);
      filterParts.push(
        `anullsrc=channel_layout=stereo:sample_rate=48000,atrim=0:${dur},asetpts=PTS-STARTPTS[a${idx}]`
      );
    }
    concatInputs.push(`[v${idx}][a${idx}]`);
  });

  filterParts.push(`${concatInputs.join("")}concat=n=${clips.length}:v=1:a=1[outv][outa]`);

  const reencodeArgs = [
    ...inputArgs,
    "-filter_complex",
    filterParts.join(";"),
    "-map",
    "[outv]",
    "-map",
    "[outa]",
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "18",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-b:a",
    "192k",
    "-movflags",
    "+faststart",
    tmpOutPath,
  ];

  let lastReportedPct = startPct;
  const ffRes = await runCommandAsync("ffmpeg", reencodeArgs, {
    onSpawn: registerChild,
    onStdoutChunk: (chunk) => {
      const ratio = extractFfmpegProgressRatio(chunk, expectedOutMs);
      if (ratio !== null) {
        const mappedPct = Math.min(endPct, Math.max(startPct, Math.round(startPct + ratio * (endPct - startPct))));
        if (mappedPct >= lastReportedPct + 2 || ratio >= 0.99) {
          lastReportedPct = mappedPct;
          const encodePct = Math.min(100, Math.round(ratio * 100));
          const encodedSec = Math.min(Math.round(expectedDurSec), Math.round(ratio * expectedDurSec));
          onProgress?.(
            mappedPct,
            `영상 재인코딩 병합 중 (${encodePct}% · ${encodedSec}/${Math.round(expectedDurSec)}초)`
          );
        }
      }
    },
  });
  throwIfMergeCancelled();
  if (ffRes.status !== 0 || !fs.existsSync(tmpOutPath)) {
    throw new Error(`${errorLabel}: ${ffRes.stderr || "알 수 없는 오류"}`);
  }
  return { usedFastCopy: false };
}

function mapRawFrameToCompFrame(rawFrame: number, editPlan: any): number {
  const regions = editPlan?.timeRegions;
  if (!Array.isArray(regions) || regions.length === 0) {
    return rawFrame;
  }
  for (const r of regions) {
    const vStart = Number(r.videoStartFrame || 0);
    const vEnd = Number(r.videoEndFrame || 0);
    const cStart = Number(r.compStartFrame || 0);
    const cEnd = Number(r.compEndFrame || 0);
    if (rawFrame >= vStart && rawFrame <= vEnd) {
      const vSpan = vEnd - vStart;
      if (vSpan <= 0) return cStart;
      const ratio = (rawFrame - vStart) / vSpan;
      return Math.round(cStart + ratio * (cEnd - cStart));
    }
  }
  const last = regions[regions.length - 1];
  if (rawFrame > Number(last.videoEndFrame || 0)) {
    return Number(last.compEndFrame || 0) + (rawFrame - Number(last.videoEndFrame || 0));
  }
  return rawFrame;
}

async function mixScenarioNarrationAudioIntoRawVideoAsync(
  slug: string,
  rawMp4Path: string,
  outTempMp4Path: string,
  cuesFilter?: (cue: any) => boolean,
  delayOffsetMs: number = 0
): Promise<string> {
  const sDir = path.join(DATA_DIR, slug);
  const narration = getNarration(slug);
  if (!narration || !Array.isArray(narration.cues) || narration.cues.length === 0) {
    return rawMp4Path;
  }

  const cuesToUse = cuesFilter ? narration.cues.filter(cuesFilter) : narration.cues;
  const audioInputs: { path: string; delayMs: number }[] = [];
  for (let i = 0; i < cuesToUse.length; i++) {
    const c = cuesToUse[i];
    if (!c.audioFile) continue;
    const mp3Path = path.join(sDir, "audio", path.basename(c.audioFile));
    if (fs.existsSync(mp3Path)) {
      const origStart = Number(c.videoStartMs ?? c.startMs ?? 0);
      const delayMs = Math.max(0, Math.round(origStart - delayOffsetMs));
      audioInputs.push({ path: mp3Path, delayMs });
    }
  }

  if (audioInputs.length === 0) {
    return rawMp4Path;
  }

  const meta = probeClipMeta(rawMp4Path);
  const durStr = Math.max(1.0, meta.durationSec).toFixed(3);
  const args: string[] = ["-y", "-v", "error", "-i", rawMp4Path];
  for (const ai of audioInputs) {
    args.push("-i", ai.path);
  }

  const filterParts: string[] = [
    `anullsrc=channel_layout=stereo:sample_rate=48000,atrim=0:${durStr},asetpts=PTS-STARTPTS[abg]`,
  ];
  const mixLabels: string[] = ["[abg]"];
  audioInputs.forEach((ai, idx) => {
    const inIdx = idx + 1;
    const d = ai.delayMs;
    filterParts.push(
      `[${inIdx}:a]aformat=sample_rates=48000:channel_layouts=stereo,adelay=${d}|${d}[a${inIdx}]`
    );
    mixLabels.push(`[a${inIdx}]`);
  });
  filterParts.push(
    `${mixLabels.join("")}amix=inputs=${mixLabels.length}:duration=first:dropout_transition=0,volume=${mixLabels.length}[outa]`
  );

  args.push(
    "-filter_complex",
    filterParts.join(";"),
    "-map",
    "0:v:0",
    "-map",
    "[outa]",
    "-c:v",
    "copy",
    "-c:a",
    "aac",
    "-b:a",
    "192k",
    "-movflags",
    "+faststart",
    outTempMp4Path
  );

  const res = await runCommandAsync("ffmpeg", args);
  if (res.status === 0 && fs.existsSync(outTempMp4Path)) {
    return outTempMp4Path;
  }
  return rawMp4Path;
}

async function getScenarioPureBodyVideoAsync(
  slug: string,
  targetSlug: string,
  outputDir: string,
  tempCleanupFiles: string[]
): Promise<{ bodyMp4Path: string; introDurationMs: number }> {
  const scDir = path.join(DATA_DIR, slug);
  const rawRecMp4Path = path.join(scDir, "recording.mp4");
  const bodyMp4Path = path.join(scDir, "recording.body.mp4");
  const chNarration = getNarration(slug);
  const hasIntroBaked = Boolean(
    chNarration?.introBakedIntoVideo && Number(chNarration?.bakedIntroDurationMs || 0) > 0
  );
  const introDurationMs = hasIntroBaked ? Number(chNarration!.bakedIntroDurationMs) : 0;

  await ensureSyncedPureBody(slug);
  if (fs.existsSync(bodyMp4Path)) {
    return { bodyMp4Path, introDurationMs };
  }
  if (fs.existsSync(rawRecMp4Path)) {
    if (introDurationMs > 0) {
      const ss = (introDurationMs / 1000).toFixed(3);
      const trimmedTmp = path.join(outputDir, `${targetSlug}_${slug}_body_extracted.mp4`);
      tempCleanupFiles.push(trimmedTmp);
      await runCommandAsync("ffmpeg", ["-y", "-v", "error", "-ss", ss, "-i", rawRecMp4Path, "-c", "copy", trimmedTmp]);
      if (fs.existsSync(trimmedTmp)) {
        return { bodyMp4Path: trimmedTmp, introDurationMs };
      }
    }
    return { bodyMp4Path: rawRecMp4Path, introDurationMs: 0 };
  }
  throw new Error(`'${slug}' 시나리오의 영상 파일이 없습니다.`);
}

async function mergeAsSingleVideo(params: {
  rawSlugs: string[];
  targetSlug: string;
  mergedDataDir: string;
  mergedAudioDir: string;
  publicNarrationDir: string;
  outputDir: string;
  tempCleanupFiles: string[];
  reportProgress?: (percent: number, stage: string) => void;
  registerChild?: (child: ChildProcess | null) => void;
}): Promise<VideoMergeResult> {
  const {
    rawSlugs,
    targetSlug,
    mergedDataDir,
    mergedAudioDir,
    publicNarrationDir,
    outputDir,
    tempCleanupFiles,
    reportProgress,
    registerChild,
  } = params;

  // 1. Prepare source body clips
  const sourceFiles: {
    slug: string;
    mp4Path: string;
    meta: ProbedStreamMeta;
    bodyDurationSec: number;
    introDurationMs: number;
  }[] = [];

  for (let sIdx = 0; sIdx < rawSlugs.length; sIdx++) {
    const slug = rawSlugs[sIdx];
    throwIfMergeCancelled();
    const prepPct = Math.round(6 + (sIdx / Math.max(1, rawSlugs.length)) * 14);
    reportProgress?.(prepPct, `챕터 본문 준비 중 (${sIdx + 1}/${rawSlugs.length}: ${slug})`);
    const bodyInfo = await getScenarioPureBodyVideoAsync(slug, targetSlug, outputDir, tempCleanupFiles);
    throwIfMergeCancelled();
    const mixedTmp = path.join(outputDir, `${targetSlug}_ch_${slug}_body_mixed.mp4`);
    const finalMp4 = await mixScenarioNarrationAudioIntoRawVideoAsync(
      slug,
      bodyInfo.bodyMp4Path,
      mixedTmp,
      (c) => !c.isIntro,
      bodyInfo.introDurationMs
    );
    throwIfMergeCancelled();
    if (finalMp4 === mixedTmp) tempCleanupFiles.push(mixedTmp);
    const meta = probeClipMeta(finalMp4);
    if (meta.durationSec <= 0.1) {
      throw new Error(`'${slug}' 본문 영상의 길이를 읽을 수 없습니다.`);
    }
    sourceFiles.push({
      slug,
      mp4Path: finalMp4,
      meta,
      bodyDurationSec: meta.durationSec,
      introDurationMs: bodyInfo.introDurationMs,
    });
  }

  // 2. Build Single Unified Opening Slide
  const siteBrand = await ensureSiteBrandForScenario(rawSlugs[0]);
  let voice = "ko-KR-SunHiNeural";
  let rate = "+5%";
  let pitch = "+0Hz";
  let style: any = "manual";

  const chapterShortNames: string[] = [];
  const singleTocItems: IntroTocItem[] = [];

  rawSlugs.forEach((slug, idx) => {
    const chNarration = getNarration(slug);
    if (idx === 0 && chNarration) {
      if (chNarration.voice) voice = chNarration.voice;
      if (chNarration.rate) rate = chNarration.rate;
      if (chNarration.pitch) pitch = chNarration.pitch;
      if (chNarration.style) style = chNarration.style;
    }
    const chTitle =
      chNarration?.introToc?.title && !/^live\s+demo\s+\d+$/i.test(chNarration.introToc.title)
        ? chNarration.introToc.title
        : slug.replace(/[-_]+/g, " ");
    const chSummary =
      chNarration?.introToc?.summary ||
      (Array.isArray(chNarration?.introToc?.items) && chNarration!.introToc!.items.length > 0
        ? chNarration!.introToc!.items.map((it) => it.title || it.description).slice(0, 3).join(", ") +
          " 과정을 안내합니다."
        : `${chTitle}의 주요 기능과 처리 절차를 진행합니다.`);

    chapterShortNames.push(chTitle);
    singleTocItems.push({
      title: `${idx + 1}단계: ${chTitle}`,
      description: chSummary,
    });
  });

  const shortModuleLabels = chapterShortNames.map((name) => {
    const cleaned = name
      .replace(/\s*(?:사용\s*매뉴얼|매뉴얼|가이드|안내)+$/g, "")
      .replace(/\s+(?:및|와|과)$/g, "")
      .trim();
    return cleaned || name;
  });

  const firstMeta = sourceFiles[0].meta;
  const targetW = Math.floor((firstMeta.width || 1920) / 2) * 2;
  const targetH = Math.floor((firstMeta.height || 1080) / 2) * 2;
  const targetFps = resolveTargetMergeFps(sourceFiles.map((s) => s.meta));
  const targetTimescale = parseTimeBaseTimescale(firstMeta.timeBase);

  const unifiedTitle =
    shortModuleLabels.length <= 2
      ? `${shortModuleLabels.join(" 및 ")} 매뉴얼`
      : `${shortModuleLabels[0]} 외 ${shortModuleLabels.length - 1}개 과정 통합 매뉴얼`;

  const singleOpeningText = `${siteBrand.siteName} ${unifiedTitle} 안내 영상을 시작합니다. ${shortModuleLabels.join(
    ", "
  )} 순서로 진행됩니다.`;

  const singleAudioFileName = "single_intro.mp3";
  const singleAudioMp3Path = path.join(mergedAudioDir, singleAudioFileName);
  const publicSingleAudioPath = path.join(publicNarrationDir, singleAudioFileName);

  throwIfMergeCancelled();
  reportProgress?.(22, "통합 오프닝 안내 음성(TTS) 생성 중...");

  try {
    await runCommandAsync(
      "python",
      [
        "-m",
        "edge_tts",
        "--voice",
        voice,
        `--rate=${rate}`,
        `--pitch=${pitch}`,
        "--text",
        singleOpeningText,
        "--write-media",
        singleAudioMp3Path,
      ],
      { cwd: ROOT_DIR, timeoutMs: 25000, onSpawn: registerChild }
    );
    if (fs.existsSync(singleAudioMp3Path)) {
      fs.copyFileSync(singleAudioMp3Path, publicSingleAudioPath);
    }
  } catch (ttsErr) {
    console.warn("[Single Intro TTS] 오프닝 음성 합성 경고:", ttsErr);
  }

  throwIfMergeCancelled();
  reportProgress?.(28, "통합 오프닝 슬라이드 영상 인코딩 중...");

  const singleAudioDurSec = fs.existsSync(singleAudioMp3Path)
    ? probeVideoDurationSec(singleAudioMp3Path) || 4.2
    : 4.0;
  const singleDurationSec = Number(Math.max(4.0, singleAudioDurSec + 0.6).toFixed(3));
  const singleDurationMs = Math.round(singleDurationSec * 1000);

  const singleSlidePngPath = path.join(mergedDataDir, "single-intro-slide.png");
  const singleSlideMp4Path = path.join(outputDir, `${targetSlug}_single_intro.mp4`);
  tempCleanupFiles.push(singleSlideMp4Path);

  const singleTocConfig: IntroTocConfig = {
    enabled: true,
    badge: siteBrand.manualBadge || resolveCoverSlideCopy(siteBrand).title,
    title: unifiedTitle,
    summary: `총 ${rawSlugs.length}개 단계(${shortModuleLabels.join(" ➜ ")})의 상세 사용 방법을 순서대로 안내합니다.`,
    items: singleTocItems.slice(0, 8),
    siteBrand,
  };

  const singleSlideHtml = buildSlideHtmlDocument({
    toc: singleTocConfig,
    siteBrand,
    width: targetW,
    height: targetH,
    mode: "detail",
    subtitleText: singleOpeningText,
  });
  await renderSlideHtmlToPng(singleSlideHtml, singleSlidePngPath, targetW, targetH);

  await encodeSlidePngToMp4Async({
    pngPath: singleSlidePngPath,
    outMp4Path: singleSlideMp4Path,
    durationSec: singleDurationSec,
    width: targetW,
    height: targetH,
    fps: targetFps,
    pixFmt: firstMeta.pixFmt,
    videoTrackTimescale: targetTimescale,
    audioMp3Path: fs.existsSync(singleAudioMp3Path) ? singleAudioMp3Path : undefined,
  });

  // 3. Concat all clips: [Single Intro Slide] + [Slug 1 Body] + [Slug 2 Body] + ...
  const singleSlideClipMeta = probeClipMeta(singleSlideMp4Path);
  const allClipsToConcat: { slug: string; mp4Path: string; meta: ProbedStreamMeta }[] = [
    { slug: "__single_intro__", mp4Path: singleSlideMp4Path, meta: singleSlideClipMeta },
    ...sourceFiles.map((s) => ({ slug: s.slug, mp4Path: s.mp4Path, meta: s.meta })),
  ];

  const outMp4Path = path.join(outputDir, `${targetSlug}.mp4`);
  const tmpOutPath = path.join(outputDir, `${targetSlug}_concat_tmp.mp4`);
  tempCleanupFiles.push(tmpOutPath);

  let usedFastCopy = false;
  try {
    const concatRes = await concatClipsFastOrReencode({
      clips: allClipsToConcat,
      tmpOutPath,
      targetW,
      targetH,
      targetFps,
      errorLabel: "FFmpeg 단일 영상 병합 실패",
      onProgress: reportProgress,
      progressRange: [36, 90],
      registerChild,
    });
    usedFastCopy = concatRes.usedFastCopy;
  } finally {
    for (const tf of tempCleanupFiles) {
      if (tf === tmpOutPath && !activeMergeCancelled) continue;
      try {
        if (fs.existsSync(tf)) fs.unlinkSync(tf);
      } catch {}
    }
  }

  throwIfMergeCancelled();
  reportProgress?.(92, "병합 타임라인 및 자막/오디오 메타데이터 저장 중...");
  replaceFileSafeWindows(tmpOutPath, outMp4Path);

  const mergedRecordingPath = path.join(mergedDataDir, "recording.mp4");
  const mergedOrigPath = path.join(mergedDataDir, "merged.orig.mp4");
  try {
    linkOrCopyFileSafe(outMp4Path, mergedRecordingPath);
    linkOrCopyFileSafe(outMp4Path, mergedOrigPath);
    syncPublicRecordingCopy(targetSlug, mergedRecordingPath);
  } catch {}

  // 4. Timeline Mapping
  const fps = targetFps;
  const totalFrontIntroMs = singleDurationMs;
  let cumulativeMs = totalFrontIntroMs;
  let cumulativeFrames = Math.round(singleDurationSec * fps);

  const combinedActions: any[] = [];
  const combinedMoments: any[] = [];
  const combinedSegments: any[] = [];
  const combinedCues: any[] = [
    {
      id: 1,
      isIntro: true,
      text: singleOpeningText,
      startMs: 200,
      endMs: Math.max(1500, singleDurationMs - 200),
      videoStartMs: 200,
      videoEndMs: singleDurationMs,
      compStartMs: 200,
      compEndMs: Math.max(1500, singleDurationMs - 200),
      audioDurationMs: Math.round(singleAudioDurSec * 1000),
      autoHoldMs: 0,
      extraHoldMs: 0,
      effectiveDeltaMs: 0,
      playbackRate: 1.0,
      audioFile: fs.existsSync(singleAudioMp3Path)
        ? `narration/${targetSlug}/${singleAudioFileName}`
        : undefined,
    },
  ];
  let firstBaseUrl = "";

  for (let chapterIdx = 0; chapterIdx < sourceFiles.length; chapterIdx++) {
    const item = sourceFiles[chapterIdx];
    const chSlug = item.slug;
    const chDir = path.join(DATA_DIR, chSlug);
    const chDurSec = item.meta.durationSec;
    const chDurMs = Math.round(chDurSec * 1000);
    const chDurFrames = Math.round(chDurSec * fps);
    const introOffsetMs = item.introDurationMs;

    const readJson = (f: string) => {
      const p = path.join(chDir, f);
      if (!fs.existsSync(p)) return null;
      try {
        return JSON.parse(fs.readFileSync(p, "utf-8"));
      } catch {
        return null;
      }
    };

    const bp = readJson("browse-plan.json");
    const ep = readJson("edit-plan.json");
    const mmBody = readJson("moments.body.json");
    const mm = mmBody || readJson("moments.json");
    const nr = readJson("narration.json") || ep?.narration;

    if (bp) {
      if (!firstBaseUrl && bp.baseUrl) firstBaseUrl = bp.baseUrl;
      if (Array.isArray(bp.actions)) {
        bp.actions.forEach((act: any, idx: number) => {
          combinedActions.push({
            ...act,
            description:
              idx === 0
                ? `[${chapterIdx + 1}단계: ${chSlug}] ${act.description || act.type}`
                : act.description,
          });
        });
      }
    }

    if (mm && Array.isArray(mm.moments)) {
      const chFps = Number(ep?.fps || 60);
      for (const m of mm.moments) {
        let rawTsMs = Number(m.timestamp || 0);
        if (!mmBody && introOffsetMs > 0) {
          rawTsMs = Math.max(0, rawTsMs - introOffsetMs);
        }
        const rawFrame = Math.round((rawTsMs / 1000) * chFps);
        const compFrame = mapRawFrameToCompFrame(rawFrame, ep);
        const compTsMs = Math.min(chDurMs, Math.max(0, Math.round((compFrame / chFps) * 1000)));
        combinedMoments.push({
          ...m,
          id: combinedMoments.length + 1,
          timestamp: cumulativeMs + compTsMs,
          description: `[${chapterIdx + 1}단계: ${chSlug}] ${m.description || m.action || "동작"}`,
        });
      }
    } else {
      combinedMoments.push({
        id: combinedMoments.length + 1,
        action: "click",
        timestamp: cumulativeMs + 200,
        x: 960,
        y: 540,
        description: `🎬 ${chapterIdx + 1}단계 시작: ${chSlug}`,
      });
    }

    if (ep && Array.isArray(ep.segments)) {
      const segScale = fps / Math.max(1, Number(ep.fps || fps));
      for (const seg of ep.segments) {
        const sStart = Math.round(mapRawFrameToCompFrame(Number(seg.startFrame || 0), ep) * segScale);
        const sEnd = Math.round(mapRawFrameToCompFrame(Number(seg.endFrame || 0), ep) * segScale);
        if (sEnd > sStart) {
          combinedSegments.push({
            ...seg,
            startFrame: cumulativeFrames + Math.min(chDurFrames, sStart),
            endFrame: cumulativeFrames + Math.min(chDurFrames, sEnd),
            description: `[${chSlug}] ${seg.description || ""}`.trim(),
          });
        }
      }
    }

    if (nr && Array.isArray(nr.cues)) {
      const bodyCues = nr.cues.filter((c: any) => !c.isIntro);
      bodyCues.forEach((cue: any, cIdx: number) => {
        let cStartMs = Number(cue.compStartMs ?? cue.startMs ?? cue.videoStartMs ?? 0);
        let cEndMs = Number(cue.compEndMs ?? cue.endMs ?? cue.videoEndMs ?? cStartMs + 2500);
        if (!mmBody && introOffsetMs > 0) {
          cStartMs = Math.max(0, cStartMs - introOffsetMs);
          cEndMs = Math.max(cStartMs + 300, cEndMs - introOffsetMs);
        }
        const shiftedStartMs = cumulativeMs + Math.min(chDurMs, Math.max(0, cStartMs));
        const shiftedEndMs = cumulativeMs + Math.min(chDurMs, Math.max(cStartMs + 300, cEndMs));

        let newAudioFile = cue.audioFile;
        if (cue.audioFile) {
          const baseName = path.basename(cue.audioFile);
          const srcAudio = path.join(chDir, "audio", baseName);
          const newFileName = `step${chapterIdx + 1}_${String(cIdx + 1).padStart(2, "0")}_${baseName}`;
          if (fs.existsSync(srcAudio)) {
            try {
              const dstMergedAudio = path.join(mergedAudioDir, newFileName);
              try {
                if (fs.existsSync(dstMergedAudio)) fs.unlinkSync(dstMergedAudio);
              } catch {}
              fs.copyFileSync(srcAudio, dstMergedAudio);
              linkOrCopyFileSafe(dstMergedAudio, path.join(publicNarrationDir, newFileName));
              newAudioFile = `narration/${targetSlug}/${newFileName}`;
            } catch {}
          }
        }

        combinedCues.push({
          ...cue,
          id: combinedCues.length + 1,
          isIntro: false,
          startMs: shiftedStartMs,
          endMs: shiftedEndMs,
          videoStartMs: shiftedStartMs,
          videoEndMs: shiftedEndMs,
          compStartMs: shiftedStartMs,
          compEndMs: shiftedEndMs,
          autoHoldMs: 0,
          extraHoldMs: 0,
          audioFile: newAudioFile,
        });
      });
    }

    cumulativeMs += chDurMs;
    cumulativeFrames += chDurFrames;
  }

  const actualTotalDurSec = probeVideoDurationSec(outMp4Path) || Number((cumulativeMs / 1000).toFixed(3));
  const actualTotalMs = Math.round(actualTotalDurSec * 1000);
  const actualTotalFrames = Math.max(60, Math.round(actualTotalDurSec * fps));

  const mergedBrowsePlan = {
    baseUrl: firstBaseUrl || "",
    viewport: { width: 1920, height: 1080 },
    recordedByEyedropper: true,
    mergedFromSlugs: rawSlugs,
    mergeMode: "single",
    actions:
      combinedActions.length > 0
        ? combinedActions
        : rawSlugs.map((s, idx) => ({
            type: "click",
            description: `🔗 ${idx + 1}단계: ${s}`,
          })),
  };
  fs.writeFileSync(
    path.join(mergedDataDir, "browse-plan.json"),
    JSON.stringify(mergedBrowsePlan, null, 2),
    "utf-8"
  );

  const mergedMomentsFile = {
    moments: combinedMoments,
    cursorTrajectory: [],
    metadata: {
      totalDurationMs: actualTotalMs,
      calibratedToVideoDurationMs: actualTotalMs,
      viewportWidth: 1920,
      viewportHeight: 1080,
      viewport: { width: 1920, height: 1080 },
      recordedAt: new Date().toISOString(),
      mergedFromSlugs: rawSlugs,
      mergeMode: "single",
    },
  };
  fs.writeFileSync(
    path.join(mergedDataDir, "moments.json"),
    JSON.stringify(mergedMomentsFile, null, 2),
    "utf-8"
  );

  const mergedNarrationFile = {
    slug: targetSlug,
    enabled: true,
    showSubtitles: true,
    showIntroToc: true,
    introToc: singleTocConfig,
    siteBrand,
    introBakedIntoVideo: true,
    bakedIntroDurationMs: totalFrontIntroMs,
    mergedFromSlugs: rawSlugs,
    mergeMode: "single",
    style,
    voice,
    rate,
    pitch,
    cues: combinedCues,
    updatedAt: new Date().toISOString(),
  };

  fs.writeFileSync(
    path.join(mergedDataDir, "merged.orig.json"),
    JSON.stringify(
      {
        mergedFromSlugs: rawSlugs,
        mergeMode: "single",
        totalFrontIntroMs,
        cues: combinedCues,
      },
      null,
      2
    ),
    "utf-8"
  );
  saveNarrationFile(targetSlug, mergedNarrationFile as any);

  const mergedEditPlan: any = {
    fps,
    width: 1920,
    height: 1080,
    totalDurationFrames: actualTotalFrames,
    rawDurationFrames: actualTotalFrames,
    segments: combinedSegments,
    cursorStyle: {
      size: 24,
      color: "#000000",
      rippleColor: "rgba(59, 130, 246, 0.45)",
      rippleRadius: 36,
    },
    narration: mergedNarrationFile,
  };
  fs.writeFileSync(
    path.join(mergedDataDir, "edit-plan.json"),
    JSON.stringify(mergedEditPlan, null, 2),
    "utf-8"
  );

  const finalDurSec = probeVideoDurationSec(outMp4Path) || actualTotalDurSec;
  const stat = fs.statSync(outMp4Path);

  return {
    success: true,
    outputSlug: targetSlug,
    mergedSlugs: rawSlugs,
    totalDurationSec: finalDurSec,
    fileSizeBytes: stat.size,
    videoUrl: `/api/rendered-video/${targetSlug}`,
    downloadUrl: `/api/download/${targetSlug}`,
    usedFastCopy,
  };
}

export async function mergeRenderedVideos(options: {
  slugs: string[];
  outputSlug?: string;
  mergeMode?: "single" | "chapters" | "auto";
  onProgress?: (percent: number, stage: string) => void;
}): Promise<VideoMergeResult> {
  if (activeMergeJob && activeMergeJob.status === "running") {
    throw new Error(`이미 '${activeMergeJob.outputSlug}' 영상 병합 작업이 진행 중입니다. 완료 또는 중지 후 다시 시도해주세요.`);
  }

  const rawSlugs = Array.isArray(options?.slugs)
    ? options.slugs.map((s) => String(s || "").trim()).filter(Boolean)
    : [];

  if (rawSlugs.length < 2) {
    throw new Error("합칠 시나리오 영상을 최소 2개 이상 선택해주세요.");
  }

  const outputDir = path.join(ROOT_DIR, "output");
  if (!fs.existsSync(outputDir)) {
    fs.mkdirSync(outputDir, { recursive: true });
  }

  // Sanitize or generate target outputSlug
  let targetSlug = (options.outputSlug || "")
    .trim()
    .replace(/\.mp4$/i, "")
    .replace(/[^a-zA-Z0-9가-힣_-]+/g, "-")
    .replace(/^-+|-+$/g, "");

  if (!targetSlug) {
    const suffix = String(Date.now()).slice(-6);
    targetSlug = `merged-demo-${suffix}`;
  }

  if (rawSlugs.includes(targetSlug)) {
    targetSlug = `${targetSlug}-merged`;
  }

  activeMergeCancelled = false;
  activeMergeChild = null;
  activeMergeJob = {
    outputSlug: targetSlug,
    slugs: rawSlugs,
    mergeMode: options.mergeMode === "chapters" ? "chapters" : "single",
    status: "running",
    percent: 3,
    stage: "병합 작업 초기화 중...",
    startTime: Date.now(),
    logs: ["[3%] 병합 작업 초기화 중..."],
  };

  const reportProgress = (percent: number, stage: string) => {
    const clamped = Math.max(0, Math.min(100, Math.round(percent)));
    if (activeMergeJob && activeMergeJob.status === "running") {
      activeMergeJob.percent = clamped;
      activeMergeJob.stage = stage;
      appendMergeJobLog(activeMergeJob, clamped, stage);
    }
    options.onProgress?.(clamped, stage);
  };
  const registerChild = (child: ChildProcess | null) => {
    activeMergeChild = child;
  };

  reportProgress(4, `소스 시나리오 ${rawSlugs.length}개 확인 중...`);

  const mergedDataDir = path.join(DATA_DIR, targetSlug);
  if (!fs.existsSync(mergedDataDir)) {
    fs.mkdirSync(mergedDataDir, { recursive: true });
  }
  const mergedAudioDir = path.join(mergedDataDir, "audio");
  const publicNarrationDir = path.join(PUBLIC_DIR, "narration", targetSlug);
  if (!fs.existsSync(mergedAudioDir)) fs.mkdirSync(mergedAudioDir, { recursive: true });
  if (!fs.existsSync(publicNarrationDir)) fs.mkdirSync(publicNarrationDir, { recursive: true });

  const tempCleanupFiles: string[] = [];

  try {
    // Determine effective merge mode
    let effectiveMode: "single" | "chapters" =
      options.mergeMode === "single" || options.mergeMode === "chapters"
        ? options.mergeMode
        : "single";

    if (options.mergeMode === "auto" || !options.mergeMode) {
      const allHaveSlides = rawSlugs.every((slug) => {
        const nr = getNarration(slug);
        return (
          nr &&
          nr.showIntroToc !== false &&
          nr.introToc?.enabled !== false &&
          (Boolean(nr.introBakedIntoVideo) || Number(nr.bakedIntroDurationMs || 0) > 0)
        );
      });
      // Case 2 (all have slides): chapters
      // Case 1 (neither has slide) & Case 3 (mixed): single
      effectiveMode = allHaveSlides ? "chapters" : "single";
    }
    if (activeMergeJob) {
      activeMergeJob.mergeMode = effectiveMode;
    }
    console.log(`[Video Merge] 병합 모드: ${effectiveMode.toUpperCase()} (${options.mergeMode || "auto"} 요청)`);

    let mergeResult: VideoMergeResult;
    if (effectiveMode === "single") {
      mergeResult = await mergeAsSingleVideo({
        rawSlugs,
        targetSlug,
        mergedDataDir,
        mergedAudioDir,
        publicNarrationDir,
        outputDir,
        tempCleanupFiles,
        reportProgress,
        registerChild,
      });
    } else {
      mergeResult = await mergeAsChaptersVideo({
        rawSlugs,
        targetSlug,
        mergedDataDir,
        mergedAudioDir,
        publicNarrationDir,
        outputDir,
        tempCleanupFiles,
        reportProgress,
        registerChild,
      });
    }

    if (activeMergeJob) {
      activeMergeJob.status = "completed";
      activeMergeJob.percent = 100;
      activeMergeJob.stage = `'${targetSlug}' 영상 병합 완료`;
      activeMergeJob.outputSizeBytes = mergeResult.fileSizeBytes;
      activeMergeJob.endTime = Date.now();
      appendMergeJobLog(activeMergeJob, 100, activeMergeJob.stage);
    }
    reportProgress(100, `'${targetSlug}' 영상 병합 완료`);
    return mergeResult;
  } catch (err: any) {
    if (activeMergeJob) {
      activeMergeJob.status = activeMergeCancelled ? "stopped" : "failed";
      activeMergeJob.stage = activeMergeCancelled
        ? "사용자에 의해 영상 병합이 중지되었습니다."
        : err?.message || "영상 병합 실패";
      activeMergeJob.error = err?.message;
      activeMergeJob.endTime = Date.now();
      appendMergeJobLog(activeMergeJob, activeMergeJob.percent, activeMergeJob.stage);
    }
    throw err;
  } finally {
    activeMergeChild = null;
    if (activeMergeCancelled) {
      for (const tf of tempCleanupFiles) {
        try {
          if (fs.existsSync(tf)) fs.unlinkSync(tf);
        } catch {}
      }
    }
  }
}

async function mergeAsChaptersVideo(params: {
  rawSlugs: string[];
  targetSlug: string;
  mergedDataDir: string;
  mergedAudioDir: string;
  publicNarrationDir: string;
  outputDir: string;
  tempCleanupFiles: string[];
  reportProgress?: (percent: number, stage: string) => void;
  registerChild?: (child: ChildProcess | null) => void;
}): Promise<VideoMergeResult> {
  const {
    rawSlugs,
    targetSlug,
    mergedDataDir,
    mergedAudioDir,
    publicNarrationDir,
    outputDir,
    tempCleanupFiles,
    reportProgress,
    registerChild,
  } = params;

  // Validate all source MP4 files (rendered output/<slug>.mp4 preferred; fallback to slide-baked data/<slug>/recording.mp4)
  const sourceFiles: { slug: string; mp4Path: string; meta: ProbedStreamMeta }[] = [];
  for (let sIdx = 0; sIdx < rawSlugs.length; sIdx++) {
    const slug = rawSlugs[sIdx];
    throwIfMergeCancelled();
    const prepPct = Math.round(6 + (sIdx / Math.max(1, rawSlugs.length)) * 14);
    reportProgress?.(prepPct, `챕터 영상 점검 중 (${sIdx + 1}/${rawSlugs.length}: ${slug})`);
    const renderedMp4Path = path.join(outputDir, `${slug}.mp4`);
    const rawRecMp4Path = path.join(DATA_DIR, slug, "recording.mp4");
    let usePath = "";

    // 각 시나리오의 세부내용 슬라이드가 최신 Contents 단독 레이아웃(contents-only-v2)인지 확인 및 자동 갱신
    const chNarrationBefore = getNarration(slug) as any;
    const needsSlideLayoutUpgrade =
      chNarrationBefore &&
      chNarrationBefore.showIntroToc !== false &&
      (!chNarrationBefore._bakedSlideSig ||
        !String(chNarrationBefore._bakedSlideSig).includes("contents-only-v2"));

    if (needsSlideLayoutUpgrade && fs.existsSync(rawRecMp4Path)) {
      try {
        await bakeOpeningSlideIntoRecording(slug, { force: true });
        if (fs.existsSync(renderedMp4Path)) {
          await ensureRenderedBaseVideo(slug);
          await fastApplyNarrationToRenderedMp4(slug);
        }
      } catch (upErr) {
        console.warn(`[Merge] '${slug}' 세부내용 슬라이드 레이아웃 자동 업그레이드 경고:`, upErr);
      }
    }

    const isRenderedFresh =
      fs.existsSync(renderedMp4Path) &&
      (!fs.existsSync(rawRecMp4Path) ||
        fs.statSync(renderedMp4Path).mtimeMs + 2000 >= fs.statSync(rawRecMp4Path).mtimeMs);

    if (isRenderedFresh) {
      usePath = renderedMp4Path;
    } else if (fs.existsSync(rawRecMp4Path)) {
      try {
        await bakeOpeningSlideIntoRecording(slug);
      } catch {}
      const mixedTmp = path.join(outputDir, `${targetSlug}_ch_${slug}_mixed.mp4`);
      usePath = await mixScenarioNarrationAudioIntoRawVideoAsync(slug, rawRecMp4Path, mixedTmp);
      if (usePath === mixedTmp) {
        tempCleanupFiles.push(mixedTmp);
      }
    } else {
      throw new Error(
        `'${slug}' 시나리오의 영상 파일(output/${slug}.mp4 또는 data/${slug}/recording.mp4)이 없습니다.`
      );
    }

    const meta = probeClipMeta(usePath);
    if (meta.durationSec <= 0.1) {
      throw new Error(`'${slug}' 영상의 길이를 읽을 수 없습니다.`);
    }
    sourceFiles.push({ slug, mp4Path: usePath, meta });
  }

  // 1. [첫장: 그룹웨어 사용 매뉴얼 표지 슬라이드] + [둘째장: 각 시나리오의 큰 타이틀 슬라이드(Master Contents)] 생성
  const siteBrand = await ensureSiteBrandForScenario(rawSlugs[0]);
  let voice = "ko-KR-SunHiNeural";
  let rate = "+5%";
  let pitch = "+0Hz";
  let style: any = "manual";

  const masterItems: IntroTocItem[] = [];
  const chapterShortNames: string[] = [];

  rawSlugs.forEach((slug, idx) => {
    const chNarration = getNarration(slug);
    if (idx === 0 && chNarration) {
      if (chNarration.voice) voice = chNarration.voice;
      if (chNarration.rate) rate = chNarration.rate;
      if (chNarration.pitch) pitch = chNarration.pitch;
      if (chNarration.style) style = chNarration.style;
    }
    const chTitle =
      chNarration?.introToc?.title && !/^live\s+demo\s+\d+$/i.test(chNarration.introToc.title)
        ? chNarration.introToc.title
        : slug.replace(/[-_]+/g, " ");
    const chSummary =
      chNarration?.introToc?.summary ||
      (Array.isArray(chNarration?.introToc?.items) && chNarration!.introToc!.items.length > 0
        ? chNarration!.introToc!.items.map((it) => it.title || it.description).slice(0, 3).join(", ") +
          " 과정을 안내합니다."
        : `${chTitle}의 주요 기능과 처리 절차를 안내합니다.`);

    chapterShortNames.push(chTitle);
    masterItems.push({
      title: chTitle,
      description: chSummary,
    });
  });

  const shortModuleLabels = chapterShortNames.map((name) => {
    const cleaned = name
      .replace(/\s*(?:사용\s*매뉴얼|매뉴얼|가이드|안내)+$/g, "")
      .replace(/\s+(?:및|와|과)$/g, "")
      .trim();
    return cleaned || name;
  });

  const firstMeta = sourceFiles[0].meta;
  const targetW = Math.floor((firstMeta.width || 1920) / 2) * 2;
  const targetH = Math.floor((firstMeta.height || 1080) / 2) * 2;
  const targetFps = resolveTargetMergeFps(sourceFiles.map((s) => s.meta));
  const targetTimescale = parseTimeBaseTimescale(firstMeta.timeBase);

  // (1) 첫장: 사이트 브랜드 기반 표지 페이지 (Cover Slide)
  throwIfMergeCancelled();
  reportProgress?.(22, "통합 표지 슬라이드 및 음성 생성 중...");
  const coverCopy = resolveCoverSlideCopy(siteBrand);
  const coverOpeningText = coverCopy.openingText;
  const coverAudioFileName = "ch0_00_cover_intro.mp3";
  const coverAudioMp3Path = path.join(mergedAudioDir, coverAudioFileName);
  const publicCoverAudioPath = path.join(publicNarrationDir, coverAudioFileName);

  try {
    await runCommandAsync(
      "python",
      [
        "-m",
        "edge_tts",
        "--voice",
        voice,
        `--rate=${rate}`,
        `--pitch=${pitch}`,
        "--text",
        coverOpeningText,
        "--write-media",
        coverAudioMp3Path,
      ],
      { cwd: ROOT_DIR, timeoutMs: 25000 }
    );
    if (fs.existsSync(coverAudioMp3Path)) {
      fs.copyFileSync(coverAudioMp3Path, publicCoverAudioPath);
    }
  } catch (ttsErr) {
    console.warn("[Cover Intro TTS] 표지 오프닝 음성 합성 경고:", ttsErr);
  }

  const coverAudioDurSec = fs.existsSync(coverAudioMp3Path)
    ? probeVideoDurationSec(coverAudioMp3Path) || 4.2
    : 4.0;
  const coverDurationSec = Number(Math.max(4.0, coverAudioDurSec + 0.6).toFixed(3));
  const coverDurationMs = Math.round(coverDurationSec * 1000);

  const coverSlidePngPath = path.join(mergedDataDir, "master-cover-slide.png");
  const coverSlideMp4Path = path.join(outputDir, `${targetSlug}_master_cover.mp4`);
  tempCleanupFiles.push(coverSlideMp4Path);

  const coverSlideHtml = buildCoverSlideHtmlDocument({
    siteBrand,
    title: coverCopy.title,
    subtitle: coverCopy.subtitle,
    chapterTitles: shortModuleLabels,
    width: targetW,
    height: targetH,
    subtitleText: coverOpeningText,
  });
  await renderSlideHtmlToPng(coverSlideHtml, coverSlidePngPath, targetW, targetH);

  await encodeSlidePngToMp4Async({
    pngPath: coverSlidePngPath,
    outMp4Path: coverSlideMp4Path,
    durationSec: coverDurationSec,
    width: targetW,
    height: targetH,
    fps: targetFps,
    pixFmt: firstMeta.pixFmt,
    videoTrackTimescale: targetTimescale,
    audioMp3Path: fs.existsSync(coverAudioMp3Path) ? coverAudioMp3Path : undefined,
  });

  // (2) 둘째장: 각 시나리오의 큰 타이틀 슬라이드 (Master Contents Slide)
  throwIfMergeCancelled();
  reportProgress?.(30, "전체 통합 목차(Contents) 슬라이드 및 음성 생성 중...");
  const masterToc: IntroTocConfig = {
    enabled: true,
    badge: siteBrand.manualBadge || coverCopy.title,
    title: `${siteBrand.siteName} 주요 시나리오 목차`,
    summary: `총 ${rawSlugs.length}개 주요 시나리오(${shortModuleLabels.join(" · ")})의 핵심 개념과 상세 사용 방법을 순서대로 안내합니다.`,
    items: masterItems.slice(0, 8),
    siteBrand,
  };

  const masterOpeningText = `이번 통합 매뉴얼은 ${shortModuleLabels.join(
    ", "
  )} 등 총 ${rawSlugs.length}개 시나리오로 구성되어 있습니다. 각 시나리오의 세부 목차와 실습 영상을 순서대로 살펴보겠습니다.`;

  const masterAudioFileName = "ch0_01_master_intro.mp3";
  const masterAudioMp3Path = path.join(mergedAudioDir, masterAudioFileName);
  const publicMasterAudioPath = path.join(publicNarrationDir, masterAudioFileName);

  try {
    await runCommandAsync(
      "python",
      [
        "-m",
        "edge_tts",
        "--voice",
        voice,
        `--rate=${rate}`,
        `--pitch=${pitch}`,
        "--text",
        masterOpeningText,
        "--write-media",
        masterAudioMp3Path,
      ],
      { cwd: ROOT_DIR, timeoutMs: 25000 }
    );
    if (fs.existsSync(masterAudioMp3Path)) {
      fs.copyFileSync(masterAudioMp3Path, publicMasterAudioPath);
    }
  } catch (ttsErr) {
    console.warn("[Master Intro TTS] 전체 목차 음성 합성 경고:", ttsErr);
  }

  const masterAudioDurSec = fs.existsSync(masterAudioMp3Path)
    ? probeVideoDurationSec(masterAudioMp3Path) || 6.5
    : 5.5;
  const masterIntroDurationSec = Number(Math.max(4.8, masterAudioDurSec + 0.7).toFixed(3));
  const masterIntroDurationMs = Math.round(masterIntroDurationSec * 1000);

  const masterSlidePngPath = path.join(mergedDataDir, "master-intro-slide.png");
  const masterSlideMp4Path = path.join(outputDir, `${targetSlug}_master_intro.mp4`);
  tempCleanupFiles.push(masterSlideMp4Path);

  const masterSlideHtml = buildSlideHtmlDocument({
    toc: masterToc,
    siteBrand,
    width: targetW,
    height: targetH,
    headerLabel: "Contents",
    subtitleText: masterOpeningText,
    mode: "chapter-titles",
  });
  await renderSlideHtmlToPng(masterSlideHtml, masterSlidePngPath, targetW, targetH);

  await encodeSlidePngToMp4Async({
    pngPath: masterSlidePngPath,
    outMp4Path: masterSlideMp4Path,
    durationSec: masterIntroDurationSec,
    width: targetW,
    height: targetH,
    fps: targetFps,
    pixFmt: firstMeta.pixFmt,
    videoTrackTimescale: targetTimescale,
    audioMp3Path: fs.existsSync(masterAudioMp3Path) ? masterAudioMp3Path : undefined,
  });

  const coverClipMeta = probeClipMeta(coverSlideMp4Path);
  const masterClipMeta = probeClipMeta(masterSlideMp4Path);
  const allClipsToConcat: { slug: string; mp4Path: string; meta: ProbedStreamMeta }[] = [
    { slug: "__master_cover__", mp4Path: coverSlideMp4Path, meta: coverClipMeta },
    { slug: "__master_intro__", mp4Path: masterSlideMp4Path, meta: masterClipMeta },
    ...sourceFiles,
  ];

  const outMp4Path = path.join(outputDir, `${targetSlug}.mp4`);
  const tmpOutPath = path.join(outputDir, `${targetSlug}_concat_tmp.mp4`);
  tempCleanupFiles.push(tmpOutPath);

  let usedFastCopy = false;
  try {
    const concatRes = await concatClipsFastOrReencode({
      clips: allClipsToConcat,
      tmpOutPath,
      targetW,
      targetH,
      targetFps,
      errorLabel: "FFmpeg 영상 병합 실패",
      onProgress: reportProgress,
      progressRange: [38, 86],
      registerChild,
    });
    usedFastCopy = concatRes.usedFastCopy;
  } finally {
    for (const tf of tempCleanupFiles) {
      if (tf === tmpOutPath && !activeMergeCancelled) continue;
      try {
        if (fs.existsSync(tf)) fs.unlinkSync(tf);
      } catch {}
    }
  }

  throwIfMergeCancelled();
  reportProgress?.(88, "챕터별 타임라인 매핑 및 전환 브릿지 합성 중...");
  replaceFileSafeWindows(tmpOutPath, outMp4Path);

  // Hardlink merged MP4 to data/<targetSlug>/recording.mp4 and merged.orig.mp4 so raw/rendered player modes and post-merge cue additions work with 0 duplicate disk usage
  const mergedRecordingPath = path.join(mergedDataDir, "recording.mp4");
  const mergedOrigPath = path.join(mergedDataDir, "merged.orig.mp4");
  try {
    linkOrCopyFileSafe(outMp4Path, mergedRecordingPath);
    linkOrCopyFileSafe(outMp4Path, mergedOrigPath);
    syncPublicRecordingCopy(targetSlug, mergedRecordingPath);
  } catch {}

  const fps = targetFps;
  const totalFrontIntroMs = coverDurationMs + masterIntroDurationMs;
  const totalFrontIntroSec = coverDurationSec + masterIntroDurationSec;
  let cumulativeMs = totalFrontIntroMs;
  let cumulativeFrames = Math.round(totalFrontIntroSec * fps);

  const combinedActions: any[] = [];
  const combinedMoments: any[] = [];
  const combinedSegments: any[] = [];
  const combinedCues: any[] = [
    {
      id: 1,
      isIntro: true,
      text: coverOpeningText,
      startMs: 200,
      endMs: Math.max(1500, coverDurationMs - 200),
      videoStartMs: 200,
      videoEndMs: coverDurationMs,
      compStartMs: 200,
      compEndMs: Math.max(1500, coverDurationMs - 200),
      audioDurationMs: Math.round(coverAudioDurSec * 1000),
      autoHoldMs: 0,
      extraHoldMs: 0,
      effectiveDeltaMs: 0,
      playbackRate: 1.0,
      audioFile: fs.existsSync(coverAudioMp3Path)
        ? `narration/${targetSlug}/${coverAudioFileName}`
        : undefined,
    },
    {
      id: 2,
      isIntro: true,
      text: masterOpeningText,
      startMs: coverDurationMs + 200,
      endMs: coverDurationMs + Math.max(1500, masterIntroDurationMs - 200),
      videoStartMs: coverDurationMs + 200,
      videoEndMs: totalFrontIntroMs,
      compStartMs: coverDurationMs + 200,
      compEndMs: coverDurationMs + Math.max(1500, masterIntroDurationMs - 200),
      audioDurationMs: Math.round(masterAudioDurSec * 1000),
      autoHoldMs: 0,
      extraHoldMs: 0,
      effectiveDeltaMs: 0,
      playbackRate: 1.0,
      audioFile: fs.existsSync(masterAudioMp3Path)
        ? `narration/${targetSlug}/${masterAudioFileName}`
        : undefined,
    },
  ];
  let firstBaseUrl = "";

  for (let chapterIdx = 0; chapterIdx < sourceFiles.length; chapterIdx++) {
    const item = sourceFiles[chapterIdx];
    const chSlug = item.slug;
    const chDir = path.join(DATA_DIR, chSlug);
    const chDurSec = item.meta.durationSec;
    const chDurMs = Math.round(chDurSec * 1000);
    const chDurFrames = Math.round(chDurSec * fps);

    const readJson = (f: string) => {
      const p = path.join(chDir, f);
      if (!fs.existsSync(p)) return null;
      try {
        return JSON.parse(fs.readFileSync(p, "utf-8"));
      } catch {
        return null;
      }
    };

    const bp = readJson("browse-plan.json");
    const ep = readJson("edit-plan.json");
    const mm = readJson("moments.json");
    const nr = readJson("narration.json") || ep?.narration;

    if (bp) {
      if (!firstBaseUrl && bp.baseUrl) firstBaseUrl = bp.baseUrl;
      if (Array.isArray(bp.actions)) {
        bp.actions.forEach((act: any, idx: number) => {
          combinedActions.push({
            ...act,
            description:
              idx === 0
                ? `[챕터 ${chapterIdx + 1}: ${chSlug}] ${act.description || act.type}`
                : act.description,
          });
        });
      }
    }

    if (mm && Array.isArray(mm.moments)) {
      const chFps = Number(ep?.fps || 60);
      for (const m of mm.moments) {
        const rawTsMs = Number(m.timestamp || 0);
        const rawFrame = Math.round((rawTsMs / 1000) * chFps);
        const compFrame = mapRawFrameToCompFrame(rawFrame, ep);
        const compTsMs = Math.min(chDurMs, Math.max(0, Math.round((compFrame / chFps) * 1000)));
        combinedMoments.push({
          ...m,
          id: combinedMoments.length + 1,
          timestamp: cumulativeMs + compTsMs,
          description: `[챕터 ${chapterIdx + 1}: ${chSlug}] ${m.description || m.action || "동작"}`,
        });
      }
    } else {
      // Add at least a chapter marker moment at the start of the chapter
      combinedMoments.push({
        id: combinedMoments.length + 1,
        action: "click",
        timestamp: cumulativeMs + 200,
        x: 960,
        y: 540,
        description: `🎬 챕터 ${chapterIdx + 1} 시작: ${chSlug}`,
      });
    }

    if (ep && Array.isArray(ep.segments)) {
      const segScale = fps / Math.max(1, Number(ep.fps || fps));
      for (const seg of ep.segments) {
        const sStart = Math.round(mapRawFrameToCompFrame(Number(seg.startFrame || 0), ep) * segScale);
        const sEnd = Math.round(mapRawFrameToCompFrame(Number(seg.endFrame || 0), ep) * segScale);
        if (sEnd > sStart) {
          combinedSegments.push({
            ...seg,
            startFrame: cumulativeFrames + Math.min(chDurFrames, sStart),
            endFrame: cumulativeFrames + Math.min(chDurFrames, sEnd),
            description: `[${chSlug}] ${seg.description || ""}`.trim(),
          });
        }
      }
    }

    if (nr && Array.isArray(nr.cues)) {
      if (chapterIdx === 0) {
        if (nr.voice) voice = nr.voice;
        if (nr.rate) rate = nr.rate;
        if (nr.pitch) pitch = nr.pitch;
        if (nr.style) style = nr.style;
      }
      nr.cues.forEach((cue: any, cIdx: number) => {
        const cStartMs = Number(cue.compStartMs ?? cue.startMs ?? cue.videoStartMs ?? 0);
        const cEndMs = Number(cue.compEndMs ?? cue.endMs ?? cue.videoEndMs ?? cStartMs + 2500);
        const shiftedStartMs = cumulativeMs + Math.min(chDurMs, Math.max(0, cStartMs));
        const shiftedEndMs = cumulativeMs + Math.min(chDurMs, Math.max(cStartMs + 300, cEndMs));

        let newAudioFile = cue.audioFile;
        if (cue.audioFile) {
          const baseName = path.basename(cue.audioFile);
          const srcAudio = path.join(chDir, "audio", baseName);
          const newFileName = `ch${chapterIdx + 1}_${String(cIdx + 1).padStart(2, "0")}_${baseName}`;
          if (fs.existsSync(srcAudio)) {
            try {
              const dstMergedAudio = path.join(mergedAudioDir, newFileName);
              try {
                if (fs.existsSync(dstMergedAudio)) fs.unlinkSync(dstMergedAudio);
              } catch {}
              // 챕터 시나리오와 병합 시나리오 간에는 독립 복사본을 두어 원본 챕터 대본 수정 시 병합본이 변조되지 않도록 보호하고,
              // 병합 시나리오 내부(data/<targetSlug>/audio <-> public/narration/<targetSlug>)만 하드링크로 연결합니다.
              fs.copyFileSync(srcAudio, dstMergedAudio);
              linkOrCopyFileSafe(dstMergedAudio, path.join(publicNarrationDir, newFileName));
              newAudioFile = `narration/${targetSlug}/${newFileName}`;
            } catch {}
          }
        }

        combinedCues.push({
          ...cue,
          id: combinedCues.length + 1,
          isIntro: Boolean(cue.isIntro),
          startMs: shiftedStartMs,
          endMs: shiftedEndMs,
          videoStartMs: shiftedStartMs,
          videoEndMs: shiftedEndMs,
          compStartMs: shiftedStartMs,
          compEndMs: shiftedEndMs,
          autoHoldMs: 0,
          extraHoldMs: 0,
          audioFile: newAudioFile,
        });
      });
    }

    // 다음 챕터로 넘어갈 때 어떤 메뉴에 대해 안내할지 브릿지 오프닝 대본 자동 생성 및 TTS 합성
    if (chapterIdx < sourceFiles.length - 1) {
      const nextLabel =
        shortModuleLabels[chapterIdx + 1] ||
        chapterShortNames[chapterIdx + 1] ||
        rawSlugs[chapterIdx + 1];
      const bridgeText = `${nextLabel} 사용법에 대해 알아보겠습니다.`;
      const bridgeAudioFileName = `ch${chapterIdx + 1}_99_bridge_next.mp3`;
      const bridgeAudioMp3Path = path.join(mergedAudioDir, bridgeAudioFileName);
      const publicBridgeAudioPath = path.join(publicNarrationDir, bridgeAudioFileName);

      try {
        await runCommandAsync(
          "python",
          [
            "-m",
            "edge_tts",
            "--voice",
            voice,
            `--rate=${rate}`,
            `--pitch=${pitch}`,
            "--text",
            bridgeText,
            "--write-media",
            bridgeAudioMp3Path,
          ],
          { cwd: ROOT_DIR, timeoutMs: 25000 }
        );
        if (fs.existsSync(bridgeAudioMp3Path)) {
          fs.copyFileSync(bridgeAudioMp3Path, publicBridgeAudioPath);
        }
      } catch (bErr) {
        console.warn(`[Bridge TTS] 챕터 ${chapterIdx + 1} 전환 대본 음성 합성 경고:`, bErr);
      }

      const bridgeAudioDurSec = fs.existsSync(bridgeAudioMp3Path)
        ? probeVideoDurationSec(bridgeAudioMp3Path) || 3.4
        : 3.4;
      const bridgeAudioDurMs = Math.round(bridgeAudioDurSec * 1000);
      const prevCue = combinedCues[combinedCues.length - 1];
      const prevVoiceEndMs = prevCue
        ? Number(prevCue.videoStartMs || 0) + Number(prevCue.audioDurationMs || 0)
        : cumulativeMs;
      const chapterEndMs = cumulativeMs + chDurMs;
      const bridgeStartMs = Math.min(
        chapterEndMs - 300,
        Math.max(prevVoiceEndMs + 100, chapterEndMs - 600)
      );

      combinedCues.push({
        id: combinedCues.length + 1,
        isIntro: false,
        text: bridgeText,
        startMs: bridgeStartMs,
        endMs: bridgeStartMs + bridgeAudioDurMs,
        videoStartMs: bridgeStartMs,
        videoEndMs: chapterEndMs,
        compStartMs: bridgeStartMs,
        compEndMs: bridgeStartMs + bridgeAudioDurMs,
        audioDurationMs: bridgeAudioDurMs,
        autoHoldMs: Math.max(0, bridgeAudioDurMs - Math.max(200, chapterEndMs - bridgeStartMs) + 180),
        extraHoldMs: 0,
         _isAutoBridgeCue: true,
        audioFile: fs.existsSync(bridgeAudioMp3Path)
          ? `narration/${targetSlug}/${bridgeAudioFileName}`
          : undefined,
      });
    }

    cumulativeMs += chDurMs;
    cumulativeFrames += chDurFrames;
  }

  const actualTotalDurSec = probeVideoDurationSec(outMp4Path) || Number((cumulativeMs / 1000).toFixed(3));
  const actualTotalMs = Math.round(actualTotalDurSec * 1000);
  const actualTotalFrames = Math.max(60, Math.round(actualTotalDurSec * fps));

  const mergedBrowsePlan = {
    baseUrl: firstBaseUrl || "",
    viewport: { width: 1920, height: 1080 },
    recordedByEyedropper: true,
    mergedFromSlugs: rawSlugs,
    actions:
      combinedActions.length > 0
        ? combinedActions
        : rawSlugs.map((s, idx) => ({
            type: "click",
            description: `🔗 챕터 ${idx + 1}: ${s}`,
          })),
  };
  fs.writeFileSync(
    path.join(mergedDataDir, "browse-plan.json"),
    JSON.stringify(mergedBrowsePlan, null, 2),
    "utf-8"
  );

  const mergedMomentsFile = {
    moments: combinedMoments,
    cursorTrajectory: [],
    metadata: {
      totalDurationMs: actualTotalMs,
      calibratedToVideoDurationMs: actualTotalMs,
      viewportWidth: 1920,
      viewportHeight: 1080,
      viewport: { width: 1920, height: 1080 },
      recordedAt: new Date().toISOString(),
      mergedFromSlugs: rawSlugs,
    },
  };
  fs.writeFileSync(
    path.join(mergedDataDir, "moments.json"),
    JSON.stringify(mergedMomentsFile, null, 2),
    "utf-8"
  );

  const mergedNarration =
    combinedCues.length > 0
      ? {
          slug: targetSlug,
          enabled: true,
          showSubtitles: true,
          showIntroToc: true,
          introToc: masterToc,
          siteBrand,
          introBakedIntoVideo: true,
          bakedIntroDurationMs: totalFrontIntroMs,
          mergedFromSlugs: rawSlugs,
          style,
          voice,
          rate,
          pitch,
          cues: combinedCues,
          updatedAt: new Date().toISOString(),
        }
      : undefined;

  if (mergedNarration) {
    fs.writeFileSync(
      path.join(mergedDataDir, "merged.orig.json"),
      JSON.stringify(
        {
          mergedFromSlugs: rawSlugs,
          totalFrontIntroMs,
          cues: combinedCues.filter((c) => !c._isAutoBridgeCue),
        },
        null,
        2
      ),
      "utf-8"
    );
    saveNarrationFile(targetSlug, mergedNarration as any);
  }

  const mergedEditPlan: any = {
    fps,
    width: 1920,
    height: 1080,
    totalDurationFrames: actualTotalFrames,
    rawDurationFrames: actualTotalFrames,
    segments: combinedSegments,
    cursorStyle: {
      size: 24,
      color: "#000000",
      rippleColor: "rgba(59, 130, 246, 0.45)",
      rippleRadius: 36,
    },
    ...(mergedNarration ? { narration: getNarration(targetSlug) || mergedNarration } : {}),
  };
  fs.writeFileSync(
    path.join(mergedDataDir, "edit-plan.json"),
    JSON.stringify(mergedEditPlan, null, 2),
    "utf-8"
  );

  if (mergedNarration) {
    throwIfMergeCancelled();
    reportProgress?.(95, "브릿지 음성 트랙 최종 영상 합성 중...");
    try {
      await fastApplyNarrationToRenderedMp4(targetSlug);
    } catch (applyErr) {
      console.warn(`[Merge] 챕터 전환 브릿지 대본 영상 합성 경고:`, applyErr);
    }
  }

  const finalDurSec = probeVideoDurationSec(outMp4Path) || actualTotalDurSec;
  const stat = fs.statSync(outMp4Path);

  return {
    success: true,
    outputSlug: targetSlug,
    mergedSlugs: rawSlugs,
    totalDurationSec: finalDurSec,
    fileSizeBytes: stat.size,
    videoUrl: `/api/rendered-video/${targetSlug}`,
    downloadUrl: `/api/download/${targetSlug}`,
    usedFastCopy,
  };
}
