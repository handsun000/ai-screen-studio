// Video Partial Blur & Masking Regions UI Controller
import { escapeHtmlAttr, showFluentDialog } from "./dialogs.js";

export function createBlurEditorController(deps) {
  let currentBlurRegions = [];
  let selectedBlurId = null;
  let isBlurDrawMode = false;
  let isBlurMouseDown = false;
  let blurDrawStart = null;
  let pendingSensitiveSuggestions = [];
  let blurBoxDragState = null;
  let blurBoxResizeState = null;
  let suppressNextBlurBoxClick = false;
  let currentBlurSlug = null;
  let hasUnsavedBlurEdits = false;
  let autoSaveBlurTimer = null;
  let isAutoSavingBlurs = false;
  let blurEditVersion = 0;
  let lastBlurAutoSaveAt = 0;

  const getVideoPlayer = () => deps.getVideoPlayer();
  const getSelectedScenario = () => deps.getSelectedScenario();
  const getScenarioDetails = (slug) => deps.getScenarioDetails(slug);
  const formatTimecode = (sec) => deps.formatTimecode(sec);
  const getRawSecNow = () =>
    typeof deps.getCurrentRawTimeSec === "function"
      ? deps.getCurrentRawTimeSec()
      : getVideoPlayer()?.currentTime || 0;
  const getVideoMode = () => (typeof deps.getVideoMode === "function" ? deps.getVideoMode() : "raw");
  const getIsScenarioOutdated = (slug) =>
    typeof deps.getIsScenarioOutdated === "function" ? Boolean(deps.getIsScenarioOutdated(slug)) : false;

  function scheduleAutoSaveBlurs() {
    if (autoSaveBlurTimer) {
      clearTimeout(autoSaveBlurTimer);
      autoSaveBlurTimer = null;
    }
    const targetSlug = getSelectedScenario();
    if (!targetSlug) return;
    autoSaveBlurTimer = setTimeout(() => {
      autoSaveBlurTimer = null;
      if (getSelectedScenario() === targetSlug) {
        void handleSaveBlurRegions({ applyRender: false, silent: true });
      }
    }, 400);
  }

  function markBlurDirty() {
    blurEditVersion++;
    hasUnsavedBlurEdits = true;
    const details = getScenarioDetails(getSelectedScenario());
    if (details && details.hasRenderedVideo) {
      details.blurOutdated = true;
    }
    updateBlurBakeStatusBadge();
    scheduleAutoSaveBlurs();
  }

  function isActiveBlurBakedInRenderedMp4(details, slug) {
    if (!details || !details.hasRenderedVideo) return false;
    if (hasUnsavedBlurEdits || details.blurOutdated || getIsScenarioOutdated(slug)) return false;
    return true;
  }

  function updateBlurBakeStatusBadge() {
    const badge = document.getElementById("blur-bake-status-badge");
    if (!badge) return;
    const slug = getSelectedScenario();
    const details = getScenarioDetails(slug);
    if (!slug || !details) {
      badge.classList.add("hidden");
      return;
    }
    badge.classList.remove("hidden", "is-baked", "is-pending", "is-saved");
    if (isAutoSavingBlurs) {
      badge.innerHTML = '<svg class="ui-icon-xs"><use href="#ico-clock"></use></svg><span>자동 저장 중...</span>';
      badge.classList.add("is-pending");
      return;
    }
    if (currentBlurRegions.length === 0) {
      if (hasUnsavedBlurEdits) {
        badge.innerHTML = '<span class="status-inline-dot dot-pending"></span><span>변경 중 (자동 저장 대기)</span>';
        badge.classList.add("is-pending");
      } else if (details.hasRenderedVideo && details.blurOutdated) {
        badge.innerHTML = '<svg class="ui-icon-xs"><use href="#ico-zap"></use></svg><span>자동 저장됨 · MP4 적용 필요</span>';
        badge.classList.add("is-pending");
      } else {
        badge.classList.add("hidden");
      }
      return;
    }
    if (hasUnsavedBlurEdits) {
      badge.innerHTML = '<span class="status-inline-dot dot-pending"></span><span>변경 중 (자동 저장 대기)</span>';
      badge.classList.add("is-pending");
      return;
    }
    if (!details.hasRenderedVideo) {
      badge.innerHTML = '<svg class="ui-icon-xs"><use href="#ico-save"></use></svg><span>자동 저장됨 (렌더링 시 반영)</span>';
      badge.classList.add("is-saved");
      return;
    }
    if (isActiveBlurBakedInRenderedMp4(details, slug)) {
      badge.innerHTML = '<svg class="ui-icon-xs"><use href="#ico-check"></use></svg><span>최종 MP4 반영됨</span>';
      badge.classList.add("is-baked");
    } else {
      badge.innerHTML = '<svg class="ui-icon-xs"><use href="#ico-zap"></use></svg><span>자동 저장됨 · MP4 적용 필요</span>';
      badge.classList.add("is-pending");
    }
  }

  // Exact 1:1 port of Remotion FloatingWindow.tsx & CameraTransform.tsx math for rendered-mode sync
  function getFloatingWindowDimsJS(vw, vh) {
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

  function videoFrameToCompFrameJS(videoFrame, editPlan) {
    const regions = editPlan?.timeRegions;
    if (!Array.isArray(regions) || regions.length === 0) return videoFrame;
    if (videoFrame <= regions[0].videoStartFrame) return regions[0].compStartFrame;
    for (const r of regions) {
      if (r.videoEndFrame <= r.videoStartFrame) continue;
      if (videoFrame >= r.videoStartFrame && videoFrame <= r.videoEndFrame) {
        const rawSpan = Math.max(1e-6, r.videoEndFrame - r.videoStartFrame);
        const progress = Math.max(0, Math.min(1, (videoFrame - r.videoStartFrame) / rawSpan));
        return Math.round(r.compStartFrame + progress * (r.compEndFrame - r.compStartFrame));
      }
    }
    const last = regions[regions.length - 1];
    return Math.round(last.compEndFrame + Math.max(0, videoFrame - last.videoEndFrame));
  }

  function rawMsToPlayerSec(rawMs, details) {
    const safeRawMs = Math.max(0, Number(rawMs || 0));
    const nar = details?.narration || details?.editPlan?.narration;
    const isMergedScenario =
      (Array.isArray(nar?.mergedFromSlugs) && nar.mergedFromSlugs.length > 0) ||
      (Array.isArray(details?.browsePlan?.mergedFromSlugs) && details.browsePlan.mergedFromSlugs.length > 0);
    if (getVideoMode() === "rendered" && !isMergedScenario && details?.editPlan) {
      const fps = Number(details.editPlan.fps || 60);
      const compFrame = videoFrameToCompFrameJS((safeRawMs / 1000) * fps, details.editPlan);
      return compFrame / fps;
    }
    return safeRawMs / 1000;
  }

  function getCameraStateAtCompTimeJS(compTimeMs, editPlan, canvasW, canvasH, vw, vh) {
    const defaultState = { scale: 1, translateX: 0, translateY: 0 };
    if (!editPlan || !Array.isArray(editPlan.segments)) return defaultState;
    const fps = Number(editPlan.fps || 60);
    const frame = (compTimeMs / 1000) * fps;
    const fpsScale = fps / 30;
    const zoomSegments = editPlan.segments
      .filter((s) => s.zoomTarget && s.zoom > 1)
      .map((s) => {
        const compStart = videoFrameToCompFrameJS(s.startFrame, editPlan);
        const compEnd = Math.max(compStart + 1, videoFrameToCompFrameJS(s.endFrame, editPlan));
        return { ...s, startFrame: compStart, endFrame: compEnd };
      });
    if (zoomSegments.length === 0) return defaultState;

    const { windowWidth, windowHeight } = getFloatingWindowDimsJS(vw, vh);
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
    const shouldGlideBetween = (prev, next) =>
      Boolean(prev?.zoomTarget && next?.zoomTarget && prev.zoom > 1 && next.zoom > 1 && Math.max(0, next.startFrame - prev.endFrame) / fps <= 10.0);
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

  function getActiveRenderedMapping(box, details, compTimeMsOverride = null) {
    const narration = details?.narration || details?.editPlan?.narration;
    const isMergedScenario =
      (Array.isArray(narration?.mergedFromSlugs) && narration.mergedFromSlugs.length > 0) ||
      (Array.isArray(details?.browsePlan?.mergedFromSlugs) && details.browsePlan.mergedFromSlugs.length > 0);
    const isRendered = getVideoMode() === "rendered" && !isMergedScenario;
    const nativeVw = details?.moments?.metadata?.viewportWidth || box.vw;
    const nativeVh = details?.moments?.metadata?.viewportHeight || box.vh;
    if (!isRendered) {
      return {
        isRendered: false,
        nativeVw,
        nativeVh,
        canvasW: nativeVw,
        canvasH: nativeVh,
        winLeft: 0,
        winTop: 0,
        winW: nativeVw,
        winH: nativeVh,
        cam: { scale: 1, translateX: 0, translateY: 0 },
        compTimeMs: compTimeMsOverride !== null ? compTimeMsOverride : (getVideoPlayer()?.currentTime || 0) * 1000,
        hiddenByIntro: false,
      };
    }
    const canvasW = box.vw || 1920;
    const canvasH = box.vh || 1080;
    const compTimeMs = compTimeMsOverride !== null ? compTimeMsOverride : (getVideoPlayer()?.currentTime || 0) * 1000;
    const editPlan = details?.editPlan;
    const bakedIntroMs = editPlan?.narration?.introBakedIntoVideo
      ? Number(editPlan.narration.bakedIntroDurationMs || 0)
      : 0;
    const hiddenByIntro = bakedIntroMs > 0 && compTimeMs < bakedIntroMs - 40;
    const { windowWidth, windowHeight } = getFloatingWindowDimsJS(nativeVw, nativeVh);
    const cam = getCameraStateAtCompTimeJS(compTimeMs, editPlan, canvasW, canvasH, nativeVw, nativeVh);
    return {
      isRendered: true,
      nativeVw,
      nativeVh,
      canvasW,
      canvasH,
      winLeft: (canvasW - windowWidth) / 2,
      winTop: (canvasH - windowHeight) / 2,
      winW: windowWidth,
      winH: windowHeight,
      cam,
      compTimeMs,
      hiddenByIntro,
    };
  }

  function projectRawRectToDom(rawRect, box, m) {
    const cx0 = Math.max(0, rawRect.x);
    const cy0 = Math.max(0, rawRect.y);
    const cx1 = Math.min(m.nativeVw, rawRect.x + rawRect.width);
    const cy1 = Math.min(m.nativeVh, rawRect.y + rawRect.height);
    const cw = cx1 - cx0;
    const ch = cy1 - cy0;
    if (cw < 4 || ch < 4) return null;

    if (!m.isRendered) {
      return {
        domLeft: box.offsetX + cx0 * (box.renderW / m.nativeVw),
        domTop: box.offsetY + cy0 * (box.renderH / m.nativeVh),
        domW: cw * (box.renderW / m.nativeVw),
        domH: ch * (box.renderH / m.nativeVh),
      };
    }
    const winX = m.winLeft + cx0 * (m.winW / m.nativeVw);
    const winY = m.winTop + cy0 * (m.winH / m.nativeVh);
    const winW = cw * (m.winW / m.nativeVw);
    const winH = ch * (m.winH / m.nativeVh);

    const halfW = m.canvasW / 2;
    const halfH = m.canvasH / 2;
    const rx = halfW + m.cam.translateX + (winX - halfW) * m.cam.scale;
    const ry = halfH + m.cam.translateY + (winY - halfH) * m.cam.scale;
    const rw = winW * m.cam.scale;
    const rh = winH * m.cam.scale;

    return {
      domLeft: box.offsetX + rx * (box.renderW / m.canvasW),
      domTop: box.offsetY + ry * (box.renderH / m.canvasH),
      domW: rw * (box.renderW / m.canvasW),
      domH: rh * (box.renderH / m.canvasH),
    };
  }

  function unprojectDomRectToRaw(domRectInVideoBox, box, m) {
    if (!m.isRendered) {
      const sx = m.nativeVw / box.renderW;
      const sy = m.nativeVh / box.renderH;
      return {
        x: Math.round(domRectInVideoBox.left * sx),
        y: Math.round(domRectInVideoBox.top * sy),
        width: Math.round(domRectInVideoBox.width * sx),
        height: Math.round(domRectInVideoBox.height * sy),
      };
    }
    const rx = domRectInVideoBox.left * (m.canvasW / box.renderW);
    const ry = domRectInVideoBox.top * (m.canvasH / box.renderH);
    const rw = domRectInVideoBox.width * (m.canvasW / box.renderW);
    const rh = domRectInVideoBox.height * (m.canvasH / box.renderH);

    const halfW = m.canvasW / 2;
    const halfH = m.canvasH / 2;
    const safeScale = Math.max(0.1, m.cam.scale);
    const winX = halfW + (rx - halfW - m.cam.translateX) / safeScale;
    const winY = halfH + (ry - halfH - m.cam.translateY) / safeScale;
    const winW = rw / safeScale;
    const winH = rh / safeScale;

    const rawX = Math.max(0, Math.min(m.nativeVw - 8, Math.round((winX - m.winLeft) * (m.nativeVw / m.winW))));
    const rawY = Math.max(0, Math.min(m.nativeVh - 8, Math.round((winY - m.winTop) * (m.nativeVh / m.winH))));
    const rawW = Math.max(8, Math.min(m.nativeVw - rawX, Math.round(winW * (m.nativeVw / m.winW))));
    const rawH = Math.max(8, Math.min(m.nativeVh - rawY, Math.round(winH * (m.nativeVh / m.winH))));
    return {
      x: rawX,
      y: rawY,
      width: rawW,
      height: rawH,
    };
  }

  function resolveBlurRectAtMs(region, rawTimeMs) {
    const kfs = Array.isArray(region?.keyframes) ? region.keyframes : null;
    if (!kfs || kfs.length === 0) {
      return { x: region.x, y: region.y, width: region.width, height: region.height, visible: true };
    }
    const sorted = kfs.length > 1 && kfs[0].ms > kfs[kfs.length - 1].ms ? [...kfs].sort((a, b) => a.ms - b.ms) : kfs;
    if (rawTimeMs <= sorted[0].ms) {
      const k0 = sorted[0];
      return { x: k0.x, y: k0.y, width: k0.width, height: k0.height, visible: k0.visible !== false };
    }
    const last = sorted[sorted.length - 1];
    if (rawTimeMs >= last.ms) {
      return { x: last.x, y: last.y, width: last.width, height: last.height, visible: last.visible !== false };
    }
    for (let i = 0; i < sorted.length - 1; i++) {
      const a = sorted[i];
      const b = sorted[i + 1];
      if (rawTimeMs >= a.ms && rawTimeMs <= b.ms) {
        if (a.visible === false && b.visible === false) {
          return { x: b.x, y: b.y, width: b.width, height: b.height, visible: false };
        }
        if (a.visible === false && b.visible !== false) {
          if (rawTimeMs < b.ms - 60) {
            return { x: b.x, y: b.y, width: b.width, height: b.height, visible: false };
          }
          return { x: b.x, y: b.y, width: b.width, height: b.height, visible: true };
        }
        const span = Math.max(1, b.ms - a.ms);
        const t = Math.max(0, Math.min(1, (rawTimeMs - a.ms) / span));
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

  function upsertBlurKeyframeAtCurrentTime(region, boxRect) {
    if (!region) return;
    const rawMs = Math.max(0, Math.round(getRawSecNow() * 1000));
    if (!Array.isArray(region.keyframes) || region.keyframes.length === 0) {
      const baseStartMs = region.startMs != null && region.startMs > 0 ? region.startMs : 0;
      region.keyframes = [
        { ms: baseStartMs, x: region.x, y: region.y, width: region.width, height: region.height, visible: true },
      ];
    }
    const idx = region.keyframes.findIndex((k) => Math.abs(k.ms - rawMs) <= 120);
    const entry = {
      ms: rawMs,
      x: Math.round(boxRect.x),
      y: Math.round(boxRect.y),
      width: Math.round(boxRect.width),
      height: Math.round(boxRect.height),
      visible: true,
    };
    if (idx >= 0) {
      region.keyframes[idx] = entry;
    } else {
      region.keyframes.push(entry);
      region.keyframes.sort((a, b) => a.ms - b.ms);
    }
    if (region.keyframes.length > 0) {
      region.x = region.keyframes[0].x;
      region.y = region.keyframes[0].y;
      region.width = region.keyframes[0].width;
      region.height = region.keyframes[0].height;
    }
  }

  function setBlurDrawMode(active) {
    isBlurDrawMode = active;
    const btn = document.getElementById("btn-blur-draw-toggle");
    const layer = document.getElementById("video-blur-layer");
    if (btn) btn.classList.toggle("active", active);
    if (layer) layer.classList.toggle("drawing-active", active);
  }

  function getVideoRenderBox() {
    const videoPlayer = getVideoPlayer();
    if (!videoPlayer) return null;
    const rect = videoPlayer.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;

    const vw = videoPlayer.videoWidth || 1920;
    const vh = videoPlayer.videoHeight || 1080;
    const videoAspect = vw / vh;
    const containerAspect = rect.width / rect.height;

    let renderW = rect.width;
    let renderH = rect.height;
    let offsetX = 0;
    let offsetY = 0;

    if (containerAspect > videoAspect) {
      renderW = rect.height * videoAspect;
      offsetX = (rect.width - renderW) / 2;
    } else {
      renderH = rect.width / videoAspect;
      offsetY = (rect.height - renderH) / 2;
    }

    return { rect, renderW, renderH, offsetX, offsetY, vw, vh };
  }

  function populateBlurForm(region) {
    const form = document.getElementById("blur-region-form");
    if (!form) return;
    form.classList.remove("hidden");

    const nameInput = document.getElementById("blur-name-input");
    const styleSelect = document.getElementById("blur-style-select");
    const radiusInput = document.getElementById("blur-radius-input");
    const startInput = document.getElementById("blur-start-input");
    const endInput = document.getElementById("blur-end-input");
    const labelInput = document.getElementById("blur-label-input");

    if (nameInput) nameInput.value = region.name || "";
    if (styleSelect) styleSelect.value = region.style || "blur";
    if (radiusInput) radiusInput.value = region.blurRadius || 16;
    if (startInput) startInput.value = region.startMs != null && region.startMs > 0 ? (region.startMs / 1000).toFixed(2) : "";
    if (endInput) endInput.value = region.endMs != null && region.endMs > 0 ? (region.endMs / 1000).toFixed(2) : "";
    if (labelInput) labelInput.value = region.label || "";

    const kfBadge = document.getElementById("blur-keyframe-badge");
    const btnClearKf = document.getElementById("btn-blur-clear-keyframes");
    const kfCount = Array.isArray(region.keyframes) ? region.keyframes.length : 0;
    if (kfBadge) {
      kfBadge.classList.toggle("hidden", kfCount < 1);
      kfBadge.textContent = `${kfCount}키프레임`;
    }
    if (btnClearKf) {
      btnClearKf.classList.toggle("hidden", kfCount < 1);
    }
  }

  function selectBlurRegion(id) {
    selectedBlurId = id;
    const region = currentBlurRegions.find((r) => r.id === id);
    if (!region) return;

    renderBlurRegionsList();
    populateBlurForm(region);

    const videoPlayer = getVideoPlayer();
    if (region.startMs != null && region.startMs > 0 && videoPlayer) {
      const curRawMs = getRawSecNow() * 1000;
      const hasEnd = region.endMs != null && region.endMs > 0;
      const isInsideRange = curRawMs >= region.startMs && (!hasEnd || curRawMs <= region.endMs);
      if (!isInsideRange) {
        videoPlayer.currentTime = rawMsToPlayerSec(region.startMs, getScenarioDetails(getSelectedScenario()));
      }
    }
    updateLiveVideoBlurOverlay();
  }

  function renderBlurRegionsList() {
    const listEl = document.getElementById("blur-regions-list");
    if (!listEl) return;
    listEl.innerHTML = "";

    if (currentBlurRegions.length === 0) {
      listEl.innerHTML = `<span class="blur-empty-hint">등록된 블러 영역이 없습니다. [화면 드래그로 영역 추가]를 누르거나 [민감필드 자동감지]를 클릭하세요.</span>`;
      const form = document.getElementById("blur-region-form");
      if (form) form.classList.add("hidden");
      return;
    }

    currentBlurRegions.forEach((r, idx) => {
      const card = document.createElement("div");
      card.className = `blur-region-card ${r.id === selectedBlurId ? "selected" : ""}`;
      const startSec = r.startMs != null && r.startMs > 0 ? (r.startMs / 1000).toFixed(2) + "s" : "처음";
      const endSec = r.endMs != null && r.endMs > 0 ? (r.endMs / 1000).toFixed(2) + "s" : "끝";
      const styleLabel =
        r.style === "blackout"
          ? "암전"
          : r.style === "frosted"
          ? "유리"
          : r.style === "pixelate"
          ? "모자이크"
          : "블러";

      const kfCount = Array.isArray(r.keyframes) ? r.keyframes.length : 0;
      const kfTag = kfCount >= 2 ? `<span class="badge-style" title="스크롤·이동 키프레임 ${kfCount}개 추적">${kfCount}kf</span>` : "";

      card.innerHTML = `
        <span class="blur-card-name"><svg class="ui-icon-xs"><use href="#ico-shield"></use></svg><span class="blur-card-name-text">${escapeHtmlAttr(r.name || `영역 ${idx + 1}`)}</span></span>
        <span class="badge-style">${styleLabel}</span>
        ${kfTag}
        <span class="blur-card-time">${startSec}~${endSec}</span>
        <span class="btn-card-del" title="삭제">&times;</span>
      `;

      card.querySelector(".btn-card-del").addEventListener("click", (ev) => {
        ev.stopPropagation();
        currentBlurRegions = currentBlurRegions.filter((item) => item.id !== r.id);
        if (selectedBlurId === r.id) {
          selectedBlurId = currentBlurRegions[0]?.id || null;
        }
        renderBlurRegionsList();
        if (selectedBlurId) {
          const next = currentBlurRegions.find((item) => item.id === selectedBlurId);
          if (next) populateBlurForm(next);
        } else {
          const form = document.getElementById("blur-region-form");
          if (form) form.classList.add("hidden");
        }
        markBlurDirty();
        updateLiveVideoBlurOverlay();
      });

      card.addEventListener("click", () => selectBlurRegion(r.id));
      listEl.appendChild(card);
    });
  }

  function updateSelectedBlurFromForm() {
    if (!selectedBlurId) return;
    const region = currentBlurRegions.find((r) => r.id === selectedBlurId);
    if (!region) return;

    const nameInput = document.getElementById("blur-name-input");
    const styleSelect = document.getElementById("blur-style-select");
    const radiusInput = document.getElementById("blur-radius-input");
    const startInput = document.getElementById("blur-start-input");
    const endInput = document.getElementById("blur-end-input");
    const labelInput = document.getElementById("blur-label-input");

    if (nameInput) region.name = nameInput.value.trim() || "블러 영역";
    if (styleSelect) region.style = styleSelect.value;
    if (radiusInput) region.blurRadius = Math.max(4, parseInt(radiusInput.value, 10) || 16);
    if (startInput) {
      const val = parseFloat(startInput.value);
      region.startMs = isNaN(val) ? undefined : Math.max(0, Math.round(val * 1000));
    }
    if (endInput) {
      const val = parseFloat(endInput.value);
      region.endMs = isNaN(val) ? undefined : Math.max(0, Math.round(val * 1000));
    }
    if (region.startMs != null && region.endMs != null && region.endMs > 0 && region.startMs > region.endMs) {
      region.endMs = region.startMs + 500;
      if (endInput) endInput.value = (region.endMs / 1000).toFixed(2);
    }
    if (labelInput) region.label = labelInput.value.trim();

    renderBlurRegionsList();
    markBlurDirty();
    updateLiveVideoBlurOverlay();
  }

  function handleDeleteSelectedBlur() {
    if (!selectedBlurId) return;
    currentBlurRegions = currentBlurRegions.filter((r) => r.id !== selectedBlurId);
    selectedBlurId = currentBlurRegions[0]?.id || null;
    renderBlurRegionsList();
    if (selectedBlurId) {
      const next = currentBlurRegions.find((r) => r.id === selectedBlurId);
      if (next) populateBlurForm(next);
    } else {
      const form = document.getElementById("blur-region-form");
      if (form) form.classList.add("hidden");
    }
    markBlurDirty();
    updateLiveVideoBlurOverlay();
  }

  function updateSelectAllState() {
    const chkSelectAll = document.getElementById("chk-sensitive-select-all");
    const chks = Array.from(document.querySelectorAll(".sensitive-detect-chk"));
    if (chkSelectAll && chks.length > 0) {
      const checkedCount = chks.filter((c) => c.checked).length;
      chkSelectAll.checked = checkedCount === chks.length;
      chkSelectAll.indeterminate = checkedCount > 0 && checkedCount < chks.length;
      const countBadge = document.getElementById("sensitive-detect-count-badge");
      if (countBadge) {
        countBadge.textContent = `선택: ${checkedCount} / ${chks.length}개`;
      }
    }
  }

  function getSelectedDetectFilters() {
    const catChks = Array.from(document.querySelectorAll(".sensitive-cat-chk"));
    const categories =
      catChks.length > 0
        ? catChks.filter((c) => c.checked).map((c) => c.value)
        : ["credential", "contact", "person", "avatar", "content", "custom"];
    const kwInput = document.getElementById("sensitive-custom-keywords");
    const customKeywords = kwInput
      ? kwInput.value
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
    if (customKeywords.length > 0 && !categories.includes("custom")) {
      categories.push("custom");
    }
    return { categories, customKeywords };
  }

  function renderSensitiveDetectList(suggestions, modeLabel = "") {
    pendingSensitiveSuggestions = suggestions;
    const overlay = document.getElementById("modal-sensitive-detect-overlay");
    const listWrap = document.getElementById("sensitive-detect-list-wrap");
    const countBadge = document.getElementById("sensitive-detect-count-badge");
    const chkSelectAll = document.getElementById("chk-sensitive-select-all");
    const videoPlayer = getVideoPlayer();

    if (!overlay || !listWrap) return;

    if (chkSelectAll) chkSelectAll.checked = suggestions.length > 0;
    if (countBadge) {
      countBadge.textContent =
        modeLabel === "vision-ai"
          ? `AI 화면감지: ${suggestions.length}개`
          : `감지 항목: ${suggestions.length}개`;
    }

    if (suggestions.length === 0) {
      listWrap.innerHTML = `<div class="studio-empty-box" style="padding: 18px; text-align:center;">
        현재 조건에 해당하는 민감정보가 기록되지 않았습니다.<br>
        <span style="color:var(--text-3); font-size:12px;">위 <b>[👁️ AI 현재 화면 분석]</b>을 눌러 현재 재생 프레임을 분석하거나, <b>[✏️ 화면 드래그로 영역 추가]</b>를 이용하세요.</span>
      </div>`;
      overlay.classList.remove("hidden");
      return;
    }

    listWrap.innerHTML = suggestions
      .map((s, idx) => {
        const startSec = s.startMs / 1000;
        const endSec = s.endMs / 1000;
        const durSec = ((s.endMs - s.startMs) / 1000).toFixed(2);
        const isPwd = /비밀번호|pwd|pass|credential/i.test(`${s.reason || ""} ${s.category || ""}`);
        const badgeCls = isPwd ? "badge-password" : "badge-ssn";
        const badgeText = escapeHtmlAttr(s.reason || (isPwd ? "비밀번호" : "민감정보"));
        const modalTag = s.inModal ? '<span style="color:var(--text-muted); font-size:11px;">[팝업/모달]</span>' : "";
        const kfCount = Array.isArray(s.keyframes) ? s.keyframes.length : 0;
        const kfTag = kfCount >= 2 ? `<span class="blur-kf-badge" style="font-size:11px;">[스크롤 ${kfCount}키프레임]</span>` : "";

        return `
          <div class="sensitive-detect-item-card is-selected" data-index="${idx}">
            <input type="checkbox" class="sensitive-detect-chk" data-index="${idx}" checked />
            <div class="sensitive-item-info">
              <div class="sensitive-item-top">
                <span class="sensitive-item-name" title="${escapeHtmlAttr(s.name)}">${escapeHtmlAttr(s.name)}</span>
                <span class="sensitive-reason-badge ${badgeCls}">${badgeText}</span>
                ${kfTag}
                ${modalTag}
              </div>
              <div class="sensitive-item-bottom">
                <span class="sensitive-item-time" title="감지된 영상 노출 구간">⏱️ ${formatTimecode(startSec)} ~ ${formatTimecode(endSec)} (${durSec}초간)</span>
                <span class="sensitive-item-pos" title="화면 상 좌표">📍 (${s.x}, ${s.y}) · ${s.width}×${s.height}px</span>
              </div>
            </div>
          </div>
        `;
      })
      .join("");

    listWrap.querySelectorAll(".sensitive-detect-item-card").forEach((card) => {
      const idx = parseInt(card.getAttribute("data-index"), 10);
      const chk = card.querySelector(".sensitive-detect-chk");
      const item = suggestions[idx];

      card.addEventListener("click", (e) => {
        if (e.target !== chk) {
          chk.checked = !chk.checked;
        }
        card.classList.toggle("is-selected", chk.checked);
        updateSelectAllState();
      });

      chk.addEventListener("change", () => {
        card.classList.toggle("is-selected", chk.checked);
        updateSelectAllState();
      });

      card.addEventListener("mouseenter", () => {
        if (videoPlayer && item && Number.isFinite(item.startMs)) {
          videoPlayer.currentTime = rawMsToPlayerSec(item.startMs, getScenarioDetails(getSelectedScenario()));
        }
      });
    });

    updateSelectAllState();
    overlay.classList.remove("hidden");
  }

  function openSensitiveDetectModal(suggestions, modeLabel = "") {
    renderSensitiveDetectList(suggestions, modeLabel);
  }

  function handleApplySensitiveBlurs() {
    const chks = Array.from(document.querySelectorAll(".sensitive-detect-chk"));
    const selectedIndices = chks.filter((c) => c.checked).map((c) => parseInt(c.getAttribute("data-index"), 10));

    if (selectedIndices.length === 0) {
      showFluentDialog("블러를 적용할 항목을 하나 이상 선택해주세요.", { title: "선택 필요" });
      return;
    }

    let appliedCount = 0;
    selectedIndices.forEach((idx) => {
      const s = pendingSensitiveSuggestions[idx];
      if (!s) return;
      const exists = currentBlurRegions.some(
        (r) => Math.hypot(r.x - s.x, r.y - s.y) < 30 && Math.abs((r.startMs || 0) - s.startMs) < 1500
      );
      if (!exists) {
        currentBlurRegions.push({
          id: `blur-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          name: s.name || "민감 정보 마스킹",
          category: s.category,
          x: s.x,
          y: s.y,
          width: s.width,
          height: s.height,
          startMs: s.startMs,
          endMs: s.endMs,
          keyframes: Array.isArray(s.keyframes) ? s.keyframes : undefined,
          blurRadius: 16,
          style: "blur",
          label: s.reason ? `PROTECTED (${s.reason})` : "PROTECTED",
        });
        appliedCount++;
      }
    });

    const overlay = document.getElementById("modal-sensitive-detect-overlay");
    if (overlay) overlay.classList.add("hidden");

    renderBlurRegionsList();
    if (currentBlurRegions.length > 0) {
      selectedBlurId = currentBlurRegions[currentBlurRegions.length - 1].id;
      populateBlurForm(currentBlurRegions[currentBlurRegions.length - 1]);
    }
    markBlurDirty();
    updateLiveVideoBlurOverlay();

    showFluentDialog(
      appliedCount > 0
        ? `${appliedCount}개의 민감 정보 영역이 블러로 등록되었습니다.\n[🚀 저장 & MP4 적용]을 누르면 실제 최종 영상에 구워집니다.`
        : "선택한 항목은 이미 블러 목록에 등록되어 있습니다.",
      { title: appliedCount > 0 ? "블러 영역 등록 완료" : "이미 등록된 영역" }
    );
  }

  async function fetchBlurSuggestions({ useVisionAi = false, visionScope = "all" } = {}) {
    const selectedScenario = getSelectedScenario();
    if (!selectedScenario) return null;
    const { categories, customKeywords } = getSelectedDetectFilters();
    const res = await fetch(`/api/scenarios/${selectedScenario}/blurs/suggest`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        categories,
        customKeywords,
        useVisionAi,
        visionScope,
        scanFrameAtSec: getRawSecNow(),
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "민감정보 분석 실패");
    return data;
  }

  async function handleAutoSuggestBlurs() {
    const selectedScenario = getSelectedScenario();
    if (!selectedScenario) return;
    const btn = document.getElementById("btn-blur-auto-suggest");
    const origHtml = btn ? btn.innerHTML : "";
    if (btn) {
      btn.disabled = true;
      btn.textContent = "탐색 중...";
    }
    try {
      const data = await fetchBlurSuggestions({ useVisionAi: false });
      openSensitiveDetectModal(data?.suggestions || [], data?.mode || "");
    } catch (err) {
      showFluentDialog(`민감 필드 탐색 중 오류: ${err.message}`, { title: "오류" });
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = origHtml;
      }
    }
  }

  async function handleSaveBlurRegions({ applyRender = false, silent = false } = {}) {
    const targetSlug = getSelectedScenario();
    if (!targetSlug) return;
    if (autoSaveBlurTimer) {
      clearTimeout(autoSaveBlurTimer);
      autoSaveBlurTimer = null;
    }
    const saveVersion = blurEditVersion;
    const payloadRegions = JSON.parse(JSON.stringify(currentBlurRegions));
    const btnSave = document.getElementById("btn-save-blurs");
    const btnRender = document.getElementById("btn-save-and-render-blurs");
    const origSaveHtml = btnSave ? btnSave.innerHTML : "";
    const origRenderHtml = btnRender ? btnRender.innerHTML : "";

    if (silent) {
      isAutoSavingBlurs = true;
      updateBlurBakeStatusBadge();
    } else {
      if (btnSave) {
        btnSave.disabled = true;
        if (!applyRender) btnSave.textContent = "저장 중...";
      }
      if (btnRender) {
        btnRender.disabled = true;
        if (applyRender) btnRender.textContent = "렌더링 시작 중...";
      }
    }
    const fpsSelectEl = document.getElementById("render-fps-select");
    const targetFps = fpsSelectEl && fpsSelectEl.value === "60" ? 60 : 30;
    try {
      if (applyRender && !silent && getVideoMode() === "rendered" && typeof window.releaseVideoFileLock === "function") {
        await window.releaseVideoFileLock();
      }
      const res = await fetch(`/api/scenarios/${targetSlug}/blurs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          blurRegions: payloadRegions,
          applyRender: silent ? false : applyRender,
          ...(applyRender && !silent ? { fps: targetFps } : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "블러 저장 실패");
      }
      lastBlurAutoSaveAt = Date.now();
      if (typeof deps.markLocalScenarioMutation === "function") {
        deps.markLocalScenarioMutation(targetSlug);
      }
      if (data.renderStarted && data.renderTask && typeof deps.onRenderStarted === "function") {
        deps.onRenderStarted(data.renderTask);
      }
      if (typeof deps.refreshScenarios === "function" && (!silent || data.isOutdatedRender)) {
        void deps.refreshScenarios();
      }
      if (getSelectedScenario() === targetSlug) {
        const details = getScenarioDetails(targetSlug);
        if (details) {
          if (details.editPlan) details.editPlan.blurRegions = payloadRegions;
          details.blurOutdated = Boolean(data.isOutdatedRender);
        }
        if (blurEditVersion === saveVersion) {
          hasUnsavedBlurEdits = false;
        } else {
          scheduleAutoSaveBlurs();
        }
      }
      if (!silent) {
        if (applyRender) {
          showFluentDialog(
            "블러 설정을 저장하고 백그라운드 MP4 렌더링을 시작했습니다.\n우측 하단 렌더링 창 완료 시 최종 영상에 실제 반영됩니다.",
            { title: "MP4 적용(렌더링) 시작" }
          );
        } else {
          showFluentDialog(
            "블러 마스킹 설정을 임시 저장했습니다.\n최종 MP4 파일에 실제 반영하려면 [🚀 저장 & MP4 적용]을 눌러주세요.",
            { title: "블러 임시 저장 완료" }
          );
        }
      }
    } catch (err) {
      if (silent) {
        console.warn("블러 자동 저장 실패:", err);
        hasUnsavedBlurEdits = true;
      } else {
        showFluentDialog(`블러 저장 중 오류가 발생했습니다: ${err.message}`, { title: "오류" });
      }
    } finally {
      if (silent) {
        isAutoSavingBlurs = false;
      } else {
        if (btnSave) {
          btnSave.disabled = false;
          btnSave.innerHTML = origSaveHtml;
        }
        if (btnRender) {
          btnRender.disabled = false;
          btnRender.innerHTML = origRenderHtml;
        }
      }
      updateBlurBakeStatusBadge();
      updateLiveVideoBlurOverlay();
    }
  }

  function handleBlurMouseDown(e) {
    const videoPlayer = getVideoPlayer();
    if (!isBlurDrawMode || !videoPlayer) return;
    e.preventDefault();
    const box = getVideoRenderBox();
    if (!box) return;

    const mouseX = e.clientX - box.rect.left;
    const mouseY = e.clientY - box.rect.top;
    if (
      mouseX < box.offsetX ||
      mouseX > box.offsetX + box.renderW ||
      mouseY < box.offsetY ||
      mouseY > box.offsetY + box.renderH
    ) {
      return;
    }

    isBlurMouseDown = true;
    blurDrawStart = { x: mouseX, y: mouseY };

    const drawBox = document.getElementById("video-blur-draw-box");
    if (drawBox) {
      drawBox.style.left = `${mouseX}px`;
      drawBox.style.top = `${mouseY}px`;
      drawBox.style.width = "0px";
      drawBox.style.height = "0px";
      drawBox.classList.remove("hidden");
    }
  }

  function handleBlurMouseMove(e) {
    const videoPlayer = getVideoPlayer();
    if (!isBlurMouseDown || !blurDrawStart || !videoPlayer) return;
    const box = getVideoRenderBox();
    if (!box) return;

    const mouseX = Math.max(box.offsetX, Math.min(box.offsetX + box.renderW, e.clientX - box.rect.left));
    const mouseY = Math.max(box.offsetY, Math.min(box.offsetY + box.renderH, e.clientY - box.rect.top));

    const left = Math.min(blurDrawStart.x, mouseX);
    const top = Math.min(blurDrawStart.y, mouseY);
    const width = Math.abs(mouseX - blurDrawStart.x);
    const height = Math.abs(mouseY - blurDrawStart.y);

    const drawBox = document.getElementById("video-blur-draw-box");
    if (drawBox) {
      drawBox.style.left = `${left}px`;
      drawBox.style.top = `${top}px`;
      drawBox.style.width = `${width}px`;
      drawBox.style.height = `${height}px`;
    }
  }

  function handleBlurMouseUp(e) {
    if (!isBlurMouseDown || !blurDrawStart) return;
    isBlurMouseDown = false;
    const drawBox = document.getElementById("video-blur-draw-box");
    if (drawBox) drawBox.classList.add("hidden");

    const box = getVideoRenderBox();
    if (!box) return;

    const mouseX = Math.max(box.offsetX, Math.min(box.offsetX + box.renderW, e.clientX - box.rect.left));
    const mouseY = Math.max(box.offsetY, Math.min(box.offsetY + box.renderH, e.clientY - box.rect.top));

    const domLeft = Math.min(blurDrawStart.x, mouseX) - box.offsetX;
    const domTop = Math.min(blurDrawStart.y, mouseY) - box.offsetY;
    const domW = Math.abs(mouseX - blurDrawStart.x);
    const domH = Math.abs(mouseY - blurDrawStart.y);

    if (domW < 8 || domH < 8) {
      blurDrawStart = null;
      return;
    }

    const details = getScenarioDetails(getSelectedScenario());
    const mapping = getActiveRenderedMapping(box, details);
    const rawRect = unprojectDomRectToRaw({ left: domLeft, top: domTop, width: domW, height: domH }, box, mapping);

    const curSec = getRawSecNow();
    const narration = details?.narration || details?.editPlan?.narration;
    const bakedIntroMs = narration?.introBakedIntoVideo ? Number(narration.bakedIntroDurationMs || 0) : 0;
    if (bakedIntroMs > 0 && curSec * 1000 < bakedIntroMs - 50) {
      void showFluentDialog(
        `현재 위치(${curSec.toFixed(1)}s)는 오프닝 슬라이드 구간(0.0~${(bakedIntroMs / 1000).toFixed(1)}s)입니다.\n오프닝 슬라이드 이후 본문 구간으로 이동한 뒤 블러 영역을 추가해주세요.`,
        { title: "오프닝 슬라이드 구간 안내" }
      );
      setBlurDrawMode(false);
      blurDrawStart = null;
      return;
    }
    const rawTotalMs = Number(details?.moments?.metadata?.totalDurationMs || 0);
    let startMs = Math.round(Math.max(0, curSec - 0.5) * 1000);
    if (bakedIntroMs > 0 && curSec * 1000 >= bakedIntroMs - 50) {
      startMs = Math.max(bakedIntroMs, startMs);
    }
    let endMs = Math.round((curSec + 4.0) * 1000);
    if (rawTotalMs > startMs + 200) {
      endMs = Math.min(rawTotalMs, endMs);
    }
    const newRegion = {
      id: `blur-${Date.now().toString(36)}`,
      name: `블러 영역 ${currentBlurRegions.length + 1}`,
      x: rawRect.x,
      y: rawRect.y,
      width: rawRect.width,
      height: rawRect.height,
      startMs,
      endMs,
      blurRadius: 16,
      style: "blur",
      label: "",
    };

    currentBlurRegions.push(newRegion);
    selectedBlurId = newRegion.id;
    setBlurDrawMode(false);
    renderBlurRegionsList();
    populateBlurForm(newRegion);
    markBlurDirty();
    updateLiveVideoBlurOverlay();
    blurDrawStart = null;
  }

  function loadBlurRegionsForScenario(slug, existingBlurs = null) {
    if (autoSaveBlurTimer) {
      clearTimeout(autoSaveBlurTimer);
      autoSaveBlurTimer = null;
    }
    if (currentBlurSlug && currentBlurSlug !== slug && hasUnsavedBlurEdits) {
      const prevSlug = currentBlurSlug;
      const prevPayload = JSON.parse(JSON.stringify(currentBlurRegions));
      void fetch(`/api/scenarios/${prevSlug}/blurs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ blurRegions: prevPayload, applyRender: false }),
        keepalive: true,
      }).catch(() => {});
    }
    currentBlurSlug = slug;
    hasUnsavedBlurEdits = false;
    isAutoSavingBlurs = false;
    if (Array.isArray(existingBlurs)) {
      currentBlurRegions = JSON.parse(JSON.stringify(existingBlurs));
      selectedBlurId = currentBlurRegions[0]?.id || null;
      renderBlurRegionsList();
      if (selectedBlurId) {
        populateBlurForm(currentBlurRegions[0]);
      } else {
        const form = document.getElementById("blur-region-form");
        if (form) form.classList.add("hidden");
      }
      updateBlurBakeStatusBadge();
      updateLiveVideoBlurOverlay();
    } else {
      fetch(`/api/scenarios/${slug}/blurs`)
        .then((r) => r.json())
        .then((data) => {
          currentBlurRegions = data.blurRegions || [];
          selectedBlurId = currentBlurRegions[0]?.id || null;
          renderBlurRegionsList();
          if (selectedBlurId) {
            populateBlurForm(currentBlurRegions[0]);
          } else {
            const form = document.getElementById("blur-region-form");
            if (form) form.classList.add("hidden");
          }
          updateBlurBakeStatusBadge();
          updateLiveVideoBlurOverlay();
        })
        .catch(() => {
          currentBlurRegions = [];
          renderBlurRegionsList();
          updateBlurBakeStatusBadge();
        });
    }
  }

  function updateLiveVideoBlurOverlay(rawCurSec = null, compCurMs = null) {
    const layer = document.getElementById("video-blur-layer");
    const videoPlayer = getVideoPlayer();
    if (!layer || !videoPlayer) return;

    const box = getVideoRenderBox();
    if (!box || currentBlurRegions.length === 0) {
      Array.from(layer.querySelectorAll(".video-blur-preview-box")).forEach((el) => el.remove());
      return;
    }

    const slug = getSelectedScenario();
    const details = getScenarioDetails(slug);
    const mapping = getActiveRenderedMapping(box, details, compCurMs);
    if (mapping.hiddenByIntro) {
      Array.from(layer.querySelectorAll(".video-blur-preview-box")).forEach((el) => el.remove());
      return;
    }

    const curTimeMs = (rawCurSec !== null ? rawCurSec : getRawSecNow()) * 1000;
    const blurPane = document.getElementById("subtab-blur");
    const isBlurEditorOpen = Boolean(blurPane && blurPane.classList.contains("active"));
    const alreadyBakedInMp4 = mapping.isRendered && isActiveBlurBakedInRenderedMp4(details, slug);

    Array.from(layer.querySelectorAll(".video-blur-preview-box")).forEach((el) => el.remove());

    // When already baked into rendered MP4 and user is NOT editing blurs, avoid stacking duplicate CSS overlays
    if (alreadyBakedInMp4 && !isBlurEditorOpen) {
      return;
    }

    currentBlurRegions.forEach((r) => {
      const hasStart = r.startMs != null && r.startMs > 0;
      const hasEnd = r.endMs != null && r.endMs > 0;
      if (hasStart && curTimeMs < r.startMs) return;
      if (hasEnd && curTimeMs > r.endMs) return;

      const resolvedBox = resolveBlurRectAtMs(r, curTimeMs);
      if (!resolvedBox.visible) return;
      const proj = projectRawRectToDom(resolvedBox, box, mapping);
      if (!proj) return;

      const { domLeft, domTop, domW, domH } = proj;

      const boxEl = document.createElement("div");
      boxEl.className = `video-blur-preview-box ${selectedBlurId === r.id ? "selected" : ""}${alreadyBakedInMp4 ? " is-already-baked" : ""}`;
      boxEl.style.left = `${Math.round(domLeft)}px`;
      boxEl.style.top = `${Math.round(domTop)}px`;
      boxEl.style.width = `${Math.round(domW)}px`;
      boxEl.style.height = `${Math.round(domH)}px`;
      boxEl.style.cursor = selectedBlurId === r.id ? "move" : "pointer";

      if (!alreadyBakedInMp4) {
        const radius = r.blurRadius || 16;
        if (r.style === "blackout") {
          boxEl.style.background = "rgba(18, 20, 24, 0.94)";
          boxEl.style.backdropFilter = `blur(${Math.min(8, radius)}px)`;
          boxEl.style.webkitBackdropFilter = `blur(${Math.min(8, radius)}px)`;
          boxEl.style.border = "1px solid rgba(255, 255, 255, 0.2)";
        } else if (r.style === "frosted") {
          boxEl.style.backdropFilter = `blur(${radius + 4}px) saturate(180%)`;
          boxEl.style.webkitBackdropFilter = `blur(${radius + 4}px) saturate(180%)`;
          boxEl.style.background = "rgba(255, 255, 255, 0.38)";
          boxEl.style.border = "1px solid rgba(255, 255, 255, 0.5)";
        } else if (r.style === "pixelate") {
          boxEl.style.backdropFilter = `blur(${radius * 1.5}px) contrast(140%)`;
          boxEl.style.webkitBackdropFilter = `blur(${radius * 1.5}px) contrast(140%)`;
          boxEl.style.background = "rgba(240, 240, 248, 0.45)";
          boxEl.style.backgroundImage = "radial-gradient(rgba(0, 0, 0, 0.22) 1.5px, transparent 0)";
          boxEl.style.backgroundSize = "6px 6px";
          boxEl.style.border = "1px solid rgba(255, 255, 255, 0.35)";
        } else {
          boxEl.style.backdropFilter = `blur(${radius}px)`;
          boxEl.style.webkitBackdropFilter = `blur(${radius}px)`;
          boxEl.style.background = "rgba(255, 255, 255, 0.22)";
          boxEl.style.border = "1px solid rgba(255, 255, 255, 0.3)";
        }
      }

      if (r.label || alreadyBakedInMp4) {
        const lbl = document.createElement("span");
        lbl.textContent = alreadyBakedInMp4 ? `MP4 반영됨${r.label ? ` · ${r.label}` : ""}` : r.label;
        lbl.style.cssText =
          "font-size: 10px; font-weight: bold; color: #222; background: rgba(255,255,255,0.78); padding: 1px 4px; border-radius: 3px; position: absolute; top: 2px; left: 2px;";
        boxEl.appendChild(lbl);
      }

      boxEl.addEventListener("mousedown", (ev) => {
        if (isBlurDrawMode) return;
        if (selectedBlurId === r.id) {
          ev.stopPropagation();
          ev.preventDefault();
          const curScaleFactorX = mapping.isRendered
            ? (mapping.canvasW / box.renderW / Math.max(0.1, mapping.cam.scale)) * (mapping.nativeVw / mapping.winW)
            : mapping.nativeVw / box.renderW;
          const curScaleFactorY = mapping.isRendered
            ? (mapping.canvasH / box.renderH / Math.max(0.1, mapping.cam.scale)) * (mapping.nativeVh / mapping.winH)
            : mapping.nativeVh / box.renderH;
          blurBoxDragState = {
            regionId: r.id,
            startClientX: ev.clientX,
            startClientY: ev.clientY,
            origX: resolvedBox.x,
            origY: resolvedBox.y,
            origW: resolvedBox.width,
            origH: resolvedBox.height,
            scaleX: curScaleFactorX,
            scaleY: curScaleFactorY,
            nativeVw: mapping.nativeVw,
            nativeVh: mapping.nativeVh,
            curTimeMs,
            moved: false,
          };
        }
      });

      if (selectedBlurId === r.id) {
        const resizeHandle = document.createElement("div");
        resizeHandle.className = "blur-resize-handle";
        resizeHandle.title = "드래그하여 블러 영역 크기 조절";
        resizeHandle.addEventListener("mousedown", (ev) => {
          if (isBlurDrawMode) return;
          ev.stopPropagation();
          ev.preventDefault();
          const curScaleFactorX = mapping.isRendered
            ? (mapping.canvasW / box.renderW / Math.max(0.1, mapping.cam.scale)) * (mapping.nativeVw / mapping.winW)
            : mapping.nativeVw / box.renderW;
          const curScaleFactorY = mapping.isRendered
            ? (mapping.canvasH / box.renderH / Math.max(0.1, mapping.cam.scale)) * (mapping.nativeVh / mapping.winH)
            : mapping.nativeVh / box.renderH;
          blurBoxResizeState = {
            regionId: r.id,
            startClientX: ev.clientX,
            startClientY: ev.clientY,
            origX: resolvedBox.x,
            origY: resolvedBox.y,
            origW: resolvedBox.width,
            origH: resolvedBox.height,
            scaleX: curScaleFactorX,
            scaleY: curScaleFactorY,
            nativeVw: mapping.nativeVw,
            nativeVh: mapping.nativeVh,
            moved: false,
          };
        });
        boxEl.appendChild(resizeHandle);
      }

      boxEl.addEventListener("click", (ev) => {
        ev.stopPropagation();
        if (suppressNextBlurBoxClick) {
          suppressNextBlurBoxClick = false;
          return;
        }
        selectBlurRegion(r.id);
      });

      layer.appendChild(boxEl);
    });
  }

  function initBlurEditor() {
    const btnToggle = document.getElementById("btn-toggle-blur-editor");
    const bar = document.getElementById("video-blur-editor-bar");
    const btnClose = document.getElementById("btn-close-blur-editor");
    const btnDraw = document.getElementById("btn-blur-draw-toggle");
    const btnSuggest = document.getElementById("btn-blur-auto-suggest");
    const btnSave = document.getElementById("btn-save-blurs");
    const btnDelete = document.getElementById("btn-delete-blur-region");
    const btnSetIn = document.getElementById("btn-set-blur-time-in");
    const btnSetOut = document.getElementById("btn-set-blur-time-out");
    const blurLayer = document.getElementById("video-blur-layer");

    window.onStudioSubtabChanged = (targetId) => {
      if (targetId === "subtab-blur") {
        renderBlurRegionsList();
        updateBlurBakeStatusBadge();
      } else {
        setBlurDrawMode(false);
      }
      updateLiveVideoBlurOverlay();
    };

    if (btnToggle) {
      btnToggle.addEventListener("click", () => {
        const blurPane = document.getElementById("subtab-blur");
        const isOpen = Boolean(blurPane && blurPane.classList.contains("active"));
        if (typeof window.switchStudioSubtab === "function") {
          window.switchStudioSubtab(isOpen ? "subtab-narration" : "subtab-blur");
        }
      });
    }

    if (btnClose) {
      btnClose.addEventListener("click", () => {
        if (typeof window.switchStudioSubtab === "function") {
          window.switchStudioSubtab("subtab-narration");
        }
      });
    }

    const btnSaveAndRender = document.getElementById("btn-save-and-render-blurs");
    if (btnDraw) btnDraw.addEventListener("click", () => setBlurDrawMode(!isBlurDrawMode));
    if (btnSuggest) btnSuggest.addEventListener("click", handleAutoSuggestBlurs);
    if (btnSave) btnSave.addEventListener("click", () => handleSaveBlurRegions({ applyRender: false }));
    if (btnSaveAndRender) btnSaveAndRender.addEventListener("click", () => handleSaveBlurRegions({ applyRender: true }));
    if (btnDelete) btnDelete.addEventListener("click", handleDeleteSelectedBlur);

    if (btnSetIn) {
      btnSetIn.addEventListener("click", () => {
        const curSec = getRawSecNow().toFixed(2);
        const inInput = document.getElementById("blur-start-input");
        if (inInput) {
          inInput.value = curSec;
          updateSelectedBlurFromForm();
        }
      });
    }

    if (btnSetOut) {
      btnSetOut.addEventListener("click", () => {
        const curSec = getRawSecNow().toFixed(2);
        const outInput = document.getElementById("blur-end-input");
        if (outInput) {
          outInput.value = curSec;
          updateSelectedBlurFromForm();
        }
      });
    }

    const btnFullRange = document.getElementById("btn-blur-full-range");
    if (btnFullRange) {
      btnFullRange.addEventListener("click", () => {
        const inInput = document.getElementById("blur-start-input");
        const outInput = document.getElementById("blur-end-input");
        if (inInput) inInput.value = "";
        if (outInput) outInput.value = "";
        updateSelectedBlurFromForm();
      });
    }

    const btnFromHereEnd = document.getElementById("btn-blur-from-here-end");
    if (btnFromHereEnd) {
      btnFromHereEnd.addEventListener("click", () => {
        const curSec = getRawSecNow().toFixed(2);
        const inInput = document.getElementById("blur-start-input");
        const outInput = document.getElementById("blur-end-input");
        if (inInput) inInput.value = curSec;
        if (outInput) outInput.value = "";
        updateSelectedBlurFromForm();
      });
    }

    const btnAddKf = document.getElementById("btn-blur-add-keyframe");
    if (btnAddKf) {
      btnAddKf.addEventListener("click", () => {
        if (!selectedBlurId) return;
        const region = currentBlurRegions.find((r) => r.id === selectedBlurId);
        if (!region) return;
        const curTimeMs = Math.round(getRawSecNow() * 1000);
        const curBox = resolveBlurRectAtMs(region, curTimeMs);
        upsertBlurKeyframeAtCurrentTime(region, curBox);
        populateBlurForm(region);
        renderBlurRegionsList();
        markBlurDirty();
        updateLiveVideoBlurOverlay();
      });
    }

    const btnClearKf = document.getElementById("btn-blur-clear-keyframes");
    if (btnClearKf) {
      btnClearKf.addEventListener("click", () => {
        if (!selectedBlurId) return;
        const region = currentBlurRegions.find((r) => r.id === selectedBlurId);
        if (!region) return;
        delete region.keyframes;
        populateBlurForm(region);
        renderBlurRegionsList();
        markBlurDirty();
        updateLiveVideoBlurOverlay();
      });
    }

    ["blur-name-input", "blur-style-select", "blur-radius-input", "blur-start-input", "blur-end-input", "blur-label-input"].forEach((id) => {
      const el = document.getElementById(id);
      if (el) {
        el.addEventListener("input", updateSelectedBlurFromForm);
        el.addEventListener("change", updateSelectedBlurFromForm);
      }
    });

    if (blurLayer) {
      const videoPlayerEl = getVideoPlayer();
      if (videoPlayerEl && typeof ResizeObserver === "function" && !videoPlayerEl.dataset.blurRoBound) {
        videoPlayerEl.dataset.blurRoBound = "1";
        const blurRo = new ResizeObserver(() => requestAnimationFrame(() => updateLiveVideoBlurOverlay()));
        blurRo.observe(videoPlayerEl);
      }
      blurLayer.addEventListener("mousedown", handleBlurMouseDown);
      window.addEventListener("mousemove", (ev) => {
        if (blurBoxResizeState) {
          const region = currentBlurRegions.find((r) => r.id === blurBoxResizeState.regionId);
          if (!region) return;
          const dxDom = ev.clientX - blurBoxResizeState.startClientX;
          const dyDom = ev.clientY - blurBoxResizeState.startClientY;
          if (Math.hypot(dxDom, dyDom) >= 3) blurBoxResizeState.moved = true;
          const nextW = Math.max(12, Math.min(blurBoxResizeState.nativeVw - blurBoxResizeState.origX, Math.round(blurBoxResizeState.origW + dxDom * blurBoxResizeState.scaleX)));
          const nextH = Math.max(12, Math.min(blurBoxResizeState.nativeVh - blurBoxResizeState.origY, Math.round(blurBoxResizeState.origH + dyDom * blurBoxResizeState.scaleY)));
          if (Array.isArray(region.keyframes) && region.keyframes.length > 0) {
            upsertBlurKeyframeAtCurrentTime(region, { x: blurBoxResizeState.origX, y: blurBoxResizeState.origY, width: nextW, height: nextH });
          } else {
            region.width = nextW;
            region.height = nextH;
          }
          updateLiveVideoBlurOverlay();
          return;
        }
        if (blurBoxDragState) {
          const region = currentBlurRegions.find((r) => r.id === blurBoxDragState.regionId);
          if (!region) return;
          const dxDom = ev.clientX - blurBoxDragState.startClientX;
          const dyDom = ev.clientY - blurBoxDragState.startClientY;
          if (Math.hypot(dxDom, dyDom) >= 3) blurBoxDragState.moved = true;
          const nextX = Math.max(0, Math.min(blurBoxDragState.nativeVw - blurBoxDragState.origW, Math.round(blurBoxDragState.origX + dxDom * blurBoxDragState.scaleX)));
          const nextY = Math.max(0, Math.min(blurBoxDragState.nativeVh - blurBoxDragState.origH, Math.round(blurBoxDragState.origY + dyDom * blurBoxDragState.scaleY)));
          if (Array.isArray(region.keyframes) && region.keyframes.length > 0) {
            upsertBlurKeyframeAtCurrentTime(region, { x: nextX, y: nextY, width: blurBoxDragState.origW, height: blurBoxDragState.origH });
          } else {
            region.x = nextX;
            region.y = nextY;
          }
          updateLiveVideoBlurOverlay();
          return;
        }
        handleBlurMouseMove(ev);
      });
      window.addEventListener("mouseup", (ev) => {
        if (blurBoxResizeState) {
          const region = currentBlurRegions.find((r) => r.id === blurBoxResizeState.regionId);
          if (blurBoxResizeState.moved) {
            suppressNextBlurBoxClick = true;
            setTimeout(() => { suppressNextBlurBoxClick = false; }, 100);
          }
          blurBoxResizeState = null;
          if (region) {
            populateBlurForm(region);
            markBlurDirty();
          }
          renderBlurRegionsList();
          updateLiveVideoBlurOverlay();
          return;
        }
        if (blurBoxDragState) {
          const region = currentBlurRegions.find((r) => r.id === blurBoxDragState.regionId);
          if (blurBoxDragState.moved) {
            suppressNextBlurBoxClick = true;
            setTimeout(() => { suppressNextBlurBoxClick = false; }, 100);
          }
          blurBoxDragState = null;
          if (region) {
            populateBlurForm(region);
            markBlurDirty();
          }
          renderBlurRegionsList();
          updateLiveVideoBlurOverlay();
          return;
        }
        handleBlurMouseUp(ev);
      });
    }

    const btnRescanModal = document.getElementById("btn-sensitive-rescan");
    const btnVisionModal = document.getElementById("btn-sensitive-vision-scan");
    if (btnRescanModal) {
      btnRescanModal.addEventListener("click", async () => {
        btnRescanModal.disabled = true;
        try {
          const data = await fetchBlurSuggestions({ useVisionAi: false });
          renderSensitiveDetectList(data?.suggestions || [], data?.mode || "");
        } catch (err) {
          showFluentDialog(`재스캔 오류: ${err.message}`, { title: "오류" });
        } finally {
          btnRescanModal.disabled = false;
        }
      });
    }
    if (btnVisionModal) {
      btnVisionModal.addEventListener("click", async () => {
        const currentOnly = Boolean(document.getElementById("sensitive-vision-current-only")?.checked);
        const origHtml = btnVisionModal.innerHTML;
        btnVisionModal.disabled = true;
        btnVisionModal.textContent = currentOnly ? "⏳ 현재 장면 분석 중..." : "⏳ 영상 전체 대표 장면 분석 중...";
        try {
          const data = await fetchBlurSuggestions({
            useVisionAi: true,
            visionScope: currentOnly ? "current" : "all",
          });
          const aiItems = data?.suggestions || [];
          const existingDom = pendingSensitiveSuggestions.filter((s) => s.source !== "vision-ai");
          renderSensitiveDetectList([...aiItems, ...existingDom], "vision-ai");
        } catch (err) {
          showFluentDialog(`AI 화면 분석 오류: ${err.message}`, { title: "오류" });
        } finally {
          btnVisionModal.disabled = false;
          btnVisionModal.innerHTML = origHtml;
        }
      });
    }

    const btnCloseModal = document.getElementById("btn-close-sensitive-detect-modal");
    const btnCancelModal = document.getElementById("btn-cancel-sensitive-detect");
    const btnApplyModal = document.getElementById("btn-apply-sensitive-detect");
    const chkSelectAll = document.getElementById("chk-sensitive-select-all");
    const modalOverlay = document.getElementById("modal-sensitive-detect-overlay");

    if (btnCloseModal && modalOverlay) btnCloseModal.addEventListener("click", () => modalOverlay.classList.add("hidden"));
    if (btnCancelModal && modalOverlay) btnCancelModal.addEventListener("click", () => modalOverlay.classList.add("hidden"));
    if (btnApplyModal) btnApplyModal.addEventListener("click", handleApplySensitiveBlurs);
    if (chkSelectAll) {
      chkSelectAll.addEventListener("change", () => {
        const isChecked = chkSelectAll.checked;
        document.querySelectorAll(".sensitive-detect-chk").forEach((c) => {
          c.checked = isChecked;
          const card = c.closest(".sensitive-detect-item-card");
          if (card) card.classList.toggle("is-selected", isChecked);
        });
        updateSelectAllState();
      });
    }
  }

  return {
    initBlurEditor,
    loadBlurRegionsForScenario,
    updateLiveVideoBlurOverlay,
    renderBlurRegionsList,
    handleAutoSuggestBlurs,
    isBlurEditingBusy: () =>
      Boolean(hasUnsavedBlurEdits || isAutoSavingBlurs || autoSaveBlurTimer || isBlurDrawMode || blurBoxDragState),
    getLastAutoSaveAt: () => lastBlurAutoSaveAt,
  };
}
