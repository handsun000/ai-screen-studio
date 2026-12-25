// Unified Timeline, Time-Warp & Camera Coordinate Adapter
// Single Source of Truth for dashboard frontend modules (pure ESM, zero DOM dependencies).
// Mirrors src/components/FrameMapper.ts, FloatingWindow.tsx, and CameraTransform.tsx 1:1.

export function isMergedScenarioDetails(details) {
  if (!details || typeof details !== "object") return false;
  const nar = details.narration || details.editPlan?.narration;
  if (Array.isArray(nar?.mergedFromSlugs) && nar.mergedFromSlugs.length > 0) return true;
  if (Array.isArray(details.browsePlan?.mergedFromSlugs) && details.browsePlan.mergedFromSlugs.length > 0) {
    return true;
  }
  return false;
}

/**
 * Normalizes timeline playback mode into 3 explicit states:
 * - "raw": unrendered body/raw recording
 * - "rendered-merged": chapter-merged MP4 (1:1 timeline, never double-apply timeRegions)
 * - "rendered-single": single-scenario Remotion render (uses editPlan.timeRegions)
 */
export function getTimelineMode(details, videoMode = "raw") {
  if (isMergedScenarioDetails(details)) return "rendered-merged";
  if (videoMode === "rendered") return "rendered-single";
  return "raw";
}

export function videoFrameToCompFrameExact(videoFrame, editPlan) {
  const regions = editPlan?.timeRegions;
  if (!Array.isArray(regions) || regions.length === 0) return videoFrame;
  if (videoFrame <= regions[0].videoStartFrame) return regions[0].compStartFrame;
  for (const r of regions) {
    if (r.videoEndFrame <= r.videoStartFrame) continue;
    if (videoFrame >= r.videoStartFrame && videoFrame <= r.videoEndFrame) {
      const rawSpan = Math.max(1e-6, r.videoEndFrame - r.videoStartFrame);
      const progress = Math.max(0, Math.min(1, (videoFrame - r.videoStartFrame) / rawSpan));
      return r.compStartFrame + progress * (r.compEndFrame - r.compStartFrame);
    }
  }
  const last = regions[regions.length - 1];
  return last.compEndFrame + Math.max(0, videoFrame - last.videoEndFrame);
}

export function videoFrameToCompFrame(videoFrame, editPlan) {
  return Math.round(videoFrameToCompFrameExact(videoFrame, editPlan));
}

export function videoTimeMsToCompTimeMs(rawTimeMs, editPlanOrDetails, completedRegions = null) {
  if (isMergedScenarioDetails(editPlanOrDetails)) {
    return rawTimeMs;
  }
  const editPlan = editPlanOrDetails?.editPlan ? editPlanOrDetails.editPlan : editPlanOrDetails;
  const regions = editPlan?.timeRegions;
  const fps = Number(editPlan?.fps || 60);
  if (!Array.isArray(regions) || regions.length === 0) return rawTimeMs;

  const rawFrame = (rawTimeMs / 1000) * fps;
  let compF = null;
  for (let idx = 0; idx < regions.length; idx++) {
    const r = regions[idx];
    if (rawFrame >= r.videoStartFrame && rawFrame <= r.videoEndFrame) {
      const vSpan = r.videoEndFrame - r.videoStartFrame;
      const cSpan = r.compEndFrame - r.compStartFrame;
      if (completedRegions && completedRegions.has(idx) && cSpan > vSpan) {
        const progressedRawF = Math.max(0, Math.min(vSpan, rawFrame - r.videoStartFrame));
        compF = r.compStartFrame + (cSpan - vSpan) + progressedRawF;
        break;
      }
      if (vSpan <= 0.0001 || r.speed <= 0.0001) {
        compF = r.compStartFrame;
        break;
      }
      const ratio = (rawFrame - r.videoStartFrame) / vSpan;
      compF = r.compStartFrame + ratio * cSpan;
      break;
    }
  }
  if (compF === null) {
    const last = regions[regions.length - 1];
    if (rawFrame > last.videoEndFrame) {
      const extraF = rawFrame - last.videoEndFrame;
      compF = last.compEndFrame + extraF;
    } else {
      return rawTimeMs;
    }
  }
  if (completedRegions && completedRegions.size > 0) {
    for (const cIdx of completedRegions) {
      const rc = regions[cIdx];
      if (rc && rawFrame >= rc.videoStartFrame - 1) {
        const rvSpan = Math.max(0, rc.videoEndFrame - rc.videoStartFrame);
        const rcSpan = Math.max(0, rc.compEndFrame - rc.compStartFrame);
        const minCompF = rc.compStartFrame + Math.max(0, rcSpan - rvSpan);
        if (compF < minCompF) compF = minCompF;
      }
    }
  }
  return (compF / fps) * 1000;
}

export function compTimeMsToVideoTimeMs(compTimeMs, editPlanOrDetails) {
  if (isMergedScenarioDetails(editPlanOrDetails)) {
    return compTimeMs;
  }
  const editPlan = editPlanOrDetails?.editPlan ? editPlanOrDetails.editPlan : editPlanOrDetails;
  const regions = editPlan?.timeRegions;
  const fps = Number(editPlan?.fps || 60);
  if (!Array.isArray(regions) || regions.length === 0) return compTimeMs;

  const compFrame = (compTimeMs / 1000) * fps;
  for (const r of regions) {
    if (compFrame >= r.compStartFrame && compFrame <= r.compEndFrame) {
      const vFrame = r.videoStartFrame + (compFrame - r.compStartFrame) * r.speed;
      return (vFrame / fps) * 1000;
    }
  }
  const last = regions[regions.length - 1];
  if (compFrame > last.compEndFrame) {
    return (last.videoEndFrame / fps) * 1000;
  }
  return compTimeMs;
}

export function playerSecToRawSec(playerSec, details, videoMode = "raw") {
  const safePlayerSec = Math.max(0, Number(playerSec || 0));
  const mode = getTimelineMode(details, videoMode);
  if (mode === "rendered-single" && details?.editPlan?.timeRegions?.length) {
    return compTimeMsToVideoTimeMs(safePlayerSec * 1000, details.editPlan) / 1000;
  }
  return safePlayerSec;
}

export function rawMsToPlayerSec(rawMs, details, videoMode = "raw") {
  const safeRawMs = Math.max(0, Number(rawMs || 0));
  const mode = getTimelineMode(details, videoMode);
  if (mode === "rendered-single" && details?.editPlan) {
    const fps = Number(details.editPlan.fps || 60);
    const compFrame = videoFrameToCompFrame((safeRawMs / 1000) * fps, details.editPlan);
    return compFrame / fps;
  }
  return safeRawMs / 1000;
}

export function computeTimeRegionsAndSyncCuesJS(
  cues,
  rawTotalMs,
  fps,
  momentsList = [],
  bakedIntroDurationMs = 0
) {
  const safeRawTotalMs = Math.max(1000, Math.round(rawTotalMs || 15000));
  const rawTotalFrames = Math.max(1, Math.round((safeRawTotalMs / 1000) * fps));
  if (!Array.isArray(cues) || cues.length === 0) {
    return {
      cues: [],
      timeRegions: [
        {
          videoStartFrame: 0,
          videoEndFrame: rawTotalFrames,
          compStartFrame: 0,
          compEndFrame: rawTotalFrames,
          speed: 1.0,
        },
      ],
      totalDurationFrames: rawTotalFrames,
      rawDurationFrames: rawTotalFrames,
    };
  }

  const interactiveMoments = (momentsList || []).filter(
    (m) => m.type !== "wait" && m.type !== "navigate" && typeof m.timestamp === "number"
  );
  const allMissingAnchor = cues.every((c) => typeof c.videoStartMs !== "number");
  if (allMissingAnchor) {
    cues.forEach((c, idx) => {
      if (idx === 0 && (c.isIntro || (c.startMs || 0) <= 600)) {
        c.videoStartMs = Math.min(400, Math.max(100, Number(c.startMs || 200)));
      } else {
        const mIdx = cues[0]?.isIntro || (cues[0]?.startMs || 0) <= 600 ? idx - 1 : idx;
        if (mIdx >= 0 && mIdx < interactiveMoments.length && cues.length - 1 <= interactiveMoments.length) {
          const mTs = Number(interactiveMoments[mIdx].timestamp || 0);
          if ((c.startMs || 0) > mTs + 250) {
            c.videoStartMs = Math.max(0, mTs - 200);
          } else {
            c.videoStartMs = Math.max(0, Number(c.startMs || 0));
          }
        } else {
          c.videoStartMs = Math.max(0, Number(c.startMs || 0));
        }
      }
    });
  } else {
    cues.forEach((c) => {
      if (typeof c.videoStartMs !== "number" || isNaN(c.videoStartMs)) {
        c.videoStartMs = Math.max(0, Number(c.startMs || 0));
      } else {
        c.videoStartMs = Math.max(0, Math.round(c.videoStartMs));
      }
    });
  }

  for (let i = 1; i < cues.length; i++) {
    if (cues[i].videoStartMs < cues[i - 1].videoStartMs + 100) {
      cues[i].videoStartMs = cues[i - 1].videoStartMs + 100;
    }
    if (cues[i].videoStartMs > safeRawTotalMs - 200) {
      cues[i].videoStartMs = Math.max(cues[i - 1].videoStartMs + 50, safeRawTotalMs - 200);
    }
  }

  const n = cues.length;
  for (let i = 0; i < n; i++) {
    if (i < n - 1) {
      cues[i].videoEndMs = Math.max(cues[i].videoStartMs + 100, cues[i + 1].videoStartMs);
    } else {
      cues[i].videoEndMs = Math.max(cues[i].videoStartMs + 300, safeRawTotalMs);
    }
  }

  const timeRegions = [];
  let compCursorFrames = 0;

  function appendRegion(vStartF, vEndF, cStartF, cEndF, cueId) {
    vStartF = Math.max(0, Math.round(vStartF));
    vEndF = Math.max(vStartF, Math.round(vEndF));
    cStartF = Math.max(0, Math.round(cStartF));
    cEndF = Math.max(cStartF, Math.round(cEndF));
    const cSpan = cEndF - cStartF;
    const vSpan = vEndF - vStartF;
    if (cSpan <= 0) return;
    const speed = Number((vSpan / cSpan).toFixed(6));
    const reg = {
      videoStartFrame: vStartF,
      videoEndFrame: vEndF,
      compStartFrame: cStartF,
      compEndFrame: cEndF,
      speed,
    };
    if (cueId !== undefined && cueId !== null) reg.cueId = cueId;
    timeRegions.push(reg);
  }

  const firstVStartMs = cues[0].videoStartMs || 0;
  const firstVStartF = Math.max(0, Math.round((firstVStartMs / 1000) * fps));
  if (firstVStartF > 0) {
    appendRegion(0, firstVStartF, 0, firstVStartF, null);
    compCursorFrames = firstVStartF;
  }

  const speechPadBaseMs = 180;
  for (let i = 0; i < n; i++) {
    const c = cues[i];
    const cueId = Number(c.id || i + 1);
    const vStartMs = Number(c.videoStartMs || 0);
    const vEndMs = Number(c.videoEndMs || vStartMs + 1000);
    const vStartF = i === 0 ? firstVStartF : Math.max(0, Math.min(rawTotalFrames, Math.round((vStartMs / 1000) * fps)));
    let vEndF = i === n - 1 ? rawTotalFrames : Math.max(0, Math.min(rawTotalFrames, Math.round((vEndMs / 1000) * fps)));
    if (vEndF <= vStartF) {
      vEndF = Math.min(rawTotalFrames, vStartF + 1);
    }

    const rawGapMs = Math.max(100, vEndMs - vStartMs);
    const textTrim = String(c.text || "").trim();
    const isSilentCue = textTrim.length === 0;
    const textLen = textTrim.length;
    const audioDurMs = isSilentCue ? 0 : Number(c.audioDurationMs || Math.max(1800, textLen * 145));
    const speechPadMs = i === n - 1 ? 260 : speechPadBaseMs;
    const minSpeechWindowMs = isSilentCue ? 100 : (audioDurMs > 0 ? audioDurMs + speechPadMs : 400);

    const isBakedIntroCue =
      (i === 0 || (Boolean(c.isIntro) && (c.videoStartMs || 0) < Math.max(1000, bakedIntroDurationMs - 200))) &&
      (bakedIntroDurationMs > 0 || (Boolean(c.isIntro) && rawGapMs >= Math.max(3800, audioDurMs + 200)));

    const autoHoldMs = isBakedIntroCue ? 0 : Math.max(0, minSpeechWindowMs - rawGapMs);
    const extraHoldMs = isBakedIntroCue ? 0 : Math.round(Number(c.extraHoldMs || 0));

    const baseWindowMs = isBakedIntroCue ? rawGapMs : Math.max(rawGapMs, minSpeechWindowMs);
    const minAllowedWindowMs = isBakedIntroCue
      ? rawGapMs
      : Math.max(minSpeechWindowMs, Math.max(300, Math.round(rawGapMs * 0.25)));
    const compGapMs = isBakedIntroCue ? rawGapMs : Math.max(minAllowedWindowMs, baseWindowMs + extraHoldMs);
    const effectiveDeltaMs = compGapMs - rawGapMs;

    const rawFrames = Math.max(1, vEndF - vStartF);
    const compFrames = isBakedIntroCue ? rawFrames : Math.max(1, Math.round((compGapMs / 1000) * fps));
    const deltaFrames = compFrames - rawFrames;

    const cStartF = compCursorFrames;
    const cEndF = cStartF + compFrames;

    c.autoHoldMs = Math.round(autoHoldMs);
    c.extraHoldMs = extraHoldMs;
    c.effectiveDeltaMs = Math.round(effectiveDeltaMs);
    c.playbackRate = 1.0;
    c.startMs = Math.round((cStartF / fps) * 1000);
    const cueDurForSub = isSilentCue ? Math.min(compGapMs, 400) : (audioDurMs > 0 ? audioDurMs : Math.min(compGapMs, 2500));
    c.endMs = c.startMs + cueDurForSub;

    const isIntro = Boolean(c.isIntro || (i === 0 && vStartMs <= 600));
    if (Math.abs(deltaFrames) <= 1) {
      appendRegion(vStartF, vEndF, cStartF, cEndF, cueId);
    } else if (deltaFrames > 1) {
      const holdRawF = isIntro
        ? 1
        : Math.min(Math.max(2, Math.round(0.08 * fps)), Math.max(1, Math.floor(rawFrames / 4)));
      let holdVStart = vStartF;
      let holdVEnd = Math.min(vEndF, vStartF + holdRawF);
      if (
        !isIntro &&
        typeof c.holdStartVideoMs === "number" &&
        typeof c.holdEndVideoMs === "number" &&
        c.holdEndVideoMs > c.holdStartVideoMs &&
        c.holdStartVideoMs >= vStartMs &&
        c.holdEndVideoMs <= vEndMs
      ) {
        holdVStart = Math.max(vStartF, Math.min(rawTotalFrames, Math.round((c.holdStartVideoMs / 1000) * fps)));
        holdVEnd = Math.min(vEndF, Math.max(holdVStart + 1, Math.round((c.holdEndVideoMs / 1000) * fps)));
      } else if (!isIntro && (isSilentCue || Boolean(c.holdAtStart))) {
        const startHoldSpanF = Math.min(Math.max(2, Math.round(0.05 * fps)), Math.max(1, rawFrames));
        holdVStart = vStartF;
        holdVEnd = Math.min(vEndF, vStartF + startHoldSpanF);
      } else if (!isIntro) {
        const tailGlideF = Math.min(Math.round(0.45 * fps), Math.max(0, rawFrames - holdRawF - 2));
        holdVEnd = vEndF - tailGlideF;
        holdVStart = Math.max(vStartF, holdVEnd - holdRawF);
      }

      const preRawF = holdVStart - vStartF;
      const actHoldRawF = Math.max(1, holdVEnd - holdVStart);
      const postRawF = vEndF - holdVEnd;
      const holdCompF = actHoldRawF + deltaFrames;
      let cCur = cStartF;

      if (preRawF > 0) {
        appendRegion(vStartF, holdVStart, cCur, cCur + preRawF, cueId);
        cCur += preRawF;
      }
      appendRegion(holdVStart, holdVEnd, cCur, cCur + holdCompF, cueId);
      cCur += holdCompF;
      if (postRawF > 0) {
        appendRegion(holdVEnd, vEndF, cCur, cCur + postRawF, cueId);
        cCur += postRawF;
      }
    } else {
      appendRegion(vStartF, vEndF, cStartF, cEndF, cueId);
    }

    compCursorFrames = cEndF;
  }

  return {
    cues,
    timeRegions,
    totalDurationFrames: Math.max(1, compCursorFrames),
    rawDurationFrames: rawTotalFrames,
  };
}

export function getFloatingWindowDims(vw, vh) {
  const W = 1632;
  const H = 918;
  const effVw = vw > 0 ? vw : 1920;
  const effVh = vh > 0 ? vh : 1080;
  const aspect = effVw / effVh;
  const boxAspect = W / H;
  if (Math.abs(aspect - boxAspect) < 0.005) {
    return { windowWidth: W, windowHeight: H };
  }
  if (aspect >= boxAspect) {
    return { windowWidth: W, windowHeight: Math.round(W / aspect) };
  }
  return { windowWidth: Math.round(H * aspect), windowHeight: H };
}

export function getCameraStateAtCompTime(compTimeMs, editPlan, canvasW, canvasH, vw, vh) {
  const defaultState = { scale: 1, translateX: 0, translateY: 0 };
  if (!editPlan || !Array.isArray(editPlan.segments)) return defaultState;
  const fps = Number(editPlan.fps || 60);
  const frame = (compTimeMs / 1000) * fps;
  const fpsScale = fps / 30;
  const zoomSegments = editPlan.segments
    .filter((s) => s.zoomTarget && s.zoom > 1)
    .map((s) => {
      const compStart = videoFrameToCompFrame(s.startFrame, editPlan);
      const compEnd = Math.max(compStart + 1, videoFrameToCompFrame(s.endFrame, editPlan));
      return {
        ...s,
        rawStartFrame: s.startFrame,
        rawEndFrame: s.endFrame,
        startFrame: compStart,
        endFrame: compEnd,
      };
    });
  if (zoomSegments.length === 0) return defaultState;

  const { windowWidth, windowHeight } = getFloatingWindowDims(vw, vh);
  const windowLeft = (canvasW - windowWidth) / 2;
  const windowTop = (canvasH - windowHeight) / 2;
  const scaleX = windowWidth / Math.max(1, vw);
  const scaleY = windowHeight / Math.max(1, vh);

  const applyDeadzone = (delta, dz) => (Math.abs(delta) <= dz ? 0 : delta > 0 ? delta - dz : delta + dz);
  const computeTranslate = (point, zoom) => {
    if (!point) return { translateX: 0, translateY: 0 };
    const targetScreenX = windowLeft + point.x * scaleX;
    const targetScreenY = windowTop + point.y * scaleY;
    const rawDx = applyDeadzone(canvasW / 2 - targetScreenX, 500);
    const rawDy = applyDeadzone(canvasH / 2 - targetScreenY, 220);
    const maxTx = Math.min(42, Math.max(0, (windowWidth * zoom - canvasW) / 2));
    const maxTy = Math.min(28, Math.max(0, (windowHeight * zoom - canvasH) / 2));
    return {
      translateX: Math.max(-maxTx, Math.min(maxTx, rawDx * zoom * 0.35)),
      translateY: Math.max(-maxTy, Math.min(maxTy, rawDy * zoom * 0.35)),
    };
  };
  const shouldGlideBetween = (prev, next) => {
    if (!prev?.zoomTarget || !next?.zoomTarget || prev.zoom <= 1 || next.zoom <= 1) return false;
    const compGapSec = Math.max(0, next.startFrame - prev.endFrame) / fps;
    const rawGapSec = Math.max(0, (next.rawStartFrame ?? next.startFrame) - (prev.rawEndFrame ?? prev.endFrame)) / fps;
    return compGapSec <= 10.0 || rawGapSec <= 10.0;
  };
  const getPanWindow = (prev, next) => {
    const preArrivalFrames = Math.max(1, Math.round(0.06 * fps));
    const panEnd = Math.max(prev.startFrame + 2, next.startFrame - preArrivalFrames);
    const maxAvail = Math.max(4, panEnd - (prev.startFrame + Math.round(0.25 * fps)));
    const panDuration = Math.min(Math.round(0.62 * fps), maxAvail);
    return { panStart: Math.max(prev.startFrame, panEnd - panDuration), panEnd };
  };
  const clamp01 = (v) => Math.max(0, Math.min(1, v));
  const easeOutCubic = (t) => 1 - Math.pow(1 - clamp01(t), 3);
  const easeInCubic = (t) => Math.pow(clamp01(t), 3);
  const easeInOutCubic = (t) => {
    const c = clamp01(t);
    return c < 0.5 ? 4 * c * c * c : 1 - Math.pow(-2 * c + 2, 3) / 2;
  };

  for (let i = 0; i < zoomSegments.length; i++) {
    const seg = zoomSegments[i];
    const prevSeg = i > 0 ? zoomSegments[i - 1] : null;
    const nextSeg = i < zoomSegments.length - 1 ? zoomSegments[i + 1] : null;
    const glideFromPrev = Boolean(prevSeg && shouldGlideBetween(prevSeg, seg));
    const glideToNext = Boolean(nextSeg && shouldGlideBetween(seg, nextSeg));
    const easeIn = Math.round((seg.easeInFrames ?? 18) * fpsScale);
    const easeOut = Math.round((seg.easeOutFrames ?? 20) * fpsScale);
    const { translateX: maxTx, translateY: maxTy } = computeTranslate(seg.zoomTarget, seg.zoom);
    const holdStart = glideFromPrev ? getPanWindow(prevSeg, seg).panEnd : seg.startFrame;
    const nextPan = glideToNext ? getPanWindow(seg, nextSeg) : null;
    const holdEnd = nextPan ? nextPan.panStart : seg.endFrame;

    if (!glideFromPrev) {
      const zoomStart = seg.startFrame - easeIn;
      if (frame >= zoomStart && frame < seg.startFrame) {
        const t = easeOutCubic((frame - zoomStart) / Math.max(1, seg.startFrame - zoomStart));
        return { scale: 1 + (seg.zoom - 1) * t, translateX: maxTx * t, translateY: maxTy * t };
      }
    }
    if (frame >= holdStart && frame <= holdEnd) {
      return { scale: seg.zoom, translateX: maxTx, translateY: maxTy };
    }
    if (glideToNext && nextPan && frame > nextPan.panStart && frame <= nextPan.panEnd) {
      const toTarget = computeTranslate(nextSeg.zoomTarget, nextSeg.zoom);
      const t = easeInOutCubic((frame - nextPan.panStart) / Math.max(1, nextPan.panEnd - nextPan.panStart));
      return {
        scale: seg.zoom + (nextSeg.zoom - seg.zoom) * t,
        translateX: maxTx + (toTarget.translateX - maxTx) * t,
        translateY: maxTy + (toTarget.translateY - maxTy) * t,
      };
    }
    if (!glideToNext) {
      const zoomEnd = seg.endFrame + easeOut;
      if (frame > seg.endFrame && frame <= zoomEnd) {
        const t = 1 - easeInCubic((frame - seg.endFrame) / Math.max(1, zoomEnd - seg.endFrame));
        return { scale: 1 + (seg.zoom - 1) * t, translateX: maxTx * t, translateY: maxTy * t };
      }
    }
  }
  return defaultState;
}
