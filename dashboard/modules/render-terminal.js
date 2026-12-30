// Background Render Dock, SSE Stream & Interactive Terminal Controller
import { escapeHtmlAttr, showAppAlert } from "./dialogs.js";
import { studioState, uiIcon } from "./studio-state.js";

export function createRenderTerminalController(deps) {
  let sseSource = null;
  let lastCompletedRenderTask = null;
  let renderDockDismissedTaskId = null;
  let mergeDockDismissed = false;
  let lastDockActivityKind = "render";

  const STAGE_ORDER = ["prepare", "record", "editplan", "ai", "done"];
  const terminalEntries = [];
  let activeLogFilter = "all";
  let logSearchQuery = "";
  let autoScrollEnabled = true;
  let currentPipelineStage = "idle";
  let currentTaskSlug = "";
  let taskStartedAt = null;
  let elapsedTimerId = null;
  let stepProgress = { current: 0, total: 0 };
  let healCount = 0;
  let errorCount = 0;
  let lastRunningStage = "prepare";
  let latestActionLabel = "";
  let stageTimings = { prepare: null, record: null, editplan: null, ai: null };
  let userOpenedLogsDuringRun = false;
  const activityEntries = [];
  let runSkipOptions = { skipNarration: false, skipSlide: false };
  let lastCompletionDetails = null;
  let lastTaskElapsedMs = 0;
  let completionFetchSeq = 0;

  // Isolated MP4 Render Monitor state (never shared with recording state)
  const RENDER_STAGE_ORDER = ["prepare", "render", "merge", "compose", "done"];
  let activeTerminalMode = "record";
  let userPinnedTerminalMode = false;
  let renderElapsedTimerId = null;
  let renderLogsDrawerOpen = false;
  let renderLogsAutoScroll = true;
  let lastRenderLogRenderedKey = "";
  let lastFailedDrawerAutoOpenedTaskId = null;

  const ACTION_LABEL_KO = {
    navigate: "이동",
    click: "클릭",
    rightclick: "우클릭",
    dblclick: "더블클릭",
    type: "입력",
    selectOption: "선택",
    hover: "호버",
    dragAndDrop: "드래그",
    upload: "파일첨부",
    scroll: "스크롤",
    wait: "대기",
    press: "키 입력",
    closePopup: "팝업 닫기",
    scrape: "수집",
    script: "스크립트",
  };

  function seedSkipOptionsForSlug(slug) {
    runSkipOptions = { skipNarration: false, skipSlide: false };
    if (!slug) return;
    const plan =
      studioState.scenarioDetailsCache[slug]?.browsePlan ||
      (studioState.currentSlug === slug ? studioState.currentPlan : null);
    const opts = plan?.recordOptions;
    if (opts && typeof opts === "object") {
      if (opts.generateNarration === false) runSkipOptions.skipNarration = true;
      if (opts.generateSlide === false) runSkipOptions.skipSlide = true;
    }
  }

  function formatVideoDurationSec(durationMs) {
    const safeMs = Number(durationMs || 0);
    if (!Number.isFinite(safeMs) || safeMs <= 0) return "-";
    if (safeMs < 60000) return `${(safeMs / 1000).toFixed(1)}초`;
    const mins = Math.floor(safeMs / 60000);
    const secs = Math.floor((safeMs % 60000) / 1000);
    return `${mins}분 ${secs}초`;
  }

  function extractHumanActivityFromLine(text, meta) {
    const line = String(text || "").trim();
    if (!line) return null;
    if (
      /^\[DEBUG\]/i.test(line) ||
      /injected env \(\d+\)/i.test(line) ||
      /^복구된 셀렉터:/i.test(line) ||
      /^💡\s*AI 판단 사유:/i.test(line) ||
      /^Recording started for/i.test(line) ||
      /^Scenario ready in/i.test(line) ||
      /^\s*at\s+\S+/.test(text || "")
    ) {
      return null;
    }

    if (/🚀\s*(?:\[시작\]\s*)?'([^']+)'/.test(line)) {
      return {
        kind: "info",
        badge: "시작",
        text: "브라우저 자동 녹화 파이프라인을 시작했습니다.",
        metaTime: formatTimeHMS(),
        dedupeKey: "stage:start",
      };
    }

    if (/인증 세션|로그인 세션|로그인 성공|세션이 유효/.test(line)) {
      return {
        kind: "ok",
        badge: "인증",
        text: "로그인 세션을 확인하고 브라우저를 준비했습니다.",
        metaTime: formatTimeHMS(),
        dedupeKey: "stage:auth",
      };
    }

    const msActionMatch = line.match(
      /^\[(\d+)ms\]\s*(click|type|navigate|hover|dragAndDrop|upload|selectOption|scroll|wait|press|rightclick|dblclick|closePopup|scrape|script):\s*(.*)$/i
    );
    if (msActionMatch) {
      const elapsedStr = `${(Number(msActionMatch[1]) / 1000).toFixed(1)}초`;
      const rawType = msActionMatch[2];
      const matchedKey = Object.keys(ACTION_LABEL_KO).find(
        (k) => k.toLowerCase() === rawType.toLowerCase()
      );
      const badge = matchedKey ? ACTION_LABEL_KO[matchedKey] : "동작";
      const desc = (msActionMatch[3] || "").trim() || `${badge} 동작 수행`;
      return {
        kind: "step",
        badge,
        text: desc,
        metaTime: elapsedStr,
      };
    }

    const skipActionMatch = line.match(/^\[건너뜀\]\s*\w+:\s*(.*)$/);
    if (skipActionMatch) {
      return {
        kind: "muted",
        badge: "건너뜀",
        text: (skipActionMatch[1] || "").trim() || "불필요한 단계를 건너뛰었습니다.",
        metaTime: formatTimeHMS(),
      };
    }

    if (/자가\s*치유\s*성공|자동\s*교정\s*완료/.test(line)) {
      return {
        kind: "heal",
        badge: "자동 보정",
        text: `화면 변화를 감지해 자동으로 보정했습니다 (누적 ${healCount}건).`,
        metaTime: formatTimeHMS(),
      };
    }

    if (/build-edit-plan|edit-plan\.json|편집 플랜 생성/.test(line)) {
      return {
        kind: "info",
        badge: "편집 분석",
        text: "시선 줌과 타임라인 구간을 자동 분석하고 있습니다.",
        metaTime: formatTimeHMS(),
        dedupeKey: "stage:editplan",
      };
    }

    if (/\[순수 녹화 완료\]|생성을 건너뛰었습니다/.test(line)) {
      return {
        kind: "muted",
        badge: "옵션 적용",
        text: "설정에 따라 AI 대본과 오프닝 슬라이드 생성을 건너뛰었습니다.",
        metaTime: formatTimeHMS(),
        dedupeKey: "stage:ai-skipped",
      };
    }

    if (/\[AI 자동 후가공 \(슬라이드 제외\)\]/.test(line)) {
      return {
        kind: "info",
        badge: "AI 생성",
        text: "본문 AI 대본과 음성을 생성하고 있습니다.",
        metaTime: formatTimeHMS(),
        dedupeKey: "stage:ai-start",
      };
    }

    if (/\[오프닝 슬라이드 단독 합성/.test(line)) {
      return {
        kind: "info",
        badge: "슬라이드",
        text: "사이트 맞춤형 오프닝 목차 슬라이드를 합성하고 있습니다.",
        metaTime: formatTimeHMS(),
        dedupeKey: "stage:ai-start",
      };
    }

    if (/\[AI 자동 후가공\]/.test(line)) {
      return {
        kind: "info",
        badge: "AI 생성",
        text: "AI 대본·오프닝 목차·음성을 생성하고 있습니다.",
        metaTime: formatTimeHMS(),
        dedupeKey: "stage:ai-start",
      };
    }

    if (/\[AI 자동 후가공 완료\]|\[AI 대본·음성 생성 완료\]|\[오프닝 슬라이드 합성 완료\]/.test(line)) {
      return {
        kind: "ok",
        badge: "후가공 완료",
        text: "대본·음성·슬라이드 후가공이 녹화본에 반영되었습니다.",
        metaTime: formatTimeHMS(),
        dedupeKey: "stage:ai-done",
      };
    }

    if (meta.category === "error") {
      const cleaned = line
        .replace(/^(\[ERR\]|❌|⚠️)\s*/gi, "")
        .replace(/\s+/g, " ")
        .trim();
      const concise = cleaned.length > 140 ? `${cleaned.slice(0, 137)}...` : cleaned;
      if (concise) {
        return {
          kind: "error",
          badge: "오류",
          text: concise,
          metaTime: formatTimeHMS(),
        };
      }
    }

    return null;
  }

  function createActivityItemEl(item, isLatest = false) {
    const row = document.createElement("div");
    row.className = `rec-activity-item kind-${item.kind || "info"}${isLatest ? " is-latest" : ""}`;

    const badgeEl = document.createElement("span");
    badgeEl.className = `rec-activity-badge badge-${item.kind || "info"}`;
    badgeEl.textContent = item.badge || "안내";

    const textEl = document.createElement("span");
    textEl.className = "rec-activity-text";
    textEl.textContent = item.text || "";
    textEl.title = item.text || "";

    const timeEl = document.createElement("span");
    timeEl.className = "rec-activity-time";
    timeEl.textContent = item.metaTime || "";

    row.appendChild(badgeEl);
    row.appendChild(textEl);
    row.appendChild(timeEl);
    return row;
  }

  function renderActivityFeed() {
    const listEl = document.getElementById("rec-activity-list");
    const emptyEl = document.getElementById("rec-activity-empty");
    const countEl = document.getElementById("rec-activity-count");
    if (countEl) countEl.textContent = `${activityEntries.length}건`;
    if (!listEl) return;

    listEl.querySelectorAll(".rec-activity-item").forEach((el) => el.remove());
    if (emptyEl) emptyEl.classList.toggle("hidden", activityEntries.length > 0);
    if (activityEntries.length === 0) return;

    const frag = document.createDocumentFragment();
    const runningNow = isPipelineRunning();
    activityEntries.forEach((item, idx) => {
      frag.appendChild(createActivityItemEl(item, runningNow && idx === activityEntries.length - 1));
    });
    listEl.appendChild(frag);
    listEl.scrollTop = listEl.scrollHeight;
  }

  function pushActivityEntry(item) {
    if (!item) return;
    if (item.dedupeKey && activityEntries.some((x) => x.dedupeKey === item.dedupeKey)) {
      return;
    }
    const prev = activityEntries[activityEntries.length - 1];
    if (prev && prev.badge === item.badge && prev.text === item.text) {
      return;
    }
    if (activityEntries.length >= 120) {
      activityEntries.shift();
    }
    activityEntries.push(item);

    const listEl = document.getElementById("rec-activity-list");
    const emptyEl = document.getElementById("rec-activity-empty");
    const countEl = document.getElementById("rec-activity-count");
    if (countEl) countEl.textContent = `${activityEntries.length}건`;
    if (!listEl) return;
    if (emptyEl) emptyEl.classList.add("hidden");

    listEl.querySelectorAll(".rec-activity-item.is-latest").forEach((el) => el.classList.remove("is-latest"));
    if (listEl.querySelectorAll(".rec-activity-item").length >= 120) {
      listEl.querySelector(".rec-activity-item")?.remove();
    }
    listEl.appendChild(createActivityItemEl(item, isPipelineRunning()));
    listEl.scrollTop = listEl.scrollHeight;
  }

  function createArtifactChipEl(name, state, statusLabel) {
    const chip = document.createElement("div");
    chip.className = `rec-artifact-chip state-${state}`;
    const nameEl = document.createElement("span");
    nameEl.className = "rec-artifact-name";
    nameEl.textContent = name;
    const statusEl = document.createElement("span");
    statusEl.className = "rec-artifact-status";
    statusEl.textContent = statusLabel;
    chip.appendChild(nameEl);
    chip.appendChild(statusEl);
    return chip;
  }

  function renderCompletionSummary(details = lastCompletionDetails) {
    const slugEl = document.getElementById("rec-result-slug");
    const elapsedEl = document.getElementById("rec-kpi-elapsed");
    const durationEl = document.getElementById("rec-kpi-duration");
    const actionsEl = document.getElementById("rec-kpi-actions");
    const healsEl = document.getElementById("rec-kpi-heals");
    const artifactsEl = document.getElementById("rec-result-artifacts");

    if (slugEl) slugEl.textContent = currentTaskSlug || "-";
    if (elapsedEl) {
      const fallbackElapsed = document.getElementById("terminal-elapsed-badge")?.textContent || "-";
      elapsedEl.textContent = lastTaskElapsedMs > 0 ? formatStageSec(lastTaskElapsedMs) : fallbackElapsed;
    }

    const durationMs =
      details?.editPlan?.totalDurationMs ||
      details?.editPlan?.videoDurationMs ||
      details?.moments?.durationMs ||
      0;
    if (durationEl) durationEl.textContent = formatVideoDurationSec(durationMs);

    const actionsCount =
      details?.browsePlan?.actions?.length || stepProgress.total || stepProgress.current || 0;
    const momentsCount = details?.moments?.moments?.length || 0;
    if (actionsEl) {
      actionsEl.textContent =
        momentsCount > 0 ? `${actionsCount}단계 · ${momentsCount}건` : `${actionsCount}단계`;
    }
    if (healsEl) healsEl.textContent = `${healCount}건`;

    if (artifactsEl) {
      artifactsEl.innerHTML = "";
      const narCues = Array.isArray(details?.narration?.cues) ? details.narration.cues.length : 0;
      const introBaked = Boolean(details?.narration?.introBakedIntoVideo);

      artifactsEl.appendChild(
        createArtifactChipEl(
          "녹화 영상",
          details?.hasVideo ? "ok" : "muted",
          details?.hasVideo ? "생성됨 ✓" : "확인 중"
        )
      );
      artifactsEl.appendChild(
        createArtifactChipEl(
          "줌·편집 플랜",
          details?.editPlan ? "ok" : "muted",
          details?.editPlan ? "생성됨 ✓" : "미생성"
        )
      );
      artifactsEl.appendChild(
        createArtifactChipEl(
          "AI 대본·음성",
          narCues > 0 ? "ok" : runSkipOptions.skipNarration ? "skipped" : "muted",
          narCues > 0 ? `${narCues}개 구간 ✓` : runSkipOptions.skipNarration ? "건너뜀" : "미생성"
        )
      );
      artifactsEl.appendChild(
        createArtifactChipEl(
          "오프닝 슬라이드",
          introBaked ? "ok" : runSkipOptions.skipSlide ? "skipped" : "muted",
          introBaked ? "합성됨 ✓" : runSkipOptions.skipSlide ? "건너뜀" : "미생성"
        )
      );
    }
  }

  function fetchAndRenderCompletionSummary(slug) {
    renderCompletionSummary(lastCompletionDetails);
    if (!slug) return;
    const seq = ++completionFetchSeq;
    fetch(`/api/scenarios/${encodeURIComponent(slug)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (seq !== completionFetchSeq || !d) return;
        lastCompletionDetails = d;
        studioState.scenarioDetailsCache[slug] = d;
        renderCompletionSummary(d);
      })
      .catch(() => {});
  }

  function updateUserSummaryPanelVisibility() {
    const summaryArea = document.getElementById("terminal-user-summary-area");
    const feedCard = document.getElementById("rec-activity-feed-card");
    const resultCard = document.getElementById("rec-result-summary-card");
    const isDrawerOpen = Boolean(
      document.getElementById("terminal-logs-drawer")?.classList.contains("is-open")
    );
    if (summaryArea) summaryArea.classList.toggle("hidden", isDrawerOpen);
    if (feedCard) feedCard.classList.toggle("hidden", currentPipelineStage === "done");
    if (resultCard) resultCard.classList.toggle("hidden", currentPipelineStage !== "done");
  }

  function formatStageSec(ms) {
    const safeMs = Math.max(0, Number(ms || 0));
    if (safeMs < 60000) {
      return `${(safeMs / 1000).toFixed(1)}초`;
    }
    const mins = Math.floor(safeMs / 60000);
    const secs = Math.floor((safeMs % 60000) / 1000);
    return `${mins}분 ${secs}초`;
  }

  function resetStageTimings() {
    stageTimings = { prepare: null, record: null, editplan: null, ai: null };
    latestActionLabel = "";
  }

  function markStageTransition(nextStage, atMs = Date.now()) {
    for (const st of ["prepare", "record", "editplan", "ai"]) {
      if (st !== nextStage && stageTimings[st] && stageTimings[st].end === null) {
        stageTimings[st].end = atMs;
      }
    }
    if (["prepare", "record", "editplan", "ai"].includes(nextStage) && !stageTimings[nextStage]) {
      stageTimings[nextStage] = { start: atMs, end: null };
    }
  }

  function finishAllOpenStages(endMs = Date.now()) {
    for (const st of ["prepare", "record", "editplan", "ai"]) {
      if (stageTimings[st] && stageTimings[st].end === null) {
        stageTimings[st].end = endMs;
      }
    }
  }

  function isPipelineRunning() {
    return (
      currentPipelineStage === "prepare" ||
      currentPipelineStage === "record" ||
      currentPipelineStage === "editplan" ||
      currentPipelineStage === "ai"
    );
  }

  function resolveTotalStepsForSlug(slug) {
    if (!slug) return 0;
    const cachedLen = studioState.scenarioDetailsCache[slug]?.browsePlan?.actions?.length;
    if (typeof cachedLen === "number" && cachedLen > 0) return cachedLen;
    if (studioState.currentSlug === slug && Array.isArray(studioState.currentPlan?.actions)) {
      return studioState.currentPlan.actions.length;
    }
    const listObj = Array.isArray(studioState.allScenariosList)
      ? studioState.allScenariosList.find((x) => x.slug === slug)
      : null;
    return Number(listObj?.actionCount || 0) || 0;
  }

  function formatTimeHMS(d = new Date()) {
    const pad = (n) => String(n).padStart(2, "0");
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function formatElapsedMMSS(ms) {
    const totalSec = Math.max(0, Math.floor((ms || 0) / 1000));
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }

  function classifyTerminalLine(text, explicitClass = "") {
    const line = String(text || "");
    if (
      explicitClass === "log-error" ||
      /\[ERR\]|❌|오류|실패|\bFAIL\b/i.test(line)
    ) {
      return { className: "log-error", category: "error", badge: "ERR" };
    }
    if (
      /자가\s*치유|자가\s*복구|PATCH_SELECTOR|INSERT_BEFORE|REPLACE_STEPS|WAIT_AND_RETRY|\[🤖|\[✨ AI 자가/i.test(line)
    ) {
      return { className: "log-heal", category: "heal", badge: "HEAL" };
    }
    if (
      explicitClass === "log-success" ||
      /완료|SUCCESS|✨ \[AI|🎉/.test(line)
    ) {
      return { className: "log-success", category: "step", badge: "OK" };
    }
    if (
      explicitClass === "log-step" ||
      /\[\d+ms\]\s*(click|type|navigate|hover|dragAndDrop|upload|selectOption|scroll|wait|press|rightclick|dblclick|closePopup|scrape|script):|\[건너뜀\]\s*\w+:|\]\s*(click|type|navigate|hover|dragAndDrop|upload|scroll|wait|press):|\[\d+\s*\/\s*\d+\]/i.test(line)
    ) {
      return { className: "log-step", category: "step", badge: "STEP" };
    }
    if (explicitClass === "log-sync" || /\[Sync\]|보정/.test(line)) {
      return { className: "log-sync", category: "info", badge: "SYNC" };
    }
    if (explicitClass === "system-line" || /\[시스템\]|원클릭 자동 녹화/.test(line)) {
      return { className: "system-line", category: "info", badge: "SYS" };
    }
    return { className: explicitClass || "", category: "info", badge: "LOG" };
  }

  function updateTerminalCountsAndMetrics() {
    const allEl = document.getElementById("tf-count-all");
    const stepEl = document.getElementById("tf-count-step");
    const healEl = document.getElementById("tf-count-heal");
    const errEl = document.getElementById("tf-count-error");
    if (allEl) allEl.textContent = String(terminalEntries.length);
    if (stepEl) stepEl.textContent = String(terminalEntries.filter((e) => e.category === "step").length);
    if (healEl) healEl.textContent = String(terminalEntries.filter((e) => e.category === "heal").length);
    if (errEl) errEl.textContent = String(terminalEntries.filter((e) => e.category === "error").length);

    const mStep = document.getElementById("terminal-metric-step");
    const mHeal = document.getElementById("terminal-metric-heal");
    const mErr = document.getElementById("terminal-metric-error");
    if (mStep) {
      if (stepProgress.total > 0) {
        mStep.textContent = `단계 ${stepProgress.current}/${stepProgress.total}`;
      } else if (stepProgress.current > 0) {
        mStep.textContent = `단계 ${stepProgress.current}`;
      } else {
        mStep.textContent = "단계 -";
      }
    }
    if (mHeal) mHeal.textContent = `치유 ${healCount}`;
    if (mErr) mErr.textContent = `오류 ${errorCount}`;
    const summaryMetaEl = document.getElementById("terminal-log-summary-meta");
    if (summaryMetaEl) {
      summaryMetaEl.textContent =
        errorCount > 0 ? `${terminalEntries.length}줄 · 오류 ${errorCount}건` : `${terminalEntries.length}줄`;
    }
    updateMonitorVisibilityAndSummary();
  }

  function computeOverallProgressPct() {
    if (currentPipelineStage === "idle") return 0;
    if (currentPipelineStage === "done") return 100;
    const refStage =
      currentPipelineStage === "failed" || currentPipelineStage === "stopped"
        ? lastRunningStage
        : currentPipelineStage;
    if (refStage === "prepare") return 8;
    if (refStage === "record") {
      if (stepProgress.total > 0) {
        const ratio = Math.min(1, Math.max(0, stepProgress.current / stepProgress.total));
        return Math.round(15 + ratio * 53);
      }
      return Math.min(60, 15 + stepProgress.current * 3);
    }
    if (refStage === "editplan") return 76;
    if (refStage === "ai") return 88;
    return 0;
  }

  function updateStageDurationsAndProgressUI() {
    const now = Date.now();
    const activeRef =
      currentPipelineStage === "failed" || currentPipelineStage === "stopped"
        ? lastRunningStage
        : currentPipelineStage;

    for (const st of ["prepare", "record", "editplan", "ai"]) {
      const timeEl = document.getElementById(`step-time-${st}`);
      if (!timeEl) continue;
      if (st === "ai" && runSkipOptions.skipNarration && runSkipOptions.skipSlide) {
        if (currentPipelineStage === "done" || currentPipelineStage === "editplan") {
          timeEl.textContent = "건너뜀";
          continue;
        }
      }
      const t = stageTimings[st];
      if (!t) {
        timeEl.textContent = "-";
      } else if (t.end !== null) {
        timeEl.textContent = formatStageSec(t.end - t.start);
      } else if (isPipelineRunning() && activeRef === st) {
        timeEl.textContent = `진행 중 · ${Math.max(0, Math.floor((now - t.start) / 1000))}초`;
      } else {
        timeEl.textContent = "-";
      }
    }

    const aiDetailEl = document.getElementById("step-detail-ai");
    if (aiDetailEl) {
      if (runSkipOptions.skipNarration && runSkipOptions.skipSlide) {
        aiDetailEl.textContent =
          currentPipelineStage === "done"
            ? "대본·슬라이드 생략 옵션 적용"
            : "옵션에 따라 생략 예정";
      } else if (runSkipOptions.skipSlide) {
        aiDetailEl.textContent = "본문 AI 대본·음성만 생성";
      } else if (runSkipOptions.skipNarration) {
        aiDetailEl.textContent = "오프닝 슬라이드만 합성";
      } else {
        aiDetailEl.textContent = "대본·목차·음성 생성";
      }
    }

    const doneTimeEl = document.getElementById("step-time-done");
    if (doneTimeEl) {
      doneTimeEl.textContent = currentPipelineStage === "done" ? "완료 ✓" : "-";
    }

    const recordDetailEl = document.getElementById("step-detail-record");
    if (recordDetailEl) {
      if (latestActionLabel && stepProgress.total > 0) {
        recordDetailEl.textContent = `${stepProgress.current}/${stepProgress.total}단계 · ${latestActionLabel}`;
      } else if (latestActionLabel) {
        recordDetailEl.textContent = `${stepProgress.current}단계 · ${latestActionLabel}`;
      } else {
        recordDetailEl.textContent = "계획된 클릭·입력 동작을 순서대로 촬영합니다";
      }
    }

    const pct = computeOverallProgressPct();
    const fillEl = document.getElementById("terminal-progress-fill");
    const pctEl = document.getElementById("terminal-progress-pct");
    if (fillEl) {
      fillEl.style.width = `${pct}%`;
      fillEl.classList.toggle("is-done", currentPipelineStage === "done");
      fillEl.classList.toggle("is-failed", currentPipelineStage === "failed");
    }
    if (pctEl) {
      pctEl.textContent = `${pct}%`;
    }

    const headlineEl = document.getElementById("terminal-hero-headline");
    if (headlineEl) {
      if (currentPipelineStage === "prepare") {
        headlineEl.textContent = "브라우저와 로그인 세션을 준비하고 있습니다...";
      } else if (currentPipelineStage === "record") {
        headlineEl.textContent = latestActionLabel
          ? `시나리오 동작을 녹화하고 있습니다 — ${latestActionLabel}`
          : "시나리오 동작을 순서대로 녹화하고 있습니다...";
      } else if (currentPipelineStage === "editplan") {
        headlineEl.textContent = "녹화 화면의 줌·편집 타이밍을 분석하고 있습니다...";
      } else if (currentPipelineStage === "ai") {
        headlineEl.textContent = "AI가 대본·오프닝 목차·음성을 생성하고 있습니다...";
      } else if (currentPipelineStage === "done") {
        headlineEl.textContent = "녹화와 후가공이 완료되었습니다! 스튜디오에서 결과를 바로 확인하세요.";
      } else if (currentPipelineStage === "failed") {
        headlineEl.textContent = "녹화 중 오류가 발생했습니다. 아래 상세 로그에서 빨간 오류 줄을 확인해 주세요.";
      } else if (currentPipelineStage === "stopped") {
        headlineEl.textContent = "사용자에 의해 녹화 작업이 중단되었습니다.";
      } else {
        headlineEl.textContent = "녹화를 준비하고 있습니다...";
      }
    }
  }

  function updateMonitorVisibilityAndSummary() {
    const emptyEl = document.getElementById("terminal-empty-state");
    const activeViewEl = document.getElementById("terminal-active-view");
    const isIdleEmpty = currentPipelineStage === "idle" && terminalEntries.length === 0;
    if (emptyEl) emptyEl.classList.toggle("hidden", !isIdleEmpty);
    if (activeViewEl) activeViewEl.classList.toggle("hidden", isIdleEmpty);
    updateUserSummaryPanelVisibility();
  }

  function updateStepperUI() {
    const isFailed = currentPipelineStage === "failed" || currentPipelineStage === "stopped";
    const stageIdx = STAGE_ORDER.indexOf(isFailed ? lastRunningStage : currentPipelineStage);
    const aiFullySkipped = runSkipOptions.skipNarration && runSkipOptions.skipSlide;
    document.querySelectorAll("#terminal-stepper .terminal-step").forEach((el) => {
      const s = el.dataset.stage;
      const idx = STAGE_ORDER.indexOf(s);
      el.classList.remove("is-done", "is-active", "is-failed", "is-skipped");
      if (currentPipelineStage === "idle") return;
      if (currentPipelineStage === "done") {
        if (s === "ai" && aiFullySkipped) {
          el.classList.add("is-skipped");
        } else {
          el.classList.add("is-done");
        }
        return;
      }
      if (isFailed) {
        const failIdx = Math.max(0, stageIdx);
        if (idx >= 0 && idx < failIdx) el.classList.add("is-done");
        else if (idx === failIdx) el.classList.add("is-failed");
        return;
      }
      if (stageIdx >= 0) {
        if (idx < stageIdx) el.classList.add("is-done");
        else if (idx === stageIdx) el.classList.add("is-active");
      }
    });
    updateStageDurationsAndProgressUI();
  }

  function stopElapsedTimer() {
    if (elapsedTimerId) {
      clearInterval(elapsedTimerId);
      elapsedTimerId = null;
    }
  }

  function startElapsedTimer() {
    stopElapsedTimer();
    if (!taskStartedAt) taskStartedAt = Date.now();
    const badge = document.getElementById("terminal-elapsed-badge");
    const tick = () => {
      if (badge && taskStartedAt) {
        badge.textContent = formatElapsedMMSS(Date.now() - taskStartedAt);
      }
      updateStageDurationsAndProgressUI();
    };
    tick();
    elapsedTimerId = setInterval(tick, 1000);
  }

  function setLogsDrawerOpen(open, options = {}) {
    const drawerEl = document.getElementById("terminal-logs-drawer");
    const bodyEl = document.getElementById("terminal-logs-body");
    const toggleBtn = document.getElementById("btn-toggle-terminal-logs");
    const caretEl = document.getElementById("terminal-logs-caret");
    const isOpen = Boolean(open);
    if (drawerEl) drawerEl.classList.toggle("is-open", isOpen);
    if (bodyEl) bodyEl.classList.toggle("hidden", !isOpen);
    if (toggleBtn) toggleBtn.setAttribute("aria-expanded", isOpen ? "true" : "false");
    if (caretEl) caretEl.textContent = isOpen ? "▴" : "▾";
    updateUserSummaryPanelVisibility();

    if (isOpen) {
      requestAnimationFrame(() => {
        const outEl = document.getElementById("terminal-output");
        if (!outEl) return;
        if (options.scrollToError) {
          const errLines = outEl.querySelectorAll(".terminal-line.log-error");
          const lastErr = errLines.length > 0 ? errLines[errLines.length - 1] : null;
          if (lastErr) {
            lastErr.scrollIntoView({ behavior: "smooth", block: "center" });
            return;
          }
        }
        if (autoScrollEnabled) {
          outEl.scrollTop = outEl.scrollHeight;
          document.getElementById("btn-terminal-jump-bottom")?.classList.add("hidden");
        }
      });
    }
  }

  function setPipelineState(status, slug = "", taskMeta = null) {
    if (slug) currentTaskSlug = slug;
    const isRunning = status === "running";
    const livePulse = document.getElementById("terminal-live-pulse");
    const statusText = document.getElementById("terminal-status-text");
    const elapsedBadge = document.getElementById("terminal-elapsed-badge");
    const stopBtn = document.getElementById("btn-stop-task");
    const openStudioBtn = document.getElementById("btn-terminal-open-studio");
    const openPlanBtn = document.getElementById("btn-terminal-open-plan");

    if (livePulse) livePulse.classList.toggle("hidden", !isRunning);
    if (stopBtn) {
      stopBtn.disabled = !isRunning;
      stopBtn.classList.toggle("btn-danger", isRunning);
      stopBtn.classList.toggle("btn-tier-danger-subtle", !isRunning);
    }

    if (isRunning) {
      if (!isPipelineRunning()) {
        userPinnedTerminalMode = false;
        setTerminalMonitorMode("record", false);
        const wasFinished =
          currentPipelineStage === "done" ||
          currentPipelineStage === "failed" ||
          currentPipelineStage === "stopped";
        if (wasFinished) {
          const nowTs = Date.now();
          const recentLaunchEntries = terminalEntries.filter(
            (e) => nowTs - (e.createdAt || 0) <= 3000 && e.text.startsWith("🚀")
          );
          terminalEntries.length = 0;
          terminalEntries.push(...recentLaunchEntries);
          renderFilteredTerminalLogs();
        }
        currentPipelineStage = "prepare";
        lastRunningStage = "prepare";
        userOpenedLogsDuringRun = false;
        resetStageTimings();
        lastCompletionDetails = null;
        lastTaskElapsedMs = 0;
        activityEntries.length = 0;
        seedSkipOptionsForSlug(currentTaskSlug);
        terminalEntries.forEach((e) => {
          const meta = classifyTerminalLine(e.text, e.className);
          if (e.text.includes("--skip-narration")) runSkipOptions.skipNarration = true;
          if (e.text.includes("--skip-slide")) runSkipOptions.skipSlide = true;
          const act = extractHumanActivityFromLine(e.text, meta);
          if (act) activityEntries.push(act);
        });
        renderActivityFeed();
        taskStartedAt = taskMeta?.startTime || Date.now();
        markStageTransition("prepare", taskStartedAt);
        stepProgress = { current: 0, total: resolveTotalStepsForSlug(currentTaskSlug) };
        healCount = 0;
        errorCount = 0;
        if (!userOpenedLogsDuringRun) {
          setLogsDrawerOpen(false);
        }
      } else if (stepProgress.total === 0) {
        stepProgress.total = resolveTotalStepsForSlug(currentTaskSlug);
      }
      if (statusText) statusText.textContent = currentTaskSlug ? `진행 중 (${currentTaskSlug})` : "진행 중";
      if (elapsedBadge) elapsedBadge.classList.remove("hidden");
      if (openStudioBtn) openStudioBtn.classList.add("hidden");
      if (openPlanBtn) openPlanBtn.classList.add("hidden");
      startElapsedTimer();
    } else if (status === "completed") {
      currentPipelineStage = "done";
      stopElapsedTimer();
      const doneAt = taskMeta?.endTime || Date.now();
      finishAllOpenStages(doneAt);
      lastTaskElapsedMs =
        taskMeta?.startTime && taskMeta?.endTime
          ? Math.max(0, taskMeta.endTime - taskMeta.startTime)
          : taskStartedAt
            ? Math.max(0, doneAt - taskStartedAt)
            : 0;
      if (elapsedBadge && taskMeta?.startTime && taskMeta?.endTime) {
        elapsedBadge.textContent = formatElapsedMMSS(taskMeta.endTime - taskMeta.startTime);
        elapsedBadge.classList.remove("hidden");
      }
      if (statusText) statusText.textContent = currentTaskSlug ? `녹화 완료 (${currentTaskSlug})` : "녹화 완료";
      if (openStudioBtn) openStudioBtn.classList.toggle("hidden", !currentTaskSlug);
      if (openPlanBtn) openPlanBtn.classList.remove("hidden");
      fetchAndRenderCompletionSummary(currentTaskSlug);
    } else if (status === "failed" || status === "stopped") {
      currentPipelineStage = status;
      stopElapsedTimer();
      const endedAt = taskMeta?.endTime || Date.now();
      finishAllOpenStages(endedAt);
      lastTaskElapsedMs =
        taskMeta?.startTime && taskMeta?.endTime
          ? Math.max(0, taskMeta.endTime - taskMeta.startTime)
          : taskStartedAt
            ? Math.max(0, endedAt - taskStartedAt)
            : 0;
      if (elapsedBadge && taskMeta?.startTime && taskMeta?.endTime) {
        elapsedBadge.textContent = formatElapsedMMSS(taskMeta.endTime - taskMeta.startTime);
        elapsedBadge.classList.remove("hidden");
      }
      if (statusText) statusText.textContent = status === "failed" ? "녹화 실패" : "작업 중단됨";
      if (openStudioBtn) openStudioBtn.classList.add("hidden");
      if (openPlanBtn) openPlanBtn.classList.remove("hidden");
      renderActivityFeed();
      if (status === "failed") {
        setLogsDrawerOpen(true, { scrollToError: true });
      }
    } else {
      currentPipelineStage = "idle";
      lastRunningStage = "prepare";
      userOpenedLogsDuringRun = false;
      resetStageTimings();
      activityEntries.length = 0;
      runSkipOptions = { skipNarration: false, skipSlide: false };
      lastCompletionDetails = null;
      lastTaskElapsedMs = 0;
      renderActivityFeed();
      stopElapsedTimer();
      taskStartedAt = null;
      if (statusText) statusText.textContent = "대기 중";
      if (elapsedBadge) elapsedBadge.classList.add("hidden");
      if (openStudioBtn) openStudioBtn.classList.add("hidden");
      if (openPlanBtn) openPlanBtn.classList.add("hidden");
      setLogsDrawerOpen(false);
    }
    updateStepperUI();
    updateTerminalCountsAndMetrics();
    updateTopNavLiveBadge();
  }

  function isTerminalTabActive() {
    return Boolean(document.getElementById("tab-terminal")?.classList.contains("active"));
  }

  function getActiveOrQueuedRenderTask() {
    const t = studioState.activeRenderTask;
    return t && (t.status === "running" || t.status === "queued") ? t : null;
  }

  function isMergeRunning() {
    return Boolean(studioState.activeMergeProgressState && studioState.activeMergeProgressState.status === "running");
  }

  function updateTopNavLiveBadge() {
    const recRunning = isPipelineRunning();
    const activeRender = getActiveOrQueuedRenderTask();
    const renRunning = Boolean(activeRender);
    const mergeRunning = isMergeRunning();
    const qLen = Array.isArray(studioState.renderQueueList) ? studioState.renderQueueList.length : 0;

    const liveBadge = document.getElementById("console-live-badge");
    if (liveBadge) {
      liveBadge.style.display = recRunning || renRunning || mergeRunning ? "inline-flex" : "";
    }

    const recDot = document.getElementById("mode-dot-record");
    const recBadge = document.getElementById("mode-badge-record");
    if (recDot) recDot.classList.toggle("hidden", !recRunning);
    if (recBadge) {
      if (recRunning) {
        recBadge.textContent = `${computeOverallProgressPct()}%`;
        recBadge.classList.remove("hidden");
      } else {
        recBadge.classList.add("hidden");
      }
    }

    const renDot = document.getElementById("mode-dot-render");
    const renBadge = document.getElementById("mode-badge-render");
    if (renDot) renDot.classList.toggle("hidden", !renRunning && !mergeRunning);
    if (renBadge) {
      if (renRunning) {
        const pct = Math.min(100, Math.max(0, Number(activeRender.progress || 0)));
        renBadge.textContent = qLen > 0 ? `${pct}% · 대기 ${qLen}` : `${pct}%`;
        renBadge.classList.remove("hidden");
      } else if (mergeRunning) {
        const pct = Math.min(100, Math.max(0, Number(studioState.activeMergeProgressState?.percent || 0)));
        renBadge.textContent = `병합 ${pct}%`;
        renBadge.classList.remove("hidden");
      } else if (qLen > 0) {
        renBadge.textContent = `대기 ${qLen}`;
        renBadge.classList.remove("hidden");
      } else {
        renBadge.classList.add("hidden");
      }
    }
  }

  function setTerminalMonitorMode(mode, isUserAction = false) {
    activeTerminalMode = mode === "render" ? "render" : "record";
    if (isUserAction) {
      userPinnedTerminalMode = true;
    }
    const recBtn = document.getElementById("btn-mode-record");
    const renBtn = document.getElementById("btn-mode-render");
    const recPanel = document.getElementById("terminal-record-panel");
    const renPanel = document.getElementById("terminal-render-panel");

    if (recBtn) {
      recBtn.classList.toggle("active", activeTerminalMode === "record");
      recBtn.setAttribute("aria-selected", activeTerminalMode === "record" ? "true" : "false");
    }
    if (renBtn) {
      renBtn.classList.toggle("active", activeTerminalMode === "render");
      renBtn.setAttribute("aria-selected", activeTerminalMode === "render" ? "true" : "false");
    }
    if (recPanel) recPanel.classList.toggle("hidden", activeTerminalMode !== "record");
    if (renPanel) renPanel.classList.toggle("hidden", activeTerminalMode !== "render");

    if (activeTerminalMode === "render") {
      renderMonitorUI();
    }
  }

  function openRenderMonitor() {
    setTerminalMonitorMode("render", true);
    deps.switchTab?.("tab-terminal");
    updateRenderUI(false);
  }

  function onTabChanged(tabId) {
    if (tabId === "tab-terminal") {
      if (!userPinnedTerminalMode) {
        const recRunning = isPipelineRunning();
        const renRunning = Boolean(getActiveOrQueuedRenderTask());
        const mergeRunning = isMergeRunning();
        if (recRunning) {
          setTerminalMonitorMode("record", false);
        } else if (
          renRunning ||
          mergeRunning ||
          (currentPipelineStage === "idle" &&
            terminalEntries.length === 0 &&
            (lastCompletedRenderTask || studioState.activeMergeProgressState))
        ) {
          setTerminalMonitorMode("render", false);
        }
      }
      renderMonitorUI();
    }
    updateRenderUI(false);
  }

  function stopRenderElapsedTimer() {
    if (renderElapsedTimerId) {
      clearInterval(renderElapsedTimerId);
      renderElapsedTimerId = null;
    }
  }

  function startRenderElapsedTimer(task) {
    const startTs = Number(task?.startTime || 0);
    if (!startTs) return;
    const elapsedEl = document.getElementById("render-monitor-elapsed");
    const tick = () => {
      const active = getActiveOrQueuedRenderTask();
      if (!active || active.id !== task.id) {
        stopRenderElapsedTimer();
        return;
      }
      if (elapsedEl) {
        elapsedEl.textContent = formatElapsedMMSS(Date.now() - Number(active.startTime || startTs));
        elapsedEl.classList.remove("hidden");
      }
    };
    tick();
    if (!renderElapsedTimerId) {
      renderElapsedTimerId = setInterval(tick, 1000);
    }
  }

  function setRenderLogsDrawerOpen(open, options = {}) {
    renderLogsDrawerOpen = Boolean(open);
    const drawerEl = document.getElementById("render-logs-drawer");
    const bodyEl = document.getElementById("render-logs-body");
    const toggleBtn = document.getElementById("btn-toggle-render-logs");
    const caretEl = document.getElementById("render-logs-caret");
    const summaryArea = document.getElementById("render-monitor-summary-area");

    if (drawerEl) drawerEl.classList.toggle("is-open", renderLogsDrawerOpen);
    if (bodyEl) bodyEl.classList.toggle("hidden", !renderLogsDrawerOpen);
    if (toggleBtn) toggleBtn.setAttribute("aria-expanded", renderLogsDrawerOpen ? "true" : "false");
    if (caretEl) caretEl.textContent = renderLogsDrawerOpen ? "▴" : "▾";
    if (summaryArea) summaryArea.classList.toggle("hidden", renderLogsDrawerOpen);

    if (renderLogsDrawerOpen) {
      requestAnimationFrame(() => {
        const outEl = document.getElementById("render-log-output");
        if (!outEl) return;
        if (options.scrollToError) {
          const errLines = outEl.querySelectorAll(".terminal-line.log-error");
          const lastErr = errLines.length > 0 ? errLines[errLines.length - 1] : null;
          if (lastErr) {
            lastErr.scrollIntoView({ behavior: "smooth", block: "center" });
            return;
          }
        }
        if (renderLogsAutoScroll) {
          outEl.scrollTop = outEl.scrollHeight;
        }
      });
    }
  }

  function parseRenderTaskStageAndMode(task) {
    const logs = Array.isArray(task?.logs) ? task.logs : [];
    const joined = logs.join("\n");

    let renderModeLabel = "전체 렌더링";
    if (joined.includes("고속 캐시 재사용")) {
      renderModeLabel = "고속 캐시 재사용";
    } else if (joined.includes("통합 병합 시나리오")) {
      renderModeLabel = "통합 병합";
    } else if (joined.includes("부분 렌더링 모드")) {
      renderModeLabel = "부분 렌더링";
    }

    let stage = "prepare";
    if (task?.status === "completed") {
      stage = "done";
    } else if (
      joined.includes("자막·음성 고속 레이어 합성") ||
      joined.includes("자막·음성 합성") ||
      joined.includes("최종 MP4 키프레임 부분 패치") ||
      joined.includes("통합 병합 시나리오 고속")
    ) {
      stage = "compose";
    } else if (
      joined.includes("베이스 GOP 병합") ||
      joined.includes("FFmpeg 프레임 정밀 병합")
    ) {
      stage = "merge";
    } else if (
      Number(task?.renderedFrames || 0) > 0 ||
      joined.includes("Composition ") ||
      joined.includes("렌더링:") ||
      joined.includes("부분 구간 #")
    ) {
      stage = "render";
    }

    const mergeSkipped = renderModeLabel === "전체 렌더링" || renderModeLabel === "고속 캐시 재사용";
    return { renderModeLabel, stage, mergeSkipped, logs };
  }

  function extractRenderActivitiesFromLogs(logs) {
    const items = [];
    for (const raw of logs) {
      const line = String(raw || "").trim();
      if (!line) continue;
      if (/^Getting compositions$/i.test(line)) continue;
      if (/^Composition\s|^Codec\s|^Output\s|^Concurrency\s/i.test(line)) continue;
      if (/^🎞️ \[.+\] (?:렌더링|자막·음성 합성|베이스 GOP 병합|최종 MP4 부분 패치):\s*\[/.test(line)) continue;

      let kind = "info";
      let badge = "안내";
      if (/❌|실패|오류/.test(line)) {
        kind = "error";
        badge = "오류";
      } else if (/🎉|완료/.test(line)) {
        kind = "ok";
        badge = "완료";
      } else if (/자막·음성|부분 패치|합성/.test(line)) {
        kind = "info";
        badge = "합성";
      } else if (/번들/.test(line)) {
        kind = "info";
        badge = "번들";
      } else if (/병합|GOP/.test(line)) {
        kind = "info";
        badge = "병합";
      } else if (/부분 구간 #|전체 렌더링|고속 캐시 재사용|설정:/.test(line)) {
        kind = "step";
        badge = "렌더";
      } else if (/백그라운드 렌더러 시작/.test(line)) {
        kind = "info";
        badge = "시작";
      } else {
        continue;
      }

      const cleanText = line
        .replace(/^\s*\*\s*/, "")
        .replace(/^\s*·\s*/, "")
        .replace(/\s+/g, " ")
        .trim();
      items.push({ kind, badge, text: cleanText, metaTime: "" });
    }
    return items.slice(-60);
  }

  function getDisplayMonitorJob() {
    const activeRender = getActiveOrQueuedRenderTask();
    if (activeRender) return { kind: "render", task: activeRender };
    if (isMergeRunning()) return { kind: "merge", merge: studioState.activeMergeProgressState };
    if (lastDockActivityKind === "merge" && studioState.activeMergeProgressState) {
      return { kind: "merge", merge: studioState.activeMergeProgressState };
    }
    if (lastCompletedRenderTask) return { kind: "render", task: lastCompletedRenderTask };
    if (studioState.activeMergeProgressState) return { kind: "merge", merge: studioState.activeMergeProgressState };
    return null;
  }

  function setRenderStepperLabels(kind) {
    const isMerge = kind === "merge";
    const names = isMerge
      ? {
          prepare: "챕터·메타 분석",
          render: "슬라이드·음성",
          merge: "영상 병합",
          compose: "타임라인·저장",
          done: "완료",
        }
      : {
          prepare: "번들·에셋 준비",
          render: "영상 렌더링",
          merge: "구간 병합",
          compose: "자막·음성 합성",
          done: "완료",
        };
    document.querySelectorAll("#render-monitor-stepper .terminal-step").forEach((el) => {
      const key = el.dataset.rstage;
      const nameEl = el.querySelector(".step-name");
      if (nameEl && names[key]) nameEl.textContent = names[key];
    });
    const actTitle = document.querySelector("#render-activity-card .rec-panel-title");
    const actSub = document.querySelector("#render-activity-card .rec-panel-subtitle");
    const actEmpty = document.getElementById("render-activity-empty");
    if (actTitle) actTitle.textContent = isMerge ? "실시간 영상 병합 진행 내역" : "실시간 렌더링 진행 내역";
    if (actSub) {
      actSub.textContent = isMerge
        ? "챕터 확인·통합 슬라이드·FFmpeg 병합·타임라인 저장 단계를 표시합니다"
        : "번들 준비·프레임 인코딩·자막·음성 합성 주요 단계를 표시합니다";
    }
    if (actEmpty) {
      actEmpty.textContent = isMerge
        ? "영상 합치기가 시작되면 단계별 내역이 순서대로 표시됩니다..."
        : "렌더링이 시작되면 단계별 내역이 순서대로 표시됩니다...";
    }
    const resTitle = document.getElementById("render-result-title");
    if (resTitle) {
      resTitle.textContent = isMerge ? "영상 합치기(챕터 병합)가 완료되었습니다" : "최종 MP4 렌더링이 완료되었습니다";
    }
    const logsBtnText = document.querySelector("#btn-toggle-render-logs .terminal-logs-summary-left span:last-child");
    if (logsBtnText) {
      logsBtnText.textContent = isMerge ? "영상 병합 상세 로그 보기" : "렌더링 상세 로그 보기";
    }
    const kpiModeLabel = document.querySelector("#render-kpi-mode")?.parentElement?.querySelector(".rec-kpi-label");
    const kpiFramesLabel = document.querySelector("#render-kpi-frames")?.parentElement?.querySelector(".rec-kpi-label");
    if (kpiModeLabel) kpiModeLabel.textContent = isMerge ? "병합 방식" : "렌더링 방식";
    if (kpiFramesLabel) kpiFramesLabel.textContent = isMerge ? "포함 챕터" : "프레임 · FPS";
    const monitorTitle = document.getElementById("render-monitor-title");
    if (monitorTitle) monitorTitle.textContent = isMerge ? "영상 합치기 현황" : "MP4 렌더링 현황";
    const stopBtnSpan = document.querySelector("#btn-render-monitor-stop span");
    if (stopBtnSpan) stopBtnSpan.textContent = isMerge ? "병합 중지" : "렌더링 중단";
  }

  function classifyMergeStage(mState) {
    if (!mState) return "prepare";
    if (mState.status === "completed") return "done";
    const pct = Number(mState.percent || 0);
    const stageStr = String(mState.stage || "");
    if (/저장|타임라인|동기화|최종|마무리/.test(stageStr) || pct >= 85) return "compose";
    if (/FFmpeg|병합 중|시퀀스|연결|복사|concat|인코딩/i.test(stageStr) || pct >= 45) return "merge";
    if (/슬라이드|목차|대목차|TTS|음성|오프닝|Contents/i.test(stageStr) || pct >= 18) return "render";
    return "prepare";
  }

  function extractMergeActivitiesFromLogs(logs) {
    const items = [];
    for (const raw of logs) {
      const line = String(raw || "").trim();
      if (!line) continue;
      let kind = "info";
      let badge = "안내";
      if (/오류|실패|❌/.test(line)) {
        kind = "error";
        badge = "오류";
      } else if (/완료|🎉/.test(line)) {
        kind = "ok";
        badge = "완료";
      } else if (/슬라이드|목차|대목차|음성|TTS|Contents/i.test(line)) {
        kind = "step";
        badge = "슬라이드";
      } else if (/FFmpeg|병합|시퀀스|concat|연결/i.test(line)) {
        kind = "step";
        badge = "병합";
      } else if (/타임라인|저장|동기화|최종/.test(line)) {
        kind = "info";
        badge = "저장";
      } else if (/소스|확인|준비|초기화/.test(line)) {
        kind = "info";
        badge = "준비";
      }
      items.push({ kind, badge, text: line, metaTime: "" });
    }
    return items.slice(-60);
  }

  function renderMonitorUI() {
    const emptyEl = document.getElementById("render-monitor-empty");
    const activeEl = document.getElementById("render-monitor-active");
    if (!emptyEl || !activeEl) return;

    const job = getDisplayMonitorJob();
    if (!job) {
      emptyEl.classList.remove("hidden");
      activeEl.classList.add("hidden");
      stopRenderElapsedTimer();
      return;
    }

    emptyEl.classList.add("hidden");
    activeEl.classList.remove("hidden");
    setRenderStepperLabels(job.kind);

    if (job.kind === "merge") {
      const mState = job.merge;
      const slug = mState.slug || mState.outputSlug || "merged-demo";
      const isRunning = mState.status === "running";
      const isCompleted = mState.status === "completed";
      const isFailed = mState.status === "failed";
      const isStopped = mState.status === "stopped";
      const pct = isCompleted ? 100 : Math.min(100, Math.max(0, Number(mState.percent || 0)));
      const stage = classifyMergeStage(mState);
      const mergeModeLabel = mState.mergeMode === "chapters" ? "챕터 종합본" : "단일 통합 영상";
      const chapterCount = Array.isArray(mState.slugs) ? mState.slugs.length : 0;
      const logs = Array.isArray(mState.logs) && mState.logs.length > 0
        ? mState.logs
        : mState.stage
          ? [`[${pct}%] ${mState.stage}`]
          : [];

      const livePulse = document.getElementById("render-monitor-live-pulse");
      const statusText = document.getElementById("render-monitor-status-text");
      const fpsBadge = document.getElementById("render-monitor-fps-badge");
      const elapsedBadge = document.getElementById("render-monitor-elapsed");
      const stopBtn = document.getElementById("btn-render-monitor-stop");
      const openStudioBtn = document.getElementById("btn-render-monitor-open-studio");
      const dlBtn = document.getElementById("btn-render-monitor-download");

      if (livePulse) livePulse.classList.toggle("hidden", !isRunning);
      if (statusText) {
        if (isRunning) statusText.textContent = `병합 중 (${slug})`;
        else if (isCompleted) statusText.textContent = `병합 완료 (${slug})`;
        else if (isFailed) statusText.textContent = `병합 실패 (${slug})`;
        else statusText.textContent = `병합 중지됨 (${slug})`;
      }
      if (fpsBadge) fpsBadge.textContent = "병합";
      if (stopBtn) {
        stopBtn.disabled = !isRunning;
        stopBtn.classList.toggle("btn-danger", isRunning);
        stopBtn.classList.toggle("btn-tier-danger-subtle", !isRunning);
      }
      if (openStudioBtn) {
        openStudioBtn.classList.toggle("hidden", !isCompleted);
        openStudioBtn.dataset.slug = slug;
      }
      if (dlBtn) {
        dlBtn.classList.toggle("hidden", !isCompleted);
        if (isCompleted && slug) {
          dlBtn.href = `/api/download/${slug}`;
          dlBtn.download = `${slug}-final.mp4`;
        }
      }

      if (isRunning) {
        startRenderElapsedTimer(mState);
      } else {
        stopRenderElapsedTimer();
        if (elapsedBadge) {
          if (mState.startTime && mState.endTime) {
            elapsedBadge.textContent = formatElapsedMMSS(Math.max(0, mState.endTime - mState.startTime));
            elapsedBadge.classList.remove("hidden");
          } else {
            elapsedBadge.classList.add("hidden");
          }
        }
      }

      const headlineEl = document.getElementById("render-monitor-headline");
      if (headlineEl) {
        if (isCompleted) {
          headlineEl.textContent = `'${slug}' 영상 병합과 통합 슬라이드·타임라인 동기화가 완료되었습니다!`;
        } else if (isFailed) {
          headlineEl.textContent = mState.error
            ? `병합 실패: ${mState.error}`
            : "영상 병합 중 오류가 발생했습니다. 아래 상세 로그를 확인해 주세요.";
        } else if (isStopped) {
          headlineEl.textContent = "사용자에 의해 영상 병합 작업이 중단되었습니다.";
        } else {
          headlineEl.textContent = mState.stage || "챕터 영상을 하나로 병합하고 있습니다...";
        }
      }

      const framesMetric = document.getElementById("render-metric-frames");
      const modeMetric = document.getElementById("render-metric-mode");
      const queueMetric = document.getElementById("render-metric-queue");
      if (framesMetric) framesMetric.textContent = chapterCount > 0 ? `챕터 ${chapterCount}개` : "챕터 -";
      if (modeMetric) modeMetric.textContent = `모드 ${mergeModeLabel}`;
      if (queueMetric) queueMetric.textContent = "대기 0";

      const fillEl = document.getElementById("render-monitor-progress-fill");
      const pctEl = document.getElementById("render-monitor-progress-pct");
      if (fillEl) {
        fillEl.style.width = `${pct}%`;
        fillEl.classList.toggle("is-done", isCompleted);
        fillEl.classList.toggle("is-failed", isFailed);
      }
      if (pctEl) pctEl.textContent = `${pct}%`;

      const qBar = document.getElementById("render-monitor-queue-bar");
      if (qBar) qBar.classList.add("hidden");

      const stageIdx = RENDER_STAGE_ORDER.indexOf(stage);
      document.querySelectorAll("#render-monitor-stepper .terminal-step").forEach((el) => {
        const s = el.dataset.rstage;
        const idx = RENDER_STAGE_ORDER.indexOf(s);
        el.classList.remove("is-done", "is-active", "is-failed", "is-skipped");
        if (isCompleted) {
          el.classList.add("is-done");
        } else if (isFailed || isStopped) {
          if (idx >= 0 && idx < stageIdx) el.classList.add("is-done");
          else if (idx === stageIdx) el.classList.add("is-failed");
        } else if (stageIdx >= 0) {
          if (idx < stageIdx) el.classList.add("is-done");
          else if (idx === stageIdx) el.classList.add("is-active");
        }
      });

      const setStepMeta = (key, timeText, detailText) => {
        const tEl = document.getElementById(`rstep-time-${key}`);
        const dEl = document.getElementById(`rstep-detail-${key}`);
        if (tEl && timeText !== undefined) tEl.textContent = timeText;
        if (dEl && detailText !== undefined) dEl.textContent = detailText;
      };
      setStepMeta("prepare", stageIdx > 0 || isCompleted ? "완료 ✓" : isRunning ? "진행 중" : "-", chapterCount > 0 ? `소스 ${chapterCount}개 확인` : "챕터 정보 확인");
      setStepMeta("render", stageIdx > 1 || isCompleted ? "완료 ✓" : stage === "render" && isRunning ? `${pct}%` : "-", "통합 표지·목차·TTS");
      setStepMeta("merge", stageIdx > 2 || isCompleted ? "완료 ✓" : stage === "merge" && isRunning ? `${pct}%` : "-", "FFmpeg 시퀀스 결합");
      setStepMeta("compose", isCompleted ? "완료 ✓" : stage === "compose" && isRunning ? `${pct}%` : isFailed && stage === "compose" ? "실패" : "-", "edit-plan·자막 저장");
      setStepMeta("done", isCompleted ? "완료 ✓" : "-", "최종 병합 MP4 확인");

      const actCard = document.getElementById("render-activity-card");
      const resCard = document.getElementById("render-result-summary-card");
      if (actCard) actCard.classList.toggle("hidden", isCompleted);
      if (resCard) resCard.classList.toggle("hidden", !isCompleted);

      if (isCompleted) {
        const sizeMb = mState.outputSizeBytes
          ? `${(mState.outputSizeBytes / (1024 * 1024)).toFixed(2)}MB`
          : "-";
        const elapsedStr =
          mState.startTime && mState.endTime
            ? formatStageSec(Math.max(0, mState.endTime - mState.startTime))
            : "-";
        if (document.getElementById("render-result-slug")) document.getElementById("render-result-slug").textContent = slug;
        if (document.getElementById("render-kpi-elapsed")) document.getElementById("render-kpi-elapsed").textContent = elapsedStr;
        if (document.getElementById("render-kpi-size")) document.getElementById("render-kpi-size").textContent = sizeMb;
        if (document.getElementById("render-kpi-frames")) document.getElementById("render-kpi-frames").textContent = chapterCount > 0 ? `${chapterCount}개 챕터` : "-";
        if (document.getElementById("render-kpi-mode")) document.getElementById("render-kpi-mode").textContent = mergeModeLabel;
        if (document.getElementById("btn-render-summary-open-studio")) {
          document.getElementById("btn-render-summary-open-studio").dataset.slug = slug;
        }
        if (document.getElementById("btn-render-summary-download") && slug) {
          const sdl = document.getElementById("btn-render-summary-download");
          sdl.href = `/api/download/${slug}`;
          sdl.download = `${slug}-final.mp4`;
        }
      } else {
        const activities = extractMergeActivitiesFromLogs(logs);
        const listEl = document.getElementById("render-activity-list");
        const emptyActEl = document.getElementById("render-activity-empty");
        const countEl = document.getElementById("render-activity-count");
        if (countEl) countEl.textContent = `${activities.length}건`;
        if (listEl) {
          listEl.querySelectorAll(".rec-activity-item").forEach((el) => el.remove());
          if (emptyActEl) emptyActEl.classList.toggle("hidden", activities.length > 0);
          if (activities.length > 0) {
            const frag = document.createDocumentFragment();
            activities.forEach((item, idx) => {
              frag.appendChild(createActivityItemEl(item, isRunning && idx === activities.length - 1));
            });
            listEl.appendChild(frag);
            listEl.scrollTop = listEl.scrollHeight;
          }
        }
      }

      const logMetaEl = document.getElementById("render-log-summary-meta");
      if (logMetaEl) {
        logMetaEl.textContent = isFailed ? `${logs.length}줄 · 실패` : `${logs.length}줄`;
      }
      const logKey = `merge|${slug}|${mState.status || ""}|${logs.length}|${logs[logs.length - 1] || ""}`;
      if (logKey !== lastRenderLogRenderedKey) {
        lastRenderLogRenderedKey = logKey;
        const outEl = document.getElementById("render-log-output");
        if (outEl) {
          const frag = document.createDocumentFragment();
          for (const rawLine of logs) {
            const meta = classifyTerminalLine(rawLine);
            frag.appendChild(
              createTerminalRowEl({
                timeStr: "",
                text: String(rawLine || ""),
                className: meta.className,
                category: meta.category,
                badge: meta.badge,
              })
            );
          }
          outEl.innerHTML = "";
          outEl.appendChild(frag);
          if (renderLogsAutoScroll) {
            outEl.scrollTop = outEl.scrollHeight;
          }
        }
      }

      if (isFailed && slug && lastFailedDrawerAutoOpenedTaskId !== `merge-${slug}-${mState.startTime || ""}`) {
        lastFailedDrawerAutoOpenedTaskId = `merge-${slug}-${mState.startTime || ""}`;
        setRenderLogsDrawerOpen(true, { scrollToError: true });
      }
      return;
    }

    const task = job.task;

    const isRunning = task.status === "running" || task.status === "queued";
    const isCompleted = task.status === "completed";
    const isFailed = task.status === "failed";
    const isStopped = task.status === "stopped";

    const { renderModeLabel, stage, mergeSkipped, logs } = parseRenderTaskStageAndMode(task);
    const pct = isCompleted ? 100 : Math.min(100, Math.max(0, Number(task.progress || 0)));
    const fps = task.fps || 30;
    const totalFrames = Number(task.totalFrames || 0);
    const renderedFrames = Number(task.renderedFrames || 0);
    const qList = Array.isArray(studioState.renderQueueList) ? studioState.renderQueueList : [];

    // Header
    const livePulse = document.getElementById("render-monitor-live-pulse");
    const statusText = document.getElementById("render-monitor-status-text");
    const fpsBadge = document.getElementById("render-monitor-fps-badge");
    const elapsedBadge = document.getElementById("render-monitor-elapsed");
    const stopBtn = document.getElementById("btn-render-monitor-stop");
    const openStudioBtn = document.getElementById("btn-render-monitor-open-studio");
    const dlBtn = document.getElementById("btn-render-monitor-download");

    if (livePulse) livePulse.classList.toggle("hidden", !isRunning);
    if (statusText) {
      if (task.status === "queued") statusText.textContent = `대기 중 (${task.slug})`;
      else if (isRunning) statusText.textContent = `진행 중 (${task.slug})`;
      else if (isCompleted) statusText.textContent = `렌더링 완료 (${task.slug})`;
      else if (isFailed) statusText.textContent = `렌더링 실패 (${task.slug})`;
      else statusText.textContent = `렌더링 취소됨 (${task.slug})`;
    }
    if (fpsBadge) fpsBadge.textContent = `${fps}fps`;
    if (stopBtn) {
      stopBtn.disabled = !isRunning;
      stopBtn.classList.toggle("btn-danger", isRunning);
      stopBtn.classList.toggle("btn-tier-danger-subtle", !isRunning);
    }
    if (openStudioBtn) {
      openStudioBtn.classList.toggle("hidden", !isCompleted);
      openStudioBtn.dataset.slug = task.slug || "";
    }
    if (dlBtn) {
      dlBtn.classList.toggle("hidden", !isCompleted);
      if (isCompleted && task.slug) {
        dlBtn.href = `/api/download/${task.slug}`;
        dlBtn.download = `${task.slug}-final.mp4`;
      }
    }

    if (isRunning) {
      startRenderElapsedTimer(task);
    } else {
      stopRenderElapsedTimer();
      if (elapsedBadge) {
        if (task.startTime && task.endTime) {
          elapsedBadge.textContent = formatElapsedMMSS(Math.max(0, task.endTime - task.startTime));
          elapsedBadge.classList.remove("hidden");
        } else {
          elapsedBadge.classList.add("hidden");
        }
      }
    }

    // Hero card
    const headlineEl = document.getElementById("render-monitor-headline");
    if (headlineEl) {
      if (isCompleted) {
        headlineEl.textContent = "최종 MP4 렌더링과 자막·음성 합성이 완료되었습니다!";
      } else if (isFailed) {
        headlineEl.textContent = task.error
          ? `렌더링 실패: ${task.error}`
          : "렌더링 중 오류가 발생했습니다. 아래 상세 로그를 확인해 주세요.";
      } else if (isStopped) {
        headlineEl.textContent = "사용자에 의해 렌더링 작업이 중단되었습니다.";
      } else if (stage === "prepare") {
        headlineEl.textContent = "Remotion 번들과 시나리오 에셋을 준비하고 있습니다...";
      } else if (stage === "render") {
        headlineEl.textContent =
          totalFrames > 0
            ? `영상을 프레임 단위로 렌더링하고 있습니다 (${renderedFrames.toLocaleString()}/${totalFrames.toLocaleString()}f · ${fps}fps)`
            : "영상을 프레임 단위로 렌더링하고 있습니다...";
      } else if (stage === "merge") {
        headlineEl.textContent = "수정된 구간을 기존 베이스 영상과 병합하고 있습니다...";
      } else if (stage === "compose") {
        headlineEl.textContent = "자막 스트립과 TTS 음성을 최종 MP4에 고속 합성하고 있습니다...";
      }
    }

    const framesMetric = document.getElementById("render-metric-frames");
    const modeMetric = document.getElementById("render-metric-mode");
    const queueMetric = document.getElementById("render-metric-queue");
    if (framesMetric) {
      framesMetric.textContent =
        totalFrames > 0 ? `프레임 ${renderedFrames.toLocaleString()}/${totalFrames.toLocaleString()}` : "프레임 -";
    }
    if (modeMetric) modeMetric.textContent = `모드 ${renderModeLabel}`;
    if (queueMetric) queueMetric.textContent = `대기 ${qList.length}`;

    const fillEl = document.getElementById("render-monitor-progress-fill");
    const pctEl = document.getElementById("render-monitor-progress-pct");
    if (fillEl) {
      fillEl.style.width = `${pct}%`;
      fillEl.classList.toggle("is-done", isCompleted);
      fillEl.classList.toggle("is-failed", isFailed);
    }
    if (pctEl) pctEl.textContent = `${pct}%`;

    // Queue bar
    const qBar = document.getElementById("render-monitor-queue-bar");
    const qChips = document.getElementById("render-monitor-queue-chips");
    if (qBar && qChips) {
      qBar.classList.toggle("hidden", qList.length === 0);
      if (qList.length > 0) {
        qChips.innerHTML = "";
        qList.forEach((item, idx) => {
          const chip = document.createElement("span");
          chip.className = "render-queue-chip";
          chip.textContent = `${idx + 1}. ${item.slug || "-"} (${item.fps || 30}fps)`;
          qChips.appendChild(chip);
        });
      }
    }

    // 5-Step cards
    const stageIdx = RENDER_STAGE_ORDER.indexOf(stage);
    document.querySelectorAll("#render-monitor-stepper .terminal-step").forEach((el) => {
      const s = el.dataset.rstage;
      const idx = RENDER_STAGE_ORDER.indexOf(s);
      el.classList.remove("is-done", "is-active", "is-failed", "is-skipped");
      if (isCompleted) {
        if (s === "merge" && mergeSkipped) el.classList.add("is-skipped");
        else el.classList.add("is-done");
      } else if (isFailed || isStopped) {
        if (s === "merge" && mergeSkipped && idx < stageIdx) el.classList.add("is-skipped");
        else if (idx >= 0 && idx < stageIdx) el.classList.add("is-done");
        else if (idx === stageIdx) el.classList.add("is-failed");
      } else if (stageIdx >= 0) {
        if (s === "merge" && mergeSkipped && idx < stageIdx) el.classList.add("is-skipped");
        else if (idx < stageIdx) el.classList.add("is-done");
        else if (idx === stageIdx) el.classList.add("is-active");
      }
    });

    const setStepMeta = (key, timeText, detailText) => {
      const tEl = document.getElementById(`rstep-time-${key}`);
      const dEl = document.getElementById(`rstep-detail-${key}`);
      if (tEl && timeText !== undefined) tEl.textContent = timeText;
      if (dEl && detailText !== undefined) dEl.textContent = detailText;
    };
    setStepMeta("prepare", stageIdx > 0 || isCompleted ? "완료 ✓" : isRunning ? "진행 중" : "-", "번들 캐시·오디오 확인");
    setStepMeta(
      "render",
      isCompleted || stageIdx > 1 ? "완료 ✓" : stage === "render" && isRunning ? `${pct}%` : "-",
      totalFrames > 0 ? `${renderedFrames.toLocaleString()}/${totalFrames.toLocaleString()}f · ${fps}fps` : "프레임 인코딩 진행"
    );
    setStepMeta(
      "merge",
      mergeSkipped ? "건너뜀" : isCompleted || stageIdx > 2 ? "완료 ✓" : stage === "merge" && isRunning ? "진행 중" : "-",
      mergeSkipped ? "해당 없음" : "부분 블러 GOP 병합"
    );
    setStepMeta(
      "compose",
      isCompleted ? "완료 ✓" : stage === "compose" && isRunning ? `${pct}%` : isFailed && stage === "compose" ? "실패" : "-",
      "FFmpeg 자막·음성 합성"
    );
    setStepMeta("done", isCompleted ? "완료 ✓" : "-", "최종 MP4 확인");

    // Activity Feed vs Completion Summary
    const actCard = document.getElementById("render-activity-card");
    const resCard = document.getElementById("render-result-summary-card");
    if (actCard) actCard.classList.toggle("hidden", isCompleted);
    if (resCard) resCard.classList.toggle("hidden", !isCompleted);

    if (isCompleted) {
      const sizeMb = task.outputSizeBytes
        ? `${(task.outputSizeBytes / (1024 * 1024)).toFixed(2)}MB`
        : "-";
      const elapsedStr =
        task.startTime && task.endTime
          ? formatStageSec(Math.max(0, task.endTime - task.startTime))
          : "-";
      if (document.getElementById("render-result-slug")) {
        document.getElementById("render-result-slug").textContent = task.slug || "-";
      }
      if (document.getElementById("render-kpi-elapsed")) {
        document.getElementById("render-kpi-elapsed").textContent = elapsedStr;
      }
      if (document.getElementById("render-kpi-size")) {
        document.getElementById("render-kpi-size").textContent = sizeMb;
      }
      if (document.getElementById("render-kpi-frames")) {
        document.getElementById("render-kpi-frames").textContent =
          totalFrames > 0 ? `${totalFrames.toLocaleString()}f · ${fps}fps` : `${fps}fps`;
      }
      if (document.getElementById("render-kpi-mode")) {
        document.getElementById("render-kpi-mode").textContent = renderModeLabel;
      }
      if (document.getElementById("btn-render-summary-open-studio")) {
        document.getElementById("btn-render-summary-open-studio").dataset.slug = task.slug || "";
      }
      if (document.getElementById("btn-render-summary-download") && task.slug) {
        const sdl = document.getElementById("btn-render-summary-download");
        sdl.href = `/api/download/${task.slug}`;
        sdl.download = `${task.slug}-final.mp4`;
      }
    } else {
      const activities = extractRenderActivitiesFromLogs(logs);
      const listEl = document.getElementById("render-activity-list");
      const emptyActEl = document.getElementById("render-activity-empty");
      const countEl = document.getElementById("render-activity-count");
      if (countEl) countEl.textContent = `${activities.length}건`;
      if (listEl) {
        listEl.querySelectorAll(".rec-activity-item").forEach((el) => el.remove());
        if (emptyActEl) emptyActEl.classList.toggle("hidden", activities.length > 0);
        if (activities.length > 0) {
          const frag = document.createDocumentFragment();
          activities.forEach((item, idx) => {
            frag.appendChild(createActivityItemEl(item, isRunning && idx === activities.length - 1));
          });
          listEl.appendChild(frag);
          listEl.scrollTop = listEl.scrollHeight;
        }
      }
    }

    // Detail Logs Drawer
    const logMetaEl = document.getElementById("render-log-summary-meta");
    if (logMetaEl) {
      logMetaEl.textContent = isFailed ? `${logs.length}줄 · 실패` : `${logs.length}줄`;
    }
    const logKey = `${task.id || ""}|${task.status || ""}|${logs.length}|${logs[logs.length - 1] || ""}`;
    if (logKey !== lastRenderLogRenderedKey) {
      lastRenderLogRenderedKey = logKey;
      const outEl = document.getElementById("render-log-output");
      if (outEl) {
        const frag = document.createDocumentFragment();
        for (const rawLine of logs) {
          const meta = classifyTerminalLine(rawLine);
          frag.appendChild(
            createTerminalRowEl({
              timeStr: "",
              text: String(rawLine || ""),
              className: meta.className,
              category: meta.category,
              badge: meta.badge,
            })
          );
        }
        outEl.innerHTML = "";
        outEl.appendChild(frag);
        if (renderLogsAutoScroll) {
          outEl.scrollTop = outEl.scrollHeight;
        }
      }
    }

    if (isFailed && task.id && lastFailedDrawerAutoOpenedTaskId !== task.id) {
      lastFailedDrawerAutoOpenedTaskId = task.id;
      setRenderLogsDrawerOpen(true, { scrollToError: true });
    }
  }

  function updatePipelineFromLine(text, meta) {
    const line = String(text || "");
    const launchMatch = line.match(/🚀\s*(?:\[시작\]\s*)?'([^']+)'/);
    if (launchMatch && !isPipelineRunning()) {
      setPipelineState("running", launchMatch[1]);
    }
    if (line.includes("--skip-narration")) runSkipOptions.skipNarration = true;
    if (line.includes("--generate-narration")) runSkipOptions.skipNarration = false;
    if (line.includes("--skip-slide")) runSkipOptions.skipSlide = true;
    if (line.includes("--generate-slide")) runSkipOptions.skipSlide = false;

    if (meta.category === "error") errorCount++;
    if (/자가\s*치유\s*성공|자동\s*교정\s*완료/.test(line)) healCount++;

    const totalMatch = line.match(/총\s*(\d+)\s*단계/);
    if (totalMatch) {
      stepProgress.total = Number(totalMatch[1]);
    }

    const stepMatch = line.match(/\[(\d+)\s*\/\s*(\d+)\]/);
    const msActionMatch = line.match(
      /\[\d+ms\]\s*(click|type|navigate|hover|dragAndDrop|upload|selectOption|scroll|wait|press|rightclick|dblclick|closePopup|scrape|script):\s*(.*)$/i
    );
    const skipMatch = line.match(/\[건너뜀\]\s*\w+:\s*(.*)$/);
    if (stepMatch) {
      stepProgress.current = Number(stepMatch[1]);
      stepProgress.total = Number(stepMatch[2]);
    } else if (msActionMatch || skipMatch) {
      stepProgress.current += 1;
      if (stepProgress.total === 0) {
        stepProgress.total = resolveTotalStepsForSlug(currentTaskSlug);
      }
    }
    if (msActionMatch && msActionMatch[2]) {
      latestActionLabel = msActionMatch[2].trim();
    } else {
      const bracketActMatch = line.match(
        /\]\s*(click|type|navigate|hover|dragAndDrop|upload|scroll|wait|press):\s*(.*)$/i
      );
      if (bracketActMatch && bracketActMatch[2]) {
        latestActionLabel = bracketActMatch[2].trim();
      }
    }

    const activityItem = extractHumanActivityFromLine(line, meta);
    if (activityItem) {
      pushActivityEntry(activityItem);
    }

    if (currentPipelineStage === "done" || currentPipelineStage === "failed" || currentPipelineStage === "stopped") {
      return;
    }

    const advanceTo = (nextStage) => {
      if (STAGE_ORDER.indexOf(nextStage) > STAGE_ORDER.indexOf(currentPipelineStage)) {
        currentPipelineStage = nextStage;
        if (nextStage !== "done") {
          lastRunningStage = nextStage;
          markStageTransition(nextStage);
        } else {
          finishAllOpenStages();
        }
      }
    };

    if (msActionMatch || skipMatch || /\]\s*(click|type|navigate|hover|dragAndDrop|upload|scroll|wait|press):|\[\d+\s*\/\s*\d+\]/i.test(line)) {
      advanceTo("record");
    }
    if (/build-edit-plan|edit-plan\.json|편집 플랜 생성|타임라인 구간 기록/.test(line)) {
      advanceTo("editplan");
    } else if (/\[순수 녹화 완료\]|생성을 건너뛰었습니다/.test(line)) {
      runSkipOptions.skipNarration = true;
      runSkipOptions.skipSlide = true;
      advanceTo("done");
    } else if (/\[AI 자동 후가공 \(슬라이드 제외\)\]/.test(line)) {
      runSkipOptions.skipNarration = false;
      runSkipOptions.skipSlide = true;
      advanceTo("ai");
    } else if (/\[오프닝 슬라이드 단독 합성/.test(line)) {
      runSkipOptions.skipNarration = true;
      runSkipOptions.skipSlide = false;
      advanceTo("ai");
    } else if (/AI 자동 후가공 완료|AI 대본·음성 생성 완료|오프닝 슬라이드 합성 완료/.test(line)) {
      advanceTo("done");
    } else if (/AI 자동 후가공|AI 대본|오프닝 슬라이드|Edge-TTS/.test(line)) {
      advanceTo("ai");
    }
  }

  function matchesTerminalFilter(entry) {
    if (activeLogFilter !== "all" && entry.category !== activeLogFilter) return false;
    if (logSearchQuery && !entry.text.toLowerCase().includes(logSearchQuery)) return false;
    return true;
  }

  function createTerminalRowEl(entry) {
    const row = document.createElement("div");
    row.className = `terminal-line ${entry.className}`.trim();

    const timeSpan = document.createElement("span");
    timeSpan.className = "tl-time";
    timeSpan.textContent = entry.timeStr;

    const badgeSpan = document.createElement("span");
    badgeSpan.className = `tl-badge tl-badge-${entry.category}`;
    badgeSpan.textContent = entry.badge;

    const msgSpan = document.createElement("span");
    msgSpan.className = "tl-msg";
    msgSpan.textContent = entry.text;

    row.appendChild(timeSpan);
    row.appendChild(badgeSpan);
    row.appendChild(msgSpan);
    return row;
  }

  function renderFilteredTerminalLogs() {
    const outEl = document.getElementById("terminal-output");
    const jumpEl = document.getElementById("btn-terminal-jump-bottom");
    if (!outEl) return;

    if (terminalEntries.length === 0) {
      outEl.innerHTML = "";
      if (jumpEl) jumpEl.classList.add("hidden");
      updateMonitorVisibilityAndSummary();
      return;
    }

    const frag = document.createDocumentFragment();
    for (const entry of terminalEntries) {
      if (matchesTerminalFilter(entry)) {
        frag.appendChild(createTerminalRowEl(entry));
      }
    }
    outEl.innerHTML = "";
    outEl.appendChild(frag);
    updateMonitorVisibilityAndSummary();
    if (autoScrollEnabled) {
      outEl.scrollTop = outEl.scrollHeight;
      if (jumpEl) jumpEl.classList.add("hidden");
    }
  }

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

    updateTopNavLiveBadge();
    renderMonitorUI();

    const dockEl = document.getElementById("background-render-dock");
    if (!dockEl) return;

    if (isTerminalTabActive()) {
      dockEl.classList.add("hidden");
      return;
    }

    const detailDockBtn = document.getElementById("btn-open-render-monitor-dock");

    if (isRunning) {
      lastDockActivityKind = "render";
      if (detailDockBtn) detailDockBtn.classList.remove("hidden");
      dockEl.classList.remove("hidden", "dock-completed", "dock-failed");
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
      if (detailDockBtn) detailDockBtn.classList.remove("hidden");
      dockEl.classList.remove("hidden", "dock-completed", "dock-failed");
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
      if (detailDockBtn) detailDockBtn.classList.remove("hidden");
      dockEl.classList.remove("hidden");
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
      if (detailDockBtn) detailDockBtn.classList.remove("hidden");
      dockEl.classList.remove("hidden");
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
            const snapTask = d.task || null;
            studioState.renderQueueList = Array.isArray(d.queue) ? d.queue : [];
            if (snapTask && (snapTask.status === "running" || snapTask.status === "queued")) {
              studioState.activeRenderTask = snapTask;
            } else if (snapTask) {
              studioState.activeRenderTask = null;
              lastCompletedRenderTask = snapTask;
            } else {
              studioState.activeRenderTask = null;
            }
            updateRenderUI(true);
          }
        }).catch(() => {});
        fetch("/api/video-edit/merge/status").then((r) => (r.ok ? r.json() : null)).then((d) => {
          if (d && d.job) {
            const j = d.job;
            studioState.activeMergeProgressState = {
              ...j,
              slug: j.slug || j.outputSlug || "merged-demo",
              done: j.status !== "running",
              logs: Array.isArray(j.logs) ? j.logs : j.stage ? [`[${Math.round(Number(j.percent || 0))}%] ${j.stage}`] : [],
            };
            updateRenderUI(true);
          }
        }).catch(() => {});
      }
    };

    sseSource.onerror = () => {
      if (!sseHadDisconnect) {
        sseHadDisconnect = true;
        if (terminalEntries.length > 0 || currentPipelineStage !== "idle") {
          appendTerminalLog("⚠️ 실시간 연결이 끊겨 자동 재연결을 시도 중입니다...", "system-line");
        }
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
            const pctNum = Math.max(0, Math.min(100, Math.round(Number(data.percent ?? 0))));
            const prevState = studioState.activeMergeProgressState || {};
            let nextLogs = Array.isArray(data.logs)
              ? [...data.logs]
              : Array.isArray(prevState.logs)
                ? [...prevState.logs]
                : [];
            if (!Array.isArray(data.logs) && data.stage) {
              const entry = `[${pctNum}%] ${String(data.stage).trim()}`;
              if (nextLogs[nextLogs.length - 1] !== entry) {
                nextLogs.push(entry);
                if (nextLogs.length > 200) nextLogs = nextLogs.slice(-200);
              }
            }
            mergeDockDismissed = false;
            lastDockActivityKind = "merge";
            studioState.activeMergeProgressState = {
              slug: data.slug || prevState.slug || "merged-demo",
              slugs: Array.isArray(data.slugs) ? data.slugs : prevState.slugs,
              mergeMode: data.mergeMode || prevState.mergeMode,
              percent: Number(data.percent ?? 0),
              stage: data.stage || "",
              status: mergeStatus,
              startTime: data.startTime || prevState.startTime || Date.now(),
              endTime: data.endTime || (isDone ? Date.now() : undefined),
              outputSizeBytes: data.outputSizeBytes ?? prevState.outputSizeBytes,
              error: data.error || prevState.error,
              logs: nextLogs,
              done: isDone,
            };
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
          const snapTask = data.task || null;
          studioState.renderQueueList = Array.isArray(data.queue) ? data.queue : [];
          if (snapTask && (snapTask.status === "running" || snapTask.status === "queued")) {
            studioState.activeRenderTask = snapTask;
          } else if (snapTask) {
            studioState.activeRenderTask = null;
            lastCompletedRenderTask = snapTask;
            if (!renderDockDismissedTaskId && snapTask.status === "completed") {
              renderDockDismissedTaskId = snapTask.id;
            }
          } else {
            studioState.activeRenderTask = null;
          }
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
          appendTerminalLog(data.line);

          if (data.line.includes("[Enter] 키를 눌러주세요") || data.line.includes("로그인을 완료해 주세요")) {
            if (document.getElementById("terminal-login-banner")) document.getElementById("terminal-login-banner").style.display = "flex";
          }
        } else if (data.type === "snapshot") {
          terminalEntries.length = 0;
          activityEntries.length = 0;
          lastCompletionDetails = null;
          lastTaskElapsedMs = 0;
          currentTaskSlug = data.task?.slug || "";
          stepProgress = { current: 0, total: resolveTotalStepsForSlug(currentTaskSlug) };
          healCount = 0;
          errorCount = 0;
          resetStageTimings();
          seedSkipOptionsForSlug(currentTaskSlug);
          if (data.task && data.task.logs) {
            const isRunning = data.task.status === "running";
            currentPipelineStage = "prepare";
            lastRunningStage = "prepare";
            if (data.task.startTime) {
              markStageTransition("prepare", data.task.startTime);
            }
            renderActivityFeed();
            data.task.logs.forEach((l) => {
              appendTerminalLog(l);
              if (l.includes("[Enter] 키를 눌러주세요") || l.includes("로그인을 완료해 주세요")) {
                if (isRunning && document.getElementById("terminal-login-banner")) {
                  document.getElementById("terminal-login-banner").style.display = "flex";
                }
              }
            });
            setPipelineState(isRunning ? "running" : (data.task.status || "idle"), currentTaskSlug, data.task);
          } else {
            renderActivityFeed();
            renderFilteredTerminalLogs();
            setPipelineState("idle", "");
          }
        } else if (data.type === "status") {
          const isRunning = data.task.status === "running";
          if (isRunning) {
            setPipelineState("running", data.task.slug || "", data.task);
          } else if (data.task.status === "completed") {
            if (data.task.slug) {
              delete studioState.scenarioDetailsCache[data.task.slug];
            }
            setPipelineState("completed", data.task.slug || "", data.task);
            if (document.getElementById("terminal-login-banner")) document.getElementById("terminal-login-banner").style.display = "none";
            if (data.task.slug && studioState.currentSlug === data.task.slug) {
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
            deps.fetchScenarios?.();
            deps.fetchStatus?.();
          } else if (data.task.status === "failed") {
            setPipelineState("failed", data.task.slug || "", data.task);
            if (document.getElementById("terminal-login-banner")) document.getElementById("terminal-login-banner").style.display = "none";
          } else if (data.task.status === "stopped") {
            setPipelineState("stopped", data.task.slug || "", data.task);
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

  function appendTerminalLog(text, explicitClass = "") {
    const outEl = document.getElementById("terminal-output");
    const jumpEl = document.getElementById("btn-terminal-jump-bottom");
    if (!outEl) return;

    const meta = classifyTerminalLine(text, explicitClass);
    const entry = {
      createdAt: Date.now(),
      timeStr: formatTimeHMS(),
      text: String(text || ""),
      className: meta.className,
      category: meta.category,
      badge: meta.badge,
    };

    if (terminalEntries.length >= 1500) {
      terminalEntries.shift();
    }
    terminalEntries.push(entry);
    updatePipelineFromLine(entry.text, meta);
    updateStepperUI();
    updateTerminalCountsAndMetrics();

    if (matchesTerminalFilter(entry)) {
      while (outEl.childElementCount >= 1500) {
        outEl.firstElementChild?.remove();
      }
      outEl.appendChild(createTerminalRowEl(entry));
      if (autoScrollEnabled) {
        outEl.scrollTop = outEl.scrollHeight;
        if (jumpEl) jumpEl.classList.add("hidden");
      } else if (jumpEl) {
        jumpEl.classList.remove("hidden");
      }
    }
  }

  function bindEvents() {
    if (document.getElementById("btn-player-render")) {
      document.getElementById("btn-player-render").addEventListener("click", () => handleRenderVideo(studioState.selectedScenario));
    }
    if (document.getElementById("btn-open-render-monitor-dock")) {
      document.getElementById("btn-open-render-monitor-dock").addEventListener("click", (e) => {
        e.stopPropagation();
        openRenderMonitor();
      });
    }
    if (document.getElementById("render-dock-header")) {
      document.getElementById("render-dock-header").addEventListener("click", (e) => {
        if (e.target.closest("button, a")) return;
        openRenderMonitor();
      });
    }
    if (document.getElementById("btn-stop-render-dock")) {
      document.getElementById("btn-stop-render-dock").addEventListener("click", (e) => {
        e.stopPropagation();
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
      document.getElementById("btn-close-render-dock").addEventListener("click", (e) => {
        e.stopPropagation();
        if (lastCompletedRenderTask) {
          renderDockDismissedTaskId = lastCompletedRenderTask.id;
        }
        mergeDockDismissed = true;
        if (document.getElementById("background-render-dock")) document.getElementById("background-render-dock").classList.add("hidden");
      });
    }
    if (document.getElementById("btn-open-rendered-dock")) {
      document.getElementById("btn-open-rendered-dock").addEventListener("click", (e) => {
        e.stopPropagation();
        const targetSlug =
          document.getElementById("btn-open-rendered-dock").dataset.slug ||
          (lastDockActivityKind === "merge" ? studioState.activeMergeProgressState?.slug : lastCompletedRenderTask?.slug);
        if (targetSlug) {
          deps.switchTab?.("tab-scenarios");
          deps.selectScenario?.(targetSlug, "rendered");
        }
      });
    }
    if (document.getElementById("btn-download-render-dock")) {
      document.getElementById("btn-download-render-dock").addEventListener("click", (e) => {
        e.stopPropagation();
      });
    }

    // Tab 3 Mode Switcher & Render Monitor Controls
    document.getElementById("btn-mode-record")?.addEventListener("click", () => {
      setTerminalMonitorMode("record", true);
    });
    document.getElementById("btn-mode-render")?.addEventListener("click", () => {
      setTerminalMonitorMode("render", true);
    });
    document.getElementById("btn-render-empty-goto-studio")?.addEventListener("click", () => {
      deps.switchTab?.("tab-scenarios");
    });
    document.getElementById("btn-render-monitor-stop")?.addEventListener("click", () => {
      const job = getDisplayMonitorJob();
      if (job?.kind === "merge" && job.merge?.status === "running") {
        deps.handleStopVideoMerge?.();
        return;
      }
      handleStopRender();
    });
    document.getElementById("btn-render-monitor-open-studio")?.addEventListener("click", () => {
      const slug =
        document.getElementById("btn-render-monitor-open-studio")?.dataset.slug ||
        (lastDockActivityKind === "merge" ? studioState.activeMergeProgressState?.slug : lastCompletedRenderTask?.slug);
      if (slug) {
        deps.switchTab?.("tab-scenarios");
        deps.selectScenario?.(slug, "rendered");
      }
    });
    document.getElementById("btn-render-summary-open-studio")?.addEventListener("click", () => {
      const slug =
        document.getElementById("btn-render-summary-open-studio")?.dataset.slug ||
        (lastDockActivityKind === "merge" ? studioState.activeMergeProgressState?.slug : lastCompletedRenderTask?.slug);
      if (slug) {
        deps.switchTab?.("tab-scenarios");
        deps.selectScenario?.(slug, "rendered");
      }
    });
    document.getElementById("btn-toggle-render-logs")?.addEventListener("click", () => {
      setRenderLogsDrawerOpen(!renderLogsDrawerOpen);
    });
    document.getElementById("btn-render-summary-open-logs")?.addEventListener("click", () => {
      setRenderLogsDrawerOpen(true);
    });
    document.getElementById("btn-render-autoscroll")?.addEventListener("click", (e) => {
      renderLogsAutoScroll = !renderLogsAutoScroll;
      e.currentTarget.classList.toggle("active-toggle", renderLogsAutoScroll);
      const outEl = document.getElementById("render-log-output");
      if (renderLogsAutoScroll && outEl) outEl.scrollTop = outEl.scrollHeight;
    });
    document.getElementById("btn-copy-render-logs")?.addEventListener("click", async (e) => {
      const task = getActiveOrQueuedRenderTask() || lastCompletedRenderTask;
      const text = Array.isArray(task?.logs) ? task.logs.join("\n") : "";
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        const btn = e.currentTarget;
        const orig = btn.innerHTML;
        btn.textContent = "복사됨 ✓";
        setTimeout(() => { btn.innerHTML = orig; }, 1400);
      } catch {}
    });

    document.querySelectorAll("#terminal-filter-chips .terminal-filter-chip").forEach((chip) => {
      chip.addEventListener("click", () => {
        activeLogFilter = chip.dataset.logFilter || "all";
        document.querySelectorAll("#terminal-filter-chips .terminal-filter-chip").forEach((c) => {
          c.classList.toggle("active", c === chip);
        });
        renderFilteredTerminalLogs();
      });
    });

    const termSearchEl = document.getElementById("terminal-search-input");
    if (termSearchEl) {
      termSearchEl.addEventListener("input", () => {
        logSearchQuery = termSearchEl.value.trim().toLowerCase();
        renderFilteredTerminalLogs();
      });
    }

    const autoScrollBtn = document.getElementById("btn-terminal-autoscroll");
    const syncAutoScrollBtnUI = () => {
      if (autoScrollBtn) autoScrollBtn.classList.toggle("active-toggle", autoScrollEnabled);
    };
    if (autoScrollBtn) {
      autoScrollBtn.addEventListener("click", () => {
        autoScrollEnabled = !autoScrollEnabled;
        syncAutoScrollBtnUI();
        const outEl = document.getElementById("terminal-output");
        if (autoScrollEnabled && outEl) {
          outEl.scrollTop = outEl.scrollHeight;
          document.getElementById("btn-terminal-jump-bottom")?.classList.add("hidden");
        }
      });
    }

    const termOutEl = document.getElementById("terminal-output");
    if (termOutEl) {
      termOutEl.addEventListener("scroll", () => {
        const distFromBottom = termOutEl.scrollHeight - termOutEl.scrollTop - termOutEl.clientHeight;
        if (distFromBottom > 40 && autoScrollEnabled) {
          autoScrollEnabled = false;
          syncAutoScrollBtnUI();
          document.getElementById("btn-terminal-jump-bottom")?.classList.remove("hidden");
        } else if (distFromBottom <= 16 && !autoScrollEnabled) {
          autoScrollEnabled = true;
          syncAutoScrollBtnUI();
          document.getElementById("btn-terminal-jump-bottom")?.classList.add("hidden");
        }
      });
    }

    const jumpBottomBtn = document.getElementById("btn-terminal-jump-bottom");
    if (jumpBottomBtn) {
      jumpBottomBtn.addEventListener("click", () => {
        autoScrollEnabled = true;
        syncAutoScrollBtnUI();
        if (termOutEl) termOutEl.scrollTop = termOutEl.scrollHeight;
        jumpBottomBtn.classList.add("hidden");
      });
    }

    const copyTermBtn = document.getElementById("btn-copy-terminal");
    if (copyTermBtn) {
      copyTermBtn.addEventListener("click", async () => {
        const text = terminalEntries
          .filter(matchesTerminalFilter)
          .map((e) => `[${e.timeStr}] [${e.badge}] ${e.text}`)
          .join("\n");
        if (!text) return;
        try {
          await navigator.clipboard.writeText(text);
          const orig = copyTermBtn.innerHTML;
          copyTermBtn.textContent = "복사됨 ✓";
          setTimeout(() => { copyTermBtn.innerHTML = orig; }, 1400);
        } catch {}
      });
    }

    document.getElementById("btn-terminal-goto-plan")?.addEventListener("click", () => {
      deps.switchTab?.("tab-generator");
    });
    document.getElementById("btn-terminal-goto-studio")?.addEventListener("click", () => {
      deps.switchTab?.("tab-scenarios");
    });
    document.getElementById("btn-terminal-open-plan")?.addEventListener("click", () => {
      deps.switchTab?.("tab-generator");
    });
    document.getElementById("btn-terminal-open-studio")?.addEventListener("click", () => {
      if (currentTaskSlug) deps.selectScenario?.(currentTaskSlug, "raw");
      deps.switchTab?.("tab-scenarios");
    });
    document.getElementById("btn-summary-open-studio")?.addEventListener("click", () => {
      if (currentTaskSlug) deps.selectScenario?.(currentTaskSlug, "raw");
      deps.switchTab?.("tab-scenarios");
    });
    document.getElementById("btn-summary-open-plan")?.addEventListener("click", () => {
      deps.switchTab?.("tab-generator");
    });
    document.getElementById("btn-summary-open-logs")?.addEventListener("click", () => {
      if (isPipelineRunning()) {
        userOpenedLogsDuringRun = true;
      }
      setLogsDrawerOpen(true);
    });

    if (document.getElementById("btn-clear-terminal")) {
      document.getElementById("btn-clear-terminal").addEventListener("click", () => {
        terminalEntries.length = 0;
        if (!isPipelineRunning()) {
          stepProgress = { current: 0, total: 0 };
          healCount = 0;
          errorCount = 0;
          setPipelineState("idle", "");
        } else {
          updateTerminalCountsAndMetrics();
        }
        renderFilteredTerminalLogs();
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
            const stopBtnEl = document.getElementById("btn-stop-task");
            if (stopBtnEl) {
              const runningNow = isPipelineRunning();
              stopBtnEl.disabled = !runningNow;
              stopBtnEl.classList.toggle("btn-danger", runningNow);
              stopBtnEl.classList.toggle("btn-tier-danger-subtle", !runningNow);
              stopBtnEl.innerHTML = origHtml || `${uiIcon("square", "xs")}<span>작업 중단</span>`;
            }
          }, 800);
        }
      });
    }

    const toggleLogsBtn = document.getElementById("btn-toggle-terminal-logs");
    if (toggleLogsBtn) {
      toggleLogsBtn.addEventListener("click", () => {
        const drawerEl = document.getElementById("terminal-logs-drawer");
        const willOpen = !drawerEl?.classList.contains("is-open");
        if (isPipelineRunning() && willOpen) {
          userOpenedLogsDuringRun = true;
        }
        setLogsDrawerOpen(willOpen);
      });
    }

    // Login Banner Enter Binding
    if (document.getElementById("btn-banner-enter")) {
      document.getElementById("btn-banner-enter").addEventListener("click", () => {
        sendTerminalInput("\n");
      });
    }

    // Global Enter Key: only forward Enter when manual login banner is visible during active run
    document.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        const activeEl = document.activeElement;
        if (
          activeEl &&
          (activeEl.tagName === "INPUT" || activeEl.tagName === "TEXTAREA")
        ) {
          return;
        }

        const terminalTab = document.getElementById("tab-terminal");
        const loginBanner = document.getElementById("terminal-login-banner");
        const isBannerVisible = Boolean(loginBanner && loginBanner.style.display !== "none");
        if (terminalTab && terminalTab.classList.contains("active") && activeTerminalMode === "record" && isPipelineRunning() && isBannerVisible) {
          const isButton = activeEl && activeEl.tagName === "BUTTON";
          if (!isButton) {
            e.preventDefault();
            sendTerminalInput("\n");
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
    onTabChanged,
    openRenderMonitor,
    setTerminalMonitorMode,
    initSSE,
    sendTerminalInput,
    appendTerminalLog,
    bindEvents,
  };
}
