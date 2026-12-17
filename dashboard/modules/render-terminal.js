// Background Render Dock, SSE Stream & Interactive Terminal Controller
import { escapeHtmlAttr, showAppAlert } from "./dialogs.js";
import { studioState, uiIcon } from "./studio-state.js";

export function createRenderTerminalController(deps) {
  let sseSource = null;
  let lastCompletedRenderTask = null;
  let renderDockDismissedTaskId = null;
  let mergeDockDismissed = false;
  let lastDockActivityKind = "render";

  function markMergeStarted() {
    mergeDockDismissed = false;
    lastDockActivityKind = "merge";
  }

  async function handleRenderVideo(targetSlug = null) {
    const slug = targetSlug || document.getElementById("slug-input").value.trim() || studioState.currentSlug || studioState.selectedScenario;
    if (!slug) {
      showAppAlert("렌더링할 시나리오를 선택하거나 Slug를 입력해주세요.");
      return;
    }

    // Pre-check scenario details
    const details = studioState.scenarioDetailsCache[slug];
    if (details && !details.hasVideo) {
      showAppAlert(`'${slug}' 시나리오의 원본 녹화 비디오가 없습니다.\n먼저 [브라우저 녹화 실행] 또는 [즉시 재녹화]로 녹화를 완료해주세요.`);
      return;
    }

    const fps = document.getElementById("render-fps-select") && document.getElementById("render-fps-select").value === "60" ? 60 : 30;
    renderDockDismissedTaskId = null;

    try {
      const res = await fetch("/api/render/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ slug, fps }),
      });

      const data = await res.json();
      if (!data.success) {
        throw new Error(data.error || "렌더링 요청 실패");
      }

      if (data.task && (data.task.status === "running" || !studioState.activeRenderTask)) {
        studioState.activeRenderTask = data.task;
      }
      if (Array.isArray(data.queue)) {
        studioState.renderQueueList = data.queue;
      }
      updateRenderUI(true);
    } catch (err) {
      showAppAlert(`❌ 백그라운드 렌더링 시작 실패: ${err.message}`);
    }
  }

  async function handleStopRender(slug = null) {
    try {
      const res = await fetch("/api/render/stop", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(slug ? { slug } : {}),
      });
      const data = await res.json();
      studioState.activeRenderTask = data.task || null;
      studioState.renderQueueList = Array.isArray(data.queue) ? data.queue : [];
      updateRenderUI(true);
    } catch (err) {
      console.error("Failed to stop background render:", err);
    }
  }

  function updateRenderUI(forceRebuildCards = false) {
    const isRunning =
      studioState.activeRenderTask && (studioState.activeRenderTask.status === "running" || studioState.activeRenderTask.status === "queued");

    if (document.getElementById("btn-player-render")) {
      if (isRunning && studioState.selectedScenario && studioState.activeRenderTask.slug === studioState.selectedScenario) {
        const pct = Number(studioState.activeRenderTask.progress || 0);
        document.getElementById("btn-player-render").innerHTML = `<svg class="ui-icon-sm"><use href="#ico-clock"></use></svg><span>렌더링 중 (${pct}%)</span>`;
        document.getElementById("btn-player-render").disabled = true;
      } else if (
        studioState.selectedScenario &&
        Array.isArray(studioState.renderQueueList) &&
        studioState.renderQueueList.some((q) => q && q.slug === studioState.selectedScenario)
      ) {
        document.getElementById("btn-player-render").innerHTML = '<svg class="ui-icon-sm"><use href="#ico-clock"></use></svg><span>대기열 등록됨</span>';
        document.getElementById("btn-player-render").disabled = true;
      } else if (isRunning) {
        document.getElementById("btn-player-render").innerHTML = '<svg class="ui-icon-sm"><use href="#ico-film"></use></svg><span>MP4 렌더링 (대기열)</span>';
        document.getElementById("btn-player-render").disabled = false;
      } else {
        document.getElementById("btn-player-render").innerHTML = '<svg class="ui-icon-sm"><use href="#ico-film"></use></svg><span>MP4 렌더링</span>';
        document.getElementById("btn-player-render").disabled = false;
      }
    }

    if (forceRebuildCards) {
      deps.renderScenarioList?.();
    } else if (isRunning && studioState.activeRenderTask.slug) {
      const cardBadge = document.querySelector(
        `.status-tag[data-render-badge="${CSS.escape(studioState.activeRenderTask.slug)}"]`
      );
      if (cardBadge) {
        cardBadge.innerHTML = `${uiIcon("clock", "xs")}<span>렌더링 ${studioState.activeRenderTask.progress || 0}%</span>`;
      }
    }

    const playerLiveBadge = document.getElementById("player-live-render-badge");
    if (playerLiveBadge && isRunning && studioState.activeRenderTask.slug === studioState.selectedScenario) {
      playerLiveBadge.innerHTML = `${uiIcon("clock", "xs")}<span>렌더링 ${studioState.activeRenderTask.progress || 0}% (${studioState.activeRenderTask.fps || 30}fps)</span>`;
    }

    if (!document.getElementById("background-render-dock")) return;

    if (isRunning) {
      lastDockActivityKind = "render";
      document.getElementById("background-render-dock").classList.remove("hidden", "dock-completed", "dock-failed");
      const pct = Math.min(100, Math.max(0, Number(studioState.activeRenderTask.progress || 0)));
      if (document.getElementById("render-dock-title")) document.getElementById("render-dock-title").textContent = "백그라운드 렌더링 진행 중";
      if (document.getElementById("render-dock-slug")) document.getElementById("render-dock-slug").textContent = studioState.activeRenderTask.slug || "-";
      if (document.getElementById("render-dock-fps")) document.getElementById("render-dock-fps").textContent = `${studioState.activeRenderTask.fps || 30}fps`;
      if (document.getElementById("render-dock-queue")) {
        const qLen = Array.isArray(studioState.renderQueueList) ? studioState.renderQueueList.length : 0;
        document.getElementById("render-dock-queue").textContent = `대기 ${qLen}`;
        document.getElementById("render-dock-queue").classList.toggle("hidden", qLen === 0);
      }
      if (document.getElementById("render-dock-progress-fill")) {
        document.getElementById("render-dock-progress-fill").style.width = `${pct}%`;
      }
      if (document.getElementById("render-dock-detail")) {
        const framesText =
          studioState.activeRenderTask.totalFrames > 0
            ? `${studioState.activeRenderTask.renderedFrames || 0}/${studioState.activeRenderTask.totalFrames}f`
            : "번들 준비 중";
        document.getElementById("render-dock-detail").textContent = `${pct}% (${framesText}) · 다른 시나리오 녹화/편집 가능`;
      }
      if (document.getElementById("btn-stop-render-dock")) {
        document.getElementById("btn-stop-render-dock").classList.remove("hidden");
        document.getElementById("btn-stop-render-dock").disabled = false;
      }
      if (document.getElementById("btn-open-rendered-dock")) document.getElementById("btn-open-rendered-dock").classList.add("hidden");
      if (document.getElementById("btn-download-render-dock")) document.getElementById("btn-download-render-dock").classList.add("hidden");
      if (document.getElementById("btn-close-render-dock")) document.getElementById("btn-close-render-dock").classList.add("hidden");
      return;
    }

    if (studioState.activeMergeProgressState && studioState.activeMergeProgressState.status === "running") {
      lastDockActivityKind = "merge";
      document.getElementById("background-render-dock").classList.remove("hidden", "dock-completed", "dock-failed");
      const pct = Math.min(100, Math.max(0, Number(studioState.activeMergeProgressState.percent || 0)));
      if (document.getElementById("render-dock-title")) document.getElementById("render-dock-title").textContent = "영상 합치기 진행 중";
      if (document.getElementById("render-dock-slug")) document.getElementById("render-dock-slug").textContent = studioState.activeMergeProgressState.slug || "merged";
      if (document.getElementById("render-dock-fps")) document.getElementById("render-dock-fps").textContent = "병합";
      if (document.getElementById("render-dock-queue")) document.getElementById("render-dock-queue").classList.add("hidden");
      if (document.getElementById("render-dock-progress-fill")) {
        document.getElementById("render-dock-progress-fill").style.width = `${pct}%`;
      }
      if (document.getElementById("render-dock-detail")) {
        document.getElementById("render-dock-detail").textContent = `${pct}% · ${studioState.activeMergeProgressState.stage || "병합 처리 중..."}`;
      }
      if (document.getElementById("btn-stop-render-dock")) {
        document.getElementById("btn-stop-render-dock").classList.remove("hidden");
        document.getElementById("btn-stop-render-dock").disabled = false;
      }
      if (document.getElementById("btn-open-rendered-dock")) document.getElementById("btn-open-rendered-dock").classList.add("hidden");
      if (document.getElementById("btn-download-render-dock")) document.getElementById("btn-download-render-dock").classList.add("hidden");
      if (document.getElementById("btn-close-render-dock")) document.getElementById("btn-close-render-dock").classList.add("hidden");
      return;
    }

    if (
      lastDockActivityKind === "merge" &&
      studioState.activeMergeProgressState &&
      studioState.activeMergeProgressState.done &&
      !mergeDockDismissed
    ) {
      const mState = studioState.activeMergeProgressState;
      document.getElementById("background-render-dock").classList.remove("hidden");
      if (document.getElementById("render-dock-slug")) document.getElementById("render-dock-slug").textContent = mState.slug || "merged";
      if (document.getElementById("render-dock-fps")) document.getElementById("render-dock-fps").textContent = "병합";
      if (document.getElementById("render-dock-queue")) document.getElementById("render-dock-queue").classList.add("hidden");
      if (document.getElementById("btn-stop-render-dock")) document.getElementById("btn-stop-render-dock").classList.add("hidden");
      if (document.getElementById("btn-close-render-dock")) document.getElementById("btn-close-render-dock").classList.remove("hidden");

      if (mState.status === "completed") {
        document.getElementById("background-render-dock").classList.add("dock-completed");
        document.getElementById("background-render-dock").classList.remove("dock-failed");
        if (document.getElementById("render-dock-title")) document.getElementById("render-dock-title").textContent = "영상 합치기 완료";
        if (document.getElementById("render-dock-progress-fill")) document.getElementById("render-dock-progress-fill").style.width = "100%";
        const elapsedSec =
          mState.endTime && mState.startTime
            ? ((mState.endTime - mState.startTime) / 1000).toFixed(1)
            : null;
        if (document.getElementById("render-dock-detail")) {
          document.getElementById("render-dock-detail").textContent = elapsedSec
            ? `'${mState.slug}' 합치기 완료 (${elapsedSec}초 소요)`
            : `'${mState.slug}' 합치기 완료`;
        }
        if (document.getElementById("btn-open-rendered-dock")) {
          document.getElementById("btn-open-rendered-dock").classList.remove("hidden");
          document.getElementById("btn-open-rendered-dock").dataset.slug = mState.slug;
        }
        if (document.getElementById("btn-download-render-dock")) {
          document.getElementById("btn-download-render-dock").classList.remove("hidden");
          document.getElementById("btn-download-render-dock").href = `/api/download/${mState.slug}`;
          document.getElementById("btn-download-render-dock").download = `${mState.slug}-final.mp4`;
        }
      } else {
        document.getElementById("background-render-dock").classList.add("dock-failed");
        document.getElementById("background-render-dock").classList.remove("dock-completed");
        if (document.getElementById("render-dock-title")) {
          document.getElementById("render-dock-title").textContent =
            mState.status === "stopped" ? "영상 합치기 중지됨" : "영상 합치기 실패";
        }
        if (document.getElementById("render-dock-detail")) {
          document.getElementById("render-dock-detail").textContent =
            mState.stage ||
            (mState.status === "stopped"
              ? `'${mState.slug}' 병합이 중지되었습니다.`
              : `'${mState.slug}' 병합 중 오류가 발생했습니다.`);
        }
        if (document.getElementById("btn-open-rendered-dock")) document.getElementById("btn-open-rendered-dock").classList.add("hidden");
        if (document.getElementById("btn-download-render-dock")) document.getElementById("btn-download-render-dock").classList.add("hidden");
      }
      return;
    }

    if (lastCompletedRenderTask && renderDockDismissedTaskId !== lastCompletedRenderTask.id) {
      const doneTask = lastCompletedRenderTask;
      document.getElementById("background-render-dock").classList.remove("hidden");
      if (document.getElementById("render-dock-slug")) document.getElementById("render-dock-slug").textContent = doneTask.slug || "-";
      if (document.getElementById("render-dock-fps")) document.getElementById("render-dock-fps").textContent = `${doneTask.fps || 30}fps`;
      if (document.getElementById("render-dock-queue")) document.getElementById("render-dock-queue").classList.add("hidden");
      if (document.getElementById("btn-stop-render-dock")) document.getElementById("btn-stop-render-dock").classList.add("hidden");
      if (document.getElementById("btn-close-render-dock")) document.getElementById("btn-close-render-dock").classList.remove("hidden");

      if (doneTask.status === "completed") {
        document.getElementById("background-render-dock").classList.add("dock-completed");
        document.getElementById("background-render-dock").classList.remove("dock-failed");
        if (document.getElementById("render-dock-title")) document.getElementById("render-dock-title").textContent = "최종 MP4 렌더링 완료";
        if (document.getElementById("render-dock-progress-fill")) document.getElementById("render-dock-progress-fill").style.width = "100%";
        const elapsedSec =
          doneTask.endTime && doneTask.startTime
            ? ((doneTask.endTime - doneTask.startTime) / 1000).toFixed(1)
            : null;
        if (document.getElementById("render-dock-detail")) {
          document.getElementById("render-dock-detail").textContent = elapsedSec
            ? `'${doneTask.slug}' 합성 완료 (${elapsedSec}초 소요)`
            : `'${doneTask.slug}' 합성 완료`;
        }
        if (document.getElementById("btn-open-rendered-dock")) {
          document.getElementById("btn-open-rendered-dock").classList.remove("hidden");
          document.getElementById("btn-open-rendered-dock").dataset.slug = doneTask.slug;
        }
        if (document.getElementById("btn-download-render-dock")) {
          document.getElementById("btn-download-render-dock").classList.remove("hidden");
          document.getElementById("btn-download-render-dock").href = `/api/download/${doneTask.slug}`;
          document.getElementById("btn-download-render-dock").download = `${doneTask.slug}-final.mp4`;
        }
      } else {
        document.getElementById("background-render-dock").classList.add("dock-failed");
        document.getElementById("background-render-dock").classList.remove("dock-completed");
        if (document.getElementById("render-dock-title")) {
          document.getElementById("render-dock-title").textContent =
            doneTask.status === "stopped" ? "백그라운드 렌더링 취소됨" : "백그라운드 렌더링 실패";
        }
        if (document.getElementById("render-dock-detail")) {
          document.getElementById("render-dock-detail").textContent =
            doneTask.status === "stopped"
              ? `'${doneTask.slug}' 렌더링이 취소되었습니다.`
              : `'${doneTask.slug}' 렌더링 중 오류가 발생했습니다.`;
        }
        if (document.getElementById("btn-open-rendered-dock")) document.getElementById("btn-open-rendered-dock").classList.add("hidden");
        if (document.getElementById("btn-download-render-dock")) document.getElementById("btn-download-render-dock").classList.add("hidden");
      }
      return;
    }

    document.getElementById("background-render-dock").classList.add("hidden");
  }

  // 13. SSE for Terminal Logs & Isolated Background Render Events
  let sseHadDisconnect = false;
  function initSSE() {
    if (sseSource) sseSource.close();
    sseSource = new EventSource("/api/record/stream");

    sseSource.onopen = () => {
      if (sseHadDisconnect) {
        sseHadDisconnect = false;
        appendTerminalLog("🔌 서버 실시간 스트림이 재연결되었습니다.", "system-line");
        fetch("/api/render/status").then((r) => (r.ok ? r.json() : null)).then((d) => {
          if (d) {
            studioState.activeRenderTask = d.task || null;
            studioState.renderQueueList = Array.isArray(d.queue) ? d.queue : [];
            updateRenderUI(true);
          }
        }).catch(() => {});
        fetch("/api/video-edit/merge/status").then((r) => (r.ok ? r.json() : null)).then((d) => {
          if (d && d.job) {
            studioState.activeMergeProgressState = d.job;
            updateRenderUI(true);
          }
        }).catch(() => {});
      }
    };

    sseSource.onerror = () => {
      if (!sseHadDisconnect) {
        sseHadDisconnect = true;
        appendTerminalLog("⚠️ 실시간 연결이 끊겨 자동 재연결을 시도 중입니다...", "system-line");
      }
    };

    sseSource.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        if (data.type === "studio-job-progress") {
          if (data.jobType === "video-merge") {
            const isDone = Boolean(data.done);
            const mergeStatus =
              data.status || (isDone ? (data.error ? "failed" : "completed") : "running");
            mergeDockDismissed = false;
            lastDockActivityKind = "merge";
            studioState.activeMergeProgressState = {
              slug: data.slug || studioState.activeMergeProgressState?.slug || "merged-demo",
              percent: Number(data.percent ?? 0),
              stage: data.stage || "",
              status: mergeStatus,
              startTime: data.startTime || studioState.activeMergeProgressState?.startTime || Date.now(),
              endTime: data.endTime || (isDone ? Date.now() : undefined),
              done: isDone,
            };
            deps.updateStudioInlineProgress?.("video-merge", data.percent, data.stage, isDone);
            updateRenderUI(isDone);
            return;
          }
          if (!studioState.selectedScenario || !data.slug || data.slug === studioState.selectedScenario) {
            if (data.jobType === "narration-save" && deps.isAutoTtsInFlight?.()) {
              return;
            }
            deps.updateStudioInlineProgress?.(data.jobType, data.percent, data.stage, Boolean(data.done));
          }
          return;
        }
        if (data.type === "render-snapshot") {
          studioState.activeRenderTask = data.task || null;
          studioState.renderQueueList = Array.isArray(data.queue) ? data.queue : [];
          updateRenderUI(true);
          return;
        }
        if (data.type === "render-progress" || data.type === "render-log") {
          if (data.task) {
            studioState.activeRenderTask = data.task;
          } else if (studioState.activeRenderTask && (!data.slug || studioState.activeRenderTask.slug === data.slug)) {
            if (typeof data.percent === "number") studioState.activeRenderTask.progress = data.percent;
            if (typeof data.renderedFrames === "number") studioState.activeRenderTask.renderedFrames = data.renderedFrames;
            if (typeof data.totalFrames === "number") studioState.activeRenderTask.totalFrames = data.totalFrames;
          }
          if (Array.isArray(data.queue)) {
            studioState.renderQueueList = data.queue;
          }
          updateRenderUI(false);
          return;
        }
        if (data.type === "render-status") {
          const rTask = data.task;
          studioState.renderQueueList = Array.isArray(data.queue) ? data.queue : [];
          if (rTask && (rTask.status === "running" || rTask.status === "queued")) {
            if (
              rTask.status === "running" ||
              !studioState.activeRenderTask ||
              studioState.activeRenderTask.status !== "running" ||
              studioState.activeRenderTask.id === rTask.id
            ) {
              studioState.activeRenderTask = rTask;
            }
            updateRenderUI(true);
          } else if (rTask) {
            lastCompletedRenderTask = rTask;
            if (studioState.activeRenderTask && studioState.activeRenderTask.id === rTask.id) {
              studioState.activeRenderTask = null;
            }
            if (rTask.status === "completed") {
              delete studioState.scenarioDetailsCache[rTask.slug];
              deps.fetchScenarios?.();
              deps.fetchStatus?.();
              // If the user is currently viewing this exact scenario in Studio and not actively editing/playing, refresh its rendered view
              if (studioState.selectedScenario === rTask.slug) {
                const isUserPlaying = document.getElementById("demo-video-player") && !document.getElementById("demo-video-player").paused;
                const isNarrationDirty = Boolean(
                  document.getElementById("narration-unapplied-banner") &&
                    !document.getElementById("narration-unapplied-banner").classList.contains("hidden")
                );
                const isUserEditing = Boolean(deps.isBlurEditingBusy?.()) || isNarrationDirty;
                if (!isUserPlaying && !isUserEditing) {
                  deps.selectScenario?.(rTask.slug, "rendered");
                } else {
                  fetch(`/api/render/info/${rTask.slug}`)
                    .then((r) => (r.ok ? r.json() : null))
                    .then((rInfo) => {
                      if (rInfo && rInfo.exists && document.getElementById("btn-download-video")) {
                        document.getElementById("btn-download-video").classList.remove("hidden");
                        document.getElementById("btn-download-video").href = rInfo.downloadUrl;
                        document.getElementById("btn-download-video").download = `${rTask.slug}-final.mp4`;
                        const sizeMb = ((rInfo.fileSizeBytes || 0) / (1024 * 1024)).toFixed(1);
                        document.getElementById("btn-download-video").innerHTML = `${uiIcon("download")}<span>다운로드 <small>(${sizeMb}MB)</small></span>`;
                      }
                    })
                    .catch(() => { });
                }
              }
            }
            updateRenderUI(true);
          }
          return;
        }

        if (data.type === "log") {
          let lineClass = "";
          if (data.line.includes("[ERR]") || data.line.includes("오류") || data.line.includes("FAIL")) {
            lineClass = "log-error";
          } else if (data.line.includes("완료") || data.line.includes("SUCCESS")) {
            lineClass = "log-success";
          } else if (data.line.includes("[Sync]") || data.line.includes("보정")) {
            lineClass = "log-sync";
          } else if (data.line.includes("] click:") || data.line.includes("] type:")) {
            lineClass = "log-step";
          }
          appendTerminalLog(data.line, lineClass);

          if (data.line.includes("[Enter] 키를 눌러주세요") || data.line.includes("로그인을 완료해 주세요")) {
            if (document.getElementById("terminal-login-banner")) document.getElementById("terminal-login-banner").style.display = "flex";
          }
        } else if (data.type === "snapshot") {
          const livePulse = document.getElementById("terminal-live-pulse");
          if (data.task && data.task.logs) {
            if (document.getElementById("terminal-output")) document.getElementById("terminal-output").innerHTML = "";
            data.task.logs.forEach((l) => {
              let lineClass = "";
              if (l.includes("[ERR]") || l.includes("오류") || l.includes("FAIL")) {
                lineClass = "log-error";
              } else if (l.includes("완료") || l.includes("SUCCESS")) {
                lineClass = "log-success";
              } else if (l.includes("[Sync]") || l.includes("보정")) {
                lineClass = "log-sync";
              } else if (l.includes("] click:") || l.includes("] type:")) {
                lineClass = "log-step";
              }
              appendTerminalLog(l, lineClass);
              if (l.includes("[Enter] 키를 눌러주세요") || l.includes("로그인을 완료해 주세요")) {
                if (data.task.status === "running" && document.getElementById("terminal-login-banner")) {
                  document.getElementById("terminal-login-banner").style.display = "flex";
                }
              }
            });
            const isRunning = data.task.status === "running";
            if (livePulse) livePulse.classList.toggle("hidden", !isRunning);
            if (document.getElementById("btn-stop-task")) document.getElementById("btn-stop-task").disabled = !isRunning;
            if (isRunning) {
              document.getElementById("terminal-status-text").textContent = `실행 중 (${data.task.slug})`;
            }
          } else {
            if (livePulse) livePulse.classList.add("hidden");
            if (document.getElementById("btn-stop-task")) document.getElementById("btn-stop-task").disabled = true;
          }
        } else if (data.type === "status") {
          const livePulse = document.getElementById("terminal-live-pulse");
          const isRunning = data.task.status === "running";
          if (livePulse) livePulse.classList.toggle("hidden", !isRunning);
          if (document.getElementById("btn-stop-task")) document.getElementById("btn-stop-task").disabled = !isRunning;
          if (isRunning) {
            document.getElementById("terminal-status-text").textContent = `실행 중 (${data.task.slug})`;
          } else if (data.task.status === "completed") {
            document.getElementById("terminal-status-text").textContent = "녹화 완료";
            if (document.getElementById("terminal-login-banner")) document.getElementById("terminal-login-banner").style.display = "none";
            if (data.task.slug) {
              delete studioState.scenarioDetailsCache[data.task.slug];
              if (studioState.currentSlug === data.task.slug) {
                fetch(`/api/scenarios/${encodeURIComponent(data.task.slug)}`)
                  .then((r) => (r.ok ? r.json() : null))
                  .then((d) => {
                    if (d?.browsePlan && studioState.currentSlug === data.task.slug) {
                      studioState.currentPlan = JSON.parse(JSON.stringify(d.browsePlan));
                      deps.syncRecordOptionsUI?.();
                      deps.renderActionCards?.();
                    }
                  })
                  .catch(() => {});
              }
            }
            deps.fetchScenarios?.();
            deps.fetchStatus?.();
            const wasOnTerminal = document.getElementById("tab-terminal")?.classList.contains("active");
            setTimeout(() => {
              if (data.task.slug) {
                delete studioState.scenarioDetailsCache[data.task.slug];
              }
              if (wasOnTerminal && document.getElementById("tab-terminal")?.classList.contains("active")) {
                deps.selectScenario?.(data.task.slug, "raw");
                deps.switchTab?.("tab-scenarios");
              }
            }, 1500);
          } else if (data.task.status === "failed") {
            document.getElementById("terminal-status-text").textContent = "녹화 실패";
            if (document.getElementById("terminal-login-banner")) document.getElementById("terminal-login-banner").style.display = "none";
          } else if (data.task.status === "stopped") {
            document.getElementById("terminal-status-text").textContent = "작업 중단됨";
            if (document.getElementById("terminal-login-banner")) document.getElementById("terminal-login-banner").style.display = "none";
          }
        }
      } catch (e) {
        console.error("SSE parse error:", e);
      }
    };
  }

  async function sendTerminalInput(input = "\n") {
    try {
      // Also signal interactive login orchestrator
      fetch("/api/auth/complete", { method: "POST" }).catch(() => { });

      const res = await fetch("/api/record/input", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ input }),
      });
      const data = await res.json();
      if (!data.success) {
        appendTerminalLog(`⚠️ ${data.error || "입력 전송 실패"}`, "log-error");
      } else {
        if (document.getElementById("terminal-login-banner")) document.getElementById("terminal-login-banner").style.display = "none";
      }
    } catch (err) {
      appendTerminalLog(`⚠️ 서버 통신 오류: ${err.message}`, "log-error");
    }
  }

  function appendTerminalLog(text, className = "") {
    if (!document.getElementById("terminal-output")) return;
    while (document.getElementById("terminal-output").childElementCount >= 1500) {
      document.getElementById("terminal-output").firstElementChild?.remove();
    }
    const line = document.createElement("div");
    line.className = `terminal-line ${className}`;
    line.textContent = text;
    document.getElementById("terminal-output").appendChild(line);
    document.getElementById("terminal-output").scrollTop = document.getElementById("terminal-output").scrollHeight;
  }

  function bindEvents() {
    if (document.getElementById("btn-player-render")) {
      document.getElementById("btn-player-render").addEventListener("click", () => handleRenderVideo(studioState.selectedScenario));
    }
    if (document.getElementById("btn-stop-render-dock")) {
      document.getElementById("btn-stop-render-dock").addEventListener("click", () => {
        if (
          (!studioState.activeRenderTask || studioState.activeRenderTask.status !== "running") &&
          studioState.activeMergeProgressState?.status === "running"
        ) {
          deps.handleStopVideoMerge?.();
          return;
        }
        handleStopRender();
      });
    }
    if (document.getElementById("btn-close-render-dock")) {
      document.getElementById("btn-close-render-dock").addEventListener("click", () => {
        if (lastCompletedRenderTask) {
          renderDockDismissedTaskId = lastCompletedRenderTask.id;
        }
        mergeDockDismissed = true;
        if (document.getElementById("background-render-dock")) document.getElementById("background-render-dock").classList.add("hidden");
      });
    }
    if (document.getElementById("btn-open-rendered-dock")) {
      document.getElementById("btn-open-rendered-dock").addEventListener("click", () => {
        const targetSlug =
          document.getElementById("btn-open-rendered-dock").dataset.slug ||
          (lastDockActivityKind === "merge" ? studioState.activeMergeProgressState?.slug : lastCompletedRenderTask?.slug);
        if (targetSlug) {
          deps.switchTab?.("tab-scenarios");
          deps.selectScenario?.(targetSlug, "rendered");
        }
      });
    }

    if (document.getElementById("btn-clear-terminal")) {
      document.getElementById("btn-clear-terminal").addEventListener("click", () => {
        if (document.getElementById("terminal-output")) document.getElementById("terminal-output").innerHTML = "";
      });
    }

    if (document.getElementById("btn-stop-task")) {
      document.getElementById("btn-stop-task").addEventListener("click", async () => {
        const origHtml = document.getElementById("btn-stop-task").innerHTML;
        document.getElementById("btn-stop-task").disabled = true;
        document.getElementById("btn-stop-task").textContent = "중단 중...";
        try {
          const res = await fetch("/api/scenarios/stop", { method: "POST" });
          const data = await res.json().catch(() => ({}));
          if (data.success) {
            appendTerminalLog("⏹️ 작업 중단 요청이 전송되었습니다.", "system-line");
          } else {
            appendTerminalLog("ℹ️ 현재 실행 중인 녹화 작업이 없습니다.", "system-line");
          }
        } finally {
          setTimeout(() => {
            document.getElementById("btn-stop-task").disabled = false;
            document.getElementById("btn-stop-task").innerHTML = origHtml || `${uiIcon("square", "xs")}<span>작업 중단</span>`;
          }, 800);
        }
      });
    }

    // Terminal Enter & Interactive Input Bindings
    if (document.getElementById("btn-banner-enter")) {
      document.getElementById("btn-banner-enter").addEventListener("click", () => {
        sendTerminalInput("\n");
      });
    }

    if (document.getElementById("btn-terminal-send")) {
      document.getElementById("btn-terminal-send").addEventListener("click", () => {
        const val = document.getElementById("terminal-input-text") ? document.getElementById("terminal-input-text").value : "";
        if (document.getElementById("terminal-input-text")) document.getElementById("terminal-input-text").value = "";
        sendTerminalInput(val ? val + "\n" : "\n");
      });
    }

    if (document.getElementById("terminal-input-text")) {
      document.getElementById("terminal-input-text").addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          e.stopPropagation();
          const val = document.getElementById("terminal-input-text").value;
          document.getElementById("terminal-input-text").value = "";
          sendTerminalInput(val ? val + "\n" : "\n");
        }
      });
    }

    if (document.getElementById("terminal-output")) {
      document.getElementById("terminal-output").addEventListener("click", () => {
        if (document.getElementById("terminal-input-text")) document.getElementById("terminal-input-text").focus();
      });
    }

    // Global Enter Key: if viewing Tab 3 (Terminal), pressing Enter anywhere sends Enter to the process
    document.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        const activeEl = document.activeElement;
        // If user is actively typing in a form input in another tab, don't intercept
        if (
          activeEl &&
          (activeEl.tagName === "INPUT" || activeEl.tagName === "TEXTAREA") &&
          activeEl !== document.getElementById("terminal-input-text")
        ) {
          return;
        }

        const terminalTab = document.getElementById("tab-terminal");
        if (terminalTab && terminalTab.classList.contains("active")) {
          const isButton = activeEl && activeEl.tagName === "BUTTON";
          if (!isButton) {
            e.preventDefault();
            const val = document.getElementById("terminal-input-text") ? document.getElementById("terminal-input-text").value : "";
            if (document.getElementById("terminal-input-text")) document.getElementById("terminal-input-text").value = "";
            sendTerminalInput(val ? val + "\n" : "\n");
          }
        }
      }
    });
  }

  return {
    markMergeStarted,
    handleRenderVideo,
    handleStopRender,
    updateRenderUI,
    initSSE,
    sendTerminalInput,
    appendTerminalLog,
    bindEvents,
  };
}
