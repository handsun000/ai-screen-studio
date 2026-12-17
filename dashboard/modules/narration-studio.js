// AI Narration Script Studio, Auto-TTS, Style Guide & Quality Lint Controller
import { escapeHtmlAttr, showAppAlert } from "./dialogs.js";
import { STYLE_RECOMMENDED_PITCH, studioState, uiIcon, markLocalScenarioMutation } from "./studio-state.js";
import { isMergedScenarioDetails } from "./timeline-adapter.js";

export function createNarrationStudioController(deps) {
  let quickSaveTimer = null;
  let autoTtsSynthTimer = null;
  let autoTtsInFlight = false;
  let autoTtsQueued = false;
  let openCueToolsIdx = null;

  function syncCueTextareaHeight(el) {
    if (!el || el.tagName !== "TEXTAREA") return;
    el.style.height = "auto";
    if (el.scrollHeight > 0) {
      el.style.height = `${Math.min(180, Math.max(30, el.scrollHeight + 2))}px`;
    } else {
      const lines = Math.min(5, Math.max(1, Math.ceil((el.value || "").length / 34)));
      el.style.height = `${lines * 20 + 10}px`;
    }
  }

  function syncAllCueTextareaHeights() {
    const container = document.getElementById("narration-cues-container");
    if (!container) return;
    container.querySelectorAll(".cue-text-input").forEach((el) => syncCueTextareaHeight(el));
  }


  function saveNarrationTimingQuick() {
    if (!studioState.selectedScenario) return;
    if (quickSaveTimer) clearTimeout(quickSaveTimer);
    quickSaveTimer = setTimeout(async () => {
      const details = studioState.scenarioDetailsCache[studioState.selectedScenario];
      const narration = details?.narration;
      if (!narration) return;
      try {
        const res = await fetch(`/api/narration/${studioState.selectedScenario}/save`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ narration, synthesize: false, skipFastSync: true, silentProgress: true }),
        });
        if (res.ok) {
          const data = await res.json();
          if (data.narration && details) {
            details.narration = data.narration;
            if (data.editPlan) details.editPlan = data.editPlan;
            else deps.syncScenarioTimelineInMemory?.(details);
          }
        }
      } catch (e) {
        console.warn("Quick timing save failed:", e);
      }
    }, 220);
  }

  async function runAutoSynthesizeAndFitNow(targetRowIdx = null) {
    if (!studioState.selectedScenario) return;
    if (autoTtsInFlight) {
      autoTtsQueued = true;
      return;
    }
    autoTtsInFlight = true;
    if (autoTtsSynthTimer) {
      clearTimeout(autoTtsSynthTimer);
      autoTtsSynthTimer = null;
    }

    const slug = studioState.selectedScenario;
    const statusBadge = document.getElementById("narration-status-badge");
    const container = document.getElementById("narration-cues-container");
    const allRows = container ? container.querySelectorAll(".narration-cue-row") : [];
    // Keep script layer 100% stable: mark row subtly without expanding badge width or opening progress bar
    if (targetRowIdx !== null && allRows[targetRowIdx]) {
      allRows[targetRowIdx].classList.add("cue-syncing");
    }
    if (statusBadge) {
      statusBadge.textContent = "🔄 자동맞춤 중...";
    }

    try {
      const narration = collectNarrationFromUI({ sortByStartTime: false });
      const res = await fetch(`/api/narration/${slug}/save`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ narration, synthesize: true, silentProgress: true }),
      });
      if (res.ok) {
        const data = await res.json();
        const details = studioState.scenarioDetailsCache[slug];
        if (details && data.narration) {
          markLocalScenarioMutation(slug);
          const prevBakedSig = details.narration?._bakedSlideSig;
          const prevBakedMs = Number(details.narration?.bakedIntroDurationMs || 0);
          details.narration = data.narration;
          const nextBakedMs = Number(data.narration?.bakedIntroDurationMs || 0);
          const bakedDurationChanged = prevBakedMs !== nextBakedMs;
          if (data.moments) {
            details.moments = data.moments;
          }
          if (data.editPlan) {
            details.editPlan = data.editPlan;
          } else if (details.editPlan) {
            details.editPlan.narration = data.narration;
          }
          deps.syncScenarioTimelineInMemory?.(details);
          if (!deps.isBlurEditingBusy?.()) {
          deps.loadBlurRegionsForScenario?.(slug, details.editPlan?.blurRegions);
        }

          const activeEl = document.activeElement;
          const isTypingInCue =
            activeEl && container && container.contains(activeEl) && (activeEl.tagName === "INPUT" || activeEl.tagName === "TEXTAREA");

          const isMerged = isMergedScenarioDetails(data);
          if (prevBakedSig && data.narration._bakedSlideSig && prevBakedSig !== data.narration._bakedSlideSig && studioState.currentVideoMode === "raw") {
            const prevSec = document.getElementById("demo-video-player") && Number.isFinite(document.getElementById("demo-video-player").currentTime) ? document.getElementById("demo-video-player").currentTime : 0;
            deps.setVideoMode?.("raw", details);
            if (document.getElementById("demo-video-player") && prevSec > 0.5) {
              document.getElementById("demo-video-player").addEventListener(
                "loadedmetadata",
                () => {
                  document.getElementById("demo-video-player").currentTime = Math.min(prevSec, Math.max(0, (document.getElementById("demo-video-player").duration || prevSec) - 0.2));
                },
                { once: true }
              );
            }
          } else if (!isTypingInCue && data.renderedVideoUpdated && (studioState.currentVideoMode === "rendered" || isMerged)) {
            const prevSec = document.getElementById("demo-video-player") && Number.isFinite(document.getElementById("demo-video-player").currentTime) ? document.getElementById("demo-video-player").currentTime : 0;
            deps.setVideoMode?.(studioState.currentVideoMode, details);
            if (document.getElementById("demo-video-player") && prevSec > 0.5) {
              document.getElementById("demo-video-player").addEventListener(
                "loadedmetadata",
                () => {
                  document.getElementById("demo-video-player").currentTime = Math.min(prevSec, Math.max(0, (document.getElementById("demo-video-player").duration || prevSec) - 0.2));
                },
                { once: true }
              );
            }
          }

          const rowsNow = container ? container.querySelectorAll(".narration-cue-row") : [];
          const canUpdateInPlace = container && rowsNow.length === (details.narration.cues || []).length;

          if (canUpdateInPlace) {
            const prevScrollTop = container.scrollTop;
            details.narration.cues.forEach((sc, sIdx) => {
              const rEl = rowsNow[sIdx];
              if (!rEl) return;
              rEl.classList.remove("cue-syncing");
              const currentInputVal = (rEl.querySelector(".cue-text-input")?.value || "").trim();
              const nextRawStartMs = Math.max(0, Math.round(Number(sc.videoStartMs ?? sc.startMs ?? 0)));
              const nextAnchorSec = (nextRawStartMs / 1000).toFixed(2);
              const startInput = rEl.querySelector(".cue-start-input");
              if (startInput && (document.activeElement !== startInput || (bakedDurationChanged && sIdx > 0))) {
                startInput.value = nextAnchorSec;
              }
              rEl.dataset.origIdx = String(sIdx);
              rEl.dataset.cueId = String(sc.id || sIdx + 1);
              rEl.dataset.syncedVideoStartMs = String(nextRawStartMs);
              rEl.dataset.syncedStartDisplay = nextAnchorSec;
              rEl.dataset.extraHoldMs = String(sc.extraHoldMs || 0);
              rEl.dataset.holdAtStart = sc.holdAtStart ? "true" : "false";
              rEl.dataset.compStartMs = String(sc.startMs || 0);
              rEl.dataset.compEndMs = String(sc.endMs || 0);
              const nextAudioFileName = sc.audioFile ? String(sc.audioFile).split("/").pop() : "";
              rEl.dataset.audioFile = nextAudioFileName;
              const actionsWrap = rEl.querySelector(".cue-row-primary-actions");
              if (actionsWrap) {
                let playBtn = actionsWrap.querySelector(".btn-play-cue");
                if (nextAudioFileName && !playBtn) {
                  playBtn = document.createElement("button");
                  playBtn.type = "button";
                  playBtn.className = "btn-cue-ghost btn-play-cue";
                  playBtn.title = "합성된 음성 미리듣기";
                  playBtn.innerHTML = `<svg class="ui-icon-xs"><use href="#ico-play"></use></svg>`;
                  playBtn.addEventListener("click", () => {
                    const af = rEl.dataset.audioFile;
                    if (!af) return;
                    if (studioState.activePreviewAudio) {
                      studioState.activePreviewAudio.pause();
                      studioState.activePreviewAudio = null;
                    }
                    const url = `/api/narration/audio/${studioState.selectedScenario}/${af}?t=${Date.now()}`;
                    studioState.activePreviewAudio = new Audio(url);
                    studioState.activePreviewAudio.play().catch((err) => console.warn("오디오 재생 실패:", err));
                  });
                  actionsWrap.insertBefore(playBtn, actionsWrap.firstChild);
                } else if (!nextAudioFileName && playBtn) {
                  playBtn.remove();
                }
              }
              if (currentInputVal === sc.text) {
                rEl.dataset.lastSyncedText = sc.text;
              }
              const jEl = rEl.querySelector(".cue-jump-time");
              if (jEl) {
                const cs = ((sc.startMs || 0) / 1000).toFixed(1);
                const ce = ((sc.endMs || 0) / 1000).toFixed(1);
                jEl.textContent = `${cs}~${ce}s`;
              }
              const bWrap = rEl.querySelector(".cue-sync-badge-wrap");
              if (bWrap) bWrap.innerHTML = buildCueSyncBadgeHtml(sc);
            });
            container.scrollTop = prevScrollTop;
            const styleLabels = {
              manual: "📘 정석 매뉴얼",
              friendly: "😊 친절 가이드",
              presentation: "🎙️ 시연 발표",
              compact: "⚡ 핵심 브리핑",
            };
            const styleBadgeText = styleLabels[details.narration.style || "manual"] || "📘 정석 매뉴얼";
            const totalHoldMs = details.narration.cues.reduce(
              (acc, c) => acc + Math.max(0, Number(c.effectiveDeltaMs || 0)),
              0
            );
            if (statusBadge) {
              const holdText = totalHoldMs >= 200 ? ` · +${(totalHoldMs / 1000).toFixed(1)}s` : "";
              statusBadge.textContent = `✅ ${details.narration.cues.length}구간${holdText}`;
              statusBadge.title = `✅ 자동맞춤 완료 · ${details.narration.cues.length}구간 · ${styleBadgeText}${totalHoldMs >= 200 ? ` · ⏱️싱크연장 +${(totalHoldMs / 1000).toFixed(1)}s` : ""}`;
            }
          } else {
            renderNarrationStudio(details);
          }
          await deps.clearNarrationUnapplied?.();
          deps.renderTimelineVisual?.(details);
          deps.renderMomentsStepList?.(details);
          deps.updateJsonViewer?.("narration");
        }
      } else if (statusBadge) {
        statusBadge.textContent = "⚠️ 자동맞춤 실패";
        statusBadge.title = `음성 합성 요청 실패 (HTTP ${res.status})`;
      }
    } catch (err) {
      console.warn("Auto TTS synthesize failed:", err);
      if (statusBadge) {
        statusBadge.textContent = "⚠️ 자동맞춤 오류";
        statusBadge.title = err?.message || "음성 합성 중 오류가 발생했습니다.";
      }
    } finally {
      container?.querySelectorAll(".narration-cue-row.cue-syncing").forEach((r) => r.classList.remove("cue-syncing"));
      autoTtsInFlight = false;
      if (autoTtsQueued) {
        autoTtsQueued = false;
        runAutoSynthesizeAndFitNow();
      }
    }
  }

  function scheduleAutoSynthesizeAndFit(targetRowIdx = null, delayMs = 1500) {
    if (autoTtsSynthTimer) clearTimeout(autoTtsSynthTimer);
    autoTtsSynthTimer = setTimeout(() => {
      runAutoSynthesizeAndFitNow(targetRowIdx);
    }, delayMs);
  }

  function buildCueSyncBadgeHtml(cue) {
    const autoHold = Number(cue.autoHoldMs || 0);
    const extraHold = Number(cue.extraHoldMs || 0);
    const effDelta = Number(cue.effectiveDeltaMs || 0);
    const isSilent = !String(cue.text || "").trim();

    if (isSilent && extraHold > 0) {
      return `<span class="cue-sync-badge badge-manual-hold" title="대사 없이 지정 시점(start)에 화면을 +${(
        extraHold / 1000
      ).toFixed(1)}s 정지(무음 홀드)하여 보여줍니다">⏸️ 무음 +${(extraHold / 1000).toFixed(1)}s</span>`;
    }
    if (extraHold > 0) {
      return `<span class="cue-sync-badge badge-manual-hold" title="대본 자동 홀드 ${(autoHold / 1000).toFixed(1)}s + 수동 늘리기 +${(
        extraHold / 1000
      ).toFixed(1)}s — 뒤따르는 대본·카메라 줌·커서 싱크가 자동으로 함께 이동합니다">⏱️ +${(effDelta / 1000).toFixed(
        1
      )}s</span>`;
    }
    if (effDelta <= -100) {
      return `<span class="cue-sync-badge badge-shrink" title="수동 구간 줄이기 적용됨 (대본 음성 길이 이하로는 줄어들지 않아 음성이 절대 잘리지 않습니다)">⚡ ${(
        effDelta / 1000
      ).toFixed(1)}s</span>`;
    }
    if (autoHold >= 100) {
      return `<span class="cue-sync-badge badge-auto-hold" title="대본이 원본 동작 간격보다 길어 음성 속도를 빠르게 왜곡하지 않고 화면을 자동으로 +${(
        effDelta / 1000
      ).toFixed(1)}s 홀드(연장)하여 싱크를 맞춥니다">⏳ +${(effDelta / 1000).toFixed(1)}s 연장</span>`;
    }
    return `<span class="cue-sync-badge badge-normal" title="원본 영상 길이 안에서 정상 속도로 대본이 재생됩니다">1.0x 정속</span>`;
  }

  // Site Brand, Intro TOC & Merged Chapter Rebuild (moved to ./modules/brand-toc-editor.js)
  function updateVoiceOptionsSummaryUI() {
    const summaryEl = document.getElementById("voice-options-summary-text");
    const voiceSelect = document.getElementById("narration-voice-select");
    const rateSelect = document.getElementById("narration-rate-select");
    if (!summaryEl) return;
    const vVal = voiceSelect ? voiceSelect.value : "ko-KR-SunHiNeural";
    const rVal = rateSelect ? rateSelect.value : "+5%";
    const vName = vVal.includes("InJoon") ? "인준" : vVal.includes("Hyunsu") ? "현수" : "선희";
    summaryEl.textContent = `${vName} · ${rVal}`;
  }



  function renderNarrationStudio(details, focusIndex = null) {
    const container = document.getElementById("narration-cues-container");
    const chapterTabsBar = document.getElementById("narration-chapter-tabs-bar");
    const tocEditorEl = document.getElementById("narration-intro-toc-editor");
    const statusBadge = document.getElementById("narration-status-badge");
    const styleSelect = document.getElementById("narration-style-select");
    const voiceSelect = document.getElementById("narration-voice-select");
    const pitchSelect = document.getElementById("narration-pitch-select");
    const rateSelect = document.getElementById("narration-rate-select");
    const enabledToggle = document.getElementById("narration-enabled-toggle");
    const subtitleToggle = document.getElementById("narration-subtitle-toggle");
    const tocToggle = document.getElementById("narration-toc-toggle");

    if (!container) return;

    deps.syncScenarioTimelineInMemory?.(details);

    const narration = details?.narration || details?.editPlan?.narration || null;
    const briefInput = document.getElementById("narration-brief-hint");
    if (briefInput) {
      briefInput.value = narration?.briefHint || "";
    }
    if (typeof renderNarrationLintBanner === "function") {
      renderNarrationLintBanner(details?._narrationLintReport || null);
    }
    deps.renderSiteBrandBar?.(details, narration);

    if (!narration || !Array.isArray(narration.cues) || narration.cues.length === 0) {
      if (tocEditorEl) {
        tocEditorEl.classList.add("hidden");
        tocEditorEl.innerHTML = "";
      }
      if (chapterTabsBar) {
        chapterTabsBar.classList.add("hidden");
        chapterTabsBar.innerHTML = "";
      }
      if (statusBadge) {
        statusBadge.textContent = "대본 없음";
        statusBadge.style.background = "var(--neutral-soft)";
        statusBadge.style.color = "var(--neutral)";
      }
      container.innerHTML = `
        <div class="studio-empty-box">
          상단에서 <strong>말투(문체)</strong>와 <strong>음성/억양 톤</strong>을 선택한 뒤 <strong>[✨ AI 대본(오프닝 포함) 생성 &amp; 음성 합성]</strong>을 누르면, 영상 시작 시 매뉴얼 구성 목차와 단계별 나레이션이 자동 생성됩니다.
        </div>
      `;
      return;
    }

    if (styleSelect && narration.style) styleSelect.value = narration.style;
    if (voiceSelect && narration.voice) voiceSelect.value = narration.voice;
    if (pitchSelect && narration.pitch) pitchSelect.value = narration.pitch;
    if (rateSelect && narration.rate) rateSelect.value = narration.rate;
    if (enabledToggle) enabledToggle.checked = narration.enabled !== false;
    if (subtitleToggle) subtitleToggle.checked = narration.showSubtitles !== false;
    if (tocToggle) {
      tocToggle.checked = narration.showIntroToc !== false && narration.introToc?.enabled !== false;
    }
    updateVoiceOptionsSummaryUI();

    deps.renderIntroTocEditor?.(details, narration);

    const mergedChapters = deps.extractDynamicMergedChapters?.(details, narration);
    const chapterStartMap = new Map();
    mergedChapters.forEach((ch) => {
      if (ch.chNum >= 1) {
        chapterStartMap.set(ch.startCueIdx, ch);
      }
    });

    if (chapterTabsBar) {
      if (mergedChapters.length > 0) {
        chapterTabsBar.classList.remove("hidden");
        const curPlayMs = document.getElementById("demo-video-player") && Number.isFinite(document.getElementById("demo-video-player").currentTime) ? document.getElementById("demo-video-player").currentTime * 1000 : 0;
        const tabsHtml = mergedChapters
          .map((ch, idx) => {
            const nextCh = idx + 1 < mergedChapters.length ? mergedChapters[idx + 1] : null;
            const nextCompStartMs = nextCh ? nextCh.startMs : 999999999;
            const isInitiallyActive = curPlayMs >= ch.startMs - 150 && curPlayMs < nextCompStartMs - 150;
            const startSec = ((ch.startMs || 0) / 1000).toFixed(1);
            const cueRange = `#${ch.startCueIdx + 1}~#${ch.endCueIdx + 1}`;
            const compactTitle = ch.shortTitle.length > 12 ? `${ch.shortTitle.slice(0, 11)}…` : ch.shortTitle;
            if (ch.chNum === 0) {
              return `
                <button type="button" class="narration-chapter-tab${isInitiallyActive ? " active" : ""}" data-ch-num="0" data-start-cue="${ch.startCueIdx}" data-end-cue="${ch.endCueIdx}" data-comp-start-ms="${ch.startMs}" data-next-comp-start-ms="${nextCompStartMs}" data-start-ms="${ch.startMs}" data-video-start-ms="${ch.videoStartMs}" data-end-ms="${ch.endMs}" title="${escapeHtmlAttr(ch.fullTitle)} (${cueRange} · ${startSec}s~)">
                  <span class="ch-badge">오프닝</span>
                  <span class="ch-meta">${cueRange}</span>
                </button>`;
            }
            return `
              <button type="button" class="narration-chapter-tab${isInitiallyActive ? " active" : ""}" data-ch-num="${ch.chNum}" data-start-cue="${ch.startCueIdx}" data-end-cue="${ch.endCueIdx}" data-comp-start-ms="${ch.startMs}" data-next-comp-start-ms="${nextCompStartMs}" data-start-ms="${ch.startMs}" data-video-start-ms="${ch.videoStartMs}" data-end-ms="${ch.endMs}" title="Ch.${ch.chNum} [${escapeHtmlAttr(ch.slug)}] ${escapeHtmlAttr(ch.fullTitle)} (${cueRange} · ${startSec}s~)">
                <span class="ch-badge">Ch.${ch.chNum}</span>
                <span>${escapeHtmlAttr(compactTitle)}</span>
                <span class="ch-meta">${cueRange}</span>
              </button>`;
          })
          .join("");

        chapterTabsBar.innerHTML = `
          <div class="narration-chapter-tabs-list">
            ${tabsHtml}
            <button type="button" class="btn btn-sm btn-inspector-subtle btn-inline-icon" id="btn-rebuild-merged-from-chapters" title="원본 챕터 시나리오들의 최신 영상·대본을 다시 불러와 병합 시나리오를 재빌드합니다" style="margin-left:auto;height:24px;">${uiIcon("refresh", "xs")}<span>병합본 재빌드</span></button>
          </div>
        `;

        const isMergedScenario = Array.isArray(narration?.mergedFromSlugs) && narration.mergedFromSlugs.length > 0;
        chapterTabsBar.querySelectorAll(".narration-chapter-tab").forEach((tabBtn) => {
          tabBtn.addEventListener("click", () => {
            chapterTabsBar.querySelectorAll(".narration-chapter-tab").forEach((b) => b.classList.remove("active"));
            tabBtn.classList.add("active");

            const startCueIdx = Number(tabBtn.dataset.startCue || 0);
            const startMs = Number(tabBtn.dataset.compStartMs ?? tabBtn.dataset.startMs ?? 0);
            const videoStartMs = Number(tabBtn.dataset.videoStartMs || startMs);

            if (document.getElementById("demo-video-player") && document.getElementById("demo-video-player").duration) {
              deps.stopRealtimeHoldAndAudio?.();
              const targetSec =
                studioState.currentVideoMode === "rendered" || isMergedScenario ? startMs / 1000 : videoStartMs / 1000;
              studioState.realtimeHoldState.isProgrammaticSeek = true;
              document.getElementById("demo-video-player").currentTime = Math.max(0, Math.min(targetSec, (document.getElementById("demo-video-player").duration || targetSec) - 0.1));
              deps.updateVideoPlaybackSync?.();
              chapterTabsBar.querySelectorAll(".narration-chapter-tab").forEach((b) => b.classList.toggle("active", b === tabBtn));
            }
            deps.scrollTimelineToCompMs?.(startMs, true);

            const targetDivider = container.querySelector(`.narration-chapter-divider[data-start-cue="${startCueIdx}"]`);
            const targetRow = container.querySelector(`.narration-cue-row[data-orig-idx="${startCueIdx}"]`);
            const scrollEl = targetDivider || targetRow;
            if (scrollEl) {
              scrollEl.scrollIntoView({ behavior: "smooth", block: "start" });
            }
            if (targetRow) {
              targetRow.classList.remove("cue-flash-highlight");
              void targetRow.offsetWidth;
              targetRow.classList.add("cue-flash-highlight");
            }
          });
        });

        const rebuildBtn = chapterTabsBar.querySelector("#btn-rebuild-merged-from-chapters");
        if (rebuildBtn) {
          rebuildBtn.addEventListener("click", () => {
            deps.handleRebuildMergedScenario?.(narration.mergedFromSlugs);
          });
        }
      } else {
        chapterTabsBar.classList.add("hidden");
        chapterTabsBar.innerHTML = "";
      }
    }

    const styleLabels = {
      manual: "📘 정석 매뉴얼",
      friendly: "😊 친절 가이드",
      presentation: "🎙️ 시연 발표",
      compact: "⚡ 핵심 브리핑",
    };
    const styleBadgeText = styleLabels[narration.style || "manual"] || "📘 정석 매뉴얼";
    const totalHoldMs = narration.cues.reduce((acc, c) => acc + Math.max(0, Number(c.effectiveDeltaMs || 0)), 0);

    if (statusBadge) {
      statusBadge.textContent = `${narration.cues.length}구간`;
      statusBadge.style.background = "var(--ok-soft)";
      statusBadge.style.color = "var(--ok)";
    }

    container.innerHTML = "";
    const isMergedScenario = isMergedScenarioDetails({ narration });

    narration.cues.forEach((cue, idx) => {
      const chapterStartInfo = chapterStartMap.get(idx);
      if (chapterStartInfo) {
        const divider = document.createElement("div");
        divider.className = "narration-chapter-divider";
        divider.dataset.startCue = String(idx);
        const chStartSec = ((chapterStartInfo.startMs || 0) / 1000).toFixed(1);
        const chEndSec = ((chapterStartInfo.endMs || 0) / 1000).toFixed(1);
        divider.innerHTML = `
          <div class="narration-chapter-divider-left">
            <span class="narration-chapter-divider-tag">CHAPTER ${String(chapterStartInfo.chNum).padStart(2, "0")}</span>
            <span class="narration-chapter-divider-title">${escapeHtmlAttr(chapterStartInfo.fullTitle)}</span>
            <span class="narration-chapter-divider-meta">(${escapeHtmlAttr(chapterStartInfo.slug)})</span>
          </div>
          <div class="narration-chapter-divider-left">
            <span class="narration-chapter-divider-meta">구간 #${chapterStartInfo.startCueIdx + 1} ~ #${chapterStartInfo.endCueIdx + 1} (${chStartSec}s ~ ${chEndSec}s)</span>
            <button type="button" class="btn btn-sm btn-outline btn-jump-chapter-start" style="padding:2px 8px;font-size:11px;">▶ 챕터 시작점 이동</button>
          </div>
        `;
        const jumpChBtn = divider.querySelector(".btn-jump-chapter-start");
        if (jumpChBtn) {
          jumpChBtn.addEventListener("click", () => {
            const tabBtn = chapterTabsBar?.querySelector(
              `.narration-chapter-tab[data-ch-num="${chapterStartInfo.chNum}"]`
            );
            if (tabBtn) tabBtn.click();
          });
        }
        container.appendChild(divider);
      }

      const isBridgeCue = Boolean(
        cue._isAutoBridgeCue ||
        (idx >= 2 && /사용법에\s*대해\s*알아보겠습니다\.?$/.test(String(cue.text || "").trim()))
      );
      const isOpeningCue = isMergedScenario
        ? Boolean(idx <= 1 || chapterStartMap.has(idx))
        : Boolean(!isBridgeCue && (cue.isIntro || (idx === 0 && (cue.videoStartMs ?? cue.startMs ?? 0) <= 600)));

      const rawStartMs = Math.max(0, Math.round(Number(cue.videoStartMs ?? cue.startMs ?? 0)));
      const anchorSec = (rawStartMs / 1000).toFixed(2);

      const row = document.createElement("div");
      row.className = "narration-cue-row";
      row.dataset.origIdx = String(idx);
      row.dataset.cueId = String(cue.id || idx + 1);
      row.dataset.isIntro = isOpeningCue ? "true" : "false";
      row.dataset.isAutoBridgeCue = isBridgeCue ? "true" : "false";
      row.dataset.holdAtStart = cue.holdAtStart ? "true" : "false";
      row.dataset.extraHoldMs = String(cue.extraHoldMs || 0);
      row.dataset.syncedVideoStartMs = String(rawStartMs);
      row.dataset.syncedStartDisplay = anchorSec;
      row.dataset.compStartMs = String(cue.startMs || 0);
      row.dataset.compEndMs = String(cue.endMs || 0);
      row.dataset.lastSyncedText = String(cue.text || "").trim();

      const compStartSec = ((cue.startMs || 0) / 1000).toFixed(1);
      const compEndSec = ((cue.endMs || 0) / 1000).toFixed(1);
      const audioFileName = cue.audioFile ? cue.audioFile.split("/").pop() : null;
      if (audioFileName) {
        row.dataset.audioFile = audioFileName;
      }
      const extraHoldMs = Number(cue.extraHoldMs || 0);
      const isSilentCueRow = !String(cue.text || "").trim();
      const isLastTwoCues = idx >= Math.max(0, narration.cues.length - 2);
      const isToolsOpen = openCueToolsIdx === idx;
      const hasManualExtra = extraHoldMs !== 0;

      row.innerHTML = `
        <div class="cue-row-header">
          <div class="cue-row-meta">
            <span class="cue-row-index">#${idx + 1}</span>
            ${isBridgeCue
              ? `<span class="status-tag cue-role-badge cue-role-bridge" title="다음 챕터 세부 목차 슬라이드로 전환하는 브릿지 안내 멘트"><svg class="ui-icon-xs"><use href="#ico-link"></use></svg><span>전환</span></span>`
              : isOpeningCue
                ? `<span class="status-tag cue-role-badge cue-role-opening" title="영상 시작 시 어떤 매뉴얼인지 안내하는 오프닝 소개 구간"><svg class="ui-icon-xs"><use href="#ico-film"></use></svg><span>오프닝</span></span>`
                : isSilentCueRow
                  ? `<span class="status-tag cue-role-badge cue-role-silent" title="음성·자막 없이 지정 시간(초)에서 화면만 정지 연장하는 무음 홀드 구간"><svg class="ui-icon-xs"><use href="#ico-pause"></use></svg><span>무음</span></span>`
                  : ""
            }
            <input type="number" step="0.01" min="0" class="cue-start-input" value="${anchorSec}" title="원본 녹화 영상 기준 동작 시점(초) — 변경 시 시간순으로 자동 정렬 및 전체 싱크가 재계산됩니다" />
            <span class="cue-jump-time" title="클릭하여 비디오 해당 구간으로 이동 (실제 동기화 재생 구간: ${compStartSec}s ~ ${compEndSec}s)">${compStartSec}~${compEndSec}s</span>
            <span class="cue-sync-badge-wrap">${buildCueSyncBadgeHtml(cue)}</span>
          </div>
          <div class="cue-row-controls">
            <div class="cue-tools-wrap${isToolsOpen ? " tools-open" : ""}${isLastTwoCues ? " popover-up" : ""}">
              <button type="button" class="btn-cue-ghost btn-cue-tools-toggle${hasManualExtra ? " has-override" : ""}" aria-expanded="${isToolsOpen ? "true" : "false"}" title="구간 홀드(±0.5s/+1.0s) 및 앞·뒤 구간 추가"><svg class="ui-icon-xs"><use href="#ico-clock"></use></svg><span>±</span></button>
              <div class="cue-floating-toolbar" title="구간 홀드(늘리기/줄이기) 및 앞·뒤 행 추가">
                <div class="cue-stretch-controls">
                  <button type="button" class="btn-cue-stretch stretch-minus" data-stretch="-500" title="구간 0.5초 줄이기 (대본 음성 길이 이하로는 줄어들지 않음)">-0.5s</button>
                  <button type="button" class="btn-cue-stretch stretch-plus" data-stretch="500" title="구간 0.5초 늘리기 (화면 홀드 연장)">+0.5s</button>
                  <button type="button" class="btn-cue-stretch stretch-plus" data-stretch="1000" title="구간 1.0초 늘리기 (화면 홀드 연장)">+1.0s</button>
                  ${extraHoldMs !== 0
                    ? `<button type="button" class="btn-cue-stretch stretch-reset" data-stretch="reset" title="수동 늘리기/줄이기 초기화 (0.0s)">초기화</button>`
                    : ""
                  }
                </div>
                <span class="cue-floating-sep"></span>
                <button type="button" class="btn-cue-float-action btn-insert-cue-before" title="이 구간 바로 위(이전 시점)에 새 대본 구간 끼워넣기">+위</button>
                <button type="button" class="btn-cue-float-action btn-insert-cue-after" title="이 구간 바로 아래(다음 시점)에 새 대본 구간 끼워넣기">+아래</button>
              </div>
            </div>
            <div class="cue-row-primary-actions">
              ${audioFileName
                ? `<button type="button" class="btn-cue-ghost btn-play-cue" title="합성된 음성 미리듣기"><svg class="ui-icon-xs"><use href="#ico-play"></use></svg></button>`
                : ""
              }
              <button type="button" class="btn-cue-ghost btn-delete-cue" title="구간 삭제"><svg class="ui-icon-xs"><use href="#ico-x"></use></svg></button>
            </div>
          </div>
        </div>
        <textarea rows="1" class="cue-text-input" placeholder="대본 문장을 입력하세요 (모두 지우고 시간 늘리기를 누르면 무음 정지 홀드로 유지됩니다)">${escapeHtmlAttr(cue.text || "")}</textarea>
      `;

      const startInput = row.querySelector(".cue-start-input");
      if (startInput) {
        startInput.addEventListener("change", () => {
          const updated = collectNarrationFromUI({ sortByStartTime: true });
          if (studioState.scenarioDetailsCache[studioState.selectedScenario]) {
            studioState.scenarioDetailsCache[studioState.selectedScenario].narration = updated;
            deps.syncScenarioTimelineInMemory?.(studioState.scenarioDetailsCache[studioState.selectedScenario]);
          }
          renderNarrationStudio(studioState.scenarioDetailsCache[studioState.selectedScenario]);
          deps.renderTimelineVisual?.(studioState.scenarioDetailsCache[studioState.selectedScenario]);
          deps.markNarrationUnapplied?.("대본 시작 시점(초)이 변경되었습니다. 최종 영상 파일에 반영하려면 [지금 영상에 즉시 반영]을 눌러주세요.");
          saveNarrationTimingQuick();
        });
      }

      const toolsWrap = row.querySelector(".cue-tools-wrap");
      const toolsToggleBtn = row.querySelector(".btn-cue-tools-toggle");
      if (toolsWrap && toolsToggleBtn) {
        toolsToggleBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          const willOpen = !toolsWrap.classList.contains("tools-open");
          container.querySelectorAll(".cue-tools-wrap.tools-open").forEach((el) => {
            el.classList.remove("tools-open");
            el.querySelector(".btn-cue-tools-toggle")?.setAttribute("aria-expanded", "false");
          });
          if (willOpen) {
            toolsWrap.classList.add("tools-open");
            toolsToggleBtn.setAttribute("aria-expanded", "true");
            openCueToolsIdx = idx;
          } else {
            openCueToolsIdx = null;
          }
        });
      }

      const textInput = row.querySelector(".cue-text-input");
      if (textInput) {
        syncCueTextareaHeight(textInput);

        textInput.addEventListener("input", () => {
          syncCueTextareaHeight(textInput);
          // 1) Instant 0ms preview of auto-hold & subsequent cue sync while typing (never re-renders container)
          const updated = collectNarrationFromUI({ sortByStartTime: false });
          if (studioState.scenarioDetailsCache[studioState.selectedScenario]) {
            studioState.scenarioDetailsCache[studioState.selectedScenario].narration = updated;
            deps.syncScenarioTimelineInMemory?.(studioState.scenarioDetailsCache[studioState.selectedScenario]);
            const allRows = container.querySelectorAll(".narration-cue-row");
            studioState.scenarioDetailsCache[studioState.selectedScenario].narration.cues.forEach((sc, sIdx) => {
              const rEl = allRows[sIdx];
              if (!rEl) return;
              rEl.dataset.compStartMs = String(sc.startMs || 0);
              rEl.dataset.compEndMs = String(sc.endMs || 0);
              const jEl = rEl.querySelector(".cue-jump-time");
              if (jEl) {
                const cs = ((sc.startMs || 0) / 1000).toFixed(1);
                const ce = ((sc.endMs || 0) / 1000).toFixed(1);
                jEl.textContent = `${cs}~${ce}s`;
              }
              const bWrap = rEl.querySelector(".cue-sync-badge-wrap");
              if (bWrap) bWrap.innerHTML = buildCueSyncBadgeHtml(sc);
            });
            deps.renderTimelineVisual?.(studioState.scenarioDetailsCache[studioState.selectedScenario]);
          }
          // 2) Automatically synthesize modified cue via Edge-TTS silently after 1500ms idle (zero layout impact)
          const newVal = textInput.value.trim();
          if (newVal && newVal !== row.dataset.lastSyncedText) {
            scheduleAutoSynthesizeAndFit(idx, 1500);
          }
        });

        textInput.addEventListener("change", () => {
          const newVal = textInput.value.trim();
          if (newVal && newVal !== row.dataset.lastSyncedText) {
            scheduleAutoSynthesizeAndFit(idx, 200);
          }
        });

        textInput.addEventListener("keydown", (e) => {
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            const newVal = textInput.value.trim();
            if (newVal && newVal !== row.dataset.lastSyncedText) {
              runAutoSynthesizeAndFitNow(idx);
            }
            textInput.blur();
          }
        });
      }

      row.querySelectorAll(".btn-cue-stretch").forEach((btn) => {
        btn.addEventListener("click", () => {
          const action = btn.getAttribute("data-stretch");
          const curExtra = Number(row.dataset.extraHoldMs || 0);
          const nextExtra = action === "reset" ? 0 : Math.max(-5000, Math.min(30000, curExtra + Number(action || 0)));
          row.dataset.extraHoldMs = String(nextExtra);

          const updated = collectNarrationFromUI({ sortByStartTime: false });
          if (studioState.scenarioDetailsCache[studioState.selectedScenario]) {
            studioState.scenarioDetailsCache[studioState.selectedScenario].narration = updated;
            deps.syncScenarioTimelineInMemory?.(studioState.scenarioDetailsCache[studioState.selectedScenario]);
          }
          renderNarrationStudio(studioState.scenarioDetailsCache[studioState.selectedScenario]);
          deps.renderTimelineVisual?.(studioState.scenarioDetailsCache[studioState.selectedScenario]);
          deps.updateJsonViewer?.("narration");
          deps.markNarrationUnapplied?.("구간 홀드(늘리기/줄이기) 길이가 변경되었습니다. 최종 영상에 확정하려면 [지금 영상에 즉시 반영]을 눌러주세요.");
          saveNarrationTimingQuick();
        });
      });

      const jumpEl = row.querySelector(".cue-jump-time");
      if (jumpEl) {
        jumpEl.addEventListener("click", () => {
          const compStartMs = Number(row.dataset.compStartMs) || 0;
          if (document.getElementById("demo-video-player") && document.getElementById("demo-video-player").duration) {
            deps.stopRealtimeHoldAndAudio?.();
            const rawStartSec = Number(row.querySelector(".cue-start-input").value) || 0;
            const targetSec =
              studioState.currentVideoMode === "rendered" || isMergedScenario ? compStartMs / 1000 : rawStartSec;
            if (studioState.currentVideoMode === "raw" && !isMergedScenario) {
              deps.syncCompletedHoldRegionsForSeek?.(rawStartSec, Math.max(0, compStartMs - 150));
            }
            studioState.realtimeHoldState.isProgrammaticSeek = true;
            document.getElementById("demo-video-player").currentTime = targetSec;
            studioState.realtimeHoldState.isProgrammaticResume = true;
            document.getElementById("demo-video-player").play().catch(() => {
              studioState.realtimeHoldState.isProgrammaticResume = false;
            });
          }
          deps.scrollTimelineToCompMs?.(compStartMs, true);
        });
      }

      const insertBeforeBtn = row.querySelector(".btn-insert-cue-before");
      if (insertBeforeBtn) {
        insertBeforeBtn.addEventListener("click", () => {
          openCueToolsIdx = null;
          insertNarrationCueRelative(idx, "before");
        });
      }

      const insertAfterBtn = row.querySelector(".btn-insert-cue-after");
      if (insertAfterBtn) {
        insertAfterBtn.addEventListener("click", () => {
          openCueToolsIdx = null;
          insertNarrationCueRelative(idx, "after");
        });
      }

      const playBtn = row.querySelector(".btn-play-cue");
      if (playBtn) {
        playBtn.addEventListener("click", () => {
          const af = row.dataset.audioFile;
          if (!af) return;
          if (studioState.activePreviewAudio) {
            studioState.activePreviewAudio.pause();
            studioState.activePreviewAudio = null;
          }
          const url = `/api/narration/audio/${studioState.selectedScenario}/${af}?t=${Date.now()}`;
          studioState.activePreviewAudio = new Audio(url);
          studioState.activePreviewAudio.play().catch((err) => console.warn("오디오 재생 실패:", err));
        });
      }

      const delBtn = row.querySelector(".btn-delete-cue");
      if (delBtn) {
        delBtn.addEventListener("click", () => {
          row.remove();
          const updated = collectNarrationFromUI();
          if (studioState.scenarioDetailsCache[studioState.selectedScenario]) {
            studioState.scenarioDetailsCache[studioState.selectedScenario].narration = updated;
            deps.syncScenarioTimelineInMemory?.(studioState.scenarioDetailsCache[studioState.selectedScenario]);
          }
          renderNarrationStudio(studioState.scenarioDetailsCache[studioState.selectedScenario]);
          deps.renderTimelineVisual?.(studioState.scenarioDetailsCache[studioState.selectedScenario]);
          deps.markNarrationUnapplied?.("대본 구간이 삭제되었습니다. 영상 및 음성 싱크를 확정하려면 [지금 영상에 즉시 반영]을 눌러주세요.");
          saveNarrationTimingQuick();
        });
      }

      container.appendChild(row);
    });

    if (!container.dataset.resizeObserverBound && typeof ResizeObserver !== "undefined") {
      container.dataset.resizeObserverBound = "1";
      let lastCueListWidth = 0;
      const cuesRo = new ResizeObserver((entries) => {
        const rect = entries[0]?.contentRect;
        if (!rect || rect.width <= 0) return;
        if (Math.abs(rect.width - lastCueListWidth) > 2) {
          lastCueListWidth = rect.width;
          requestAnimationFrame(syncAllCueTextareaHeights);
        }
      });
      cuesRo.observe(container);
    }

    if (!document.body.dataset.cueToolsCloseBound) {
      document.body.dataset.cueToolsCloseBound = "1";
      document.addEventListener("click", (e) => {
        if (openCueToolsIdx === null) return;
        if (e.target.closest?.(".cue-tools-wrap")) return;
        openCueToolsIdx = null;
        document.querySelectorAll("#narration-cues-container .cue-tools-wrap.tools-open").forEach((el) => {
          el.classList.remove("tools-open");
          el.querySelector(".btn-cue-tools-toggle")?.setAttribute("aria-expanded", "false");
        });
      });
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && openCueToolsIdx !== null) {
          openCueToolsIdx = null;
          document.querySelectorAll("#narration-cues-container .cue-tools-wrap.tools-open").forEach((el) => {
            el.classList.remove("tools-open");
            el.querySelector(".btn-cue-tools-toggle")?.setAttribute("aria-expanded", "false");
          });
        }
      });
    }

    requestAnimationFrame(syncAllCueTextareaHeights);

    if (focusIndex !== null) {
      const targetRows = container.querySelectorAll(".narration-cue-row");
      const targetRow = targetRows[focusIndex];
      if (targetRow) {
        targetRow.scrollIntoView({ behavior: "smooth", block: "nearest" });
        const textInput = targetRow.querySelector(".cue-text-input");
        if (textInput) {
          textInput.focus();
          textInput.select();
        }
      }
    }
  }

  function collectNarrationFromUI(options = {}) {
    const details = studioState.scenarioDetailsCache[studioState.selectedScenario];
    const existing = details?.narration || details?.editPlan?.narration || {};
    const styleSelect = document.getElementById("narration-style-select");
    const voiceSelect = document.getElementById("narration-voice-select");
    const pitchSelect = document.getElementById("narration-pitch-select");
    const rateSelect = document.getElementById("narration-rate-select");
    const enabledToggle = document.getElementById("narration-enabled-toggle");
    const subtitleToggle = document.getElementById("narration-subtitle-toggle");
    const tocToggle = document.getElementById("narration-toc-toggle");
    const rows = document.querySelectorAll("#narration-cues-container .narration-cue-row");

    const rawCues = [];
    const existingCues = Array.isArray(existing.cues) ? existing.cues : [];
    rows.forEach((row, idx) => {
      const startInputEl = row.querySelector(".cue-start-input");
      const inputStartStr = (startInputEl?.value || "").trim();
      const startSec = parseFloat(inputStartStr || "0");
      const syncedStartDisplay = row.dataset.syncedStartDisplay;
      const syncedVideoStartMs = Number(row.dataset.syncedVideoStartMs);
      const startInputUnchanged = Boolean(
        syncedStartDisplay && inputStartStr === syncedStartDisplay && Number.isFinite(syncedVideoStartMs)
      );
      const text = (row.querySelector(".cue-text-input")?.value || "").trim();
      const origIdx = Number(row.dataset.origIdx ?? idx);
      const cueIdAttr = Number(row.dataset.cueId || 0);
      const prevCue =
        existingCues[origIdx] ||
        (cueIdAttr > 0 ? existingCues.find((c) => Number(c.id) === cueIdAttr) : null) ||
        {};
      const extraHoldMs = Number(row.dataset.extraHoldMs ?? prevCue.extraHoldMs ?? 0);
      const holdAtStart = row.dataset.holdAtStart === "true" || Boolean(prevCue.holdAtStart);
      const hasCustomHoldRange =
        typeof prevCue.holdStartVideoMs === "number" && typeof prevCue.holdEndVideoMs === "number";
      if (!text && options.pruneEmptyZeroHold && extraHoldMs === 0 && !holdAtStart && !hasCustomHoldRange) return;
      const videoStartMs = startInputUnchanged
        ? Math.max(0, Math.round(syncedVideoStartMs))
        : Math.max(0, Math.round(startSec * 1000));
      const textUnchanged = Boolean(text) && prevCue.text === text;
      const estDurMs = !text
        ? 100
        : textUnchanged && prevCue.audioDurationMs
          ? prevCue.audioDurationMs
          : Math.max(1800, text.length * 145);
      const isAutoBridgeCue = row.dataset.isAutoBridgeCue === "true" || Boolean(prevCue._isAutoBridgeCue);
      rawCues.push({
        videoStartMs,
        startMs: videoStartMs,
        endMs: videoStartMs + estDurMs,
        text,
        isIntro: row.dataset.isIntro === "true" || prevCue.isIntro || false,
        ...(isAutoBridgeCue ? { _isAutoBridgeCue: true } : {}),
        ...(holdAtStart ? { holdAtStart: true } : {}),
        ...(hasCustomHoldRange
          ? { holdStartVideoMs: prevCue.holdStartVideoMs, holdEndVideoMs: prevCue.holdEndVideoMs }
          : {}),
        extraHoldMs,
        audioFile: textUnchanged ? prevCue.audioFile : undefined,
        audioDurationMs: textUnchanged ? prevCue.audioDurationMs : undefined,
        _ttsSig: textUnchanged ? prevCue._ttsSig : undefined,
      });
    });

    if (options.sortByStartTime) {
      rawCues.sort((a, b) => a.videoStartMs - b.videoStartMs);
    }

    const cues = rawCues.map((c, i) => ({
      ...c,
      id: i + 1,
    }));

    const showIntroToc = tocToggle ? tocToggle.checked : existing.showIntroToc ?? true;
    const tocEditorEl = document.getElementById("narration-intro-toc-editor");
    let introToc = existing.introToc ? { ...existing.introToc, enabled: showIntroToc } : undefined;
    if (tocEditorEl && showIntroToc && tocEditorEl.querySelector("#toc-title-input")) {
      const badgeVal = (tocEditorEl.querySelector("#toc-badge-input")?.value || "").trim();
      const titleVal = (tocEditorEl.querySelector("#toc-title-input")?.value || "").trim();
      const summaryVal = (tocEditorEl.querySelector("#toc-summary-input")?.value || "").trim();
      const itemRows = tocEditorEl.querySelectorAll(".intro-toc-item-row");
      const items = [];
      itemRows.forEach((r) => {
        const t = (r.querySelector(".toc-item-title-input")?.value || "").trim();
        const d = (r.querySelector(".toc-item-desc-input")?.value || "").trim();
        if (t || d) {
          items.push({ title: t || "주요 단계", description: d || "" });
        }
      });
      const fallbackToc = deps.deriveDefaultIntroToc?.({ ...existing, cues });
      introToc = {
        enabled: showIntroToc,
        badge: badgeVal || fallbackToc.badge,
        title: titleVal || fallbackToc.title,
        summary: summaryVal || fallbackToc.summary,
        items: items.length > 0 ? items : fallbackToc.items,
      };
    }

    const briefHintVal = (document.getElementById("narration-brief-hint")?.value || "").trim();
    return {
      slug: studioState.selectedScenario,
      style: styleSelect ? styleSelect.value : existing.style || "manual",
      voice: voiceSelect ? voiceSelect.value : existing.voice || "ko-KR-SunHiNeural",
      pitch: pitchSelect ? pitchSelect.value : existing.pitch || "+0Hz",
      rate: rateSelect ? rateSelect.value : existing.rate || "+5%",
      enabled: enabledToggle ? enabledToggle.checked : true,
      showSubtitles: subtitleToggle ? subtitleToggle.checked : true,
      showIntroToc,
      ...(briefHintVal ? { briefHint: briefHintVal } : {}),
      ...(introToc ? { introToc } : {}),
      ...(existing.siteBrand ? { siteBrand: existing.siteBrand } : {}),
      ...(existing.introBakedIntoVideo !== undefined ? { introBakedIntoVideo: existing.introBakedIntoVideo } : {}),
      ...(existing.bakedIntroDurationMs !== undefined ? { bakedIntroDurationMs: existing.bakedIntroDurationMs } : {}),
      ...(existing._bakedSlideSig ? { _bakedSlideSig: existing._bakedSlideSig } : {}),
      ...(Array.isArray(existing.mergedFromSlugs) ? { mergedFromSlugs: existing.mergedFromSlugs } : {}),
      updatedAt: new Date().toISOString(),
      cues,
    };
  }

  async function handleGenerateNarration() {
    if (!studioState.selectedScenario) {
      showAppAlert("먼저 좌측에서 시나리오를 선택해주세요.");
      return;
    }
    const btn = document.getElementById("btn-generate-narration");
    const style = document.getElementById("narration-style-select")?.value || "manual";
    const voice = document.getElementById("narration-voice-select")?.value || "ko-KR-SunHiNeural";
    const pitch = document.getElementById("narration-pitch-select")?.value || STYLE_RECOMMENDED_PITCH[style] || "+0Hz";
    const rate = document.getElementById("narration-rate-select")?.value || "+5%";
    const enabled = document.getElementById("narration-enabled-toggle")?.checked ?? true;
    const showSubtitles = document.getElementById("narration-subtitle-toggle")?.checked ?? true;
    const showIntroToc = document.getElementById("narration-toc-toggle")?.checked ?? true;
    const briefHint = (document.getElementById("narration-brief-hint")?.value || "").trim();

    if (btn) {
      btn.disabled = true;
      btn.innerHTML = `${uiIcon("clock")}<span>대본·음성 생성 중...</span>`;
    }
    deps.stopRealtimeHoldAndAudio?.();
    await deps.releaseVideoFileLock?.();
    try {
      const res = await fetch(`/api/narration/${studioState.selectedScenario}/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ style, voice, pitch, rate, enabled, showSubtitles, showIntroToc, briefHint }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "생성 실패");

      if (studioState.scenarioDetailsCache[studioState.selectedScenario]) {
        markLocalScenarioMutation(studioState.selectedScenario);
        studioState.scenarioDetailsCache[studioState.selectedScenario].narration = data.narration;
        studioState.scenarioDetailsCache[studioState.selectedScenario]._narrationLintReport = data.lintReport || null;
        if (data.moments) {
          studioState.scenarioDetailsCache[studioState.selectedScenario].moments = data.moments;
        }
        if (data.editPlan) {
          studioState.scenarioDetailsCache[studioState.selectedScenario].editPlan = data.editPlan;
        } else if (studioState.scenarioDetailsCache[studioState.selectedScenario].editPlan) {
          studioState.scenarioDetailsCache[studioState.selectedScenario].editPlan.narration = data.narration;
        }
        deps.syncScenarioTimelineInMemory?.(studioState.scenarioDetailsCache[studioState.selectedScenario]);
        if (!deps.isBlurEditingBusy?.()) {
          deps.loadBlurRegionsForScenario?.(studioState.selectedScenario, studioState.scenarioDetailsCache[studioState.selectedScenario].editPlan?.blurRegions);
        }
      }
      window.__forcePreviewIntroToc = false;
      await deps.clearNarrationUnapplied?.();
      deps.setVideoMode?.("raw", studioState.scenarioDetailsCache[studioState.selectedScenario]);
      renderNarrationStudio(studioState.scenarioDetailsCache[studioState.selectedScenario]);
      deps.renderTimelineVisual?.(studioState.scenarioDetailsCache[studioState.selectedScenario]);
      deps.renderMomentsStepList?.(studioState.scenarioDetailsCache[studioState.selectedScenario]);
      deps.updateJsonViewer?.("narration");
      deps.fetchScenarios?.();
    } catch (err) {
      showAppAlert(`나레이션 생성 오류: ${err.message}`);
    } finally {
      deps.restoreVideoFileLockIfReleased?.();
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = `${uiIcon("sparkles")}<span>AI 대본 생성</span>`;
      }
    }
  }

  function insertNarrationCueRelative(targetIdx, position) {
    if (!studioState.selectedScenario) return;
    const current = collectNarrationFromUI();
    const cues = current.cues;
    const refCue = cues[targetIdx];
    if (!refCue) return;

    const refAnchor = refCue.videoStartMs ?? refCue.startMs ?? 200;
    let newStartMs = 200;
    let insertIndex = targetIdx;

    if (position === "before") {
      if (targetIdx === 0 && refCue.isIntro) {
        showAppAlert("오프닝 슬라이드(#1) 앞에는 새 대본 구간을 추가할 수 없습니다. 오프닝 바로 뒤에는 [+아래]를 사용해주세요.");
        return;
      }
      const prevCue = targetIdx > 0 ? cues[targetIdx - 1] : null;
      const prevAnchor = prevCue ? prevCue.videoStartMs ?? prevCue.startMs ?? 0 : 0;
      if (!prevCue) {
        newStartMs = Math.max(100, Math.round(refAnchor / 2));
        if (refAnchor < 1200) {
          refCue.videoStartMs = Math.max(refAnchor, newStartMs + 800);
        }
      } else {
        newStartMs = Math.round((prevAnchor + refAnchor) / 2);
      }
      insertIndex = targetIdx;
    } else {
      const nextCue = targetIdx < cues.length - 1 ? cues[targetIdx + 1] : null;
      const nextAnchor = nextCue ? nextCue.videoStartMs ?? nextCue.startMs ?? refAnchor + 2500 : null;
      if (!nextCue) {
        newStartMs = refAnchor + 2000;
      } else {
        newStartMs = Math.round((refAnchor + nextAnchor) / 2);
      }
      insertIndex = targetIdx + 1;
    }

    cues.splice(insertIndex, 0, {
      id: insertIndex + 1,
      videoStartMs: newStartMs,
      startMs: newStartMs,
      endMs: newStartMs + 2400,
      text: "",
      isIntro: insertIndex === 0 && newStartMs <= 600,
      holdAtStart: true,
      extraHoldMs: 0,
    });

    current.cues = cues.map((c, idx) => ({ ...c, id: idx + 1 }));
    if (studioState.scenarioDetailsCache[studioState.selectedScenario]) {
      studioState.scenarioDetailsCache[studioState.selectedScenario].narration = current;
      deps.syncScenarioTimelineInMemory?.(studioState.scenarioDetailsCache[studioState.selectedScenario]);
    }
    deps.markNarrationUnapplied?.("새 대본 구간이 추가되었습니다. 문장 입력 후 [지금 영상에 즉시 반영] 또는 [💾 대본 저장 & 재합성]을 눌러주세요.");
    renderNarrationStudio(studioState.scenarioDetailsCache[studioState.selectedScenario], insertIndex);
    deps.renderTimelineVisual?.(studioState.scenarioDetailsCache[studioState.selectedScenario]);
  }

  function handleAddNarrationIntro() {
    if (!studioState.selectedScenario) return;
    const current = collectNarrationFromUI();
    const style = document.getElementById("narration-style-select")?.value || current.style || "manual";
    const introStartMs = 200;
    const introEndMs = 2800;

    if (current.cues.length > 0 && (current.cues[0].videoStartMs ?? current.cues[0].startMs) < 500) {
      current.cues[0].videoStartMs = Math.max(800, current.cues[0].videoStartMs || 800);
    }

    current.cues.unshift({
      id: 1,
      videoStartMs: introStartMs,
      startMs: introStartMs,
      endMs: introEndMs,
      text: deps.getOpeningTemplateByStyle?.(style),
      isIntro: true,
      extraHoldMs: 0,
    });
    current.cues = current.cues.map((c, idx) => ({ ...c, id: idx + 1 }));

    if (studioState.scenarioDetailsCache[studioState.selectedScenario]) {
      studioState.scenarioDetailsCache[studioState.selectedScenario].narration = current;
      deps.syncScenarioTimelineInMemory?.(studioState.scenarioDetailsCache[studioState.selectedScenario]);
    }
    deps.markNarrationUnapplied?.("오프닝 대본 구간이 추가되었습니다. 음성(TTS) 및 슬라이드 합성을 위해 [지금 영상에 즉시 반영]을 눌러주세요.", {
      needsSlideBake: true,
    });
    renderNarrationStudio(studioState.scenarioDetailsCache[studioState.selectedScenario], 0);
    deps.renderTimelineVisual?.(studioState.scenarioDetailsCache[studioState.selectedScenario]);
  }

  function handleAddNarrationCue() {
    if (!studioState.selectedScenario) return;
    const current = collectNarrationFromUI();
    const details = studioState.scenarioDetailsCache[studioState.selectedScenario];
    const bakedIntroMs = current?.introBakedIntoVideo ? Number(current.bakedIntroDurationMs || 0) : 0;
    const rawTotalMs =
      studioState.currentVideoMode === "raw" && document.getElementById("demo-video-player") && Number.isFinite(document.getElementById("demo-video-player").duration) && document.getElementById("demo-video-player").duration > 0
        ? Math.round(document.getElementById("demo-video-player").duration * 1000)
        : Number(details?.moments?.metadata?.totalDurationMs || 0);
    const rawSecNow = deps.getCurrentRawVideoTimeSec?.();
    const hasPlayhead =
      document.getElementById("demo-video-player") && Number.isFinite(document.getElementById("demo-video-player").currentTime) && (document.getElementById("demo-video-player").currentTime > 0.1 || current.cues.length > 0);
    const playheadMs = hasPlayhead ? Math.round(rawSecNow * 1000) : null;

    let nextStartMs;
    let insertIndex = current.cues.length;

    if (playheadMs !== null) {
      const minMs = bakedIntroMs > 0 ? bakedIntroMs + 100 : 100;
      const maxMs = rawTotalMs > minMs + 200 ? rawTotalMs - 200 : Number.MAX_SAFE_INTEGER;
      nextStartMs = Math.min(maxMs, Math.max(minMs, playheadMs));
      const foundIdx = current.cues.findIndex((c) => (c.videoStartMs ?? c.startMs) > nextStartMs);
      insertIndex = foundIdx === -1 ? current.cues.length : foundIdx;
    } else {
      const lastCue = current.cues[current.cues.length - 1];
      nextStartMs = lastCue ? (lastCue.videoStartMs ?? lastCue.startMs) + 2000 : Math.max(200, bakedIntroMs + 200);
      insertIndex = current.cues.length;
    }

    current.cues.splice(insertIndex, 0, {
      id: insertIndex + 1,
      videoStartMs: nextStartMs,
      startMs: nextStartMs,
      endMs: nextStartMs + 2500,
      text: "",
      isIntro: insertIndex === 0 && nextStartMs <= 600 && bakedIntroMs === 0,
      holdAtStart: true,
      extraHoldMs: 0,
    });
    current.cues = current.cues.map((c, idx) => ({ ...c, id: idx + 1 }));

    if (studioState.scenarioDetailsCache[studioState.selectedScenario]) {
      studioState.scenarioDetailsCache[studioState.selectedScenario].narration = current;
      deps.syncScenarioTimelineInMemory?.(studioState.scenarioDetailsCache[studioState.selectedScenario]);
    }
    deps.markNarrationUnapplied?.("새 대본 구간이 추가되었습니다. 문장 입력 후 [지금 영상에 즉시 반영] 또는 [💾 대본 저장 & 재합성]을 눌러주세요.");
    renderNarrationStudio(studioState.scenarioDetailsCache[studioState.selectedScenario], insertIndex);
    deps.renderTimelineVisual?.(studioState.scenarioDetailsCache[studioState.selectedScenario]);
  }

  async function handleSaveNarration() {
    if (!studioState.selectedScenario) return;
    const btn = document.getElementById("btn-save-narration");
    const narration = collectNarrationFromUI({ sortByStartTime: true });
    const prevSec = document.getElementById("demo-video-player") && Number.isFinite(document.getElementById("demo-video-player").currentTime) ? document.getElementById("demo-video-player").currentTime : 0;

    if (btn) {
      btn.disabled = true;
      btn.innerHTML = `${uiIcon("clock")}<span>재합성 중...</span>`;
    }
    deps.startStudioInlineProgress?.("narration-save", "1/4 대본 저장 준비 중...");
    deps.stopRealtimeHoldAndAudio?.();
    await deps.releaseVideoFileLock?.();
    let saveSucceeded = false;
    try {
      const res = await fetch(`/api/narration/${studioState.selectedScenario}/save`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          narration,
          synthesize: true,
          bakeSlide: Boolean(studioState.unappliedNarrationState.needsSlideBake),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "저장 실패");

      await deps.clearNarrationUnapplied?.();

      if (studioState.scenarioDetailsCache[studioState.selectedScenario]) {
        markLocalScenarioMutation(studioState.selectedScenario);
        const prevSig = studioState.scenarioDetailsCache[studioState.selectedScenario].narration?._bakedSlideSig;
        studioState.scenarioDetailsCache[studioState.selectedScenario].narration = data.narration;
        if (data.moments) {
          studioState.scenarioDetailsCache[studioState.selectedScenario].moments = data.moments;
        }
        if (data.editPlan) {
          studioState.scenarioDetailsCache[studioState.selectedScenario].editPlan = data.editPlan;
        } else if (studioState.scenarioDetailsCache[studioState.selectedScenario].editPlan) {
          studioState.scenarioDetailsCache[studioState.selectedScenario].editPlan.narration = data.narration;
        }
        deps.syncScenarioTimelineInMemory?.(studioState.scenarioDetailsCache[studioState.selectedScenario]);
        deps.loadBlurRegionsForScenario?.(studioState.selectedScenario, studioState.scenarioDetailsCache[studioState.selectedScenario].editPlan?.blurRegions);
        if (
          (data.narration?._bakedSlideSig && data.narration._bakedSlideSig !== prevSig) ||
          data.renderedVideoUpdated ||
          document.getElementById("demo-video-player")?.dataset?.fileLockReleased === "1"
        ) {
          deps.setVideoMode?.(studioState.currentVideoMode, studioState.scenarioDetailsCache[studioState.selectedScenario], studioState.unappliedNarrationState.renderInfo);
          if (document.getElementById("demo-video-player") && prevSec > 0.5) {
            document.getElementById("demo-video-player").addEventListener(
              "loadedmetadata",
              () => {
                document.getElementById("demo-video-player").currentTime = Math.min(prevSec, Math.max(0, (document.getElementById("demo-video-player").duration || prevSec) - 0.2));
              },
              { once: true }
            );
          }
        }
      }
      saveSucceeded = true;
      renderNarrationStudio(studioState.scenarioDetailsCache[studioState.selectedScenario]);
      deps.renderTimelineVisual?.(studioState.scenarioDetailsCache[studioState.selectedScenario]);
      deps.renderMomentsStepList?.(studioState.scenarioDetailsCache[studioState.selectedScenario]);
      deps.updateJsonViewer?.("narration");
      deps.fetchScenarios?.();
    } catch (err) {
      showAppAlert(`대본 저장 오류: ${err.message}`);
    } finally {
      deps.restoreVideoFileLockIfReleased?.();
      deps.stopStudioInlineProgress?.("narration-save", saveSucceeded);
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = `${uiIcon("save")}<span>저장 &amp; 재합성</span>`;
      }
    }
  }

  let cachedNarrationStyleGuide = null;

  function renderNarrationLintBanner(report) {
    const el = document.getElementById("narration-lint-banner");
    if (!el) return;
    if (!report) {
      el.classList.add("hidden");
      el.innerHTML = "";
      return;
    }
    const warnings = Array.isArray(report.warnings) ? report.warnings : [];
    el.classList.remove("hidden");
    if (warnings.length === 0) {
      el.classList.add("lint-ok");
      el.innerHTML = `✅ <strong>대본 품질 진단 통과</strong> · 큐 ${report.cueCount}개 · 최대 무음 간격 ${(report.maxSilenceGapMs / 1000).toFixed(1)}s · 자동홀드 ${report.autoHoldCueCount}건`;
    } else {
      el.classList.remove("lint-ok");
      el.innerHTML = `⚠️ <strong>대본 품질 진단 (${warnings.length}건)</strong> · 최대 무음 ${(report.maxSilenceGapMs / 1000).toFixed(1)}s<br>${warnings.map((w) => `• ${escapeHtmlAttr(w)}`).join("<br>")}`;
    }
  }

  async function loadAndRenderStyleGuideDrawer() {
    const drawer = document.getElementById("narration-style-guide-drawer");
    if (!drawer) return;
    drawer.innerHTML = `<div style="font-size:12px; color:var(--text-3);">스타일 가이드 불러오는 중...</div>`;
    try {
      const res = await fetch("/api/narration-style");
      const data = await res.json();
      cachedNarrationStyleGuide = data.guide || { glossary: [], customRules: [], examples: [] };
      renderStyleGuideDrawerContent(drawer, cachedNarrationStyleGuide);
    } catch (err) {
      drawer.innerHTML = `<div style="font-size:12px; color:var(--fail);">스타일 가이드 로드 실패: ${escapeHtmlAttr(err.message)}</div>`;
    }
  }

  function renderStyleGuideDrawerContent(drawer, guide) {
    const glossaryText = (guide.glossary || []).map((g) => `${g.from} => ${g.to}`).join("\n");
    const rulesText = (guide.customRules || []).join("\n");
    const examplesCount = (guide.examples || []).length;

    drawer.innerHTML = `
      <div class="style-guide-head">
        <div class="style-guide-title">✨ 누적 스타일 학습 가이드 (Few-Shot 예시 ${examplesCount}쌍 적용 중)</div>
        <div style="display:flex; gap:6px; flex-wrap:wrap;">
          <button type="button" class="btn btn-sm btn-inspector-subtle" id="btn-extract-style-guide">📥 내 수정 이력에서 자동 추출</button>
          <button type="button" class="btn btn-sm btn-primary" id="btn-save-style-guide">💾 스타일 가이드 저장</button>
        </div>
      </div>
      <div class="style-guide-grid">
        <div class="style-guide-field">
          <label>용어 통일 사전 (한 줄에 <code>원래말 => 바꿀말</code>)</label>
          <textarea id="style-guide-glossary" class="style-guide-textarea" placeholder="타임라인 => 진행내역&#10;협업 모듈 => 협업 도구">${escapeHtmlAttr(glossaryText)}</textarea>
        </div>
        <div class="style-guide-field">
          <label>선호 문체 규칙 (한 줄에 하나씩)</label>
          <textarea id="style-guide-rules" class="style-guide-textarea" placeholder="선택 가능한 필터·정렬 옵션은 '~할 수 있습니다'로 안내한다.">${escapeHtmlAttr(rulesText)}</textarea>
        </div>
      </div>
    `;

    drawer.querySelector("#btn-extract-style-guide")?.addEventListener("click", async () => {
      const btn = drawer.querySelector("#btn-extract-style-guide");
      if (btn) btn.disabled = true;
      try {
        const res = await fetch("/api/narration-style/extract", { method: "POST" });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "추출 실패");
        cachedNarrationStyleGuide = data.guide;
        renderStyleGuideDrawerContent(drawer, data.guide);
        showAppAlert(`${data.scannedScenarios}개 수정 이력 시나리오에서 예시 ${data.extractedExamplesCount}쌍과 용어 사전을 학습했습니다.`);
      } catch (err) {
        showAppAlert(`스타일 추출 실패: ${err.message}`);
      } finally {
        if (btn) btn.disabled = false;
      }
    });

    drawer.querySelector("#btn-save-style-guide")?.addEventListener("click", async () => {
      const rawGlossary = drawer.querySelector("#style-guide-glossary")?.value || "";
      const rawRules = drawer.querySelector("#style-guide-rules")?.value || "";
      const glossary = rawGlossary
        .split(/\r?\n/)
        .map((line) => {
          const parts = line.split("=>");
          if (parts.length < 2) return null;
          const from = parts[0].trim();
          const to = parts.slice(1).join("=>").trim();
          return from && to ? { from, to } : null;
        })
        .filter(Boolean);
      const customRules = rawRules
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);

      try {
        const res = await fetch("/api/narration-style", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            glossary,
            customRules,
            examples: cachedNarrationStyleGuide?.examples || [],
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "저장 실패");
        cachedNarrationStyleGuide = data.guide;
        renderStyleGuideDrawerContent(drawer, data.guide);
        showAppAlert("스타일 가이드가 저장되었습니다. 다음 [AI 대본 생성]부터 자동 반영됩니다.");
      } catch (err) {
        showAppAlert(`저장 실패: ${err.message}`);
      }
    });
  }

  function isAutoTtsBusy() {
    return Boolean(autoTtsInFlight || autoTtsSynthTimer);
  }

  function isAutoTtsInFlight() {
    return Boolean(autoTtsInFlight);
  }

  function resetOpenCueTools() {
    openCueToolsIdx = null;
  }

  function bindEvents() {
    const narrationStyleSelect = document.getElementById("narration-style-select");
    const narrationPitchSelect = document.getElementById("narration-pitch-select");
    const narrationVoiceSelect = document.getElementById("narration-voice-select");
    const narrationRateSelect = document.getElementById("narration-rate-select");
    if (narrationStyleSelect && narrationPitchSelect) {
      narrationStyleSelect.addEventListener("change", () => {
        const recPitch = STYLE_RECOMMENDED_PITCH[narrationStyleSelect.value];
        if (recPitch) {
          narrationPitchSelect.value = recPitch;
        }
        if (typeof updateVoiceOptionsSummaryUI === "function") updateVoiceOptionsSummaryUI();
        const hasCues = document.querySelectorAll("#narration-cues-container .narration-cue-row").length > 0;
        if (hasCues) runAutoSynthesizeAndFitNow();
      });
    }
    [narrationVoiceSelect, narrationRateSelect, narrationPitchSelect].forEach((sel) => {
      if (sel) {
        sel.addEventListener("change", () => {
          if (typeof updateVoiceOptionsSummaryUI === "function") updateVoiceOptionsSummaryUI();
          const hasCues = document.querySelectorAll("#narration-cues-container .narration-cue-row").length > 0;
          if (hasCues) runAutoSynthesizeAndFitNow();
        });
      }
    });

    const narrationEnabledToggle = document.getElementById("narration-enabled-toggle");
    const narrationSubtitleToggle = document.getElementById("narration-subtitle-toggle");
    const narrationTocToggle = document.getElementById("narration-toc-toggle");
    [narrationEnabledToggle, narrationSubtitleToggle, narrationTocToggle].forEach((chk) => {
      if (chk) {
        chk.addEventListener("change", () => {
          if (!studioState.selectedScenario || !studioState.scenarioDetailsCache[studioState.selectedScenario]) return;
          const updated = collectNarrationFromUI({ sortByStartTime: false });
          studioState.scenarioDetailsCache[studioState.selectedScenario].narration = updated;
          if (studioState.scenarioDetailsCache[studioState.selectedScenario].editPlan) {
            studioState.scenarioDetailsCache[studioState.selectedScenario].editPlan.narration = updated;
          }
          deps.renderIntroTocEditor?.(studioState.scenarioDetailsCache[studioState.selectedScenario], updated);
          deps.updateVideoPlaybackSync?.();
          deps.updateJsonViewer?.("narration");
          deps.markNarrationUnapplied?.("음성·자막·목차 표시 설정이 변경되었습니다. 영상에 반영하려면 [지금 영상에 즉시 반영]을 눌러주세요.", {
            needsSlideBake: chk === narrationTocToggle,
          });
          saveNarrationTimingQuick();
        });
      }
    });

    const btnGenerateNarration = document.getElementById("btn-generate-narration");
    if (btnGenerateNarration) {
      btnGenerateNarration.addEventListener("click", handleGenerateNarration);
    }

    const btnAddNarrationIntro = document.getElementById("btn-add-narration-intro");
    if (btnAddNarrationIntro) {
      btnAddNarrationIntro.addEventListener("click", handleAddNarrationIntro);
    }

    const btnAddNarrationCue = document.getElementById("btn-add-narration-cue");
    if (btnAddNarrationCue) {
      btnAddNarrationCue.addEventListener("click", handleAddNarrationCue);
    }

    const btnSaveNarration = document.getElementById("btn-save-narration");
    if (btnSaveNarration) {
      btnSaveNarration.addEventListener("click", handleSaveNarration);
    }

    // UI Diet Collapsible Toolbars & Drawers (Cut Editor / Voice Options / Intro TOC / Brand)

    const btnToggleVoiceOptions = document.getElementById("btn-toggle-voice-options");
    const voiceOptionsDrawer = document.getElementById("narration-voice-options-drawer");
    if (btnToggleVoiceOptions && voiceOptionsDrawer) {
      btnToggleVoiceOptions.addEventListener("click", () => {
        const isOpen = voiceOptionsDrawer.classList.contains("hidden");
        voiceOptionsDrawer.classList.toggle("hidden", !isOpen);
        btnToggleVoiceOptions.classList.toggle("active", isOpen);
      });
    }

    for (const selId of ["narration-voice-select", "narration-rate-select", "narration-style-select", "narration-pitch-select"]) {
      const selEl = document.getElementById(selId);
      if (selEl) {
        selEl.addEventListener("change", updateVoiceOptionsSummaryUI);
      }
    }
    updateVoiceOptionsSummaryUI();


    const btnToggleStyleGuideDrawer = document.getElementById("btn-toggle-style-guide-drawer");
    if (btnToggleStyleGuideDrawer) {
      btnToggleStyleGuideDrawer.addEventListener("click", async () => {
        const drawer = document.getElementById("narration-style-guide-drawer");
        if (!drawer) return;
        const willOpen = drawer.classList.contains("hidden");
        drawer.classList.toggle("hidden", !willOpen);
        btnToggleStyleGuideDrawer.classList.toggle("active", willOpen);
        btnToggleStyleGuideDrawer.innerHTML = `<svg class="ui-icon-sm"><use href="#ico-sparkles"></use></svg><span>스타일 학습</span> <span class="drawer-caret">${willOpen ? "▴" : "▾"}</span>`;
        if (willOpen) {
          await loadAndRenderStyleGuideDrawer();
        }
      });
    }
  }

  return {
    syncCueTextareaHeight,
    syncAllCueTextareaHeights,
    saveNarrationTimingQuick,
    runAutoSynthesizeAndFitNow,
    scheduleAutoSynthesizeAndFit,
    buildCueSyncBadgeHtml,
    updateVoiceOptionsSummaryUI,
    renderNarrationStudio,
    collectNarrationFromUI,
    handleGenerateNarration,
    insertNarrationCueRelative,
    handleAddNarrationIntro,
    handleAddNarrationCue,
    handleSaveNarration,
    renderNarrationLintBanner,
    loadAndRenderStyleGuideDrawer,
    renderStyleGuideDrawerContent,
    isAutoTtsBusy,
    isAutoTtsInFlight,
    resetOpenCueTools,
    bindEvents,
  };
}
