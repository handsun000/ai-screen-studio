// Video Cut Queue, Freeze-Frame Extend & Inline Sticky Progress Controller
import { escapeHtmlAttr, showAppAlert } from "./dialogs.js";
import { studioState, markLocalScenarioMutation } from "./studio-state.js";
import { videoTimeMsToCompTimeMs } from "./timeline-adapter.js";

export function createVideoCutEditorController(deps) {
  let cutQueueRanges = [];
  const studioInlineProgressTimers = {};
  const studioInlineProgressStartedAt = {};

  function toggleCutEditorBar(forceOpen = null) {
    const cutPane = document.getElementById("subtab-cut");
    const currentlyOpen = Boolean(cutPane && cutPane.classList.contains("active"));
    const wantOpen = forceOpen !== null ? Boolean(forceOpen) : !currentlyOpen;
    if (wantOpen) {
      deps.switchStudioSubtab?.("subtab-cut");
    } else if (currentlyOpen) {
      deps.switchStudioSubtab?.("subtab-narration");
    }
  }

  function updateCutSelectionUI() {
    const cutInInput = document.getElementById("cut-in-input");
    const cutOutInput = document.getElementById("cut-out-input");
    const cutDurationBadge = document.getElementById("cut-duration-badge");
    const cutSelEl = document.getElementById("timeline-cut-selection");
    const btnUndo = document.getElementById("btn-undo-video-cut");
    const btnRestoreOrig = document.getElementById("btn-restore-orig-video");

    const details = studioState.scenarioDetailsCache[studioState.selectedScenario];
    const editStatus = details?.videoEditStatus;

    if (btnUndo) {
      btnUndo.classList.toggle("hidden", !editStatus?.hasUndoBackup);
    }
    if (btnRestoreOrig) {
      btnRestoreOrig.classList.toggle("hidden", !editStatus?.hasOriginalBackup);
      if (editStatus?.hasOriginalBackup && editStatus?.originalDurationSec) {
        btnRestoreOrig.title = `최초 녹화 원본 영상(${editStatus.originalDurationSec.toFixed(1)}s)으로 복원합니다`;
      }
    }
    renderAppliedVideoEditsUI(editStatus);

    if (!cutInInput || !cutOutInput || !cutSelEl) return;

    const inSec = parseFloat(cutInInput.value);
    const outSec = parseFloat(cutOutInput.value);

    if (!Number.isFinite(inSec) || !Number.isFinite(outSec) || outSec <= inSec + 0.05) {
      cutSelEl.classList.add("hidden");
      if (cutDurationBadge) cutDurationBadge.classList.add("hidden");
      renderCutQueueUI();
      return;
    }

    // 사용자가 타임라인에서 Shift+드래그 등으로 구간을 지정하면 잘라내기 바를 자동으로 펼침
    if (!studioState.isCutEditorOpen) {
      toggleCutEditorBar(true);
    }

    const cutDur = outSec - inSec;
    if (cutDurationBadge) {
      cutDurationBadge.classList.remove("hidden");
      cutDurationBadge.textContent = `✂️ -${cutDur.toFixed(2)}s 삭제 영역`;
    }

    const editPlan = details?.editPlan;
    const fps = Number(editPlan?.fps || 60);
    const totalCompMs =
      editPlan?.totalDurationFrames > 0
        ? (editPlan.totalDurationFrames / fps) * 1000
        : (document.getElementById("demo-video-player")?.duration || Math.max(outSec, 10)) * 1000;

    if (totalCompMs <= 0) {
      cutSelEl.classList.add("hidden");
      return;
    }

    const startCompMs = editPlan?.timeRegions?.length
      ? videoTimeMsToCompTimeMs(inSec * 1000, editPlan)
      : inSec * 1000;
    const endCompMs = editPlan?.timeRegions?.length
      ? videoTimeMsToCompTimeMs(outSec * 1000, editPlan)
      : outSec * 1000;

    const leftPct = Math.min(99.5, Math.max(0, (startCompMs / totalCompMs) * 100));
    const rightPct = Math.min(100, Math.max(leftPct + 0.5, (endCompMs / totalCompMs) * 100));
    cutSelEl.style.left = `${leftPct}%`;
    cutSelEl.style.width = `${Math.max(0.5, rightPct - leftPct)}%`;
    cutSelEl.classList.remove("hidden");
    renderCutQueueUI();
  }

  function getNormalizedCutQueueRanges(extraRanges = []) {
    const combined = [...cutQueueRanges, ...extraRanges]
      .map((r) => ({
        startSec: Number(Number(r?.startSec || 0).toFixed(2)),
        endSec: Number(Number(r?.endSec || 0).toFixed(2)),
      }))
      .filter((r) => Number.isFinite(r.startSec) && Number.isFinite(r.endSec) && r.endSec - r.startSec >= 0.1)
      .sort((a, b) => a.startSec - b.startSec);

    const merged = [];
    for (const r of combined) {
      const last = merged[merged.length - 1];
      if (last && r.startSec <= last.endSec + 0.02) {
        last.endSec = Number(Math.max(last.endSec, r.endSec).toFixed(2));
      } else {
        merged.push({ ...r });
      }
    }
    return merged;
  }

  function renderCutQueueUI() {
    const rowEl = document.getElementById("cut-queue-row");
    const chipsEl = document.getElementById("cut-queue-chips");
    const summaryEl = document.getElementById("cut-queue-summary");
    const layerEl = document.getElementById("timeline-cut-queue-layer");
    const btnApply = document.getElementById("btn-apply-video-cut");

    const details = studioState.scenarioDetailsCache[studioState.selectedScenario];
    const editPlan = details?.editPlan;
    const fps = Number(editPlan?.fps || 60);
    const totalCompMs =
      editPlan?.totalDurationFrames > 0
        ? (editPlan.totalDurationFrames / fps) * 1000
        : (document.getElementById("demo-video-player")?.duration || 10) * 1000;

    const totalCutSec = cutQueueRanges.reduce((acc, r) => acc + Math.max(0, r.endSec - r.startSec), 0);

    if (rowEl && chipsEl) {
      rowEl.classList.toggle("hidden", cutQueueRanges.length === 0);
      if (summaryEl) {
        summaryEl.textContent = `${cutQueueRanges.length}개 · -${totalCutSec.toFixed(2)}s`;
      }
      chipsEl.innerHTML = "";
      cutQueueRanges.forEach((r, idx) => {
        const dur = Math.max(0, r.endSec - r.startSec);
        const chip = document.createElement("div");
        chip.className = "cut-queue-chip";
        chip.title = `클릭 시 ${r.startSec.toFixed(2)}s ~ ${r.endSec.toFixed(2)}s 구간 미리보기`;
        chip.innerHTML = `<span>#${idx + 1} ${r.startSec.toFixed(2)}~${r.endSec.toFixed(2)}s (-${dur.toFixed(2)}s)</span><button type="button" class="cut-queue-chip-remove" title="목록에서 빼기">✕</button>`;
        chip.addEventListener("click", (e) => {
          if (e.target && e.target.closest(".cut-queue-chip-remove")) {
            cutQueueRanges.splice(idx, 1);
            renderCutQueueUI();
            return;
          }
          const cutInInput = document.getElementById("cut-in-input");
          const cutOutInput = document.getElementById("cut-out-input");
          if (cutInInput) cutInInput.value = r.startSec.toFixed(2);
          if (cutOutInput) cutOutInput.value = r.endSec.toFixed(2);
          updateCutSelectionUI();
          handlePreviewCutRange();
        });
        chipsEl.appendChild(chip);
      });
    }

    if (layerEl) {
      layerEl.innerHTML = "";
      if (totalCompMs > 0) {
        cutQueueRanges.forEach((r, idx) => {
          const sMs = editPlan?.timeRegions?.length
            ? videoTimeMsToCompTimeMs(r.startSec * 1000, editPlan)
            : r.startSec * 1000;
          const eMs = editPlan?.timeRegions?.length
            ? videoTimeMsToCompTimeMs(r.endSec * 1000, editPlan)
            : r.endSec * 1000;
          const leftPct = Math.min(99.5, Math.max(0, (sMs / totalCompMs) * 100));
          const rightPct = Math.min(100, Math.max(leftPct + 0.5, (eMs / totalCompMs) * 100));
          const blk = document.createElement("div");
          blk.className = "timeline-cut-queued-block";
          blk.style.left = `${leftPct}%`;
          blk.style.width = `${Math.max(0.5, rightPct - leftPct)}%`;
          blk.title = `삭제 대기 #${idx + 1}: ${r.startSec.toFixed(2)}s ~ ${r.endSec.toFixed(2)}s (-${(r.endSec - r.startSec).toFixed(2)}s)`;
          blk.addEventListener("click", () => {
            const cutInInput = document.getElementById("cut-in-input");
            const cutOutInput = document.getElementById("cut-out-input");
            if (cutInInput) cutInInput.value = r.startSec.toFixed(2);
            if (cutOutInput) cutOutInput.value = r.endSec.toFixed(2);
            updateCutSelectionUI();
          });
          layerEl.appendChild(blk);
        });
      }
    }

    if (btnApply && !btnApply.disabled) {
      const labelSpan = btnApply.querySelector("span");
      const nextText =
        cutQueueRanges.length > 0
          ? `${cutQueueRanges.length}개 구간 일괄 잘라내기 (-${totalCutSec.toFixed(2)}s)`
          : "선택 구간 잘라내기";
      if (labelSpan) labelSpan.textContent = nextText;
      else btnApply.textContent = nextText;
    }
  }

  function handleAddCutRangeToQueue() {
    if (!studioState.selectedScenario) return;
    const cutInInput = document.getElementById("cut-in-input");
    const cutOutInput = document.getElementById("cut-out-input");
    const inSec = parseFloat(cutInInput?.value || "");
    const outSec = parseFloat(cutOutInput?.value || "");

    if (!Number.isFinite(inSec) || !Number.isFinite(outSec) || outSec <= inSec + 0.19) {
      showAppAlert("목록에 담을 시작(초)과 끝(초) 구간을 최소 0.2초 이상으로 먼저 지정해주세요.");
      return;
    }

    const curDetails = studioState.scenarioDetailsCache[studioState.selectedScenario];
    const bakedIntroMs = curDetails?.narration?.introBakedIntoVideo
      ? Number(curDetails?.narration?.bakedIntroDurationMs || 0)
      : 0;
    if (bakedIntroMs > 500 && inSec < bakedIntroMs / 1000 - 0.15) {
      const introEndStr = (bakedIntroMs / 1000).toFixed(1);
      showAppAlert(`오프닝 소개 슬라이드 구간(0.0s ~ ${introEndStr}s)은 [오프닝 목차 표시] 설정 또는 오프닝 대본 수정으로 조절해주세요.`);
      return;
    }

    cutQueueRanges = getNormalizedCutQueueRanges([{ startSec: inSec, endSec: outSec }]);
    if (cutInInput) cutInInput.value = "";
    if (cutOutInput) cutOutInput.value = "";
    updateCutSelectionUI();
    renderCutQueueUI();
  }

  function handleClearCutQueue() {
    cutQueueRanges = [];
    renderCutQueueUI();
  }

  function updateExtendMarkerUI() {
    const atInput = document.getElementById("extend-at-input");
    const durInput = document.getElementById("extend-duration-input");
    const badgeEl = document.getElementById("extend-preview-badge");
    const markerEl = document.getElementById("timeline-extend-marker");
    const tagEl = document.getElementById("timeline-extend-marker-tag");

    if (!atInput || !markerEl) return;
    const atSec = parseFloat(atInput.value);
    const extendSec = parseFloat(durInput?.value || "0");

    if (!Number.isFinite(atSec) || atSec < 0 || !Number.isFinite(extendSec) || extendSec < 0.2) {
      markerEl.classList.add("hidden");
      if (badgeEl) badgeEl.classList.add("hidden");
      return;
    }

    if (badgeEl) {
      badgeEl.classList.remove("hidden");
      badgeEl.textContent = `⏸ ${atSec.toFixed(2)}s에 +${extendSec.toFixed(1)}s 연장`;
    }

    const details = studioState.scenarioDetailsCache[studioState.selectedScenario];
    const editPlan = details?.editPlan;
    const fps = Number(editPlan?.fps || 60);
    const totalCompMs =
      editPlan?.totalDurationFrames > 0
        ? (editPlan.totalDurationFrames / fps) * 1000
        : (document.getElementById("demo-video-player")?.duration || Math.max(atSec, 10)) * 1000;

    if (totalCompMs <= 0) {
      markerEl.classList.add("hidden");
      return;
    }

    const compMs = editPlan?.timeRegions?.length
      ? videoTimeMsToCompTimeMs(atSec * 1000, editPlan)
      : atSec * 1000;
    const leftPct = Math.min(99.5, Math.max(0.2, (compMs / totalCompMs) * 100));
    markerEl.style.left = `${leftPct}%`;
    if (tagEl) tagEl.textContent = `⏸ +${extendSec.toFixed(1)}s`;
    markerEl.classList.remove("hidden");
  }

  function handleSetExtendAtFromPlayhead() {
    const atInput = document.getElementById("extend-at-input");
    if (!atInput) return;
    const curRawSec = deps.getCurrentRawVideoTimeSec?.();
    atInput.value = curRawSec.toFixed(2);
    updateExtendMarkerUI();
  }

  function handleClearExtend() {
    const atInput = document.getElementById("extend-at-input");
    if (atInput) atInput.value = "";
    updateExtendMarkerUI();
  }

  function applyVideoEditResultAndResumePlayback(slug, data, wasRenderedMode, resumeRawSec) {
    markLocalScenarioMutation(slug);
    const details = studioState.scenarioDetailsCache[slug];
    if (details) {
      if (data.moments) details.moments = data.moments;
      if (data.editPlan) details.editPlan = data.editPlan;
      if (data.narration) details.narration = data.narration;
      if (data.editStatus) details.videoEditStatus = data.editStatus;
      if (typeof data.renderedVideoUpdated === "boolean") {
        details.hasRenderedVideo = data.renderedVideoUpdated;
      }
      deps.syncScenarioTimelineInMemory?.(details);
      deps.loadBlurRegionsForScenario?.(slug, details.editPlan?.blurRegions);
    }
    if (typeof updateCutSelectionUI === "function") {
      updateCutSelectionUI();
    }

    const zoomWarnEl = document.getElementById("video-edit-zoom-warn-badge");
    if (zoomWarnEl) {
      zoomWarnEl.classList.toggle("hidden", !Boolean(data.zoomJumpDetected));
    }

    const keepRenderedMode = Boolean(wasRenderedMode && data.renderedVideoUpdated && details?.hasRenderedVideo);
    if (data.renderedVideoUpdated === false) {
      studioState.unappliedNarrationState.renderInfo = { exists: false };
      if (document.getElementById("btn-download-video")) document.getElementById("btn-download-video").classList.add("hidden");
      deps.updateRenderUI?.();
    }
    deps.setVideoMode?.(keepRenderedMode ? "rendered" : "raw", details);

    if (document.getElementById("demo-video-player") && Number.isFinite(resumeRawSec)) {
      let targetSec = Math.max(0, resumeRawSec);
      if (keepRenderedMode && details?.editPlan?.timeRegions?.length) {
        targetSec = videoTimeMsToCompTimeMs(targetSec * 1000, details.editPlan) / 1000;
      }
      document.getElementById("demo-video-player").addEventListener(
        "loadedmetadata",
        () => {
          deps.setProgrammaticSeek?.(true);
          document.getElementById("demo-video-player").currentTime = Math.min(document.getElementById("demo-video-player").duration || targetSec, targetSec);
          deps.updateVideoPlaybackSync?.();
        },
        { once: true }
      );
    }
    return details;
  }

  async function handleApplyVideoExtend() {
    if (!studioState.selectedScenario) return;
    const atInput = document.getElementById("extend-at-input");
    const durInput = document.getElementById("extend-duration-input");
    const btnExtend = document.getElementById("btn-apply-video-extend");

    let atSec = parseFloat(atInput?.value || "");
    if (!Number.isFinite(atSec) || atSec < 0) {
      atSec = deps.getCurrentRawVideoTimeSec?.();
      if (atInput) atInput.value = atSec.toFixed(2);
    }
    const extendSec = parseFloat(durInput?.value || "");
    if (!Number.isFinite(extendSec) || extendSec < 0.2 || extendSec > 30) {
      showAppAlert("늘릴 정지 시간(초)을 0.2초 이상 30.0초 이하로 입력해주세요.");
      return;
    }

    const slug = studioState.selectedScenario;
    const curDetails = studioState.scenarioDetailsCache[slug];
    const bakedIntroMs = curDetails?.narration?.introBakedIntoVideo
      ? Number(curDetails?.narration?.bakedIntroDurationMs || 0)
      : 0;
    if (bakedIntroMs > 500 && atSec < bakedIntroMs / 1000 - 0.15) {
      const introEndStr = (bakedIntroMs / 1000).toFixed(1);
      showAppAlert(`오프닝 소개 슬라이드 구간(0.0s ~ ${introEndStr}s) 안에는 정지 프레임을 삽입할 수 없습니다.\n(${introEndStr}s 이후 본문 지점을 지정해주세요)`);
      return;
    }
    const wasRenderedMode = studioState.currentVideoMode === "rendered";
    const fastSyncRendered = Boolean(document.getElementById("video-edit-fast-sync-toggle")?.checked ?? true);
    const origBtnHtml = btnExtend ? btnExtend.innerHTML : "";
    if (btnExtend) {
      btnExtend.disabled = true;
      btnExtend.textContent = "⏳ 구간 늘리는 중...";
    }
    startStudioInlineProgress("video-extend", `1/4 정지 프레임 +${extendSec.toFixed(1)}s 준비 중...`);
    deps.stopRealtimeHoldAndAudio?.();
    await deps.releaseVideoFileLock?.();

    let extendSucceeded = false;
    try {
      const res = await fetch(`/api/video-edit/${slug}/extend`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ atSec, extendSec, fastSyncRendered }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "구간 늘리기 실패");

      handleClearCutRange(true);
      handleClearExtend();
      handleClearInsert();
      const details = applyVideoEditResultAndResumePlayback(slug, data, wasRenderedMode, Math.max(0, atSec - 0.2));
      extendSucceeded = true;
      updateCutSelectionUI();
      deps.renderTimelineVisual?.(details);
      deps.renderMomentsStepList?.(details);
      deps.renderNarrationStudio?.(details);
      deps.updateJsonViewer?.("edit");
      deps.fetchScenarios?.();
    } catch (err) {
      deps.restoreVideoFileLockIfReleased?.();
      showAppAlert(`구간 늘리기 실패: ${err.message}`);
    } finally {
      deps.restoreVideoFileLockIfReleased?.();
      stopStudioInlineProgress("video-extend", extendSucceeded);
      if (btnExtend) {
        btnExtend.disabled = false;
        btnExtend.innerHTML = origBtnHtml;
      }
    }
  }

  function handleSetCutInFromPlayhead() {
    const cutInInput = document.getElementById("cut-in-input");
    const cutOutInput = document.getElementById("cut-out-input");
    if (!cutInInput) return;
    const curRawSec = deps.getCurrentRawVideoTimeSec?.();
    cutInInput.value = curRawSec.toFixed(2);
    const outVal = parseFloat(cutOutInput?.value || "");
    if (!Number.isFinite(outVal) || outVal <= curRawSec) {
      const ep = studioState.scenarioDetailsCache[studioState.selectedScenario]?.editPlan;
      const rawMaxDur =
        ep?.rawDurationFrames > 0 ? ep.rawDurationFrames / Number(ep.fps || 60) : document.getElementById("demo-video-player")?.duration || curRawSec + 3.0;
      if (cutOutInput) {
        cutOutInput.value = Math.min(rawMaxDur, curRawSec + 2.0).toFixed(2);
      }
    }
    updateCutSelectionUI();
  }

  function handleSetCutOutFromPlayhead() {
    const cutInInput = document.getElementById("cut-in-input");
    const cutOutInput = document.getElementById("cut-out-input");
    if (!cutOutInput) return;
    const curRawSec = deps.getCurrentRawVideoTimeSec?.();
    cutOutInput.value = curRawSec.toFixed(2);
    const inVal = parseFloat(cutInInput?.value || "");
    if (!Number.isFinite(inVal) || inVal >= curRawSec) {
      if (cutInInput) {
        cutInInput.value = Math.max(0, curRawSec - 2.0).toFixed(2);
      }
    }
    updateCutSelectionUI();
  }

  function handleClearCutRange(clearQueue = false) {
    const cutInInput = document.getElementById("cut-in-input");
    const cutOutInput = document.getElementById("cut-out-input");
    if (cutInInput) cutInInput.value = "";
    if (cutOutInput) cutOutInput.value = "";
    studioState.cutPreviewStopRawSec = null;
    if (clearQueue) {
      cutQueueRanges = [];
    }
    updateCutSelectionUI();
  }

  function handlePreviewCutRange() {
    if (!document.getElementById("demo-video-player") || !document.getElementById("demo-video-player").duration) return;
    const cutInInput = document.getElementById("cut-in-input");
    const cutOutInput = document.getElementById("cut-out-input");
    const inSec = parseFloat(cutInInput?.value || "");
    const outSec = parseFloat(cutOutInput?.value || "");
    if (!Number.isFinite(inSec) || !Number.isFinite(outSec) || outSec <= inSec + 0.1) {
      showAppAlert("먼저 잘라낼 시작(초)과 끝(초) 지점을 지정해주세요.");
      return;
    }
    const seekToPreviewStart = () => {
      deps.stopRealtimeHoldAndAudio?.();
      deps.syncCompletedHoldRegionsForSeek?.(inSec, null);
      studioState.cutPreviewStopRawSec = outSec;
      deps.setProgrammaticSeek?.(true);
      document.getElementById("demo-video-player").currentTime = Math.max(0, inSec);
      deps.setProgrammaticResume?.(true);
      document.getElementById("demo-video-player").play().catch(() => {
        deps.setProgrammaticResume?.(false);
      });
    };
    if (studioState.currentVideoMode !== "raw") {
      deps.setVideoMode?.("raw");
      document.getElementById("demo-video-player").addEventListener("loadedmetadata", seekToPreviewStart, { once: true });
      return;
    }
    seekToPreviewStart();
  }

  function getStudioProgressEls(jobType) {
    const prefix =
      jobType === "video-cut" || jobType === "video-extend" || jobType === "video-insert" || jobType === "video-restore-edit"
        ? "video-cut-progress"
        : jobType === "video-merge"
        ? "video-merge-progress"
        : "narration-save-progress";
    return {
      wrap: document.getElementById(`${prefix}-wrap`),
      text: document.getElementById(`${prefix}-text`),
      pct: document.getElementById(`${prefix}-pct`),
      fill: document.getElementById(`${prefix}-fill`),
      stopBtn: jobType === "video-merge" ? document.getElementById("btn-stop-video-merge") : null,
    };
  }

  function formatInlineProgressPct(jobType, clampedPct) {
    const started = studioInlineProgressStartedAt[jobType];
    if (!started) return `${clampedPct}%`;
    const elapsedSec = Math.max(0, (Date.now() - started) / 1000).toFixed(1);
    return `${clampedPct}% · ${elapsedSec}s`;
  }

  function startStudioInlineProgress(jobType, initialStage = "준비 중...") {
    if (studioInlineProgressTimers[jobType]) {
      clearTimeout(studioInlineProgressTimers[jobType]);
      delete studioInlineProgressTimers[jobType];
    }
    studioInlineProgressStartedAt[jobType] = Date.now();
    const { wrap, text, pct, fill, stopBtn } = getStudioProgressEls(jobType);
    if (!wrap) return;
    wrap.classList.remove("hidden");
    if (text) text.textContent = initialStage;
    if (pct) pct.textContent = formatInlineProgressPct(jobType, 5);
    if (fill) fill.style.width = "5%";
    if (stopBtn) {
      stopBtn.classList.remove("hidden");
      stopBtn.disabled = false;
    }
  }

  function updateStudioInlineProgress(jobType, percent, stage, done = false) {
    if (!jobType) return;
    if (studioInlineProgressTimers[jobType]) {
      clearTimeout(studioInlineProgressTimers[jobType]);
      delete studioInlineProgressTimers[jobType];
    }
    if (!studioInlineProgressStartedAt[jobType]) {
      studioInlineProgressStartedAt[jobType] = Date.now();
    }
    const { wrap, text, pct, fill, stopBtn } = getStudioProgressEls(jobType);
    if (!wrap) return;
    wrap.classList.remove("hidden");
    const clamped = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
    if (stage && text) text.textContent = stage;
    if (pct) pct.textContent = formatInlineProgressPct(jobType, clamped);
    if (fill) fill.style.width = `${clamped}%`;
    if (stopBtn) {
      stopBtn.classList.toggle("hidden", Boolean(done));
    }
    if (done) {
      studioInlineProgressTimers[jobType] = setTimeout(() => {
        wrap.classList.add("hidden");
        delete studioInlineProgressTimers[jobType];
        delete studioInlineProgressStartedAt[jobType];
      }, 2200);
    }
  }

  function stopStudioInlineProgress(jobType, completed = false) {
    if (!jobType) return;
    const { wrap, stopBtn } = getStudioProgressEls(jobType);
    if (!wrap) return;
    if (completed) {
      updateStudioInlineProgress(jobType, 100, null, true);
      return;
    }
    if (stopBtn) stopBtn.classList.add("hidden");
    if (studioInlineProgressTimers[jobType]) {
      clearTimeout(studioInlineProgressTimers[jobType]);
      delete studioInlineProgressTimers[jobType];
    }
    delete studioInlineProgressStartedAt[jobType];
    wrap.classList.add("hidden");
  }

  async function handleApplyVideoCut() {
    if (!studioState.selectedScenario) return;
    const cutInInput = document.getElementById("cut-in-input");
    const cutOutInput = document.getElementById("cut-out-input");
    const btnApply = document.getElementById("btn-apply-video-cut");
    const inSec = parseFloat(cutInInput?.value || "");
    const outSec = parseFloat(cutOutInput?.value || "");
    const extraInputRanges =
      Number.isFinite(inSec) && Number.isFinite(outSec) && outSec > inSec + 0.19
        ? [{ startSec: inSec, endSec: outSec }]
        : [];
    const batchRanges = getNormalizedCutQueueRanges(extraInputRanges);

    if (batchRanges.length === 0) {
      showAppAlert("잘라낼 시작(초)과 끝(초) 구간을 최소 0.2초 이상으로 지정하거나 삭제 목록에 담아주세요.\n(영상을 재생하며 [시작점 현위치] / [끝점 현위치] 버튼 또는 Shift+드래그 후 [+ 목록 담기]로 여러 구간을 담을 수 있습니다)");
      return;
    }

    const slug = studioState.selectedScenario;
    const curDetails = studioState.scenarioDetailsCache[slug];
    const bakedIntroMs = curDetails?.narration?.introBakedIntoVideo
      ? Number(curDetails?.narration?.bakedIntroDurationMs || 0)
      : 0;
    if (bakedIntroMs > 500 && batchRanges[0].startSec < bakedIntroMs / 1000 - 0.15) {
      const introEndStr = (bakedIntroMs / 1000).toFixed(1);
      showAppAlert(`오프닝 소개 슬라이드 구간(0.0s ~ ${introEndStr}s)은 [오프닝 목차 표시] 설정 또는 오프닝 대본 수정으로 조절해주세요.\n(${introEndStr}s 이후 본문 구간만 자르기 가능)`);
      return;
    }

    const wasRenderedMode = studioState.currentVideoMode === "rendered";
    const fastSyncRendered = Boolean(document.getElementById("video-edit-fast-sync-toggle")?.checked ?? true);
    if (btnApply) {
      btnApply.disabled = true;
      btnApply.textContent =
        batchRanges.length > 1 ? `⏳ ${batchRanges.length}개 구간 일괄 삭제 중...` : "⏳ 구간 잘라내는 중...";
    }
    startStudioInlineProgress(
      "video-cut",
      batchRanges.length > 1 ? `1/4 ${batchRanges.length}개 구간 일괄 잘라내기 준비 중...` : "1/4 구간 잘라내기 준비 중..."
    );
    deps.stopRealtimeHoldAndAudio?.();
    await deps.releaseVideoFileLock?.();

    let cutSucceeded = false;
    const firstStartSec = batchRanges[0].startSec;
    try {
      const res = await fetch(`/api/video-edit/${slug}/cut`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ranges: batchRanges, fastSyncRendered }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "컷 편집 실패");

      handleClearCutRange(true);
      const details = applyVideoEditResultAndResumePlayback(slug, data, wasRenderedMode, Math.max(0, firstStartSec - 0.3));
      cutSucceeded = true;
      handleClearCutRange(true);
      handleClearInsert();
      populateInsertSourceSelect();
      deps.renderTimelineVisual?.(details);
      deps.renderMomentsStepList?.(details);
      deps.renderNarrationStudio?.(details);
      deps.updateJsonViewer?.("edit");
      deps.fetchScenarios?.();
    } catch (err) {
      deps.restoreVideoFileLockIfReleased?.();
      showAppAlert(`구간 잘라내기 실패: ${err.message}`);
    } finally {
      deps.restoreVideoFileLockIfReleased?.();
      stopStudioInlineProgress("video-cut", cutSucceeded);
      if (btnApply) {
        btnApply.disabled = false;
        renderCutQueueUI();
      }
    }
  }

  const insertSourceInfoCache = {};

  function getInsertAvailableDurSec(info, useBodyOnly) {
    if (!info || !info.hasVideo) return 0;
    return useBodyOnly ? Number(info.bodyDurationSec || info.fullDurationSec || 0) : Number(info.fullDurationSec || 0);
  }

  function updateInsertPreviewUI() {
    const srcSelect = document.getElementById("insert-source-select");
    const startInput = document.getElementById("insert-src-start-input");
    const endInput = document.getElementById("insert-src-end-input");
    const useBodyToggle = document.getElementById("insert-use-body-only-toggle");
    const metaEl = document.getElementById("insert-source-meta");
    const badgeEl = document.getElementById("insert-preview-badge");

    const sourceSlug = srcSelect?.value || "";
    if (!sourceSlug) {
      if (metaEl) {
        metaEl.classList.add("hidden");
        metaEl.textContent = "";
      }
      if (badgeEl) badgeEl.classList.add("hidden");
      return;
    }

    const info = insertSourceInfoCache[sourceSlug];
    const useBodyOnly = Boolean(useBodyToggle?.checked ?? true);
    const availDur = getInsertAvailableDurSec(info, useBodyOnly);

    if (info && metaEl) {
      metaEl.classList.remove("hidden");
      const introNote = useBodyOnly && info.bakedIntroSec > 0.3 ? ` (오프닝 ${info.bakedIntroSec.toFixed(1)}s 제외)` : "";
      metaEl.textContent = `사용 가능: ${availDur.toFixed(2)}s${introNote} · 대본 ${info.nonIntroCueCount || 0}개 · 블러 ${info.blurCount || 0}개`;
      if (startInput) startInput.max = availDur.toFixed(2);
      if (endInput) {
        endInput.max = availDur.toFixed(2);
        endInput.placeholder = `소스 끝(비우면 ${availDur.toFixed(2)}s)`;
      }
    }

    const rawS = parseFloat(startInput?.value || "");
    const rawE = parseFloat(endInput?.value || "");
    const s = Number.isFinite(rawS) && rawS >= 0 ? rawS : 0;
    const e = Number.isFinite(rawE) && rawE > 0 ? rawE : availDur;
    const clipDur = Math.max(0, e - s);

    if (badgeEl) {
      if (clipDur >= 0.2) {
        badgeEl.classList.remove("hidden");
        badgeEl.textContent = `+${clipDur.toFixed(2)}s 삽입`;
      } else {
        badgeEl.classList.add("hidden");
      }
    }
  }

  async function handleInsertSourceChange() {
    const srcSelect = document.getElementById("insert-source-select");
    const startInput = document.getElementById("insert-src-start-input");
    const endInput = document.getElementById("insert-src-end-input");
    if (startInput) startInput.value = "";
    if (endInput) endInput.value = "";

    const sourceSlug = srcSelect?.value || "";
    if (!sourceSlug) {
      updateInsertPreviewUI();
      return;
    }

    try {
      const res = await fetch(`/api/video-edit/${encodeURIComponent(sourceSlug)}/source-info?t=${Date.now()}`, {
        cache: "no-store",
      });
      if (res.ok) {
        const data = await res.json();
        if (data?.info) {
          insertSourceInfoCache[sourceSlug] = data.info;
        }
      }
    } catch {}
    updateInsertPreviewUI();
  }

  function populateInsertSourceSelect() {
    const srcSelect = document.getElementById("insert-source-select");
    if (!srcSelect) return;
    const prevVal = srcSelect.value || "";
    const candidates = (studioState.allScenariosList || []).filter((s) => s.hasVideo && s.slug !== studioState.selectedScenario);
    const optionsHtml = [
      `<option value="">다른 녹화 시나리오 선택 (${candidates.length}개)...</option>`,
      ...candidates.map((s) => {
        const durLabel = s.durationSec ? ` (${Number(s.durationSec).toFixed(1)}s)` : "";
        return `<option value="${escapeHtmlAttr(s.slug)}">${escapeHtmlAttr(s.slug + durLabel)}</option>`;
      }),
    ];
    srcSelect.innerHTML = optionsHtml.join("");
    if (prevVal && candidates.some((c) => c.slug === prevVal)) {
      srcSelect.value = prevVal;
    } else {
      srcSelect.value = "";
    }
    updateInsertPreviewUI();
  }

  function handleSetInsertAtFromPlayhead() {
    const atInput = document.getElementById("insert-at-input");
    if (!atInput) return;
    const curRawSec = deps.getCurrentRawVideoTimeSec?.();
    atInput.value = curRawSec.toFixed(2);
  }

  function handleClearInsert() {
    const atInput = document.getElementById("insert-at-input");
    const srcSelect = document.getElementById("insert-source-select");
    const startInput = document.getElementById("insert-src-start-input");
    const endInput = document.getElementById("insert-src-end-input");
    if (atInput) atInput.value = "";
    if (srcSelect) srcSelect.value = "";
    if (startInput) {
      startInput.value = "";
      startInput.placeholder = "소스 시작(초, 비우면 처음)";
    }
    if (endInput) {
      endInput.value = "";
      endInput.placeholder = "소스 끝(초, 비우면 끝)";
    }
    updateInsertPreviewUI();
  }

  async function handleApplyVideoInsert() {
    if (!studioState.selectedScenario) return;
    const atInput = document.getElementById("insert-at-input");
    const srcSelect = document.getElementById("insert-source-select");
    const startInput = document.getElementById("insert-src-start-input");
    const endInput = document.getElementById("insert-src-end-input");
    const useBodyToggle = document.getElementById("insert-use-body-only-toggle");
    const narToggle = document.getElementById("insert-include-narration-toggle");
    const blurToggle = document.getElementById("insert-include-blurs-toggle");
    const btnInsert = document.getElementById("btn-apply-video-insert");

    const sourceSlug = (srcSelect?.value || "").trim();
    if (!sourceSlug) {
      showAppAlert("끼워넣을 다른 녹화 시나리오를 먼저 선택해주세요.");
      return;
    }

    let atSec = parseFloat(atInput?.value || "");
    if (!Number.isFinite(atSec) || atSec < 0) {
      atSec = deps.getCurrentRawVideoTimeSec?.();
      if (atInput) atInput.value = atSec.toFixed(2);
    }

    const slug = studioState.selectedScenario;
    const curDetails = studioState.scenarioDetailsCache[slug];
    const bakedIntroMs = curDetails?.narration?.introBakedIntoVideo
      ? Number(curDetails?.narration?.bakedIntroDurationMs || 0)
      : 0;
    if (bakedIntroMs > 500 && atSec < bakedIntroMs / 1000 - 0.15) {
      const introEndStr = (bakedIntroMs / 1000).toFixed(1);
      showAppAlert(`오프닝 소개 슬라이드 구간(0.0s ~ ${introEndStr}s) 안에는 다른 녹화를 끼워넣을 수 없습니다.\n(${introEndStr}s 이후 본문 지점을 지정해주세요)`);
      return;
    }

    const useBodyOnly = Boolean(useBodyToggle?.checked ?? true);
    const includeNarration = Boolean(narToggle?.checked ?? true);
    const includeBlurs = Boolean(blurToggle?.checked ?? true);
    const rawSrcStart = String(startInput?.value || "").trim();
    const rawSrcEnd = String(endInput?.value || "").trim();
    const srcStartSec = rawSrcStart !== "" ? parseFloat(rawSrcStart) : undefined;
    const srcEndSec = rawSrcEnd !== "" ? parseFloat(rawSrcEnd) : undefined;
    if (
      srcStartSec !== undefined &&
      srcEndSec !== undefined &&
      (!Number.isFinite(srcStartSec) || !Number.isFinite(srcEndSec) || srcEndSec - srcStartSec < 0.2)
    ) {
      showAppAlert("삽입할 소스 구간은 최소 0.2초 이상이어야 합니다.");
      return;
    }

    const wasRenderedMode = studioState.currentVideoMode === "rendered";
    const origBtnHtml = btnInsert ? btnInsert.innerHTML : "";
    if (btnInsert) {
      btnInsert.disabled = true;
      btnInsert.textContent = "⏳ 녹화 끼워넣는 중...";
    }
    startStudioInlineProgress("video-insert", `1/4 '${sourceSlug}' 클립 삽입 준비 중...`);
    deps.stopRealtimeHoldAndAudio?.();
    await deps.releaseVideoFileLock?.();

    let insertSucceeded = false;
    try {
      const res = await fetch(`/api/video-edit/${slug}/insert`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          atSec,
          sourceSlug,
          srcStartSec,
          srcEndSec,
          useBodyOnly,
          includeNarration,
          includeBlurs,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "녹화 구간 끼워넣기 실패");

      handleClearInsert();
      const details = applyVideoEditResultAndResumePlayback(slug, data, wasRenderedMode, Math.max(0, atSec - 0.3));
      insertSucceeded = true;
      updateCutSelectionUI();
      deps.renderTimelineVisual?.(details);
      deps.renderMomentsStepList?.(details);
      deps.renderNarrationStudio?.(details);
      deps.updateJsonViewer?.("edit");
      deps.fetchScenarios?.();
      if (data.renderInvalidateReason) {
        showAppAlert(`'${sourceSlug}' 녹화 구간이 끼워넣어졌습니다.\n\n⚠️ ${data.renderInvalidateReason}`);
      }
    } catch (err) {
      deps.restoreVideoFileLockIfReleased?.();
      showAppAlert(`녹화 구간 끼워넣기 실패: ${err.message}`);
    } finally {
      deps.restoreVideoFileLockIfReleased?.();
      stopStudioInlineProgress("video-insert", insertSucceeded);
      if (btnInsert) {
        btnInsert.disabled = false;
        btnInsert.innerHTML = origBtnHtml;
      }
    }
  }


  async function handleRestoreVideoCut(mode = "undo") {
    if (!studioState.selectedScenario) return;
    const slug = studioState.selectedScenario;
    const wasRenderedMode = studioState.currentVideoMode === "rendered";
    const btn = document.getElementById(mode === "orig" ? "btn-restore-orig-video" : "btn-undo-video-cut");
    const origHtml = btn ? btn.innerHTML : "";
    if (btn) {
      btn.disabled = true;
      btn.textContent = "⏳ 복원 중...";
    }
    deps.stopRealtimeHoldAndAudio?.();
    await deps.releaseVideoFileLock?.();

    try {
      const res = await fetch(`/api/video-edit/${slug}/restore`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "복원 실패");

      handleClearCutRange(true);
      handleClearExtend();
      handleClearInsert();
      const details = applyVideoEditResultAndResumePlayback(slug, data, wasRenderedMode, null);
      handleClearCutRange(true);
      handleClearExtend();
      handleClearInsert();
      deps.renderTimelineVisual?.(details);
      deps.renderMomentsStepList?.(details);
      deps.renderNarrationStudio?.(details);
      deps.updateJsonViewer?.("edit");
      deps.fetchScenarios?.();
    } catch (err) {
      deps.restoreVideoFileLockIfReleased?.();
      showAppAlert(`영상 복원 실패: ${err.message}`);
    } finally {
      deps.restoreVideoFileLockIfReleased?.();
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = origHtml;
      }
    }
  }

  function renderAppliedVideoEditsUI(editStatus) {
    const wrap = document.getElementById("cut-applied-history-wrap");
    const listEl = document.getElementById("cut-applied-history-list");
    const countEl = document.getElementById("cut-applied-history-count");
    if (!wrap || !listEl) return;

    const edits = Array.isArray(editStatus?.edits) ? editStatus.edits : [];
    if (edits.length === 0 && !editStatus?.hasOriginalBackup) {
      wrap.classList.add("hidden");
      listEl.innerHTML = "";
      if (countEl) countEl.textContent = "";
      return;
    }

    wrap.classList.remove("hidden");
    if (edits.length === 0 && editStatus?.hasOriginalBackup) {
      if (countEl) countEl.textContent = "이전 편집본";
      listEl.innerHTML = `<div class="cut-applied-history-legacy-note">이전에 적용된 편집본은 구간별 이력이 없어 <strong>[원본 복원]</strong>으로만 되돌릴 수 있습니다. 앞으로 자르는 구간부터는 개별 복원이 가능합니다.</div>`;
      return;
    }

    if (countEl) countEl.textContent = `${edits.length}건`;
    listEl.innerHTML = edits
      .map((entry, idx) => {
        const isCut = entry.kind === "cut";
        const isClipCut = entry.kind === "clip-cut";
        const isInsert = entry.kind === "insert";
        const icon = isCut || isClipCut ? "✂️" : isInsert ? "➕" : "⏸️";
        const effDur = Number(entry.effectiveDurationSec ?? entry.durationSec ?? 0);
        const rawDur = Number(entry.durationSec || 0);
        const durInfo =
          isInsert && Math.abs(effDur - rawDur) > 0.05
            ? `+${rawDur.toFixed(2)}s → 남은 ${effDur.toFixed(2)}s`
            : `+${rawDur.toFixed(2)}s`;
        const label = isCut
          ? `컷 #${idx + 1} · 원본 ${Number(entry.origStartSec || 0).toFixed(2)}s ~ ${Number(entry.origEndSec || 0).toFixed(2)}s (-${rawDur.toFixed(2)}s)`
          : isClipCut
          ? `클립 컷 #${idx + 1} · ${entry.sourceSlug || "삽입구간"} [${Number(entry.clipStartSec || 0).toFixed(2)}~${Number(entry.clipEndSec || 0).toFixed(2)}s] (-${rawDur.toFixed(2)}s)`
          : isInsert
          ? `삽입 #${idx + 1} · ${entry.sourceSlug || "클립"} [${Number(entry.srcStartSec || 0).toFixed(2)}~${Number(entry.srcEndSec ?? rawDur).toFixed(2)}s] → 원본 ${Number(entry.origAtSec || 0).toFixed(2)}s (${durInfo})`
          : `늘리기 #${idx + 1} · 원본 ${Number(entry.origAtSec || 0).toFixed(2)}s (${durInfo})`;
        const spliceSec = Number(entry.currentSpliceSec || 0);
        return `
          <div class="cut-applied-history-item" data-edit-id="${escapeHtmlAttr(entry.id)}">
            <div class="cut-applied-history-meta">
              <span class="cut-applied-history-main">${icon} ${escapeHtmlAttr(label)}</span>
              <span class="cut-applied-history-sub">현재 영상 위치: ${spliceSec.toFixed(2)}s</span>
            </div>
            <div class="cut-applied-history-actions">
              <button type="button" class="btn-cut-mark btn-edit-history-jump" data-splice-sec="${spliceSec.toFixed(2)}" title="현재 영상에서 이 편집 지점으로 이동합니다">이동</button>
              <button type="button" class="btn-cut-mark btn-edit-history-restore" data-edit-id="${escapeHtmlAttr(entry.id)}" data-splice-sec="${spliceSec.toFixed(2)}" title="다른 편집은 유지하고 이 구간만 원본으로 되돌립니다">이 구간만 복원</button>
            </div>
          </div>
        `;
      })
      .join("");

    listEl.querySelectorAll(".btn-edit-history-jump").forEach((btn) => {
      btn.addEventListener("click", () => {
        const sec = parseFloat(btn.getAttribute("data-splice-sec") || "0");
        if (document.getElementById("demo-video-player") && Number.isFinite(sec)) {
          const doSeek = () => {
            deps.stopRealtimeHoldAndAudio?.();
            deps.setProgrammaticSeek?.(true);
            document.getElementById("demo-video-player").currentTime = Math.max(0, sec);
          };
          if (studioState.currentVideoMode !== "raw") {
            deps.setVideoMode?.("raw");
            document.getElementById("demo-video-player").addEventListener("loadedmetadata", doSeek, { once: true });
          } else {
            doSeek();
          }
        }
      });
    });

    listEl.querySelectorAll(".btn-edit-history-restore").forEach((btn) => {
      btn.addEventListener("click", () => {
        const editId = btn.getAttribute("data-edit-id");
        const sec = parseFloat(btn.getAttribute("data-splice-sec") || "0");
        if (editId) {
          handleRestoreSpecificVideoEdit(editId, sec);
        }
      });
    });
  }

  async function handleRestoreSpecificVideoEdit(editId, resumeHintSec = 0) {
    if (!studioState.selectedScenario || !editId) return;
    const slug = studioState.selectedScenario;
    const wasRenderedMode = studioState.currentVideoMode === "rendered";
    const fastSyncRendered = Boolean(document.getElementById("video-edit-fast-sync-toggle")?.checked ?? true);

    startStudioInlineProgress("video-restore-edit", "1/4 선택 구간 복원 준비 중...");
    deps.stopRealtimeHoldAndAudio?.();
    await deps.releaseVideoFileLock?.();

    let succeeded = false;
    try {
      const res = await fetch(`/api/video-edit/${slug}/restore-edit`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ editId, fastSyncRendered }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "선택 구간 복원 실패");

      handleClearCutRange(true);
      handleClearExtend();
      handleClearInsert();
      const details = applyVideoEditResultAndResumePlayback(
        slug,
        data,
        wasRenderedMode && Boolean(data.renderedVideoUpdated),
        Math.max(0, (Number(resumeHintSec) || 0) - 0.3)
      );
      succeeded = true;
      deps.renderTimelineVisual?.(details);
      deps.renderMomentsStepList?.(details);
      deps.renderNarrationStudio?.(details);
      deps.updateJsonViewer?.("edit");
      deps.fetchScenarios?.();
      if (data.renderInvalidateReason) {
        showAppAlert(`선택 구간이 복원되었습니다.\n\n⚠️ ${data.renderInvalidateReason}`);
      }
    } catch (err) {
      deps.restoreVideoFileLockIfReleased?.();
      showAppAlert(`선택 구간 복원 실패: ${err.message}`);
    } finally {
      deps.restoreVideoFileLockIfReleased?.();
      stopStudioInlineProgress("video-restore-edit", succeeded);
    }
  }

  window.toggleCutEditorBar = toggleCutEditorBar;

  function bindEvents() {
    const btnSetCutIn = document.getElementById("btn-set-cut-in");
    const btnSetCutOut = document.getElementById("btn-set-cut-out");
    const cutInInput = document.getElementById("cut-in-input");
    const cutOutInput = document.getElementById("cut-out-input");
    const btnPreviewCutRange = document.getElementById("btn-preview-cut-range");
    const btnClearCutRange = document.getElementById("btn-clear-cut-range");
    const btnAddCutRange = document.getElementById("btn-add-cut-range");
    const btnClearCutQueue = document.getElementById("btn-clear-cut-queue");
    const btnApplyVideoCut = document.getElementById("btn-apply-video-cut");
    const btnUndoVideoCut = document.getElementById("btn-undo-video-cut");
    const btnRestoreOrigVideo = document.getElementById("btn-restore-orig-video");
    const btnSetExtendAt = document.getElementById("btn-set-extend-at");
    const extendAtInput = document.getElementById("extend-at-input");
    const extendDurationInput = document.getElementById("extend-duration-input");
    const btnClearExtend = document.getElementById("btn-clear-extend");
    const btnApplyVideoExtend = document.getElementById("btn-apply-video-extend");

    if (btnSetCutIn) btnSetCutIn.addEventListener("click", handleSetCutInFromPlayhead);
    if (btnSetCutOut) btnSetCutOut.addEventListener("click", handleSetCutOutFromPlayhead);
    if (cutInInput) cutInInput.addEventListener("input", updateCutSelectionUI);
    if (cutOutInput) cutOutInput.addEventListener("input", updateCutSelectionUI);
    if (btnPreviewCutRange) btnPreviewCutRange.addEventListener("click", handlePreviewCutRange);
    if (btnClearCutRange) btnClearCutRange.addEventListener("click", () => handleClearCutRange(false));
    if (btnAddCutRange) btnAddCutRange.addEventListener("click", handleAddCutRangeToQueue);
    if (btnClearCutQueue) btnClearCutQueue.addEventListener("click", handleClearCutQueue);
    if (btnApplyVideoCut) btnApplyVideoCut.addEventListener("click", handleApplyVideoCut);
    if (btnUndoVideoCut) btnUndoVideoCut.addEventListener("click", () => handleRestoreVideoCut("undo"));
    if (btnRestoreOrigVideo) btnRestoreOrigVideo.addEventListener("click", () => handleRestoreVideoCut("orig"));
    if (btnSetExtendAt) btnSetExtendAt.addEventListener("click", handleSetExtendAtFromPlayhead);
    if (extendAtInput) extendAtInput.addEventListener("input", updateExtendMarkerUI);
    if (extendDurationInput) extendDurationInput.addEventListener("input", updateExtendMarkerUI);
    if (btnClearExtend) btnClearExtend.addEventListener("click", handleClearExtend);
    if (btnApplyVideoExtend) btnApplyVideoExtend.addEventListener("click", handleApplyVideoExtend);
    document.querySelectorAll(".btn-extend-preset").forEach((presetBtn) => {
      presetBtn.addEventListener("click", () => {
        const val = presetBtn.getAttribute("data-extend");
        if (extendDurationInput && val) {
          extendDurationInput.value = Number(val).toFixed(1);
          if (!extendAtInput?.value) {
            handleSetExtendAtFromPlayhead();
          } else {
            updateExtendMarkerUI();
          }
        }
      });
    });
    const btnSetInsertAt = document.getElementById("btn-set-insert-at");
    const insertSourceSelect = document.getElementById("insert-source-select");
    const insertSrcStartInput = document.getElementById("insert-src-start-input");
    const insertSrcEndInput = document.getElementById("insert-src-end-input");
    const insertUseBodyOnlyToggle = document.getElementById("insert-use-body-only-toggle");
    const btnClearInsert = document.getElementById("btn-clear-insert");
    const btnApplyVideoInsert = document.getElementById("btn-apply-video-insert");
    if (btnSetInsertAt) btnSetInsertAt.addEventListener("click", handleSetInsertAtFromPlayhead);
    if (insertSourceSelect) insertSourceSelect.addEventListener("change", handleInsertSourceChange);
    if (insertSrcStartInput) insertSrcStartInput.addEventListener("input", updateInsertPreviewUI);
    if (insertSrcEndInput) insertSrcEndInput.addEventListener("input", updateInsertPreviewUI);
    if (insertUseBodyOnlyToggle) insertUseBodyOnlyToggle.addEventListener("change", updateInsertPreviewUI);
    if (btnClearInsert) btnClearInsert.addEventListener("click", handleClearInsert);
    if (btnApplyVideoInsert) btnApplyVideoInsert.addEventListener("click", handleApplyVideoInsert);
    const btnToggleCutEditor = document.getElementById("btn-toggle-cut-editor");
    if (btnToggleCutEditor) {
      btnToggleCutEditor.addEventListener("click", () => toggleCutEditorBar());
    }
    const btnCloseCutEditor = document.getElementById("btn-close-cut-editor");
    if (btnCloseCutEditor) {
      btnCloseCutEditor.addEventListener("click", () => toggleCutEditorBar(false));
    }
  }

  return {
    toggleCutEditorBar,
    updateCutSelectionUI,
    getNormalizedCutQueueRanges,
    renderCutQueueUI,
    handleAddCutRangeToQueue,
    handleClearCutQueue,
    updateExtendMarkerUI,
    handleSetExtendAtFromPlayhead,
    handleClearExtend,
    applyVideoEditResultAndResumePlayback,
    handleApplyVideoExtend,
    handleSetCutInFromPlayhead,
    handleSetCutOutFromPlayhead,
    handleClearCutRange,
    handlePreviewCutRange,
    getStudioProgressEls,
    formatInlineProgressPct,
    startStudioInlineProgress,
    updateStudioInlineProgress,
    stopStudioInlineProgress,
    handleApplyVideoCut,
    getInsertAvailableDurSec,
    updateInsertPreviewUI,
    handleInsertSourceChange,
    populateInsertSourceSelect,
    handleSetInsertAtFromPlayhead,
    handleClearInsert,
    handleApplyVideoInsert,
    handleRestoreVideoCut,
    renderAppliedVideoEditsUI,
    handleRestoreSpecificVideoEdit,
    bindEvents,
  };
}
