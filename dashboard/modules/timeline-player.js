// Video Player Lock/Mode, Realtime Time-Warp Hold Engine & Playback Sync Controller
import { escapeHtmlAttr } from "./dialogs.js";
import {
  studioState,
  uiIcon,
  formatTimecode,
  isPasswordLikeAction,
  collectKnownPasswords,
  redactPasswordString,
} from "./studio-state.js";
import {
  isMergedScenarioDetails,
  computeTimeRegionsAndSyncCuesJS,
  videoTimeMsToCompTimeMs,
  compTimeMsToVideoTimeMs,
} from "./timeline-adapter.js";

export function createTimelinePlayerController(deps) {
  let cachedTimelineMarkers = [];
  let cachedMomentCards = [];
  let cachedTimelineCueBlocks = [];
  let lastActiveMomentMarkers = [];
  let lastActiveMomentCard = null;
  let lastActiveTimelineCueEl = null;
  let lastActiveCueRowEl = null;
  let lastActiveChapterTabEl = null;

  function getMomentActionChipMeta(type) {
    const t = String(type || "click").toLowerCase();
    if (t === "rightclick") return { label: "우클릭", tone: "click" };
    if (t === "type") return { label: "입력", tone: "type" };
    if (t === "scroll") return { label: "스크롤", tone: "scroll" };
    if (t === "hover") return { label: "호버", tone: "hover" };
    if (t === "select" || t === "selectoption") return { label: "선택", tone: "select" };
    if (t === "drag" || t === "draganddrop") return { label: "드래그", tone: "drag" };
    if (t === "upload") return { label: "업로드", tone: "upload" };
    return { label: "클릭", tone: "click" };
  }

  function layoutZoomedMomentMarkers() {
    const lane = document.getElementById("timeline-track-moments");
    const stage = document.getElementById("timeline-visual-bar");
    if (!lane || !stage) return;
    const markers = Array.from(lane.querySelectorAll(".moment-marker"));
    if (markers.length === 0) return;

    const zoomed = (studioState.timelineZoomLevel || 1) >= 2;
    if (!zoomed) {
      markers.forEach((el) => el.classList.remove("compact-chip"));
      return;
    }

    const stageW = stage.clientWidth || 1;
    const sorted = markers
      .map((el) => ({ el, leftPx: (parseFloat(el.style.left || "0") / 100) * stageW }))
      .sort((a, b) => a.leftPx - b.leftPx);

    let lastExpandedLeftPx = -9999;
    sorted.forEach(({ el, leftPx }) => {
      if (leftPx - lastExpandedLeftPx < 38) {
        el.classList.add("compact-chip");
      } else {
        el.classList.remove("compact-chip");
        lastExpandedLeftPx = leftPx;
      }
    });
  }

  function syncCustomVideoControls(compCurMs = null, compTotalMs = null) {
    const videoEl = document.getElementById("demo-video-player");
    const playIcon = document.getElementById("custom-video-play-icon");
    const timeEl = document.getElementById("custom-video-time");
    const fillEl = document.getElementById("custom-video-scrubber-fill");
    const thumbEl = document.getElementById("custom-video-scrubber-thumb");
    const volIcon = document.getElementById("custom-video-vol-icon");
    const volSlider = document.getElementById("custom-video-volume");
    if (!videoEl) return;

    const isPlaying = !videoEl.paused || studioState.realtimeHoldState.active;
    if (playIcon) {
      playIcon.innerHTML = `<use href="${isPlaying ? "#ico-pause" : "#ico-play"}"></use>`;
    }

    const curMs =
      compCurMs !== null && Number.isFinite(compCurMs)
        ? Math.max(0, compCurMs)
        : (videoEl.currentTime || 0) * 1000;
    const durMs =
      compTotalMs !== null && Number.isFinite(compTotalMs) && compTotalMs > 0
        ? compTotalMs
        : Number.isFinite(videoEl.duration) && videoEl.duration > 0
          ? videoEl.duration * 1000
          : 0;

    if (timeEl) {
      const fmtShort = (ms) => {
        const totalSec = Math.max(0, Math.floor(ms / 1000));
        const m = Math.floor(totalSec / 60);
        const s = totalSec % 60;
        return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
      };
      timeEl.textContent = `${fmtShort(curMs)} / ${fmtShort(durMs)}`;
    }

    const pct = durMs > 0 ? Math.min(100, Math.max(0, (curMs / durMs) * 100)) : 0;
    if (fillEl) fillEl.style.width = `${pct}%`;
    if (thumbEl) thumbEl.style.left = `${pct}%`;

    const isMuted = Boolean(videoEl.muted) || videoEl.volume === 0;
    if (volIcon) {
      volIcon.innerHTML = `<use href="${isMuted ? "#ico-volume-x" : "#ico-volume"}"></use>`;
    }
    if (volSlider && document.activeElement !== volSlider) {
      volSlider.value = isMuted ? "0" : String(videoEl.volume ?? 1);
    }
  }

  function buildMomentPlanStepIndexMap(momentsList, browsePlan) {
    const map = new Map();
    const actions = Array.isArray(browsePlan?.actions) ? browsePlan.actions : [];
    const list = Array.isArray(momentsList) ? momentsList : [];
    let planCursor = 0;

    for (const m of list) {
      if (!m || typeof m !== "object") continue;
      if (Number.isInteger(m.planStepIndex) && m.planStepIndex > 0) {
        map.set(m, m.planStepIndex);
        if (m.planStepIndex - 1 >= planCursor) planCursor = m.planStepIndex;
        continue;
      }
      if (actions.length === 0) continue;
      const cleanDesc = String(m.description || "")
        .replace(/^\[삽입:[^\]]*\]\s*/, "")
        .trim();
      let matchedIdx = -1;
      for (let j = planCursor; j < actions.length; j++) {
        const a = actions[j];
        if (!a) continue;
        if (a.type === m.type && String(a.description || "").trim() === cleanDesc) {
          matchedIdx = j;
          planCursor = j + 1;
          break;
        }
      }
      if (matchedIdx === -1 && cleanDesc) {
        for (let j = 0; j < actions.length; j++) {
          const a = actions[j];
          if (!a) continue;
          if (a.type === m.type && String(a.description || "").trim() === cleanDesc) {
            matchedIdx = j;
            break;
          }
        }
      }
      if (matchedIdx >= 0) {
        map.set(m, matchedIdx + 1);
      }
    }
    return map;
  }

  async function releaseVideoFileLock() {
    if (!document.getElementById("demo-video-player")) return;
    try {
      if (!document.getElementById("demo-video-player").paused) {
        document.getElementById("demo-video-player").pause();
      }
      const prevSrc = document.getElementById("demo-video-player").getAttribute("src") || "";
      if (prevSrc) {
        document.getElementById("demo-video-player").dataset.prevVideoSrc = prevSrc;
        document.getElementById("demo-video-player").removeAttribute("src");
        document.getElementById("demo-video-player").load();
        document.getElementById("demo-video-player").dataset.fileLockReleased = "1";
        await new Promise((r) => setTimeout(r, 80));
      }
    } catch {}
  }

  function restoreVideoFileLockIfReleased() {
    if (!document.getElementById("demo-video-player") || document.getElementById("demo-video-player").dataset.fileLockReleased !== "1") return;
    const prevSrc = document.getElementById("demo-video-player").dataset.prevVideoSrc || "";
    delete document.getElementById("demo-video-player").dataset.fileLockReleased;
    delete document.getElementById("demo-video-player").dataset.prevVideoSrc;
    if (prevSrc) {
      document.getElementById("demo-video-player").src = prevSrc;
      document.getElementById("demo-video-player").load();
    }
  }

  function setVideoMode(mode, details = null, renderInfo = null) {
    if (!studioState.selectedScenario) return;
    const slug = studioState.selectedScenario;
    const d = details || studioState.scenarioDetailsCache[slug] || {};
    const rInfo = renderInfo || studioState.unappliedNarrationState.renderInfo || null;
    if (document.getElementById("demo-video-player")) {
      delete document.getElementById("demo-video-player").dataset.fileLockReleased;
      delete document.getElementById("demo-video-player").dataset.prevVideoSrc;
    }

    studioState.currentVideoMode = mode;

    if (document.getElementById("btn-mode-raw")) document.getElementById("btn-mode-raw").classList.toggle("active", mode === "raw");
    if (document.getElementById("btn-mode-rendered")) document.getElementById("btn-mode-rendered").classList.toggle("active", mode === "rendered");

    deps.updatePlayerStatusAndModeBadges?.(d, rInfo);

    if (mode === "rendered") {
      const hasRendered = rInfo ? rInfo.exists : d.hasRenderedVideo || false;
      if (!hasRendered) {
        document.getElementById("demo-video-player").style.display = "none";
        document.getElementById("video-empty").style.display = "flex";
        document.getElementById("video-empty").querySelector("p").textContent = "최종 렌더링(합성)된 MP4 비디오가 없습니다.";
        document.getElementById("video-empty").querySelector("span").textContent = "[🎞️ 최종 MP4 렌더링] 버튼을 눌러 비디오를 추출하세요.";
        return;
      }

      document.getElementById("video-empty").style.display = "none";
      document.getElementById("demo-video-player").style.display = "block";
      document.getElementById("demo-video-player").src = `/api/rendered-video/${slug}?t=${Date.now()}`;
    } else {
      if (d.hasVideo) {
        document.getElementById("video-empty").style.display = "none";
        document.getElementById("demo-video-player").style.display = "block";
        document.getElementById("demo-video-player").src = `${d.videoUrl || `/api/video/${slug}`}?t=${Date.now()}`;
      } else {
        document.getElementById("video-empty").style.display = "flex";
        document.getElementById("demo-video-player").style.display = "none";
        document.getElementById("demo-video-player").src = "";
      }
    }
    stopRealtimeHoldAndAudio();
    if (document.getElementById("video-speed-select") && document.getElementById("demo-video-player")) {
      document.getElementById("demo-video-player").playbackRate = parseFloat(document.getElementById("video-speed-select").value) || 1.0;
    }
  }

  function stopRealtimeHoldAndAudio(preserveCompletedProgress = false) {
    studioState.realtimeHoldState.active = false;
    studioState.realtimeHoldState.isProgrammaticPause = false;
    studioState.realtimeHoldState.isProgrammaticResume = false;
    studioState.realtimeHoldState.regionIdx = -1;
    if (!preserveCompletedProgress) {
      studioState.realtimeHoldState.completedRegions.clear();
      studioState.realtimeHoldState.playedCueIds.clear();
    } else if (studioState.realtimeHoldState.lastPlayedCueId !== null) {
      studioState.realtimeHoldState.playedCueIds.delete(studioState.realtimeHoldState.lastPlayedCueId);
    }
    studioState.realtimeHoldState.lastPlayedCueId = null;
    if (studioState.activePreviewAudio) {
      try {
        studioState.activePreviewAudio.pause();
      } catch { }
      studioState.activePreviewAudio = null;
    }
    const badgeEl = document.getElementById("live-timewarp-badge");
    if (badgeEl) badgeEl.classList.add("hidden");
    const subEl = document.getElementById("live-subtitle-overlay");
    if (subEl) subEl.classList.add("hidden");
  }

  function syncCompletedHoldRegionsForSeek(rawTimeSec, compTimeMs = null) {
    studioState.realtimeHoldState.completedRegions.clear();
    studioState.realtimeHoldState.playedCueIds.clear();
    studioState.realtimeHoldState.lastPlayedCueId = null;

    const details = studioState.scenarioDetailsCache[studioState.selectedScenario];
    const editPlan = details?.editPlan;
    const narration = details?.narration || editPlan?.narration;
    const regions = editPlan?.timeRegions;
    const fps = Number(editPlan?.fps || 60);
    const rawSec = Number(rawTimeSec || 0);
    if (rawSec <= 0.15 && (compTimeMs === null || compTimeMs <= 220)) {
      return;
    }

    const effectiveCompMs =
      compTimeMs !== null ? Number(compTimeMs) : videoTimeMsToCompTimeMs(rawSec * 1000, editPlan);
    const rawFrame = rawSec * fps;
    const compFrame = (effectiveCompMs / 1000) * fps;

    if (Array.isArray(regions)) {
      regions.forEach((r, idx) => {
        const vSpan = Math.max(0, (r.videoEndFrame || 0) - (r.videoStartFrame || 0));
        const cSpan = Math.max(0, (r.compEndFrame || 0) - (r.compStartFrame || 0));
        if (r.speed < 0.95 && cSpan - vSpan >= 4) {
          if (compTimeMs !== null) {
            if (compFrame > 15 && r.compStartFrame < compFrame - 2) {
              studioState.realtimeHoldState.completedRegions.add(idx);
            }
          } else {
            if (rawFrame > 15 && r.videoStartFrame < rawFrame - 2) {
              studioState.realtimeHoldState.completedRegions.add(idx);
            }
          }
        }
      });
    }

    const cues = narration?.cues || [];
    cues.forEach((c) => {
      if ((c.endMs || 0) <= effectiveCompMs + 180) {
        studioState.realtimeHoldState.playedCueIds.add(c.id);
      }
    });
  }

  function syncScenarioTimelineInMemory(details) {
    if (!details) return;
    const editPlan = details.editPlan;
    const narration = details.narration || editPlan?.narration;
    if (!narration || !Array.isArray(narration.cues) || narration.cues.length === 0) return;

    const fps = Number(editPlan?.fps || 60);
    const rawFrames = Number(editPlan?.rawDurationFrames || editPlan?.totalDurationFrames || 0);
    const momentsDurMs = Number(details.moments?.metadata?.totalDurationMs || details.moments?.totalDurationMs || 0);
    const rawTotalMs =
      momentsDurMs > 0
        ? momentsDurMs
        : rawFrames > 0
          ? Math.round((rawFrames / fps) * 1000)
          : document.getElementById("demo-video-player") && document.getElementById("demo-video-player").duration
            ? Math.round(document.getElementById("demo-video-player").duration * 1000)
            : 15000;

    const bakedIntroDurationMs = narration.introBakedIntoVideo ? Number(narration.bakedIntroDurationMs || 0) : 0;
    const synced = computeTimeRegionsAndSyncCuesJS(
      narration.cues,
      rawTotalMs,
      fps,
      details.moments?.moments || [],
      bakedIntroDurationMs
    );

    narration.cues = synced.cues;
    details.narration = narration;
    if (editPlan) {
      editPlan.rawDurationFrames = synced.rawDurationFrames;
      editPlan.totalDurationFrames = synced.totalDurationFrames;
      editPlan.timeRegions = synced.timeRegions;
      editPlan.narration = narration;
    }
  }

  function startRealtimePreviewLoop() {
    if (studioState.realtimeHoldState.rafId) return;
    const tick = () => {
      updateVideoPlaybackSync();
      if (document.getElementById("demo-video-player") && (!document.getElementById("demo-video-player").paused || studioState.realtimeHoldState.active || studioState.realtimeHoldState.isProgrammaticResume)) {
        studioState.realtimeHoldState.rafId = requestAnimationFrame(tick);
      } else {
        studioState.realtimeHoldState.rafId = null;
      }
    };
    studioState.realtimeHoldState.rafId = requestAnimationFrame(tick);
  }

  function updateVideoPlaybackSync() {
    if (!document.getElementById("demo-video-player")) return;
    const details = studioState.scenarioDetailsCache[studioState.selectedScenario];
    const editPlan = details?.editPlan;
    const narration = details?.narration || editPlan?.narration;
    const fps = Number(editPlan?.fps || 60);
    const userSpeed = parseFloat(document.getElementById("video-speed-select")?.value || "1") || 1.0;

    const rawCurSec = document.getElementById("demo-video-player").currentTime || 0;
    const rawDurSec = document.getElementById("demo-video-player").duration || 0;

    if (studioState.cutPreviewStopRawSec !== null && !document.getElementById("demo-video-player").paused && rawCurSec >= studioState.cutPreviewStopRawSec) {
      studioState.cutPreviewStopRawSec = null;
      document.getElementById("demo-video-player").pause();
    }

    let compCurMs = rawCurSec * 1000;
    let compTotalMs = rawDurSec * 1000;

    const badgeEl = document.getElementById("live-timewarp-badge");
    const subEl = document.getElementById("live-subtitle-overlay");
    const isMergedScenario = isMergedScenarioDetails(details);

    if (
      studioState.currentVideoMode === "raw" &&
      !isMergedScenario &&
      editPlan &&
      Array.isArray(editPlan.timeRegions) &&
      editPlan.timeRegions.length > 0
    ) {
      compTotalMs = ((editPlan.totalDurationFrames || fps * rawDurSec) / fps) * 1000;
      const regions = editPlan.timeRegions;

      if (studioState.realtimeHoldState.active) {
        const nowWallMs = performance.now();
        const deltaWallMs = Math.max(0, nowWallMs - (studioState.realtimeHoldState.lastHoldWallMs || studioState.realtimeHoldState.startWallMs));
        studioState.realtimeHoldState.lastHoldWallMs = nowWallMs;
        studioState.realtimeHoldState.elapsedHoldMs = (studioState.realtimeHoldState.elapsedHoldMs || 0) + deltaWallMs * userSpeed;
        const elapsedSimMs = studioState.realtimeHoldState.elapsedHoldMs;
        if (elapsedSimMs >= studioState.realtimeHoldState.holdDurationMs) {
          // Hold finished! Mark region completed and resume raw video playback without seeking currentTime
          // (Seeking currentTime would fire the async 'seeking' event, interrupting studioState.activePreviewAudio & resetting hold state!)
          if (studioState.realtimeHoldState.regionIdx >= 0) {
            studioState.realtimeHoldState.completedRegions.add(studioState.realtimeHoldState.regionIdx);
          }
          const finishedEndMs = studioState.realtimeHoldState.compStartMs + studioState.realtimeHoldState.holdDurationMs;
          studioState.realtimeHoldState.active = false;
          studioState.realtimeHoldState.isProgrammaticPause = false;
          studioState.realtimeHoldState.regionIdx = -1;
          if (badgeEl) badgeEl.classList.add("hidden");
          document.getElementById("demo-video-player").playbackRate = userSpeed;
          studioState.realtimeHoldState.isProgrammaticResume = true;
          document.getElementById("demo-video-player").play().catch(() => {
            studioState.realtimeHoldState.isProgrammaticResume = false;
          });
          compCurMs = finishedEndMs;
        } else {
          compCurMs = studioState.realtimeHoldState.compStartMs + elapsedSimMs;
          const remainSec = Math.max(0, (studioState.realtimeHoldState.holdDurationMs - elapsedSimMs) / 1000).toFixed(1);
          const totalHoldSec = (studioState.realtimeHoldState.holdDurationMs / 1000).toFixed(1);
          if (badgeEl) {
            badgeEl.classList.remove("hidden");
            badgeEl.textContent = `⏸️ 실시간 구간 늘리기(홀드) 중 (+${totalHoldSec}s · 남은 ${remainSec}s)`;
          }
        }
      } else if (!document.getElementById("demo-video-player").paused) {
        const rawCurFrame = rawCurSec * fps;
        const bakedIntroEndFrame = narration?.introBakedIntoVideo
          ? ((Number(narration.bakedIntroDurationMs || 0) - 50) / 1000) * fps
          : 0;
        // Check if we entered an uncompleted hold region (never pause inside the baked opening slide!)
        let triggeredHold = false;
        for (let rIdx = 0; rIdx < regions.length; rIdx++) {
          const r = regions[rIdx];
          if (bakedIntroEndFrame > 0 && (r.videoStartFrame || 0) < bakedIntroEndFrame) {
            studioState.realtimeHoldState.completedRegions.add(rIdx);
            continue;
          }
          const vSpan = Math.max(0, (r.videoEndFrame || 0) - (r.videoStartFrame || 0));
          const cSpan = Math.max(0, (r.compEndFrame || 0) - (r.compStartFrame || 0));
          const extraHoldFrames = cSpan - vSpan;
          if (r.speed < 0.95 && extraHoldFrames >= 4 && !studioState.realtimeHoldState.completedRegions.has(rIdx)) {
            const triggerWindowTail = vSpan <= 10 ? Math.max(12, Math.round(0.25 * fps)) : 6;
            if (rawCurFrame >= r.videoStartFrame && rawCurFrame <= r.videoEndFrame + triggerWindowTail) {
              const snapToPinpointHold = vSpan <= 10 && (rawCurFrame > r.videoEndFrame || rawCurFrame < r.videoStartFrame + 1);
              const alreadyPlayedRawF = snapToPinpointHold
                ? Math.floor(vSpan / 2)
                : Math.max(0, Math.min(vSpan, rawCurFrame - r.videoStartFrame));
              studioState.realtimeHoldState.completedRegions.add(rIdx);
              studioState.realtimeHoldState.active = true;
              studioState.realtimeHoldState.isProgrammaticPause = true;
              studioState.realtimeHoldState.regionIdx = rIdx;
              studioState.realtimeHoldState.compStartMs = ((r.compStartFrame + alreadyPlayedRawF) / fps) * 1000;
              studioState.realtimeHoldState.holdDurationMs = (extraHoldFrames / fps) * 1000;
              studioState.realtimeHoldState.videoEndFrame = r.videoEndFrame;
              studioState.realtimeHoldState.startWallMs = performance.now();
              studioState.realtimeHoldState.lastHoldWallMs = studioState.realtimeHoldState.startWallMs;
              studioState.realtimeHoldState.elapsedHoldMs = 0;
              if (snapToPinpointHold) {
                const targetPinSec = (r.videoStartFrame + vSpan * 0.5) / fps;
                if (Math.abs(document.getElementById("demo-video-player").currentTime - targetPinSec) >= 0.015) {
                  studioState.realtimeHoldState.isProgrammaticSeek = true;
                  try {
                    document.getElementById("demo-video-player").currentTime = targetPinSec;
                  } catch {
                    studioState.realtimeHoldState.isProgrammaticSeek = false;
                  }
                }
              }
              document.getElementById("demo-video-player").pause();
              compCurMs = studioState.realtimeHoldState.compStartMs;
              triggeredHold = true;
              startRealtimePreviewLoop();
              break;
            }
          }
        }

        if (!triggeredHold) {
          // Check if we are in a shortened (fast-forward) region
          const activeReg = regions.find(
            (r) => rawCurFrame >= r.videoStartFrame && rawCurFrame <= r.videoEndFrame && r.speed >= 0.95
          );
          if (activeReg && activeReg.speed > 1.08) {
            const targetRate = Math.min(4.0, Number((userSpeed * activeReg.speed).toFixed(2)));
            if (Math.abs(document.getElementById("demo-video-player").playbackRate - targetRate) > 0.05) {
              document.getElementById("demo-video-player").playbackRate = targetRate;
            }
            if (badgeEl) {
              badgeEl.classList.remove("hidden");
              badgeEl.textContent = `⚡ 실시간 구간 단축 재생 (${activeReg.speed.toFixed(2)}x)`;
            }
          } else {
            if (Math.abs(document.getElementById("demo-video-player").playbackRate - userSpeed) > 0.05) {
              document.getElementById("demo-video-player").playbackRate = userSpeed;
            }
            if (badgeEl) badgeEl.classList.add("hidden");
          }
          compCurMs = videoTimeMsToCompTimeMs(rawCurSec * 1000, editPlan, studioState.realtimeHoldState.completedRegions);
        }
      } else {
        compCurMs = videoTimeMsToCompTimeMs(rawCurSec * 1000, editPlan, studioState.realtimeHoldState.completedRegions);
        if (badgeEl) badgeEl.classList.add("hidden");
      }

      // Live Subtitle & TTS Audio Preview in Raw Mode
      const cues = narration?.cues || [];
      const speakingCue = cues.find((c, idx) => {
        const nextCueStart = idx < cues.length - 1 ? cues[idx + 1].startMs || Infinity : Infinity;
        const effectiveEnd = Math.min(nextCueStart - 10, (c.endMs || 0) + 100);
        return compCurMs >= (c.startMs || 0) && compCurMs <= effectiveEnd;
      });
      const isPlayingOrHolding = !document.getElementById("demo-video-player").paused || studioState.realtimeHoldState.active;

      // 오프닝 슬라이드가 이미 recording.mp4 영상 자체에 직접 합성되어 있으면 HTML 오버레이를 숨기되,
      // 미합성 상태에서 [미리보기] 버튼을 누른 경우(window.__forcePreviewIntroToc)에는 표시를 허용합니다.
      const tocOverlayEl = document.getElementById("live-intro-toc-overlay");
      if (tocOverlayEl) {
        if (window.__forcePreviewIntroToc && !narration?.introBakedIntoVideo && compCurMs <= 3500) {
          tocOverlayEl.classList.remove("hidden");
        } else {
          tocOverlayEl.classList.add("hidden");
        }
      }

      const safeZoneEl = document.getElementById("video-safe-zone-overlay");
      if (safeZoneEl) {
        safeZoneEl.classList.toggle("hidden", !Boolean(narration?.subtitleStyle?.showSafeZone));
      }

      if (subEl) {
        if (
          narration?.showSubtitles !== false &&
          !isMergedScenario &&
          speakingCue &&
          speakingCue.text
        ) {
          const st = narration?.subtitleStyle || {};
          const vPos = st.verticalPosition === "top" || st.verticalPosition === "middle" ? st.verticalPosition : "bottom";
          const hAlign = st.horizontalAlign === "left" || st.horizontalAlign === "right" ? st.horizontalAlign : "center";
          const rawFs = Math.min(34, Math.max(18, Number(st.fontSize) || 25));
          const previewFs = Math.max(11, Math.min(20, Math.round(rawFs * 0.56)));
          const bgOp = Math.min(1, Math.max(0, st.bgOpacity ?? 0.86));
          const txtCol = /^#[0-9a-fA-F]{6}$/.test(String(st.textColor || "")) ? String(st.textColor) : "#F8FAFC";

          subEl.classList.remove("hidden");
          subEl.textContent = speakingCue.text;
          subEl.style.top = vPos === "top" ? "14px" : vPos === "middle" ? "50%" : "auto";
          subEl.style.bottom = vPos === "bottom" ? "48px" : "auto";
          if (hAlign === "left") {
            subEl.style.left = "4%";
            subEl.style.right = "auto";
            subEl.style.transform = vPos === "middle" ? "translateY(-50%)" : "none";
          } else if (hAlign === "right") {
            subEl.style.left = "auto";
            subEl.style.right = "4%";
            subEl.style.transform = vPos === "middle" ? "translateY(-50%)" : "none";
          } else {
            subEl.style.left = "50%";
            subEl.style.right = "auto";
            subEl.style.transform = vPos === "middle" ? "translate(-50%, -50%)" : "translateX(-50%)";
          }
          subEl.style.textAlign = hAlign;
          subEl.style.fontSize = `${previewFs}px`;
          subEl.style.background = `rgba(15, 23, 42, ${bgOp})`;
          subEl.style.border = bgOp > 0.08 ? "1px solid rgba(148, 163, 184, 0.32)" : "none";
          subEl.style.color = txtCol;
          subEl.style.textShadow = bgOp < 0.35 ? "0 1px 6px rgba(0, 0, 0, 0.92)" : "none";
          subEl.style.maxWidth = "69%";
        } else {
          subEl.classList.add("hidden");
        }
      }

      const isMergedAllAudioInVideo = isMergedScenario && !document.getElementById("demo-video-player").muted;
      const isBakedIntroAudioInVideo = Boolean(
        isMergedAllAudioInVideo ||
        (narration?.introBakedIntoVideo &&
          speakingCue &&
          (speakingCue.id === 1 || speakingCue.isIntro) &&
          !document.getElementById("demo-video-player").muted)
      );

      if (
        isPlayingOrHolding &&
        narration?.enabled !== false &&
        speakingCue &&
        speakingCue.audioFile &&
        !isBakedIntroAudioInVideo
      ) {
        if (
          !studioState.realtimeHoldState.playedCueIds.has(speakingCue.id) &&
          compCurMs < (speakingCue.endMs || 0) - 180
        ) {
          studioState.realtimeHoldState.playedCueIds.add(speakingCue.id);
          studioState.realtimeHoldState.lastPlayedCueId = speakingCue.id;
          if (studioState.activePreviewAudio) {
            try {
              studioState.activePreviewAudio.pause();
            } catch { }
          }
          const audioFileName = speakingCue.audioFile.split("/").pop();
          const url = `/api/narration/audio/${studioState.selectedScenario}/${audioFileName}`;
          studioState.activePreviewAudio = new Audio(url);
          studioState.activePreviewAudio.playbackRate = userSpeed;
          const offsetSec = Math.max(0, (compCurMs - (speakingCue.startMs || 0)) / 1000);
          if (offsetSec > 0.25) {
            studioState.activePreviewAudio.currentTime = offsetSec;
          }
          studioState.activePreviewAudio.play().catch(() => { });
        }
      }
    } else {
      if (badgeEl) badgeEl.classList.add("hidden");
      if (subEl) subEl.classList.add("hidden");
      const safeZoneEl = document.getElementById("video-safe-zone-overlay");
      if (safeZoneEl) {
        safeZoneEl.classList.toggle("hidden", !Boolean(narration?.subtitleStyle?.showSafeZone));
      }
      const tocOverlayEl = document.getElementById("live-intro-toc-overlay");
      if (tocOverlayEl) tocOverlayEl.classList.add("hidden");
    }

    const rawSecForBlur =
      studioState.currentVideoMode === "rendered" && !isMergedScenario && editPlan?.timeRegions?.length
        ? compTimeMsToVideoTimeMs(rawCurSec * 1000, editPlan) / 1000
        : rawCurSec;
    deps.updateLiveVideoBlurOverlay?.(rawSecForBlur, compCurMs);

    const displayCurSec = compCurMs / 1000;
    const displayDurSec = compTotalMs / 1000;

    if (document.getElementById("video-timecode")) {
      if (studioState.currentVideoMode === "raw" && Math.abs(displayDurSec - rawDurSec) >= 0.2 && rawDurSec > 0) {
        document.getElementById("video-timecode").textContent = `${formatTimecode(displayCurSec)} / ${formatTimecode(displayDurSec)} (원본 ${formatTimecode(rawCurSec)})`;
      } else {
        document.getElementById("video-timecode").textContent = `${formatTimecode(displayCurSec)} / ${formatTimecode(displayDurSec)}`;
      }
    }

    const playheadEl = document.getElementById("timeline-playhead");
    if (playheadEl && compTotalMs > 0) {
      const pct = Math.min(100, Math.max(0, (compCurMs / compTotalMs) * 100));
      playheadEl.style.left = `${pct}%`;
      playheadEl.classList.toggle("flip-time-left", pct > 82);
      const playheadTimeEl = document.getElementById("timeline-playhead-time");
      if (playheadTimeEl) {
        playheadTimeEl.textContent = formatTimecode(displayCurSec);
      }
      if ((!document.getElementById("demo-video-player").paused || studioState.realtimeHoldState.active) && studioState.timelineZoomLevel > 1.01) {
        scrollTimelineToCompMs(compCurMs, false);
      }
    }

    // Highlight active moment marker on timeline & moment card in step list (diff-only, zero full-DOM queries)
    if (cachedTimelineMarkers.length > 0) {
      const nextActiveMarkers = [];
      for (let i = 0; i < cachedTimelineMarkers.length; i++) {
        const item = cachedTimelineMarkers[i];
        if (Math.abs(compCurMs - item.compMs) <= 650) {
          nextActiveMarkers.push(item.el);
        }
      }
      for (let i = 0; i < lastActiveMomentMarkers.length; i++) {
        if (!nextActiveMarkers.includes(lastActiveMomentMarkers[i])) {
          lastActiveMomentMarkers[i].classList.remove("active-timeline-moment");
        }
      }
      for (let i = 0; i < nextActiveMarkers.length; i++) {
        if (!lastActiveMomentMarkers.includes(nextActiveMarkers[i])) {
          nextActiveMarkers[i].classList.add("active-timeline-moment");
        }
      }
      lastActiveMomentMarkers = nextActiveMarkers;
    }

    const momentsPane = document.getElementById("subtab-moments");
    if (momentsPane && momentsPane.classList.contains("active") && cachedMomentCards.length > 0) {
      let activeCard = null;
      const useCompTime = studioState.currentVideoMode === "rendered" || isMergedScenario;
      const refMs = useCompTime ? compCurMs : rawCurSec * 1000;
      for (let i = 0; i < cachedMomentCards.length; i++) {
        const item = cachedMomentCards[i];
        const tMs = useCompTime ? item.compMs : item.rawMs;
        if (Math.abs(refMs - tMs) <= 900) {
          activeCard = item.el;
        }
      }
      if (activeCard !== lastActiveMomentCard) {
        if (lastActiveMomentCard && lastActiveMomentCard.isConnected) {
          lastActiveMomentCard.classList.remove("active-moment");
        }
        if (activeCard) {
          activeCard.classList.add("active-moment");
          if (!document.getElementById("demo-video-player").paused || studioState.realtimeHoldState.active) {
            activeCard.scrollIntoView({ behavior: "smooth", block: "nearest" });
          }
        }
        lastActiveMomentCard = activeCard;
      }
    }

    // Highlight active narration block on timeline & active narration cue row in script editor (diff-only)
    if (cachedTimelineCueBlocks.length > 0) {
      let nextTlCue = null;
      for (let i = 0; i < cachedTimelineCueBlocks.length; i++) {
        const b = cachedTimelineCueBlocks[i];
        if (compCurMs >= b.startMs && compCurMs <= b.endMs + 150) {
          nextTlCue = b.el;
          break;
        }
      }
      if (nextTlCue !== lastActiveTimelineCueEl) {
        if (lastActiveTimelineCueEl && lastActiveTimelineCueEl.isConnected) {
          lastActiveTimelineCueEl.classList.remove("active-timeline-cue");
        }
        if (nextTlCue) {
          nextTlCue.classList.add("active-timeline-cue");
        }
        lastActiveTimelineCueEl = nextTlCue;
      }
    }

    const cuesContainer = document.getElementById("narration-cues-container");
    const narrationPane = document.getElementById("subtab-narration");
    if (cuesContainer && narrationPane && narrationPane.classList.contains("active")) {
      const cueChildren = cuesContainer.children;
      let nextCueRow = null;
      for (let i = 0; i < cueChildren.length; i++) {
        const row = cueChildren[i];
        if (!row.classList || !row.classList.contains("narration-cue-row")) continue;
        const startMs = parseFloat(row.dataset.compStartMs || "0");
        const endMs = parseFloat(row.dataset.compEndMs || String(startMs + 2500));
        if (compCurMs >= startMs && compCurMs <= endMs + 150) {
          nextCueRow = row;
          break;
        }
      }
      if (nextCueRow !== lastActiveCueRowEl) {
        if (lastActiveCueRowEl && lastActiveCueRowEl.isConnected) {
          lastActiveCueRowEl.classList.remove("active-cue");
        }
        if (nextCueRow) {
          nextCueRow.classList.add("active-cue");
        }
        lastActiveCueRowEl = nextCueRow;
      }
    }

    // Highlight active merged chapter tab based on current playback time
    const chapterTabsBar = document.getElementById("narration-chapter-tabs-bar");
    if (chapterTabsBar && !chapterTabsBar.classList.contains("hidden")) {
      const chapterTabBtns = chapterTabsBar.querySelectorAll(".narration-chapter-tab");
      if (chapterTabBtns.length > 0) {
        let matchedTab = null;
        for (let i = 0; i < chapterTabBtns.length; i++) {
          const tabBtn = chapterTabBtns[i];
          const chStartMs = parseFloat(tabBtn.dataset.compStartMs ?? tabBtn.dataset.startMs ?? "0");
          const chNextStartMs = parseFloat(tabBtn.dataset.nextCompStartMs ?? "999999999");
          if (compCurMs >= chStartMs - 150 && compCurMs < chNextStartMs - 150) {
            matchedTab = tabBtn;
            break;
          }
        }
        if (!matchedTab && compCurMs < 1000) {
          matchedTab = chapterTabBtns[0];
        }
        if (matchedTab && matchedTab !== lastActiveChapterTabEl) {
          if (lastActiveChapterTabEl && lastActiveChapterTabEl.isConnected) {
            lastActiveChapterTabEl.classList.remove("active");
          }
          matchedTab.classList.add("active");
          lastActiveChapterTabEl = matchedTab;
        }
      }
    }

    syncCustomVideoControls(compCurMs, compTotalMs);
  }

  function renderTimelineRulerTicks(totalMs) {
    if (!document.getElementById("timeline-track-ruler")) return;
    document.getElementById("timeline-track-ruler").innerHTML = "";
    const totalSec = Math.max(0, (totalMs || 0) / 1000);
    if (totalSec <= 0.1) return;

    const visibleSec = totalSec / Math.max(1, studioState.timelineZoomLevel || 1);
    const candidateSteps = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
    const stepSec = candidateSteps.find((s) => visibleSec / s <= 14) || 300;
    const majorMultiple = stepSec < 5 ? stepSec * 5 : stepSec * 2;

    for (let t = 0; t <= totalSec + 0.001; t += stepSec) {
      const roundedT = Number(t.toFixed(1));
      const leftPct = Math.min(99.8, Math.max(0, (roundedT / totalSec) * 100));
      const tick = document.createElement("div");
      const isMajor = roundedT === 0 || Math.abs(roundedT % majorMultiple) < 0.05;
      tick.className = `timeline-ruler-tick${isMajor ? " major" : ""}`;
      tick.style.left = `${leftPct}%`;
      tick.textContent =
        roundedT >= 60 ? formatTimecode(roundedT).replace(/\.0$/, "") : `${roundedT}s`;
      document.getElementById("timeline-track-ruler").appendChild(tick);
    }
  }

  function setTimelineZoom(nextZoom, anchorRatio = null, cursorOffsetX = null) {
    const clamped = Math.min(20, Math.max(1, Number(nextZoom) || 1));
    const rounded = Math.round(clamped * 10) / 10;
    studioState.timelineZoomLevel = rounded;

    if (document.getElementById("timeline-visual-bar")) {
      document.getElementById("timeline-visual-bar").style.width = `${studioState.timelineZoomLevel * 100}%`;
      document.getElementById("timeline-visual-bar").classList.toggle("is-zoomed", studioState.timelineZoomLevel >= 2);
    }
    if (document.getElementById("timeline-zoom-badge")) {
      document.getElementById("timeline-zoom-badge").textContent = `${studioState.timelineZoomLevel % 1 === 0 ? studioState.timelineZoomLevel.toFixed(0) : studioState.timelineZoomLevel.toFixed(1)}x`;
    }
    if (document.querySelectorAll(".btn-timeline-zoom-preset") && document.querySelectorAll(".btn-timeline-zoom-preset").length > 0) {
      document.querySelectorAll(".btn-timeline-zoom-preset").forEach((btn) => {
        const btnZoom = parseFloat(btn.getAttribute("data-zoom") || "1");
        btn.classList.toggle("active", Math.abs(btnZoom - studioState.timelineZoomLevel) < 0.15);
      });
    }

    if (studioState.lastTimelineTotalMs > 0) {
      renderTimelineRulerTicks(studioState.lastTimelineTotalMs);
    }
    layoutZoomedMomentMarkers();

    if (document.getElementById("timeline-scroll-viewport") && document.getElementById("timeline-visual-bar")) {
      if (studioState.timelineZoomLevel <= 1.01) {
        document.getElementById("timeline-scroll-viewport").scrollLeft = 0;
      } else if (anchorRatio !== null && Number.isFinite(anchorRatio)) {
        const targetStageX = anchorRatio * document.getElementById("timeline-scroll-viewport").scrollWidth;
        const offset = Number.isFinite(cursorOffsetX) ? cursorOffsetX : document.getElementById("timeline-scroll-viewport").clientWidth / 2;
        document.getElementById("timeline-scroll-viewport").scrollLeft = Math.max(0, targetStageX - offset);
      } else if (document.getElementById("timeline-playhead")) {
        const playheadPct = parseFloat(document.getElementById("timeline-playhead").style.left || "0") / 100;
        const targetStageX = playheadPct * document.getElementById("timeline-scroll-viewport").scrollWidth;
        document.getElementById("timeline-scroll-viewport").scrollLeft = Math.max(0, targetStageX - document.getElementById("timeline-scroll-viewport").clientWidth / 2);
      }
    }
  }

  function scrollTimelineToCompMs(compMs, center = true) {
    if (!document.getElementById("timeline-scroll-viewport") || !studioState.lastTimelineTotalMs || studioState.timelineZoomLevel <= 1.01) return;
    const ratio = Math.min(1, Math.max(0, (compMs || 0) / studioState.lastTimelineTotalMs));
    const targetX = ratio * document.getElementById("timeline-scroll-viewport").scrollWidth;
    const viewW = document.getElementById("timeline-scroll-viewport").clientWidth || 1;
    const curLeft = document.getElementById("timeline-scroll-viewport").scrollLeft;

    if (center) {
      document.getElementById("timeline-scroll-viewport").scrollTo({
        left: Math.max(0, targetX - viewW / 2),
        behavior: "smooth",
      });
    } else if (targetX < curLeft + 24 || targetX > curLeft + viewW - 36) {
      document.getElementById("timeline-scroll-viewport").scrollLeft = Math.max(0, targetX - viewW * 0.25);
    }
  }

  function jumpFromTimelineToNarrationCue(cueIdx, cue, details) {
    const isMergedScenario = isMergedScenarioDetails(details);
    const compStartMs = Number(cue?.startMs || 0);
    const rawStartMs = Number(cue?.videoStartMs ?? compStartMs);

    // 1) Seek video player to the cue start time
    if (document.getElementById("demo-video-player") && document.getElementById("demo-video-player").duration) {
      stopRealtimeHoldAndAudio();
      const targetSec =
        studioState.currentVideoMode === "rendered" || isMergedScenario ? compStartMs / 1000 : rawStartMs / 1000;
      if (studioState.currentVideoMode === "raw" && !isMergedScenario) {
        syncCompletedHoldRegionsForSeek(rawStartMs / 1000, Math.max(0, compStartMs - 150));
      }
      studioState.realtimeHoldState.isProgrammaticSeek = true;
      document.getElementById("demo-video-player").currentTime = Math.max(0, Math.min(targetSec, (document.getElementById("demo-video-player").duration || targetSec) - 0.05));
      updateVideoPlaybackSync();
    }

    // 2) Switch bottom Studio Sub-Tab to "🎙️ AI 나레이션 대본 & 음성 합성 (TTS)"
    const narTabBtn = document.querySelector('.studio-subtab-btn[data-subtab="subtab-narration"]');
    if (narTabBtn && !narTabBtn.classList.contains("active")) {
      narTabBtn.click();
    }

    // 3) Highlight timeline block & scroll/flash/focus corresponding narration cue row
    if (document.getElementById("timeline-track-narration")) {
      document.getElementById("timeline-track-narration").querySelectorAll(".narration-segment-block").forEach((b) => {
        b.classList.toggle("active-timeline-cue", Number(b.dataset.cueIdx) === cueIdx);
      });
    }

    const cueContainer = document.getElementById("narration-cues-container");
    if (cueContainer) {
      const targetRow = cueContainer.querySelector(`.narration-cue-row[data-orig-idx="${cueIdx}"]`);
      if (targetRow) {
        cueContainer.querySelectorAll(".narration-cue-row").forEach((r) => r.classList.toggle("active-cue", r === targetRow));
        targetRow.scrollIntoView({ behavior: "smooth", block: "center" });
        targetRow.classList.remove("cue-flash-highlight");
        void targetRow.offsetWidth;
        targetRow.classList.add("cue-flash-highlight");
        const textInput = targetRow.querySelector(".cue-text-input");
        if (textInput) {
          try {
            textInput.focus({ preventScroll: true });
          } catch {
            textInput.focus();
          }
        }
      }
    }
  }

  function renderTimelineVisual(details) {
    if (!document.getElementById("timeline-visual-bar")) return;
    if (document.getElementById("timeline-track-ruler")) document.getElementById("timeline-track-ruler").innerHTML = "";
    if (document.getElementById("timeline-track-zoom")) document.getElementById("timeline-track-zoom").innerHTML = "";
    if (document.getElementById("timeline-track-moments")) document.getElementById("timeline-track-moments").innerHTML = "";
    if (document.getElementById("timeline-track-narration")) document.getElementById("timeline-track-narration").innerHTML = "";
    const resetPlayheadEl = document.getElementById("timeline-playhead");
    if (resetPlayheadEl) {
      resetPlayheadEl.style.left = "0%";
      resetPlayheadEl.classList.remove("flip-time-left");
    }
    const resetPlayheadTimeEl = document.getElementById("timeline-playhead-time");
    if (resetPlayheadTimeEl) {
      resetPlayheadTimeEl.textContent = "00:00.0";
    }

    syncScenarioTimelineInMemory(details);

    const editPlan = details?.editPlan;
    const moments = details?.moments;
    const narration = details?.narration || editPlan?.narration || null;

    if (!editPlan || !editPlan.totalDurationFrames) {
      studioState.lastTimelineTotalMs = 0;
      if (document.getElementById("timeline-stats")) document.getElementById("timeline-stats").textContent = "녹화 후 타임라인 생성됨";
      return;
    }

    const totalFrames = editPlan.totalDurationFrames;
    const rawFrames = editPlan.rawDurationFrames || totalFrames;
    const fps = editPlan.fps || 60;
    const totalMs = (totalFrames / fps) * 1000;
    studioState.lastTimelineTotalMs = totalMs;
    const deltaSec = (totalFrames - rawFrames) / fps;

    const segments = editPlan.segments || [];
    const timeRegions = editPlan.timeRegions || [];
    const allMoments = moments?.moments || [];
    const interactiveMoments = allMoments.filter((m) => m.type !== "wait" && m.type !== "navigate");
    const cues = narration?.cues || [];

    if (document.getElementById("timeline-stats")) {
      const stretchNote =
        Math.abs(deltaSec) >= 0.1
          ? ` · 원본 ${(rawFrames / fps).toFixed(1)}s ➔ 싱크 ${(totalFrames / fps).toFixed(1)}s (${deltaSec > 0 ? `+${deltaSec.toFixed(1)}s 연장` : `${deltaSec.toFixed(1)}s 단축`
          })`
          : ` (${(totalFrames / fps).toFixed(1)}s)`;
      document.getElementById("timeline-stats").textContent = `줌 ${segments.length}구간 · 동작 ${interactiveMoments.length}회 · 나레이션 ${cues.length}구간${stretchNote}`;
    }

    // Apply current zoom width and draw Lane 1: Time Ruler Ticks
    document.getElementById("timeline-visual-bar").style.width = `${studioState.timelineZoomLevel * 100}%`;
    document.getElementById("timeline-visual-bar").classList.toggle("is-zoomed", studioState.timelineZoomLevel >= 2);
    renderTimelineRulerTicks(totalMs);

    const zoomLaneTarget = document.getElementById("timeline-track-zoom") || document.getElementById("timeline-visual-bar");
    const momentsLaneTarget = document.getElementById("timeline-track-moments") || document.getElementById("timeline-visual-bar");
    const narrationLaneTarget = document.getElementById("timeline-track-narration") || document.getElementById("timeline-visual-bar");

    // Lane 2-A) Draw Zoom Segments (mapped onto unified composition timeline)
    segments.forEach((seg) => {
      const compStartMs = videoTimeMsToCompTimeMs((seg.startFrame / fps) * 1000, editPlan);
      const compEndMs = videoTimeMsToCompTimeMs((seg.endFrame / fps) * 1000, editPlan);
      const leftPercent = Math.min(99.5, Math.max(0, (compStartMs / totalMs) * 100));
      const widthPercent = Math.max(0.6, ((compEndMs - compStartMs) / totalMs) * 100);

      const block = document.createElement("div");
      block.className = "segment-block";
      block.style.left = `${leftPercent}%`;
      block.style.width = `${Math.min(100 - leftPercent, widthPercent)}%`;
      block.title = `[줌 ${seg.zoom}x] ${seg.description || "확대 구간"} (${(compStartMs / 1000).toFixed(1)}s ~ ${(
        compEndMs / 1000
      ).toFixed(1)}s)`;
      block.innerHTML = `<span class="segment-block-label">${uiIcon("search", "xs")}<span>${seg.zoom}x</span></span>`;
      zoomLaneTarget.appendChild(block);
    });

    // Lane 2-B) Draw Hold / Time-Stretch Regions on Zoom/Hold lane
    timeRegions.forEach((reg) => {
      const cSpanF = (reg.compEndFrame || 0) - (reg.compStartFrame || 0);
      if (cSpanF < 6) return;
      if (reg.speed < 0.95 || reg.speed > 1.15) {
        const startMs = (reg.compStartFrame / fps) * 1000;
        const endMs = (reg.compEndFrame / fps) * 1000;
        const leftPercent = Math.min(99.5, Math.max(0, (startMs / totalMs) * 100));
        const widthPercent = Math.max(0.5, ((endMs - startMs) / totalMs) * 100);

        const hBlock = document.createElement("div");
        hBlock.className = "hold-segment-block";
        hBlock.style.left = `${leftPercent}%`;
        hBlock.style.width = `${Math.min(100 - leftPercent, widthPercent)}%`;
        const durSec = ((endMs - startMs) / 1000).toFixed(1);
        hBlock.title =
          reg.speed < 0.95
            ? `⏸️ [구간 늘리기(홀드) +${durSec}s] 대본 #${reg.cueId || ""} 싱크 맞춤 구간 (${(startMs / 1000).toFixed(1)}s ~ ${(endMs / 1000).toFixed(1)}s)`
            : `⚡ [구간 단축 ${reg.speed.toFixed(2)}x] 대본 #${reg.cueId || ""} (${(startMs / 1000).toFixed(1)}s ~ ${(endMs / 1000).toFixed(1)}s)`;
        zoomLaneTarget.appendChild(hBlock);
      }
    });

    // Lane 2-C) Draw Loading Wait Spans & AI Self-Healing Spans (distinctly colored for manual cut reference)
    const renderTimelineSpanBlocks = (spans, cssClass, labelText, kindTitle) => {
      (spans || []).forEach((sp) => {
        const rawS = Number(sp.startMs || 0);
        const rawE = Number(sp.endMs || 0);
        if (rawE <= rawS) return;
        const compStartMs = videoTimeMsToCompTimeMs(rawS, editPlan);
        const compEndMs = videoTimeMsToCompTimeMs(rawE, editPlan);
        const leftPercent = Math.min(99.5, Math.max(0, (compStartMs / totalMs) * 100));
        const widthPercent = Math.max(0.5, ((compEndMs - compStartMs) / totalMs) * 100);
        const durSec = ((rawE - rawS) / 1000).toFixed(1);

        const sBlock = document.createElement("div");
        sBlock.className = cssClass;
        sBlock.style.left = `${leftPercent}%`;
        sBlock.style.width = `${Math.min(100 - leftPercent, widthPercent)}%`;
        sBlock.title = `${kindTitle} (+${durSec}s) · ${sp.reason || "대기/복구"} (원본 ${(rawS / 1000).toFixed(1)}s ~ ${(rawE / 1000).toFixed(1)}s) — 클릭 시 해당 시점으로 이동`;
        sBlock.innerHTML = `<span class="span-block-label">${labelText} ${durSec}s</span>`;
        sBlock.addEventListener("click", (e) => {
          e.stopPropagation();
          if (document.getElementById("demo-video-player") && document.getElementById("demo-video-player").duration) {
            stopRealtimeHoldAndAudio();
            const rawSec = rawS / 1000;
            if (studioState.currentVideoMode === "raw" && !isMergedScenario) {
              syncCompletedHoldRegionsForSeek(rawSec, compStartMs);
            }
            studioState.realtimeHoldState.isProgrammaticSeek = true;
            document.getElementById("demo-video-player").currentTime = studioState.currentVideoMode === "rendered" || isMergedScenario ? compStartMs / 1000 : rawSec;
          }
        });
        zoomLaneTarget.appendChild(sBlock);
      });
    };
    renderTimelineSpanBlocks(moments?.loadingSpans, "loading-span-block", "⏳", "⏳ [대기 구간]");
    renderTimelineSpanBlocks(moments?.selfHealSpans, "selfheal-span-block", "🤖", "🤖 [AI 자가 복구]");

    // Lane 3) Draw Interactive Action / Click Moment Markers
    const isMergedScenario = isMergedScenarioDetails(details);
    const markerPlanStepMap = buildMomentPlanStepIndexMap(allMoments, details?.browsePlan);
    const markerKnownPwds = collectKnownPasswords(details);
    interactiveMoments.forEach((m, i) => {
      const compMomentMs = videoTimeMsToCompTimeMs(m.timestamp || 0, editPlan);
      const leftPercent = Math.min(99.6, Math.max(0.2, (compMomentMs / totalMs) * 100));
      const marker = document.createElement("div");
      const chipMeta = getMomentActionChipMeta(m.type);
      marker.className = "moment-marker";
      marker.dataset.actionTone = chipMeta.tone;
      marker.dataset.momentIdx = String(i);
      if (m.id !== undefined && m.id !== null) {
        marker.dataset.momentId = String(m.id);
      }
      marker.dataset.compMs = String(Math.round(compMomentMs));
      marker.style.left = `${leftPercent}%`;
      const displayStepNum = markerPlanStepMap.get(m) ?? (i + 1);
      const safeMarkerDesc = redactPasswordString(m.description || "", markerKnownPwds, isPasswordLikeAction(m));
      marker.innerHTML = `<span class="moment-marker-label">${chipMeta.label}</span>`;
      marker.title = `[#${displayStepNum} ${(m.type || "click").toUpperCase()}] ${safeMarkerDesc} (싱크 ${(
        compMomentMs / 1000
      ).toFixed(1)}s / 원본 ${((m.timestamp || 0) / 1000).toFixed(1)}s) — 클릭 시 해당 동작으로 이동`;

      marker.addEventListener("click", (e) => {
        e.stopPropagation();
        if (document.getElementById("demo-video-player") && document.getElementById("demo-video-player").duration) {
          stopRealtimeHoldAndAudio();
          const rawSec = (m.timestamp || 0) / 1000;
          if (studioState.currentVideoMode === "raw" && !isMergedScenario) {
            syncCompletedHoldRegionsForSeek(rawSec, compMomentMs);
          }
          studioState.realtimeHoldState.isProgrammaticSeek = true;
          document.getElementById("demo-video-player").currentTime =
            studioState.currentVideoMode === "rendered" || isMergedScenario ? compMomentMs / 1000 : rawSec;
          studioState.realtimeHoldState.isProgrammaticResume = true;
          document.getElementById("demo-video-player").play().catch(() => {
            studioState.realtimeHoldState.isProgrammaticResume = false;
          });
        }
        if (document.getElementById("moments-step-list")) {
          const targetCard =
            (m.id !== undefined && m.id !== null
              ? document.getElementById("moments-step-list").querySelector(`.moment-step-card[data-moment-id="${m.id}"]`)
              : null) || document.getElementById("moments-step-list").querySelectorAll(".moment-step-card")[i];
          if (targetCard) {
            targetCard.scrollIntoView({ behavior: "smooth", block: "center" });
          }
        }
      });

      momentsLaneTarget.appendChild(marker);
    });

    cachedTimelineMarkers = Array.from(momentsLaneTarget.querySelectorAll(".moment-marker[data-comp-ms]")).map((el) => ({
      el,
      compMs: parseFloat(el.dataset.compMs || "0"),
    }));
    lastActiveMomentMarkers = [];
    lastActiveTimelineCueEl = null;

    // Lane 4) Draw Narration TTS Segments (click to jump directly to script row)
    cues.forEach((cue, idx) => {
      const startMs = cue.startMs || 0;
      const endMs = cue.endMs || startMs + 2000;
      const leftPercent = Math.min(99.2, Math.max(0, (startMs / totalMs) * 100));
      const widthPercent = Math.max(0.6, ((endMs - startMs) / totalMs) * 100);

      const nBlock = document.createElement("div");
      nBlock.className = "narration-segment-block";
      nBlock.dataset.cueIdx = String(idx);
      nBlock.dataset.compStartMs = String(startMs);
      nBlock.dataset.compEndMs = String(endMs);
      nBlock.style.left = `${leftPercent}%`;
      nBlock.style.width = `${Math.min(100 - leftPercent, widthPercent)}%`;
      const deltaLabel =
        (cue.effectiveDeltaMs || 0) >= 100
          ? ` [구간 +${((cue.effectiveDeltaMs || 0) / 1000).toFixed(1)}s 연장]`
          : (cue.effectiveDeltaMs || 0) <= -100
            ? ` [구간 ${((cue.effectiveDeltaMs || 0) / 1000).toFixed(1)}s 단축]`
            : "";
      nBlock.title = `🎙️ [대본 #${idx + 1}] "${cue.text || ""}" (${(startMs / 1000).toFixed(1)}s ~ ${(
        endMs / 1000
      ).toFixed(1)}s)${deltaLabel}\n👉 클릭 시 해당 시점 이동 및 하단 대본 줄로 점프`;
      const cleanText = String(cue.text || "").trim();
      nBlock.innerHTML = `<span class="narration-block-label">#${idx + 1} ${escapeHtmlAttr(cleanText)}</span>`;

      nBlock.addEventListener("click", (e) => {
        e.stopPropagation();
        jumpFromTimelineToNarrationCue(idx, cue, details);
      });

      narrationLaneTarget.appendChild(nBlock);
    });

    cachedTimelineCueBlocks = Array.from(narrationLaneTarget.querySelectorAll(".narration-segment-block")).map((el) => {
      const startMs = parseFloat(el.dataset.compStartMs || "0");
      return {
        el,
        startMs,
        endMs: parseFloat(el.dataset.compEndMs || String(startMs + 2500)),
      };
    });
    lastActiveTimelineCueEl = null;

    if (document.getElementById("demo-video-player") && (document.getElementById("demo-video-player").currentTime > 0 || studioState.realtimeHoldState.active)) {
      updateVideoPlaybackSync();
    }
    requestAnimationFrame(layoutZoomedMomentMarkers);
    deps.updateCutSelectionUI?.();
    deps.updateExtendMarkerUI?.();
  }

  function renderMomentsStepList(details) {
    if (!document.getElementById("moments-step-list")) return;

    const rawMoments = details?.moments?.moments || [];
    const interactiveMoments = rawMoments.filter((m) => m.type !== "wait");
    const momentPlanStepMap = buildMomentPlanStepIndexMap(rawMoments, details?.browsePlan);
    const knownPwds = collectKnownPasswords(details);
    const editSegments = details?.editPlan?.segments || [];
    const fps = details?.editPlan?.fps || 60;
    const isMergedScenario = isMergedScenarioDetails(details);

    if (interactiveMoments.length > 0) {
      const momentsCountEl = document.getElementById("subtab-moments-count");
      if (momentsCountEl) {
        momentsCountEl.textContent = `${interactiveMoments.length}`;
        momentsCountEl.title = `${interactiveMoments.length}단계 동작 모멘트`;
      }
      document.getElementById("moments-step-list").innerHTML = "";

      interactiveMoments.forEach((m, idx) => {
        const rawSec = ((m.timestamp || 0) / 1000).toFixed(1);
        const compMs = videoTimeMsToCompTimeMs(m.timestamp || 0, details?.editPlan);
        const compSec = (compMs / 1000).toFixed(1);
        const timeSecLabel = Math.abs(compMs - (m.timestamp || 0)) >= 150 ? `${compSec}s` : `${rawSec}s`;
        const frame = Math.round(((m.timestamp || 0) / 1000) * fps);
        const activeZoomSeg = editSegments.find((s) => frame >= s.startFrame && frame <= s.endFrame && s.zoom > 1.05);
        const zoomBadgeHtml = activeZoomSeg
          ? `<span class="moment-zoom-pill" title="카메라 줌 ${activeZoomSeg.zoom}x 적용"><svg class="ui-icon-xs"><use href="#ico-search"></use></svg><span>${activeZoomSeg.zoom}x 줌</span></span>`
          : "";
        const coordsLabel = m.x && m.y ? `(${Math.round(m.x)}, ${Math.round(m.y)})` : "";
        const typeLower = String(m.type || "click").toLowerCase();
        const typeUpper = typeLower.toUpperCase();
        const displayStepNum = momentPlanStepMap.get(m) ?? (idx + 1);
        const safeDesc = redactPasswordString(m.description || "", knownPwds, isPasswordLikeAction(m));

        const card = document.createElement("div");
        card.className = "moment-step-card";
        if (m.id !== undefined && m.id !== null) {
          card.dataset.momentId = String(m.id);
        }
        card.dataset.timestampMs = m.timestamp || 0;
        card.dataset.compTimestampMs = Math.round(compMs);
        card.dataset.hasZoom = activeZoomSeg ? "true" : "false";
        card.dataset.searchText = `${displayStepNum} ${idx + 1} ${typeLower} ${safeDesc} ${m.selector || ""}`.toLowerCase();
        card.innerHTML = `
          <span class="moment-step-time" title="싱크 시점 ${compSec}s (원본 ${rawSec}s)">${timeSecLabel}</span>
          <div class="moment-step-info">
            <div class="moment-step-title" title="${escapeHtmlAttr(safeDesc || typeUpper)}">
              <span class="moment-step-index">#${displayStepNum}</span>
              <span class="moment-type-badge type-${escapeHtmlAttr(typeLower)}">${escapeHtmlAttr(typeUpper)}</span>
              <span class="moment-step-desc">${escapeHtmlAttr(safeDesc || "동작 수행")}</span>
            </div>
            <div class="moment-step-sub">
              ${zoomBadgeHtml}
              <span class="moment-step-sub-text">${escapeHtmlAttr([coordsLabel, m.selector || ""].filter(Boolean).join(" · "))}</span>
            </div>
          </div>
        `;

        card.addEventListener("click", () => {
          if (document.getElementById("demo-video-player") && document.getElementById("demo-video-player").duration) {
            stopRealtimeHoldAndAudio();
            const targetRawSec = (m.timestamp || 0) / 1000;
            if (studioState.currentVideoMode === "raw" && !isMergedScenario) {
              syncCompletedHoldRegionsForSeek(targetRawSec, compMs);
            }
            studioState.realtimeHoldState.isProgrammaticSeek = true;
            document.getElementById("demo-video-player").currentTime =
              studioState.currentVideoMode === "rendered" || isMergedScenario ? compMs / 1000 : targetRawSec;
            studioState.realtimeHoldState.isProgrammaticResume = true;
            document.getElementById("demo-video-player").play().catch(() => {
              studioState.realtimeHoldState.isProgrammaticResume = false;
            });
          }
        });

        document.getElementById("moments-step-list").appendChild(card);
      });
      cachedMomentCards = Array.from(document.getElementById("moments-step-list").querySelectorAll(".moment-step-card[data-timestamp-ms]")).map((el) => ({
        el,
        rawMs: parseFloat(el.dataset.timestampMs || "0"),
        compMs: parseFloat(el.dataset.compTimestampMs || el.dataset.timestampMs || "0"),
      }));
      lastActiveMomentCard = null;
      if (typeof window.applyMomentsStepFilter === "function") {
        window.applyMomentsStepFilter();
      }
      return;
    }

    cachedMomentCards = [];
    lastActiveMomentCard = null;

    // Fallback: if not recorded yet, show planned steps from browsePlan
    const plannedActions = (details?.browsePlan?.actions || [])
      .map((act, origIdx) => ({ act, planIdx: origIdx + 1 }))
      .filter(({ act }) => act.type !== "wait");
    const momentsCountEl = document.getElementById("subtab-moments-count");
    if (momentsCountEl) {
      momentsCountEl.textContent = `${plannedActions.length}`;
      momentsCountEl.title = `${plannedActions.length}단계 (녹화 전)`;
    }
    if (plannedActions.length === 0) {
      document.getElementById("moments-step-list").innerHTML = `<div class="studio-empty-box">등록된 동작 모멘트가 없습니다.</div>`;
      return;
    }

    document.getElementById("moments-step-list").innerHTML = "";
    plannedActions.forEach(({ act, planIdx }) => {
      const typeLower = String(act.type || "click").toLowerCase();
      const typeUpper = typeLower.toUpperCase();
      const safeDesc = redactPasswordString(act.description || "", knownPwds, isPasswordLikeAction(act));
      const card = document.createElement("div");
      card.className = "moment-step-card";
      card.dataset.hasZoom = "false";
      card.dataset.searchText = `${planIdx} ${typeLower} ${safeDesc} ${act.selector || act.sourceSelector || ""}`.toLowerCase();
      card.innerHTML = `
        <span class="moment-step-time">#${planIdx}</span>
        <div class="moment-step-info">
          <div class="moment-step-title" title="${escapeHtmlAttr(safeDesc || typeUpper)}">
            <span class="moment-type-badge type-${escapeHtmlAttr(typeLower)}">${escapeHtmlAttr(typeUpper)}</span>
            <span class="moment-step-desc">${escapeHtmlAttr(safeDesc || "계획된 동작")}</span>
          </div>
          <div class="moment-step-sub">
            <span class="moment-step-sub-text">${escapeHtmlAttr(act.selector || act.sourceSelector || "셀렉터 자동 탐색")}</span>
          </div>
        </div>
      `;
      document.getElementById("moments-step-list").appendChild(card);
    });
    if (typeof window.applyMomentsStepFilter === "function") {
      window.applyMomentsStepFilter();
    }
  }

  window.releaseVideoFileLock = releaseVideoFileLock;
  window.restoreVideoFileLockIfReleased = restoreVideoFileLockIfReleased;

  function bindEvents() {
    if (document.getElementById("btn-timeline-zoom-in")) {
      document.getElementById("btn-timeline-zoom-in").addEventListener("click", () => {
        const next = studioState.timelineZoomLevel < 2 ? studioState.timelineZoomLevel + 0.5 : Math.round(studioState.timelineZoomLevel * 1.4 * 2) / 2;
        setTimelineZoom(next);
      });
    }
    if (document.getElementById("btn-timeline-zoom-out")) {
      document.getElementById("btn-timeline-zoom-out").addEventListener("click", () => {
        const next = studioState.timelineZoomLevel <= 2 ? studioState.timelineZoomLevel - 0.5 : Math.round((studioState.timelineZoomLevel / 1.4) * 2) / 2;
        setTimelineZoom(next);
      });
    }
    if (document.querySelectorAll(".btn-timeline-zoom-preset") && document.querySelectorAll(".btn-timeline-zoom-preset").length > 0) {
      document.querySelectorAll(".btn-timeline-zoom-preset").forEach((btn) => {
        btn.addEventListener("click", () => {
          const z = parseFloat(btn.getAttribute("data-zoom") || "1");
          setTimelineZoom(z);
        });
      });
    }

    if (document.getElementById("timeline-bar-wrapper") && document.getElementById("demo-video-player")) {
      const getStageRect = () => (document.getElementById("timeline-visual-bar") || document.getElementById("timeline-bar-wrapper")).getBoundingClientRect();

      const clientXToRawSec = (clientX) => {
        const rect = getStageRect();
        const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / Math.max(1, rect.width)));
        const details = studioState.scenarioDetailsCache[studioState.selectedScenario];
        const editPlan = details?.editPlan;
        const isMergedScenario = isMergedScenarioDetails(details);
        if (!isMergedScenario && editPlan?.totalDurationFrames) {
          const fps = Number(editPlan.fps || 60);
          const compTotalMs = (editPlan.totalDurationFrames / fps) * 1000;
          const targetCompMs =
            studioState.currentVideoMode === "rendered" && document.getElementById("demo-video-player").duration
              ? ratio * (document.getElementById("demo-video-player").duration * 1000)
              : ratio * compTotalMs;
          const targetRawMs = compTimeMsToVideoTimeMs(targetCompMs, editPlan);
          const rawTotalCap =
            editPlan.rawDurationFrames > 0 ? editPlan.rawDurationFrames / fps : document.getElementById("demo-video-player").duration || 0;
          return Math.min(rawTotalCap || Math.max(0, targetRawMs / 1000), Math.max(0, targetRawMs / 1000));
        }
        return ratio * (document.getElementById("demo-video-player").duration || 0);
      };

      const wheelTarget = document.getElementById("timeline-scroll-viewport") || document.getElementById("timeline-bar-wrapper");
      wheelTarget.addEventListener(
        "wheel",
        (e) => {
          if (e.ctrlKey || e.metaKey) {
            e.preventDefault();
            const vpRect = wheelTarget.getBoundingClientRect();
            const cursorOffsetX = Math.max(0, Math.min(vpRect.width, e.clientX - vpRect.left));
            const anchorRatio = (wheelTarget.scrollLeft + cursorOffsetX) / Math.max(1, wheelTarget.scrollWidth);
            const factor = e.deltaY < 0 ? 1.25 : 0.8;
            setTimelineZoom(studioState.timelineZoomLevel * factor, anchorRatio, cursorOffsetX);
          }
        },
        { passive: false }
      );

      let scrubState = null;
      let justScrubbed = false;

      const seekTimelineByClientX = (clientX) => {
        const videoEl = document.getElementById("demo-video-player");
        if (!videoEl || !videoEl.duration) return;
        const rect = getStageRect();
        const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / Math.max(1, rect.width)));
        const details = studioState.scenarioDetailsCache[studioState.selectedScenario];
        const editPlan = details?.editPlan;
        const isMergedScenario = isMergedScenarioDetails(details);
        let targetCompMs = ratio * (videoEl.duration * 1000);
        if (studioState.currentVideoMode === "raw" && !isMergedScenario && editPlan?.totalDurationFrames) {
          const fps = Number(editPlan.fps || 60);
          const compTotalMs = (editPlan.totalDurationFrames / fps) * 1000;
          targetCompMs = ratio * compTotalMs;
          const targetRawMs = compTimeMsToVideoTimeMs(targetCompMs, editPlan);
          const targetRawSec = Math.min(videoEl.duration, Math.max(0, targetRawMs / 1000));
          syncCompletedHoldRegionsForSeek(targetRawSec, targetCompMs);
          studioState.realtimeHoldState.isProgrammaticSeek = true;
          videoEl.currentTime = targetRawSec;
        } else {
          studioState.realtimeHoldState.isProgrammaticSeek = true;
          videoEl.currentTime = ratio * videoEl.duration;
        }
        const playheadEl = document.getElementById("timeline-playhead");
        if (playheadEl) {
          const pct = ratio * 100;
          playheadEl.style.left = `${pct}%`;
          playheadEl.classList.toggle("flip-time-left", pct > 82);
        }
        const playheadTimeEl = document.getElementById("timeline-playhead-time");
        if (playheadTimeEl) {
          playheadTimeEl.textContent = formatTimecode(targetCompMs / 1000);
        }
        if (studioState.timelineZoomLevel > 1.01) {
          scrollTimelineToCompMs(targetCompMs, false);
        }
      };

      document.getElementById("timeline-bar-wrapper").addEventListener("mousedown", (e) => {
        if (e.target && e.target.closest && e.target.closest(".timeline-track-labels")) return;
        const videoEl = document.getElementById("demo-video-player");
        if (!videoEl || !videoEl.duration) return;
        if (e.shiftKey) {
          e.preventDefault();
          const startRawSec = clientXToRawSec(e.clientX);
          studioState.timelineDragCutState = { startRawSec, moved: false };
          return;
        }
        const isPlayheadOrRuler =
          e.button === 0 &&
          e.target &&
          e.target.closest &&
          Boolean(e.target.closest("#timeline-playhead-handle, #timeline-track-ruler, .timeline-playhead"));
        if (!isPlayheadOrRuler) return;
        e.preventDefault();
        const wasPlaying = !videoEl.paused || studioState.realtimeHoldState.active;
        stopRealtimeHoldAndAudio();
        scrubState = { wasPlaying, moved: false };
        const playheadEl = document.getElementById("timeline-playhead");
        if (playheadEl) playheadEl.classList.add("is-scrubbing");
        document.body.style.cursor = "ew-resize";
        document.body.style.userSelect = "none";
        seekTimelineByClientX(e.clientX);
        updateVideoPlaybackSync();
      });

      window.addEventListener("mousemove", (e) => {
        const videoEl = document.getElementById("demo-video-player");
        if (scrubState && videoEl && videoEl.duration) {
          scrubState.moved = true;
          seekTimelineByClientX(e.clientX);
          updateVideoPlaybackSync();
          return;
        }
        if (!studioState.timelineDragCutState || !videoEl || !videoEl.duration) return;
        studioState.timelineDragCutState.moved = true;
        const curRawSec = clientXToRawSec(e.clientX);
        const inSec = Math.min(studioState.timelineDragCutState.startRawSec, curRawSec);
        const outSec = Math.max(studioState.timelineDragCutState.startRawSec, curRawSec);
        const cutInInput = document.getElementById("cut-in-input");
        const cutOutInput = document.getElementById("cut-out-input");
        if (cutInInput) cutInInput.value = inSec.toFixed(2);
        if (cutOutInput) cutOutInput.value = outSec.toFixed(2);
        deps.updateCutSelectionUI?.();
      });

      window.addEventListener("mouseup", () => {
        if (scrubState) {
          const videoEl = document.getElementById("demo-video-player");
          const shouldResume = scrubState.wasPlaying;
          const didMove = scrubState.moved;
          scrubState = null;
          const playheadEl = document.getElementById("timeline-playhead");
          if (playheadEl) playheadEl.classList.remove("is-scrubbing");
          document.body.style.cursor = "";
          document.body.style.userSelect = "";
          if (shouldResume && videoEl) {
            studioState.realtimeHoldState.isProgrammaticResume = true;
            videoEl.play().catch(() => {
              studioState.realtimeHoldState.isProgrammaticResume = false;
            });
          }
          if (didMove) {
            justScrubbed = true;
            setTimeout(() => {
              justScrubbed = false;
            }, 30);
          }
        }
        if (studioState.timelineDragCutState) {
          setTimeout(() => {
            studioState.timelineDragCutState = null;
          }, 30);
        }
      });

      document.getElementById("timeline-bar-wrapper").addEventListener("click", (e) => {
        if (e.target && e.target.closest && e.target.closest(".timeline-track-labels")) return;
        const videoEl = document.getElementById("demo-video-player");
        if (!videoEl || !videoEl.duration) return;
        if (justScrubbed) return;
        if (studioState.timelineDragCutState && studioState.timelineDragCutState.moved) return;
        const wasPlaying = !videoEl.paused || studioState.realtimeHoldState.active;
        stopRealtimeHoldAndAudio();
        seekTimelineByClientX(e.clientX);
        if (wasPlaying) {
          studioState.realtimeHoldState.isProgrammaticResume = true;
          videoEl.play().catch(() => {
            studioState.realtimeHoldState.isProgrammaticResume = false;
          });
        }
        updateVideoPlaybackSync();
      });
    }

    const momentsSearchInput = document.getElementById("moments-search-input");
    const momentsFilterChips = document.getElementById("moments-filter-chips");
    let activeMomentsFilter = "all";

    const applyMomentsStepFilter = () => {
      if (!document.getElementById("moments-step-list")) return;
      const q = (momentsSearchInput?.value || "").trim().toLowerCase();
      const cards = document.getElementById("moments-step-list").querySelectorAll(".moment-step-card");
      cards.forEach((card) => {
        const matchFilter = activeMomentsFilter === "all" || card.dataset.hasZoom === "true";
        const matchQuery = !q || (card.dataset.searchText || "").includes(q);
        card.classList.toggle("hidden", !(matchFilter && matchQuery));
      });
    };
    window.applyMomentsStepFilter = applyMomentsStepFilter;

    if (momentsSearchInput) {
      momentsSearchInput.addEventListener("input", applyMomentsStepFilter);
    }
    if (momentsFilterChips) {
      momentsFilterChips.querySelectorAll(".moments-filter-chip").forEach((chip) => {
        chip.addEventListener("click", () => {
          activeMomentsFilter = chip.dataset.momentsFilter || "all";
          momentsFilterChips.querySelectorAll(".moments-filter-chip").forEach((c) => {
            c.classList.toggle("active", c === chip);
          });
          applyMomentsStepFilter();
        });
      });
    }

    if (document.getElementById("btn-mode-raw")) {
      document.getElementById("btn-mode-raw").addEventListener("click", () => setVideoMode("raw"));
    }
    if (document.getElementById("btn-mode-rendered")) {
      document.getElementById("btn-mode-rendered").addEventListener("click", () => setVideoMode("rendered"));
    }
    if (document.getElementById("demo-video-player")) {
      document.getElementById("demo-video-player").addEventListener("timeupdate", updateVideoPlaybackSync);
      document.getElementById("demo-video-player").addEventListener("loadedmetadata", () => {
        stopRealtimeHoldAndAudio();
        updateVideoPlaybackSync();
      });
      document.getElementById("demo-video-player").addEventListener("play", () => {
        if (studioState.realtimeHoldState.isProgrammaticResume) {
          studioState.realtimeHoldState.isProgrammaticResume = false;
          startRealtimePreviewLoop();
          return;
        }
        // If user manually clicked play while a hold was active, complete the current hold and continue forward
        if (studioState.realtimeHoldState.active) {
          if (studioState.realtimeHoldState.regionIdx >= 0) {
            studioState.realtimeHoldState.completedRegions.add(studioState.realtimeHoldState.regionIdx);
          }
          studioState.realtimeHoldState.active = false;
          studioState.realtimeHoldState.isProgrammaticPause = false;
          studioState.realtimeHoldState.regionIdx = -1;
          const badgeEl = document.getElementById("live-timewarp-badge");
          if (badgeEl) badgeEl.classList.add("hidden");
        }
        // If playing from the very start of the video, reset completed hold & cue sets
        if ((document.getElementById("demo-video-player").currentTime || 0) <= 0.15) {
          studioState.realtimeHoldState.completedRegions.clear();
          studioState.realtimeHoldState.playedCueIds.clear();
          studioState.realtimeHoldState.lastPlayedCueId = null;
        }
        startRealtimePreviewLoop();
      });
      document.getElementById("demo-video-player").addEventListener("pause", () => {
        if (studioState.realtimeHoldState.isProgrammaticPause || studioState.realtimeHoldState.active) {
          studioState.realtimeHoldState.isProgrammaticPause = false;
          return;
        }
        // User manually paused playback: preserve completed hold regions so unpausing doesn't re-trigger past holds
        studioState.cutPreviewStopRawSec = null;
        stopRealtimeHoldAndAudio(true);
        updateVideoPlaybackSync();
      });
      document.getElementById("demo-video-player").addEventListener("seeking", () => {
        if (studioState.realtimeHoldState.isProgrammaticSeek) {
          studioState.realtimeHoldState.isProgrammaticSeek = false;
          return;
        }
        // Genuine user scrub on native video player controls
        studioState.cutPreviewStopRawSec = null;
        studioState.realtimeHoldState.active = false;
        studioState.realtimeHoldState.isProgrammaticPause = false;
        studioState.realtimeHoldState.isProgrammaticResume = false;
        studioState.realtimeHoldState.regionIdx = -1;
        if (studioState.activePreviewAudio) {
          try {
            studioState.activePreviewAudio.pause();
          } catch { }
          studioState.activePreviewAudio = null;
        }
        const badgeEl = document.getElementById("live-timewarp-badge");
        if (badgeEl) badgeEl.classList.add("hidden");
        syncCompletedHoldRegionsForSeek(document.getElementById("demo-video-player").currentTime || 0, null);
      });
      document.getElementById("demo-video-player").addEventListener("ended", () => {
        stopRealtimeHoldAndAudio();
        updateVideoPlaybackSync();
      });
      document.getElementById("demo-video-player").addEventListener("loadedmetadata", () => {
        syncCustomVideoControls();
      });
      document.getElementById("demo-video-player").addEventListener("volumechange", () => {
        syncCustomVideoControls();
      });

      const videoElForCustom = document.getElementById("demo-video-player");
      const togglePlayPause = () => {
        if (!videoElForCustom || !videoElForCustom.duration) return;
        if (studioState.realtimeHoldState.active || !videoElForCustom.paused) {
          studioState.cutPreviewStopRawSec = null;
          stopRealtimeHoldAndAudio(true);
          videoElForCustom.pause();
          syncCustomVideoControls();
        } else {
          videoElForCustom.play().catch(() => {});
        }
      };

      const btnPlayToggle = document.getElementById("btn-video-play-toggle");
      if (btnPlayToggle) {
        btnPlayToggle.addEventListener("click", togglePlayPause);
      }

      videoElForCustom.addEventListener("click", () => {
        const blurLayer = document.getElementById("video-blur-layer");
        if (blurLayer && blurLayer.classList.contains("drawing-active")) return;
        togglePlayPause();
      });

      const scrubberEl = document.getElementById("custom-video-scrubber");
      if (scrubberEl) {
        const seekByScrubberClientX = (clientX) => {
          if (!videoElForCustom.duration) return;
          const rect = scrubberEl.getBoundingClientRect();
          const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / Math.max(1, rect.width)));
          const details = studioState.scenarioDetailsCache[studioState.selectedScenario];
          const editPlan = details?.editPlan;
          const isMergedScenario = isMergedScenarioDetails(details);
          if (studioState.currentVideoMode === "raw" && !isMergedScenario && editPlan?.totalDurationFrames) {
            const fps = Number(editPlan.fps || 60);
            const compTotalMs = (editPlan.totalDurationFrames / fps) * 1000;
            const targetCompMs = ratio * compTotalMs;
            const targetRawMs = compTimeMsToVideoTimeMs(targetCompMs, editPlan);
            const targetRawSec = Math.min(videoElForCustom.duration, Math.max(0, targetRawMs / 1000));
            syncCompletedHoldRegionsForSeek(targetRawSec, targetCompMs);
            studioState.realtimeHoldState.isProgrammaticSeek = true;
            videoElForCustom.currentTime = targetRawSec;
            syncCustomVideoControls(targetCompMs, compTotalMs);
          } else {
            const targetSec = ratio * videoElForCustom.duration;
            studioState.realtimeHoldState.isProgrammaticSeek = true;
            videoElForCustom.currentTime = targetSec;
            syncCustomVideoControls(targetSec * 1000, videoElForCustom.duration * 1000);
          }
          updateVideoPlaybackSync();
        };

        let isScrubbingCustom = false;
        scrubberEl.addEventListener("mousedown", (e) => {
          if (e.button !== 0 || !videoElForCustom.duration) return;
          e.preventDefault();
          isScrubbingCustom = true;
          scrubberEl.classList.add("is-scrubbing");
          seekByScrubberClientX(e.clientX);
        });
        document.addEventListener("mousemove", (e) => {
          if (!isScrubbingCustom) return;
          seekByScrubberClientX(e.clientX);
        });
        document.addEventListener("mouseup", () => {
          if (!isScrubbingCustom) return;
          isScrubbingCustom = false;
          scrubberEl.classList.remove("is-scrubbing");
        });
      }

      const btnMuteToggle = document.getElementById("btn-video-mute-toggle");
      if (btnMuteToggle) {
        btnMuteToggle.addEventListener("click", () => {
          videoElForCustom.muted = !videoElForCustom.muted;
          if (!videoElForCustom.muted && videoElForCustom.volume === 0) {
            videoElForCustom.volume = 0.8;
          }
          if (studioState.activePreviewAudio) {
            studioState.activePreviewAudio.muted = videoElForCustom.muted;
            studioState.activePreviewAudio.volume = videoElForCustom.volume;
          }
          syncCustomVideoControls();
        });
      }

      const volSlider = document.getElementById("custom-video-volume");
      if (volSlider) {
        volSlider.addEventListener("input", (e) => {
          const v = Math.min(1, Math.max(0, parseFloat(e.target.value) || 0));
          videoElForCustom.volume = v;
          videoElForCustom.muted = v === 0;
          if (studioState.activePreviewAudio) {
            studioState.activePreviewAudio.volume = v;
            studioState.activePreviewAudio.muted = v === 0;
          }
          syncCustomVideoControls();
        });
      }

      const btnFullscreen = document.getElementById("btn-video-fullscreen");
      if (btnFullscreen) {
        btnFullscreen.addEventListener("click", () => {
          const stage = videoElForCustom.closest(".video-container") || videoElForCustom;
          if (document.fullscreenElement) {
            document.exitFullscreen?.().catch(() => {});
          } else {
            stage.requestFullscreen?.().catch(() => {});
          }
        });
      }
      syncCustomVideoControls();
    }

    if (document.getElementById("video-speed-select") && document.getElementById("demo-video-player")) {
      document.getElementById("video-speed-select").addEventListener("change", () => {
        const spd = parseFloat(document.getElementById("video-speed-select").value) || 1.0;
        document.getElementById("demo-video-player").playbackRate = spd;
        if (studioState.activePreviewAudio) studioState.activePreviewAudio.playbackRate = spd;
      });
    }
  }

  return {
    releaseVideoFileLock,
    restoreVideoFileLockIfReleased,
    setVideoMode,
    stopRealtimeHoldAndAudio,
    syncCompletedHoldRegionsForSeek,
    syncScenarioTimelineInMemory,
    startRealtimePreviewLoop,
    updateVideoPlaybackSync,
    renderTimelineRulerTicks,
    setTimelineZoom,
    scrollTimelineToCompMs,
    jumpFromTimelineToNarrationCue,
    renderTimelineVisual,
    renderMomentsStepList,
    bindEvents,
  };
}
