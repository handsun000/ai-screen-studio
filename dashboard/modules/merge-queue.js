// Rendered Video Chapter Merge Queue & Drawer Controller
import { escapeHtmlAttr, showAppAlert } from "./dialogs.js";
import { studioState } from "./studio-state.js";

export function createMergeQueueController(deps) {
  function positionMergeDrawer() {
    const drawer = document.getElementById("video-merge-drawer");
    if (!drawer || drawer.classList.contains("hidden")) return;
    const sidebar = document.getElementById("scenario-list-card");
    const rect = sidebar ? sidebar.getBoundingClientRect() : null;
    if (rect && rect.width > 0) {
      const drawerWidth = drawer.offsetWidth || 400;
      const left = Math.min(Math.max(16, window.innerWidth - drawerWidth - 16), Math.round(rect.right + 12));
      const top = Math.max(16, Math.round(rect.top));
      const maxHeight = Math.max(320, Math.round(window.innerHeight - top - 20));
      drawer.style.left = `${left}px`;
      drawer.style.top = `${top}px`;
      drawer.style.maxHeight = `${maxHeight}px`;
    } else {
      drawer.style.left = "16px";
      drawer.style.top = "72px";
      drawer.style.maxHeight = "calc(100vh - 92px)";
    }
  }

  function toggleMergeDrawer(forceOpen = null) {
    const drawer = document.getElementById("video-merge-drawer");
    const btn = document.getElementById("btn-toggle-merge-drawer");
    if (!drawer) return;
    const shouldOpen = forceOpen !== null ? Boolean(forceOpen) : drawer.classList.contains("hidden");
    drawer.classList.toggle("hidden", !shouldOpen);
    if (btn) btn.classList.toggle("active", shouldOpen);
    renderMergeQueueUI();
    if (shouldOpen) {
      requestAnimationFrame(positionMergeDrawer);
    }
  }

  function toggleScenarioInMergeQueue(slug) {
    if (!slug) return;
    const idx = studioState.videoMergeQueue.indexOf(slug);
    if (idx >= 0) {
      studioState.videoMergeQueue.splice(idx, 1);
    } else {
      studioState.videoMergeQueue.push(slug);
      toggleMergeDrawer(true);
    }
    deps.renderScenarioList?.();
  }

  function moveMergeQueueItem(idx, delta) {
    const targetIdx = idx + delta;
    if (idx < 0 || idx >= studioState.videoMergeQueue.length || targetIdx < 0 || targetIdx >= studioState.videoMergeQueue.length) {
      return;
    }
    const tmp = studioState.videoMergeQueue[idx];
    studioState.videoMergeQueue[idx] = studioState.videoMergeQueue[targetIdx];
    studioState.videoMergeQueue[targetIdx] = tmp;
    deps.renderScenarioList?.();
  }

  function removeMergeQueueItem(idx) {
    if (idx < 0 || idx >= studioState.videoMergeQueue.length) return;
    studioState.videoMergeQueue.splice(idx, 1);
    deps.renderScenarioList?.();
  }

  function clearMergeQueue() {
    studioState.videoMergeQueue = [];
    deps.renderScenarioList?.();
  }

  function renderMergeQueueUI() {
    const listEl = document.getElementById("merge-queue-list");
    const summaryEl = document.getElementById("merge-queue-summary");
    const toggleBtn = document.getElementById("btn-toggle-merge-drawer");
    const execBtn = document.getElementById("btn-execute-video-merge");

    let totalDur = 0;
    studioState.videoMergeQueue.forEach((slug) => {
      const found = studioState.allScenariosList.find((x) => x.slug === slug);
      if (found && found.durationSec) {
        totalDur += Number(found.durationSec || 0);
      }
    });

    if (summaryEl) {
      summaryEl.textContent =
        studioState.videoMergeQueue.length > 0
          ? `${studioState.videoMergeQueue.length}개 챕터 · 약 ${totalDur.toFixed(1)}초`
          : "0개 선택됨";
    }

    if (toggleBtn) {
      const label = studioState.videoMergeQueue.length > 0 ? `영상 합치기 (${studioState.videoMergeQueue.length})` : "영상 합치기";
      toggleBtn.innerHTML = `<svg class="ui-icon-sm"><use href="#ico-link"></use></svg><span>${label}</span>`;
    }

    if (execBtn) {
      execBtn.disabled = studioState.videoMergeQueue.length < 2;
    }

    if (!listEl) return;
    listEl.innerHTML = "";

    if (studioState.videoMergeQueue.length === 0) {
      listEl.innerHTML = `<div class="merge-queue-empty">선택된 영상이 없습니다. 좌측 시나리오 카드에서 [+ 담기]를 눌러 추가하세요.<br/><span style="font-size:11px;opacity:0.8;">병합 시 제일 앞에 [전체 통합 목차 슬라이드 + 전체 오프닝 음성]이 자동 생성됩니다.</span></div>`;
      return;
    }

    studioState.videoMergeQueue.forEach((slug, idx) => {
      const found = studioState.allScenariosList.find((x) => x.slug === slug);
      const durText = found?.durationSec ? `${found.durationSec}s` : "";
      const row = document.createElement("div");
      row.className = "merge-queue-item";
      row.innerHTML = `
        <div class="merge-queue-item-left">
          <span class="merge-queue-order">${idx + 1}</span>
          <span class="merge-queue-slug" title="${escapeHtmlAttr(slug)}">${escapeHtmlAttr(slug)}</span>
          ${durText ? `<span class="merge-queue-dur">(${durText})</span>` : ""}
        </div>
        <div class="merge-queue-actions">
          <button type="button" class="btn-merge-step btn-merge-up" title="위로 이동" ${idx === 0 ? "disabled" : ""}>↑</button>
          <button type="button" class="btn-merge-step btn-merge-down" title="아래로 이동" ${idx === studioState.videoMergeQueue.length - 1 ? "disabled" : ""
        }>↓</button>
          <button type="button" class="btn-merge-step btn-merge-remove" title="목록에서 제거">✕</button>
        </div>
      `;

      row.querySelector(".btn-merge-up")?.addEventListener("click", () => moveMergeQueueItem(idx, -1));
      row.querySelector(".btn-merge-down")?.addEventListener("click", () => moveMergeQueueItem(idx, 1));
      row.querySelector(".btn-merge-remove")?.addEventListener("click", () => removeMergeQueueItem(idx));
      listEl.appendChild(row);
    });
  }

  async function handleStopVideoMerge() {
    const dockStopBtn = document.getElementById("btn-stop-render-dock");
    if (dockStopBtn && studioState.activeMergeProgressState?.status === "running") {
      dockStopBtn.disabled = true;
    }
    try {
      await fetch("/api/video-edit/merge/stop", { method: "POST" });
    } catch (err) {
      console.error("영상 병합 중지 오류:", err);
    } finally {
      if (dockStopBtn) dockStopBtn.disabled = false;
    }
  }

  async function handleExecuteVideoMerge() {
    if (studioState.videoMergeQueue.length < 2) {
      showAppAlert("합칠 시나리오 영상을 최소 2개 이상 선택해주세요.");
      return;
    }

    const slugInputEl = document.getElementById("merge-output-slug-input");
    const execBtn = document.getElementById("btn-execute-video-merge");
    const outputSlug = slugInputEl ? slugInputEl.value.trim() : "";
    const mergeModeRadio = document.querySelector('input[name="merge-mode-radio"]:checked');
    const mergeMode = mergeModeRadio ? mergeModeRadio.value : "single";

    const origBtnHtml = execBtn ? execBtn.innerHTML : "";
    if (execBtn) {
      execBtn.disabled = true;
      execBtn.innerHTML =
        mergeMode === "single"
          ? "⏳ 단일 통합 슬라이드·영상 병합 중..."
          : "⏳ 대목차 슬라이드·영상 병합 중...";
    }

    deps.onMergeStarted?.();
    studioState.activeMergeProgressState = {
      slug: outputSlug || "merged-demo",
      slugs: [...studioState.videoMergeQueue],
      mergeMode,
      percent: 3,
      stage: "영상 병합 준비 중...",
      status: "running",
      startTime: Date.now(),
      done: false,
      logs: ["[3%] 영상 병합 준비 중..."],
    };
    deps.updateRenderUI?.(false);

    try {
      const res = await fetch("/api/video-edit/merge", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          slugs: studioState.videoMergeQueue,
          outputSlug: outputSlug || undefined,
          mergeMode,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        if (data.stopped) {
          return;
        }
        throw new Error(data.error || "영상 합치기 실패");
      }

      const mergedSlug = data.outputSlug;
      delete studioState.scenarioDetailsCache[mergedSlug];
      await deps.fetchScenarios?.();
      await deps.selectScenario?.(mergedSlug, "rendered");
      if (slugInputEl) slugInputEl.value = mergedSlug;
    } catch (err) {
      const prevLogs = Array.isArray(studioState.activeMergeProgressState?.logs)
        ? [...studioState.activeMergeProgressState.logs]
        : [];
      const errLine = `[오류] ${err.message}`;
      if (prevLogs[prevLogs.length - 1] !== errLine) prevLogs.push(errLine);
      studioState.activeMergeProgressState = {
        ...(studioState.activeMergeProgressState || { slug: outputSlug || "merged-demo" }),
        status: "failed",
        error: err.message,
        endTime: Date.now(),
        done: true,
        logs: prevLogs,
      };
      deps.updateRenderUI?.(true);
      void showAppAlert(`영상 합치기 오류: ${err.message}`);
    } finally {
      if (execBtn) {
        execBtn.disabled = studioState.videoMergeQueue.length < 2;
        execBtn.innerHTML = origBtnHtml || "🔗 순서대로 하나로 합치기";
      }
    }
  }

  function bindEvents() {
    const btnToggleMergeDrawer = document.getElementById("btn-toggle-merge-drawer");
    if (btnToggleMergeDrawer) {
      btnToggleMergeDrawer.addEventListener("click", () => toggleMergeDrawer());
    }

    const btnCloseMergeDrawer = document.getElementById("btn-close-merge-drawer");
    if (btnCloseMergeDrawer) {
      btnCloseMergeDrawer.addEventListener("click", () => toggleMergeDrawer(false));
    }

    window.addEventListener("resize", positionMergeDrawer);

    const btnClearMergeQueue = document.getElementById("btn-clear-merge-queue");
    if (btnClearMergeQueue) {
      btnClearMergeQueue.addEventListener("click", clearMergeQueue);
    }

    const btnExecuteVideoMerge = document.getElementById("btn-execute-video-merge");
    if (btnExecuteVideoMerge) {
      btnExecuteVideoMerge.addEventListener("click", handleExecuteVideoMerge);
    }
  }

  return {
    toggleMergeDrawer,
    positionMergeDrawer,
    toggleScenarioInMergeQueue,
    moveMergeQueueItem,
    removeMergeQueueItem,
    clearMergeQueue,
    renderMergeQueueUI,
    handleStopVideoMerge,
    handleExecuteVideoMerge,
    bindEvents,
  };
}
