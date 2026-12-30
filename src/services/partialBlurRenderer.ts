import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { spawn, spawnSync } from "child_process";
import type { BlurRegion, EditPlan, MomentsFile } from "../types";
import { getFloatingWindowDimensions } from "../components/FloatingWindow";
import {
  evaluateBlurRegionsAtFrame,
  frameToVideoTime,
  videoTimeMsToCompTimeMs,
  type ResolvedBlurBox,
} from "../components/FrameMapper";
import type { RenderedBaseMeta } from "./slideVideoComposer";
import { replaceFileSafeWithNewInode } from "./storageOptimizerService";

export interface DirtyFrameRange {
  /** Inclusive 0-based start frame in composition */
  startFrame: number;
  /** Inclusive 0-based end frame in composition */
  endFrame: number;
}

export interface PartialBlurPlanResult {
  mode: "full" | "skip-remotion" | "partial";
  reason: string;
  nonBlurSignature: string;
  dirtyRanges: DirtyFrameRange[];
  dirtyFrameCount: number;
  totalFrames: number;
  dirtyPercent: number;
}

export interface ProbedStreamMeta {
  width: number;
  height: number;
  frameCount: number;
}

export interface VideoKeyframeEntry {
  frameIndex: number;
  pts: number;
  ptsTimeSec: number;
}

export interface VideoGopInfo {
  width: number;
  height: number;
  pixFmt: string;
  timescale: number;
  frameCount: number;
  keyframes: VideoKeyframeEntry[];
}

export interface GopWindow {
  kPrevFrame: number;
  kPrevPtsTimeSec: number;
  kNextFrame: number;
  kNextPtsTimeSec: number | null;
}

function stableSortJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stableSortJson);
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const val = (value as Record<string, unknown>)[key];
      if (val !== undefined) {
        out[key] = stableSortJson(val);
      }
    }
    return out;
  }
  return value;
}

export function cloneBlurRegionsSnapshot(regions?: BlurRegion[]): BlurRegion[] {
  if (!Array.isArray(regions)) return [];
  return JSON.parse(JSON.stringify(regions));
}

export function areBlurRegionsVisuallyEqual(a?: BlurRegion[], b?: BlurRegion[]): boolean {
  const listA = Array.isArray(a) ? a : [];
  const listB = Array.isArray(b) ? b : [];
  if (listA.length !== listB.length) return false;
  return JSON.stringify(stableSortJson(listA)) === JSON.stringify(stableSortJson(listB));
}

export function normalizeBlurRegionsToBodyTime(
  regions: BlurRegion[] | undefined,
  introDurationMs: number
): BlurRegion[] {
  if (!Array.isArray(regions)) return [];
  const offsetMs = Math.max(0, Math.round(Number(introDurationMs) || 0));
  const offsetSec = offsetMs / 1000;
  return regions.map((r) => {
    const next: BlurRegion & { startSec?: number; endSec?: number } = { ...r };
    const usesMs = r.startMs != null || r.endMs != null;
    if (usesMs) {
      if (r.startMs != null && Number(r.startMs) > 0) {
        next.startMs = Math.max(0, Math.round(Number(r.startMs) - offsetMs));
      }
      if (r.endMs != null && Number(r.endMs) > 0) {
        next.endMs = Math.max(0, Math.round(Number(r.endMs) - offsetMs));
      }
    } else if (next.startSec != null || next.endSec != null) {
      if (next.startSec != null && Number(next.startSec) > 0) {
        next.startSec = Number(Math.max(0, Number(next.startSec) - offsetSec).toFixed(2));
      }
      if (next.endSec != null && Number(next.endSec) > 0) {
        next.endSec = Number(Math.max(0, Number(next.endSec) - offsetSec).toFixed(2));
      }
    }
    if (Array.isArray(r.keyframes) && r.keyframes.length > 0) {
      next.keyframes = r.keyframes.map((kf) => ({
        ...kf,
        ms: Math.max(0, Math.round(Number(kf?.ms || 0) - offsetMs)),
      }));
    }
    return next;
  });
}

export function areBlurRegionsBodyEqual(
  a: BlurRegion[] | undefined,
  introAMs: number,
  b: BlurRegion[] | undefined,
  introBMs: number
): boolean {
  return areBlurRegionsVisuallyEqual(
    normalizeBlurRegionsToBodyTime(a, introAMs),
    normalizeBlurRegionsToBodyTime(b, introBMs)
  );
}

export function computeNonBlurSignature(params: {
  fps: 30 | 60;
  width?: number;
  height?: number;
  recordingPath: string;
  latestSrcMtimeMs: number;
  scaledEditPlan: EditPlan;
  momentsFile: MomentsFile;
}): string {
  const {
    fps,
    width = 1920,
    height = 1080,
    recordingPath,
    latestSrcMtimeMs,
    scaledEditPlan,
    momentsFile,
  } = params;

  let recordingSize = 0;
  let recordingMtimeMs = 0;
  if (fs.existsSync(recordingPath)) {
    try {
      const stat = fs.statSync(recordingPath);
      recordingSize = stat.size;
      recordingMtimeMs = Math.round(stat.mtimeMs);
    } catch {}
  }

  const payload = stableSortJson({
    fps,
    width,
    height,
    recordingSize,
    recordingMtimeMs,
    latestSrcMtimeMs: Math.round(latestSrcMtimeMs),
    totalDurationFrames: scaledEditPlan.totalDurationFrames,
    rawDurationFrames: scaledEditPlan.rawDurationFrames,
    defaultZoom: scaledEditPlan.defaultZoom,
    segments: scaledEditPlan.segments,
    timeRegions: scaledEditPlan.timeRegions,
    cursor: scaledEditPlan.cursor,
    introBakedIntoVideo: Boolean(scaledEditPlan.narration?.introBakedIntoVideo),
    bakedIntroDurationMs: Number(scaledEditPlan.narration?.bakedIntroDurationMs || 0),
    subtitleStyle: scaledEditPlan.narration?.subtitleStyle
      ? {
          verticalPosition: scaledEditPlan.narration.subtitleStyle.verticalPosition || "bottom",
          horizontalAlign: scaledEditPlan.narration.subtitleStyle.horizontalAlign || "center",
          fontSize: scaledEditPlan.narration.subtitleStyle.fontSize ?? 25,
          bgOpacity: scaledEditPlan.narration.subtitleStyle.bgOpacity ?? 0.86,
          textColor: scaledEditPlan.narration.subtitleStyle.textColor || "#F8FAFC",
        }
      : null,
    momentsMetadata: momentsFile?.metadata,
    moments: momentsFile?.moments,
  });

  return crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 24);
}

export function probeVideoStreamFrames(videoPath: string): ProbedStreamMeta | null {
  if (!fs.existsSync(videoPath)) return null;
  try {
    const res = spawnSync(
      "ffprobe",
      [
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=width,height,nb_frames",
        "-of",
        "json",
        videoPath,
      ],
      { encoding: "utf-8", windowsHide: true }
    );
    if (res.status === 0 && res.stdout) {
      const parsed = JSON.parse(res.stdout);
      const stream = parsed?.streams?.[0];
      const w = Number(stream?.width || 0);
      const h = Number(stream?.height || 0);
      const nb = Number(stream?.nb_frames || 0);
      if (w > 0 && h > 0 && Number.isFinite(nb) && nb > 0) {
        return { width: w, height: h, frameCount: nb };
      }
    }

    const fallback = spawnSync(
      "ffprobe",
      [
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-count_packets",
        "-show_entries",
        "stream=width,height,nb_read_packets",
        "-of",
        "json",
        videoPath,
      ],
      { encoding: "utf-8", windowsHide: true }
    );
    if (fallback.status === 0 && fallback.stdout) {
      const parsed = JSON.parse(fallback.stdout);
      const stream = parsed?.streams?.[0];
      const w = Number(stream?.width || 0);
      const h = Number(stream?.height || 0);
      const nb = Number(stream?.nb_read_packets || 0);
      if (w > 0 && h > 0 && Number.isFinite(nb) && nb > 0) {
        return { width: w, height: h, frameCount: nb };
      }
    }
  } catch {}
  return null;
}

function precomputeCompWindows(regions: BlurRegion[], editPlan: EditPlan) {
  return regions.map((region) => {
    const hasStart = region.startMs != null && region.startMs > 0;
    const hasEnd = region.endMs != null && region.endMs > 0;
    return {
      hasStart,
      hasEnd,
      compStartMs: hasStart ? videoTimeMsToCompTimeMs(region.startMs!, editPlan) : 0,
      compEndMs: hasEnd ? videoTimeMsToCompTimeMs(region.endMs!, editPlan) : Infinity,
    };
  });
}

function serializeResolvedBoxes(boxes: ResolvedBlurBox[]): string {
  if (boxes.length === 0) return "";
  return boxes
    .map(
      (b) =>
        `${b.left},${b.top},${b.width},${b.height},${b.opacity.toFixed(3)},${b.borderRadius},${b.blurRadius},${b.styleMode},${b.label || ""}`
    )
    .join("|");
}

export function computeDirtyBlurFrameRanges(params: {
  oldBlurs?: BlurRegion[];
  newBlurs?: BlurRegion[];
  editPlan: EditPlan;
  viewportWidth: number;
  viewportHeight: number;
  mergeGapFrames?: number;
}): { ranges: DirtyFrameRange[]; dirtyFrameCount: number; totalFrames: number } {
  const oldBlurs = Array.isArray(params.oldBlurs) ? params.oldBlurs : [];
  const newBlurs = Array.isArray(params.newBlurs) ? params.newBlurs : [];
  const { editPlan, viewportWidth, viewportHeight } = params;
  const totalFrames = Math.max(1, Math.round(editPlan.totalDurationFrames || 1));
  const fps = Math.max(1, editPlan.fps || 30);
  const mergeGapFrames =
    params.mergeGapFrames != null ? Math.max(0, params.mergeGapFrames) : Math.max(15, Math.round(fps * 1.5));

  if (areBlurRegionsVisuallyEqual(oldBlurs, newBlurs)) {
    return { ranges: [], dirtyFrameCount: 0, totalFrames };
  }

  const { windowWidth, windowHeight } = getFloatingWindowDimensions(viewportWidth, viewportHeight);
  const oldPre = precomputeCompWindows(oldBlurs, editPlan);
  const newPre = precomputeCompWindows(newBlurs, editPlan);

  const rawRanges: DirtyFrameRange[] = [];
  let inDirty = false;
  let dirtyStart = 0;

  for (let frame = 0; frame < totalFrames; frame++) {
    const compTimeMs = (frame / fps) * 1000;
    const rawVideoTimeMs = frameToVideoTime(frame, editPlan) * 1000;

    const oldBoxes = evaluateBlurRegionsAtFrame({
      blurRegions: oldBlurs,
      editPlan,
      compTimeMs,
      rawVideoTimeMs,
      viewportWidth,
      viewportHeight,
      windowWidth,
      windowHeight,
      precomputedCompWindows: oldPre,
    });
    const newBoxes = evaluateBlurRegionsAtFrame({
      blurRegions: newBlurs,
      editPlan,
      compTimeMs,
      rawVideoTimeMs,
      viewportWidth,
      viewportHeight,
      windowWidth,
      windowHeight,
      precomputedCompWindows: newPre,
    });

    const isDirty = serializeResolvedBoxes(oldBoxes) !== serializeResolvedBoxes(newBoxes);
    if (isDirty && !inDirty) {
      inDirty = true;
      dirtyStart = frame;
    } else if (!isDirty && inDirty) {
      inDirty = false;
      rawRanges.push({ startFrame: dirtyStart, endFrame: frame - 1 });
    }
  }
  if (inDirty) {
    rawRanges.push({ startFrame: dirtyStart, endFrame: totalFrames - 1 });
  }

  if (rawRanges.length === 0) {
    return { ranges: [], dirtyFrameCount: 0, totalFrames };
  }

  const merged: DirtyFrameRange[] = [{ ...rawRanges[0] }];
  for (let i = 1; i < rawRanges.length; i++) {
    const prev = merged[merged.length - 1];
    const curr = rawRanges[i];
    const gap = curr.startFrame - prev.endFrame - 1;
    if (gap <= mergeGapFrames) {
      prev.endFrame = curr.endFrame;
    } else {
      merged.push({ ...curr });
    }
  }

  const dirtyFrameCount = merged.reduce((acc, r) => acc + (r.endFrame - r.startFrame + 1), 0);
  return { ranges: merged, dirtyFrameCount, totalFrames };
}

export function planPartialBlurRender(params: {
  dataDir: string;
  targetFps: 30 | 60;
  recordingPath: string;
  latestSrcMtimeMs: number;
  scaledEditPlan: EditPlan;
  momentsFile: MomentsFile;
  maxDirtyRatio?: number;
  maxChunkCount?: number;
}): PartialBlurPlanResult {
  const {
    dataDir,
    targetFps,
    recordingPath,
    latestSrcMtimeMs,
    scaledEditPlan,
    momentsFile,
    maxDirtyRatio = 0.75,
    maxChunkCount = 8,
  } = params;

  const nonBlurSignature = computeNonBlurSignature({
    fps: targetFps,
    width: 1920,
    height: 1080,
    recordingPath,
    latestSrcMtimeMs,
    scaledEditPlan,
    momentsFile,
  });

  const totalFrames = Math.max(1, Math.round(scaledEditPlan.totalDurationFrames || 1));
  const fullResult = (reason: string): PartialBlurPlanResult => ({
    mode: "full",
    reason,
    nonBlurSignature,
    dirtyRanges: [{ startFrame: 0, endFrame: totalFrames - 1 }],
    dirtyFrameCount: totalFrames,
    totalFrames,
    dirtyPercent: 100,
  });

  const baseMp4Path = path.join(dataDir, "rendered.base.mp4");
  const baseJsonPath = path.join(dataDir, "rendered.base.json");

  if (!fs.existsSync(baseMp4Path) || !fs.existsSync(baseJsonPath)) {
    return fullResult("기존 rendered.base 캐시가 없어 전체 렌더링을 실행합니다.");
  }

  let baseMeta: RenderedBaseMeta | null = null;
  try {
    baseMeta = JSON.parse(fs.readFileSync(baseJsonPath, "utf-8"));
  } catch {
    return fullResult("rendered.base.json 파싱 실패로 전체 렌더링을 실행합니다.");
  }

  if (!baseMeta || baseMeta.fps !== targetFps) {
    return fullResult("목표 FPS가 변경되어 전체 렌더링을 실행합니다.");
  }
  if (!baseMeta.nonBlurSignature || baseMeta.nonBlurSignature !== nonBlurSignature) {
    return fullResult("녹화본·줌·타임라인 또는 렌더러 코드가 변경되어 전체 렌더링을 실행합니다.");
  }
  if (!Array.isArray(baseMeta.blurRegionsSnapshot)) {
    return fullResult("기존 캐시에 블러 스냅샷 정보가 없어 최초 1회 전체 렌더링을 실행합니다.");
  }

  const probed = probeVideoStreamFrames(baseMp4Path);
  if (!probed || probed.width !== 1920 || probed.height !== 1080 || probed.frameCount !== totalFrames) {
    return fullResult("기존 rendered.base.mp4 프레임/해상도가 일치하지 않아 전체 렌더링을 실행합니다.");
  }

  const viewportWidth = momentsFile?.metadata?.viewportWidth || 1920;
  const viewportHeight = momentsFile?.metadata?.viewportHeight || 1080;

  const { ranges, dirtyFrameCount } = computeDirtyBlurFrameRanges({
    oldBlurs: baseMeta.blurRegionsSnapshot,
    newBlurs: scaledEditPlan.blurRegions || [],
    editPlan: scaledEditPlan,
    viewportWidth,
    viewportHeight,
  });

  const dirtyPercent = Math.round((dirtyFrameCount / totalFrames) * 100);
  if (dirtyFrameCount === 0 || ranges.length === 0) {
    return {
      mode: "skip-remotion",
      reason: "변경된 블러 프레임이 없어 기존 베이스 영상을 재사용합니다.",
      nonBlurSignature,
      dirtyRanges: [],
      dirtyFrameCount: 0,
      totalFrames,
      dirtyPercent: 0,
    };
  }

  if (dirtyFrameCount / totalFrames > maxDirtyRatio) {
    return fullResult(
      `변경 프레임 비율이 ${dirtyPercent}%로 높아(${Math.round(maxDirtyRatio * 100)}% 초과) 전체 렌더링을 실행합니다.`
    );
  }

  if (ranges.length > maxChunkCount) {
    return fullResult(
      `변경 구간이 ${ranges.length}개로 분산되어 전체 렌더링을 실행합니다.`
    );
  }

  return {
    mode: "partial",
    reason: `변경된 ${ranges.length}개 구간(${dirtyFrameCount}/${totalFrames}f · ${dirtyPercent}%)만 부분 렌더링합니다.`,
    nonBlurSignature,
    dirtyRanges: ranges,
    dirtyFrameCount,
    totalFrames,
    dirtyPercent,
  };
}

export function probeVideoGopInfo(videoPath: string): VideoGopInfo | null {
  if (!fs.existsSync(videoPath)) return null;
  try {
    const res = spawnSync(
      "ffprobe",
      [
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=width,height,pix_fmt,time_base,nb_frames:packet=pts,flags",
        "-of",
        "json",
        videoPath,
      ],
      { encoding: "utf-8", maxBuffer: 32 * 1024 * 1024, windowsHide: true }
    );
    if (res.status !== 0 || !res.stdout) return null;
    const parsed = JSON.parse(res.stdout);
    const stream = parsed?.streams?.[0];
    const packets: Array<{ pts?: string | number; flags?: string }> = Array.isArray(parsed?.packets)
      ? parsed.packets
      : [];
    const width = Number(stream?.width || 0);
    const height = Number(stream?.height || 0);
    const pixFmt = String(stream?.pix_fmt || "yuv420p");
    const tbStr = String(stream?.time_base || "1/15360");
    const tbParts = tbStr.split("/");
    const tbDen = tbParts.length === 2 ? Number(tbParts[1]) : 15360;
    const timescale = Number.isFinite(tbDen) && tbDen > 0 ? tbDen : 15360;

    if (width <= 0 || height <= 0 || packets.length === 0) return null;

    // Sort packets in presentation order (pts ascending) to get exact 0-based frameIndex
    const sorted = packets
      .map((p) => ({
        pts: Number(p.pts),
        isKey: String(p.flags || "").startsWith("K"),
      }))
      .filter((p) => Number.isFinite(p.pts))
      .sort((a, b) => a.pts - b.pts);

    const nbFrames = Number(stream?.nb_frames || sorted.length);
    if (sorted.length === 0 || (nbFrames > 0 && Math.abs(sorted.length - nbFrames) > 0)) {
      return null;
    }

    const keyframes: VideoKeyframeEntry[] = [];
    for (let i = 0; i < sorted.length; i++) {
      if (sorted[i].isKey) {
        keyframes.push({
          frameIndex: i,
          pts: sorted[i].pts,
          ptsTimeSec: sorted[i].pts / timescale,
        });
      }
    }

    if (keyframes.length === 0) return null;
    return {
      width,
      height,
      pixFmt,
      timescale,
      frameCount: sorted.length,
      keyframes,
    };
  } catch {
    return null;
  }
}

export function computeGopWindow(
  keyframes: VideoKeyframeEntry[],
  totalFrames: number,
  dirtyRanges: DirtyFrameRange[],
  maxRatio = 0.72
): GopWindow | null {
  if (!keyframes.length || !dirtyRanges.length || totalFrames <= 0) return null;
  const dirtyMin = dirtyRanges[0].startFrame;
  const dirtyMax = dirtyRanges[dirtyRanges.length - 1].endFrame;

  let kPrev: VideoKeyframeEntry = keyframes[0];
  for (const k of keyframes) {
    if (k.frameIndex <= dirtyMin) {
      kPrev = k;
    } else {
      break;
    }
  }

  let kNext: VideoKeyframeEntry | null = null;
  for (const k of keyframes) {
    if (k.frameIndex > dirtyMax) {
      kNext = k;
      break;
    }
  }

  const kPrevFrame = kPrev.frameIndex;
  const kNextFrame = kNext ? kNext.frameIndex : totalFrames;
  if (kNextFrame - kPrevFrame >= totalFrames * maxRatio) {
    return null;
  }

  return {
    kPrevFrame,
    kPrevPtsTimeSec: kPrev.ptsTimeSec,
    kNextFrame,
    kNextPtsTimeSec: kNext ? kNext.ptsTimeSec : null,
  };
}

export async function runFfmpegAsync(
  ffArgs: string[],
  options?: {
    totalDurationMs?: number;
    onProgress?: (ratio: number) => void;
  }
): Promise<void> {
  const args = options?.onProgress
    ? ["-progress", "pipe:1", "-nostats", ...ffArgs]
    : ffArgs;

  await new Promise<void>((resolve, reject) => {
    const child = spawn("ffmpeg", args, { shell: false, windowsHide: true });
    let stderr = "";
    let stdoutBuf = "";
    const totalMs = Math.max(1, options?.totalDurationMs || 1000);

    if (options?.onProgress) {
      child.stdout.on("data", (chunk) => {
        stdoutBuf += chunk.toString("utf-8");
        const lines = stdoutBuf.split(/[\r\n]+/);
        stdoutBuf = stdoutBuf.endsWith("\n") || stdoutBuf.endsWith("\r") ? "" : lines.pop() || "";
        for (const line of lines) {
          if (line.startsWith("out_time_us=") || line.startsWith("out_time_ms=")) {
            const rawVal = Number(line.split("=")[1]);
            if (Number.isFinite(rawVal) && rawVal >= 0) {
              // FFmpeg reports microseconds in both out_time_us and out_time_ms keys
              const elapsedMs = rawVal / 1000;
              options.onProgress!(Math.max(0, Math.min(1, elapsedMs / totalMs)));
            }
          }
        }
      });
    }

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf-8");
    });

    child.on("close", (code) => {
      if (code === 0) {
        options?.onProgress?.(1);
        resolve();
      } else {
        reject(new Error(`FFmpeg 실행 실패 (code=${code}): ${stderr.slice(0, 400)}`));
      }
    });
    child.on("error", (err) => reject(err));
  });
}

/**
 * Splits srcMp4 at [0..kPrevFrame) and [kNextFrame..totalFrames) via lossless `-c:v copy`,
 * inserts the freshly re-encoded `midVideoPath` (`[kPrevFrame..kNextFrame)`),
 * and verifies exact total frame count.
 */
export async function spliceVideoWithGopCopy(params: {
  srcMp4Path: string;
  midVideoPath: string;
  gopWin: GopWindow;
  totalFrames: number;
  outVideoPath: string;
  workDir: string;
}): Promise<void> {
  const { srcMp4Path, midVideoPath, gopWin, totalFrames, outVideoPath, workDir } = params;
  const expectedMidFrames = gopWin.kNextFrame - gopWin.kPrevFrame;
  const probedMid = probeVideoStreamFrames(midVideoPath);
  if (!probedMid || probedMid.frameCount !== expectedMidFrames) {
    throw new Error(`GOP 중간 구간 프레임 수 불일치 (기대: ${expectedMidFrames}, 실제: ${probedMid?.frameCount ?? 0})`);
  }

  fs.mkdirSync(workDir, { recursive: true });
  const concatItems: string[] = [];

  if (gopWin.kPrevFrame > 0) {
    const prefPath = path.join(workDir, "pref.mp4");
    await runFfmpegAsync([
      "-y", "-v", "error", "-i", srcMp4Path,
      "-frames:v", String(gopWin.kPrevFrame), "-c:v", "copy", "-an", prefPath,
    ]);
    const probedPref = probeVideoStreamFrames(prefPath);
    if (!probedPref || probedPref.frameCount !== gopWin.kPrevFrame) {
      throw new Error(`Prefix 프레임 수 불일치 (기대: ${gopWin.kPrevFrame}, 실제: ${probedPref?.frameCount ?? 0})`);
    }
    concatItems.push(prefPath);
  }

  concatItems.push(midVideoPath);

  if (gopWin.kNextPtsTimeSec !== null && gopWin.kNextFrame < totalFrames) {
    const sufPath = path.join(workDir, "suf.mp4");
    const expectedSufFrames = totalFrames - gopWin.kNextFrame;
    await runFfmpegAsync([
      "-y", "-v", "error", "-ss", gopWin.kNextPtsTimeSec.toFixed(6), "-i", srcMp4Path,
      "-c:v", "copy", "-an", sufPath,
    ]);
    const probedSuf = probeVideoStreamFrames(sufPath);
    if (!probedSuf || probedSuf.frameCount !== expectedSufFrames) {
      throw new Error(`Suffix 프레임 수 불일치 (기대: ${expectedSufFrames}, 실제: ${probedSuf?.frameCount ?? 0})`);
    }
    concatItems.push(sufPath);
  }

  const listPath = path.join(workDir, "concat_list.txt");
  const listContent = concatItems
    .map((p) => `file '${path.resolve(p).replace(/'/g, "'\\''")}'`)
    .join("\n");
  fs.writeFileSync(listPath, listContent, "utf-8");

  await runFfmpegAsync([
    "-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", listPath,
    "-c", "copy", "-movflags", "+faststart", outVideoPath,
  ]);

  const probedOut = probeVideoStreamFrames(outVideoPath);
  if (!probedOut || probedOut.frameCount !== totalFrames) {
    throw new Error(`병합 출력 프레임 수 불일치 (기대: ${totalFrames}, 실제: ${probedOut?.frameCount ?? 0})`);
  }
}

export async function stitchPartialRenderedBase(params: {
  baseMp4Path: string;
  totalFrames: number;
  fps: 30 | 60;
  dirtyRanges: DirtyFrameRange[];
  chunkPaths: string[];
  tempOutPath: string;
  onProgress?: (ratio: number, label?: string) => void;
}): Promise<{ mode: "gop-copy" | "full-trim" }> {
  const { baseMp4Path, totalFrames, fps, dirtyRanges, chunkPaths, tempOutPath, onProgress } = params;

  if (dirtyRanges.length === 0 || dirtyRanges.length !== chunkPaths.length) {
    throw new Error("부분 렌더링 구간과 청크 파일 개수가 일치하지 않습니다.");
  }

  for (let i = 0; i < dirtyRanges.length; i++) {
    const expectedFrames = dirtyRanges[i].endFrame - dirtyRanges[i].startFrame + 1;
    const probedChunk = probeVideoStreamFrames(chunkPaths[i]);
    if (!probedChunk || probedChunk.frameCount !== expectedFrames) {
      throw new Error(
        `부분 청크 #${i + 1} 프레임 수 불일치 (기대: ${expectedFrames}, 실제: ${probedChunk?.frameCount ?? 0})`
      );
    }
  }

  // Fast Path: Keyframe-aligned GOP splice (-c copy untouched prefix/suffix, re-encode ONLY dirty GOP window)
  const gopWorkDir = path.join(path.dirname(tempOutPath), `.gop-base-${Date.now()}`);
  try {
    const gopInfo = probeVideoGopInfo(baseMp4Path);
    const gopWin = gopInfo ? computeGopWindow(gopInfo.keyframes, totalFrames, dirtyRanges) : null;
    if (gopInfo && gopWin && gopInfo.frameCount === totalFrames) {
      onProgress?.(0.15, "키프레임 경계 분석 완료 — 무변경 구간 무재인코딩(-c copy) 병합 시작");
      const midPixFmt = gopInfo.pixFmt === "yuvj420p" ? "yuvj420p" : "yuv420p";
      const midOutPath = path.join(gopWorkDir, "mid.mp4");
      fs.mkdirSync(gopWorkDir, { recursive: true });

      const cleanSlices: Array<{ relStart: number; relEnd: number; label: string }> = [];
      const concatLabels: string[] = [];
      const dirtyStartIdx = 1; // input 0 is baseMp4Path seeked at kPrevPtsTimeSec (if needed)

      let cursor = gopWin.kPrevFrame;
      for (let i = 0; i < dirtyRanges.length; i++) {
        const r = dirtyRanges[i];
        if (r.startFrame > cursor) {
          const lbl = `[v_mc_${i}]`;
          cleanSlices.push({
            relStart: cursor - gopWin.kPrevFrame,
            relEnd: r.startFrame - gopWin.kPrevFrame,
            label: lbl,
          });
          concatLabels.push(lbl);
        }
        concatLabels.push(`[v_md_${i}]`);
        cursor = r.endFrame + 1;
      }
      if (cursor < gopWin.kNextFrame) {
        const lbl = `[v_mc_tail]`;
        cleanSlices.push({
          relStart: cursor - gopWin.kPrevFrame,
          relEnd: gopWin.kNextFrame - gopWin.kPrevFrame,
          label: lbl,
        });
        concatLabels.push(lbl);
      }

      const midInputArgs: string[] = ["-y", "-v", "error"];
      const midFilterParts: string[] = [];
      let nextInIdx = 0;

      if (cleanSlices.length > 0) {
        const baseInIdx = nextInIdx++;
        midInputArgs.push("-ss", gopWin.kPrevPtsTimeSec.toFixed(6), "-i", baseMp4Path);
        if (cleanSlices.length > 1) {
          const splitLabels = cleanSlices.map((_, idx) => `[v_msrc_${idx}]`).join("");
          midFilterParts.push(`[${baseInIdx}:v]split=${cleanSlices.length}${splitLabels}`);
          cleanSlices.forEach((sl, idx) => {
            midFilterParts.push(
              `[v_msrc_${idx}]trim=start_frame=${sl.relStart}:end_frame=${sl.relEnd},setpts=PTS-STARTPTS,fps=${fps},scale=1920:1080,setsar=1,format=${midPixFmt}${sl.label}`
            );
          });
        } else {
          const sl = cleanSlices[0];
          midFilterParts.push(
            `[${baseInIdx}:v]trim=start_frame=${sl.relStart}:end_frame=${sl.relEnd},setpts=PTS-STARTPTS,fps=${fps},scale=1920:1080,setsar=1,format=${midPixFmt}${sl.label}`
          );
        }
      }

      for (let i = 0; i < dirtyRanges.length; i++) {
        const r = dirtyRanges[i];
        const chunkInIdx = nextInIdx++;
        const chunkFrames = r.endFrame - r.startFrame + 1;
        midInputArgs.push("-i", chunkPaths[i]);
        midFilterParts.push(
          `[${chunkInIdx}:v]trim=start_frame=0:end_frame=${chunkFrames},setpts=PTS-STARTPTS,fps=${fps},scale=1920:1080,setsar=1,format=${midPixFmt}[v_md_${i}]`
        );
      }
      void dirtyStartIdx;

      if (concatLabels.length === 1) {
        midFilterParts.push(`${concatLabels[0]}copy[v_mid_out]`);
      } else {
        midFilterParts.push(`${concatLabels.join("")}concat=n=${concatLabels.length}:v=1:a=0[v_mid_out]`);
      }

      const midFramesCount = gopWin.kNextFrame - gopWin.kPrevFrame;
      await runFfmpegAsync(
        [
          ...midInputArgs,
          "-filter_complex",
          midFilterParts.join(";"),
          "-map",
          "[v_mid_out]",
          "-frames:v",
          String(midFramesCount),
          "-an",
          "-c:v",
          "libx264",
          "-preset",
          "veryfast",
          "-crf",
          "15",
          "-pix_fmt",
          midPixFmt,
          "-video_track_timescale",
          String(gopInfo.timescale),
          midOutPath,
        ],
        {
          totalDurationMs: (midFramesCount / fps) * 1000,
          onProgress: (ratio) => onProgress?.(0.2 + ratio * 0.55),
        }
      );

      onProgress?.(0.8, "무변경 앞뒤 구간 무재인코딩(-c copy) 이어붙이기 중...");
      await spliceVideoWithGopCopy({
        srcMp4Path: baseMp4Path,
        midVideoPath: midOutPath,
        gopWin,
        totalFrames,
        outVideoPath: tempOutPath,
        workDir: gopWorkDir,
      });

      replaceFileSafeWithNewInode(tempOutPath, baseMp4Path);
      onProgress?.(1, "GOP 무재인코딩 병합 완료");
      return { mode: "gop-copy" };
    }
  } catch (gopErr: any) {
    console.warn(`[PartialBlur] GOP -c copy 병합 폴백 -> 전체 트림 병합:`, gopErr?.message || gopErr);
    try {
      if (fs.existsSync(tempOutPath)) fs.unlinkSync(tempOutPath);
    } catch {}
  } finally {
    try {
      fs.rmSync(gopWorkDir, { recursive: true, force: true });
    } catch {}
  }

  // Fallback Path: Full filter_complex trim + encode
  const inputArgs: string[] = ["-y", "-v", "error"];
  const filterParts: string[] = [];
  const concatLabels: string[] = [];
  let nextInputIdx = 0;
  let frameCursor = 0;

  for (let i = 0; i < dirtyRanges.length; i++) {
    const r = dirtyRanges[i];
    if (r.startFrame < frameCursor || r.endFrame >= totalFrames || r.endFrame < r.startFrame) {
      throw new Error(`유효하지 않은 부분 렌더링 프레임 범위: ${r.startFrame}-${r.endFrame} / ${totalFrames}`);
    }

    if (r.startFrame > frameCursor) {
      const cleanIdx = nextInputIdx++;
      const cleanLabel = `[v_clean_${i}]`;
      inputArgs.push("-i", baseMp4Path);
      filterParts.push(
        `[${cleanIdx}:v]trim=start_frame=${frameCursor}:end_frame=${r.startFrame},setpts=PTS-STARTPTS,fps=${fps},scale=1920:1080,setsar=1,format=yuv420p${cleanLabel}`
      );
      concatLabels.push(cleanLabel);
    }

    const dirtyIdx = nextInputIdx++;
    const dirtyLabel = `[v_dirty_${i}]`;
    const dirtyFrameCount = r.endFrame - r.startFrame + 1;
    inputArgs.push("-i", chunkPaths[i]);
    filterParts.push(
      `[${dirtyIdx}:v]trim=start_frame=0:end_frame=${dirtyFrameCount},setpts=PTS-STARTPTS,fps=${fps},scale=1920:1080,setsar=1,format=yuv420p${dirtyLabel}`
    );
    concatLabels.push(dirtyLabel);

    frameCursor = r.endFrame + 1;
  }

  if (frameCursor < totalFrames) {
    const tailIdx = nextInputIdx++;
    const tailLabel = `[v_clean_tail]`;
    inputArgs.push("-i", baseMp4Path);
    filterParts.push(
      `[${tailIdx}:v]trim=start_frame=${frameCursor}:end_frame=${totalFrames},setpts=PTS-STARTPTS,fps=${fps},scale=1920:1080,setsar=1,format=yuv420p${tailLabel}`
    );
    concatLabels.push(tailLabel);
  }

  if (concatLabels.length === 1) {
    filterParts.push(`${concatLabels[0]}copy[v_out]`);
  } else {
    filterParts.push(`${concatLabels.join("")}concat=n=${concatLabels.length}:v=1:a=0[v_out]`);
  }

  await runFfmpegAsync(
    [
      ...inputArgs,
      "-filter_complex",
      filterParts.join(";"),
      "-map",
      "[v_out]",
      "-an",
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-crf",
      "15",
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "+faststart",
      tempOutPath,
    ],
    {
      totalDurationMs: (totalFrames / fps) * 1000,
      onProgress: (ratio) => onProgress?.(ratio),
    }
  );

  const probedOut = probeVideoStreamFrames(tempOutPath);
  if (!probedOut || probedOut.frameCount !== totalFrames) {
    throw new Error(
      `병합된 베이스 영상 프레임 수 불일치 (기대: ${totalFrames}, 실제: ${probedOut?.frameCount ?? 0})`
    );
  }

  replaceFileSafeWithNewInode(tempOutPath, baseMp4Path);
  return { mode: "full-trim" };
}
