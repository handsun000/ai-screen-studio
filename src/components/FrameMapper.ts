import type { BlurKeyframe, BlurRegion, BlurStyle, EditPlan, EditSegment, TimeRegion } from "../types";

export interface ResolvedBlurBox {
  key: string;
  left: number;
  top: number;
  width: number;
  height: number;
  opacity: number;
  borderRadius: number;
  blurRadius: number;
  styleMode: BlurStyle;
  label?: string;
}

export function resolveBlurRectAtMs(
  region: BlurRegion,
  rawVideoTimeMs: number
): { x: number; y: number; width: number; height: number; visible: boolean } {
  const kfs = Array.isArray(region.keyframes) ? region.keyframes : null;
  if (!kfs || kfs.length === 0) {
    return { x: region.x, y: region.y, width: region.width, height: region.height, visible: true };
  }
  const sorted =
    kfs.length > 1 && kfs[0].ms > kfs[kfs.length - 1].ms ? [...kfs].sort((a, b) => a.ms - b.ms) : kfs;
  if (rawVideoTimeMs <= sorted[0].ms) {
    const k0: BlurKeyframe = sorted[0];
    return { x: k0.x, y: k0.y, width: k0.width, height: k0.height, visible: k0.visible !== false };
  }
  const last = sorted[sorted.length - 1];
  if (rawVideoTimeMs >= last.ms) {
    return { x: last.x, y: last.y, width: last.width, height: last.height, visible: last.visible !== false };
  }
  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i];
    const b = sorted[i + 1];
    if (rawVideoTimeMs >= a.ms && rawVideoTimeMs <= b.ms) {
      if (a.visible === false && b.visible === false) {
        return { x: b.x, y: b.y, width: b.width, height: b.height, visible: false };
      }
      if (a.visible === false && b.visible !== false) {
        if (rawVideoTimeMs < b.ms - 60) {
          return { x: b.x, y: b.y, width: b.width, height: b.height, visible: false };
        }
        return { x: b.x, y: b.y, width: b.width, height: b.height, visible: true };
      }
      const span = Math.max(1, b.ms - a.ms);
      const t = Math.max(0, Math.min(1, (rawVideoTimeMs - a.ms) / span));
      return {
        x: a.x + (b.x - a.x) * t,
        y: a.y + (b.y - a.y) * t,
        width: a.width + (b.width - a.width) * t,
        height: a.height + (b.height - a.height) * t,
        visible: true,
      };
    }
  }
  return { x: region.x, y: region.y, width: region.width, height: region.height, visible: true };
}

export function evaluateBlurRegionsAtFrame(params: {
  blurRegions?: BlurRegion[];
  editPlan: EditPlan;
  compTimeMs: number;
  rawVideoTimeMs: number;
  viewportWidth: number;
  viewportHeight: number;
  windowWidth: number;
  windowHeight: number;
  precomputedCompWindows?: Array<{ compStartMs: number; compEndMs: number; hasStart: boolean; hasEnd: boolean }>;
}): ResolvedBlurBox[] {
  const {
    blurRegions,
    editPlan,
    compTimeMs,
    rawVideoTimeMs,
    viewportWidth,
    viewportHeight,
    windowWidth,
    windowHeight,
    precomputedCompWindows,
  } = params;

  if (!blurRegions || blurRegions.length === 0) {
    return [];
  }

  const bakedIntroDurationMs = editPlan.narration?.introBakedIntoVideo
    ? Number(editPlan.narration.bakedIntroDurationMs || 0)
    : 0;
  if (bakedIntroDurationMs > 0 && compTimeMs < bakedIntroDurationMs - 40) {
    return [];
  }

  const effectiveVw = viewportWidth && viewportWidth > 0 ? viewportWidth : 1920;
  const effectiveVh = viewportHeight && viewportHeight > 0 ? viewportHeight : 1080;
  const scaleX = windowWidth / effectiveVw;
  const scaleY = windowHeight / effectiveVh;
  const fps = Math.max(1, editPlan.fps || 60);
  const frameDurationMs = 1000 / fps;
  const totalCompMs =
    editPlan.totalDurationFrames && editPlan.totalDurationFrames > 0
      ? (editPlan.totalDurationFrames / fps) * 1000
      : Infinity;
  const FADE_WINDOW_MS = 120;
  const EPSILON_MS = 1.0;

  const boxes: ResolvedBlurBox[] = [];
  for (let idx = 0; idx < blurRegions.length; idx++) {
    const region = blurRegions[idx];
    const pre = precomputedCompWindows?.[idx];
    const hasStart = pre ? pre.hasStart : region.startMs != null && region.startMs > 0;
    const hasEnd = pre ? pre.hasEnd : region.endMs != null && region.endMs > 0;
    const compStartMs = pre
      ? pre.compStartMs
      : hasStart
      ? videoTimeMsToCompTimeMs(region.startMs!, editPlan)
      : 0;
    const compEndMs = pre
      ? pre.compEndMs
      : hasEnd
      ? videoTimeMsToCompTimeMs(region.endMs!, editPlan)
      : Infinity;

    if (compTimeMs + EPSILON_MS < compStartMs || compTimeMs - EPSILON_MS > compEndMs) {
      continue;
    }

    const resolvedBox = resolveBlurRectAtMs(region, rawVideoTimeMs);
    if (!resolvedBox.visible) {
      continue;
    }

    const clipX0 = Math.max(0, resolvedBox.x);
    const clipY0 = Math.max(0, resolvedBox.y);
    const clipX1 = Math.min(effectiveVw, resolvedBox.x + resolvedBox.width);
    const clipY1 = Math.min(effectiveVh, resolvedBox.y + resolvedBox.height);
    const clippedW = clipX1 - clipX0;
    const clippedH = clipY1 - clipY0;
    if (clippedW < 4 || clippedH < 4) {
      continue;
    }

    let opacity = region.opacity != null ? Math.max(0, Math.min(1, region.opacity)) : 1.0;
    const startsAtBodyBegin = hasStart && compStartMs <= bakedIntroDurationMs + frameDurationMs;
    const endsAtVideoEnd = hasEnd && Number.isFinite(totalCompMs) && compEndMs >= totalCompMs - frameDurationMs;

    if (hasStart && !startsAtBodyBegin && compTimeMs - compStartMs < FADE_WINDOW_MS) {
      opacity *= Math.max(0, Math.min(1, (compTimeMs - compStartMs) / FADE_WINDOW_MS));
    } else if (hasEnd && !endsAtVideoEnd && compEndMs - compTimeMs < FADE_WINDOW_MS) {
      opacity *= Math.max(0, Math.min(1, (compEndMs - compTimeMs) / FADE_WINDOW_MS));
    }

    const left = Math.round(clipX0 * scaleX);
    const top = Math.round(clipY0 * scaleY);
    const width = Math.max(4, Math.round(clippedW * scaleX));
    const height = Math.max(4, Math.round(clippedH * scaleY));
    const borderRadius = region.borderRadius != null ? region.borderRadius : 6;
    const blurRadius = region.blurRadius != null ? Math.max(2, region.blurRadius) : 16;
    const styleMode: BlurStyle = region.style || "blur";
    const label = region.label && width >= 50 && height >= 20 ? region.label : undefined;

    boxes.push({
      key: region.id || `blur-${idx}`,
      left,
      top,
      width,
      height,
      opacity,
      borderRadius,
      blurRadius,
      styleMode,
      label,
    });
  }

  return boxes;
}

export function getSegmentAtFrame(
  frame: number,
  editPlan: EditPlan
): EditSegment | null {
  let best: EditSegment | null = null;
  let bestSpan = Infinity;

  for (const seg of editPlan.segments) {
    if (frame >= seg.startFrame && frame <= seg.endFrame) {
      const span = seg.endFrame - seg.startFrame;
      if (span < bestSpan) {
        best = seg;
        bestSpan = span;
      }
    }
  }
  return best;
}

export function frameToVideoTime(
  frame: number,
  editPlan: EditPlan
): number {
  const { fps, segments, timeRegions } = editPlan;

  if (timeRegions && timeRegions.length > 0) {
    if (frame <= timeRegions[0].compStartFrame) {
      return Math.max(0, timeRegions[0].videoStartFrame / fps);
    }
    for (const r of timeRegions) {
      if (frame >= r.compStartFrame && frame <= r.compEndFrame) {
        const videoFrame = r.videoStartFrame + (frame - r.compStartFrame) * r.speed;
        return Math.max(0, videoFrame / fps);
      }
    }
    const last = timeRegions[timeRegions.length - 1];
    const extraFrames = Math.max(0, frame - last.compEndFrame);
    return Math.max(0, (last.videoEndFrame + extraFrames) / fps);
  }

  const maxSpan = editPlan.totalDurationFrames;
  const actionSegments = segments
    .filter((s) => s.endFrame - s.startFrame < maxSpan)
    .sort((a, b) => a.startFrame - b.startFrame);

  const hasVariableSpeed = actionSegments.some((s) => s.speed !== 1.0);
  if (actionSegments.length === 0 || !hasVariableSpeed) {
    return frame / fps;
  }

  let videoTimeMs = 0;
  let lastEndFrame = 0;

  for (const seg of actionSegments) {
    if (frame <= lastEndFrame) break;

    const gapStart = lastEndFrame;
    const gapEnd = seg.startFrame;
    if (frame <= gapEnd) {
      const gapFrames = frame - gapStart;
      videoTimeMs += (gapFrames / fps) * 1000;
      return videoTimeMs / 1000;
    }
    videoTimeMs += ((gapEnd - gapStart) / fps) * 1000;

    if (frame <= seg.endFrame) {
      const segFrames = frame - seg.startFrame;
      videoTimeMs += (segFrames / fps) * seg.speed * 1000;
      return videoTimeMs / 1000;
    }
    const fullSegFrames = seg.endFrame - seg.startFrame;
    videoTimeMs += (fullSegFrames / fps) * seg.speed * 1000;

    lastEndFrame = seg.endFrame;
  }

  const remaining = frame - lastEndFrame;
  videoTimeMs += (remaining / fps) * 1000;

  return videoTimeMs / 1000;
}

export function videoFrameToCompFrameExact(
  videoFrame: number,
  editPlan: EditPlan
): number {
  const { timeRegions } = editPlan;
  if (!timeRegions || timeRegions.length === 0) {
    return videoFrame;
  }

  if (videoFrame <= timeRegions[0].videoStartFrame) {
    return timeRegions[0].compStartFrame;
  }

  for (const r of timeRegions) {
    if (r.videoEndFrame <= r.videoStartFrame) continue;
    if (videoFrame >= r.videoStartFrame && videoFrame <= r.videoEndFrame) {
      const rawSpan = Math.max(1e-6, r.videoEndFrame - r.videoStartFrame);
      const progress = Math.max(0, Math.min(1, (videoFrame - r.videoStartFrame) / rawSpan));
      return r.compStartFrame + progress * (r.compEndFrame - r.compStartFrame);
    }
  }

  const last = timeRegions[timeRegions.length - 1];
  const extra = Math.max(0, videoFrame - last.videoEndFrame);
  return last.compEndFrame + extra;
}

export function videoFrameToCompFrame(
  videoFrame: number,
  editPlan: EditPlan
): number {
  return Math.round(videoFrameToCompFrameExact(videoFrame, editPlan));
}

export function videoTimeMsToCompTimeMs(
  videoTimeMs: number,
  editPlan: EditPlan
): number {
  const fps = editPlan.fps || 60;
  const rawFrame = (videoTimeMs / 1000) * fps;
  const compFrame = videoFrameToCompFrameExact(rawFrame, editPlan);
  return (compFrame / fps) * 1000;
}

export function mergeContiguousTimeRegions(regions?: TimeRegion[]): TimeRegion[] {
  if (!regions || regions.length === 0) return [];
  const merged: TimeRegion[] = [];
  for (const r of regions) {
    if (r.compEndFrame <= r.compStartFrame || r.videoEndFrame <= r.videoStartFrame) {
      continue;
    }
    const prev = merged[merged.length - 1];
    if (
      prev &&
      Math.abs(prev.speed - 1.0) < 0.001 &&
      Math.abs(r.speed - 1.0) < 0.001 &&
      prev.compEndFrame === r.compStartFrame &&
      prev.videoEndFrame === r.videoStartFrame
    ) {
      prev.compEndFrame = r.compEndFrame;
      prev.videoEndFrame = r.videoEndFrame;
    } else {
      merged.push({ ...r });
    }
  }
  return merged;
}
