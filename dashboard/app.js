import {
  escapeHtmlAttr,
  formatBytesToMbOrGb,
  initTheme,
  applyTheme,
  showFluentDialog,
  showAppAlert,
  showAppConfirm,
} from "./modules/dialogs.js";
import { initAppUpdateWidget } from "./modules/app-update.js";
import { createBlurEditorController } from "./modules/blur-editor.js?v=20261209_v1";
import {
  loadStorageStats,
  updateSelectedStorageReclaimUI,
  toggleStorageDrawer,
  handleExecuteStorageCleanup,
} from "./modules/storage-optimizer.js";

function uiIcon(name, size = "sm") {
  const cls = size === "xs" ? "ui-icon-xs" : size === "md" ? "ui-icon" : "ui-icon-sm";
  return `<svg class="${cls}"><use href="#ico-${name}"></use></svg>`;
}

// State Management
let currentPlan = null;
let currentSlug = "";
let currentExplanation = "";
let selectedScenario = null;
let scenarioDetailsCache = {};
let sseSource = null;
let currentProjectAnalysis = null;
let allScenariosList = [];
let scenarioFilterMode = "all";
let scenarioLabelFilter = "all";
let scenarioSortMode = "recent";
let scenarioGroupMode = (() => {
  try {
    return localStorage.getItem("sd_scenario_group_mode") === "label" ? "label" : "domain";
  } catch {
    return "domain";
  }
})();
let scenarioSearchQuery = "";
let compactWaitsEnabled = true;
let videoMergeQueue = [];
const recentLocalMutationAt = {};

function markLocalScenarioMutation(slug) {
  if (slug) recentLocalMutationAt[slug] = Date.now();
}

const SCENARIO_LABEL_PRESETS = ["1차시", "2차시", "3차시", "4차시", "핵심", "검수완료", "수정필요", "보관"];

function getScenarioLabelTheme(label) {
  const s = String(label || "").trim();
  const presets = {
    "1차시": { accent: "#3b82f6", soft: "rgba(59,130,246,0.14)", color: "#2563eb", border: "rgba(59,130,246,0.34)" },
    "2차시": { accent: "#8b5cf6", soft: "rgba(139,92,246,0.14)", color: "#7c3aed", border: "rgba(139,92,246,0.34)" },
    "3차시": { accent: "#0ea5e9", soft: "rgba(14,165,233,0.14)", color: "#0284c7", border: "rgba(14,165,233,0.34)" },
    "4차시": { accent: "#f59e0b", soft: "rgba(245,158,11,0.15)", color: "#d97706", border: "rgba(245,158,11,0.36)" },
    검수완료: { accent: "#10b981", soft: "rgba(16,185,129,0.14)", color: "#059669", border: "rgba(16,185,129,0.35)" },
    완료: { accent: "#10b981", soft: "rgba(16,185,129,0.14)", color: "#059669", border: "rgba(16,185,129,0.35)" },
    수정필요: { accent: "#ef4444", soft: "rgba(239,68,68,0.14)", color: "#dc2626", border: "rgba(239,68,68,0.34)" },
    오류: { accent: "#ef4444", soft: "rgba(239,68,68,0.14)", color: "#dc2626", border: "rgba(239,68,68,0.34)" },
    핵심: { accent: "#2563eb", soft: "rgba(37,99,235,0.14)", color: "#2563eb", border: "rgba(37,99,235,0.34)" },
    배포용: { accent: "#2563eb", soft: "rgba(37,99,235,0.14)", color: "#2563eb", border: "rgba(37,99,235,0.34)" },
    보관: { accent: "#64748b", soft: "rgba(100,116,139,0.14)", color: "#64748b", border: "rgba(100,116,139,0.3)" },
  };
  if (presets[s]) return presets[s];
  const palette = [
    { accent: "#6366f1", soft: "rgba(99,102,241,0.14)", color: "#4f46e5", border: "rgba(99,102,241,0.32)" },
    { accent: "#06b6d4", soft: "rgba(6,182,212,0.14)", color: "#0891b2", border: "rgba(6,182,212,0.32)" },
    { accent: "#a855f7", soft: "rgba(168,85,247,0.14)", color: "#7e22ce", border: "rgba(168,85,247,0.32)" },
    { accent: "#ec4899", soft: "rgba(236,72,153,0.14)", color: "#db2777", border: "rgba(236,72,153,0.32)" },
    { accent: "#14b8a6", soft: "rgba(20,184,166,0.14)", color: "#0f766e", border: "rgba(20,184,166,0.32)" },
    { accent: "#f97316", soft: "rgba(249,115,22,0.14)", color: "#ea580c", border: "rgba(249,115,22,0.32)" },
  ];
  let hash = 0;
  for (let i = 0; i < s.length; i++) {
    hash = (hash * 31 + s.charCodeAt(i)) >>> 0;
  }
  return palette[hash % palette.length];
}

function getScenarioLabelStyle(label) {
  const t = getScenarioLabelTheme(label);
  return `background:${t.soft};color:${t.color};border-color:${t.border};`;
}

const blurEditor = createBlurEditorController({
  getSelectedScenario: () => selectedScenario,
  getScenarioDetails: (slug) => scenarioDetailsCache[slug],
  getVideoPlayer: () => videoPlayer,
  formatTimecode: (sec) => formatTimecode(sec),
  getCurrentRawTimeSec: () => getCurrentRawVideoTimeSec(),
  getVideoMode: () => currentVideoMode,
  getIsScenarioOutdated: (slug) => Boolean(allScenariosList.find((s) => s.slug === slug)?.isOutdatedRender),
  markLocalScenarioMutation: (slug) => markLocalScenarioMutation(slug),
  onRenderStarted: (task) => {
    if (task) {
      if (task.status === "running" || !activeRenderTask) {
        activeRenderTask = task;
      }
      updateRenderUI(true);
    }
  },
  refreshScenarios: () => fetchScenarios(),
});
const {
  initBlurEditor,
  loadBlurRegionsForScenario,
  updateLiveVideoBlurOverlay,
  renderBlurRegionsList,
  handleAutoSuggestBlurs,
  isBlurEditingBusy,
  getLastAutoSaveAt,
} = blurEditor;

// DOM Elements
const tabBtns = document.querySelectorAll(".tab-btn");
const tabPanes = document.querySelectorAll(".tab-pane");

const slugInput = document.getElementById("slug-input");
const headedToggle = document.getElementById("headed-toggle");
const loginToggle = document.getElementById("login-toggle");

if (headedToggle) {
  if (localStorage.getItem("screen_demo_headed") !== null) {
    headedToggle.checked = localStorage.getItem("screen_demo_headed") === "true";
  }
  headedToggle.addEventListener("change", () => {
    localStorage.setItem("screen_demo_headed", headedToggle.checked);
  });
}
const aiProgressBar = document.getElementById("ai-progress-bar");
const aiProgressText = document.getElementById("ai-progress-text");

const targetBaseUrlInput = document.getElementById("target-base-url");
const btnValidateProject = document.getElementById("btn-validate-project");
const pillProjectName = document.getElementById("pill-project-name");
const projectStatusBadge = document.getElementById("project-status-badge");
const projectStatusText = document.getElementById("project-status-text");
const pillGw = document.getElementById("pill-gw");

const actionsList = document.getElementById("actions-list");
const planSlugBadge = document.getElementById("plan-slug-badge");
const explanationText = document.getElementById("explanation-text");
const editorScenarioSelect = document.getElementById("editor-scenario-select");
const planStatsPills = document.getElementById("plan-stats-pills");
const btnToggleCompactWaits = document.getElementById("btn-toggle-compact-waits");
const btnAddAction = document.getElementById("btn-add-action");
const btnSavePlan = document.getElementById("btn-save-plan");
const btnRunPipeline = document.getElementById("btn-run-pipeline");

const scenarioCardsContainer = document.getElementById("scenario-cards-container");
const scenariosCount = document.getElementById("scenarios-count");
const scenarioSearchInput = document.getElementById("scenario-search-input");
const scenarioFilterChips = document.querySelectorAll(".scenario-filter-chip");
const playerTitle = document.getElementById("player-title");
const playerStatusBadges = document.getElementById("player-status-badges");
const playerFlowSubtitle = document.getElementById("player-flow-subtitle");
const playerMeta = document.getElementById("player-meta");
const videoPlayer = document.getElementById("demo-video-player");
const videoEmpty = document.getElementById("video-empty");
const videoTimecode = document.getElementById("video-timecode");
const videoSpeedSelect = document.getElementById("video-speed-select");
const btnReRecord = document.getElementById("btn-re-record");
const btnDirectRerecord = document.getElementById("btn-direct-rerecord");
const btnPlayerRender = document.getElementById("btn-player-render");
const renderFpsSelect = document.getElementById("render-fps-select");
const btnDownloadVideo = document.getElementById("btn-download-video");
const btnModeRaw = document.getElementById("btn-mode-raw");
const btnModeRendered = document.getElementById("btn-mode-rendered");
const videoModeBadge = document.getElementById("video-mode-badge");
let currentVideoMode = "raw"; // "raw" | "rendered"

// Isolated Background Render State & Dock Elements
let activeRenderTask = null;
let renderQueueList = [];
let lastCompletedRenderTask = null;
let renderDockDismissedTaskId = null;
let activeMergeProgressState = null;
let mergeDockDismissed = false;
let lastDockActivityKind = "render"; // "render" | "merge"

const backgroundRenderDock = document.getElementById("background-render-dock");
const renderDockTitle = document.getElementById("render-dock-title");
const renderDockSlug = document.getElementById("render-dock-slug");
const renderDockFps = document.getElementById("render-dock-fps");
const renderDockQueue = document.getElementById("render-dock-queue");
const renderDockProgressFill = document.getElementById("render-dock-progress-fill");
const renderDockDetail = document.getElementById("render-dock-detail");
const btnCloseRenderDock = document.getElementById("btn-close-render-dock");
const btnStopRenderDock = document.getElementById("btn-stop-render-dock");
const btnOpenRenderedDock = document.getElementById("btn-open-rendered-dock");
const btnDownloadRenderDock = document.getElementById("btn-download-render-dock");

if (renderFpsSelect) {
  const savedFps = localStorage.getItem("screen_demo_render_fps");
  renderFpsSelect.value = savedFps === "60" ? "60" : "30";
  renderFpsSelect.addEventListener("change", () => {
    localStorage.setItem("screen_demo_render_fps", renderFpsSelect.value === "60" ? "60" : "30");
  });
}
const timelineBarWrapper = document.getElementById("timeline-bar-wrapper");
const timelineScrollViewport = document.getElementById("timeline-scroll-viewport");
const timelineVisualBar = document.getElementById("timeline-visual-bar");
const timelineTrackRuler = document.getElementById("timeline-track-ruler");
const timelineTrackZoom = document.getElementById("timeline-track-zoom");
const timelineTrackMoments = document.getElementById("timeline-track-moments");
const timelineTrackNarration = document.getElementById("timeline-track-narration");
const timelinePlayhead = document.getElementById("timeline-playhead");
const timelineStats = document.getElementById("timeline-stats");
const timelineZoomBadge = document.getElementById("timeline-zoom-badge");
const btnTimelineZoomIn = document.getElementById("btn-timeline-zoom-in");
const btnTimelineZoomOut = document.getElementById("btn-timeline-zoom-out");
const timelineZoomPresetBtns = document.querySelectorAll(".btn-timeline-zoom-preset");
let timelineZoomLevel = 1;
let lastTimelineTotalMs = 0;
const studioSubtabBtns = document.querySelectorAll(".studio-subtab-btn");
const studioSubtabPanes = document.querySelectorAll(".studio-subtab-pane");
const subtabMomentsCount = document.getElementById("subtab-moments-count");
const momentsStepList = document.getElementById("moments-step-list");
const jsonViewerContent = document.getElementById("json-viewer-content");
const jsonTabBtns = document.querySelectorAll(".json-tab-btn");
const btnCopyJson = document.getElementById("btn-copy-json");

const terminalOutput = document.getElementById("terminal-output");
const terminalStatusText = document.getElementById("terminal-status-text");
const btnClearTerminal = document.getElementById("btn-clear-terminal");
const btnStopTask = document.getElementById("btn-stop-task");

const terminalLoginBanner = document.getElementById("terminal-login-banner");
const btnBannerEnter = document.getElementById("btn-banner-enter");
const terminalInputText = document.getElementById("terminal-input-text");
const btnTerminalSend = document.getElementById("btn-terminal-send");

// Initialization
document.addEventListener("DOMContentLoaded", () => {
  initTheme();
  initTabs();
  initSSE();
  fetchConfig();
  fetchStatus();
  renderActionCards();
  fetchScenarios();
  initAppUpdateWidget();
  initBlurEditor();
  bindEvents();
});

window.alert = (msg) => {
  void showAppAlert(msg);
};

// 1. Tab Navigation
function initTabs() {
  tabBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const tabId = btn.getAttribute("data-tab");
      switchTab(tabId);
    });
  });
}

let studioLoadedSlug = null;

function switchTab(tabId) {
  tabBtns.forEach((b) => b.classList.toggle("active", b.getAttribute("data-tab") === tabId));
  tabPanes.forEach((p) => p.classList.toggle("active", p.id === tabId));

  const gridEl = document.getElementById("scenarios-grid");
  const expandBtn = document.getElementById("btn-expand-library");
  const isTerminal = tabId === "tab-terminal";
  if (gridEl) {
    gridEl.classList.toggle("terminal-fullscreen", isTerminal);
  }
  if (expandBtn && gridEl) {
    const isCollapsed = gridEl.classList.contains("library-collapsed");
    expandBtn.classList.toggle("hidden", isTerminal || !isCollapsed);
  }

  if (tabId === "tab-generator" && selectedScenario && selectedScenario !== currentSlug) {
    loadScenarioIntoEditor(selectedScenario, false);
  } else if (tabId === "tab-scenarios") {
    const targetStudioSlug = selectedScenario || currentSlug;
    if (targetStudioSlug && targetStudioSlug !== studioLoadedSlug) {
      selectScenario(targetStudioSlug);
    }
  }
}

const directingStyleSelect = document.getElementById("directing-style-select");

// 3. Dynamic Target URL Config & Status
async function fetchConfig() {
  try {
    const res = await fetch("/api/config");
    const data = await res.json();
    const config = data.config;
    const analysis = data.analysis;
    currentProjectAnalysis = analysis;

    targetBaseUrlInput.value = config.targetBaseUrl || "";

    updateProjectAnalysisUI(analysis, config.targetBaseUrl);
  } catch (err) {
    console.error("fetchConfig failed:", err);
  }
}

function updateProjectAnalysisUI(analysis, targetUrlOverride) {
  const dot = projectStatusBadge ? projectStatusBadge.querySelector(".status-dot") : null;
  const rawUrl = targetUrlOverride || (targetBaseUrlInput ? targetBaseUrlInput.value.trim() : "");
  let hostLabel = "Live URL 모드";
  try {
    if (rawUrl) {
      hostLabel = new URL(rawUrl).host || rawUrl;
    }
  } catch {
    if (rawUrl) hostLabel = rawUrl;
  }

  if (pillProjectName) {
    pillProjectName.textContent = hostLabel;
  }
  if (dot) {
    dot.style.background = "var(--ok)";
    dot.style.boxShadow = "none";
  }
  if (projectStatusText) {
    projectStatusText.textContent = `접속 대상: ${hostLabel}`;
  }
}

async function handleSaveConfig() {
  let targetBaseUrl = targetBaseUrlInput.value.trim();

  if (!targetBaseUrl) {
    alert("접속 대상 서비스 URL을 입력해주세요.");
    return;
  }
  if (!/^https?:\/\//i.test(targetBaseUrl)) {
    targetBaseUrl = "http://" + targetBaseUrl;
    targetBaseUrlInput.value = targetBaseUrl;
  }

  btnValidateProject.disabled = true;
  btnValidateProject.textContent = "저장 중...";

  try {
    const res = await fetch("/api/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ targetProjectPath: "", targetBaseUrl }),
    });

    const data = await res.json();
    updateProjectAnalysisUI(data.analysis, data.config.targetBaseUrl);
    alert(`타겟 접속 URL이 저장되었습니다!\n- 접속 URL: ${data.config.targetBaseUrl}`);
  } catch (err) {
    alert("설정 저장 실패: " + err.message);
  } finally {
    btnValidateProject.disabled = false;
    btnValidateProject.textContent = "💾 URL 저장";
  }
}

// 4. API & CLI Execution Mode Status
let latestAiStatusData = {
  aiMode: "api",
  aiCliProvider: "agy",
  aiCliModel: "default",
  aiCliFallbackProvider: "none",
  aiCliFallbackModel: "",
  aiApiProvider: "gemini",
  geminiModel: "gemini-2.5-flash",
  geminiApiKeySet: false,
  geminiApiKeyPreview: "미설정",
  openaiModel: "gpt-4o-mini",
  openaiApiKeySet: false,
  openaiApiKeyPreview: "미설정",
  anthropicModel: "claude-sonnet-4-6",
  anthropicApiKeySet: false,
  anthropicApiKeyPreview: "미설정",
  customModel: "deepseek-chat",
  customApiKeySet: false,
  customApiKeyPreview: "미설정",
  customBaseUrl: "https://api.deepseek.com/v1",
  availableClis: [],
  modelCatalog: null,
};

function getActiveApiProviderInfo(data = latestAiStatusData) {
  const prov = data.aiApiProvider || "gemini";
  if (prov === "openai") {
    return {
      provider: "openai",
      label: "OpenAI",
      model: data.openaiModel || "gpt-4o-mini",
      hasKey: Boolean(data.openaiApiKeySet),
      keyPreview: data.openaiApiKeyPreview || "미설정",
    };
  }
  if (prov === "anthropic") {
    return {
      provider: "anthropic",
      label: "Claude",
      model: data.anthropicModel || "claude-sonnet-4-6",
      hasKey: Boolean(data.anthropicApiKeySet),
      keyPreview: data.anthropicApiKeyPreview || "미설정",
    };
  }
  if (prov === "custom") {
    return {
      provider: "custom",
      label: "Custom",
      model: data.customModel || "deepseek-chat",
      hasKey: Boolean(data.customApiKeySet),
      keyPreview: data.customApiKeyPreview || "미설정",
      baseUrl: data.customBaseUrl || "https://api.deepseek.com/v1",
    };
  }
  return {
    provider: "gemini",
    label: "Gemini",
    model: data.geminiModel || "gemini-2.5-flash",
    hasKey: Boolean(data.geminiApiKeySet),
    keyPreview: data.geminiApiKeyPreview || "미설정",
  };
}

function syncAiModeUI(data) {
  if (data) {
    latestAiStatusData = {
      ...latestAiStatusData,
      ...data,
    };
  }
  const mode = latestAiStatusData.aiMode === "cli" ? "cli" : "api";

  document.querySelectorAll(".ai-mode-seg-btn").forEach((btn) => {
    const btnMode = btn.getAttribute("data-ai-mode");
    btn.classList.toggle("active", btnMode === mode);
  });

  const pillAi = document.getElementById("pill-ai");
  if (!pillAi) return;

  if (mode === "cli") {
    const provider = escapeHtmlAttr(latestAiStatusData.aiCliProvider || "agy");
    const cliModel = escapeHtmlAttr(latestAiStatusData.aiCliModel || "default");
    pillAi.innerHTML = `<span class="status-dot" style="background:var(--ok)"></span><span>CLI · ${provider} (${cliModel})</span>`;
    pillAi.title = `현재 💻 로컬 CLI 모드 활성 (${latestAiStatusData.aiCliProvider || "agy"}/${latestAiStatusData.aiCliModel || "default"} · API 요금 ₩0) — 클릭하여 모델 변경 및 사용량 보기`;
  } else {
    const activeApi = getActiveApiProviderInfo(latestAiStatusData);
    const safeLabel = escapeHtmlAttr(activeApi.label);
    const safeModel = escapeHtmlAttr(activeApi.model);
    if (activeApi.hasKey) {
      pillAi.innerHTML = `<span class="status-dot"></span><span>API · ${safeLabel} (${safeModel})</span>`;
      pillAi.title = `현재 🔌 API 모드 활성 (${activeApi.label} · Key: ${activeApi.keyPreview}) — 클릭하여 API Key 설정 및 사용량 보기`;
    } else {
      pillAi.innerHTML = `<span class="status-dot" style="background:var(--fail)"></span><span>API · ${safeLabel} Key 미설정 (클릭)</span>`;
      pillAi.title = `${activeApi.label} API Key가 설정되지 않았습니다. 클릭하여 API Key를 직접 입력하거나 [💻 CLI] 모드로 전환하세요.`;
    }
  }
}

async function switchAiExecutionModeQuick(nextMode, extra = {}) {
  const mode = nextMode === "cli" ? "cli" : "api";
  try {
    const res = await fetch("/api/ai-mode", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ aiMode: mode, ...extra }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "AI 모드 변경 실패");
    if (data.config) {
      syncAiModeUI({
        ...data.config,
        availableClis: data.availableClis || latestAiStatusData.availableClis,
        modelCatalog: data.modelCatalog || latestAiStatusData.modelCatalog,
      });
    }
    await fetchStatus();
  } catch (err) {
    showAppAlert("AI 실행 모드 전환 실패: " + err.message);
  }
}

let latestAuthStatusData = {
  hasAuthSession: false,
  authSessionPath: "",
  authSessionUpdatedAt: null,
  autoLoginConfigured: false,
  autoLoginHosts: [],
  targetBaseUrl: "",
};

function formatAuthTimestamp(isoStr) {
  if (!isoStr) return "기록 없음";
  const dt = new Date(isoStr);
  if (isNaN(dt.getTime())) return String(isoStr);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")} ${String(dt.getHours()).padStart(2, "0")}:${String(dt.getMinutes()).padStart(2, "0")}:${String(dt.getSeconds()).padStart(2, "0")}`;
}

async function fetchStatus() {
  try {
    const res = await fetch("/api/status");
    const data = await res.json();

    syncAiModeUI(data);

    latestAuthStatusData = {
      hasAuthSession: Boolean(data.hasAuthSession),
      authSessionPath: data.authSessionPath || "",
      authSessionUpdatedAt: data.authSessionUpdatedAt || null,
      autoLoginConfigured: Boolean(data.autoLoginConfigured),
      autoLoginHosts: Array.isArray(data.autoLoginHosts) ? data.autoLoginHosts : [],
      targetBaseUrl: data.targetBaseUrl || "",
    };

    const pillAuth = document.getElementById("pill-auth");
    const authDot = document.getElementById("auth-status-dot");
    const authLabel = document.getElementById("pill-auth-label");
    if (pillAuth && authLabel) {
      if (data.hasAuthSession) {
        if (authDot) authDot.style.background = "var(--ok)";
        authLabel.textContent = "로그인 활성";
        pillAuth.title = `인증 세션: ${data.authSessionPath || "auth.json"} (클릭하여 세션 상태 확인 및 재로그인)`;
      } else {
        if (authDot) authDot.style.background = "var(--warn)";
        authLabel.textContent = "로그인 필요 (클릭)";
        pillAuth.title = "저장된 세션이 없습니다. 클릭하여 로그인 세션을 설정합니다.";
      }
    }
  } catch (err) {
    console.error("fetchStatus failed:", err);
  }
}

async function startInteractiveLoginFlow(rawUrlOverride) {
  let url = (rawUrlOverride !== undefined ? String(rawUrlOverride) : targetBaseUrlInput ? targetBaseUrlInput.value : "").trim();
  if (url && !/^https?:\/\//i.test(url)) {
    url = "http://" + url;
    if (targetBaseUrlInput) targetBaseUrlInput.value = url;
  }

  const authLabel = document.getElementById("pill-auth-label");
  if (authLabel) authLabel.textContent = "로그인 창 여는 중...";

  const loginModalOverlay = document.getElementById("login-modal-overlay");
  const loginModalStatusText = document.getElementById("login-modal-status-text");
  const closeLoginOverlay = () => {
    if (loginModalOverlay) loginModalOverlay.classList.add("hidden");
  };

  if (loginModalOverlay) {
    loginModalOverlay.classList.remove("hidden");
    if (loginModalStatusText) {
      loginModalStatusText.textContent = `브라우저 창(${url || "설정 URL"})에서 로그인 대기 중... 완료 후 버튼을 눌러주세요`;
    }
  }

  try {
    const res = await fetch("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: url || undefined }),
    });
    const result = await res.json();
    closeLoginOverlay();

    if (result.success) {
      showAppAlert("🎉 로그인 세션이 성공적으로 저장되었습니다!");
    } else {
      showAppAlert(result.message || "로그인이 완료되지 않았습니다.");
    }
  } catch (e) {
    closeLoginOverlay();
    showAppAlert("로그인 요청 실패: " + e.message);
  } finally {
    await fetchStatus();
  }
}

function openAuthSessionModal() {
  const existing = document.querySelector(".fluent-dialog-overlay");
  if (existing) existing.remove();

  const effectiveUrl = (targetBaseUrlInput?.value || latestAuthStatusData.targetBaseUrl || "").trim();
  const hasSession = Boolean(latestAuthStatusData.hasAuthSession);
  const autoConfigured = Boolean(latestAuthStatusData.autoLoginConfigured);
  const autoHostsText =
    autoConfigured && latestAuthStatusData.autoLoginHosts.length > 0
      ? `설정됨 (${latestAuthStatusData.autoLoginHosts.join(", ")})`
      : autoConfigured
      ? "설정됨"
      : "미설정";

  const overlay = document.createElement("div");
  overlay.className = "fluent-dialog-overlay";

  overlay.innerHTML = `
    <div class="fluent-dialog-card" style="max-width:640px;width:94vw;" role="dialog" aria-modal="true">
      <div class="fluent-dialog-header" style="padding:14px 20px 10px;">
        <div class="fluent-dialog-icon type-info">${uiIcon("lock")}</div>
        <div class="fluent-dialog-title">로그인 세션 관리</div>
        <button type="button" class="fluent-dialog-close" id="btn-close-auth-modal" title="닫기 (Esc)">✕</button>
      </div>
      <div class="fluent-dialog-body" style="white-space:normal;padding:6px 20px 14px;">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:10px;">
          <span style="font-size:12.5px;font-weight:700;color:var(--text-2);">현재 인증 세션 상태</span>
          <span class="status-tag" id="auth-modal-status-badge" style="background:${hasSession ? "var(--ok-soft)" : "var(--warn-soft, rgba(245,158,11,0.14))"};color:${hasSession ? "var(--ok)" : "var(--warn, #d97706)"};font-weight:700;">
            ${hasSession ? '<span class="status-dot" style="background:var(--ok);"></span><span>로그인 세션 저장됨</span>' : '<span class="status-dot" style="background:var(--warn);"></span><span>저장된 세션 없음</span>'}
          </span>
        </div>

        <div style="background:var(--layer);border:1px solid var(--stroke);border-radius:var(--r-card);padding:10px 14px;display:grid;gap:7px;font-size:12px;margin-bottom:10px;">
          <div style="display:flex;gap:10px;align-items:baseline;">
            <span style="min-width:96px;color:var(--text-3);font-weight:600;flex-shrink:0;">대상 URL</span>
            <span style="color:var(--text);font-family:var(--font-mono);word-break:break-all;">${escapeHtmlAttr(effectiveUrl || "미설정")}</span>
          </div>
          <div style="display:flex;gap:10px;align-items:baseline;">
            <span style="min-width:96px;color:var(--text-3);font-weight:600;flex-shrink:0;">세션 파일</span>
            <span id="auth-modal-path-text" style="color:var(--text);font-family:var(--font-mono);word-break:break-all;">${escapeHtmlAttr(latestAuthStatusData.authSessionPath || "없음")}</span>
          </div>
          <div style="display:flex;gap:10px;align-items:baseline;">
            <span style="min-width:96px;color:var(--text-3);font-weight:600;flex-shrink:0;">마지막 저장</span>
            <span id="auth-modal-updated-text" style="color:var(--text-2);font-family:var(--font-mono);">${escapeHtmlAttr(formatAuthTimestamp(latestAuthStatusData.authSessionUpdatedAt))}</span>
          </div>
          <div style="display:flex;gap:10px;align-items:baseline;">
            <span style="min-width:96px;color:var(--text-3);font-weight:600;flex-shrink:0;">.env 자동로그인</span>
            <span style="color:${autoConfigured ? "var(--ok)" : "var(--text-3)"};font-family:var(--font-mono);">${escapeHtmlAttr(autoHostsText)}</span>
          </div>
        </div>

        <div style="font-size:11.5px;color:var(--text-2);line-height:1.45;margin-bottom:10px;">
          ※ 녹화 및 스포이드 실행 시 저장된 세션이 자동 적용됩니다. <strong>[${hasSession ? "수동 로그인 / 계정 변경" : "로그인 창 열기"}]</strong>를 누를 때만 새 로그인 브라우저 창이 열립니다.
        </div>

        <div id="auth-modal-check-result" style="font-size:11.5px;color:var(--text-3);font-family:var(--font-mono);background:var(--layer);border:1px solid var(--stroke);border-radius:var(--r-ctl);padding:8px 10px;min-height:32px;display:flex;align-items:center;">
          [세션 유효성 확인]으로 현재 세션 만료 여부를 브라우저 창 없이 점검할 수 있습니다.
        </div>
      </div>
      <div class="fluent-dialog-footer" style="display:flex;align-items:center;justify-content:space-between;padding:10px 20px;gap:8px;flex-wrap:wrap;">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <button type="button" class="btn btn-sm btn-inspector-subtle btn-inline-icon" id="btn-auth-check-valid" style="white-space:nowrap;">${uiIcon("search", "xs")}<span>세션 유효성 확인</span></button>
          ${autoConfigured ? `<button type="button" class="btn btn-sm btn-inspector-subtle btn-inline-icon" id="btn-auth-auto-renew" style="white-space:nowrap;">${uiIcon("bot", "xs")}<span>자동 재로그인 (.env)</span></button>` : ""}
          <button type="button" class="btn btn-sm btn-primary btn-inline-icon" id="btn-auth-manual-login" style="white-space:nowrap;">${uiIcon("key", "xs")}<span>${hasSession ? "수동 로그인 / 계정 변경" : "로그인 창 열기"}</span></button>
        </div>
        <button type="button" class="btn btn-sm btn-secondary" id="btn-ok-auth-modal" style="margin-left:auto;white-space:nowrap;">닫기</button>
      </div>
    </div>
  `;

  document.body.appendChild(overlay);

  const badgeEl = overlay.querySelector("#auth-modal-status-badge");
  const pathEl = overlay.querySelector("#auth-modal-path-text");
  const updatedEl = overlay.querySelector("#auth-modal-updated-text");
  const resultEl = overlay.querySelector("#auth-modal-check-result");
  const btnCheck = overlay.querySelector("#btn-auth-check-valid");
  const btnAuto = overlay.querySelector("#btn-auth-auto-renew");
  const btnManual = overlay.querySelector("#btn-auth-manual-login");

  const updateModalState = (ok, info = {}) => {
    if (badgeEl) {
      badgeEl.textContent = ok ? "🟢 로그인 세션 유효" : "🟠 세션 만료 또는 없음";
      badgeEl.style.background = ok ? "var(--ok-soft)" : "var(--warn-soft, rgba(245,158,11,0.14))";
      badgeEl.style.color = ok ? "var(--ok)" : "var(--warn, #d97706)";
    }
    if (pathEl && info.authPath) {
      pathEl.textContent = info.authPath;
    }
    if (updatedEl && info.updatedAt) {
      updatedEl.textContent = formatAuthTimestamp(info.updatedAt);
    }
  };

  const close = () => {
    document.removeEventListener("keydown", onKey, true);
    overlay.remove();
  };
  const onKey = (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      close();
    }
  };
  document.addEventListener("keydown", onKey, true);

  overlay.querySelector("#btn-close-auth-modal")?.addEventListener("click", close);
  overlay.querySelector("#btn-ok-auth-modal")?.addEventListener("click", close);
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) close();
  });

  btnCheck?.addEventListener("click", async () => {
    if (!resultEl) return;
    btnCheck.disabled = true;
    btnCheck.innerHTML = `${uiIcon("clock", "xs")}<span>확인 중...</span>`;
    resultEl.style.color = "var(--accent)";
    resultEl.textContent = "헤드리스 브라우저로 세션 유효성을 확인하고 있습니다...";
    try {
      const qs = effectiveUrl ? `?url=${encodeURIComponent(effectiveUrl)}` : "";
      const res = await fetch(`/api/auth/status${qs}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "세션 확인 실패");
      updateModalState(Boolean(data.authenticated), data);
      resultEl.style.color = data.authenticated ? "var(--ok)" : "var(--fail)";
      resultEl.textContent = data.message || "";
      await fetchStatus();
    } catch (err) {
      resultEl.style.color = "var(--fail)";
      resultEl.textContent = `세션 확인 오류: ${err.message}`;
    } finally {
      btnCheck.disabled = false;
      btnCheck.innerHTML = `${uiIcon("search", "xs")}<span>세션 유효성 확인</span>`;
    }
  });

  btnAuto?.addEventListener("click", async () => {
    if (!resultEl) return;
    btnAuto.disabled = true;
    btnAuto.innerHTML = `${uiIcon("clock", "xs")}<span>자동 갱신 중...</span>`;
    resultEl.style.color = "var(--accent)";
    resultEl.textContent = ".env 계정으로 백그라운드 자동 로그인을 시도하고 있습니다...";
    try {
      const res = await fetch("/api/auth/auto-login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: effectiveUrl || undefined }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.message || data.error || "자동 로그인 실패");
      }
      updateModalState(true, data);
      resultEl.style.color = "var(--ok)";
      resultEl.textContent = data.message;
      await fetchStatus();
    } catch (err) {
      resultEl.style.color = "var(--fail)";
      resultEl.textContent = err.message;
    } finally {
      btnAuto.disabled = false;
      btnAuto.innerHTML = `${uiIcon("bot", "xs")}<span>자동 재로그인 (.env)</span>`;
    }
  });

  btnManual?.addEventListener("click", () => {
    close();
    void startInteractiveLoginFlow(effectiveUrl);
  });
}

async function openAiUsageModal() {
  try {
    const res = await fetch("/api/ai-usage");
    const ct = res.headers.get("content-type") || "";
    const usage = ct.includes("application/json")
      ? await res.json()
      : { today: {}, total: {}, recentHistory: [] };
    const today = usage.today || { calls: 0, promptTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, costKrw: 0 };
    const total = usage.total || { calls: 0, promptTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, costKrw: 0 };
    const history = Array.isArray(usage.recentHistory) ? usage.recentHistory : [];

    latestAiStatusData = {
      ...latestAiStatusData,
      ...usage,
    };
    syncAiModeUI();

    const currentMode = usage.aiMode || latestAiStatusData.aiMode || "api";
    let selectedApiProvider = usage.aiApiProvider || latestAiStatusData.aiApiProvider || "gemini";
    let currentCliProvider = usage.aiCliProvider || latestAiStatusData.aiCliProvider || "agy";
    let modelCatalog = usage.modelCatalog || latestAiStatusData.modelCatalog || { api: {}, cli: {} };
    const rawClis = Array.isArray(usage.availableClis)
      ? usage.availableClis
      : latestAiStatusData.availableClis || [];
    let availableClis = [
      ...rawClis.filter((c) => c.installed),
      ...rawClis.filter((c) => !c.installed),
    ];
    const initialCliEntry = availableClis.find((c) => c.id === currentCliProvider) || availableClis[0];
    let currentCliModel =
      usage.aiCliModel ||
      latestAiStatusData.aiCliModel ||
      initialCliEntry?.models?.[0]?.id ||
      "default";
    let currentCliFallbackProvider =
      usage.aiCliFallbackProvider || latestAiStatusData.aiCliFallbackProvider || "none";
    let currentCliFallbackModel =
      usage.aiCliFallbackModel || latestAiStatusData.aiCliFallbackModel || "";

    const apiProviderConfigs = {
      gemini: {
        id: "gemini",
        label: "Google Gemini",
        desc: "Google Gemini (멀티모달 고속 지원)",
        defaultModel: modelCatalog?.api?.gemini?.models?.[0]?.id || "gemini-2.5-flash",
        model: usage.geminiModel || modelCatalog?.api?.gemini?.models?.[0]?.id || "gemini-2.5-flash",
        hasKey: Boolean(usage.geminiApiKeySet),
        keyPreview: usage.geminiApiKeyPreview || "미설정",
        keyPlaceholder: "Google AI Studio API Key (AIza...) 입력",
        keyHint: "Google AI Studio(aistudio.google.com)에서 발급받은 API 키를 입력하세요.",
        showBaseUrl: false,
      },
      openai: {
        id: "openai",
        label: "OpenAI",
        desc: "OpenAI Chat & Reasoning (REST API)",
        defaultModel: modelCatalog?.api?.openai?.models?.[0]?.id || "gpt-4o-mini",
        model: usage.openaiModel || modelCatalog?.api?.openai?.models?.[0]?.id || "gpt-4o-mini",
        hasKey: Boolean(usage.openaiApiKeySet),
        keyPreview: usage.openaiApiKeyPreview || "미설정",
        keyPlaceholder: "OpenAI API Key (sk-...) 입력",
        keyHint: "OpenAI 플랫폼(platform.openai.com)에서 발급받은 API 키를 입력하세요.",
        showBaseUrl: false,
      },
      anthropic: {
        id: "anthropic",
        label: "Anthropic Claude",
        desc: "Claude Sonnet / Opus / Haiku (Messages API)",
        defaultModel: modelCatalog?.api?.anthropic?.models?.[0]?.id || "claude-sonnet-4-6",
        model: usage.anthropicModel || modelCatalog?.api?.anthropic?.models?.[0]?.id || "claude-sonnet-4-6",
        hasKey: Boolean(usage.anthropicApiKeySet),
        keyPreview: usage.anthropicApiKeyPreview || "미설정",
        keyPlaceholder: "Anthropic API Key (sk-ant-...) 입력",
        keyHint: "Anthropic 콘솔(console.anthropic.com)에서 발급받은 API 키를 입력하세요.",
        showBaseUrl: false,
      },
      custom: {
        id: "custom",
        label: "OpenAI 호환 API (DeepSeek / 사내 LLM)",
        desc: "DeepSeek, vLLM, Ollama Web 등 호환 엔드포인트",
        defaultModel: modelCatalog?.api?.custom?.models?.[0]?.id || "deepseek-chat",
        model: usage.customModel || modelCatalog?.api?.custom?.models?.[0]?.id || "deepseek-chat",
        baseUrl: usage.customBaseUrl || "https://api.deepseek.com/v1",
        hasKey: Boolean(usage.customApiKeySet),
        keyPreview: usage.customApiKeyPreview || "미설정",
        keyPlaceholder: "API Key (DeepSeek 등) 입력",
        keyHint: "DeepSeek 또는 사내/로컬 LLM Base URL 및 API 키를 입력하세요.",
        showBaseUrl: true,
      },
    };

    let activeApiCfg = apiProviderConfigs[selectedApiProvider] || apiProviderConfigs.gemini;

    const existing = document.querySelector(".fluent-dialog-overlay");
    if (existing) existing.remove();

    const overlay = document.createElement("div");
    overlay.className = "fluent-dialog-overlay";

    const cliProviderOptionsHtml = availableClis
      .map((c) => {
        const statusText = c.installed ? "✅ 설치됨" : "⚠️ 미설치";
        return `<option value="${escapeHtmlAttr(c.id)}" ${c.id === currentCliProvider ? "selected" : ""}>${escapeHtmlAttr(c.name)} (${statusText})</option>`;
      })
      .join("");

    const cliFallbackProviderOptionsHtml =
      `<option value="none" ${currentCliFallbackProvider === "none" ? "selected" : ""}>🚫 폴백 안 함 (기본 CLI만 사용)</option>` +
      availableClis
        .map((c) => {
          const statusText = c.installed ? "✅ 설치됨" : "⚠️ 미설치";
          return `<option value="${escapeHtmlAttr(c.id)}" ${c.id === currentCliFallbackProvider ? "selected" : ""}>${escapeHtmlAttr(c.name)} (${statusText})</option>`;
        })
        .join("");

    const getModelsHtmlForProvider = (providerId, selectedModel) => {
      const found = availableClis.find((c) => c.id === providerId) || availableClis[0];
      const models =
        Array.isArray(found?.models) && found.models.length > 0
          ? found.models
          : [{ id: "default", label: "기본 모델 (Default)" }];
      const hasSelected = Boolean(selectedModel && models.some((m) => m.id === selectedModel));
      const cliSource = modelCatalog?.cli?.[providerId]?.source;
      const missingOpt =
        selectedModel && !hasSelected
          ? `<option value="${escapeHtmlAttr(selectedModel)}" selected>${
              cliSource === "live"
                ? `⚠️ ${escapeHtmlAttr(selectedModel)} (최신 목록 미확인)`
                : escapeHtmlAttr(selectedModel)
            }</option>`
          : "";
      return (
        missingOpt +
        models
          .map(
            (m) =>
              `<option value="${escapeHtmlAttr(m.id)}" ${m.id === selectedModel ? "selected" : ""}>${escapeHtmlAttr(m.label || m.id)}</option>`
          )
          .join("")
      );
    };

    const buildApiModelSelectState = (provId, selectedModel) => {
      const entry = modelCatalog?.api?.[provId];
      const models = Array.isArray(entry?.models) ? entry.models : [];
      const inList = Boolean(selectedModel && models.some((m) => m.id === selectedModel));
      const isLive = entry?.source === "live";
      const useCustomInput = Boolean(selectedModel && !inList && !isLive);
      const missingLiveOpt =
        selectedModel && !inList && isLive
          ? `<option value="${escapeHtmlAttr(selectedModel)}" selected>⚠️ ${escapeHtmlAttr(selectedModel)} (최신 목록 미확인)</option>`
          : "";
      const optionsHtml =
        missingLiveOpt +
        models
          .map(
            (m) =>
              `<option value="${escapeHtmlAttr(m.id)}" ${m.id === selectedModel ? "selected" : ""}>${escapeHtmlAttr(m.label || m.id)}</option>`
          )
          .join("") +
        `<option value="__custom__" ${useCustomInput ? "selected" : ""}>✏️ 직접 모델 ID 입력...</option>`;
      return { optionsHtml, useCustomInput };
    };

    const formatCatalogMetaText = (cat) => {
      if (cat && cat.lastRefreshDateKey) {
        return `모델 기준일: ${cat.lastRefreshDateKey} (하루 1회 자동 조회)`;
      }
      return "모델 기준일: 아직 조회 전";
    };

    const historyRowsHtml =
      history.length === 0
        ? `<tr><td colspan="5" style="padding:20px 12px;text-align:center;color:var(--text-3);">아직 기록된 AI 호출 내역이 없습니다.<br><span style="font-size:11.5px;">(스포이드 동작 감지는 AI를 호출하지 않아 요금이 발생하지 않습니다.)</span></td></tr>`
        : history
          .map((item) => {
            const dt = new Date(item.timestamp);
            const timeStr = isNaN(dt.getTime())
              ? item.timestamp
              : `${String(dt.getMonth() + 1).padStart(2, "0")}/${String(dt.getDate()).padStart(2, "0")} ${String(dt.getHours()).padStart(2, "0")}:${String(dt.getMinutes()).padStart(2, "0")}:${String(dt.getSeconds()).padStart(2, "0")}`;
            const isCliCall = item.mode === "cli" || String(item.model || "").startsWith("[CLI]");
            const costCellHtml = isCliCall
              ? `<span style="color:var(--ok);font-weight:700;" title="로컬 CLI 로그인 세션 호출 (API 요금 ₩0)">₩0 (CLI)</span>`
              : `₩${Number(item.costKrw || 0).toFixed(2)} <span style="color:var(--text-3);font-weight:400;">($${Number(item.costUsd || 0).toFixed(4)})</span>`;
            const totalTokStr = Number(item.totalTokens || 0).toLocaleString();
            const promptTokStr = Number(item.promptTokens || 0).toLocaleString();
            const outTokStr = Number(item.outputTokens || 0).toLocaleString();
            return `
                <tr style="border-bottom:1px solid var(--stroke);">
                  <td style="padding:6px 8px;color:var(--text-3);font-family:var(--font-mono);font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="${timeStr}">${timeStr}</td>
                  <td style="padding:6px 8px;color:var(--text);font-weight:600;font-size:11.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="${item.feature}">${item.feature}</td>
                  <td style="padding:6px 8px;color:var(--text-2);font-family:var(--font-mono);font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="${item.model}">${item.model}</td>
                  <td style="padding:6px 8px;color:var(--text-2);font-family:var(--font-mono);font-size:11px;text-align:right;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="총 ${totalTokStr} 토큰 (입력 ${promptTokStr} / 출력 ${outTokStr})">
                    ${totalTokStr} <span style="color:var(--text-3);font-size:10px;">(${promptTokStr}+${outTokStr})</span>
                  </td>
                  <td style="padding:6px 8px;color:var(--accent);font-family:var(--font-mono);font-size:11px;font-weight:600;text-align:right;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
                    ${costCellHtml}
                  </td>
                </tr>`;
          })
          .join("");

    overlay.innerHTML = `
      <div class="fluent-dialog-card ai-usage-modal-card" style="max-width:780px;width:94vw;" role="dialog" aria-modal="true">
        <div class="fluent-dialog-header" style="padding:13px 20px 8px;">
          <div class="fluent-dialog-icon type-info">${uiIcon("settings")}</div>
          <div class="fluent-dialog-title">AI 실행 모드 설정 (API 모드 / CLI 모드) 및 사용량</div>
          <button type="button" class="fluent-dialog-close" id="btn-close-ai-usage" title="닫기 (Esc)">✕</button>
        </div>
        <div class="fluent-dialog-body" style="white-space:normal;padding:4px 20px 14px;max-height:none;overflow:visible;">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:6px;">
            <span style="font-size:12px;font-weight:700;color:var(--text-2);">
              1. AI 실행 엔진 방식 선택 (대본 생성 · 시나리오 생성 · 실시간 자가치유 공통 적용)
            </span>
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:nowrap;">
              <span id="ai-model-catalog-meta" style="font-size:11px;color:var(--text-3);font-family:var(--font-mono);">${escapeHtmlAttr(formatCatalogMetaText(modelCatalog))}</span>
              <button type="button" class="btn btn-sm btn-inspector-subtle btn-inline-icon" id="btn-refresh-ai-models" style="height:24px;font-size:11px;white-space:nowrap;" title="설치된 CLI 및 API 공급자에서 최신 사용 가능 모델 목록을 즉시 다시 조회합니다">
                ${uiIcon("refresh", "xs")}<span>모델 목록 새로고침</span>
              </button>
            </div>
          </div>
          <div class="ai-mode-card-grid" style="margin-bottom:10px;">
            <div class="ai-mode-option-card ${currentMode === "api" ? "selected-api" : ""}" id="card-select-api-mode" style="padding:10px 13px;">
              <div class="ai-mode-card-header-row" style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:nowrap;white-space:nowrap;margin-bottom:4px;">
                <span class="btn-inline-icon" style="font-weight:700;font-size:13px;color:var(--text);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" id="card-api-title">${uiIcon("plug", "xs")}<span>API 모드 (${activeApiCfg.label})</span></span>
                <span class="status-tag" id="card-api-status-tag" style="flex-shrink:0;white-space:nowrap;background:${activeApiCfg.hasKey ? "var(--accent-soft)" : "var(--fail-soft)"};color:${activeApiCfg.hasKey ? "var(--accent)" : "var(--fail)"};">
                  ${activeApiCfg.hasKey ? `Key: ${activeApiCfg.keyPreview}` : "Key 미설정"}
                </span>
              </div>
              <div style="font-size:11.5px;color:var(--text-2);line-height:1.4;" id="card-api-desc">
                <strong>Gemini</strong> · <strong>OpenAI</strong> · <strong>Claude</strong> · <strong>DeepSeek</strong> 등 API Key를 입력하여 직접 호출합니다. 설치 없이 즉시 사용할 수 있습니다.
              </div>
            </div>

            <div class="ai-mode-option-card ${currentMode === "cli" ? "selected-cli" : ""}" id="card-select-cli-mode" style="padding:10px 13px;">
              <div class="ai-mode-card-header-row" style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:nowrap;white-space:nowrap;margin-bottom:4px;">
                <span class="btn-inline-icon" style="font-weight:700;font-size:13px;color:var(--text);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${uiIcon("terminal", "xs")}<span>CLI 모드 (로컬 로그인 CLI)</span></span>
                <span class="status-tag" style="flex-shrink:0;white-space:nowrap;background:var(--ok-soft);color:var(--ok);">API 요금 ₩0</span>
              </div>
              <div style="font-size:11.5px;color:var(--text-2);line-height:1.4;">
                PC에 설치된 <strong>Antigravity (agy)</strong> · <strong>NAON CODE (naoncode)</strong> · <strong>Claude</strong> · <strong>Gemini</strong> · <strong>Codex</strong> · <strong>Ollama</strong> · <strong>Copilot</strong> CLI를 호출합니다.
              </div>
            </div>
          </div>

          <!-- API Settings Box -->
          <div id="modal-api-settings-box" style="background:var(--layer);border:1px solid var(--stroke);border-radius:var(--r-card);padding:10px 14px;margin-bottom:10px;display:${currentMode === "api" ? "block" : "none"};">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px;">
              <span style="font-size:12px;font-weight:600;color:var(--text-2);min-width:76px;flex-shrink:0;">🔌 AI 공급자:</span>
              <select id="modal-api-provider-select" class="narration-select" style="flex:1 1 200px;min-width:0;">
                <option value="gemini" ${selectedApiProvider === "gemini" ? "selected" : ""}>Google Gemini</option>
                <option value="openai" ${selectedApiProvider === "openai" ? "selected" : ""}>OpenAI (GPT / o-series)</option>
                <option value="anthropic" ${selectedApiProvider === "anthropic" ? "selected" : ""}>Anthropic Claude</option>
                <option value="custom" ${selectedApiProvider === "custom" ? "selected" : ""}>OpenAI 호환 API (DeepSeek / vLLM / 사내 LLM)</option>
              </select>
              <span style="font-size:12px;font-weight:600;color:var(--text-2);white-space:nowrap;flex-shrink:0;">모델:</span>
              <select id="modal-api-model-select" class="narration-select" style="flex:1.2 1 200px;min-width:0;"></select>
              <input id="modal-api-model-input" class="narration-select" style="display:none;flex:1 1 150px;min-width:0;padding:4px 8px;font-family:var(--font-mono);font-size:11.5px;" value="${escapeHtmlAttr(activeApiCfg.model)}" placeholder="${escapeHtmlAttr(activeApiCfg.defaultModel)}">
            </div>

            <div id="modal-api-custom-row" style="display:${activeApiCfg.showBaseUrl ? "flex" : "none"};align-items:center;gap:8px;margin-bottom:8px;">
              <span style="font-size:12px;font-weight:600;color:var(--text-2);min-width:76px;flex-shrink:0;">🌐 Base URL:</span>
              <input id="modal-api-base-url-input" class="narration-select" style="flex:1;min-width:0;padding:4px 8px;font-family:var(--font-mono);font-size:11.5px;" value="${apiProviderConfigs.custom.baseUrl || ""}" placeholder="https://api.deepseek.com/v1">
            </div>

            <div style="display:flex;align-items:center;gap:8px;flex-wrap:nowrap;">
              <span style="font-size:12px;font-weight:600;color:var(--text-2);min-width:76px;flex-shrink:0;">🔑 API Key:</span>
              <div style="position:relative;flex:1;min-width:0;display:flex;align-items:center;">
                <input id="modal-api-key-input" type="password" class="narration-select" style="width:100%;padding:4px 30px 4px 8px;font-family:var(--font-mono);font-size:11.5px;" placeholder="${activeApiCfg.hasKey ? `저장됨 (${activeApiCfg.keyPreview}) — 변경 시 새 키 입력` : activeApiCfg.keyPlaceholder}">
                <button type="button" id="btn-toggle-api-key-vis" title="키 표시/숨김" style="position:absolute;right:6px;background:none;border:none;cursor:pointer;padding:2px;font-size:12px;color:var(--text-3);">👁️</button>
              </div>
              <button type="button" class="btn btn-sm btn-primary" id="btn-save-api-key" style="white-space:nowrap;flex-shrink:0;">
                💾 키 저장
              </button>
              <button type="button" class="btn btn-sm btn-outline" id="btn-test-api-mode" style="white-space:nowrap;flex-shrink:0;">
                ⚡ 연결 테스트
              </button>
            </div>
            <div id="modal-api-test-result" style="font-size:11.5px;color:var(--text-3);margin-top:6px;font-family:var(--font-mono);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
              ※ API Key를 입력 후 [💾 키 저장]을 누르면 즉시 연결되며, 프로그램 재시작 시에도 유지됩니다.
            </div>
          </div>

          <!-- CLI Settings Box -->
          <div id="modal-cli-settings-box" style="background:var(--layer);border:1px solid var(--stroke);border-radius:var(--r-card);padding:10px 14px;margin-bottom:10px;display:${currentMode === "cli" ? "block" : "none"};">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:nowrap;">
              <span style="font-size:12px;font-weight:600;color:var(--text-2);white-space:nowrap;flex-shrink:0;">💻 로컬 CLI 도구:</span>
              <select id="modal-cli-provider-select" class="narration-select" style="flex:1 1 210px;min-width:0;">
                ${cliProviderOptionsHtml}
              </select>
              <button type="button" class="btn btn-sm btn-primary btn-glow" id="btn-install-cli" style="display:none;white-space:nowrap;flex-shrink:0;" title="미설치된 CLI 도구를 글로벌 패키지로 즉시 자동 설치합니다">
                📥 원클릭 설치하기
              </button>
              <span style="font-size:12px;font-weight:600;color:var(--text-2);white-space:nowrap;flex-shrink:0;">모델:</span>
              <select id="modal-cli-model-select" class="narration-select" style="flex:1.15 1 240px;min-width:0;">
                ${getModelsHtmlForProvider(currentCliProvider, currentCliModel)}
              </select>
              <button type="button" class="btn btn-sm btn-outline" id="btn-test-cli-mode" style="white-space:nowrap;flex-shrink:0;">
                ⚡ 연결 테스트
              </button>
            </div>
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:nowrap;margin-top:8px;padding-top:8px;border-top:1px dashed var(--stroke);">
              <span style="font-size:12px;font-weight:600;color:var(--text-2);white-space:nowrap;flex-shrink:0;">🔁 장애 시 보조 CLI:</span>
              <select id="modal-cli-fallback-provider-select" class="narration-select" style="flex:1 1 210px;min-width:0;">
                ${cliFallbackProviderOptionsHtml}
              </select>
              <span style="font-size:12px;font-weight:600;color:var(--text-2);white-space:nowrap;flex-shrink:0;">보조 모델:</span>
              <select id="modal-cli-fallback-model-select" class="narration-select" style="flex:1.15 1 240px;min-width:0;" ${currentCliFallbackProvider === "none" ? "disabled" : ""}>
                ${currentCliFallbackProvider === "none" ? `<option value="">— 폴백 비활성 —</option>` : getModelsHtmlForProvider(currentCliFallbackProvider, currentCliFallbackModel)}
              </select>
            </div>
            <div id="modal-cli-test-result" style="font-size:11.5px;color:var(--text-3);margin-top:6px;font-family:var(--font-mono);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
              ※ PC에 설치 및 로그인된 CLI 도구를 호출하여 API 요금(₩0) 없이 무료로 사용합니다.
            </div>
          </div>

          <div style="font-size:12px;font-weight:700;color:var(--text-2);margin-bottom:6px;">
            2. 토큰 사용량 및 예상 API 요금 요약
          </div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:10px;">
            <div style="background:var(--layer);border:1px solid var(--stroke);border-radius:var(--r-card);padding:9px 13px;">
              <div style="font-size:12px;color:var(--text-2);margin-bottom:3px;display:flex;justify-content:space-between;white-space:nowrap;">
                <span>오늘 사용량 (${usage.todayKey || "오늘"})</span>
                <span style="font-weight:600;color:var(--text);">${today.calls}회 호출</span>
              </div>
              <div style="font-size:16px;font-weight:700;color:var(--accent);font-family:var(--font-mono);white-space:nowrap;">
                약 ₩${Number(today.costKrw || 0).toFixed(1)}원 <span style="font-size:11.5px;color:var(--text-2);font-weight:500;">($${Number(today.costUsd || 0).toFixed(4)})</span>
              </div>
              <div style="font-size:11px;color:var(--text-3);margin-top:3px;font-family:var(--font-mono);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
                총 ${Number(today.totalTokens || 0).toLocaleString()} 토큰 (입력 ${Number(today.promptTokens || 0).toLocaleString()} · 출력 ${Number(today.outputTokens || 0).toLocaleString()})
              </div>
            </div>
            <div style="background:var(--layer);border:1px solid var(--stroke);border-radius:var(--r-card);padding:9px 13px;">
              <div style="font-size:12px;color:var(--text-2);margin-bottom:3px;display:flex;justify-content:space-between;white-space:nowrap;">
                <span>전체 누적 사용량</span>
                <span style="font-weight:600;color:var(--text);">${total.calls}회 호출</span>
              </div>
              <div style="font-size:16px;font-weight:700;color:var(--text);font-family:var(--font-mono);white-space:nowrap;">
                약 ₩${Number(total.costKrw || 0).toFixed(1)}원 <span style="font-size:11.5px;color:var(--text-2);font-weight:500;">($${Number(total.costUsd || 0).toFixed(4)})</span>
              </div>
              <div style="font-size:11px;color:var(--text-3);margin-top:3px;font-family:var(--font-mono);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
                총 ${Number(total.totalTokens || 0).toLocaleString()} 토큰 (입력 ${Number(total.promptTokens || 0).toLocaleString()} · 출력 ${Number(total.outputTokens || 0).toLocaleString()})
              </div>
            </div>
          </div>

          <div style="font-size:12px;font-weight:600;color:var(--text-2);margin-bottom:5px;">최근 호출 상세 내역 (최대 30건)</div>
          <div id="ai-usage-history-scroll" style="max-height:175px;overflow-y:auto;overflow-x:hidden;border:1px solid var(--stroke);border-radius:var(--r-ctl);background:var(--layer);">
            <table class="ai-usage-history-table" style="width:100%;table-layout:fixed;border-collapse:collapse;font-size:11.5px;text-align:left;">
              <colgroup>
                <col style="width:14%;">
                <col style="width:22%;">
                <col style="width:31%;">
                <col style="width:21%;">
                <col style="width:12%;">
              </colgroup>
              <thead>
                <tr style="border-bottom:1px solid var(--stroke);background:var(--card);color:var(--text-2);font-size:11px;position:sticky;top:0;z-index:1;">
                  <th style="padding:6px 8px;font-weight:600;white-space:nowrap;">시각</th>
                  <th style="padding:6px 8px;font-weight:600;white-space:nowrap;">기능</th>
                  <th style="padding:6px 8px;font-weight:600;white-space:nowrap;">실행 모델</th>
                  <th style="padding:6px 8px;font-weight:600;text-align:right;white-space:nowrap;">토큰 (입력+출력)</th>
                  <th style="padding:6px 8px;font-weight:600;text-align:right;white-space:nowrap;">예상 요금</th>
                </tr>
              </thead>
              <tbody>
                ${historyRowsHtml}
              </tbody>
            </table>
          </div>
          <div style="margin-top:6px;font-size:11px;color:var(--text-3);display:flex;justify-content:space-between;white-space:nowrap;gap:8px;">
            <span>※ API 모드: Google/OpenAI/Anthropic 공식 단가($1 = ₩${usage.exchangeRateKrw || 1400}) 기준 추정치</span>
            <span>💻 CLI 모드 호출은 구독 세션을 사용하므로 API 요금이 ₩0원입니다.</span>
          </div>
        </div>
        <div class="fluent-dialog-footer" style="justify-content:space-between;padding:10px 20px;">
          <button type="button" class="btn btn-secondary" id="btn-reset-ai-usage">내역 초기화</button>
          <button type="button" class="btn btn-primary" id="btn-ok-ai-usage">닫기</button>
        </div>
      </div>
    `;

    document.body.appendChild(overlay);

    let selectedModeInModal = currentMode;
    const apiCard = overlay.querySelector("#card-select-api-mode");
    const cliCard = overlay.querySelector("#card-select-cli-mode");
    const apiSettingsBox = overlay.querySelector("#modal-api-settings-box");
    const cliSettingsBox = overlay.querySelector("#modal-cli-settings-box");

    const apiProviderSelect = overlay.querySelector("#modal-api-provider-select");
    const apiModelSelect = overlay.querySelector("#modal-api-model-select");
    const apiModelInput = overlay.querySelector("#modal-api-model-input");
    const apiCustomRow = overlay.querySelector("#modal-api-custom-row");
    const apiBaseUrlInput = overlay.querySelector("#modal-api-base-url-input");
    const apiKeyInput = overlay.querySelector("#modal-api-key-input");
    const apiKeyToggleBtn = overlay.querySelector("#btn-toggle-api-key-vis");
    const saveApiKeyBtn = overlay.querySelector("#btn-save-api-key");
    const testApiBtn = overlay.querySelector("#btn-test-api-mode");
    const apiTestResultEl = overlay.querySelector("#modal-api-test-result");

    const cliProviderSelect = overlay.querySelector("#modal-cli-provider-select");
    const cliModelSelect = overlay.querySelector("#modal-cli-model-select");
    const cliFallbackProviderSelect = overlay.querySelector("#modal-cli-fallback-provider-select");
    const cliFallbackModelSelect = overlay.querySelector("#modal-cli-fallback-model-select");
    const btnInstallCli = overlay.querySelector("#btn-install-cli");
    const testCliBtn = overlay.querySelector("#btn-test-cli-mode");
    const cliTestResultEl = overlay.querySelector("#modal-cli-test-result");
    const catalogMetaEl = overlay.querySelector("#ai-model-catalog-meta");
    const refreshModelsBtn = overlay.querySelector("#btn-refresh-ai-models");

    const syncApiModelSelection = (provId, modelVal) => {
      const { optionsHtml, useCustomInput } = buildApiModelSelectState(provId, modelVal);
      if (apiModelSelect) {
        apiModelSelect.innerHTML = optionsHtml;
      }
      if (apiModelInput) {
        apiModelInput.value = modelVal || "";
        apiModelInput.style.display = useCustomInput ? "block" : "none";
      }
    };

    const getSelectedApiModelValue = () => {
      if (apiModelSelect && apiModelSelect.value && apiModelSelect.value !== "__custom__") {
        return apiModelSelect.value.trim();
      }
      return (apiModelInput?.value || "").trim();
    };

    syncApiModelSelection(selectedApiProvider, activeApiCfg.model || activeApiCfg.defaultModel);

    const refreshCliInstallButton = (provId) => {
      const cliItem = availableClis.find((c) => c.id === provId);
      if (!cliItem || cliItem.installed) {
        if (btnInstallCli) btnInstallCli.style.display = "none";
        if (cliTestResultEl && !cliTestResultEl.textContent.includes("연결 성공") && !cliTestResultEl.textContent.includes("설치 완료")) {
          cliTestResultEl.textContent = "※ PC에 설치 및 로그인된 CLI 도구를 호출하여 API 요금(₩0) 없이 무료로 사용합니다.";
          cliTestResultEl.style.color = "var(--text-3)";
        }
      } else {
        if (btnInstallCli) {
          btnInstallCli.style.display = "inline-flex";
          btnInstallCli.disabled = false;
          btnInstallCli.innerHTML = "📥 원클릭 설치하기";
          btnInstallCli.style.background = "";
          btnInstallCli.style.borderColor = "";
        }
        if (cliTestResultEl) {
          cliTestResultEl.innerHTML = `<span style="color:var(--fail);">※ <strong>${escapeHtmlAttr(cliItem.name)}</strong>가 아직 설치되지 않았습니다. <strong>[📥 원클릭 설치하기]</strong>를 클릭하면 PC에 즉시 자동 설치됩니다.</span>`;
        }
      }
    };

    refreshCliInstallButton(cliProviderSelect?.value || currentCliProvider);

    const refreshApiCardAndInputs = (provId) => {
      const cfg = apiProviderConfigs[provId] || apiProviderConfigs.gemini;
      const cardTitle = overlay.querySelector("#card-api-title");
      const cardStatus = overlay.querySelector("#card-api-status-tag");
      if (cardTitle) cardTitle.textContent = `🔌 API 모드 (${cfg.label})`;
      if (cardStatus) {
        cardStatus.textContent = cfg.hasKey ? `Key: ${cfg.keyPreview}` : "Key 미설정";
        cardStatus.style.background = cfg.hasKey ? "var(--accent-soft)" : "var(--fail-soft)";
        cardStatus.style.color = cfg.hasKey ? "var(--accent)" : "var(--fail)";
      }
      if (apiModelInput) {
        apiModelInput.placeholder = cfg.defaultModel;
      }
      syncApiModelSelection(provId, cfg.model || cfg.defaultModel);
      if (apiCustomRow) {
        apiCustomRow.style.display = cfg.showBaseUrl ? "flex" : "none";
      }
      if (apiKeyInput) {
        apiKeyInput.value = "";
        apiKeyInput.placeholder = cfg.hasKey
          ? `저장됨 (${cfg.keyPreview}) — 변경 시 새 키 입력`
          : cfg.keyPlaceholder;
      }
    };

    const applyModalModeSelection = async (nextMode) => {
      selectedModeInModal = nextMode;
      apiCard?.classList.toggle("selected-api", nextMode === "api");
      cliCard?.classList.toggle("selected-cli", nextMode === "cli");
      if (apiSettingsBox) apiSettingsBox.style.display = nextMode === "api" ? "block" : "none";
      if (cliSettingsBox) cliSettingsBox.style.display = nextMode === "cli" ? "block" : "none";

      const activeCliProv = cliProviderSelect?.value || "agy";
      const fallbackCliModel =
        availableClis.find((c) => c.id === activeCliProv)?.models?.[0]?.id || "default";
      const fbProv = cliFallbackProviderSelect?.value || "none";
      const fbModel = fbProv === "none" ? "" : (cliFallbackModelSelect?.value || "");
      await switchAiExecutionModeQuick(nextMode, {
        aiApiProvider: selectedApiProvider,
        aiCliProvider: activeCliProv,
        aiCliModel: cliModelSelect?.value || fallbackCliModel,
        aiCliFallbackProvider: fbProv,
        aiCliFallbackModel: fbModel,
      });
      if (nextMode === "api" && apiTestResultEl) {
        const curCfg = apiProviderConfigs[selectedApiProvider] || apiProviderConfigs.gemini;
        apiTestResultEl.style.color = "var(--ok)";
        apiTestResultEl.textContent = `✅ [${curCfg.label}] API 모드로 전환되었습니다.`;
      } else if (nextMode === "cli" && cliTestResultEl) {
        const fbSummary = fbProv === "none" ? "폴백: 없음" : `폴백: ${fbProv}/${fbModel || "default"}`;
        cliTestResultEl.style.color = "var(--ok)";
        cliTestResultEl.textContent = `✅ 로컬 CLI 모드(${cliProviderSelect?.value}/${cliModelSelect?.value} · ${fbSummary})로 전환되었습니다.`;
      }
    };

    apiCard?.addEventListener("click", () => applyModalModeSelection("api"));
    cliCard?.addEventListener("click", () => applyModalModeSelection("cli"));

    apiProviderSelect?.addEventListener("change", async () => {
      selectedApiProvider = apiProviderSelect.value;
      refreshApiCardAndInputs(selectedApiProvider);
      await applyModalModeSelection("api");
    });

    apiModelSelect?.addEventListener("change", () => {
      if (!apiModelInput) return;
      if (apiModelSelect.value === "__custom__") {
        apiModelInput.style.display = "block";
        apiModelInput.focus();
      } else {
        apiModelInput.style.display = "none";
        apiModelInput.value = apiModelSelect.value;
      }
    });

    apiKeyToggleBtn?.addEventListener("click", () => {
      if (!apiKeyInput) return;
      const isPwd = apiKeyInput.type === "password";
      apiKeyInput.type = isPwd ? "text" : "password";
      apiKeyToggleBtn.textContent = isPwd ? "🙈" : "👁️";
    });

    saveApiKeyBtn?.addEventListener("click", async () => {
      if (!apiTestResultEl) return;
      saveApiKeyBtn.disabled = true;
      saveApiKeyBtn.textContent = "⏳ 저장 중...";
      try {
        const enteredKey = (apiKeyInput?.value || "").trim();
        const enteredModel = getSelectedApiModelValue();
        const enteredBaseUrl = (apiBaseUrlInput?.value || "").trim();

        const payload = {
          aiApiProvider: selectedApiProvider,
        };
        if (enteredKey) {
          if (selectedApiProvider === "openai") payload.openaiApiKey = enteredKey;
          else if (selectedApiProvider === "anthropic") payload.anthropicApiKey = enteredKey;
          else if (selectedApiProvider === "custom") payload.customApiKey = enteredKey;
          else payload.geminiApiKey = enteredKey;
        }
        if (enteredModel) {
          if (selectedApiProvider === "openai") payload.openaiModel = enteredModel;
          else if (selectedApiProvider === "anthropic") payload.anthropicModel = enteredModel;
          else if (selectedApiProvider === "custom") payload.customModel = enteredModel;
          else payload.geminiModel = enteredModel;
        }
        if (selectedApiProvider === "custom" && enteredBaseUrl) {
          payload.customBaseUrl = enteredBaseUrl;
        }

        const resSave = await fetch("/api/ai-api-config", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const dataSave = await resSave.json();
        if (!resSave.ok || !dataSave.success) {
          throw new Error(dataSave.error || "저장 실패");
        }

        const sc = dataSave.config;
        if (sc) {
          apiProviderConfigs.gemini.hasKey = sc.hasGeminiKey;
          apiProviderConfigs.gemini.keyPreview = sc.geminiApiKeyPreview;
          apiProviderConfigs.gemini.model = sc.geminiModel;

          apiProviderConfigs.openai.hasKey = sc.hasOpenaiKey;
          apiProviderConfigs.openai.keyPreview = sc.openaiApiKeyPreview;
          apiProviderConfigs.openai.model = sc.openaiModel;

          apiProviderConfigs.anthropic.hasKey = sc.hasAnthropicKey;
          apiProviderConfigs.anthropic.keyPreview = sc.anthropicApiKeyPreview;
          apiProviderConfigs.anthropic.model = sc.anthropicModel;

          apiProviderConfigs.custom.hasKey = sc.hasCustomKey;
          apiProviderConfigs.custom.keyPreview = sc.customApiKeyPreview;
          apiProviderConfigs.custom.model = sc.customModel;
          apiProviderConfigs.custom.baseUrl = sc.customBaseUrl;

          latestAiStatusData = {
            ...latestAiStatusData,
            ...sc,
            ...(dataSave.modelCatalog ? { modelCatalog: dataSave.modelCatalog } : {}),
            ...(Array.isArray(dataSave.availableClis) ? { availableClis: dataSave.availableClis } : {}),
          };
          if (dataSave.modelCatalog) {
            modelCatalog = dataSave.modelCatalog;
            if (catalogMetaEl) {
              catalogMetaEl.textContent = formatCatalogMetaText(modelCatalog);
            }
          }
          if (Array.isArray(dataSave.availableClis)) {
            availableClis = [
              ...dataSave.availableClis.filter((c) => c.installed),
              ...dataSave.availableClis.filter((c) => !c.installed),
            ];
            if (cliModelSelect && cliProviderSelect) {
              cliModelSelect.innerHTML = getModelsHtmlForProvider(cliProviderSelect.value, cliModelSelect.value);
            }
          }
          syncAiModeUI();
        }

        refreshApiCardAndInputs(selectedApiProvider);
        apiTestResultEl.style.color = "var(--ok)";
        apiTestResultEl.textContent = `✅ [${apiProviderConfigs[selectedApiProvider].label}] API 설정이 성공적으로 저장되었습니다.`;
      } catch (err) {
        apiTestResultEl.style.color = "var(--fail)";
        apiTestResultEl.textContent = `❌ 설정 저장 실패: ${err.message}`;
      } finally {
        saveApiKeyBtn.disabled = false;
        saveApiKeyBtn.textContent = "💾 키 저장";
      }
    });

    testApiBtn?.addEventListener("click", async () => {
      if (!apiTestResultEl) return;
      testApiBtn.disabled = true;
      testApiBtn.textContent = "⏳ 테스트 중...";
      const curCfg = apiProviderConfigs[selectedApiProvider] || apiProviderConfigs.gemini;
      apiTestResultEl.style.color = "var(--accent)";
      apiTestResultEl.textContent = `⏳ [${curCfg.label}] 연결 테스트 요청을 전송하고 있습니다...`;
      try {
        const enteredKey = (apiKeyInput?.value || "").trim();
        const enteredModel = getSelectedApiModelValue();
        const enteredBaseUrl = (apiBaseUrlInput?.value || "").trim();

        const resTest = await fetch("/api/ai-mode/test", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            aiMode: "api",
            aiApiProvider: selectedApiProvider,
            aiApiKey: enteredKey || undefined,
            aiApiModel: enteredModel || undefined,
            aiCustomBaseUrl: selectedApiProvider === "custom" ? enteredBaseUrl || undefined : undefined,
          }),
        });
        const dataTest = await resTest.json();
        if (!resTest.ok || !dataTest.success) {
          throw new Error(dataTest.error || "연결 실패");
        }
        apiTestResultEl.style.color = "var(--ok)";
        apiTestResultEl.textContent = `✅ [${curCfg.label}] 연결 성공! (${(dataTest.elapsedMs / 1000).toFixed(1)}s) — 모델: ${dataTest.modelUsed} · 응답: ${dataTest.responseText}`;
        await fetchStatus();
      } catch (errTest) {
        apiTestResultEl.style.color = "var(--fail)";
        apiTestResultEl.textContent = `❌ [${curCfg.label}] 연결 실패: ${errTest.message}`;
      } finally {
        testApiBtn.disabled = false;
        testApiBtn.textContent = "⚡ 연결 테스트";
      }
    });

    cliProviderSelect?.addEventListener("change", async () => {
      const nextProvider = cliProviderSelect.value;
      if (cliModelSelect) {
        cliModelSelect.innerHTML = getModelsHtmlForProvider(nextProvider, "");
      }
      refreshCliInstallButton(nextProvider);
      await applyModalModeSelection("cli");
    });

    cliFallbackProviderSelect?.addEventListener("change", async () => {
      const nextFb = cliFallbackProviderSelect.value;
      if (cliFallbackModelSelect) {
        if (nextFb === "none") {
          cliFallbackModelSelect.disabled = true;
          cliFallbackModelSelect.innerHTML = `<option value="">— 폴백 비활성 —</option>`;
        } else {
          cliFallbackModelSelect.disabled = false;
          cliFallbackModelSelect.innerHTML = getModelsHtmlForProvider(nextFb, "");
        }
      }
      await applyModalModeSelection("cli");
    });

    cliFallbackModelSelect?.addEventListener("change", async () => {
      await applyModalModeSelection("cli");
    });

    btnInstallCli?.addEventListener("click", async () => {
      const targetProv = cliProviderSelect?.value;
      const targetCliItem = availableClis.find((c) => c.id === targetProv);
      if (!targetProv || !btnInstallCli || !cliTestResultEl) return;

      btnInstallCli.disabled = true;
      btnInstallCli.innerHTML = '<span class="render-dock-spinner" style="width:12px;height:12px;border-width:2px;display:inline-block;margin-right:5px;"></span> 설치 진행 중... (약 10~20초)';
      cliTestResultEl.style.color = "var(--accent)";
      cliTestResultEl.textContent = `⏳ ${targetCliItem?.name || targetProv} 패키지를 다운로드 및 설치하고 있습니다. 잠시만 기다려주세요...`;

      try {
        const resInstall = await fetch("/api/cli-tools/install", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ cliId: targetProv }),
        });
        const dataInstall = await resInstall.json();

        if (resInstall.ok && dataInstall.success) {
          btnInstallCli.innerHTML = "✅ 설치 완료!";
          btnInstallCli.style.background = "#10b981";
          btnInstallCli.style.borderColor = "#10b981";
          cliTestResultEl.style.color = "var(--ok)";
          cliTestResultEl.textContent = `✅ ${targetCliItem?.name || targetProv} 설치 완료! 이제 바로 CLI 모드로 사용하실 수 있습니다.`;

          if (dataInstall.modelCatalog) {
            modelCatalog = dataInstall.modelCatalog;
            latestAiStatusData.modelCatalog = modelCatalog;
            if (catalogMetaEl) {
              catalogMetaEl.textContent = formatCatalogMetaText(modelCatalog);
            }
          }
          // Update availableClis list
          if (Array.isArray(dataInstall.availableClis)) {
            availableClis = [
              ...dataInstall.availableClis.filter((c) => c.installed),
              ...dataInstall.availableClis.filter((c) => !c.installed),
            ];
            latestAiStatusData.availableClis = availableClis;
            if (cliModelSelect && cliProviderSelect) {
              cliModelSelect.innerHTML = getModelsHtmlForProvider(cliProviderSelect.value, cliModelSelect.value);
            }
          } else if (targetCliItem) {
            targetCliItem.installed = true;
          }

          // Update select option text
          const selOpt = cliProviderSelect.querySelector(`option[value="${targetProv}"]`);
          if (selOpt) {
            selOpt.textContent = `${targetCliItem?.name || targetProv} (✅ 설치됨)`;
          }

          setTimeout(() => {
            if (btnInstallCli) btnInstallCli.style.display = "none";
          }, 2500);

          await fetchStatus();
        } else {
          throw new Error(dataInstall.message || dataInstall.error || "설치 실패");
        }
      } catch (err) {
        btnInstallCli.disabled = false;
        btnInstallCli.innerHTML = "⚠️ 설치 재시도";
        cliTestResultEl.style.color = "var(--fail)";
        cliTestResultEl.textContent = `❌ ${err.message}`;
      }
    });

    cliModelSelect?.addEventListener("change", async () => {
      await applyModalModeSelection("cli");
    });

    testCliBtn?.addEventListener("click", async () => {
      if (!cliTestResultEl) return;
      testCliBtn.disabled = true;
      testCliBtn.textContent = "⏳ 테스트 중...";
      cliTestResultEl.style.color = "var(--accent)";
      cliTestResultEl.textContent = `⏳ CLI(${cliProviderSelect?.value}) 연결 테스트 요청을 전송하고 있습니다...`;
      try {
        const resTest = await fetch("/api/ai-mode/test", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            aiMode: "cli",
            aiCliProvider: cliProviderSelect?.value,
            aiCliModel: cliModelSelect?.value,
          }),
        });
        const dataTest = await resTest.json();
        if (!resTest.ok || !dataTest.success) {
          throw new Error(dataTest.error || "연결 실패");
        }
        cliTestResultEl.style.color = "var(--ok)";
        cliTestResultEl.textContent = `✅ CLI 연결 성공! (${(dataTest.elapsedMs / 1000).toFixed(1)}s) — 모델: ${dataTest.modelUsed} · 응답: ${dataTest.responseText}`;
        await fetchStatus();
      } catch (errTest) {
        cliTestResultEl.style.color = "var(--fail)";
        cliTestResultEl.textContent = `❌ CLI 연결 실패: ${errTest.message}`;
      } finally {
        testCliBtn.disabled = false;
        testCliBtn.textContent = "⚡ 연결 테스트";
      }
    });

    refreshModelsBtn?.addEventListener("click", async () => {
      refreshModelsBtn.disabled = true;
      refreshModelsBtn.textContent = "⏳ 조회 중...";
      try {
        const resRef = await fetch("/api/ai-models/refresh", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ scope: "all" }),
        });
        const dataRef = await resRef.json();
        if (!resRef.ok || !dataRef.success) {
          throw new Error(dataRef.error || "모델 목록 새로고침 실패");
        }
        if (dataRef.modelCatalog) {
          modelCatalog = dataRef.modelCatalog;
          latestAiStatusData.modelCatalog = modelCatalog;
          if (catalogMetaEl) {
            catalogMetaEl.textContent = formatCatalogMetaText(modelCatalog);
          }
        }
        if (Array.isArray(dataRef.availableClis)) {
          availableClis = [
            ...dataRef.availableClis.filter((c) => c.installed),
            ...dataRef.availableClis.filter((c) => !c.installed),
          ];
          latestAiStatusData.availableClis = availableClis;
        }
        const curApiVal = getSelectedApiModelValue() || apiProviderConfigs[selectedApiProvider]?.model;
        syncApiModelSelection(selectedApiProvider, curApiVal);
        if (cliModelSelect && cliProviderSelect) {
          cliModelSelect.innerHTML = getModelsHtmlForProvider(cliProviderSelect.value, cliModelSelect.value);
        }
        if (cliFallbackModelSelect && cliFallbackProviderSelect && cliFallbackProviderSelect.value !== "none") {
          cliFallbackModelSelect.innerHTML = getModelsHtmlForProvider(
            cliFallbackProviderSelect.value,
            cliFallbackModelSelect.value
          );
        }
        if (selectedModeInModal === "api" && apiTestResultEl) {
          apiTestResultEl.style.color = "var(--ok)";
          apiTestResultEl.textContent = `🔄 최신 API/CLI 모델 목록을 갱신했습니다 (${modelCatalog?.lastRefreshDateKey || "오늘"}).`;
        } else if (cliTestResultEl) {
          cliTestResultEl.style.color = "var(--ok)";
          cliTestResultEl.textContent = `🔄 최신 API/CLI 모델 목록을 갱신했습니다 (${modelCatalog?.lastRefreshDateKey || "오늘"}).`;
        }
      } catch (errRef) {
        const targetEl = selectedModeInModal === "api" ? apiTestResultEl : cliTestResultEl;
        if (targetEl) {
          targetEl.style.color = "var(--fail)";
          targetEl.textContent = `❌ 모델 목록 조회 실패: ${errRef.message}`;
        }
      } finally {
        refreshModelsBtn.disabled = false;
        refreshModelsBtn.textContent = "🔄 모델 목록 새로고침";
      }
    });

    const close = () => {
      document.removeEventListener("keydown", onKey, true);
      overlay.remove();
    };
    const onKey = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close();
      }
    };
    document.addEventListener("keydown", onKey, true);

    overlay.querySelector("#btn-close-ai-usage")?.addEventListener("click", close);
    overlay.querySelector("#btn-ok-ai-usage")?.addEventListener("click", close);
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) close();
    });

    overlay.querySelector("#btn-reset-ai-usage")?.addEventListener("click", async () => {
      const ok = await showAppConfirm("누적된 AI API 사용량 및 요금 기록을 모두 초기화하시겠습니까?");
      if (!ok) return;
      await fetch("/api/ai-usage/reset", { method: "POST" });
      await openAiUsageModal();
    });
  } catch (err) {
    showAppAlert("AI 사용량 정보를 불러오지 못했습니다: " + err.message);
  }
}

// 5. Scenarios List & Quick Search / Filter
async function fetchScenarios() {
  try {
    const prevSelectedSummary = selectedScenario
      ? allScenariosList.find((x) => x.slug === selectedScenario)
      : null;
    const prevLastMod = prevSelectedSummary?.lastModified || "";
    const prevVideoSize = prevSelectedSummary?.videoSizeBytes || 0;

    const res = await fetch(`/api/scenarios?t=${Date.now()}`, { cache: "no-store" });
    const data = await res.json();
    allScenariosList = data.scenarios || [];

    // Populate Tab 1 Quick Scenario Loader Dropdown (grouped by domain/site)
    if (editorScenarioSelect) {
      const prevVal = editorScenarioSelect.value || currentSlug || "";
      editorScenarioSelect.innerHTML = `<option value="">📂 기존 시나리오 빠른 불러오기 (${allScenariosList.length}개)...</option>`;
      const groupsForSelect = buildDomainSummaryGroups(allScenariosList);
      groupsForSelect.forEach((g) => {
        const optgroup = document.createElement("optgroup");
        const groupLabel =
          g.siteName && g.siteName !== g.domainKey
            ? `🏢 ${g.siteName} (${g.domainKey}) — ${g.items.length}개`
            : `🌐 ${g.domainKey} — ${g.items.length}개`;
        optgroup.label = groupLabel;
        g.items.forEach((s) => {
          const opt = document.createElement("option");
          opt.value = s.slug;
          const shortFlow = s.flowSummary
            ? s.flowSummary.length > 32
              ? s.flowSummary.slice(0, 32) + "…"
              : s.flowSummary
            : `${s.actionsCount}단계`;
          opt.textContent = `${s.slug} — ${shortFlow}`;
          optgroup.appendChild(opt);
        });
        editorScenarioSelect.appendChild(optgroup);
      });
      if (prevVal) editorScenarioSelect.value = prevVal;
    }

    renderScenarioList();
    if (typeof populateInsertSourceSelect === "function") {
      populateInsertSourceSelect();
    }

    // Auto-select most recent scenario or refresh current scenario if its disk file was updated externally
    if (!selectedScenario && allScenariosList.length > 0) {
      selectScenario(allScenariosList[0].slug);
    } else if (selectedScenario) {
      const curSummary = allScenariosList.find((x) => x.slug === selectedScenario);
      const diskChanged =
        curSummary &&
        ((prevLastMod && curSummary.lastModified && curSummary.lastModified !== prevLastMod) ||
          (prevVideoSize && curSummary.videoSizeBytes && curSummary.videoSizeBytes !== prevVideoSize));
      const isEditingCue = Boolean(
        autoTtsInFlight ||
        autoTtsSynthTimer ||
        document.querySelector("#narration-cues-container .cue-text-input:focus, #narration-cues-container .cue-start-input:focus")
      );
      const isEditingBlur = Boolean(
        isBlurEditingBusy() || Date.now() - getLastAutoSaveAt() < 6000
      );
      const recentlyMutatedLocally = Boolean(
        recentLocalMutationAt[selectedScenario] && Date.now() - recentLocalMutationAt[selectedScenario] < 5000
      );
      if (diskChanged && !recentlyMutatedLocally && (!videoPlayer || videoPlayer.paused) && !isEditingCue && !isEditingBlur) {
        delete scenarioDetailsCache[selectedScenario];
        selectScenario(selectedScenario, currentVideoMode);
      }
    }
  } catch (err) {
    console.error("fetchScenarios failed:", err);
  }
}

let scenarioDomainFilter = "all";
const collapsedDomainGroups = new Set(
  (() => {
    try {
      const raw = localStorage.getItem("screen_demo_collapsed_domains");
      return raw ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
  })()
);

function saveCollapsedDomainGroups() {
  try {
    localStorage.setItem("screen_demo_collapsed_domains", JSON.stringify(Array.from(collapsedDomainGroups)));
  } catch { }
}

function buildDomainSummaryGroups(list) {
  const domainMap = new Map();
  (list || []).forEach((s) => {
    const domainKey = String(s.domainKey || "other").trim() || "other";
    let g = domainMap.get(domainKey);
    if (!g) {
      g = {
        domainKey,
        hostKey: s.hostKey || domainKey,
        siteName: s.siteName || domainKey,
        primaryColor: s.primaryColor || "#0068FF",
        logoUrl: s.logoUrl || "",
        items: [],
      };
      domainMap.set(domainKey, g);
    } else {
      if ((!g.siteName || g.siteName === g.domainKey) && s.siteName && s.siteName !== domainKey) {
        g.siteName = s.siteName;
      }
      if (!g.logoUrl && s.logoUrl) {
        g.logoUrl = s.logoUrl;
      }
      if ((!g.primaryColor || g.primaryColor === "#0068FF") && s.primaryColor && s.primaryColor !== "#0068FF") {
        g.primaryColor = s.primaryColor;
      }
    }
    g.items.push(s);
  });
  return Array.from(domainMap.values());
}

function renderScenarioDomainChips() {
  const domainSelect = document.getElementById("scenario-domain-select");
  const chipsContainer = document.getElementById("scenario-domain-chips");
  if (chipsContainer) {
    chipsContainer.classList.add("hidden");
  }
  if (!domainSelect) return;

  const groups = buildDomainSummaryGroups(allScenariosList);
  if (scenarioDomainFilter !== "all" && !groups.some((g) => g.domainKey === scenarioDomainFilter)) {
    scenarioDomainFilter = "all";
  }

  const allOpt = `<option value="all" ${scenarioDomainFilter === "all" ? "selected" : ""}>전체 (${allScenariosList.length})</option>`;
  const groupOpts = groups
    .map((g) => {
      const label = g.siteName && g.siteName !== g.domainKey ? g.siteName : g.domainKey;
      return `<option value="${escapeHtmlAttr(g.domainKey)}" ${scenarioDomainFilter === g.domainKey ? "selected" : ""}>${escapeHtmlAttr(label)} (${g.items.length})</option>`;
    })
    .join("");
  domainSelect.innerHTML = allOpt + groupOpts;
}

function renderScenarioLabelChips() {
  const labelSelect = document.getElementById("scenario-label-select");
  const shelfTabs = document.getElementById("scenario-shelf-tabs");

  const counts = new Map();
  for (const s of allScenariosList) {
    if (!Array.isArray(s.labels)) continue;
    for (const lbl of s.labels) {
      counts.set(lbl, (counts.get(lbl) || 0) + 1);
    }
  }

  if (scenarioLabelFilter !== "all" && !counts.has(scenarioLabelFilter)) {
    scenarioLabelFilter = "all";
  }

  const sortedLabels = Array.from(counts.keys()).sort((a, b) => a.localeCompare(b, "ko"));
  if (labelSelect) {
    const allOpt = `<option value="all" ${scenarioLabelFilter === "all" ? "selected" : ""}>${sortedLabels.length === 0 ? "라벨 (없음)" : "전체 라벨"}</option>`;
    const labelOpts = sortedLabels
      .map((lbl) => {
        const cnt = counts.get(lbl) || 0;
        return `<option value="${escapeHtmlAttr(lbl)}" ${scenarioLabelFilter === lbl ? "selected" : ""}>${escapeHtmlAttr(lbl)} (${cnt})</option>`;
      })
      .join("");
    labelSelect.innerHTML = allOpt + labelOpts;
  }

  if (shelfTabs) {
    if (sortedLabels.length === 0) {
      shelfTabs.classList.add("hidden");
      shelfTabs.innerHTML = "";
    } else {
      shelfTabs.classList.remove("hidden");
      const allTab = `<button type="button" class="scenario-shelf-tab${scenarioLabelFilter === "all" ? " active" : ""}" data-shelf-label="all" style="--tab-accent:var(--accent);">📚 전체 <span class="shelf-tab-count">${allScenariosList.length}</span></button>`;
      const tabsHtml = sortedLabels
        .map((lbl) => {
          const theme = getScenarioLabelTheme(lbl);
          const cnt = counts.get(lbl) || 0;
          const isActive = scenarioLabelFilter === lbl;
          return `<button type="button" class="scenario-shelf-tab${isActive ? " active" : ""}" data-shelf-label="${escapeHtmlAttr(lbl)}" style="--tab-accent:${theme.accent};" title="책꽂이 탭 '${escapeHtmlAttr(lbl)}' 보기">${escapeHtmlAttr(lbl)} <span class="shelf-tab-count">${cnt}</span></button>`;
        })
        .join("");
      shelfTabs.innerHTML = allTab + tabsHtml;
      shelfTabs.querySelectorAll(".scenario-shelf-tab").forEach((tab) => {
        tab.addEventListener("click", () => {
          scenarioLabelFilter = tab.dataset.shelfLabel || "all";
          renderScenarioList();
        });
      });
    }
  }
}

function buildLabelSummaryGroups(list) {
  const shelfMap = new Map();
  const unlabelled = [];

  list.forEach((s) => {
    const labels = Array.isArray(s.labels) ? s.labels : [];
    if (labels.length === 0) {
      unlabelled.push(s);
      return;
    }
    labels.forEach((lbl) => {
      if (scenarioLabelFilter !== "all" && lbl !== scenarioLabelFilter) return;
      let g = shelfMap.get(lbl);
      if (!g) {
        const theme = getScenarioLabelTheme(lbl);
        g = {
          domainKey: `label:${lbl}`,
          siteName: lbl,
          primaryColor: theme.accent,
          logoUrl: "",
          isLabelShelf: true,
          items: [],
        };
        shelfMap.set(lbl, g);
      }
      g.items.push(s);
    });
  });

  const groups = Array.from(shelfMap.values()).sort((a, b) =>
    a.siteName.localeCompare(b.siteName, "ko")
  );
  if (unlabelled.length > 0 && scenarioLabelFilter === "all") {
    groups.push({
      domainKey: "label:__none__",
      siteName: "미분류 (라벨 없음)",
      primaryColor: "#64748b",
      logoUrl: "",
      isLabelShelf: true,
      items: unlabelled,
    });
  }
  return groups;
}

function openScenarioLabelModal(slug) {
  const scenarioItem = allScenariosList.find((s) => s.slug === slug);
  if (!scenarioItem) return;

  const existing = document.querySelector(".fluent-dialog-overlay");
  if (existing) existing.remove();

  const selectedSet = new Set(Array.isArray(scenarioItem.labels) ? scenarioItem.labels : []);
  const allCustomLabels = new Set(SCENARIO_LABEL_PRESETS);
  for (const s of allScenariosList) {
    if (Array.isArray(s.labels)) {
      s.labels.forEach((l) => allCustomLabels.add(l));
    }
  }
  selectedSet.forEach((l) => allCustomLabels.add(l));

  const overlay = document.createElement("div");
  overlay.className = "fluent-dialog-overlay";

  const renderChoicesHtml = () =>
    Array.from(allCustomLabels)
      .map((lbl) => {
        const active = selectedSet.has(lbl);
        return `<button type="button" class="scenario-label-chip${active ? " active" : ""}" data-pick-label="${escapeHtmlAttr(lbl)}" style="height:26px;font-size:11.5px;padding:0 10px;">${active ? "✓ " : ""}${escapeHtmlAttr(lbl)}</button>`;
      })
      .join("");

  overlay.innerHTML = `
    <div class="fluent-dialog-card" style="max-width:480px;width:94vw;" role="dialog" aria-modal="true">
      <div class="fluent-dialog-header" style="padding:14px 20px 10px;">
        <div class="fluent-dialog-icon type-info">${uiIcon("tag")}</div>
        <div class="fluent-dialog-title">시나리오 라벨 설정 — ${escapeHtmlAttr(slug)}</div>
        <button type="button" class="fluent-dialog-close" id="btn-close-label-modal" title="닫기 (Esc)">✕</button>
      </div>
      <div class="fluent-dialog-body" style="white-space:normal;padding:6px 20px 14px;">
        <div style="font-size:12px;color:var(--text-2);margin-bottom:8px;">
          원하는 라벨을 선택하거나 새 라벨을 추가하세요. (여러 개 선택 가능)
        </div>
        <div id="label-modal-choices" style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:12px;">
          ${renderChoicesHtml()}
        </div>
        <div style="display:flex;gap:6px;align-items:center;">
          <input type="text" id="input-new-scenario-label" class="narration-select" style="flex:1;padding:5px 9px;font-size:12px;" maxlength="24" placeholder="새 라벨 이름 입력 (예: 4차시, 배포후보)">
          <button type="button" class="btn btn-sm btn-inspector-subtle" id="btn-add-custom-label" style="white-space:nowrap;">+ 추가</button>
        </div>
      </div>
      <div class="fluent-dialog-footer" style="display:flex;align-items:center;justify-content:space-between;padding:10px 20px;">
        <button type="button" class="btn btn-sm btn-inspector-ghost" id="btn-clear-scenario-labels">모두 해제</button>
        <div style="display:flex;gap:8px;">
          <button type="button" class="btn btn-sm btn-secondary" id="btn-cancel-label-modal">취소</button>
          <button type="button" class="btn btn-sm btn-primary btn-inline-icon" id="btn-save-scenario-labels">${uiIcon("save", "xs")}<span>저장</span></button>
        </div>
      </div>
    </div>
  `;

  document.body.appendChild(overlay);

  const choicesEl = overlay.querySelector("#label-modal-choices");
  const inputEl = overlay.querySelector("#input-new-scenario-label");
  const addBtn = overlay.querySelector("#btn-add-custom-label");
  const clearBtn = overlay.querySelector("#btn-clear-scenario-labels");
  const saveBtn = overlay.querySelector("#btn-save-scenario-labels");

  const bindChoiceClicks = () => {
    choicesEl?.querySelectorAll("[data-pick-label]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const lbl = btn.getAttribute("data-pick-label");
        if (!lbl) return;
        if (selectedSet.has(lbl)) selectedSet.delete(lbl);
        else selectedSet.add(lbl);
        if (choicesEl) {
          choicesEl.innerHTML = renderChoicesHtml();
          bindChoiceClicks();
        }
      });
    });
  };
  bindChoiceClicks();

  const addCustomLabel = () => {
    const val = String(inputEl?.value || "").trim().replace(/\s+/g, " ").slice(0, 24);
    if (!val) return;
    allCustomLabels.add(val);
    selectedSet.add(val);
    if (inputEl) inputEl.value = "";
    if (choicesEl) {
      choicesEl.innerHTML = renderChoicesHtml();
      bindChoiceClicks();
    }
  };

  addBtn?.addEventListener("click", addCustomLabel);
  inputEl?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      addCustomLabel();
    }
  });

  clearBtn?.addEventListener("click", () => {
    selectedSet.clear();
    if (choicesEl) {
      choicesEl.innerHTML = renderChoicesHtml();
      bindChoiceClicks();
    }
  });

  const close = () => {
    document.removeEventListener("keydown", onKey, true);
    overlay.remove();
  };
  const onKey = (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      close();
    }
  };
  document.addEventListener("keydown", onKey, true);

  overlay.querySelector("#btn-close-label-modal")?.addEventListener("click", close);
  overlay.querySelector("#btn-cancel-label-modal")?.addEventListener("click", close);
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) close();
  });

  saveBtn?.addEventListener("click", async () => {
    saveBtn.disabled = true;
    saveBtn.textContent = "⏳ 저장 중...";
    try {
      const res = await fetch(`/api/scenarios/${encodeURIComponent(slug)}/labels`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ labels: Array.from(selectedSet) }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || "라벨 저장 실패");
      }
      scenarioItem.labels = Array.isArray(data.labels) ? data.labels : [];
      close();
      renderScenarioList();
    } catch (err) {
      showAppAlert("라벨 저장 실패: " + err.message);
      saveBtn.disabled = false;
      saveBtn.textContent = "💾 저장";
    }
  });
}

function renderScenarioList() {
  if (!scenarioCardsContainer) return;

  renderScenarioLabelChips();
  renderScenarioDomainChips();

  const query = (scenarioSearchQuery || "").trim().toLowerCase();
  const filtered = allScenariosList.filter((s) => {
    if (scenarioFilterMode === "rendered" && !s.hasRenderedVideo) return false;
    if (scenarioFilterMode === "recorded" && !s.hasVideo) return false;
    if (scenarioFilterMode === "unrecorded" && s.hasVideo) return false;
    if (scenarioFilterMode === "eyedropper" && !s.recordedByEyedropper) return false;
    if (scenarioFilterMode === "outdated" && !s.isOutdatedRender) return false;
    if (
      scenarioLabelFilter !== "all" &&
      !(Array.isArray(s.labels) && s.labels.includes(scenarioLabelFilter))
    ) {
      return false;
    }
    if (scenarioDomainFilter !== "all" && (s.domainKey || "other") !== scenarioDomainFilter) return false;
    if (query) {
      const slugMatch = (s.slug || "").toLowerCase().includes(query);
      const flowMatch = (s.flowSummary || "").toLowerCase().includes(query);
      const siteMatch = (s.siteName || "").toLowerCase().includes(query);
      const domainMatch = (s.domainKey || "").toLowerCase().includes(query);
      const labelMatch =
        Array.isArray(s.labels) && s.labels.some((l) => l.toLowerCase().includes(query));
      return slugMatch || flowMatch || siteMatch || domainMatch || labelMatch;
    }
    return true;
  });

  if (scenarioSortMode === "name") {
    filtered.sort((a, b) => (a.slug || "").localeCompare(b.slug || "", "ko"));
  } else if (scenarioSortMode === "steps") {
    filtered.sort((a, b) => (b.actionsCount || 0) - (a.actionsCount || 0));
  } else {
    filtered.sort((a, b) => (b.lastModified || "").localeCompare(a.lastModified || ""));
  }

  const btnRenderAllOutdated = document.getElementById("btn-render-all-outdated");
  if (btnRenderAllOutdated) {
    const outdatedCount = allScenariosList.filter((s) => s.isOutdatedRender && s.hasVideo && s.hasEditPlan).length;
    btnRenderAllOutdated.classList.toggle("hidden", outdatedCount === 0);
    btnRenderAllOutdated.innerHTML = `<svg class="ui-icon-sm"><use href="#ico-refresh"></use></svg><span>구버전 일괄 재렌더 (${outdatedCount})</span>`;
  }

  if (scenariosCount) {
    scenariosCount.textContent =
      filtered.length === allScenariosList.length
        ? `${allScenariosList.length}개`
        : `${filtered.length} / ${allScenariosList.length}개`;
  }

  scenarioCardsContainer.innerHTML = "";

  if (filtered.length === 0) {
    scenarioCardsContainer.innerHTML = `
      <div class="studio-empty-box" style="margin-top: 12px;">
        조건에 맞는 시나리오가 없습니다.<br>검색어나 필터/도메인 칩을 변경해보세요.
      </div>
    `;
    renderMergeQueueUI();
    return;
  }

  const groupToggleBtn = document.getElementById("btn-toggle-group-mode");
  if (groupToggleBtn) {
    const isLabel = scenarioGroupMode === "label";
    groupToggleBtn.classList.toggle("is-label-mode", isLabel);
    groupToggleBtn.innerHTML = isLabel
      ? '<svg class="ui-icon-sm"><use href="#ico-book"></use></svg>'
      : '<svg class="ui-icon-sm"><use href="#ico-globe"></use></svg>';
    groupToggleBtn.title = isLabel
      ? "현재: 라벨별 책꽂이 보기 (클릭 시 도메인별로 전환)"
      : "현재: 도메인별 보기 (클릭 시 라벨별 책꽂이로 전환)";
  }

  const domainGroups =
    scenarioGroupMode === "label"
      ? buildLabelSummaryGroups(filtered)
      : buildDomainSummaryGroups(filtered);

  domainGroups.forEach((group) => {
    if (scenarioSortMode === "name") {
      group.items.sort((a, b) => (a.slug || "").localeCompare(b.slug || "", "ko"));
    } else if (scenarioSortMode === "steps") {
      group.items.sort((a, b) => (b.actionsCount || 0) - (a.actionsCount || 0));
    } else {
      group.items.sort((a, b) => (b.lastModified || "").localeCompare(a.lastModified || ""));
    }
    const groupEl = document.createElement("div");
    const isCollapsed =
      collapsedDomainGroups.has(group.domainKey) &&
      !query &&
      scenarioDomainFilter === "all" &&
      scenarioLabelFilter === "all";
    groupEl.className = `scenario-domain-group${isCollapsed ? " collapsed" : ""}`;
    groupEl.dataset.domainGroup = group.domainKey;

    const headerEl = document.createElement("div");
    headerEl.className = "scenario-domain-group-header";
    headerEl.title = `클릭하여 '${group.siteName}' 그룹 접기/펼치기`;
    const hostDisplay =
      !group.isLabelShelf && group.domainKey && group.domainKey !== group.siteName ? group.domainKey : "";
    headerEl.innerHTML = `
      <div class="domain-group-left">
        <span class="domain-group-color-bar" style="background:${escapeHtmlAttr(group.primaryColor || "#0068FF")};"></span>
        ${group.isLabelShelf
        ? `<svg class="ui-icon-xs" style="color:var(--text-3);"><use href="#ico-tag"></use></svg>`
        : group.logoUrl
        ? `<img class="domain-group-logo" src="${escapeHtmlAttr(group.logoUrl)}" alt="${escapeHtmlAttr(group.siteName)}" onerror="this.style.display='none'" />`
        : ""
      }
        <span class="domain-group-title">${escapeHtmlAttr(group.siteName)}</span>
        ${hostDisplay ? `<span class="domain-group-host">${escapeHtmlAttr(hostDisplay)}</span>` : ""}
      </div>
      <div class="domain-group-right">
        <span class="domain-group-count">${group.items.length}개</span>
        <span class="domain-group-chevron">▼</span>
      </div>
    `;

    headerEl.addEventListener("click", () => {
      const nowCollapsed = !groupEl.classList.contains("collapsed");
      groupEl.classList.toggle("collapsed", nowCollapsed);
      if (nowCollapsed) {
        collapsedDomainGroups.add(group.domainKey);
      } else {
        collapsedDomainGroups.delete(group.domainKey);
      }
      saveCollapsedDomainGroups();
    });

    const bodyEl = document.createElement("div");
    bodyEl.className = "scenario-domain-group-body";

    group.items.forEach((s) => {
      const item = document.createElement("div");
      item.className = "scenario-item";
      item.dataset.slug = s.slug;
      item.dataset.domainKey = s.domainKey || "other";
      if (selectedScenario === s.slug) item.classList.add("selected");

      const isActivelyRendering =
        activeRenderTask &&
        (activeRenderTask.status === "running" || activeRenderTask.status === "queued") &&
        activeRenderTask.slug === s.slug;
      const isQueuedForRender =
        !isActivelyRendering &&
        Array.isArray(renderQueueList) &&
        renderQueueList.some((q) => q && q.slug === s.slug);

      const statusBadgeHtml = isActivelyRendering
        ? `<span class="status-tag status-tag-rendering" data-render-badge="${escapeHtmlAttr(s.slug)}" title="백그라운드 최종 MP4 렌더링 진행 중 (${activeRenderTask.fps || 30}fps)"><svg class="ui-icon-xs"><use href="#ico-clock"></use></svg><span>렌더링 ${activeRenderTask.progress || 0}%</span></span>`
        : isQueuedForRender
          ? `<span class="status-tag status-tag-queued" data-render-badge="${escapeHtmlAttr(s.slug)}" title="백그라운드 렌더링 대기열 등록됨"><svg class="ui-icon-xs"><use href="#ico-clock"></use></svg><span>대기 중</span></span>`
          : s.hasRenderedVideo
            ? '<span class="status-tag status-tag-rendered" title="줌/커서 합성 최종 MP4 완료"><svg class="ui-icon-xs"><use href="#ico-sparkles"></use></svg><span>최종본</span></span>'
            : s.hasVideo
              ? '<span class="status-tag status-tag-raw" title="원본 브라우저 녹화 완료"><svg class="ui-icon-xs"><use href="#ico-video"></use></svg><span>녹화됨</span></span>'
              : '<span class="status-tag status-tag-empty">녹화 전</span>';

      const mergedBadgeHtml =
        Array.isArray(s.mergedFromSlugs) && s.mergedFromSlugs.length > 0
          ? `<span class="status-tag status-tag-merged" title="병합된 챕터: ${escapeHtmlAttr(s.mergedFromSlugs.join(" + "))}"><svg class="ui-icon-xs"><use href="#ico-link"></use></svg><span>병합본</span></span>`
          : "";

      const queueIdx = videoMergeQueue.indexOf(s.slug);
      if (queueIdx >= 0) item.classList.add("in-merge-queue");
      const mergeBtnHtml =
        s.hasRenderedVideo || s.hasVideo
          ? `<button type="button" class="btn-card-merge ${queueIdx >= 0 ? "in-queue" : ""}" title="${queueIdx >= 0
            ? `현재 합치기 목록 #${queueIdx + 1}번에 담겨 있습니다 (클릭 시 해제)`
            : "이 영상을 통합 목차(Master Contents) 슬라이드가 포함된 합치기 목록에 추가합니다"
          }">${queueIdx >= 0 ? `<svg class="ui-icon-xs"><use href="#ico-check"></use></svg><span>합치기 #${queueIdx + 1}</span>` : '<svg class="ui-icon-xs"><use href="#ico-link"></use></svg><span>합치기</span>'}</button>`
          : "";

      const labelsList = Array.isArray(s.labels) ? s.labels : [];
      if (labelsList.length > 0) {
        const primaryTheme = getScenarioLabelTheme(labelsList[0]);
        item.classList.add("has-spine");
        item.style.setProperty("--spine-color", primaryTheme.accent);
      }

      const cardLabelsHtml = labelsList
        .map((lbl) => {
          const theme = getScenarioLabelTheme(lbl);
          return `<span class="scenario-label-pill" data-card-label="${escapeHtmlAttr(lbl)}" style="${getScenarioLabelStyle(lbl)}" title="클릭하여 '${escapeHtmlAttr(s.slug)}' 라벨 편집"><span class="scenario-label-dot" style="background:${theme.accent};"></span>${escapeHtmlAttr(lbl)}</span>`;
        })
        .join("");

      item.innerHTML = `
        <div class="scenario-item-header">
          <div class="scenario-title-stack">
            <span class="scenario-topic-title" title="${escapeHtmlAttr(s.slug)}">${escapeHtmlAttr(s.slug)}</span>
          </div>
          <div class="scenario-badges-right">
            ${s.locked ? '<span class="status-tag status-tag-lock" title="잠금 보호됨 (덮어쓰기·재녹화·삭제 차단)">🔒 잠금</span>' : ""}
            ${mergedBadgeHtml}
            ${s.isOutdatedRender ? '<span class="status-tag status-tag-warn" title="원본·대본·블러 수정 이후 아직 재렌더링되지 않았습니다"><svg class="ui-icon-xs"><use href="#ico-alert"></use></svg><span>구버전</span></span>' : ""}
            ${s.recordedByEyedropper ? '<span class="status-tag status-tag-eye" title="스포이드 직접 시범 시나리오"><svg class="ui-icon-xs"><use href="#ico-droplet"></use></svg></span>' : ""}
            ${s.hasNarration ? '<span class="status-tag status-tag-tts" title="AI 나레이션 음성 합성됨"><svg class="ui-icon-xs"><use href="#ico-mic"></use></svg></span>' : ""}
            ${statusBadgeHtml}
          </div>
        </div>
        <div class="scenario-flow-summary" title="${escapeHtmlAttr(s.flowSummary || "")}">
          ${escapeHtmlAttr(s.flowSummary || "동작 설명이 등록되지 않은 시나리오입니다.")}
        </div>
        <div class="scenario-card-labels-row">
          ${cardLabelsHtml}
          <button type="button" class="btn-card-label" title="이 시나리오에 라벨을 추가하거나 편집합니다">+ 라벨</button>
        </div>
        <div class="scenario-meta-row">
          <div class="scenario-meta-stats">
            <span><svg class="ui-icon-xs"><use href="#ico-target"></use></svg>${s.actionsCount}</span>
            <span><svg class="ui-icon-xs"><use href="#ico-search"></use></svg>${s.zoomSegmentsCount}</span>
            ${s.durationSec ? `<span><svg class="ui-icon-xs"><use href="#ico-clock"></use></svg>${s.durationSec}s</span>` : ""}
          </div>
          <div class="scenario-card-actions-right">
            ${mergeBtnHtml}
            <button type="button" class="btn-card-lock ${s.locked ? "is-locked" : ""}" title="${s.locked ? "잠금 해제하기" : "시나리오 잠금 보호 (덮어쓰기·삭제 방지)"}">${s.locked ? "🔒" : "🔓"}</button>
            <button type="button" class="btn-card-snapshot" title="자동 백업 스냅샷 보기 및 복원">🕒${s.snapshotCount ? ` ${s.snapshotCount}` : ""}</button>
            <button type="button" class="btn-card-edit" title="브라우징 플랜 편집기(탭 1)에서 이 시나리오 열기"><svg class="ui-icon-xs"><use href="#ico-edit"></use></svg></button>
            <button type="button" class="btn-card-delete" title="이 시나리오와 관련 녹화/렌더링 파일을 모두 삭제합니다"><svg class="ui-icon-xs"><use href="#ico-trash"></use></svg></button>
          </div>
        </div>
      `;

      const labelBtn = item.querySelector(".btn-card-label");
      if (labelBtn) {
        labelBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          openScenarioLabelModal(s.slug);
        });
      }
      item.querySelectorAll(".scenario-label-pill").forEach((pill) => {
        pill.addEventListener("click", (e) => {
          e.stopPropagation();
          openScenarioLabelModal(s.slug);
        });
      });

      const mergeBtn = item.querySelector(".btn-card-merge");
      if (mergeBtn) {
        mergeBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          toggleScenarioInMergeQueue(s.slug);
        });
      }

      const lockBtn = item.querySelector(".btn-card-lock");
      if (lockBtn) {
        lockBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          toggleScenarioLock(s.slug, !s.locked);
        });
      }

      const snapBtn = item.querySelector(".btn-card-snapshot");
      if (snapBtn) {
        snapBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          openSnapshotRestoreModal(s.slug);
        });
      }

      const editBtn = item.querySelector(".btn-card-edit");
      if (editBtn) {
        editBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          loadScenarioIntoEditor(s.slug, true);
        });
      }

      const deleteBtn = item.querySelector(".btn-card-delete");
      if (deleteBtn) {
        deleteBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          handleDeleteScenario(s.slug);
        });
      }

      item.addEventListener("click", () => {
        const isGeneratorActive = document.getElementById("tab-generator")?.classList.contains("active");
        if (isGeneratorActive) {
          selectedScenario = s.slug;
          document.querySelectorAll(".scenario-item").forEach((el) => {
            el.classList.toggle("selected", el.dataset.slug === s.slug);
          });
          loadScenarioIntoEditor(s.slug, false);
        } else {
          selectScenario(s.slug);
        }
      });
      bodyEl.appendChild(item);
    });

    groupEl.appendChild(headerEl);
    groupEl.appendChild(bodyEl);
    scenarioCardsContainer.appendChild(groupEl);
  });

  renderMergeQueueUI();
}

async function handleDeleteScenario(slug) {
  if (!slug) return;
  const summary = allScenariosList.find((x) => x.slug === slug);
  if (summary?.locked) {
    alert(`🔒 '${slug}' 시나리오는 잠금 보호 상태입니다. 먼저 잠금을 해제한 뒤 삭제해주세요.`);
    return;
  }
  const confirmed = await showAppConfirm(
    `⚠️ '${slug}' 시나리오를 정말 삭제하시겠습니까?\n\n브라우징 플랜, 원본 녹화 영상(recording.mp4), AI 나레이션, 최종 렌더링 MP4가 모두 함께 삭제되며 되돌릴 수 없습니다.`
  );
  if (!confirmed) return;

  try {
    // Release Windows file lock if this scenario's video is currently loaded in the player
    if (selectedScenario === slug && typeof releaseVideoFileLock === "function") {
      await releaseVideoFileLock();
    }

    const res = await fetch(`/api/scenarios/${encodeURIComponent(slug)}`, {
      method: "DELETE",
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || "시나리오 삭제 실패");
    }

    delete scenarioDetailsCache[slug];
    const qIdx = videoMergeQueue.indexOf(slug);
    if (qIdx >= 0) {
      videoMergeQueue.splice(qIdx, 1);
    }

    if (currentSlug === slug) {
      currentSlug = "";
      currentPlan = null;
      if (slugInput && slugInput.value === slug) slugInput.value = "";
      if (editorScenarioSelect && editorScenarioSelect.value === slug) editorScenarioSelect.value = "";
      if (planSlugBadge) planSlugBadge.textContent = "시나리오 미선택";
      renderActionCards();
    }

    const wasSelected = selectedScenario === slug;
    if (wasSelected) {
      selectedScenario = null;
    }

    await fetchScenarios();

    if (wasSelected && !selectedScenario && allScenariosList.length === 0) {
      if (playerTitle) playerTitle.textContent = "영상 미리보기";
      if (playerFlowSubtitle) playerFlowSubtitle.textContent = "좌측 라이브러리에서 시나리오를 선택해주세요.";
      if (playerMeta) playerMeta.textContent = "시나리오를 선택해주세요";
      if (playerStatusBadges) playerStatusBadges.innerHTML = "";
      if (videoPlayer) {
        videoPlayer.style.display = "none";
        videoPlayer.src = "";
      }
      if (videoEmpty) videoEmpty.style.display = "flex";
    }
  } catch (err) {
    restoreVideoFileLockIfReleased();
    alert(`❌ 시나리오 삭제 실패: ${err.message}`);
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
}

function toggleScenarioInMergeQueue(slug) {
  if (!slug) return;
  const idx = videoMergeQueue.indexOf(slug);
  if (idx >= 0) {
    videoMergeQueue.splice(idx, 1);
  } else {
    videoMergeQueue.push(slug);
    toggleMergeDrawer(true);
  }
  renderScenarioList();
}

function moveMergeQueueItem(idx, delta) {
  const targetIdx = idx + delta;
  if (idx < 0 || idx >= videoMergeQueue.length || targetIdx < 0 || targetIdx >= videoMergeQueue.length) {
    return;
  }
  const tmp = videoMergeQueue[idx];
  videoMergeQueue[idx] = videoMergeQueue[targetIdx];
  videoMergeQueue[targetIdx] = tmp;
  renderScenarioList();
}

function removeMergeQueueItem(idx) {
  if (idx < 0 || idx >= videoMergeQueue.length) return;
  videoMergeQueue.splice(idx, 1);
  renderScenarioList();
}

function clearMergeQueue() {
  videoMergeQueue = [];
  renderScenarioList();
}

function renderMergeQueueUI() {
  const listEl = document.getElementById("merge-queue-list");
  const summaryEl = document.getElementById("merge-queue-summary");
  const toggleBtn = document.getElementById("btn-toggle-merge-drawer");
  const execBtn = document.getElementById("btn-execute-video-merge");

  let totalDur = 0;
  videoMergeQueue.forEach((slug) => {
    const found = allScenariosList.find((x) => x.slug === slug);
    if (found && found.durationSec) {
      totalDur += Number(found.durationSec || 0);
    }
  });

  if (summaryEl) {
    summaryEl.textContent =
      videoMergeQueue.length > 0
        ? `${videoMergeQueue.length}개 챕터 · 약 ${totalDur.toFixed(1)}초`
        : "0개 선택됨";
  }

  if (toggleBtn) {
    const label = videoMergeQueue.length > 0 ? `합치기 (${videoMergeQueue.length})` : "합치기";
    toggleBtn.innerHTML = `<svg class="ui-icon-sm"><use href="#ico-link"></use></svg><span>${label}</span>`;
  }

  if (execBtn) {
    execBtn.disabled = videoMergeQueue.length < 2;
  }

  if (!listEl) return;
  listEl.innerHTML = "";

  if (videoMergeQueue.length === 0) {
    listEl.innerHTML = `<div class="merge-queue-empty">선택된 영상이 없습니다. 아래 시나리오 카드에서 [합치기]를 눌러 추가하세요.<br/><span style="font-size:11px;opacity:0.8;">병합 시 제일 앞에 [전체 통합 목차 슬라이드 + 전체 오프닝 음성]이 자동 생성됩니다.</span></div>`;
    return;
  }

  videoMergeQueue.forEach((slug, idx) => {
    const found = allScenariosList.find((x) => x.slug === slug);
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
        <button type="button" class="btn-merge-step btn-merge-down" title="아래로 이동" ${idx === videoMergeQueue.length - 1 ? "disabled" : ""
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
  const stopBtn = document.getElementById("btn-stop-video-merge");
  if (stopBtn) stopBtn.disabled = true;
  if (btnStopRenderDock && activeMergeProgressState?.status === "running") {
    btnStopRenderDock.disabled = true;
  }
  try {
    await fetch("/api/video-edit/merge/stop", { method: "POST" });
  } catch (err) {
    console.error("영상 병합 중지 오류:", err);
  } finally {
    if (stopBtn) stopBtn.disabled = false;
    if (btnStopRenderDock) btnStopRenderDock.disabled = false;
  }
}

async function handleExecuteVideoMerge() {
  if (videoMergeQueue.length < 2) {
    alert("합칠 시나리오 영상을 최소 2개 이상 선택해주세요.");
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
        ? "⏳ 단일 통합 슬라이드·음성 생성 및 영상 병합 중..."
        : "⏳ 전체 통합 대목차 슬라이드·음성 생성 및 영상 병합 중...";
  }

  mergeDockDismissed = false;
  lastDockActivityKind = "merge";
  activeMergeProgressState = {
    slug: outputSlug || "merged-demo",
    percent: 3,
    stage: "영상 병합 준비 중...",
    status: "running",
    startTime: Date.now(),
    done: false,
  };
  startStudioInlineProgress("video-merge", "영상 병합 준비 중...");
  updateRenderUI(false);

  try {
    const res = await fetch("/api/video-edit/merge", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        slugs: videoMergeQueue,
        outputSlug: outputSlug || undefined,
        mergeMode,
      }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      if (data.stopped) {
        stopStudioInlineProgress("video-merge", false);
        return;
      }
      throw new Error(data.error || "영상 합치기 실패");
    }

    const mergedSlug = data.outputSlug;
    delete scenarioDetailsCache[mergedSlug];
    await fetchScenarios();
    await selectScenario(mergedSlug, "rendered");
    if (slugInputEl) slugInputEl.value = mergedSlug;
  } catch (err) {
    activeMergeProgressState = {
      ...(activeMergeProgressState || { slug: outputSlug || "merged-demo" }),
      status: "failed",
      error: err.message,
      endTime: Date.now(),
      done: true,
    };
    stopStudioInlineProgress("video-merge", false);
    updateRenderUI(true);
    void showAppAlert(`영상 합치기 오류: ${err.message}`);
  } finally {
    if (execBtn) {
      execBtn.disabled = videoMergeQueue.length < 2;
      execBtn.innerHTML = origBtnHtml || "🔗 순서대로 하나로 합치기";
    }
  }
}

async function loadScenarioIntoEditor(slug, switchToEditorTab = true) {
  if (!slug) return;
  try {
    let details = scenarioDetailsCache[slug];
    if (!details) {
      const res = await fetch(`/api/scenarios/${slug}`);
      if (!res.ok) throw new Error("시나리오 로드 실패");
      details = await res.json();
      scenarioDetailsCache[slug] = details;
      loadBlurRegionsForScenario(slug, details.editPlan?.blurRegions);
    }
    if (details && details.browsePlan) {
      currentPlan = JSON.parse(JSON.stringify(details.browsePlan));
      currentSlug = slug;
      if (slugInput) slugInput.value = slug;
      if (editorScenarioSelect) editorScenarioSelect.value = slug;
      const summaryObj = allScenariosList.find((x) => x.slug === slug);
      const flowText = summaryObj?.flowSummary || "";
      if (planSlugBadge) {
        planSlugBadge.textContent = `${slug}${details.browsePlan.recordedByEyedropper ? " · 스포이드 실측" : ""}`;
      }
      if (explanationText) {
        explanationText.textContent = flowText
          ? `[${slug}] 시나리오를 불러왔습니다. 흐름: ${flowText}`
          : `기존 시나리오 '${slug}' (${details.browsePlan.actions?.length || 0}개 단계)를 불러왔습니다.`;
      }
      renderActionCards();
      syncRecordOptionsUI();
      updateEditorLockButtonUI();
      if (switchToEditorTab) {
        switchTab("tab-generator");
        const editorCardEl = document.querySelector(".editor-card");
        if (editorCardEl) {
          editorCardEl.scrollIntoView({ behavior: "smooth", block: "start" });
        }
      }
    }
  } catch (err) {
    alert(`시나리오 불러오기 실패: ${err.message}`);
  }
}

// 6. Select & View Scenario
async function selectScenario(slug, preferMode = null) {
  if (selectedScenario !== slug) {
    openCueToolsIdx = null;
  }
  selectedScenario = slug;
  studioLoadedSlug = slug;

  document.querySelectorAll(".scenario-item").forEach((el) => {
    const itemSlug = el.dataset.slug || el.querySelector(".scenario-slug")?.textContent;
    el.classList.toggle("selected", itemSlug === slug);
  });

  const playerSlugChip = document.getElementById("player-slug-chip");
  if (playerTitle) {
    playerTitle.textContent = slug;
  }
  if (playerSlugChip) {
    playerSlugChip.classList.add("hidden");
  }
  if (playerMeta) playerMeta.textContent = "상세 정보 불러오는 중...";

  try {
    const res = await fetch(`/api/scenarios/${slug}?t=${Date.now()}`, { cache: "no-store" });
    const details = await res.json();
    scenarioDetailsCache[slug] = details;
    loadBlurRegionsForScenario(slug, details.editPlan?.blurRegions);

    const actions = details.browsePlan?.actions || [];
    const coreActionsCount = actions.filter((a) => a.type !== "wait" && a.type !== "navigate").length;
    const zoomCount = details.editPlan?.segments?.length || 0;
    const fps = details.editPlan?.fps || 60;
    const totalFrames = details.editPlan?.totalDurationFrames || 0;
    const durationSec = totalFrames > 0 ? (totalFrames / fps).toFixed(1) : null;
    const summaryItem = allScenariosList.find((s) => s.slug === slug);

    if (playerTitle) {
      playerTitle.textContent = slug;
    }
    if (playerSlugChip) {
      playerSlugChip.classList.add("hidden");
    }

    // Check Rendered Video Info
    let renderInfo = { exists: false };
    try {
      const renderRes = await fetch(`/api/render/info/${slug}?t=${Date.now()}`, { cache: "no-store" });
      if (renderRes.ok) {
        renderInfo = await renderRes.json();
      }
    } catch { }

    unappliedNarrationState.slug = slug;
    unappliedNarrationState.dirty = false;
    unappliedNarrationState.needsSlideBake = false;
    unappliedNarrationState.reason = "";
    unappliedNarrationState.dismissed = false;
    unappliedNarrationState.renderInfo = renderInfo;

    updateRenderUI();

    // Render Korean Flow Subtitle
    if (playerFlowSubtitle) {
      const flowStr =
        summaryItem?.flowSummary ||
        actions
          .filter((a) => a.type !== "wait" && a.type !== "navigate" && a.description)
          .slice(0, 6)
          .map((a) => a.description)
          .join(" ➔ ");
      playerFlowSubtitle.textContent = flowStr || "등록된 단계별 한글 설명이 없습니다.";
    }

    if (playerMeta) {
      playerMeta.textContent = `전체 액션 ${actions.length}개 (핵심 조작 ${coreActionsCount}개) · 카메라 줌 ${zoomCount}구간${durationSec ? ` · 총 길이 ${durationSec}초` : ""
        }`;
    }

    if (btnDownloadVideo) {
      if (renderInfo.exists) {
        btnDownloadVideo.classList.remove("hidden");
        btnDownloadVideo.href = renderInfo.downloadUrl;
        btnDownloadVideo.download = `${slug}-final.mp4`;
        const sizeMb = ((renderInfo.fileSizeBytes || 0) / (1024 * 1024)).toFixed(1);
        btnDownloadVideo.innerHTML = `${uiIcon("download")}<span>다운로드 <small>(${sizeMb}MB)</small></span>`;
      } else {
        btnDownloadVideo.classList.add("hidden");
      }
    }

    // Determine video playback mode
    const targetMode = preferMode || (renderInfo.exists && currentVideoMode === "rendered" ? "rendered" : "raw");
    setVideoMode(targetMode, details, renderInfo);

    handleClearCutRange(true);
    handleClearInsert();
    populateInsertSourceSelect();
    renderTimelineVisual(details);
    renderMomentsStepList(details);
    renderNarrationStudio(details);
    updateJsonViewer("browse");
  } catch (err) {
    console.error("selectScenario failed:", err);
  }
}

const unappliedNarrationState = {
  slug: "",
  dirty: false,
  needsSlideBake: false,
  reason: "",
  dismissed: false,
  renderInfo: null,
};

async function refreshScenarioRenderInfo(slug = selectedScenario) {
  if (!slug) return null;
  try {
    const renderRes = await fetch(`/api/render/info/${slug}?t=${Date.now()}`, { cache: "no-store" });
    if (renderRes.ok) {
      const info = await renderRes.json();
      if (slug === selectedScenario) {
        unappliedNarrationState.renderInfo = info;
      }
      return info;
    }
  } catch { }
  return null;
}

function markNarrationUnapplied(reason, options = {}) {
  if (!selectedScenario) return;
  unappliedNarrationState.slug = selectedScenario;
  unappliedNarrationState.dirty = true;
  if (options.needsSlideBake) {
    unappliedNarrationState.needsSlideBake = true;
  }
  unappliedNarrationState.reason =
    reason || "대본·오프닝 목차 또는 구간 홀드 변경 사항이 아직 실제 영상 파일에 재합성되지 않았습니다.";
  unappliedNarrationState.dismissed = false;
  updatePlayerStatusAndModeBadges(scenarioDetailsCache[selectedScenario], unappliedNarrationState.renderInfo);
}

async function clearNarrationUnapplied() {
  unappliedNarrationState.dirty = false;
  unappliedNarrationState.needsSlideBake = false;
  unappliedNarrationState.reason = "";
  unappliedNarrationState.dismissed = false;
  const info = await refreshScenarioRenderInfo(selectedScenario);
  updatePlayerStatusAndModeBadges(scenarioDetailsCache[selectedScenario], info);
}

async function handleApplyUnappliedNarration() {
  if (!selectedScenario) return;
  const slug = selectedScenario;
  const applyBtn = document.getElementById("btn-apply-unapplied-narration");
  const prevSec = videoPlayer && Number.isFinite(videoPlayer.currentTime) ? videoPlayer.currentTime : 0;
  const needsSlideBake = Boolean(unappliedNarrationState.needsSlideBake);

  if (applyBtn) {
    applyBtn.disabled = true;
    applyBtn.innerHTML = `${uiIcon("clock")}<span>영상·음성·슬라이드 반영 중...</span>`;
  }
  stopRealtimeHoldAndAudio();
  if (typeof releaseVideoFileLock === "function") {
    await releaseVideoFileLock();
  }

  try {
    const narration = collectNarrationFromUI({ sortByStartTime: true });
    const res = await fetch(`/api/narration/${slug}/save`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        narration,
        synthesize: true,
        bakeSlide: needsSlideBake,
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "반영 실패");

    const details = scenarioDetailsCache[slug];
    if (details) {
      markLocalScenarioMutation(slug);
      if (data.narration) details.narration = data.narration;
      if (data.moments) details.moments = data.moments;
      if (data.editPlan) details.editPlan = data.editPlan;
      syncScenarioTimelineInMemory(details);
      if (typeof loadBlurRegionsForScenario === "function" && !(typeof isBlurEditingBusy === "function" && isBlurEditingBusy())) {
        loadBlurRegionsForScenario(slug, details.editPlan?.blurRegions);
      }
    }

    await clearNarrationUnapplied();
    setVideoMode(currentVideoMode, details, unappliedNarrationState.renderInfo);
    if (videoPlayer && prevSec > 0.5) {
      videoPlayer.addEventListener(
        "loadedmetadata",
        () => {
          videoPlayer.currentTime = Math.min(prevSec, Math.max(0, (videoPlayer.duration || prevSec) - 0.2));
        },
        { once: true }
      );
    }
    renderNarrationStudio(details);
    renderTimelineVisual(details);
    renderMomentsStepList(details);
    updateJsonViewer("narration");
    fetchScenarios();
  } catch (err) {
    alert(`변경 사항 영상 반영 오류: ${err.message}`);
  } finally {
    restoreVideoFileLockIfReleased();
    if (applyBtn) {
      applyBtn.disabled = false;
      applyBtn.innerHTML = `${uiIcon("zap")}<span>지금 영상에 즉시 반영</span>`;
    }
  }
}

function updatePlayerStatusAndModeBadges(details, renderInfo = null) {
  if (!selectedScenario) return;
  const slug = selectedScenario;
  const d = details || scenarioDetailsCache[slug] || {};
  const rInfo = renderInfo || unappliedNarrationState.renderInfo || { exists: Boolean(d.hasRenderedVideo) };
  const narration = d.narration || d.editPlan?.narration || null;
  const cues = Array.isArray(narration?.cues) ? narration.cues : [];
  const hasTts = cues.length > 0;
  const mergedSlugs = Array.isArray(narration?.mergedFromSlugs)
    ? narration.mergedFromSlugs
    : Array.isArray(d.browsePlan?.mergedFromSlugs)
      ? d.browsePlan.mergedFromSlugs
      : [];
  const isMergedScenario = mergedSlugs.length > 0;
  const hasUnsynthesized =
    Boolean(rInfo.hasUnsynthesizedCues) ||
    (hasTts && narration?.enabled !== false && cues.some((c) => !c.audioFile));
  const isDirtyOrOutdated =
    Boolean(unappliedNarrationState.dirty) ||
    hasUnsynthesized ||
    (Boolean(rInfo.isOutdated) && !unappliedNarrationState.dismissed);

  // 1) Top Header Status Badges (#player-status-badges)
  if (playerStatusBadges) {
    const badges = [];
    if (isMergedScenario) {
      badges.push(
        `<span class="status-tag status-tag-merged" title="병합 원본 챕터: ${escapeHtmlAttr(
          mergedSlugs.join(" ➔ ")
        )}"><svg class="ui-icon-xs"><use href="#ico-link"></use></svg><span>${mergedSlugs.length}챕터 병합</span></span>`
      );
    } else if (d.browsePlan?.recordedByEyedropper) {
      badges.push('<span class="status-tag status-tag-eye" title="스포이드 동작 감지로 캡처된 시나리오"><svg class="ui-icon-xs"><use href="#ico-droplet"></use></svg><span>스포이드</span></span>');
    }

    if (rInfo.exists || d.hasRenderedVideo) {
      if (isDirtyOrOutdated) {
        badges.push(
          `<span class="status-tag status-tag-warn" title="${escapeHtmlAttr(
            unappliedNarrationState.reason || rInfo.outdatedReason || "대본·슬라이드 수정 사항 재합성 필요"
          )}"><svg class="ui-icon-xs"><use href="#ico-alert"></use></svg><span>MP4 재합성 필요</span></span>`
        );
      } else {
        badges.push(
          '<span class="status-tag status-tag-rendered" title="최신 대본·슬라이드·줌·커서가 최종 MP4에 모두 반영되어 있습니다"><svg class="ui-icon-xs"><use href="#ico-sparkles"></use></svg><span>최신 MP4</span></span>'
        );
      }
    } else if (d.hasVideo) {
      badges.push('<span class="status-tag status-tag-raw"><svg class="ui-icon-xs"><use href="#ico-video"></use></svg><span>원본 녹화본</span></span>');
    } else {
      badges.push('<span class="status-tag status-tag-empty">녹화 전</span>');
    }

    if (hasTts) {
      if (unappliedNarrationState.dirty || hasUnsynthesized) {
        badges.push(
          `<span class="status-tag status-tag-warn" title="수정된 대본 또는 미합성 음성이 있습니다"><svg class="ui-icon-xs"><use href="#ico-mic"></use></svg><span>대본 수정됨(${cues.length})</span></span>`
        );
      } else {
        badges.push(`<span class="status-tag status-tag-tts" title="AI 나레이션 대본 및 TTS 음성 (${cues.length}구간)"><svg class="ui-icon-xs"><use href="#ico-mic"></use></svg><span>대본 ${cues.length}구간</span></span>`);
      }
    }

    if (
      activeRenderTask &&
      (activeRenderTask.status === "running" || activeRenderTask.status === "queued") &&
      activeRenderTask.slug === slug
    ) {
      badges.push(
        `<span class="status-tag status-tag-rendering" id="player-live-render-badge">⏳ 렌더링 ${activeRenderTask.progress || 0
        }% (${activeRenderTask.fps || 30}fps)</span>`
      );
    } else if (Array.isArray(renderQueueList) && renderQueueList.some((q) => q && q.slug === slug)) {
      badges.push('<span class="status-tag status-tag-queued" id="player-live-render-badge">🕒 렌더링 대기 중</span>');
    }
    playerStatusBadges.innerHTML = badges.join("");
  }

  // 2) Mode Switch Button Labels & Player Right Badge (#video-mode-badge)
  if (btnModeRaw) {
    btnModeRaw.textContent = isMergedScenario
      ? "📹 병합 마스터 원본"
      : hasTts && narration?.enabled !== false
        ? "📹 원본 녹화본 (실시간 TTS·홀드)"
        : "📹 원본 브라우저 녹화본";
  }
  if (btnModeRendered) {
    btnModeRendered.textContent = isMergedScenario
      ? "✨ 챕터 병합 최종본"
      : rInfo.exists || d.hasRenderedVideo
        ? "✨ 줌/커서 합성 최종본"
        : "✨ 줌/커서 합성 최종본 (미생성)";
  }

  if (videoModeBadge) {
    videoModeBadge.classList.remove("mode-badge-rendered", "mode-badge-sim", "mode-badge-merged", "mode-badge-warn");
    if (currentVideoMode === "rendered") {
      const hasRendered = rInfo ? rInfo.exists : d.hasRenderedVideo || false;
      if (!hasRendered) {
        videoModeBadge.textContent = "⚠️ 최종 렌더링 파일 없음 (렌더링 필요)";
        videoModeBadge.classList.add("mode-badge-warn");
      } else if (isDirtyOrOutdated) {
        videoModeBadge.textContent = "⚠️ 최종본 재생 중 (미반영 대본·편집 있음)";
        videoModeBadge.classList.add("mode-badge-warn");
      } else if (isMergedScenario) {
        videoModeBadge.textContent = `🔗 ${mergedSlugs.length}개 챕터 병합 최종본 재생 중`;
        videoModeBadge.classList.add("mode-badge-merged");
      } else {
        videoModeBadge.textContent = "✨ 줌·커서·TTS 합성 최종본 재생 중";
        videoModeBadge.classList.add("mode-badge-rendered");
      }
    } else {
      if (!d.hasVideo) {
        videoModeBadge.textContent = "녹화 비디오 없음";
      } else if (isMergedScenario) {
        videoModeBadge.textContent = `🔗 ${mergedSlugs.length}개 챕터 병합 마스터 재생 중`;
        videoModeBadge.classList.add("mode-badge-merged");
      } else if (hasTts && narration?.enabled !== false) {
        videoModeBadge.textContent = "📹 원본 녹화본 + 🎙️실시간 TTS·홀드 시뮬레이션";
        videoModeBadge.classList.add("mode-badge-sim");
      } else {
        videoModeBadge.textContent = "📹 원본 브라우저 녹화본 재생 중";
      }
    }
  }

  // 3) Unapplied Narration / Outdated MP4 Banner (#narration-unapplied-banner)
  const bannerEl = document.getElementById("narration-unapplied-banner");
  if (bannerEl) {
    if (!isDirtyOrOutdated || unappliedNarrationState.dismissed) {
      bannerEl.classList.add("hidden");
      bannerEl.innerHTML = "";
    } else {
      const bannerReason =
        unappliedNarrationState.reason ||
        (hasUnsynthesized
          ? "아직 음성(TTS)이 합성되지 않은 대본 구간이 있습니다."
          : rInfo.outdatedReason || "대본·슬라이드 수정 사항이 아직 최종 영상에 반영되지 않았습니다.");
      bannerEl.classList.remove("hidden");
      bannerEl.innerHTML = `
        <div class="unapplied-banner-left">
          <span class="unapplied-banner-icon">⚠️</span>
          <span class="unapplied-banner-text" id="narration-unapplied-text">${escapeHtmlAttr(bannerReason)}</span>
          <span class="unapplied-banner-sub">원본·최종 영상 파일에 변경 사항을 즉시 동기화할 수 있습니다.</span>
        </div>
        <div class="unapplied-banner-actions">
          <button type="button" class="btn btn-sm btn-primary" id="btn-apply-unapplied-narration" style="padding:4px 11px;font-size:11.5px;font-weight:700;">
            ⚡ 지금 영상에 즉시 반영 (TTS·슬라이드 재합성)
          </button>
          <button type="button" class="btn btn-sm btn-outline" id="btn-dismiss-unapplied-banner" title="이 알림 닫기" style="padding:4px 8px;font-size:11px;">
            ✕ 닫기
          </button>
        </div>
      `;
      const applyBtn = bannerEl.querySelector("#btn-apply-unapplied-narration");
      if (applyBtn) {
        applyBtn.addEventListener("click", handleApplyUnappliedNarration);
      }
      const dismissBtn = bannerEl.querySelector("#btn-dismiss-unapplied-banner");
      if (dismissBtn) {
        dismissBtn.addEventListener("click", () => {
          unappliedNarrationState.dismissed = true;
          updatePlayerStatusAndModeBadges(d, rInfo);
        });
      }
    }
  }
}

async function releaseVideoFileLock() {
  if (!videoPlayer) return;
  try {
    if (!videoPlayer.paused) {
      videoPlayer.pause();
    }
    const prevSrc = videoPlayer.getAttribute("src") || "";
    if (prevSrc) {
      videoPlayer.dataset.prevVideoSrc = prevSrc;
      videoPlayer.removeAttribute("src");
      videoPlayer.load();
      videoPlayer.dataset.fileLockReleased = "1";
      await new Promise((r) => setTimeout(r, 80));
    }
  } catch {}
}

function restoreVideoFileLockIfReleased() {
  if (!videoPlayer || videoPlayer.dataset.fileLockReleased !== "1") return;
  const prevSrc = videoPlayer.dataset.prevVideoSrc || "";
  delete videoPlayer.dataset.fileLockReleased;
  delete videoPlayer.dataset.prevVideoSrc;
  if (prevSrc) {
    videoPlayer.src = prevSrc;
    videoPlayer.load();
  }
}
window.releaseVideoFileLock = releaseVideoFileLock;
window.restoreVideoFileLockIfReleased = restoreVideoFileLockIfReleased;

function setVideoMode(mode, details = null, renderInfo = null) {
  if (!selectedScenario) return;
  const slug = selectedScenario;
  const d = details || scenarioDetailsCache[slug] || {};
  const rInfo = renderInfo || unappliedNarrationState.renderInfo || null;
  if (videoPlayer) {
    delete videoPlayer.dataset.fileLockReleased;
    delete videoPlayer.dataset.prevVideoSrc;
  }

  currentVideoMode = mode;

  if (btnModeRaw) btnModeRaw.classList.toggle("active", mode === "raw");
  if (btnModeRendered) btnModeRendered.classList.toggle("active", mode === "rendered");

  updatePlayerStatusAndModeBadges(d, rInfo);

  if (mode === "rendered") {
    const hasRendered = rInfo ? rInfo.exists : d.hasRenderedVideo || false;
    if (!hasRendered) {
      videoPlayer.style.display = "none";
      videoEmpty.style.display = "flex";
      videoEmpty.querySelector("p").textContent = "최종 렌더링(합성)된 MP4 비디오가 없습니다.";
      videoEmpty.querySelector("span").textContent = "[🎞️ 최종 MP4 렌더링] 버튼을 눌러 비디오를 추출하세요.";
      return;
    }

    videoEmpty.style.display = "none";
    videoPlayer.style.display = "block";
    videoPlayer.src = `/api/rendered-video/${slug}?t=${Date.now()}`;
  } else {
    if (d.hasVideo) {
      videoEmpty.style.display = "none";
      videoPlayer.style.display = "block";
      videoPlayer.src = `${d.videoUrl || `/api/video/${slug}`}?t=${Date.now()}`;
    } else {
      videoEmpty.style.display = "flex";
      videoPlayer.style.display = "none";
      videoPlayer.src = "";
    }
  }
  stopRealtimeHoldAndAudio();
  if (videoSpeedSelect && videoPlayer) {
    videoPlayer.playbackRate = parseFloat(videoSpeedSelect.value) || 1.0;
  }
}

// 6.8 Real-Time Segment Stretch/Shrink & 100% Sync Engine (Browser Memory + Live Preview)
const realtimeHoldState = {
  active: false,
  isProgrammaticPause: false,
  isProgrammaticResume: false,
  isProgrammaticSeek: false,
  regionIdx: -1,
  completedRegions: new Set(),
  playedCueIds: new Set(),
  compStartMs: 0,
  holdDurationMs: 0,
  videoEndFrame: 0,
  startWallMs: 0,
  lastHoldWallMs: 0,
  elapsedHoldMs: 0,
  rafId: null,
  lastPlayedCueId: null,
};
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

function stopRealtimeHoldAndAudio(preserveCompletedProgress = false) {
  realtimeHoldState.active = false;
  realtimeHoldState.isProgrammaticPause = false;
  realtimeHoldState.isProgrammaticResume = false;
  realtimeHoldState.regionIdx = -1;
  if (!preserveCompletedProgress) {
    realtimeHoldState.completedRegions.clear();
    realtimeHoldState.playedCueIds.clear();
  } else if (realtimeHoldState.lastPlayedCueId !== null) {
    realtimeHoldState.playedCueIds.delete(realtimeHoldState.lastPlayedCueId);
  }
  realtimeHoldState.lastPlayedCueId = null;
  if (activePreviewAudio) {
    try {
      activePreviewAudio.pause();
    } catch { }
    activePreviewAudio = null;
  }
  const badgeEl = document.getElementById("live-timewarp-badge");
  if (badgeEl) badgeEl.classList.add("hidden");
  const subEl = document.getElementById("live-subtitle-overlay");
  if (subEl) subEl.classList.add("hidden");
}

function syncCompletedHoldRegionsForSeek(rawTimeSec, compTimeMs = null) {
  realtimeHoldState.completedRegions.clear();
  realtimeHoldState.playedCueIds.clear();
  realtimeHoldState.lastPlayedCueId = null;

  const details = scenarioDetailsCache[selectedScenario];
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
            realtimeHoldState.completedRegions.add(idx);
          }
        } else {
          if (rawFrame > 15 && r.videoStartFrame < rawFrame - 2) {
            realtimeHoldState.completedRegions.add(idx);
          }
        }
      }
    });
  }

  const cues = narration?.cues || [];
  cues.forEach((c) => {
    if ((c.endMs || 0) <= effectiveCompMs + 180) {
      realtimeHoldState.playedCueIds.add(c.id);
    }
  });
}

function computeTimeRegionsAndSyncCuesJS(cues, rawTotalMs, fps, momentsList = [], bakedIntroDurationMs = 0) {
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

    // 이미 오프닝 슬라이드가 합성된 영상(bakedIntroDurationMs > 0)의 첫 번째 구간(i === 0 또는 앞단 통합 슬라이드)은
    // 슬라이드 길이가 이미 음성 길이에 맞춰 생성되었으므로 절대로 추가 홀드(⏸ 구간 늘리기)를 발생시키지 않습니다.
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
        : videoPlayer && videoPlayer.duration
          ? Math.round(videoPlayer.duration * 1000)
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

function videoTimeMsToCompTimeMs(rawTimeMs, editPlan, completedRegions = null) {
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

function compTimeMsToVideoTimeMs(compTimeMs, editPlan) {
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

function saveNarrationTimingQuick() {
  if (!selectedScenario) return;
  if (quickSaveTimer) clearTimeout(quickSaveTimer);
  quickSaveTimer = setTimeout(async () => {
    const details = scenarioDetailsCache[selectedScenario];
    const narration = details?.narration;
    if (!narration) return;
    try {
      const res = await fetch(`/api/narration/${selectedScenario}/save`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ narration, synthesize: false, skipFastSync: true, silentProgress: true }),
      });
      if (res.ok) {
        const data = await res.json();
        if (data.narration && details) {
          details.narration = data.narration;
          if (data.editPlan) details.editPlan = data.editPlan;
          else syncScenarioTimelineInMemory(details);
        }
      }
    } catch (e) {
      console.warn("Quick timing save failed:", e);
    }
  }, 220);
}

async function runAutoSynthesizeAndFitNow(targetRowIdx = null) {
  if (!selectedScenario) return;
  if (autoTtsInFlight) {
    autoTtsQueued = true;
    return;
  }
  autoTtsInFlight = true;
  if (autoTtsSynthTimer) {
    clearTimeout(autoTtsSynthTimer);
    autoTtsSynthTimer = null;
  }

  const slug = selectedScenario;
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
      const details = scenarioDetailsCache[slug];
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
        syncScenarioTimelineInMemory(details);
        if (typeof loadBlurRegionsForScenario === "function" && !(typeof isBlurEditingBusy === "function" && isBlurEditingBusy())) {
          loadBlurRegionsForScenario(slug, details.editPlan?.blurRegions);
        }

        const activeEl = document.activeElement;
        const isTypingInCue =
          activeEl && container && container.contains(activeEl) && (activeEl.tagName === "INPUT" || activeEl.tagName === "TEXTAREA");

        const isMerged = Array.isArray(data.narration?.mergedFromSlugs) && data.narration.mergedFromSlugs.length > 0;
        if (prevBakedSig && data.narration._bakedSlideSig && prevBakedSig !== data.narration._bakedSlideSig && currentVideoMode === "raw") {
          const prevSec = videoPlayer && Number.isFinite(videoPlayer.currentTime) ? videoPlayer.currentTime : 0;
          setVideoMode("raw", details);
          if (videoPlayer && prevSec > 0.5) {
            videoPlayer.addEventListener(
              "loadedmetadata",
              () => {
                videoPlayer.currentTime = Math.min(prevSec, Math.max(0, (videoPlayer.duration || prevSec) - 0.2));
              },
              { once: true }
            );
          }
        } else if (!isTypingInCue && data.renderedVideoUpdated && (currentVideoMode === "rendered" || isMerged)) {
          const prevSec = videoPlayer && Number.isFinite(videoPlayer.currentTime) ? videoPlayer.currentTime : 0;
          setVideoMode(currentVideoMode, details);
          if (videoPlayer && prevSec > 0.5) {
            videoPlayer.addEventListener(
              "loadedmetadata",
              () => {
                videoPlayer.currentTime = Math.min(prevSec, Math.max(0, (videoPlayer.duration || prevSec) - 0.2));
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
                  if (activePreviewAudio) {
                    activePreviewAudio.pause();
                    activePreviewAudio = null;
                  }
                  const url = `/api/narration/audio/${selectedScenario}/${af}?t=${Date.now()}`;
                  activePreviewAudio = new Audio(url);
                  activePreviewAudio.play().catch((err) => console.warn("오디오 재생 실패:", err));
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
        await clearNarrationUnapplied();
        renderTimelineVisual(details);
        renderMomentsStepList(details);
        updateJsonViewer("narration");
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

// 6.9 Direct Video Cut (Trim) Editor & Undo/Restore
let cutPreviewStopRawSec = null;
let timelineDragCutState = null;
let isCutEditorOpen = false;
let cutQueueRanges = [];

function switchStudioSubtab(targetId) {
  if (!targetId) return;
  studioSubtabBtns.forEach((b) =>
    b.classList.toggle("active", b.getAttribute("data-subtab") === targetId)
  );
  studioSubtabPanes.forEach((p) => p.classList.toggle("active", p.id === targetId));

  isCutEditorOpen = targetId === "subtab-cut";
  const btnCut = document.getElementById("btn-toggle-cut-editor");
  if (btnCut) btnCut.classList.toggle("active", isCutEditorOpen);

  const btnBlur = document.getElementById("btn-toggle-blur-editor");
  if (btnBlur) btnBlur.classList.toggle("active", targetId === "subtab-blur");

  if (typeof window.onStudioSubtabChanged === "function") {
    window.onStudioSubtabChanged(targetId);
  }
}
window.switchStudioSubtab = switchStudioSubtab;

function toggleCutEditorBar(forceOpen = null) {
  const cutPane = document.getElementById("subtab-cut");
  const currentlyOpen = Boolean(cutPane && cutPane.classList.contains("active"));
  const wantOpen = forceOpen !== null ? Boolean(forceOpen) : !currentlyOpen;
  if (wantOpen) {
    switchStudioSubtab("subtab-cut");
  } else if (currentlyOpen) {
    switchStudioSubtab("subtab-narration");
  }
}
window.toggleCutEditorBar = toggleCutEditorBar;

function updateCutSelectionUI() {
  const cutInInput = document.getElementById("cut-in-input");
  const cutOutInput = document.getElementById("cut-out-input");
  const cutDurationBadge = document.getElementById("cut-duration-badge");
  const cutSelEl = document.getElementById("timeline-cut-selection");
  const btnUndo = document.getElementById("btn-undo-video-cut");
  const btnRestoreOrig = document.getElementById("btn-restore-orig-video");

  const details = scenarioDetailsCache[selectedScenario];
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
  if (typeof renderAppliedVideoEditsUI === "function") {
    renderAppliedVideoEditsUI(editStatus);
  }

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
  if (!isCutEditorOpen) {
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
      : (videoPlayer?.duration || Math.max(outSec, 10)) * 1000;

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

  const details = scenarioDetailsCache[selectedScenario];
  const editPlan = details?.editPlan;
  const fps = Number(editPlan?.fps || 60);
  const totalCompMs =
    editPlan?.totalDurationFrames > 0
      ? (editPlan.totalDurationFrames / fps) * 1000
      : (videoPlayer?.duration || 10) * 1000;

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
  if (!selectedScenario) return;
  const cutInInput = document.getElementById("cut-in-input");
  const cutOutInput = document.getElementById("cut-out-input");
  const inSec = parseFloat(cutInInput?.value || "");
  const outSec = parseFloat(cutOutInput?.value || "");

  if (!Number.isFinite(inSec) || !Number.isFinite(outSec) || outSec <= inSec + 0.19) {
    alert("목록에 담을 시작(초)과 끝(초) 구간을 최소 0.2초 이상으로 먼저 지정해주세요.");
    return;
  }

  const curDetails = scenarioDetailsCache[selectedScenario];
  const bakedIntroMs = curDetails?.narration?.introBakedIntoVideo
    ? Number(curDetails?.narration?.bakedIntroDurationMs || 0)
    : 0;
  if (bakedIntroMs > 500 && inSec < bakedIntroMs / 1000 - 0.15) {
    const introEndStr = (bakedIntroMs / 1000).toFixed(1);
    alert(`오프닝 소개 슬라이드 구간(0.0s ~ ${introEndStr}s)은 [오프닝 목차 표시] 설정 또는 오프닝 대본 수정으로 조절해주세요.`);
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

function getCurrentRawVideoTimeSec() {
  if (!videoPlayer) return 0;
  const curSec = videoPlayer.currentTime || 0;
  if (currentVideoMode === "rendered") {
    const details = scenarioDetailsCache[selectedScenario];
    const nar = details?.narration || details?.editPlan?.narration;
    const isMerged =
      (Array.isArray(nar?.mergedFromSlugs) && nar.mergedFromSlugs.length > 0) ||
      (Array.isArray(details?.browsePlan?.mergedFromSlugs) && details.browsePlan.mergedFromSlugs.length > 0);
    if (!isMerged) {
      const rawMs = compTimeMsToVideoTimeMs(curSec * 1000, details?.editPlan);
      return Number((rawMs / 1000).toFixed(2));
    }
  }
  return Number(curSec.toFixed(2));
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

  const details = scenarioDetailsCache[selectedScenario];
  const editPlan = details?.editPlan;
  const fps = Number(editPlan?.fps || 60);
  const totalCompMs =
    editPlan?.totalDurationFrames > 0
      ? (editPlan.totalDurationFrames / fps) * 1000
      : (videoPlayer?.duration || Math.max(atSec, 10)) * 1000;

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
  const curRawSec = getCurrentRawVideoTimeSec();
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
  const details = scenarioDetailsCache[slug];
  if (details) {
    if (data.moments) details.moments = data.moments;
    if (data.editPlan) details.editPlan = data.editPlan;
    if (data.narration) details.narration = data.narration;
    if (data.editStatus) details.videoEditStatus = data.editStatus;
    if (typeof data.renderedVideoUpdated === "boolean") {
      details.hasRenderedVideo = data.renderedVideoUpdated;
    }
    syncScenarioTimelineInMemory(details);
    if (typeof loadBlurRegionsForScenario === "function") {
      loadBlurRegionsForScenario(slug, details.editPlan?.blurRegions);
    }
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
    unappliedNarrationState.renderInfo = { exists: false };
    if (btnDownloadVideo) btnDownloadVideo.classList.add("hidden");
    updateRenderUI();
  }
  setVideoMode(keepRenderedMode ? "rendered" : "raw", details);

  if (videoPlayer && Number.isFinite(resumeRawSec)) {
    let targetSec = Math.max(0, resumeRawSec);
    if (keepRenderedMode && details?.editPlan?.timeRegions?.length) {
      targetSec = videoTimeMsToCompTimeMs(targetSec * 1000, details.editPlan) / 1000;
    }
    videoPlayer.addEventListener(
      "loadedmetadata",
      () => {
        realtimeHoldState.isProgrammaticSeek = true;
        videoPlayer.currentTime = Math.min(videoPlayer.duration || targetSec, targetSec);
        updateVideoPlaybackSync();
      },
      { once: true }
    );
  }
  return details;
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
  const candidates = (allScenariosList || []).filter((s) => s.hasVideo && s.slug !== selectedScenario);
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
  const curRawSec = getCurrentRawVideoTimeSec();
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
  if (!selectedScenario) return;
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
    alert("끼워넣을 다른 녹화 시나리오를 먼저 선택해주세요.");
    return;
  }

  let atSec = parseFloat(atInput?.value || "");
  if (!Number.isFinite(atSec) || atSec < 0) {
    atSec = getCurrentRawVideoTimeSec();
    if (atInput) atInput.value = atSec.toFixed(2);
  }

  const slug = selectedScenario;
  const curDetails = scenarioDetailsCache[slug];
  const bakedIntroMs = curDetails?.narration?.introBakedIntoVideo
    ? Number(curDetails?.narration?.bakedIntroDurationMs || 0)
    : 0;
  if (bakedIntroMs > 500 && atSec < bakedIntroMs / 1000 - 0.15) {
    const introEndStr = (bakedIntroMs / 1000).toFixed(1);
    alert(`오프닝 소개 슬라이드 구간(0.0s ~ ${introEndStr}s) 안에는 다른 녹화를 끼워넣을 수 없습니다.\n(${introEndStr}s 이후 본문 지점을 지정해주세요)`);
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
    alert("삽입할 소스 구간은 최소 0.2초 이상이어야 합니다.");
    return;
  }

  const wasRenderedMode = currentVideoMode === "rendered";
  const origBtnHtml = btnInsert ? btnInsert.innerHTML : "";
  if (btnInsert) {
    btnInsert.disabled = true;
    btnInsert.textContent = "⏳ 녹화 끼워넣는 중...";
  }
  startStudioInlineProgress("video-insert", `1/4 '${sourceSlug}' 클립 삽입 준비 중...`);
  stopRealtimeHoldAndAudio();
  await releaseVideoFileLock();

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
    renderTimelineVisual(details);
    renderMomentsStepList(details);
    renderNarrationStudio(details);
    updateJsonViewer("edit");
    fetchScenarios();
    if (data.renderInvalidateReason) {
      alert(`'${sourceSlug}' 녹화 구간이 끼워넣어졌습니다.\n\n⚠️ ${data.renderInvalidateReason}`);
    }
  } catch (err) {
    restoreVideoFileLockIfReleased();
    alert(`녹화 구간 끼워넣기 실패: ${err.message}`);
  } finally {
    restoreVideoFileLockIfReleased();
    stopStudioInlineProgress("video-insert", insertSucceeded);
    if (btnInsert) {
      btnInsert.disabled = false;
      btnInsert.innerHTML = origBtnHtml;
    }
  }
}

async function handleApplyVideoExtend() {
  if (!selectedScenario) return;
  const atInput = document.getElementById("extend-at-input");
  const durInput = document.getElementById("extend-duration-input");
  const btnExtend = document.getElementById("btn-apply-video-extend");

  let atSec = parseFloat(atInput?.value || "");
  if (!Number.isFinite(atSec) || atSec < 0) {
    atSec = getCurrentRawVideoTimeSec();
    if (atInput) atInput.value = atSec.toFixed(2);
  }
  const extendSec = parseFloat(durInput?.value || "");
  if (!Number.isFinite(extendSec) || extendSec < 0.2 || extendSec > 30) {
    alert("늘릴 정지 시간(초)을 0.2초 이상 30.0초 이하로 입력해주세요.");
    return;
  }

  const slug = selectedScenario;
  const curDetails = scenarioDetailsCache[slug];
  const bakedIntroMs = curDetails?.narration?.introBakedIntoVideo
    ? Number(curDetails?.narration?.bakedIntroDurationMs || 0)
    : 0;
  if (bakedIntroMs > 500 && atSec < bakedIntroMs / 1000 - 0.15) {
    const introEndStr = (bakedIntroMs / 1000).toFixed(1);
    alert(`오프닝 소개 슬라이드 구간(0.0s ~ ${introEndStr}s) 안에는 정지 프레임을 삽입할 수 없습니다.\n(${introEndStr}s 이후 본문 지점을 지정해주세요)`);
    return;
  }
  const wasRenderedMode = currentVideoMode === "rendered";
  const fastSyncRendered = Boolean(document.getElementById("video-edit-fast-sync-toggle")?.checked ?? true);
  const origBtnHtml = btnExtend ? btnExtend.innerHTML : "";
  if (btnExtend) {
    btnExtend.disabled = true;
    btnExtend.textContent = "⏳ 구간 늘리는 중...";
  }
  startStudioInlineProgress("video-extend", `1/4 정지 프레임 +${extendSec.toFixed(1)}s 준비 중...`);
  stopRealtimeHoldAndAudio();
  await releaseVideoFileLock();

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
    renderTimelineVisual(details);
    renderMomentsStepList(details);
    renderNarrationStudio(details);
    updateJsonViewer("edit");
    fetchScenarios();
  } catch (err) {
    restoreVideoFileLockIfReleased();
    alert(`구간 늘리기 실패: ${err.message}`);
  } finally {
    restoreVideoFileLockIfReleased();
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
  const curRawSec = getCurrentRawVideoTimeSec();
  cutInInput.value = curRawSec.toFixed(2);
  const outVal = parseFloat(cutOutInput?.value || "");
  if (!Number.isFinite(outVal) || outVal <= curRawSec) {
    const ep = scenarioDetailsCache[selectedScenario]?.editPlan;
    const rawMaxDur =
      ep?.rawDurationFrames > 0 ? ep.rawDurationFrames / Number(ep.fps || 60) : videoPlayer?.duration || curRawSec + 3.0;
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
  const curRawSec = getCurrentRawVideoTimeSec();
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
  cutPreviewStopRawSec = null;
  if (clearQueue) {
    cutQueueRanges = [];
  }
  updateCutSelectionUI();
}

function handlePreviewCutRange() {
  if (!videoPlayer || !videoPlayer.duration) return;
  const cutInInput = document.getElementById("cut-in-input");
  const cutOutInput = document.getElementById("cut-out-input");
  const inSec = parseFloat(cutInInput?.value || "");
  const outSec = parseFloat(cutOutInput?.value || "");
  if (!Number.isFinite(inSec) || !Number.isFinite(outSec) || outSec <= inSec + 0.1) {
    alert("먼저 잘라낼 시작(초)과 끝(초) 지점을 지정해주세요.");
    return;
  }
  const seekToPreviewStart = () => {
    stopRealtimeHoldAndAudio();
    syncCompletedHoldRegionsForSeek(inSec, null);
    cutPreviewStopRawSec = outSec;
    realtimeHoldState.isProgrammaticSeek = true;
    videoPlayer.currentTime = Math.max(0, inSec);
    realtimeHoldState.isProgrammaticResume = true;
    videoPlayer.play().catch(() => {
      realtimeHoldState.isProgrammaticResume = false;
    });
  };
  if (currentVideoMode !== "raw") {
    setVideoMode("raw");
    videoPlayer.addEventListener("loadedmetadata", seekToPreviewStart, { once: true });
    return;
  }
  seekToPreviewStart();
}

const studioInlineProgressTimers = {};
const studioInlineProgressStartedAt = {};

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
  if (!selectedScenario) return;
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
    alert("잘라낼 시작(초)과 끝(초) 구간을 최소 0.2초 이상으로 지정하거나 삭제 목록에 담아주세요.\n(영상을 재생하며 [시작점 현위치] / [끝점 현위치] 버튼 또는 Shift+드래그 후 [+ 목록 담기]로 여러 구간을 담을 수 있습니다)");
    return;
  }

  const slug = selectedScenario;
  const curDetails = scenarioDetailsCache[slug];
  const bakedIntroMs = curDetails?.narration?.introBakedIntoVideo
    ? Number(curDetails?.narration?.bakedIntroDurationMs || 0)
    : 0;
  if (bakedIntroMs > 500 && batchRanges[0].startSec < bakedIntroMs / 1000 - 0.15) {
    const introEndStr = (bakedIntroMs / 1000).toFixed(1);
    alert(`오프닝 소개 슬라이드 구간(0.0s ~ ${introEndStr}s)은 [오프닝 목차 표시] 설정 또는 오프닝 대본 수정으로 조절해주세요.\n(${introEndStr}s 이후 본문 구간만 자르기 가능)`);
    return;
  }

  const wasRenderedMode = currentVideoMode === "rendered";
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
  stopRealtimeHoldAndAudio();
  await releaseVideoFileLock();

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
    renderTimelineVisual(details);
    renderMomentsStepList(details);
    renderNarrationStudio(details);
    updateJsonViewer("edit");
    fetchScenarios();
  } catch (err) {
    restoreVideoFileLockIfReleased();
    alert(`구간 잘라내기 실패: ${err.message}`);
  } finally {
    restoreVideoFileLockIfReleased();
    stopStudioInlineProgress("video-cut", cutSucceeded);
    if (btnApply) {
      btnApply.disabled = false;
      renderCutQueueUI();
    }
  }
}

async function handleRestoreVideoCut(mode = "undo") {
  if (!selectedScenario) return;
  const slug = selectedScenario;
  const wasRenderedMode = currentVideoMode === "rendered";
  const btn = document.getElementById(mode === "orig" ? "btn-restore-orig-video" : "btn-undo-video-cut");
  const origHtml = btn ? btn.innerHTML : "";
  if (btn) {
    btn.disabled = true;
    btn.textContent = "⏳ 복원 중...";
  }
  stopRealtimeHoldAndAudio();
  await releaseVideoFileLock();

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
    renderTimelineVisual(details);
    renderMomentsStepList(details);
    renderNarrationStudio(details);
    updateJsonViewer("edit");
    fetchScenarios();
  } catch (err) {
    restoreVideoFileLockIfReleased();
    alert(`영상 복원 실패: ${err.message}`);
  } finally {
    restoreVideoFileLockIfReleased();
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
      if (videoPlayer && Number.isFinite(sec)) {
        const doSeek = () => {
          stopRealtimeHoldAndAudio();
          realtimeHoldState.isProgrammaticSeek = true;
          videoPlayer.currentTime = Math.max(0, sec);
        };
        if (currentVideoMode !== "raw") {
          setVideoMode("raw");
          videoPlayer.addEventListener("loadedmetadata", doSeek, { once: true });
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
  if (!selectedScenario || !editId) return;
  const slug = selectedScenario;
  const wasRenderedMode = currentVideoMode === "rendered";
  const fastSyncRendered = Boolean(document.getElementById("video-edit-fast-sync-toggle")?.checked ?? true);

  startStudioInlineProgress("video-restore-edit", "1/4 선택 구간 복원 준비 중...");
  stopRealtimeHoldAndAudio();
  await releaseVideoFileLock();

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
    renderTimelineVisual(details);
    renderMomentsStepList(details);
    renderNarrationStudio(details);
    updateJsonViewer("edit");
    fetchScenarios();
    if (data.renderInvalidateReason) {
      alert(`선택 구간이 복원되었습니다.\n\n⚠️ ${data.renderInvalidateReason}`);
    }
  } catch (err) {
    restoreVideoFileLockIfReleased();
    alert(`선택 구간 복원 실패: ${err.message}`);
  } finally {
    restoreVideoFileLockIfReleased();
    stopStudioInlineProgress("video-restore-edit", succeeded);
  }
}

// 7. Multi-Track Timeline Visual Bar, Zoom Controls & Bidirectional Script Jump
function renderTimelineRulerTicks(totalMs) {
  if (!timelineTrackRuler) return;
  timelineTrackRuler.innerHTML = "";
  const totalSec = Math.max(0, (totalMs || 0) / 1000);
  if (totalSec <= 0.1) return;

  const visibleSec = totalSec / Math.max(1, timelineZoomLevel || 1);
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
    timelineTrackRuler.appendChild(tick);
  }
}

function setTimelineZoom(nextZoom, anchorRatio = null, cursorOffsetX = null) {
  const clamped = Math.min(20, Math.max(1, Number(nextZoom) || 1));
  const rounded = Math.round(clamped * 10) / 10;
  timelineZoomLevel = rounded;

  if (timelineVisualBar) {
    timelineVisualBar.style.width = `${timelineZoomLevel * 100}%`;
    timelineVisualBar.classList.toggle("is-zoomed", timelineZoomLevel >= 2);
  }
  if (timelineZoomBadge) {
    timelineZoomBadge.textContent = `${timelineZoomLevel % 1 === 0 ? timelineZoomLevel.toFixed(0) : timelineZoomLevel.toFixed(1)}x`;
  }
  if (timelineZoomPresetBtns && timelineZoomPresetBtns.length > 0) {
    timelineZoomPresetBtns.forEach((btn) => {
      const btnZoom = parseFloat(btn.getAttribute("data-zoom") || "1");
      btn.classList.toggle("active", Math.abs(btnZoom - timelineZoomLevel) < 0.15);
    });
  }

  if (lastTimelineTotalMs > 0) {
    renderTimelineRulerTicks(lastTimelineTotalMs);
  }

  if (timelineScrollViewport && timelineVisualBar) {
    if (timelineZoomLevel <= 1.01) {
      timelineScrollViewport.scrollLeft = 0;
    } else if (anchorRatio !== null && Number.isFinite(anchorRatio)) {
      const targetStageX = anchorRatio * timelineScrollViewport.scrollWidth;
      const offset = Number.isFinite(cursorOffsetX) ? cursorOffsetX : timelineScrollViewport.clientWidth / 2;
      timelineScrollViewport.scrollLeft = Math.max(0, targetStageX - offset);
    } else if (timelinePlayhead) {
      const playheadPct = parseFloat(timelinePlayhead.style.left || "0") / 100;
      const targetStageX = playheadPct * timelineScrollViewport.scrollWidth;
      timelineScrollViewport.scrollLeft = Math.max(0, targetStageX - timelineScrollViewport.clientWidth / 2);
    }
  }
}

function scrollTimelineToCompMs(compMs, center = true) {
  if (!timelineScrollViewport || !lastTimelineTotalMs || timelineZoomLevel <= 1.01) return;
  const ratio = Math.min(1, Math.max(0, (compMs || 0) / lastTimelineTotalMs));
  const targetX = ratio * timelineScrollViewport.scrollWidth;
  const viewW = timelineScrollViewport.clientWidth || 1;
  const curLeft = timelineScrollViewport.scrollLeft;

  if (center) {
    timelineScrollViewport.scrollTo({
      left: Math.max(0, targetX - viewW / 2),
      behavior: "smooth",
    });
  } else if (targetX < curLeft + 24 || targetX > curLeft + viewW - 36) {
    timelineScrollViewport.scrollLeft = Math.max(0, targetX - viewW * 0.25);
  }
}

function jumpFromTimelineToNarrationCue(cueIdx, cue, details) {
  const narration = details?.narration || details?.editPlan?.narration || null;
  const isMergedScenario =
    (Array.isArray(narration?.mergedFromSlugs) && narration.mergedFromSlugs.length > 0) ||
    (Array.isArray(details?.browsePlan?.mergedFromSlugs) && details.browsePlan.mergedFromSlugs.length > 0);
  const compStartMs = Number(cue?.startMs || 0);
  const rawStartMs = Number(cue?.videoStartMs ?? compStartMs);

  // 1) Seek video player to the cue start time
  if (videoPlayer && videoPlayer.duration) {
    stopRealtimeHoldAndAudio();
    const targetSec =
      currentVideoMode === "rendered" || isMergedScenario ? compStartMs / 1000 : rawStartMs / 1000;
    if (currentVideoMode === "raw" && !isMergedScenario) {
      syncCompletedHoldRegionsForSeek(rawStartMs / 1000, Math.max(0, compStartMs - 150));
    }
    realtimeHoldState.isProgrammaticSeek = true;
    videoPlayer.currentTime = Math.max(0, Math.min(targetSec, (videoPlayer.duration || targetSec) - 0.05));
    updateVideoPlaybackSync();
  }

  // 2) Switch bottom Studio Sub-Tab to "🎙️ AI 나레이션 대본 & 음성 합성 (TTS)"
  const narTabBtn = document.querySelector('.studio-subtab-btn[data-subtab="subtab-narration"]');
  if (narTabBtn && !narTabBtn.classList.contains("active")) {
    narTabBtn.click();
  }

  // 3) Highlight timeline block & scroll/flash/focus corresponding narration cue row
  if (timelineTrackNarration) {
    timelineTrackNarration.querySelectorAll(".narration-segment-block").forEach((b) => {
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
  if (!timelineVisualBar) return;
  if (timelineTrackRuler) timelineTrackRuler.innerHTML = "";
  if (timelineTrackZoom) timelineTrackZoom.innerHTML = "";
  if (timelineTrackMoments) timelineTrackMoments.innerHTML = "";
  if (timelineTrackNarration) timelineTrackNarration.innerHTML = "";
  if (timelinePlayhead) timelinePlayhead.style.left = "0%";

  syncScenarioTimelineInMemory(details);

  const editPlan = details?.editPlan;
  const moments = details?.moments;
  const narration = details?.narration || editPlan?.narration || null;

  if (!editPlan || !editPlan.totalDurationFrames) {
    lastTimelineTotalMs = 0;
    if (timelineStats) timelineStats.textContent = "녹화 후 타임라인 생성됨";
    return;
  }

  const totalFrames = editPlan.totalDurationFrames;
  const rawFrames = editPlan.rawDurationFrames || totalFrames;
  const fps = editPlan.fps || 60;
  const totalMs = (totalFrames / fps) * 1000;
  lastTimelineTotalMs = totalMs;
  const deltaSec = (totalFrames - rawFrames) / fps;

  const segments = editPlan.segments || [];
  const timeRegions = editPlan.timeRegions || [];
  const allMoments = moments?.moments || [];
  const interactiveMoments = allMoments.filter((m) => m.type !== "wait" && m.type !== "navigate");
  const cues = narration?.cues || [];

  if (timelineStats) {
    const stretchNote =
      Math.abs(deltaSec) >= 0.1
        ? ` · 원본 ${(rawFrames / fps).toFixed(1)}s ➔ 싱크 ${(totalFrames / fps).toFixed(1)}s (${deltaSec > 0 ? `+${deltaSec.toFixed(1)}s 연장` : `${deltaSec.toFixed(1)}s 단축`
        })`
        : ` (${(totalFrames / fps).toFixed(1)}s)`;
    timelineStats.textContent = `줌 ${segments.length}구간 · 동작 ${interactiveMoments.length}회 · 나레이션 ${cues.length}구간${stretchNote}`;
  }

  // Apply current zoom width and draw Lane 1: Time Ruler Ticks
  timelineVisualBar.style.width = `${timelineZoomLevel * 100}%`;
  timelineVisualBar.classList.toggle("is-zoomed", timelineZoomLevel >= 2);
  renderTimelineRulerTicks(totalMs);

  const zoomLaneTarget = timelineTrackZoom || timelineVisualBar;
  const momentsLaneTarget = timelineTrackMoments || timelineVisualBar;
  const narrationLaneTarget = timelineTrackNarration || timelineVisualBar;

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
        if (videoPlayer && videoPlayer.duration) {
          stopRealtimeHoldAndAudio();
          const rawSec = rawS / 1000;
          if (currentVideoMode === "raw" && !isMergedScenario) {
            syncCompletedHoldRegionsForSeek(rawSec, compStartMs);
          }
          realtimeHoldState.isProgrammaticSeek = true;
          videoPlayer.currentTime = currentVideoMode === "rendered" || isMergedScenario ? compStartMs / 1000 : rawSec;
        }
      });
      zoomLaneTarget.appendChild(sBlock);
    });
  };
  renderTimelineSpanBlocks(moments?.loadingSpans, "loading-span-block", "⏳", "⏳ [대기 구간]");
  renderTimelineSpanBlocks(moments?.selfHealSpans, "selfheal-span-block", "🤖", "🤖 [AI 자가 복구]");

  // Lane 3) Draw Interactive Action / Click Moment Markers
  const isMergedScenario =
    (Array.isArray(narration?.mergedFromSlugs) && narration.mergedFromSlugs.length > 0) ||
    (Array.isArray(details?.browsePlan?.mergedFromSlugs) && details.browsePlan.mergedFromSlugs.length > 0);
  interactiveMoments.forEach((m, i) => {
    const compMomentMs = videoTimeMsToCompTimeMs(m.timestamp || 0, editPlan);
    const leftPercent = Math.min(99.6, Math.max(0.2, (compMomentMs / totalMs) * 100));
    const marker = document.createElement("div");
    marker.className = "moment-marker";
    marker.dataset.momentIdx = String(i);
    if (m.id !== undefined && m.id !== null) {
      marker.dataset.momentId = String(m.id);
    }
    marker.dataset.compMs = String(Math.round(compMomentMs));
    marker.style.left = `${leftPercent}%`;
    marker.title = `[#${i + 1} ${(m.type || "click").toUpperCase()}] ${m.description || ""} (싱크 ${(
      compMomentMs / 1000
    ).toFixed(1)}s / 원본 ${((m.timestamp || 0) / 1000).toFixed(1)}s) — 클릭 시 해당 동작으로 이동`;

    marker.addEventListener("click", (e) => {
      e.stopPropagation();
      if (videoPlayer && videoPlayer.duration) {
        stopRealtimeHoldAndAudio();
        const rawSec = (m.timestamp || 0) / 1000;
        if (currentVideoMode === "raw" && !isMergedScenario) {
          syncCompletedHoldRegionsForSeek(rawSec, compMomentMs);
        }
        realtimeHoldState.isProgrammaticSeek = true;
        videoPlayer.currentTime =
          currentVideoMode === "rendered" || isMergedScenario ? compMomentMs / 1000 : rawSec;
        realtimeHoldState.isProgrammaticResume = true;
        videoPlayer.play().catch(() => {
          realtimeHoldState.isProgrammaticResume = false;
        });
      }
      if (momentsStepList) {
        const targetCard =
          (m.id !== undefined && m.id !== null
            ? momentsStepList.querySelector(`.moment-step-card[data-moment-id="${m.id}"]`)
            : null) || momentsStepList.querySelectorAll(".moment-step-card")[i];
        if (targetCard) {
          targetCard.scrollIntoView({ behavior: "smooth", block: "center" });
        }
      }
    });

    momentsLaneTarget.appendChild(marker);
  });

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

  if (videoPlayer && (videoPlayer.currentTime > 0 || realtimeHoldState.active)) {
    updateVideoPlaybackSync();
  }
  updateCutSelectionUI();
  updateExtendMarkerUI();
}

function renderMomentsStepList(details) {
  if (!momentsStepList) return;

  const rawMoments = details?.moments?.moments || [];
  const interactiveMoments = rawMoments.filter((m) => m.type !== "wait");
  const editSegments = details?.editPlan?.segments || [];
  const fps = details?.editPlan?.fps || 60;
  const narration = details?.narration || details?.editPlan?.narration;
  const isMergedScenario =
    (Array.isArray(narration?.mergedFromSlugs) && narration.mergedFromSlugs.length > 0) ||
    (Array.isArray(details?.browsePlan?.mergedFromSlugs) && details.browsePlan.mergedFromSlugs.length > 0);

  if (interactiveMoments.length > 0) {
    if (subtabMomentsCount) subtabMomentsCount.textContent = `${interactiveMoments.length}단계`;
    momentsStepList.innerHTML = "";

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

      const card = document.createElement("div");
      card.className = "moment-step-card";
      if (m.id !== undefined && m.id !== null) {
        card.dataset.momentId = String(m.id);
      }
      card.dataset.timestampMs = m.timestamp || 0;
      card.dataset.compTimestampMs = Math.round(compMs);
      card.dataset.hasZoom = activeZoomSeg ? "true" : "false";
      card.dataset.searchText = `${idx + 1} ${typeLower} ${m.description || ""} ${m.selector || ""}`.toLowerCase();
      card.innerHTML = `
        <span class="moment-step-time" title="싱크 시점 ${compSec}s (원본 ${rawSec}s)">${timeSecLabel}</span>
        <div class="moment-step-info">
          <div class="moment-step-title" title="${escapeHtmlAttr(m.description || typeUpper)}">
            <span class="moment-step-index">#${idx + 1}</span>
            <span class="moment-type-badge type-${escapeHtmlAttr(typeLower)}">${escapeHtmlAttr(typeUpper)}</span>
            <span class="moment-step-desc">${escapeHtmlAttr(m.description || "동작 수행")}</span>
          </div>
          <div class="moment-step-sub">
            ${zoomBadgeHtml}
            <span class="moment-step-sub-text">${escapeHtmlAttr([coordsLabel, m.selector || ""].filter(Boolean).join(" · "))}</span>
          </div>
        </div>
      `;

      card.addEventListener("click", () => {
        if (videoPlayer && videoPlayer.duration) {
          stopRealtimeHoldAndAudio();
          const targetRawSec = (m.timestamp || 0) / 1000;
          if (currentVideoMode === "raw" && !isMergedScenario) {
            syncCompletedHoldRegionsForSeek(targetRawSec, compMs);
          }
          realtimeHoldState.isProgrammaticSeek = true;
          videoPlayer.currentTime =
            currentVideoMode === "rendered" || isMergedScenario ? compMs / 1000 : targetRawSec;
          realtimeHoldState.isProgrammaticResume = true;
          videoPlayer.play().catch(() => {
            realtimeHoldState.isProgrammaticResume = false;
          });
        }
      });

      momentsStepList.appendChild(card);
    });
    if (typeof window.applyMomentsStepFilter === "function") {
      window.applyMomentsStepFilter();
    }
    return;
  }

  // Fallback: if not recorded yet, show planned steps from browsePlan
  const plannedActions = (details?.browsePlan?.actions || []).filter((a) => a.type !== "wait");
  if (subtabMomentsCount) subtabMomentsCount.textContent = `${plannedActions.length}단계 (녹화 전)`;
  if (plannedActions.length === 0) {
    momentsStepList.innerHTML = `<div class="studio-empty-box">등록된 동작 모멘트가 없습니다.</div>`;
    return;
  }

  momentsStepList.innerHTML = "";
  plannedActions.forEach((act, idx) => {
    const typeLower = String(act.type || "click").toLowerCase();
    const typeUpper = typeLower.toUpperCase();
    const card = document.createElement("div");
    card.className = "moment-step-card";
    card.dataset.hasZoom = "false";
    card.dataset.searchText = `${idx + 1} ${typeLower} ${act.description || ""} ${act.selector || act.sourceSelector || ""}`.toLowerCase();
    card.innerHTML = `
      <span class="moment-step-time">#${idx + 1}</span>
      <div class="moment-step-info">
        <div class="moment-step-title" title="${escapeHtmlAttr(act.description || typeUpper)}">
          <span class="moment-type-badge type-${escapeHtmlAttr(typeLower)}">${escapeHtmlAttr(typeUpper)}</span>
          <span class="moment-step-desc">${escapeHtmlAttr(act.description || "계획된 동작")}</span>
        </div>
        <div class="moment-step-sub">
          <span class="moment-step-sub-text">${escapeHtmlAttr(act.selector || act.sourceSelector || "셀렉터 자동 탐색")}</span>
        </div>
      </div>
    `;
    momentsStepList.appendChild(card);
  });
  if (typeof window.applyMomentsStepFilter === "function") {
    window.applyMomentsStepFilter();
  }
}

function formatTimecode(sec) {
  if (!sec || isNaN(sec) || sec < 0) return "00:00.0";
  const mins = Math.floor(sec / 60);
  const rem = (sec % 60).toFixed(1);
  return `${String(mins).padStart(2, "0")}:${rem.padStart(4, "0")}`;
}

function startRealtimePreviewLoop() {
  if (realtimeHoldState.rafId) return;
  const tick = () => {
    updateVideoPlaybackSync();
    if (videoPlayer && (!videoPlayer.paused || realtimeHoldState.active || realtimeHoldState.isProgrammaticResume)) {
      realtimeHoldState.rafId = requestAnimationFrame(tick);
    } else {
      realtimeHoldState.rafId = null;
    }
  };
  realtimeHoldState.rafId = requestAnimationFrame(tick);
}

function updateVideoPlaybackSync() {
  if (!videoPlayer) return;
  const details = scenarioDetailsCache[selectedScenario];
  const editPlan = details?.editPlan;
  const narration = details?.narration || editPlan?.narration;
  const fps = Number(editPlan?.fps || 60);
  const userSpeed = parseFloat(videoSpeedSelect?.value || "1") || 1.0;

  const rawCurSec = videoPlayer.currentTime || 0;
  const rawDurSec = videoPlayer.duration || 0;

  if (cutPreviewStopRawSec !== null && !videoPlayer.paused && rawCurSec >= cutPreviewStopRawSec) {
    cutPreviewStopRawSec = null;
    videoPlayer.pause();
  }

  let compCurMs = rawCurSec * 1000;
  let compTotalMs = rawDurSec * 1000;

  const badgeEl = document.getElementById("live-timewarp-badge");
  const subEl = document.getElementById("live-subtitle-overlay");
  const isMergedScenario =
    (Array.isArray(narration?.mergedFromSlugs) && narration.mergedFromSlugs.length > 0) ||
    (Array.isArray(details?.browsePlan?.mergedFromSlugs) && details.browsePlan.mergedFromSlugs.length > 0);

  if (
    currentVideoMode === "raw" &&
    !isMergedScenario &&
    editPlan &&
    Array.isArray(editPlan.timeRegions) &&
    editPlan.timeRegions.length > 0
  ) {
    compTotalMs = ((editPlan.totalDurationFrames || fps * rawDurSec) / fps) * 1000;
    const regions = editPlan.timeRegions;

    if (realtimeHoldState.active) {
      const nowWallMs = performance.now();
      const deltaWallMs = Math.max(0, nowWallMs - (realtimeHoldState.lastHoldWallMs || realtimeHoldState.startWallMs));
      realtimeHoldState.lastHoldWallMs = nowWallMs;
      realtimeHoldState.elapsedHoldMs = (realtimeHoldState.elapsedHoldMs || 0) + deltaWallMs * userSpeed;
      const elapsedSimMs = realtimeHoldState.elapsedHoldMs;
      if (elapsedSimMs >= realtimeHoldState.holdDurationMs) {
        // Hold finished! Mark region completed and resume raw video playback without seeking currentTime
        // (Seeking currentTime would fire the async 'seeking' event, interrupting activePreviewAudio & resetting hold state!)
        if (realtimeHoldState.regionIdx >= 0) {
          realtimeHoldState.completedRegions.add(realtimeHoldState.regionIdx);
        }
        const finishedEndMs = realtimeHoldState.compStartMs + realtimeHoldState.holdDurationMs;
        realtimeHoldState.active = false;
        realtimeHoldState.isProgrammaticPause = false;
        realtimeHoldState.regionIdx = -1;
        if (badgeEl) badgeEl.classList.add("hidden");
        videoPlayer.playbackRate = userSpeed;
        realtimeHoldState.isProgrammaticResume = true;
        videoPlayer.play().catch(() => {
          realtimeHoldState.isProgrammaticResume = false;
        });
        compCurMs = finishedEndMs;
      } else {
        compCurMs = realtimeHoldState.compStartMs + elapsedSimMs;
        const remainSec = Math.max(0, (realtimeHoldState.holdDurationMs - elapsedSimMs) / 1000).toFixed(1);
        const totalHoldSec = (realtimeHoldState.holdDurationMs / 1000).toFixed(1);
        if (badgeEl) {
          badgeEl.classList.remove("hidden");
          badgeEl.textContent = `⏸️ 실시간 구간 늘리기(홀드) 중 (+${totalHoldSec}s · 남은 ${remainSec}s)`;
        }
      }
    } else if (!videoPlayer.paused) {
      const rawCurFrame = rawCurSec * fps;
      const bakedIntroEndFrame = narration?.introBakedIntoVideo
        ? ((Number(narration.bakedIntroDurationMs || 0) - 50) / 1000) * fps
        : 0;
      // Check if we entered an uncompleted hold region (never pause inside the baked opening slide!)
      let triggeredHold = false;
      for (let rIdx = 0; rIdx < regions.length; rIdx++) {
        const r = regions[rIdx];
        if (bakedIntroEndFrame > 0 && (r.videoStartFrame || 0) < bakedIntroEndFrame) {
          realtimeHoldState.completedRegions.add(rIdx);
          continue;
        }
        const vSpan = Math.max(0, (r.videoEndFrame || 0) - (r.videoStartFrame || 0));
        const cSpan = Math.max(0, (r.compEndFrame || 0) - (r.compStartFrame || 0));
        const extraHoldFrames = cSpan - vSpan;
        if (r.speed < 0.95 && extraHoldFrames >= 4 && !realtimeHoldState.completedRegions.has(rIdx)) {
          const triggerWindowTail = vSpan <= 10 ? Math.max(12, Math.round(0.25 * fps)) : 6;
          if (rawCurFrame >= r.videoStartFrame && rawCurFrame <= r.videoEndFrame + triggerWindowTail) {
            const snapToPinpointHold = vSpan <= 10 && (rawCurFrame > r.videoEndFrame || rawCurFrame < r.videoStartFrame + 1);
            const alreadyPlayedRawF = snapToPinpointHold
              ? Math.floor(vSpan / 2)
              : Math.max(0, Math.min(vSpan, rawCurFrame - r.videoStartFrame));
            realtimeHoldState.completedRegions.add(rIdx);
            realtimeHoldState.active = true;
            realtimeHoldState.isProgrammaticPause = true;
            realtimeHoldState.regionIdx = rIdx;
            realtimeHoldState.compStartMs = ((r.compStartFrame + alreadyPlayedRawF) / fps) * 1000;
            realtimeHoldState.holdDurationMs = (extraHoldFrames / fps) * 1000;
            realtimeHoldState.videoEndFrame = r.videoEndFrame;
            realtimeHoldState.startWallMs = performance.now();
            realtimeHoldState.lastHoldWallMs = realtimeHoldState.startWallMs;
            realtimeHoldState.elapsedHoldMs = 0;
            if (snapToPinpointHold) {
              const targetPinSec = (r.videoStartFrame + vSpan * 0.5) / fps;
              if (Math.abs(videoPlayer.currentTime - targetPinSec) >= 0.015) {
                realtimeHoldState.isProgrammaticSeek = true;
                try {
                  videoPlayer.currentTime = targetPinSec;
                } catch {
                  realtimeHoldState.isProgrammaticSeek = false;
                }
              }
            }
            videoPlayer.pause();
            compCurMs = realtimeHoldState.compStartMs;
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
          if (Math.abs(videoPlayer.playbackRate - targetRate) > 0.05) {
            videoPlayer.playbackRate = targetRate;
          }
          if (badgeEl) {
            badgeEl.classList.remove("hidden");
            badgeEl.textContent = `⚡ 실시간 구간 단축 재생 (${activeReg.speed.toFixed(2)}x)`;
          }
        } else {
          if (Math.abs(videoPlayer.playbackRate - userSpeed) > 0.05) {
            videoPlayer.playbackRate = userSpeed;
          }
          if (badgeEl) badgeEl.classList.add("hidden");
        }
        compCurMs = videoTimeMsToCompTimeMs(rawCurSec * 1000, editPlan, realtimeHoldState.completedRegions);
      }
    } else {
      compCurMs = videoTimeMsToCompTimeMs(rawCurSec * 1000, editPlan, realtimeHoldState.completedRegions);
      if (badgeEl) badgeEl.classList.add("hidden");
    }

    // Live Subtitle & TTS Audio Preview in Raw Mode
    const cues = narration?.cues || [];
    const speakingCue = cues.find((c, idx) => {
      const nextCueStart = idx < cues.length - 1 ? cues[idx + 1].startMs || Infinity : Infinity;
      const effectiveEnd = Math.min(nextCueStart - 10, (c.endMs || 0) + 100);
      return compCurMs >= (c.startMs || 0) && compCurMs <= effectiveEnd;
    });
    const isPlayingOrHolding = !videoPlayer.paused || realtimeHoldState.active;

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

    if (subEl) {
      if (
        narration?.showSubtitles !== false &&
        !isMergedScenario &&
        speakingCue &&
        speakingCue.text
      ) {
        subEl.classList.remove("hidden");
        subEl.textContent = speakingCue.text;
        subEl.style.left = "50%";
        subEl.style.maxWidth = "69%";
      } else {
        subEl.classList.add("hidden");
      }
    }

    const isMergedAllAudioInVideo = isMergedScenario && !videoPlayer.muted;
    const isBakedIntroAudioInVideo = Boolean(
      isMergedAllAudioInVideo ||
      (narration?.introBakedIntoVideo &&
        speakingCue &&
        (speakingCue.id === 1 || speakingCue.isIntro) &&
        !videoPlayer.muted)
    );

    if (
      isPlayingOrHolding &&
      narration?.enabled !== false &&
      speakingCue &&
      speakingCue.audioFile &&
      !isBakedIntroAudioInVideo
    ) {
      if (
        !realtimeHoldState.playedCueIds.has(speakingCue.id) &&
        compCurMs < (speakingCue.endMs || 0) - 180
      ) {
        realtimeHoldState.playedCueIds.add(speakingCue.id);
        realtimeHoldState.lastPlayedCueId = speakingCue.id;
        if (activePreviewAudio) {
          try {
            activePreviewAudio.pause();
          } catch { }
        }
        const audioFileName = speakingCue.audioFile.split("/").pop();
        const url = `/api/narration/audio/${selectedScenario}/${audioFileName}`;
        activePreviewAudio = new Audio(url);
        activePreviewAudio.playbackRate = userSpeed;
        const offsetSec = Math.max(0, (compCurMs - (speakingCue.startMs || 0)) / 1000);
        if (offsetSec > 0.25) {
          activePreviewAudio.currentTime = offsetSec;
        }
        activePreviewAudio.play().catch(() => { });
      }
    }
  } else {
    if (badgeEl) badgeEl.classList.add("hidden");
    if (subEl) subEl.classList.add("hidden");
    const tocOverlayEl = document.getElementById("live-intro-toc-overlay");
    if (tocOverlayEl) tocOverlayEl.classList.add("hidden");
  }

  const rawSecForBlur =
    currentVideoMode === "rendered" && !isMergedScenario && editPlan?.timeRegions?.length
      ? compTimeMsToVideoTimeMs(rawCurSec * 1000, editPlan) / 1000
      : rawCurSec;
  updateLiveVideoBlurOverlay(rawSecForBlur, compCurMs);

  const displayCurSec = compCurMs / 1000;
  const displayDurSec = compTotalMs / 1000;

  if (videoTimecode) {
    if (currentVideoMode === "raw" && Math.abs(displayDurSec - rawDurSec) >= 0.2 && rawDurSec > 0) {
      videoTimecode.textContent = `${formatTimecode(displayCurSec)} / ${formatTimecode(displayDurSec)} (원본 ${formatTimecode(rawCurSec)})`;
    } else {
      videoTimecode.textContent = `${formatTimecode(displayCurSec)} / ${formatTimecode(displayDurSec)}`;
    }
  }

  if (timelinePlayhead && compTotalMs > 0) {
    const pct = Math.min(100, Math.max(0, (compCurMs / compTotalMs) * 100));
    timelinePlayhead.style.left = `${pct}%`;
    if ((!videoPlayer.paused || realtimeHoldState.active) && timelineZoomLevel > 1.01) {
      scrollTimelineToCompMs(compCurMs, false);
    }
  }

  // Highlight active moment marker on timeline & moment card in step list
  if (timelineTrackMoments) {
    timelineTrackMoments.querySelectorAll(".moment-marker[data-comp-ms]").forEach((mEl) => {
      const mCompMs = parseFloat(mEl.dataset.compMs || "0");
      mEl.classList.toggle("active-timeline-moment", Math.abs(compCurMs - mCompMs) <= 650);
    });
  }

  if (momentsStepList) {
    const cards = momentsStepList.querySelectorAll(".moment-step-card[data-timestamp-ms]");
    let activeCard = null;
    const useCompTime = currentVideoMode === "rendered" || isMergedScenario;
    const refMs = useCompTime ? compCurMs : rawCurSec * 1000;
    cards.forEach((c) => {
      const tMs = useCompTime
        ? parseFloat(c.dataset.compTimestampMs || c.dataset.timestampMs || "0")
        : parseFloat(c.dataset.timestampMs || "0");
      const isNear = Math.abs(refMs - tMs) <= 900;
      c.classList.toggle("active-moment", isNear);
      if (isNear) activeCard = c;
    });
    if (activeCard && (!videoPlayer.paused || realtimeHoldState.active)) {
      activeCard.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }

  // Highlight active narration block on timeline & active narration cue row in script editor
  if (timelineTrackNarration) {
    timelineTrackNarration.querySelectorAll(".narration-segment-block").forEach((bEl) => {
      const bStart = parseFloat(bEl.dataset.compStartMs || "0");
      const bEnd = parseFloat(bEl.dataset.compEndMs || String(bStart + 2500));
      bEl.classList.toggle("active-timeline-cue", compCurMs >= bStart && compCurMs <= bEnd + 150);
    });
  }

  const cueRows = document.querySelectorAll("#narration-cues-container .narration-cue-row");
  cueRows.forEach((row) => {
    const startMs = parseFloat(row.dataset.compStartMs || "0");
    const endMs = parseFloat(row.dataset.compEndMs || String(startMs + 2500));
    const isSpeaking = compCurMs >= startMs && compCurMs <= endMs + 150;
    row.classList.toggle("active-cue", isSpeaking);
  });

  // Highlight active merged chapter tab based on current playback time
  const chapterTabBtns = document.querySelectorAll("#narration-chapter-tabs-bar .narration-chapter-tab");
  if (chapterTabBtns.length > 0) {
    let matchedTab = null;
    chapterTabBtns.forEach((tabBtn) => {
      const chStartMs = parseFloat(tabBtn.dataset.compStartMs ?? tabBtn.dataset.startMs ?? "0");
      const chNextStartMs = parseFloat(tabBtn.dataset.nextCompStartMs ?? "999999999");
      if (compCurMs >= chStartMs - 150 && compCurMs < chNextStartMs - 150) {
        matchedTab = tabBtn;
      }
    });
    if (!matchedTab && compCurMs < 1000) {
      matchedTab = chapterTabBtns[0];
    }
    if (matchedTab) {
      chapterTabBtns.forEach((tabBtn) => tabBtn.classList.toggle("active", tabBtn === matchedTab));
    }
  }
}

// 8. JSON Viewer
function updateJsonViewer(type) {
  const details = scenarioDetailsCache[selectedScenario];
  if (!details) return;

  jsonTabBtns.forEach((btn) => {
    btn.classList.toggle("active", btn.getAttribute("data-json") === type);
  });

  let data = null;
  if (type === "browse") data = details.browsePlan;
  else if (type === "edit") data = details.editPlan;
  else if (type === "moments") data = details.moments;
  else if (type === "narration") data = details.narration || details.editPlan?.narration || null;

  jsonViewerContent.textContent = data ? JSON.stringify(data, null, 2) : "데이터가 없습니다.";
}

// 8.5 AI Narration Script & Edge Neural TTS Studio
let activePreviewAudio = null;

const STYLE_RECOMMENDED_PITCH = {
  manual: "+0Hz",
  friendly: "+4Hz",
  presentation: "-3Hz",
  compact: "+2Hz",
};

function getOpeningTemplateByStyle(style) {
  switch (style) {
    case "friendly":
      return "안녕하세요! 지금부터 이 화면의 주요 기능을 함께 따라 해 볼게요.";
    case "presentation":
      return "지금부터 본 시나리오의 핵심 업무 처리 과정을 시연해 보시겠습니다.";
    case "compact":
      return "본 매뉴얼의 핵심 기능 실행 절차를 안내합니다.";
    case "manual":
    default:
      return "이번 영상에서는 본 시나리오의 주요 기능과 사용 방법을 순서대로 안내합니다.";
  }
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

function extractSmartTitleFromOpening(openingText, fallbackSlug) {
  const txt = String(openingText || "").trim();
  const m = txt.match(
    /(?:영상에서는|시간에는|매뉴얼에서는|지금부터는?)\s+(.+?)\s*(?:을|를)?\s*(?:단계별로\s*|순서대로\s*|차근차근\s*|함께\s*)?(?:안내|설명|소개|시연|알아보|살펴보|시작)/
  );
  if (m && m[1]) {
    const cleaned = m[1]
      .replace(/\s*(?:하는\s*방법|처리\s*절차|전체\s*과정|사용\s*방법|활용법|기능)(?:을|를)?$/, (sub) =>
        sub.replace(/(?:을|를)$/, "")
      )
      .replace(/(?:을|를)$/, "")
      .trim();
    if (cleaned.length >= 3 && cleaned.length <= 36) {
      return cleaned;
    }
  }
  const m2 = txt.match(/^([가-힣A-Za-z0-9\s·/]{2,24}?)(?:은|는)\s+.+?(?:메뉴|기능|도구|시스템|모듈|공간|서비스)(?:입니다|이며)/);
  if (m2 && m2[1]) {
    const subject = m2[1].trim();
    if (subject.length >= 2 && subject.length <= 24) {
      return `${subject} 사용 및 관리 안내`;
    }
  }
  const slugMap = {
    taskboard: "태스크보드 업무 및 할 일 관리 안내",
    smartwork: "스마트워크 업무함 활용 안내",
    approval: "전자결재 기안 및 결재 처리 안내",
    schedule: "일정관리 등록 및 공유 안내",
    calendar: "일정관리 등록 및 공유 안내",
    reservation: "자원예약 신청 및 관리 안내",
    board: "게시판 게시글 작성 및 조회 안내",
    mail: "전자우편 작성 및 수발신 안내",
    memo: "사내쪽지 발송 및 확인 안내",
    address: "주소록 연락처 등록 및 관리 안내",
    doc: "문서관리 등록 및 분류 안내",
    wiki: "위키 페이지 작성 및 협업 안내",
  };
  const lowerSlug = String(fallbackSlug || "").toLowerCase().trim();
  for (const [k, v] of Object.entries(slugMap)) {
    if (lowerSlug === k || lowerSlug.startsWith(`${k}-`) || lowerSlug.startsWith(`${k}_`)) {
      return v;
    }
  }
  const cleanSlug = String(fallbackSlug || "주요 기능 매뉴얼").replace(/[-_]+/g, " ").trim();
  return /^live\s+demo\s+\d+$/i.test(cleanSlug) || /^[a-z0-9\s]+$/i.test(cleanSlug)
    ? "주요 기능 사용 매뉴얼"
    : cleanSlug;
}

function extractSmartStepTitleFromCueText(cueText, idx) {
  let clause = String(cueText || "").trim().replace(/\.$/, "");
  if (!clause) return `단계 ${idx + 1}`;

  const splitters = [
    /기\s*위해\s+/,
    /을\s*통해\s+/,
    /를\s*통해\s+/,
    /이동하여\s+/,
    /접속하여\s+/,
    /클릭하여\s+/,
    /선택하여\s+/,
    /입력하여\s+/,
    /확인하며\s+/,
    /접속한\s*후\s+/,
    /이동한\s*후\s+/,
    /클릭한\s*후\s+/,
    /입력한\s*뒤\s+/,
    /선택한\s*뒤\s+/,
    /지정하고\s+/,
    /입력하고\s+/,
    /선택하고\s+/,
    /클릭하고\s+/,
    /,\s*/,
  ];
  for (const sp of splitters) {
    const parts = clause.split(sp);
    if (parts.length > 1 && parts[parts.length - 1].trim().length >= 5) {
      clause = parts[parts.length - 1].trim();
    }
  }
  clause = clause
    .replace(/^.+?(?:입력하고|선택하고|클릭하고|지정하고|설정하고|추가하고|접속한\s*후|입력한\s*뒤)\s+/, "")
    .replace(/내려\s*받으실\s*수\s*있습니다$/, "다운로드")
    .replace(/내려\s*받습니다$/, "다운로드")
    .replace(/(?:을|를)\s*([가-힣A-Za-z0-9\s]{1,12}?)(?:합니다|입니다|할\s*수\s*있습니다|하실\s*수\s*있습니다|드립니다|해\s*볼게요|보시겠습니다|주겠습니다)$/, " $1")
    .replace(/(?:에|으로|로)\s*(로그인|이동|접속|진입|전환|저장|등록)(?:합니다|할\s*수\s*있습니다|하실\s*수\s*있습니다|해\s*볼게요|보시겠습니다)$/, " $1")
    .replace(/(?:합니다|입니다|할\s*수\s*있습니다|하실\s*수\s*있습니다|드립니다|해\s*볼게요|보시겠습니다|주겠습니다)$/, "")
    .replace(/\s+/g, " ")
    .trim();

  if (clause.length > 22) {
    const words = clause.split(" ");
    let acc = "";
    for (const w of words) {
      if ((acc ? `${acc} ${w}` : w).length <= 22) {
        acc = acc ? `${acc} ${w}` : w;
      } else {
        break;
      }
    }
    clause = (acc || clause.slice(0, 20)).replace(/\s+(?:및|와|과|의|을|를|에|에서|으로|로|후|뒤)$/, "").trim();
  }
  return clause.length >= 3 ? clause : `단계 ${idx + 1}`;
}

function toOverviewBulletTextJS(rawLine) {
  const txt = String(rawLine || "")
    .trim()
    .replace(/\.$/, "")
    .replace(/(?:안내|소개|설명)\s*방법을\s*(?:안내|소개|설명)합니다$/, "방법을 안내합니다");
  if (!txt) return "";
  if (/(?:소개합니다|안내합니다|설명합니다|살펴봅니다|알아봅니다)$/.test(txt)) {
    return `${txt}.`;
  }
  let core = txt
    .replace(/^.+?위해\s+/, "")
    .replace(/(?:을|를)\s*(?:입력하고|선택하고|클릭하고)\s+/, " 및 ");

  const endingRules = [
    [/에\s*로그인합니다$/, " 로그인 방법을 소개합니다"],
    [/내려\s*받으실\s*수\s*있습니다$/, " 다운로드 방법을 소개합니다"],
    [/내려\s*받습니다$/, " 다운로드 방법을 소개합니다"],
    [/이동할\s*수\s*있습니다$/, " 이동 및 메뉴 구성을 안내합니다"],
    [/이동합니다$/, " 이동 방법을 안내합니다"],
    [/확인합니다$/, " 확인 방법을 안내합니다"],
    [/조회할\s*수\s*있습니다$/, " 조회 방법을 소개합니다"],
    [/조회합니다$/, " 조회 방법을 소개합니다"],
    [/(?:합니다|입니다|할\s*수\s*있습니다|하실\s*수\s*있습니다|드립니다|해\s*볼게요|보시겠습니다)$/, " 방법을 안내합니다"],
  ];
  for (const [pattern, replacement] of endingRules) {
    if (pattern.test(core)) {
      core = core.replace(pattern, replacement);
      break;
    }
  }
  return `${core.trim()}.`;
}

function stripVersionAndConversationalTextJS(raw) {
  return String(raw || "")
    .replace(/\b(?:ver\.?|v\.?)\s*\d+(?:\.\d+)*\b/gi, "")
    .replace(/이번\s*(?:시간|영상|매뉴얼|과정)에서는\s+[^.?!]+[.?!]?/g, "")
    .replace(/지금부터는?\s+[^.?!]+[.?!]?/g, "")
    .replace(/(?:안내|소개|설명)\s*방법을\s*(?:안내|소개|설명)합니다/g, "방법을 안내합니다")
    .replace(/\s+/g, " ")
    .trim();
}

function formatLeftCoverHeadingJS(rawBadge, siteName) {
  const clean = stripVersionAndConversationalTextJS(rawBadge || "시스템 사용 매뉴얼");
  if (!clean || clean === "그룹웨어 교육 가이드" || clean === "그룹웨어 사용 매뉴얼") {
    return { line1: "그룹웨어", line2: "사용 매뉴얼" };
  }
  const words = clean.split(/\s+/);
  if (words.length >= 2) {
    return { line1: words[0], line2: words.slice(1).join(" ") };
  }
  return { line1: siteName || clean, line2: siteName && siteName !== clean ? clean : "사용 매뉴얼" };
}

function deriveDefaultIntroToc(narration) {
  const cues = narration?.cues || [];
  const openingText = (cues[0]?.text || "").trim();
  const title = stripVersionAndConversationalTextJS(
    extractSmartTitleFromOpening(openingText, narration?.slug || selectedScenario)
  );
  const items = cues.slice(1, 5).map((c, idx) => ({
    title: stripVersionAndConversationalTextJS(extractSmartStepTitleFromCueText(c.text, idx)),
    description: stripVersionAndConversationalTextJS(toOverviewBulletTextJS(c.text || "")),
  }));
  if (items.length === 0) {
    items.push({
      title: "주요 기능 안내",
      description: `${title}의 주요 메뉴 구성과 활용 방법을 안내합니다.`,
    });
  }
  const summary = `${title}의 주요 메뉴 구성과 활용 방법을 안내합니다.`;
  const brandBadge = stripVersionAndConversationalTextJS(narration?.siteBrand?.manualBadge || "");
  return {
    enabled: narration?.showIntroToc !== false,
    badge: brandBadge || "사용 매뉴얼",
    title,
    summary,
    items,
  };
}

function getEffectiveIntroToc(narration) {
  const fallback = deriveDefaultIntroToc(narration);
  const raw = narration?.introToc;
  if (!raw || typeof raw !== "object") return fallback;
  const rawTitle = stripVersionAndConversationalTextJS(raw.title || "");
  const isGenericDemoSlug = /^live\s+demo\s+\d+$/i.test(rawTitle);
  const items =
    Array.isArray(raw.items) && raw.items.length > 0
      ? raw.items.slice(0, 8).map((it, idx) => {
        const cleanT = stripVersionAndConversationalTextJS(it?.title || "");
        const cleanD = stripVersionAndConversationalTextJS(
          it?.description || fallback.items[idx]?.description || ""
        );
        const isShortTitleInDesc = !cleanT && cleanD && cleanD.length <= 36 && !/[.!?]$/.test(cleanD);
        return {
          title: isShortTitleInDesc
            ? cleanD
            : !cleanT || /^단계\s*\d+$|^주요\s*단계\s*\d*$/.test(cleanT)
              ? extractSmartStepTitleFromCueText(cleanD, idx)
              : cleanT,
          description: isShortTitleInDesc
            ? `${cleanD}의 주요 기능과 사용 절차를 안내합니다.`
            : cleanD,
        };
      })
      : fallback.items;

  const cleanBadge = stripVersionAndConversationalTextJS(
    raw.badge || narration?.siteBrand?.manualBadge || fallback.badge || "사용 매뉴얼"
  );
  const cleanSummary = stripVersionAndConversationalTextJS(raw.summary || "");

  return {
    enabled: raw.enabled !== undefined ? Boolean(raw.enabled) : fallback.enabled,
    badge: cleanBadge === "그룹웨어 교육 가이드" ? "그룹웨어 사용 매뉴얼" : cleanBadge || "사용 매뉴얼",
    title: !rawTitle || isGenericDemoSlug ? fallback.title : rawTitle,
    summary: cleanSummary || fallback.summary,
    items,
  };
}

function renderLiveIntroTocOverlay(overlayEl, narration) {
  if (!overlayEl) return;
  const toc = getEffectiveIntroToc(narration);
  const siteBrand = narration?.siteBrand || toc?.siteBrand || {};
  const sig = JSON.stringify({ toc, siteBrand });
  if (overlayEl.dataset.tocSig === sig) return;
  overlayEl.dataset.tocSig = sig;

  const primaryColor = siteBrand.primaryColor || "#0068ff";
  const secondaryColor = siteBrand.secondaryColor || "#0047b3";
  const accentColor = siteBrand.accentColor || "#0bb4fa";
  const siteName = siteBrand.siteName || "웹 서비스";
  const logoUrl = siteBrand.logoUrl || "";

  const coverHeading = formatLeftCoverHeadingJS(toc.badge || siteBrand.manualBadge, siteName);
  const cleanSubtitle = stripVersionAndConversationalTextJS(toc.summary);

  const rowsHtml = (toc.items || [])
    .slice(0, 8)
    .map((it, idx) => {
      const rawTitle = stripVersionAndConversationalTextJS(it.title || "");
      const rawDesc = stripVersionAndConversationalTextJS(it.description || "");
      const hasDistinctTitle =
        Boolean(rawTitle) &&
        Boolean(rawDesc) &&
        rawTitle !== rawDesc &&
        !/^(?:단계|주요\s*단계|핵심|주요\s*기능)\s*\d*$/.test(rawTitle);

      return `
      <div style="display:flex;align-items:center;gap:14px;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;padding:14px 18px;box-shadow:0 4px 14px rgba(15,41,66,0.05);">
        <div style="min-width:32px;height:32px;border-radius:8px;background:${escapeHtmlAttr(
        primaryColor
      )}14;border:1px solid ${escapeHtmlAttr(
        primaryColor
      )}45;display:flex;align-items:center;justify-content:center;font-size:13.5px;font-weight:800;color:${escapeHtmlAttr(
        primaryColor
      )};flex-shrink:0;">${String(idx + 1).padStart(2, "0")}</div>
        <div style="display:flex;flex-direction:column;gap:4px;flex:1;min-width:0;">
          ${hasDistinctTitle
          ? `<span style="font-size:15.5px;font-weight:700;color:#0f2942;letter-spacing:-0.02em;line-height:1.28;word-break:keep-all;">${escapeHtmlAttr(
            rawTitle
          )}</span>
                 <span style="font-size:13px;font-weight:500;color:#475569;letter-spacing:-0.015em;line-height:1.38;word-break:keep-all;">${escapeHtmlAttr(
            rawDesc
          )}</span>`
          : `<span style="font-size:14.5px;font-weight:600;color:#1e293b;letter-spacing:-0.02em;line-height:1.38;word-break:keep-all;">${escapeHtmlAttr(
            rawDesc || rawTitle
          )}</span>`
        }
        </div>
      </div>`;
    })
    .join("");

  overlayEl.innerHTML = `
    <div style="width:100%;height:100%;background:#f4f7fc;display:flex;flex-direction:column;justify-content:center;padding:28px 48px 28px 48px;position:relative;overflow:hidden;">
      <div style="position:absolute;top:0;left:0;right:0;height:5px;background:linear-gradient(90deg,${escapeHtmlAttr(
    primaryColor
  )} 0%,${escapeHtmlAttr(accentColor)} 100%);"></div>
      <button type="button" id="btn-close-live-toc-preview" title="플레이어 미리보기에서 오프닝 슬라이드를 닫습니다" style="position:absolute;top:10px;right:12px;pointer-events:auto;background:rgba(15,41,66,0.08);border:1px solid rgba(15,41,66,0.16);border-radius:999px;padding:3px 9px;font-size:11px;font-weight:600;color:#334155;cursor:pointer;z-index:5;">✕ 미리보기 닫기</button>
      <div style="display:flex;justify-content:space-between;align-items:flex-end;gap:16px;padding-bottom:14px;border-bottom:1.5px solid #dce5f2;">
        <div style="display:flex;flex-direction:column;gap:4px;">
          <div style="font-size:14.5px;font-weight:800;color:${escapeHtmlAttr(primaryColor)};letter-spacing:0.02em;text-transform:uppercase;">Contents</div>
          <div style="font-size:24px;font-weight:800;color:#0f2942;letter-spacing:-0.03em;line-height:1.24;word-break:keep-all;">${escapeHtmlAttr(
    toc.title
  )}</div>
          ${cleanSubtitle
      ? `<div style="font-size:13px;font-weight:500;color:#475569;letter-spacing:-0.01em;line-height:1.38;margin-top:2px;word-break:keep-all;">${escapeHtmlAttr(
        cleanSubtitle
      )}</div>`
      : ""
    }
        </div>
        <div style="display:flex;flex-direction:column;align-items:flex-end;gap:4px;flex-shrink:0;">
          ${logoUrl
      ? `<img src="${escapeHtmlAttr(
        logoUrl
      )}" alt="Site Logo" style="height:22px;max-width:140px;object-fit:contain;" />`
      : `<span style="font-size:13px;font-weight:800;color:${escapeHtmlAttr(primaryColor)};">${escapeHtmlAttr(
        siteName
      )}</span>`
    }
          <span style="font-size:10px;font-weight:700;color:#475569;background:#e2e8f0;padding:2px 8px;border-radius:999px;">${escapeHtmlAttr(
      toc.badge || siteBrand.manualBadge || "사용 매뉴얼"
    )}</span>
        </div>
      </div>
      <div style="margin-top:18px;display:flex;flex-direction:column;gap:11px;overflow-y:auto;">
        ${rowsHtml}
      </div>
    </div>
  `;

  const closeBtn = overlayEl.querySelector("#btn-close-live-toc-preview");
  if (closeBtn) {
    closeBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      window.__hideIntroTocPreview = true;
      window.__forcePreviewIntroToc = false;
      overlayEl.classList.add("hidden");
    });
  }
}

let isSiteBrandEditorExpanded = false;
let isSiteBrandDrawerOpen = false;
let isIntroTocDrawerOpen = false;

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

function renderSiteBrandBar(details, narration) {
  const barEl = document.getElementById("narration-site-brand-bar");
  if (!barEl) return;

  if (!details || !selectedScenario) {
    barEl.classList.add("hidden");
    barEl.innerHTML = "";
    return;
  }

  const brand =
    narration?.siteBrand ||
    details?.siteBrand ||
    narration?.introToc?.siteBrand || {
      hostKey: details?.hostKey || "default_site",
      originUrl: details?.browsePlan?.url || "",
      siteName: details?.siteName || "웹 서비스",
      manualBadge: narration?.introToc?.badge || "사용 매뉴얼",
      primaryColor: details?.primaryColor || "#0068FF",
      logoUrl: details?.logoUrl || "",
    };

  const siteName = brand.siteName || "웹 서비스";
  const manualBadge = brand.manualBadge || narration?.introToc?.badge || "사용 매뉴얼";
  const primaryColor = /^#[0-9a-fA-F]{6}$/.test(String(brand.primaryColor || "").trim())
    ? String(brand.primaryColor).trim().toUpperCase()
    : "#0068FF";
  const hostKey = brand.hostKey || "default_site";
  const baseDomain = details.baseDomain || hostKey;
  const logoUrl = brand.logoUrl ? `${brand.logoUrl}?t=${Date.now()}` : "";

  barEl.classList.toggle("hidden", !isSiteBrandDrawerOpen);
  const brandToggleBtn = document.getElementById("btn-toggle-brand-drawer");
  if (brandToggleBtn) {
    brandToggleBtn.classList.toggle("active", isSiteBrandDrawerOpen);
    brandToggleBtn.innerHTML = `<span class="brand-dot-swatch" style="background:${escapeHtmlAttr(
      primaryColor
    )};"></span><span>브랜드 (${escapeHtmlAttr(siteName)})</span> <span class="drawer-caret">${isSiteBrandDrawerOpen ? "▴" : "▾"}</span>`;
  }

  const presetColors = [
    { hex: "#FF9600", label: "부천대 오렌지 (#FF9600)" },
    { hex: "#218CF3", label: "유니슨 블루 (#218CF3)" },
    { hex: "#0068FF", label: "그룹웨어 블루 (#0068FF)" },
    { hex: "#0F7B0F", label: "에메랄드 그린 (#0F7B0F)" },
    { hex: "#5C2D91", label: "엔터프라이즈 퍼플 (#5C2D91)" },
    { hex: "#D83B01", label: "코랄 레드 (#D83B01)" },
  ];

  const presetsHtml = presetColors
    .map(
      (p) =>
        `<button type="button" class="btn-brand-color-preset" data-color="${p.hex}" title="${escapeHtmlAttr(
          p.label
        )}" style="background:${p.hex};"></button>`
    )
    .join("");

  barEl.innerHTML = `
    <div class="site-brand-summary-row">
      <div class="site-brand-summary-left">
        <span class="site-brand-color-swatch" id="brand-summary-swatch" style="background:${escapeHtmlAttr(
    primaryColor
  )};" title="테마 대표 색상 (${escapeHtmlAttr(primaryColor)})"></span>
        ${logoUrl
      ? `<img src="${escapeHtmlAttr(
        logoUrl
      )}" alt="Site Logo" class="site-brand-logo-thumb" onerror="this.style.display='none'" />`
      : ""
    }
        <span class="site-brand-name-pill" id="brand-summary-name">${escapeHtmlAttr(siteName)}</span>
        <span class="site-brand-badge-pill" id="brand-summary-badge">${escapeHtmlAttr(manualBadge)}</span>
        <span class="site-brand-domain-pill" title="동일 상위 도메인(${escapeHtmlAttr(
      baseDomain
    )})을 공유하는 모든 서브도메인(예: gw / gwdev)과 시나리오에 브랜드 로고·테마 색상이 자동 상속됩니다">🌐 ${escapeHtmlAttr(
      hostKey
    )}${baseDomain && baseDomain !== hostKey ? ` (상위도메인 ${escapeHtmlAttr(baseDomain)} 자동상속)` : ""}</span>
        <span class="site-brand-hex-pill" id="brand-summary-hex">${escapeHtmlAttr(primaryColor)}</span>
      </div>
      <div style="display:inline-flex;align-items:center;gap:6px;">
        <button type="button" class="btn btn-sm btn-outline" id="btn-toggle-site-brand-editor" style="padding:3px 10px;font-size:11.5px;font-weight:700;">
          🎨 사이트 브랜드(로고·색상·기관명) 설정 ${isSiteBrandEditorExpanded ? "▴" : "▾"}
        </button>
      </div>
    </div>
    <div class="site-brand-editor-panel${isSiteBrandEditorExpanded ? "" : " hidden"}" id="site-brand-editor-panel">
      <div class="site-brand-fields-row">
        <div class="site-brand-field-group">
          <label class="site-brand-field-label" for="brand-site-name-input">기관/사이트명</label>
          <input type="text" id="brand-site-name-input" value="${escapeHtmlAttr(
      siteName
    )}" placeholder="예: 부천대학교, 유니슨 그룹" style="width:165px;padding:5px 8px;font-size:12px;font-weight:700;" />
        </div>
        <div class="site-brand-field-group">
          <label class="site-brand-field-label" for="brand-manual-badge-input">매뉴얼 배지</label>
          <input type="text" id="brand-manual-badge-input" value="${escapeHtmlAttr(
      manualBadge
    )}" placeholder="예: 그룹웨어 사용 매뉴얼" style="width:190px;padding:5px 8px;font-size:12px;" />
        </div>
        <div class="site-brand-field-group">
          <label class="site-brand-field-label" for="brand-primary-color-picker">테마 색상</label>
          <input type="color" id="brand-primary-color-picker" value="${escapeHtmlAttr(
      primaryColor
    )}" style="width:30px;height:28px;padding:1px;border-radius:4px;border:1px solid var(--stroke);cursor:pointer;background:var(--card);" />
          <input type="text" id="brand-primary-color-hex" value="${escapeHtmlAttr(
      primaryColor
    )}" maxlength="7" style="width:82px;padding:5px 7px;font-size:12px;font-family:var(--font-mono);text-transform:uppercase;" />
          <div class="site-brand-color-presets" title="자주 쓰는 기관 테마 색상 빠른 선택">
            ${presetsHtml}
          </div>
        </div>
      </div>
      <div class="site-brand-actions-row">
        <label class="narration-check-pill" title="체크 시 같은 기관 상위 도메인(${escapeHtmlAttr(
      baseDomain
    )})을 사용하는 모든 시나리오와 서브도메인(gw / gwdev 등)에 동일 브랜드 설정을 일괄 적용합니다">
          <input type="checkbox" id="brand-propagate-domain-toggle" checked />
          <span>🔗 상위 도메인(${escapeHtmlAttr(baseDomain)})의 모든 시나리오·서브도메인에 공통 적용</span>
        </label>
        <div style="display:inline-flex;align-items:center;gap:6px;">
          <button type="button" class="btn btn-sm btn-inspector-subtle btn-inline-icon" id="btn-save-site-brand">
            ${uiIcon("save")}<span>브랜드 설정 저장</span>
          </button>
          <button type="button" class="btn btn-sm btn-primary btn-inline-icon" id="btn-save-and-bake-site-brand" title="변경한 브랜드 색상·기관명·배지를 저장하고 오프닝 슬라이드 영상을 즉시 재합성합니다">
            ${uiIcon("film")}<span>저장 후 슬라이드 재합성</span>
          </button>
        </div>
      </div>
    </div>
  `;

  const toggleBtn = barEl.querySelector("#btn-toggle-site-brand-editor");
  const panelEl = barEl.querySelector("#site-brand-editor-panel");
  if (toggleBtn && panelEl) {
    toggleBtn.addEventListener("click", () => {
      isSiteBrandEditorExpanded = !isSiteBrandEditorExpanded;
      panelEl.classList.toggle("hidden", !isSiteBrandEditorExpanded);
      toggleBtn.innerHTML = `${uiIcon("palette")}<span>사이트 브랜드(로고·색상·기관명) 설정</span> <span class="drawer-caret">${isSiteBrandEditorExpanded ? "▴" : "▾"}</span>`;
    });
  }

  const colorPicker = barEl.querySelector("#brand-primary-color-picker");
  const colorHexInput = barEl.querySelector("#brand-primary-color-hex");
  const summarySwatch = barEl.querySelector("#brand-summary-swatch");
  const summaryHex = barEl.querySelector("#brand-summary-hex");

  const applyColorInput = (hexVal) => {
    const clean = String(hexVal || "").trim().toUpperCase();
    if (/^#[0-9A-F]{6}$/.test(clean)) {
      if (colorPicker) colorPicker.value = clean;
      if (colorHexInput) colorHexInput.value = clean;
      if (summarySwatch) summarySwatch.style.background = clean;
      if (summaryHex) summaryHex.textContent = clean;
    }
  };

  if (colorPicker) {
    colorPicker.addEventListener("input", () => applyColorInput(colorPicker.value));
  }
  if (colorHexInput) {
    colorHexInput.addEventListener("input", () => {
      const val = colorHexInput.value.trim();
      if (/^#[0-9a-fA-F]{6}$/.test(val)) {
        applyColorInput(val);
      }
    });
  }
  barEl.querySelectorAll(".btn-brand-color-preset").forEach((btn) => {
    btn.addEventListener("click", () => {
      const c = btn.getAttribute("data-color");
      if (c) applyColorInput(c);
    });
  });

  const handleSaveBrand = async (bakeSlide) => {
    if (!selectedScenario) return;
    const slug = selectedScenario;
    const saveBtn = barEl.querySelector("#btn-save-site-brand");
    const bakeBtn = barEl.querySelector("#btn-save-and-bake-site-brand");
    const nextSiteName = (barEl.querySelector("#brand-site-name-input")?.value || "").trim() || siteName;
    const nextManualBadge = (barEl.querySelector("#brand-manual-badge-input")?.value || "").trim() || manualBadge;
    const nextPrimaryColor =
      (barEl.querySelector("#brand-primary-color-hex")?.value || "").trim() ||
      colorPicker?.value ||
      primaryColor;
    const propagateToBaseDomain = barEl.querySelector("#brand-propagate-domain-toggle")?.checked !== false;

    if (saveBtn) saveBtn.disabled = true;
    if (bakeBtn) {
      bakeBtn.disabled = true;
      if (bakeSlide) bakeBtn.textContent = "⏳ 브랜드 저장 & 슬라이드 재합성 중...";
    }
    if (bakeSlide) {
      stopRealtimeHoldAndAudio();
      if (typeof releaseVideoFileLock === "function") {
        await releaseVideoFileLock();
      }
    }

    try {
      const res = await fetch(`/api/site-brands/${slug}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          siteName: nextSiteName,
          manualBadge: nextManualBadge,
          primaryColor: nextPrimaryColor,
          propagateToBaseDomain,
          bakeSlide: Boolean(bakeSlide),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "사이트 브랜드 설정 저장 실패");

      if (propagateToBaseDomain) {
        Object.keys(scenarioDetailsCache).forEach((cachedSlug) => {
          if (cachedSlug !== slug) {
            delete scenarioDetailsCache[cachedSlug];
          }
        });
      }

      const curDetails = scenarioDetailsCache[slug];
      if (curDetails) {
        if (data.brand) curDetails.siteBrand = data.brand;
        if (data.baseDomain) curDetails.baseDomain = data.baseDomain;
        if (data.narration) {
          curDetails.narration = data.narration;
        } else if (curDetails.narration && data.brand) {
          curDetails.narration.siteBrand = data.brand;
          if (curDetails.narration.introToc) {
            curDetails.narration.introToc.badge = data.brand.manualBadge;
          }
        }
        if (data.editPlan) curDetails.editPlan = data.editPlan;
        if (data.moments) curDetails.moments = data.moments;
        syncScenarioTimelineInMemory(curDetails);
        if (typeof loadBlurRegionsForScenario === "function" && !(typeof isBlurEditingBusy === "function" && isBlurEditingBusy())) {
          loadBlurRegionsForScenario(slug, curDetails.editPlan?.blurRegions);
        }
      }

      const overlayEl = document.getElementById("live-intro-toc-overlay");
      if (overlayEl) delete overlayEl.dataset.tocSig;

      await fetchScenarios();
      if (bakeSlide && curDetails) {
        await clearNarrationUnapplied();
        setVideoMode(curDetails.hasRenderedVideo && data.renderedVideoUpdated ? currentVideoMode : "raw", curDetails);
      } else {
        markNarrationUnapplied(
          "사이트 브랜드(테마 색상·기관명·매뉴얼 배지)가 수정되었습니다. 오프닝 슬라이드 영상에 반영하려면 [지금 영상에 즉시 반영]을 눌러주세요.",
          { needsSlideBake: true }
        );
      }
      renderNarrationStudio(curDetails);
      renderTimelineVisual(curDetails);
      renderMomentsStepList(curDetails);
      updateVideoPlaybackSync();
      updateJsonViewer("narration");
    } catch (err) {
      alert(`사이트 브랜드 저장 오류: ${err.message}`);
    } finally {
      restoreVideoFileLockIfReleased();
      if (saveBtn) saveBtn.disabled = false;
      if (bakeBtn) {
        bakeBtn.disabled = false;
        bakeBtn.textContent = "🎬 저장 후 오프닝 슬라이드 즉시 재합성";
      }
    }
  };

  const saveBtn = barEl.querySelector("#btn-save-site-brand");
  if (saveBtn) {
    saveBtn.addEventListener("click", () => handleSaveBrand(false));
  }
  const saveBakeBtn = barEl.querySelector("#btn-save-and-bake-site-brand");
  if (saveBakeBtn) {
    saveBakeBtn.addEventListener("click", () => handleSaveBrand(true));
  }
}

function renderIntroTocEditor(details, narration) {
  const editorEl = document.getElementById("narration-intro-toc-editor");
  if (!editorEl) return;

  if (!narration || !Array.isArray(narration.cues) || narration.cues.length === 0) {
    editorEl.classList.add("hidden");
    editorEl.innerHTML = "";
    return;
  }

  const showToc = narration.showIntroToc !== false && narration.introToc?.enabled !== false;
  const tocDrawerBtn = document.getElementById("btn-toggle-intro-toc-drawer");
  if (!showToc) {
    editorEl.classList.add("hidden");
    if (tocDrawerBtn) tocDrawerBtn.classList.remove("active");
    return;
  }

  editorEl.classList.toggle("hidden", !isIntroTocDrawerOpen);
  if (tocDrawerBtn) {
    tocDrawerBtn.classList.toggle("active", isIntroTocDrawerOpen);
    tocDrawerBtn.innerHTML = `<svg class="ui-icon-sm"><use href="#ico-file-text"></use></svg><span>오프닝 목차</span> <span class="drawer-caret">${isIntroTocDrawerOpen ? "▴" : "▾"}</span>`;
  }
  const toc = getEffectiveIntroToc(narration);
  narration.introToc = toc;
  const isBaked = Boolean(narration.introBakedIntoVideo);
  const bakedSec = ((narration.bakedIntroDurationMs || 0) / 1000).toFixed(1);
  const brandName = narration.siteBrand?.siteName || "";

  const itemsHtml = (toc.items || [])
    .map(
      (item, idx) => `
      <div class="intro-toc-item-row" data-toc-idx="${idx}">
        <span style="font-size:11.5px;font-weight:800;color:var(--accent);font-family:var(--font-mono);min-width:26px;text-align:center;">${String(
        idx + 1
      ).padStart(2, "0")}</span>
        <input type="text" class="toc-item-title-input" value="${escapeHtmlAttr(
        item.title || ""
      )}" placeholder="소제목 (예: 웹·전용 앱 접속 및 로그인)" style="width:200px;padding:5px 8px;font-size:12px;font-weight:700;" />
        <input type="text" class="toc-item-desc-input" value="${escapeHtmlAttr(
        item.description || ""
      )}" placeholder="목차 개요 (예: 웹 접속 방법과 PC·모바일 전용 앱의 설치 및 로그인 방법을 소개합니다.)" style="flex:1;min-width:220px;padding:5px 10px;font-size:12px;" />
        <button type="button" class="btn btn-sm btn-outline btn-delete-toc-item" title="목차 항목 삭제" style="padding:3px 7px;font-size:11px;color:var(--fail);">✕</button>
      </div>`
    )
    .join("");

  editorEl.innerHTML = `
    <div class="intro-toc-editor-header">
      <div class="intro-toc-editor-title" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
        <span class="btn-inline-icon">${uiIcon("file-text")}<span>오프닝 목차(Contents) 슬라이드 편집</span></span>
        ${isBaked
      ? `<span class="status-tag status-tag-rendered" style="font-size:10.5px;padding:2px 7px;">${uiIcon("check", "xs")}<span>합성 완료 (${bakedSec}s${brandName ? ` · ${escapeHtmlAttr(brandName)}` : ""
      })</span></span>`
      : `<span class="status-tag status-tag-raw" style="font-size:10.5px;padding:2px 7px;">[슬라이드 반영] 클릭 시 앞단에 합성</span>`
    }
      </div>
      <div style="display:inline-flex;align-items:center;gap:6px;">
        <button type="button" class="btn btn-sm btn-inspector-subtle btn-inline-icon" id="btn-bake-intro-toc" title="수정한 목차 슬라이드와 오프닝 음성을 녹화본(recording.mp4) 앞단에 1~2초 만에 즉시 재합성합니다">${uiIcon("film")}<span>슬라이드 영상에 반영</span></button>
        <button type="button" class="btn btn-sm btn-inspector-ghost btn-inline-icon" id="btn-preview-intro-toc" title="비디오를 오프닝 시점(0.1초)으로 이동하여 목차 슬라이드를 확인합니다">${uiIcon("eye")}<span>오프닝 이동</span></button>
        <button type="button" class="btn btn-sm btn-inspector-ghost btn-inline-icon" id="btn-add-intro-toc-item" title="Contents 목차 항목을 추가합니다">${uiIcon("plus")}<span>항목 추가</span></button>
      </div>
    </div>
    <div class="intro-toc-meta-row">
      <input type="text" id="toc-badge-input" value="${escapeHtmlAttr(
      toc.badge
    )}" placeholder="좌측 표지 타이틀 (예: 그룹웨어 사용 매뉴얼)" title="슬라이드 좌측 표지 타이틀" style="width:170px;padding:5px 8px;font-size:12px;" />
      <input type="text" id="toc-title-input" value="${escapeHtmlAttr(
      toc.title
    )}" placeholder="교육 제목 (예: 그룹웨어 접속 및 기본 화면 안내)" title="Contents 슬라이드 메인 제목" style="width:280px;padding:5px 8px;font-size:12px;font-weight:700;" />
      <input type="text" id="toc-summary-input" value="${escapeHtmlAttr(
      toc.summary
    )}" placeholder="1줄 부제 (예: 그룹웨어 접속 및 기본 화면을 안내합니다.)" title="슬라이드 제목 하단 1줄 부제 (구어체 대본 금지)" style="flex:1;min-width:220px;padding:5px 8px;font-size:12px;" />
    </div>
    <div class="intro-toc-items-list" id="intro-toc-items-list">
      ${itemsHtml}
    </div>
  `;

  const syncTocEdits = () => {
    const updated = collectNarrationFromUI({ sortByStartTime: false });
    if (scenarioDetailsCache[selectedScenario]) {
      scenarioDetailsCache[selectedScenario].narration = updated;
      if (scenarioDetailsCache[selectedScenario].editPlan) {
        scenarioDetailsCache[selectedScenario].editPlan.narration = updated;
      }
    }
    const overlayEl = document.getElementById("live-intro-toc-overlay");
    if (overlayEl) {
      delete overlayEl.dataset.tocSig;
    }
    updateVideoPlaybackSync();
    updateJsonViewer("narration");
    markNarrationUnapplied(
      "오프닝 목차(Contents) 슬라이드 내용이 수정되었습니다. 영상 앞단에 반영하려면 [🎬 슬라이드 영상에 반영] 또는 [지금 영상에 즉시 반영]을 눌러주세요.",
      { needsSlideBake: true }
    );
    saveNarrationTimingQuick();
  };

  editorEl
    .querySelectorAll("#toc-badge-input, #toc-title-input, #toc-summary-input, .toc-item-title-input, .toc-item-desc-input")
    .forEach((inp) => {
      inp.addEventListener("input", syncTocEdits);
      inp.addEventListener("change", syncTocEdits);
    });

  editorEl.querySelectorAll(".btn-delete-toc-item").forEach((btn) => {
    btn.addEventListener("click", () => {
      const row = btn.closest(".intro-toc-item-row");
      if (row) row.remove();
      syncTocEdits();
      renderIntroTocEditor(scenarioDetailsCache[selectedScenario], scenarioDetailsCache[selectedScenario]?.narration);
    });
  });

  const addBtn = editorEl.querySelector("#btn-add-intro-toc-item");
  if (addBtn) {
    addBtn.addEventListener("click", () => {
      const updated = collectNarrationFromUI({ sortByStartTime: false });
      if (!updated.introToc) updated.introToc = getEffectiveIntroToc(updated);
      updated.introToc.items.push({
        title: `주요 기능 ${updated.introToc.items.length + 1}`,
        description: "해당 기능의 주요 구성과 사용 방법을 안내합니다.",
      });
      if (scenarioDetailsCache[selectedScenario]) {
        scenarioDetailsCache[selectedScenario].narration = updated;
      }
      renderIntroTocEditor(scenarioDetailsCache[selectedScenario], updated);
      syncTocEdits();
    });
  }

  const bakeBtn = editorEl.querySelector("#btn-bake-intro-toc");
  if (bakeBtn) {
    bakeBtn.addEventListener("click", async () => {
      if (!selectedScenario) return;
      const slug = selectedScenario;
      const origHtml = bakeBtn.innerHTML;
      bakeBtn.disabled = true;
      bakeBtn.innerHTML = `${uiIcon("clock")}<span>합성 중...</span>`;
      stopRealtimeHoldAndAudio();
      if (typeof releaseVideoFileLock === "function") {
        await releaseVideoFileLock();
      }
      try {
        const updated = collectNarrationFromUI({ sortByStartTime: false });
        const res = await fetch(`/api/narration/${slug}/bake-slide`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ narration: updated }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "슬라이드 합성 실패");
        const details = scenarioDetailsCache[slug];
        if (details) {
          if (data.narration) details.narration = data.narration;
          if (data.editPlan) details.editPlan = data.editPlan;
          if (data.moments) details.moments = data.moments;
          syncScenarioTimelineInMemory(details);
          if (typeof loadBlurRegionsForScenario === "function") {
            loadBlurRegionsForScenario(slug, details.editPlan?.blurRegions);
          }
        }
        window.__forcePreviewIntroToc = false;
        await clearNarrationUnapplied();
        setVideoMode("raw", details);
        renderNarrationStudio(details);
        renderTimelineVisual(details);
        renderMomentsStepList(details);
        updateJsonViewer("narration");
      } catch (err) {
        alert(`슬라이드 영상 합성 오류: ${err.message}`);
      } finally {
        restoreVideoFileLockIfReleased();
        bakeBtn.disabled = false;
        bakeBtn.innerHTML = origHtml || `${uiIcon("film")}<span>슬라이드 영상에 반영</span>`;
      }
    });
  }

  const previewBtn = editorEl.querySelector("#btn-preview-intro-toc");
  if (previewBtn) {
    previewBtn.addEventListener("click", () => {
      if (videoPlayer) {
        stopRealtimeHoldAndAudio();
        videoPlayer.pause();
        window.__hideIntroTocPreview = false;
        window.__forcePreviewIntroToc = !narration.introBakedIntoVideo;
        videoPlayer.currentTime = 0.1;
        updateVideoPlaybackSync();
      }
    });
  }
}

function extractDynamicMergedChapters(details, narration) {
  const mergedSlugs = Array.isArray(narration?.mergedFromSlugs) ? narration.mergedFromSlugs : [];
  const cues = Array.isArray(narration?.cues) ? narration.cues : [];
  if (mergedSlugs.length === 0 || cues.length === 0) return [];

  const tocItems = Array.isArray(narration?.introToc?.items) ? narration.introToc.items : [];
  const moments = Array.isArray(details?.moments?.moments)
    ? details.moments.moments
    : Array.isArray(details?.moments)
      ? details.moments
      : [];

  const chapterStartCueIndices = [Math.min(2, cues.length - 1)];

  for (let i = 2; i < cues.length; i++) {
    const c = cues[i];
    const txt = String(c.text || "").trim();
    const isBridge =
      Boolean(c._isAutoBridgeCue) ||
      (/사용법에\s*대해\s*알아보겠습니다\.?$/.test(txt) && i + 1 < cues.length);
    if (isBridge && i + 1 < cues.length && chapterStartCueIndices.length < mergedSlugs.length) {
      chapterStartCueIndices.push(i + 1);
    }
  }

  if (chapterStartCueIndices.length < mergedSlugs.length && moments.length > 0) {
    for (let chIdx = chapterStartCueIndices.length; chIdx < mergedSlugs.length; chIdx++) {
      const m = moments.find((mm) =>
        String(mm.description || mm.action || "").includes(`[챕터 ${chIdx + 1}:`)
      );
      if (m) {
        const mStartMs = Number(m.timestamp ?? m.timestampMs ?? 0);
        const foundCueIdx = cues.findIndex(
          (c, cIdx) =>
            cIdx > chapterStartCueIndices[chapterStartCueIndices.length - 1] &&
            (c.videoStartMs ?? c.startMs ?? 0) >= mStartMs - 1500
        );
        if (foundCueIdx !== -1) {
          chapterStartCueIndices.push(foundCueIdx);
        }
      }
    }
  }

  const chapters = [];
  const firstChCueIdx = chapterStartCueIndices[0] || 0;
  if (firstChCueIdx > 0) {
    const masterEndCue = cues[firstChCueIdx - 1] || cues[0];
    chapters.push({
      chNum: 0,
      slug: "__master_intro__",
      shortTitle: "표지·통합목차",
      fullTitle: "그룹웨어 사용 매뉴얼 표지 및 전체 통합 목차(Master Contents)",
      startCueIdx: 0,
      endCueIdx: firstChCueIdx - 1,
      startMs: cues[0]?.startMs ?? 0,
      videoStartMs: cues[0]?.videoStartMs ?? 0,
      endMs: masterEndCue?.endMs ?? 29000,
    });
  }

  mergedSlugs.forEach((slug, idx) => {
    const startCueIdx =
      chapterStartCueIndices[idx] !== undefined
        ? chapterStartCueIndices[idx]
        : Math.min(cues.length - 1, Math.floor(((idx + 1) * cues.length) / (mergedSlugs.length + 1)));
    const nextStartCueIdx =
      idx + 1 < mergedSlugs.length && chapterStartCueIndices[idx + 1] !== undefined
        ? chapterStartCueIndices[idx + 1]
        : cues.length;
    const endCueIdx = Math.max(startCueIdx, nextStartCueIdx - 1);
    const startCue = cues[startCueIdx] || cues[0];
    const endCue = cues[endCueIdx] || startCue;

    const tocItem = tocItems[idx] || {};
    const rawTocTitle = stripVersionAndConversationalTextJS(tocItem.title || "");
    const rawTocDesc = stripVersionAndConversationalTextJS(tocItem.description || "");
    let fullTitle =
      rawTocTitle && !/^(?:단계|주요\s*단계|챕터)\s*\d*$/.test(rawTocTitle)
        ? rawTocTitle
        : rawTocDesc && rawTocDesc.length <= 42
          ? rawTocDesc
          : "";

    if (!fullTitle && startCue?.text) {
      const mTitle = String(startCue.text)
        .trim()
        .match(/^(.+?)\s*(?:기능은|에서는|화면에서는|모듈은|메뉴는)/);
      if (mTitle && mTitle[1] && mTitle[1].length <= 36) {
        fullTitle = mTitle[1].trim();
      }
    }
    if (!fullTitle) fullTitle = slug;

    const shortTitle =
      fullTitle
        .replace(/^그룹웨어\s*/, "")
        .replace(/\s*(?:사용법|매뉴얼|가이드|안내)$/, "")
        .trim() || fullTitle;

    chapters.push({
      chNum: idx + 1,
      slug,
      shortTitle: shortTitle.length > 28 ? `${shortTitle.slice(0, 27)}…` : shortTitle,
      fullTitle,
      startCueIdx,
      endCueIdx,
      startMs: startCue?.startMs ?? 0,
      videoStartMs: startCue?.videoStartMs ?? startCue?.startMs ?? 0,
      endMs: endCue?.endMs ?? (startCue?.startMs ?? 0) + 5000,
    });
  });

  return chapters;
}

async function handleRebuildMergedScenario(mergedSlugs) {
  if (!selectedScenario || !Array.isArray(mergedSlugs) || mergedSlugs.length < 2) return;
  const targetSlug = selectedScenario;
  const confirmed = await showAppConfirm(
    `원본 챕터 시나리오(${mergedSlugs.join(" → ")})의 최신 영상과 대본을 기반으로 '${targetSlug}' 병합 시나리오를 처음부터 다시 빌드하시겠습니까?\n\n(수정한 통합 목차 및 각 챕터의 최신 렌더링본이 결합됩니다.)`
  );
  if (!confirmed) return;

  const btn = document.getElementById("btn-rebuild-merged-from-chapters");
  const origTxt = btn ? btn.textContent : "";
  if (btn) {
    btn.disabled = true;
    btn.textContent = "⏳ 원본 챕터 병합 재빌드 중...";
  }
  stopRealtimeHoldAndAudio();
  if (typeof releaseVideoFileLock === "function") {
    await releaseVideoFileLock();
  }
  mergeDockDismissed = false;
  lastDockActivityKind = "merge";
  activeMergeProgressState = {
    slug: targetSlug,
    percent: 3,
    stage: "원본 챕터 병합 재빌드 준비 중...",
    status: "running",
    startTime: Date.now(),
    done: false,
  };
  startStudioInlineProgress("video-merge", "원본 챕터 병합 재빌드 준비 중...");
  updateRenderUI(false);
  try {
    const res = await fetch("/api/video-edit/merge", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        slugs: mergedSlugs,
        outputSlug: targetSlug,
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      if (data.stopped) {
        stopStudioInlineProgress("video-merge", false);
        return;
      }
      throw new Error(data.error || "병합 시나리오 재빌드 실패");
    }
    delete scenarioDetailsCache[targetSlug];
    await fetchScenarios();
    await selectScenario(targetSlug);
  } catch (err) {
    alert(`병합본 재빌드 오류: ${err.message}`);
  } finally {
    restoreVideoFileLockIfReleased();
    if (btn) {
      btn.disabled = false;
      btn.textContent = origTxt || "🔄 원본 챕터로 병합본 재빌드";
    }
  }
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

  syncScenarioTimelineInMemory(details);

  const narration = details?.narration || details?.editPlan?.narration || null;
  const briefInput = document.getElementById("narration-brief-hint");
  if (briefInput) {
    briefInput.value = narration?.briefHint || "";
  }
  if (typeof renderNarrationLintBanner === "function") {
    renderNarrationLintBanner(details?._narrationLintReport || null);
  }
  renderSiteBrandBar(details, narration);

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

  renderIntroTocEditor(details, narration);

  const mergedChapters = extractDynamicMergedChapters(details, narration);
  const chapterStartMap = new Map();
  mergedChapters.forEach((ch) => {
    if (ch.chNum >= 1) {
      chapterStartMap.set(ch.startCueIdx, ch);
    }
  });

  if (chapterTabsBar) {
    if (mergedChapters.length > 0) {
      chapterTabsBar.classList.remove("hidden");
      const curPlayMs = videoPlayer && Number.isFinite(videoPlayer.currentTime) ? videoPlayer.currentTime * 1000 : 0;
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

          if (videoPlayer && videoPlayer.duration) {
            stopRealtimeHoldAndAudio();
            const targetSec =
              currentVideoMode === "rendered" || isMergedScenario ? startMs / 1000 : videoStartMs / 1000;
            realtimeHoldState.isProgrammaticSeek = true;
            videoPlayer.currentTime = Math.max(0, Math.min(targetSec, (videoPlayer.duration || targetSec) - 0.1));
            updateVideoPlaybackSync();
            chapterTabsBar.querySelectorAll(".narration-chapter-tab").forEach((b) => b.classList.toggle("active", b === tabBtn));
          }
          scrollTimelineToCompMs(startMs, true);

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
          handleRebuildMergedScenario(narration.mergedFromSlugs);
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
  const isMergedScenario = Array.isArray(narration?.mergedFromSlugs) && narration.mergedFromSlugs.length > 0;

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
        if (scenarioDetailsCache[selectedScenario]) {
          scenarioDetailsCache[selectedScenario].narration = updated;
          syncScenarioTimelineInMemory(scenarioDetailsCache[selectedScenario]);
        }
        renderNarrationStudio(scenarioDetailsCache[selectedScenario]);
        renderTimelineVisual(scenarioDetailsCache[selectedScenario]);
        markNarrationUnapplied("대본 시작 시점(초)이 변경되었습니다. 최종 영상 파일에 반영하려면 [지금 영상에 즉시 반영]을 눌러주세요.");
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
        if (scenarioDetailsCache[selectedScenario]) {
          scenarioDetailsCache[selectedScenario].narration = updated;
          syncScenarioTimelineInMemory(scenarioDetailsCache[selectedScenario]);
          const allRows = container.querySelectorAll(".narration-cue-row");
          scenarioDetailsCache[selectedScenario].narration.cues.forEach((sc, sIdx) => {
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
          renderTimelineVisual(scenarioDetailsCache[selectedScenario]);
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
        if (scenarioDetailsCache[selectedScenario]) {
          scenarioDetailsCache[selectedScenario].narration = updated;
          syncScenarioTimelineInMemory(scenarioDetailsCache[selectedScenario]);
        }
        renderNarrationStudio(scenarioDetailsCache[selectedScenario]);
        renderTimelineVisual(scenarioDetailsCache[selectedScenario]);
        updateJsonViewer("narration");
        markNarrationUnapplied("구간 홀드(늘리기/줄이기) 길이가 변경되었습니다. 최종 영상에 확정하려면 [지금 영상에 즉시 반영]을 눌러주세요.");
        saveNarrationTimingQuick();
      });
    });

    const jumpEl = row.querySelector(".cue-jump-time");
    if (jumpEl) {
      jumpEl.addEventListener("click", () => {
        const compStartMs = Number(row.dataset.compStartMs) || 0;
        if (videoPlayer && videoPlayer.duration) {
          stopRealtimeHoldAndAudio();
          const rawStartSec = Number(row.querySelector(".cue-start-input").value) || 0;
          const targetSec =
            currentVideoMode === "rendered" || isMergedScenario ? compStartMs / 1000 : rawStartSec;
          if (currentVideoMode === "raw" && !isMergedScenario) {
            syncCompletedHoldRegionsForSeek(rawStartSec, Math.max(0, compStartMs - 150));
          }
          realtimeHoldState.isProgrammaticSeek = true;
          videoPlayer.currentTime = targetSec;
          realtimeHoldState.isProgrammaticResume = true;
          videoPlayer.play().catch(() => {
            realtimeHoldState.isProgrammaticResume = false;
          });
        }
        scrollTimelineToCompMs(compStartMs, true);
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
        if (activePreviewAudio) {
          activePreviewAudio.pause();
          activePreviewAudio = null;
        }
        const url = `/api/narration/audio/${selectedScenario}/${af}?t=${Date.now()}`;
        activePreviewAudio = new Audio(url);
        activePreviewAudio.play().catch((err) => console.warn("오디오 재생 실패:", err));
      });
    }

    const delBtn = row.querySelector(".btn-delete-cue");
    if (delBtn) {
      delBtn.addEventListener("click", () => {
        row.remove();
        const updated = collectNarrationFromUI();
        if (scenarioDetailsCache[selectedScenario]) {
          scenarioDetailsCache[selectedScenario].narration = updated;
          syncScenarioTimelineInMemory(scenarioDetailsCache[selectedScenario]);
        }
        renderNarrationStudio(scenarioDetailsCache[selectedScenario]);
        renderTimelineVisual(scenarioDetailsCache[selectedScenario]);
        markNarrationUnapplied("대본 구간이 삭제되었습니다. 영상 및 음성 싱크를 확정하려면 [지금 영상에 즉시 반영]을 눌러주세요.");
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
  const details = scenarioDetailsCache[selectedScenario];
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
    const fallbackToc = deriveDefaultIntroToc({ ...existing, cues });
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
    slug: selectedScenario,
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
  if (!selectedScenario) {
    alert("먼저 좌측에서 시나리오를 선택해주세요.");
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
  stopRealtimeHoldAndAudio();
  if (typeof releaseVideoFileLock === "function") {
    await releaseVideoFileLock();
  }
  try {
    const res = await fetch(`/api/narration/${selectedScenario}/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ style, voice, pitch, rate, enabled, showSubtitles, showIntroToc, briefHint }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "생성 실패");

    if (scenarioDetailsCache[selectedScenario]) {
      markLocalScenarioMutation(selectedScenario);
      scenarioDetailsCache[selectedScenario].narration = data.narration;
      scenarioDetailsCache[selectedScenario]._narrationLintReport = data.lintReport || null;
      if (data.moments) {
        scenarioDetailsCache[selectedScenario].moments = data.moments;
      }
      if (data.editPlan) {
        scenarioDetailsCache[selectedScenario].editPlan = data.editPlan;
      } else if (scenarioDetailsCache[selectedScenario].editPlan) {
        scenarioDetailsCache[selectedScenario].editPlan.narration = data.narration;
      }
      syncScenarioTimelineInMemory(scenarioDetailsCache[selectedScenario]);
      if (typeof loadBlurRegionsForScenario === "function" && !(typeof isBlurEditingBusy === "function" && isBlurEditingBusy())) {
        loadBlurRegionsForScenario(selectedScenario, scenarioDetailsCache[selectedScenario].editPlan?.blurRegions);
      }
    }
    window.__forcePreviewIntroToc = false;
    await clearNarrationUnapplied();
    setVideoMode("raw", scenarioDetailsCache[selectedScenario]);
    renderNarrationStudio(scenarioDetailsCache[selectedScenario]);
    renderTimelineVisual(scenarioDetailsCache[selectedScenario]);
    renderMomentsStepList(scenarioDetailsCache[selectedScenario]);
    updateJsonViewer("narration");
    fetchScenarios();
  } catch (err) {
    alert(`나레이션 생성 오류: ${err.message}`);
  } finally {
    restoreVideoFileLockIfReleased();
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = `${uiIcon("sparkles")}<span>AI 대본 생성</span>`;
    }
  }
}

function insertNarrationCueRelative(targetIdx, position) {
  if (!selectedScenario) return;
  const current = collectNarrationFromUI();
  const cues = current.cues;
  const refCue = cues[targetIdx];
  if (!refCue) return;

  const refAnchor = refCue.videoStartMs ?? refCue.startMs ?? 200;
  let newStartMs = 200;
  let insertIndex = targetIdx;

  if (position === "before") {
    if (targetIdx === 0 && refCue.isIntro) {
      alert("오프닝 슬라이드(#1) 앞에는 새 대본 구간을 추가할 수 없습니다. 오프닝 바로 뒤에는 [+아래]를 사용해주세요.");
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
  if (scenarioDetailsCache[selectedScenario]) {
    scenarioDetailsCache[selectedScenario].narration = current;
    syncScenarioTimelineInMemory(scenarioDetailsCache[selectedScenario]);
  }
  markNarrationUnapplied("새 대본 구간이 추가되었습니다. 문장 입력 후 [지금 영상에 즉시 반영] 또는 [💾 대본 저장 & 재합성]을 눌러주세요.");
  renderNarrationStudio(scenarioDetailsCache[selectedScenario], insertIndex);
  renderTimelineVisual(scenarioDetailsCache[selectedScenario]);
}

function handleAddNarrationIntro() {
  if (!selectedScenario) return;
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
    text: getOpeningTemplateByStyle(style),
    isIntro: true,
    extraHoldMs: 0,
  });
  current.cues = current.cues.map((c, idx) => ({ ...c, id: idx + 1 }));

  if (scenarioDetailsCache[selectedScenario]) {
    scenarioDetailsCache[selectedScenario].narration = current;
    syncScenarioTimelineInMemory(scenarioDetailsCache[selectedScenario]);
  }
  markNarrationUnapplied("오프닝 대본 구간이 추가되었습니다. 음성(TTS) 및 슬라이드 합성을 위해 [지금 영상에 즉시 반영]을 눌러주세요.", {
    needsSlideBake: true,
  });
  renderNarrationStudio(scenarioDetailsCache[selectedScenario], 0);
  renderTimelineVisual(scenarioDetailsCache[selectedScenario]);
}

function handleAddNarrationCue() {
  if (!selectedScenario) return;
  const current = collectNarrationFromUI();
  const details = scenarioDetailsCache[selectedScenario];
  const bakedIntroMs = current?.introBakedIntoVideo ? Number(current.bakedIntroDurationMs || 0) : 0;
  const rawTotalMs =
    currentVideoMode === "raw" && videoPlayer && Number.isFinite(videoPlayer.duration) && videoPlayer.duration > 0
      ? Math.round(videoPlayer.duration * 1000)
      : Number(details?.moments?.metadata?.totalDurationMs || 0);
  const rawSecNow = getCurrentRawVideoTimeSec();
  const hasPlayhead =
    videoPlayer && Number.isFinite(videoPlayer.currentTime) && (videoPlayer.currentTime > 0.1 || current.cues.length > 0);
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

  if (scenarioDetailsCache[selectedScenario]) {
    scenarioDetailsCache[selectedScenario].narration = current;
    syncScenarioTimelineInMemory(scenarioDetailsCache[selectedScenario]);
  }
  markNarrationUnapplied("새 대본 구간이 추가되었습니다. 문장 입력 후 [지금 영상에 즉시 반영] 또는 [💾 대본 저장 & 재합성]을 눌러주세요.");
  renderNarrationStudio(scenarioDetailsCache[selectedScenario], insertIndex);
  renderTimelineVisual(scenarioDetailsCache[selectedScenario]);
}

async function handleSaveNarration() {
  if (!selectedScenario) return;
  const btn = document.getElementById("btn-save-narration");
  const narration = collectNarrationFromUI({ sortByStartTime: true });
  const prevSec = videoPlayer && Number.isFinite(videoPlayer.currentTime) ? videoPlayer.currentTime : 0;

  if (btn) {
    btn.disabled = true;
    btn.innerHTML = `${uiIcon("clock")}<span>재합성 중...</span>`;
  }
  startStudioInlineProgress("narration-save", "1/4 대본 저장 준비 중...");
  stopRealtimeHoldAndAudio();
  if (typeof releaseVideoFileLock === "function") {
    await releaseVideoFileLock();
  }
  let saveSucceeded = false;
  try {
    const res = await fetch(`/api/narration/${selectedScenario}/save`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        narration,
        synthesize: true,
        bakeSlide: Boolean(unappliedNarrationState.needsSlideBake),
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "저장 실패");

    await clearNarrationUnapplied();

    if (scenarioDetailsCache[selectedScenario]) {
      markLocalScenarioMutation(selectedScenario);
      const prevSig = scenarioDetailsCache[selectedScenario].narration?._bakedSlideSig;
      scenarioDetailsCache[selectedScenario].narration = data.narration;
      if (data.moments) {
        scenarioDetailsCache[selectedScenario].moments = data.moments;
      }
      if (data.editPlan) {
        scenarioDetailsCache[selectedScenario].editPlan = data.editPlan;
      } else if (scenarioDetailsCache[selectedScenario].editPlan) {
        scenarioDetailsCache[selectedScenario].editPlan.narration = data.narration;
      }
      syncScenarioTimelineInMemory(scenarioDetailsCache[selectedScenario]);
      if (typeof loadBlurRegionsForScenario === "function") {
        loadBlurRegionsForScenario(selectedScenario, scenarioDetailsCache[selectedScenario].editPlan?.blurRegions);
      }
      if (
        (data.narration?._bakedSlideSig && data.narration._bakedSlideSig !== prevSig) ||
        data.renderedVideoUpdated ||
        videoPlayer?.dataset?.fileLockReleased === "1"
      ) {
        setVideoMode(currentVideoMode, scenarioDetailsCache[selectedScenario], unappliedNarrationState.renderInfo);
        if (videoPlayer && prevSec > 0.5) {
          videoPlayer.addEventListener(
            "loadedmetadata",
            () => {
              videoPlayer.currentTime = Math.min(prevSec, Math.max(0, (videoPlayer.duration || prevSec) - 0.2));
            },
            { once: true }
          );
        }
      }
    }
    saveSucceeded = true;
    renderNarrationStudio(scenarioDetailsCache[selectedScenario]);
    renderTimelineVisual(scenarioDetailsCache[selectedScenario]);
    renderMomentsStepList(scenarioDetailsCache[selectedScenario]);
    updateJsonViewer("narration");
    fetchScenarios();
  } catch (err) {
    alert(`대본 저장 오류: ${err.message}`);
  } finally {
    restoreVideoFileLockIfReleased();
    stopStudioInlineProgress("narration-save", saveSucceeded);
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = `${uiIcon("save")}<span>저장 &amp; 재합성</span>`;
    }
  }
}

// 9.5 Way A: Live Eyedropper & Action Demonstration Recorder
let recorderEventSource = null;
let recorderFinishing = false;

function renderRecorderLiveEvents(status) {
  const statusTextEl = document.getElementById("recorder-modal-status-text");
  const badgeEl = document.getElementById("recorder-events-badge");
  const listEl = document.getElementById("recorder-events-list");

  if (statusTextEl && status.statusMessage) {
    statusTextEl.textContent = status.statusMessage;
  }
  const events = Array.isArray(status.events) ? status.events : [];
  if (badgeEl) {
    badgeEl.textContent = `${events.length}개 감지됨`;
  }
  if (!listEl) return;

  const undoBtn = document.getElementById("btn-undo-recorder-last");
  if (undoBtn) {
    undoBtn.disabled = events.length === 0;
  }

  if (events.length === 0) {
    listEl.innerHTML = `
      <div style="color: var(--text-muted); text-align: center; padding: 32px 0;">
        브라우저에서 클릭·입력·드래그를 수행하면 여기에 실시간으로 실제 DOM 셀렉터와 동작이 기록됩니다.
      </div>
    `;
    return;
  }

  listEl.innerHTML = events
    .map((ev) => {
      const badgeColor =
        ev.kind === "click" || ev.kind === "rightclick"
          ? "var(--run)"
          : ev.kind === "type" || ev.kind === "selectOption"
            ? "var(--accent)"
            : ev.kind === "dragAndDrop" || ev.kind === "upload"
              ? "var(--warn)"
              : ev.kind === "scroll"
                ? "var(--neutral)"
                : "var(--ok)";
      const kindLabel =
        ev.kind === "click"
          ? "💧 클릭"
          : ev.kind === "rightclick"
            ? "🖱️ 우클릭"
            : ev.kind === "hover"
              ? "👆 호버"
              : ev.kind === "type"
                ? "⌨️ 입력"
                : ev.kind === "selectOption"
                  ? "📋 선택"
                  : ev.kind === "upload"
                    ? "📎 첨부"
                    : ev.kind === "dragAndDrop"
                      ? "✊ 드래그"
                      : ev.kind === "scroll"
                        ? "📜 스크롤"
                        : ev.kind === "closePopup"
                          ? "🪟 팝업 닫기"
                          : "🖱️ 동작";
      const safeLabel = escapeHtmlAttr(ev.label || "");
      const safeText = ev.text ? ` <strong style="color:var(--accent);">'${escapeHtmlAttr(ev.text)}'</strong>` : "";
      const safeSel = escapeHtmlAttr(ev.selector || "");
      const safeIframe = ev.iframe ? ` <span style="color:var(--text-muted);">[${escapeHtmlAttr(ev.iframe)}]</span>` : "";
      return `
        <div style="display:flex; align-items:center; gap:8px; padding:6px 10px; background:var(--card); border:1px solid var(--stroke); border-left:3px solid ${badgeColor}; border-radius:4px;">
          <span style="color:${badgeColor}; font-weight:700; min-width:68px; white-space:nowrap;">#${ev.seq} ${kindLabel}</span>
          <span style="color:var(--text-main); font-weight:500;">${safeLabel}${safeText}</span>
          <span style="margin-left:auto; color:var(--text-muted); font-size:0.85em; max-width:220px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="${safeSel}">${safeSel}${safeIframe}</span>
          <button type="button" class="btn-recorder-del-ev" data-seq="${ev.seq}" title="잘못 클릭/입력한 #${ev.seq} 동작을 즉시 삭제합니다">${uiIcon("trash", "xs")}</button>
        </div>
      `;
    })
    .join("");

  listEl.querySelectorAll(".btn-recorder-del-ev").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const seq = Number(btn.getAttribute("data-seq"));
      if (!seq) return;
      btn.disabled = true;
      try {
        const res = await fetch(`/api/recorder/events/${seq}`, { method: "DELETE" });
        const data = await res.json();
        if (res.ok && data.status) renderRecorderLiveEvents(data.status);
      } catch (err) {
        console.warn("Delete recorder event error:", err);
      }
    });
  });

  listEl.scrollTop = listEl.scrollHeight;
}

function updateEditorLockButtonUI() {
  const lockBtn = document.getElementById("btn-toggle-lock-plan");
  if (!lockBtn) return;
  const targetSlug = currentSlug || selectedScenario || "";
  const isLocked = Boolean(currentPlan?.locked || allScenariosList.find((x) => x.slug === targetSlug)?.locked);
  lockBtn.textContent = isLocked ? "🔒 잠금됨 (해제)" : "🔓 잠금 보호";
  lockBtn.classList.toggle("is-locked", isLocked);
}

async function toggleScenarioLock(slug, nextLocked) {
  if (!slug) return;
  try {
    const res = await fetch(`/api/scenarios/${encodeURIComponent(slug)}/lock`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ locked: nextLocked }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "잠금 상태 변경 실패");
    if (currentPlan && (currentSlug === slug || selectedScenario === slug)) {
      currentPlan.locked = nextLocked ? true : undefined;
    }
    delete scenarioDetailsCache[slug];
    await fetchScenarios();
    updateEditorLockButtonUI();
  } catch (err) {
    alert(`잠금 변경 오류: ${err.message}`);
  }
}

async function openSnapshotRestoreModal(slug) {
  if (!slug) {
    alert("먼저 시나리오를 선택해주세요.");
    return;
  }
  const overlay = document.getElementById("snapshot-modal-overlay");
  const titleEl = document.getElementById("snapshot-modal-title");
  const listEl = document.getElementById("snapshot-list-container");
  if (!overlay || !listEl) return;

  if (titleEl) titleEl.textContent = `🕒 '${slug}' 이전 버전 스냅샷 복원`;
  listEl.innerHTML = `<div style="padding:16px; color:var(--text-muted);">스냅샷 목록을 불러오는 중...</div>`;
  overlay.classList.remove("hidden");

  try {
    const res = await fetch(`/api/scenarios/${encodeURIComponent(slug)}/snapshots?t=${Date.now()}`, { cache: "no-store" });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "스냅샷 조회 실패");
    const snaps = data.snapshots || [];

    if (snaps.length === 0) {
      listEl.innerHTML = `<div style="padding:16px; color:var(--text-muted);">저장된 백업 스냅샷이 아직 없습니다. 덮어쓰기 또는 재녹화 시 자동으로 생성됩니다.</div>`;
      return;
    }

    const triggerLabelMap = {
      before_eyedropper: "💧 스포이드 덮어쓰기 직전",
      before_ai_plan: "✨ AI 플랜 덮어쓰기 직전",
      before_record: "🎬 재녹화 덮어쓰기 직전",
      before_restore: "🕒 복원 직전 안전 백업",
      manual: "💾 수동 백업",
    };

    listEl.innerHTML = "";
    snaps.forEach((sp) => {
      const row = document.createElement("div");
      row.className = "snapshot-item-row";
      const dt = new Date(sp.createdAt).toLocaleString("ko-KR");
      const sizeMb = ((sp.totalBytes || 0) / (1024 * 1024)).toFixed(1);
      const triggerText = triggerLabelMap[sp.trigger] || sp.trigger;
      const summaryParts = [...(sp.files || [])];
      if (sp.hasAudioDir) summaryParts.push("audio/");
      if (sp.hasOutputMp4) summaryParts.push("output.mp4");

      row.innerHTML = `
        <div class="snapshot-item-meta">
          <div class="snapshot-item-title">${escapeHtmlAttr(dt)} · ${escapeHtmlAttr(triggerText)}</div>
          <div class="snapshot-item-sub">${escapeHtmlAttr(summaryParts.join(", "))} (${sizeMb} MB)</div>
        </div>
        <div style="display:flex; gap:6px; align-items:center;">
          <button type="button" class="btn btn-sm btn-primary btn-snapshot-restore">이 시점으로 복원</button>
          <button type="button" class="btn btn-sm btn-inspector-danger-ghost btn-snapshot-delete" title="이 스냅샷 삭제">${uiIcon("trash", "xs")}</button>
        </div>
      `;
      row.querySelector(".btn-snapshot-delete")?.addEventListener("click", async () => {
        const ok = await showAppConfirm(`'${slug}'의 ${dt} 스냅샷 백업을 삭제하시겠습니까?`);
        if (!ok) return;
        try {
          const dRes = await fetch(`/api/scenarios/${encodeURIComponent(slug)}/snapshots/${encodeURIComponent(sp.id)}`, {
            method: "DELETE",
          });
          if (!dRes.ok) throw new Error("스냅샷 삭제 실패");
          void openSnapshotRestoreModal(slug);
        } catch (err) {
          void showAppAlert(`스냅샷 삭제 오류: ${err.message}`);
        }
      });
      row.querySelector(".btn-snapshot-restore")?.addEventListener("click", async () => {
        const ok = await showAppConfirm(`'${slug}' 시나리오를 ${dt} 스냅샷 시점으로 복원하시겠습니까?\n(현재 상태도 안전 백업으로 먼저 저장됩니다.)`);
        if (!ok) return;
        if (selectedScenario === slug) {
          stopRealtimeHoldAndAudio();
          await releaseVideoFileLock();
        }
        try {
          markLocalScenarioMutation(slug);
          const rRes = await fetch(`/api/scenarios/${encodeURIComponent(slug)}/snapshots/restore`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ snapshotId: sp.id }),
          });
          const rData = await rRes.json();
          if (!rRes.ok) throw new Error(rData.error || "복원 실패");
          delete scenarioDetailsCache[slug];
          overlay.classList.add("hidden");
          await fetchScenarios();
          if (currentSlug === slug) {
            await loadScenarioIntoEditor(slug, false);
          }
          if (selectedScenario === slug) {
            await selectScenario(slug, currentVideoMode);
          }
          alert(`✅ 스냅샷 복원 완료! (${(rData.restoredFiles || []).length}개 항목 복원)`);
        } catch (err) {
          restoreVideoFileLockIfReleased();
          alert(`복원 실패: ${err.message}`);
        } finally {
          restoreVideoFileLockIfReleased();
        }
      });
      listEl.appendChild(row);
    });
  } catch (err) {
    listEl.innerHTML = `<div style="padding:16px; color:#ef4444;">스냅샷 조회 실패: ${escapeHtmlAttr(err.message)}</div>`;
  }
}

function promptEyedropperOverwriteGuard(existingSummary) {
  return new Promise((resolve) => {
    const overlay = document.getElementById("eyedropper-guard-modal-overlay");
    const descEl = document.getElementById("eyedropper-guard-desc");
    const newSlugEl = document.getElementById("eyedropper-guard-new-slug");
    const btnCancel = document.getElementById("btn-eyedropper-guard-cancel");
    const btnClose = document.getElementById("btn-close-eyedropper-guard");
    const btnOverwrite = document.getElementById("btn-eyedropper-guard-overwrite");
    const btnNew = document.getElementById("btn-eyedropper-guard-new");
    if (!overlay || !descEl || !newSlugEl || !btnNew) {
      resolve({ action: "overwrite", slug: existingSummary.slug });
      return;
    }

    const isLocked = Boolean(existingSummary.locked);
    descEl.innerHTML = isLocked
      ? `🔒 <b>'${escapeHtmlAttr(existingSummary.slug)}'</b> 시나리오는 <b>잠금 보호</b> 상태입니다.<br>기존 시나리오를 보호하기 위해 새로운 시나리오 ID로 시작해주세요.`
      : `⚠️ <b>'${escapeHtmlAttr(existingSummary.slug)}'</b> 시나리오가 이미 존재합니다 (${existingSummary.actionsCount || 0}단계${existingSummary.hasVideo ? ", 녹화본 있음" : ""}).<br>기존 시나리오를 덮어쓰지 않고 <b>새 시나리오로 분리</b>하는 것을 권장합니다.`;

    newSlugEl.value = `${existingSummary.slug}-new`;
    if (btnOverwrite) {
      btnOverwrite.classList.toggle("hidden", isLocked);
    }

    overlay.classList.remove("hidden");
    const cleanup = () => {
      overlay.classList.add("hidden");
      btnCancel?.removeEventListener("click", onCancel);
      btnClose?.removeEventListener("click", onCancel);
      btnOverwrite?.removeEventListener("click", onOverwrite);
      btnNew?.removeEventListener("click", onNew);
    };
    const onCancel = () => {
      cleanup();
      resolve({ action: "cancel" });
    };
    const onOverwrite = () => {
      cleanup();
      resolve({ action: "overwrite", slug: existingSummary.slug });
    };
    const onNew = () => {
      const nextSlug = newSlugEl.value.trim();
      if (!nextSlug || !/^[a-zA-Z0-9_-]+$/.test(nextSlug)) {
        alert("유효한 새 시나리오 ID(영문, 숫자, -, _)를 입력해주세요.");
        return;
      }
      if (allScenariosList.some((x) => x.slug === nextSlug && x.locked)) {
        alert(`🔒 '${nextSlug}'는 잠금 보호된 기존 시나리오입니다. 다른 이름을 입력해주세요.`);
        return;
      }
      cleanup();
      resolve({ action: "new", slug: nextSlug });
    };

    btnCancel?.addEventListener("click", onCancel);
    btnClose?.addEventListener("click", onCancel);
    btnOverwrite?.addEventListener("click", onOverwrite);
    btnNew?.addEventListener("click", onNew);
  });
}

async function startLiveDemoRecorder() {
  const modalOverlay = document.getElementById("recorder-modal-overlay");
  const btnConfirm = document.getElementById("btn-confirm-recorder-done");
  const url = targetBaseUrlInput ? targetBaseUrlInput.value.trim() : "";
  let slug = slugInput ? slugInput.value.trim() : "";

  if (slug) {
    const existing = allScenariosList.find((x) => x.slug === slug);
    if (existing && (existing.hasBrowsePlan || existing.hasVideo || existing.locked)) {
      const decision = await promptEyedropperOverwriteGuard(existing);
      if (decision.action === "cancel") return;
      slug = decision.slug;
      if (slugInput) slugInput.value = slug;
    }
  }

  recorderFinishing = false;
  if (modalOverlay) modalOverlay.classList.remove("hidden");
  if (btnConfirm) {
    btnConfirm.disabled = false;
    btnConfirm.innerHTML = `${uiIcon("check")}<span>시범 완료 및 AI 시나리오 변환</span>`;
  }

  // Connect SSE for live event updates
  if (recorderEventSource) recorderEventSource.close();
  recorderEventSource = new EventSource("/api/recorder/stream");
  recorderEventSource.onmessage = (event) => {
    try {
      const status = JSON.parse(event.data);
      renderRecorderLiveEvents(status);
      if (status.finishedByBrowserHud && !recorderFinishing) {
        finishLiveDemoRecorder();
      }
    } catch (e) {
      console.warn("Recorder SSE parse error:", e);
    }
  };

  try {
    const res = await fetch("/api/recorder/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: url || undefined, slug: slug || undefined }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "스포이드 브라우저 실행 실패");
    if (data.status) renderRecorderLiveEvents(data.status);
  } catch (err) {
    alert("스포이드 시범 모드 시작 실패: " + err.message);
    cancelLiveDemoRecorder();
  }
}

async function finishLiveDemoRecorder() {
  if (recorderFinishing) return;
  recorderFinishing = true;

  const modalOverlay = document.getElementById("recorder-modal-overlay");
  const btnConfirm = document.getElementById("btn-confirm-recorder-done");
  const origConfirmHtml = btnConfirm ? btnConfirm.innerHTML : "";
  const statusTextEl = document.getElementById("recorder-modal-status-text");

  if (btnConfirm) {
    btnConfirm.disabled = true;
    btnConfirm.innerHTML = `${uiIcon("clock")}<span>AI가 시나리오로 정제 중...</span>`;
  }
  if (statusTextEl) {
    statusTextEl.textContent = "캡처된 실제 DOM 셀렉터와 동작을 바탕으로 AI가 시나리오를 구성하고 있습니다...";
  }

  try {
    const slug = slugInput ? slugInput.value.trim() : "";
    const dirSelect = document.getElementById("directing-style-select");
    const directingStyle = dirSelect ? dirSelect.value : "standard";
    const res = await fetch("/api/recorder/stop", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        slug: slug || undefined,
        directingStyle,
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "시나리오 변환 실패");

    if (recorderEventSource) {
      recorderEventSource.close();
      recorderEventSource = null;
    }
    if (modalOverlay) modalOverlay.classList.add("hidden");

    if (!data.events || data.events.length === 0) {
      alert("감지된 클릭/입력 동작이 없습니다. 브라우저에서 최소 1개 이상의 동작을 수행해주세요.");
      return;
    }

    currentPlan = data.plan;
    currentSlug = data.suggestedSlug;
    currentExplanation = data.explanation;

    if (slugInput) slugInput.value = currentSlug;

    const polishFeedbackEl = document.getElementById("prompt-polish-feedback");
    if (polishFeedbackEl) {
      polishFeedbackEl.classList.remove("hidden");
      polishFeedbackEl.style.display = "block";
      polishFeedbackEl.innerHTML = `💧 <b>스포이드 시범 감지 완료 (${data.events.length}개 실제 동작 ➔ ${data.plan.actions.length}개 액션 정제):</b> 모든 셀렉터와 iframe이 실제 화면 DOM에서 100% 정확하게 추출되었습니다!`;
    }

    if (planSlugBadge) planSlugBadge.textContent = `시나리오: ${currentSlug} 💧 (스포이드 실측 완료 · 자동 저장됨)`;
    if (explanationText) explanationText.textContent = currentExplanation;

    syncRecordOptionsToPlan();
    renderActionCards();
    updateEditorLockButtonUI();
    fetchScenarios();
    fetchStatus();

    const editorCardEl = document.querySelector(".editor-card");
    if (editorCardEl) {
      editorCardEl.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  } catch (err) {
    void showAppAlert("시범 동작 변환 중 오류: " + err.message);
    if (modalOverlay) modalOverlay.classList.add("hidden");
  } finally {
    recorderFinishing = false;
    if (recorderEventSource) {
      recorderEventSource.close();
      recorderEventSource = null;
    }
    if (btnConfirm) {
      btnConfirm.disabled = false;
      btnConfirm.innerHTML = origConfirmHtml || `${uiIcon("check")}<span>시연 완료 · AI 플랜 생성</span>`;
    }
  }
}

async function cancelLiveDemoRecorder() {
  if (recorderEventSource) {
    recorderEventSource.close();
    recorderEventSource = null;
  }
  const modalOverlay = document.getElementById("recorder-modal-overlay");
  if (modalOverlay) modalOverlay.classList.add("hidden");
  await fetch("/api/recorder/cancel", { method: "POST" }).catch(() => { });
}

// 10. Action Manipulation & Rendering
let draggedActionIndex = null;

function createDefaultAction(type = "click", description = "새 액션") {
  return {
    type,
    selector: "",
    description,
    force: false,
  };
}

function insertActionAt(targetIndex, actionData = null) {
  const targetUrl = targetBaseUrlInput ? targetBaseUrlInput.value.trim() : "";
  if (!currentPlan) {
    currentPlan = {
      url: targetUrl,
      viewport: { width: 1920, height: 1080 },
      requiresLogin: true,
      actions: [],
    };
  }
  const newAction = actionData ? JSON.parse(JSON.stringify(actionData)) : createDefaultAction();
  const validIndex = Math.max(0, Math.min(targetIndex, currentPlan.actions.length));
  currentPlan.actions.splice(validIndex, 0, newAction);
  renderActionCards();

  setTimeout(() => {
    const cards = actionsList.querySelectorAll(".action-item-card");
    if (cards[validIndex]) {
      cards[validIndex].scrollIntoView({ behavior: "smooth", block: "nearest" });
      const descInput = cards[validIndex].querySelector('[data-field="description"]');
      if (descInput) descInput.focus();
      cards[validIndex].style.borderColor = "var(--accent)";
      cards[validIndex].style.background = "var(--accent-soft)";
      setTimeout(() => {
        cards[validIndex].style.borderColor = "";
        cards[validIndex].style.background = "";
      }, 1000);
    }
  }, 50);
}

function moveAction(fromIndex, toIndex) {
  if (!currentPlan || !currentPlan.actions) return;
  if (toIndex < 0 || toIndex >= currentPlan.actions.length || fromIndex === toIndex) return;
  const [moved] = currentPlan.actions.splice(fromIndex, 1);
  currentPlan.actions.splice(toIndex, 0, moved);
  renderActionCards();

  setTimeout(() => {
    const cards = actionsList.querySelectorAll(".action-item-card");
    if (cards[toIndex]) {
      cards[toIndex].scrollIntoView({ behavior: "smooth", block: "nearest" });
      cards[toIndex].style.borderColor = "var(--accent)";
      cards[toIndex].style.background = "var(--accent-soft)";
      setTimeout(() => {
        cards[toIndex].style.borderColor = "";
        cards[toIndex].style.background = "";
      }, 1000);
    }
  }, 50);
}

function duplicateAction(index) {
  if (!currentPlan || !currentPlan.actions || !currentPlan.actions[index]) return;
  const clone = JSON.parse(JSON.stringify(currentPlan.actions[index]));
  clone.description = `${clone.description || "액션"} (복제)`;
  insertActionAt(index + 1, clone);
}

function deleteAction(index) {
  if (!currentPlan || !currentPlan.actions) return;
  currentPlan.actions.splice(index, 1);
  renderActionCards();
}

function createInsertDivider(insertIndex) {
  const divider = document.createElement("div");
  divider.className = "action-insert-divider";
  divider.innerHTML = `
    <button class="btn-insert-inline" type="button" title="이 위치에 새 액션 삽입">
      <span>+</span> 여기에 액션 삽입
    </button>
  `;
  divider.querySelector("button").addEventListener("click", () => {
    insertActionAt(insertIndex);
  });
  return divider;
}

function extractHumanTargetLabel(act) {
  if (!act) return "";
  const sel = String(act.selector || "");
  const patterns = [
    /:text-is\(['"]([^'"]+)['"]\)/,
    /:has-text\(['"]([^'"]+)['"]\)/,
    /\[title\*?=['"]([^'"]+)['"]\]/,
    /\[value=['"]([^'"]+)['"]\]/,
    /\[placeholder\*?=['"]([^'"]+)['"]\]/,
  ];
  for (const re of patterns) {
    const m = sel.match(re);
    if (m && m[1] && m[1].trim()) {
      return m[1].trim();
    }
  }
  const desc = String(act.description || "");
  const qMatch = desc.match(/'([^']+)'/);
  if (qMatch && qMatch[1] && qMatch[1].trim()) {
    return qMatch[1].trim();
  }
  const bMatch = desc.match(/\[([^\]]+)\]/);
  if (bMatch && bMatch[1] && bMatch[1].trim()) {
    return bMatch[1].trim();
  }
  const html = String(act.targetHtml || "");
  if (html) {
    const attrMatch = html.match(/(?:title|placeholder|alt|aria-label)=["']([^"']{1,40})["']/i);
    if (attrMatch && attrMatch[1] && attrMatch[1].trim()) {
      return attrMatch[1].trim();
    }
    const textOnly = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    if (textOnly && textOnly.length <= 36) {
      return textOnly;
    }
  }
  const idMatch = sel.match(/#([a-zA-Z0-9_-]{2,40})/);
  if (idMatch && idMatch[1]) {
    return `#${idMatch[1]}`;
  }
  return "";
}

function splitSelectorCandidatesJS(s) {
  if (!s) return [];
  const result = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;
  let parenDepth = 0;
  let bracketDepth = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "'" && !inDouble && s[i - 1] !== "\\") inSingle = !inSingle;
    else if (ch === '"' && !inSingle && s[i - 1] !== "\\") inDouble = !inDouble;
    else if (!inSingle && !inDouble) {
      if (ch === "(") parenDepth++;
      else if (ch === ")" && parenDepth > 0) parenDepth--;
      else if (ch === "[") bracketDepth++;
      else if (ch === "]" && bracketDepth > 0) bracketDepth--;
      else if (ch === "," && parenDepth === 0 && bracketDepth === 0) {
        if (cur.trim()) result.push(cur.trim());
        cur = "";
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim()) result.push(cur.trim());
  return result;
}

function applyHumanTargetLabelChange(act, newTargetRaw) {
  const newTarget = String(newTargetRaw || "").trim();
  if (!newTarget) return;
  const oldTarget = act._lastHumanTarget || extractHumanTargetLabel(act);
  const safeNew = newTarget.replace(/'/g, "");

  if (oldTarget && oldTarget !== newTarget && act.selector && act.selector.includes(oldTarget)) {
    const rawParts = splitSelectorCandidatesJS(act.selector);
    const updatedParts = [];
    for (const part of rawParts) {
      if ((part.includes(":nth-of-type(") || part.includes(":nth-child(")) && !part.includes(oldTarget)) {
        continue;
      }
      const replaced = part
        .split(`'${oldTarget}'`).join(`'${safeNew}'`)
        .split(`"${oldTarget}"`).join(`"${safeNew}"`)
        .replace(/:nth-of-type\(\d+\)/g, "")
        .replace(/:nth-child\(\d+\)/g, "");
      if (replaced.trim()) {
        updatedParts.push(replaced.trim());
      }
    }
    if (updatedParts.length > 0) {
      act.selector = updatedParts.join(", ");
    } else {
      act.selector = `button:has-text('${safeNew}'):visible, a:has-text('${safeNew}'):visible, [title='${safeNew}']:visible, :text-is('${safeNew}'):visible`;
    }
    delete act.targetHtml;
    if (act.description && act.description.includes(oldTarget)) {
      act.description = act.description.split(oldTarget).join(newTarget);
    } else {
      act.description = `'${newTarget}' 클릭`;
    }
  } else if (!act.selector || !act.selector.trim() || oldTarget !== newTarget) {
    act.selector = `button:has-text('${safeNew}'):visible, a:has-text('${safeNew}'):visible, [title='${safeNew}']:visible, :text-is('${safeNew}'):visible`;
    delete act.targetHtml;
    if (!act.description || act.description === "새 액션" || (oldTarget && act.description.includes(oldTarget))) {
      act.description =
        oldTarget && act.description && act.description.includes(oldTarget)
          ? act.description.split(oldTarget).join(newTarget)
          : `'${newTarget}' 클릭`;
    }
  }
  act._lastHumanTarget = newTarget;
}

// Render Editable Action Cards (1-Line Human Storyboard View)
function renderActionCards() {
  const explanationBoxEl = document.getElementById("explanation-box");
  actionsList.innerHTML = "";
  if (!currentPlan || !currentPlan.actions || currentPlan.actions.length === 0) {
    if (planStatsPills) planStatsPills.innerHTML = "";
    if (explanationBoxEl) {
      explanationBoxEl.classList.remove("compact-explanation", "hidden");
    }
    actionsList.innerHTML = `
      <div class="empty-state">
        <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" x2="12" y1="8" y2="12"/><line x1="12" x2="12.01" y1="16" y2="16"/></svg>
        <p>생성되거나 불러온 액션 플랜이 없습니다.</p>
        <span>상단 [브라우저 띄워서 시범 보이기]로 시연하거나 [기존 시나리오 빠른 불러오기]를 선택해보세요.</span>
        <button class="btn btn-sm btn-secondary" style="margin-top: 10px;" id="btn-empty-add-action">+ 첫 번째 액션 추가</button>
      </div>`;
    const btnEmptyAdd = document.getElementById("btn-empty-add-action");
    if (btnEmptyAdd) btnEmptyAdd.addEventListener("click", () => insertActionAt(0));
    return;
  }

  if (explanationBoxEl) {
    if (currentSlug) {
      explanationBoxEl.classList.remove("hidden");
      explanationBoxEl.classList.add("compact-explanation");
    } else {
      explanationBoxEl.classList.add("hidden");
    }
  }

  // Update Plan Breakdown Stats Pills
  if (planStatsPills) {
    const acts = currentPlan.actions;
    const clickCount = acts.filter((a) => a.type === "click" || a.type === "rightclick" || a.type === "dblclick" || a.type === "hover").length;
    const typeCount = acts.filter((a) => a.type === "type").length;
    const uploadCount = acts.filter((a) => a.type === "upload").length;
    const dragCount = acts.filter((a) => a.type === "dragAndDrop" || (a.sourceSelector && a.targetSelector)).length;
    const scrollCount = acts.filter((a) => a.type === "scroll").length;
    const waitCount = acts.filter((a) => a.type === "wait").length;
    planStatsPills.innerHTML = [
      `<span class="plan-stat-pill">총 ${acts.length}단계</span>`,
      clickCount > 0 ? `<span class="plan-stat-pill btn-inline-icon" style="color:var(--run);">${uiIcon("mouse-pointer", "xs")}<span>클릭 ${clickCount}</span></span>` : "",
      typeCount > 0 ? `<span class="plan-stat-pill btn-inline-icon" style="color:var(--ok);">${uiIcon("edit", "xs")}<span>입력 ${typeCount}</span></span>` : "",
      uploadCount > 0 ? `<span class="plan-stat-pill btn-inline-icon" style="color:var(--accent);">${uiIcon("paperclip", "xs")}<span>첨부 ${uploadCount}</span></span>` : "",
      dragCount > 0 ? `<span class="plan-stat-pill btn-inline-icon" style="color:var(--warn);">${uiIcon("move", "xs")}<span>드래그 ${dragCount}</span></span>` : "",
      scrollCount > 0 ? `<span class="plan-stat-pill btn-inline-icon" style="color:var(--tone-teal-text);">${uiIcon("sliders", "xs")}<span>스크롤 ${scrollCount}</span></span>` : "",
      waitCount > 0 ? `<span class="plan-stat-pill btn-inline-icon" style="color:var(--text-2);">${uiIcon("clock", "xs")}<span>대기 ${waitCount}</span></span>` : "",
    ]
      .filter(Boolean)
      .join("");
  }

  const totalActions = currentPlan.actions.length;

  currentPlan.actions.forEach((act, idx) => {
    if (act.type === "click" && act.sourceSelector && act.targetSelector) {
      act.type = "dragAndDrop";
    } else if (act.type === "click" && act.filePath) {
      act.type = "upload";
    }

    const card = document.createElement("div");
    card.className = "action-item-card storyboard-card";
    if (compactWaitsEnabled && act.type === "wait") {
      card.classList.add("compact-wait-card");
    }
    card.draggable = true;
    card.dataset.index = idx;

    const isMissingSelector =
      act.type === "dragAndDrop"
        ? (!act.sourceSelector || act.sourceSelector.trim() === "") ||
        (!act.targetSelector || act.targetSelector.trim() === "")
        : act.type !== "wait" && act.type !== "navigate" && act.type !== "closePopup" && (!act.selector || act.selector.trim() === "");
    if (isMissingSelector) {
      card.classList.add("needs-selector");
    }

    const badgeClass = `badge-${act.type}`;
    const humanTarget = extractHumanTargetLabel(act);
    act._lastHumanTarget = humanTarget;
    const waitSecVal = ((act.ms || 2000) / 1000).toFixed(1).replace(/\.0$/, "");

    let inlineValueHtml = "";
    if (act.type === "type") {
      const displayVal = (act.text || "").replace(/\n/g, " ↵ ");
      const tagLabel = act.pressEnter ? "입력+엔터" : act.text === "" ? "지우기" : "입력값";
      inlineValueHtml = `
        <div class="storyboard-inline-field storyboard-type-field">
          <span class="storyboard-field-tag">${tagLabel}</span>
          <input type="text" class="storyboard-inline-input" placeholder="비워두면 기존 내용 지우기 (백스페이스)" value="${escapeHtmlAttr(displayVal)}" data-field="text">
        </div>
      `;
    } else if (act.type === "wait") {
      inlineValueHtml = `
        <div class="storyboard-inline-field storyboard-wait-field">
          <span class="storyboard-field-tag">대기</span>
          <input type="number" step="0.5" min="0.1" max="30" class="storyboard-wait-input" value="${waitSecVal}" data-field="waitSec">
          <span class="storyboard-unit">초</span>
        </div>
      `;
    } else if (act.type === "upload") {
      const fileDisplay = act.filePath || act.text || "";
      inlineValueHtml = `
        <div class="storyboard-inline-field storyboard-type-field">
          <span class="storyboard-field-tag">첨부파일</span>
          <input type="text" class="storyboard-inline-input" placeholder="파일 경로 또는 파일명 (예: 샘플문서.pdf)" value="${escapeHtmlAttr(fileDisplay)}" data-field="filePath">
        </div>
      `;
    } else if (act.type === "scroll") {
      const deltaVal = act.deltaY !== undefined ? act.deltaY : 300;
      inlineValueHtml = `
        <div class="storyboard-inline-field storyboard-wait-field">
          <span class="storyboard-field-tag">이동거리</span>
          <input type="number" step="50" class="storyboard-inline-input" style="width:72px;" value="${deltaVal}" data-field="deltaY" title="양수는 아래로, 음수는 위로 스크롤">
          <span class="storyboard-unit">px</span>
        </div>
      `;
    } else if (act.type === "navigate") {
      inlineValueHtml = `
        <div class="storyboard-inline-field storyboard-type-field">
          <span class="storyboard-field-tag">이동 URL</span>
          <input type="text" class="storyboard-inline-input" placeholder="이동할 URL (예: https://...)" value="${escapeHtmlAttr(act.url || "")}" data-field="url">
        </div>
      `;
    } else if (act.type === "selectOption") {
      inlineValueHtml = `
        <div class="storyboard-inline-field storyboard-type-field">
          <span class="storyboard-field-tag">선택값</span>
          <input type="text" class="storyboard-inline-input" placeholder="선택할 옵션 텍스트 또는 value" value="${escapeHtmlAttr(act.text || "")}" data-field="text">
        </div>
      `;
    } else if (act.type === "click" || act.type === "rightclick" || act.type === "hover" || act.type === "dblclick") {
      inlineValueHtml = `
        <div class="storyboard-inline-field storyboard-target-field" title="클릭할 버튼이나 메뉴의 글자를 수정하면 내부 셀렉터가 자동으로 변경됩니다">
          <span class="storyboard-field-tag">대상 글자</span>
          <input type="text" class="storyboard-inline-input storyboard-target-input" placeholder="${isMissingSelector ? "누를 버튼/메뉴 이름 입력 (예: 저장)" : "자동 감지됨 (글자 수정 가능)"}" value="${escapeHtmlAttr(humanTarget)}" data-field="humanTarget">
        </div>
      `;
    }

    const healInfo = act.healedInfo;
    const healBadgeHtml = healInfo
      ? healInfo.type === "ASYNC_WAIT" || healInfo.type === "WAIT_AND_RETRY"
        ? `<span class="action-heal-badge heal-wait btn-inline-icon" title="${escapeHtmlAttr(healInfo.reason || "비동기 작업 완료 자동 대기 적용")}">${uiIcon("clock", "xs")}<span>+${((healInfo.addedWaitMs || 0) / 1000).toFixed(1)}s 자동대기</span></span>`
        : `<span class="action-heal-badge btn-inline-icon" title="AI 자가 복구 (${escapeHtmlAttr(healInfo.type || "")}): ${escapeHtmlAttr(healInfo.reason || "")}">${uiIcon("sparkles", "xs")}<span>자가 복구</span></span>`
      : "";

    card.innerHTML = `
      <div class="action-top-row storyboard-main-row">
        <div class="action-drag-handle" title="드래그하여 순서 변경">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
            <circle cx="9" cy="6" r="2"/><circle cx="15" cy="6" r="2"/>
            <circle cx="9" cy="12" r="2"/><circle cx="15" cy="12" r="2"/>
            <circle cx="9" cy="18" r="2"/><circle cx="15" cy="18" r="2"/>
          </svg>
        </div>
        <span class="action-index">#${idx + 1}</span>
        <select class="action-badge ${badgeClass}" data-field="type">
          <option value="click" ${act.type === "click" ? "selected" : ""}>클릭</option>
          <option value="type" ${act.type === "type" ? "selected" : ""}>입력</option>
          <option value="selectOption" ${act.type === "selectOption" ? "selected" : ""}>선택</option>
          <option value="upload" ${act.type === "upload" ? "selected" : ""}>파일 첨부</option>
          <option value="scroll" ${act.type === "scroll" ? "selected" : ""}>스크롤</option>
          <option value="wait" ${act.type === "wait" ? "selected" : ""}>대기</option>
          <option value="hover" ${act.type === "hover" ? "selected" : ""}>마우스 올리기</option>
          <option value="dragAndDrop" ${act.type === "dragAndDrop" ? "selected" : ""}>드래그 이동</option>
          <option value="rightclick" ${act.type === "rightclick" ? "selected" : ""}>우클릭</option>
          <option value="dblclick" ${act.type === "dblclick" ? "selected" : ""}>더블클릭</option>
          <option value="closePopup" ${act.type === "closePopup" ? "selected" : ""}>팝업 닫기</option>
          <option value="navigate" ${act.type === "navigate" ? "selected" : ""}>페이지 이동</option>
        </select>

        <input type="text" class="storyboard-desc-input" placeholder="단계 설명 (예: '결재' 메뉴 클릭)" value="${escapeHtmlAttr(act.description || "")}" data-field="description">

        ${inlineValueHtml}
        ${healBadgeHtml}

        <div class="action-floating-toolbar">
          <button type="button" class="btn-action-float action-move-up btn-inline-icon" title="위로 이동" ${idx === 0 ? "disabled" : ""}>${uiIcon("chevron-up", "xs")}</button>
          <button type="button" class="btn-action-float action-move-down btn-inline-icon" title="아래로 이동" ${idx === totalActions - 1 ? "disabled" : ""}>${uiIcon("chevron-down", "xs")}</button>
          <span class="cue-floating-sep"></span>
          <button type="button" class="btn-action-float action-dup-btn btn-inline-icon" title="이 단계 복제">${uiIcon("copy", "xs")}<span>복제</span></button>
          <button type="button" class="btn-action-float action-insert-btn btn-inline-icon" title="바로 아래에 새 단계 추가">${uiIcon("plus", "xs")}<span>추가</span></button>
        </div>

        <div class="action-card-controls">
          ${act.type !== "wait" && act.type !== "closePopup" ? `<button type="button" class="action-ctrl-btn btn-toggle-raw-selector" title="고급: 내부 CSS 셀렉터 확인/수정">${uiIcon("settings", "xs")}</button>` : ""}
          <button type="button" class="action-delete-btn" title="이 단계 삭제">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
          </button>
        </div>
      </div>

      ${act.type !== "wait" && act.type !== "closePopup" ? `
      <div class="storyboard-raw-drawer hidden">
        ${act.type === "dragAndDrop" ? `
          <div class="raw-drawer-row">
            <span class="raw-drawer-label">출발 셀렉터</span>
            <input type="text" value="${escapeHtmlAttr(act.sourceSelector || act.selector || "")}" data-field="sourceSelector" placeholder="드래그할 출발 요소 셀렉터">
            <span class="raw-drawer-label">도착 셀렉터</span>
            <input type="text" value="${escapeHtmlAttr(act.targetSelector || "")}" data-field="targetSelector" placeholder="드롭할 대상 영역 셀렉터">
          </div>
        ` : `
          <div class="raw-drawer-row">
            <span class="raw-drawer-label">내부 타겟 셀렉터 (자동 생성됨)</span>
            <input type="text" value="${escapeHtmlAttr(act.selector || "")}" data-field="selector" placeholder="스포이드 또는 대상 글자 입력 시 자동 생성됩니다">
          </div>
        `}
        <div class="raw-drawer-row" style="margin-top:6px;">
          <span class="raw-drawer-label">iframe (선택)</span>
          <input type="text" value="${escapeHtmlAttr(act.iframe || "")}" data-field="iframe" placeholder="예: iframe#content_frame">
          ${act.type === "type" ? `
          <label style="display:inline-flex; align-items:center; gap:5px; font-size:12px; margin-left:8px; cursor:pointer; white-space:nowrap;">
            <input type="checkbox" ${act.pressEnter ? "checked" : ""} data-field="pressEnter">
            <span>입력 후 Enter</span>
          </label>` : ""}
        </div>
      </div>` : ""}
    `;

    const btnToggleRaw = card.querySelector(".btn-toggle-raw-selector");
    const rawDrawer = card.querySelector(".storyboard-raw-drawer");
    if (btnToggleRaw && rawDrawer) {
      btnToggleRaw.addEventListener("click", () => {
        rawDrawer.classList.toggle("hidden");
        btnToggleRaw.classList.toggle("active-toggle", !rawDrawer.classList.contains("hidden"));
      });
    }

    const descInputEl = card.querySelector('[data-field="description"]');
    const selInputEl = card.querySelector('[data-field="selector"]');

    card.querySelectorAll("[data-field]").forEach((input) => {
      input.addEventListener("input", () => {
        const field = input.getAttribute("data-field");
        if (field === "humanTarget") {
          applyHumanTargetLabelChange(act, input.value);
          if (descInputEl) descInputEl.value = act.description || "";
          if (selInputEl) selInputEl.value = act.selector || "";
          card.classList.remove("needs-selector");
        } else if (field === "text") {
          act.text = input.value.replace(/\s*↵\s*/g, "\n");
          if (act.description && /\('[^']*'\)$/.test(act.description)) {
            act.description = act.description.replace(/\('[^']*'\)$/, `('${input.value}')`);
            if (descInputEl) descInputEl.value = act.description;
          }
        } else if (field === "filePath") {
          act.filePath = input.value.trim();
        } else if (field === "deltaY") {
          const dy = parseInt(input.value, 10);
          act.deltaY = !isNaN(dy) ? dy : 300;
        } else if (field === "waitSec") {
          const sec = parseFloat(input.value);
          if (!isNaN(sec) && sec > 0) {
            act.ms = Math.round(sec * 1000);
          }
        } else if (field === "selector" || field === "sourceSelector" || field === "targetSelector") {
          act[field] = input.value;
          if (field === "sourceSelector") act.selector = input.value;
          if (input.value.trim().length > 0) {
            card.classList.remove("needs-selector");
          }
        } else if (field === "description") {
          act.description = input.value;
        }
      });

      input.addEventListener("change", () => {
        const field = input.getAttribute("data-field");
        if (field === "type") {
          act.type = input.value;
          renderActionCards();
        } else if (field === "filePath") {
          act.filePath = input.value.trim();
        } else if (field === "deltaY") {
          const dy = parseInt(input.value, 10);
          act.deltaY = !isNaN(dy) ? dy : 300;
        } else if (field === "waitSec") {
          const sec = parseFloat(input.value);
          act.ms = !isNaN(sec) && sec > 0 ? Math.round(sec * 1000) : 2000;
        }
      });
    });

    // Control Button Listeners
    card.querySelector(".action-move-up").addEventListener("click", () => moveAction(idx, idx - 1));
    card.querySelector(".action-move-down").addEventListener("click", () => moveAction(idx, idx + 1));
    card.querySelector(".action-dup-btn")?.addEventListener("click", () => duplicateAction(idx));
    card.querySelector(".action-insert-btn").addEventListener("click", () => insertActionAt(idx + 1));
    card.querySelector(".action-delete-btn").addEventListener("click", () => deleteAction(idx));

    // HTML5 Drag & Drop
    card.addEventListener("dragstart", (e) => {
      draggedActionIndex = idx;
      card.classList.add("is-dragging");
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", String(idx));
    });

    card.addEventListener("dragover", (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      if (draggedActionIndex !== null && draggedActionIndex !== idx) {
        card.classList.add("drag-over");
      }
    });

    card.addEventListener("dragleave", () => {
      card.classList.remove("drag-over");
    });

    card.addEventListener("drop", (e) => {
      e.preventDefault();
      card.classList.remove("drag-over");
      if (draggedActionIndex !== null && draggedActionIndex !== idx) {
        moveAction(draggedActionIndex, idx);
      }
    });

    card.addEventListener("dragend", () => {
      card.classList.remove("is-dragging");
      document.querySelectorAll(".action-item-card").forEach((c) => c.classList.remove("drag-over"));
      draggedActionIndex = null;
    });

    actionsList.appendChild(card);
  });
}

function getRecordOptionsFromUI() {
  const narEl = document.getElementById("plan-generate-narration-toggle");
  const slideEl = document.getElementById("plan-generate-slide-toggle");
  return {
    generateNarration: narEl ? Boolean(narEl.checked) : true,
    generateSlide: slideEl ? Boolean(slideEl.checked) : true,
  };
}

function syncRecordOptionsUI(opts = null) {
  const targetOpts = opts || currentPlan?.recordOptions || {};
  const narEl = document.getElementById("plan-generate-narration-toggle");
  const slideEl = document.getElementById("plan-generate-slide-toggle");
  if (narEl) narEl.checked = targetOpts.generateNarration !== false;
  if (slideEl) slideEl.checked = targetOpts.generateSlide !== false;
}

function syncRecordOptionsToPlan() {
  if (!currentPlan) return;
  currentPlan.recordOptions = getRecordOptionsFromUI();
}

// 10.5 Sync DOM Card Inputs to currentPlan
function syncCardsToPlan() {
  if (!currentPlan || !currentPlan.actions) return;
  syncRecordOptionsToPlan();
  const cards = actionsList.querySelectorAll(".action-item-card");
  cards.forEach((card) => {
    const idxAttr = card.getAttribute("data-index");
    if (idxAttr === null) return;
    const idx = parseInt(idxAttr, 10);
    const act = currentPlan.actions[idx];
    if (!act) return;
    card.querySelectorAll("input, select, textarea").forEach((inp) => {
      const field = inp.getAttribute("data-field");
      if (!field || field === "humanTarget") return;
      if (field === "waitSec") {
        const sec = parseFloat(inp.value);
        if (!isNaN(sec) && sec > 0) {
          act.ms = Math.round(sec * 1000);
        }
      } else if (inp.type === "checkbox") {
        act[field] = inp.checked;
      } else if (inp.type === "number") {
        act[field] = parseInt(inp.value, 10);
      } else if (field === "text") {
        act.text = inp.value.replace(/\s*↵\s*/g, "\n");
      } else {
        act[field] = inp.value;
        if (field === "sourceSelector") {
          act.selector = inp.value;
        }
      }
    });
    if (act.type === "click" && act.sourceSelector && act.targetSelector) {
      act.type = "dragAndDrop";
    } else if (act.type === "click" && act.filePath) {
      act.type = "upload";
    }
  });
}

function resolveOrAutoGenerateSlug() {
  let slug = (slugInput ? slugInput.value.trim() : "") || currentSlug;
  if (!slug && currentPlan && Array.isArray(currentPlan.actions) && currentPlan.actions.length > 0) {
    const now = new Date();
    const pad2 = (n) => String(n).padStart(2, "0");
    slug = `custom-plan-${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`;
    currentSlug = slug;
    if (slugInput) slugInput.value = slug;
    if (planSlugBadge) planSlugBadge.textContent = `📌 ${slug}`;
  }
  return slug;
}

// 11. Save Plan
async function handleSavePlan(silent = false) {
  const isSilent = typeof silent === "boolean" ? silent : false;
  syncCardsToPlan();
  if (!currentPlan || !Array.isArray(currentPlan.actions) || currentPlan.actions.length === 0) {
    if (!isSilent) void showAppAlert("저장할 액션 플랜이 없습니다. 먼저 스포이드로 시범을 보이거나 액션을 추가해주세요.");
    return false;
  }
  const slug = resolveOrAutoGenerateSlug();
  if (!slug) {
    if (!isSilent) void showAppAlert("시나리오 식별자(Slug)를 입력해주세요.");
    return false;
  }

  try {
    const res = await fetch("/api/scenarios/save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ slug, plan: currentPlan }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      if (!isSilent) void showAppAlert(data?.error || `플랜 저장 실패 (HTTP ${res.status})`);
      return false;
    }
    currentSlug = slug;
    if (planSlugBadge) planSlugBadge.textContent = `📌 ${slug}`;
    updateEditorLockButtonUI();
    if (btnSavePlan) {
      const originalHtml = btnSavePlan.innerHTML;
      btnSavePlan.innerHTML = `${uiIcon("check", "xs")}<span>저장 완료</span>`;
      btnSavePlan.style.background = "var(--ok)";
      btnSavePlan.style.color = "#fff";
      setTimeout(() => {
        btnSavePlan.innerHTML = originalHtml || `${uiIcon("save", "xs")}<span>플랜 저장</span>`;
        btnSavePlan.style.background = "";
        btnSavePlan.style.color = "";
      }, 2000);
    }
    if (!isSilent) {
      void showAppAlert(`'${slug}' 브라우징 플랜이 성공적으로 저장되었습니다!`);
    }
    fetchScenarios();
    return true;
  } catch (err) {
    if (!isSilent) void showAppAlert("저장 실패: " + err.message);
    return false;
  }
}

// 12. Run Pipeline (Record & Edit)
async function handleRunPipeline() {
  syncCardsToPlan();
  const slug = resolveOrAutoGenerateSlug();
  if (!slug) {
    alert("녹화할 시나리오를 선택하거나 액션을 추가해주세요.");
    return;
  }

  // 1. Fetch latest server browse-plan to ensure we don't overwrite with stale memory state
  try {
    const checkRes = await fetch(`/api/scenarios/${slug}`);
    if (checkRes.ok) {
      const details = await checkRes.json();
      if (details && details.browsePlan && (!currentPlan || !currentPlan.actions || currentPlan.actions.length === 0)) {
        currentPlan = details.browsePlan;
        renderActionCards();
      }
    }
  } catch (syncErr) {
    console.warn("Could not sync server plan before run:", syncErr);
  }

  // 1.5. Validate if any non-wait action is missing a selector
  if (currentPlan && currentPlan.actions) {
    const missingActions = currentPlan.actions
      .map((a, i) => ({ act: a, index: i + 1 }))
      .filter(({ act }) => {
        if (act.type === "wait" || act.type === "navigate" || act.type === "closePopup") return false;
        if (act.type === "dragAndDrop" || (act.sourceSelector && act.targetSelector)) {
          return (!act.sourceSelector || act.sourceSelector.trim() === "") ||
            (!act.targetSelector || act.targetSelector.trim() === "");
        }
        return !act.selector || act.selector.trim() === "";
      });

    if (missingActions.length > 0) {
      const summaryList = missingActions
        .slice(0, 3)
        .map(({ index, act }) => `• #${index} [${act.description || act.type}]`)
        .join("\n");
      const moreText = missingActions.length > 3 ? ` 외 ${missingActions.length - 3}개` : "";

      const proceed = await showAppConfirm(
        `⚠️ 다음 ${missingActions.length}개 액션의 셀렉터가 비어 있습니다:\n\n${summaryList}${moreText}\n\n셀렉터가 비어있어도 화면 텍스트로 자동 추론을 시도하지만, 직접 지정하는 것이 가장 정확합니다.\n\n이대로 계속 녹화를 진행하시겠습니까?`
      );

      if (!proceed) {
        // Scroll to the first missing card and focus its selector input
        const firstMissingIndex = missingActions[0].index - 1;
        const targetCard = actionsList.querySelector(`[data-index="${firstMissingIndex}"]`);
        if (targetCard) {
          targetCard.scrollIntoView({ behavior: "smooth", block: "center" });
          const selInput = targetCard.querySelector('[data-field="selector"], [data-field="sourceSelector"]');
          if (selInput) {
            setTimeout(() => selInput.focus(), 300);
          }
        }
        return;
      }
    }
  }

  // 2. Save only if currentPlan is valid
  if (currentPlan && currentPlan.actions && currentPlan.actions.length > 0) {
    const savedOk = await handleSavePlan(true);
    if (!savedOk) {
      void showAppAlert(`'${slug}' 플랜을 저장할 수 없습니다 (잠금 보호 상태이거나 저장 오류).`);
      return;
    }
  }

  switchTab("tab-terminal");
  appendTerminalLog(`🚀 '${slug}' 원클릭 자동 녹화 파이프라인 요청 중...`, "system-line");

  try {
    const recOpts = getRecordOptionsFromUI();
    const res = await fetch("/api/scenarios/record", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        slug,
        headed: headedToggle.checked,
        login: loginToggle.checked,
        generateNarration: recOpts.generateNarration,
        generateSlide: recOpts.generateSlide,
      }),
    });

    const data = await res.json();
    if (!data.success) {
      throw new Error(data.error);
    }
    terminalStatusText.textContent = `실행 중 (${slug})`;
  } catch (err) {
    appendTerminalLog(`❌ 파이프라인 시작 실패: ${err.message}`, "log-error");
  }
}

// 12-2. Run Video Render (Scenario-Isolated Background Remotion Render)
async function handleRenderVideo(targetSlug = null) {
  const slug = targetSlug || slugInput.value.trim() || currentSlug || selectedScenario;
  if (!slug) {
    alert("렌더링할 시나리오를 선택하거나 Slug를 입력해주세요.");
    return;
  }

  // Pre-check scenario details
  const details = scenarioDetailsCache[slug];
  if (details && !details.hasVideo) {
    alert(`'${slug}' 시나리오의 원본 녹화 비디오가 없습니다.\n먼저 [브라우저 녹화 실행] 또는 [즉시 재녹화]로 녹화를 완료해주세요.`);
    return;
  }

  const fps = renderFpsSelect && renderFpsSelect.value === "60" ? 60 : 30;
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

    if (data.task && (data.task.status === "running" || !activeRenderTask)) {
      activeRenderTask = data.task;
    }
    if (Array.isArray(data.queue)) {
      renderQueueList = data.queue;
    }
    updateRenderUI(true);
  } catch (err) {
    alert(`❌ 백그라운드 렌더링 시작 실패: ${err.message}`);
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
    activeRenderTask = data.task || null;
    renderQueueList = Array.isArray(data.queue) ? data.queue : [];
    updateRenderUI(true);
  } catch (err) {
    console.error("Failed to stop background render:", err);
  }
}

function updateRenderUI(forceRebuildCards = false) {
  const isRunning =
    activeRenderTask && (activeRenderTask.status === "running" || activeRenderTask.status === "queued");

  if (btnPlayerRender) {
    if (isRunning && selectedScenario && activeRenderTask.slug === selectedScenario) {
      const pct = Number(activeRenderTask.progress || 0);
      btnPlayerRender.innerHTML = `<svg class="ui-icon-sm"><use href="#ico-clock"></use></svg><span>렌더링 중 (${pct}%)</span>`;
      btnPlayerRender.disabled = true;
    } else if (
      selectedScenario &&
      Array.isArray(renderQueueList) &&
      renderQueueList.some((q) => q && q.slug === selectedScenario)
    ) {
      btnPlayerRender.innerHTML = '<svg class="ui-icon-sm"><use href="#ico-clock"></use></svg><span>대기열 등록됨</span>';
      btnPlayerRender.disabled = true;
    } else if (isRunning) {
      btnPlayerRender.innerHTML = '<svg class="ui-icon-sm"><use href="#ico-film"></use></svg><span>MP4 렌더링 (대기열)</span>';
      btnPlayerRender.disabled = false;
    } else {
      btnPlayerRender.innerHTML = '<svg class="ui-icon-sm"><use href="#ico-film"></use></svg><span>MP4 렌더링</span>';
      btnPlayerRender.disabled = false;
    }
  }

  if (forceRebuildCards) {
    renderScenarioList();
  } else if (isRunning && activeRenderTask.slug) {
    const cardBadge = document.querySelector(
      `.status-tag[data-render-badge="${CSS.escape(activeRenderTask.slug)}"]`
    );
    if (cardBadge) {
      cardBadge.innerHTML = `${uiIcon("clock", "xs")}<span>렌더링 ${activeRenderTask.progress || 0}%</span>`;
    }
  }

  const playerLiveBadge = document.getElementById("player-live-render-badge");
  if (playerLiveBadge && isRunning && activeRenderTask.slug === selectedScenario) {
    playerLiveBadge.innerHTML = `${uiIcon("clock", "xs")}<span>렌더링 ${activeRenderTask.progress || 0}% (${activeRenderTask.fps || 30}fps)</span>`;
  }

  if (!backgroundRenderDock) return;

  if (isRunning) {
    lastDockActivityKind = "render";
    backgroundRenderDock.classList.remove("hidden", "dock-completed", "dock-failed");
    const pct = Math.min(100, Math.max(0, Number(activeRenderTask.progress || 0)));
    if (renderDockTitle) renderDockTitle.textContent = "백그라운드 렌더링 진행 중";
    if (renderDockSlug) renderDockSlug.textContent = activeRenderTask.slug || "-";
    if (renderDockFps) renderDockFps.textContent = `${activeRenderTask.fps || 30}fps`;
    if (renderDockQueue) {
      const qLen = Array.isArray(renderQueueList) ? renderQueueList.length : 0;
      renderDockQueue.textContent = `대기 ${qLen}`;
      renderDockQueue.classList.toggle("hidden", qLen === 0);
    }
    if (renderDockProgressFill) {
      renderDockProgressFill.style.width = `${pct}%`;
    }
    if (renderDockDetail) {
      const framesText =
        activeRenderTask.totalFrames > 0
          ? `${activeRenderTask.renderedFrames || 0}/${activeRenderTask.totalFrames}f`
          : "번들 준비 중";
      renderDockDetail.textContent = `${pct}% (${framesText}) · 다른 시나리오 녹화/편집 가능`;
    }
    if (btnStopRenderDock) {
      btnStopRenderDock.classList.remove("hidden");
      btnStopRenderDock.disabled = false;
    }
    if (btnOpenRenderedDock) btnOpenRenderedDock.classList.add("hidden");
    if (btnDownloadRenderDock) btnDownloadRenderDock.classList.add("hidden");
    if (btnCloseRenderDock) btnCloseRenderDock.classList.add("hidden");
    return;
  }

  if (activeMergeProgressState && activeMergeProgressState.status === "running") {
    lastDockActivityKind = "merge";
    backgroundRenderDock.classList.remove("hidden", "dock-completed", "dock-failed");
    const pct = Math.min(100, Math.max(0, Number(activeMergeProgressState.percent || 0)));
    if (renderDockTitle) renderDockTitle.textContent = "영상 합치기 진행 중";
    if (renderDockSlug) renderDockSlug.textContent = activeMergeProgressState.slug || "merged";
    if (renderDockFps) renderDockFps.textContent = "병합";
    if (renderDockQueue) renderDockQueue.classList.add("hidden");
    if (renderDockProgressFill) {
      renderDockProgressFill.style.width = `${pct}%`;
    }
    if (renderDockDetail) {
      renderDockDetail.textContent = `${pct}% · ${activeMergeProgressState.stage || "병합 처리 중..."}`;
    }
    if (btnStopRenderDock) {
      btnStopRenderDock.classList.remove("hidden");
      btnStopRenderDock.disabled = false;
    }
    if (btnOpenRenderedDock) btnOpenRenderedDock.classList.add("hidden");
    if (btnDownloadRenderDock) btnDownloadRenderDock.classList.add("hidden");
    if (btnCloseRenderDock) btnCloseRenderDock.classList.add("hidden");
    return;
  }

  if (
    lastDockActivityKind === "merge" &&
    activeMergeProgressState &&
    activeMergeProgressState.done &&
    !mergeDockDismissed
  ) {
    const mState = activeMergeProgressState;
    backgroundRenderDock.classList.remove("hidden");
    if (renderDockSlug) renderDockSlug.textContent = mState.slug || "merged";
    if (renderDockFps) renderDockFps.textContent = "병합";
    if (renderDockQueue) renderDockQueue.classList.add("hidden");
    if (btnStopRenderDock) btnStopRenderDock.classList.add("hidden");
    if (btnCloseRenderDock) btnCloseRenderDock.classList.remove("hidden");

    if (mState.status === "completed") {
      backgroundRenderDock.classList.add("dock-completed");
      backgroundRenderDock.classList.remove("dock-failed");
      if (renderDockTitle) renderDockTitle.textContent = "영상 합치기 완료";
      if (renderDockProgressFill) renderDockProgressFill.style.width = "100%";
      const elapsedSec =
        mState.endTime && mState.startTime
          ? ((mState.endTime - mState.startTime) / 1000).toFixed(1)
          : null;
      if (renderDockDetail) {
        renderDockDetail.textContent = elapsedSec
          ? `'${mState.slug}' 합치기 완료 (${elapsedSec}초 소요)`
          : `'${mState.slug}' 합치기 완료`;
      }
      if (btnOpenRenderedDock) {
        btnOpenRenderedDock.classList.remove("hidden");
        btnOpenRenderedDock.dataset.slug = mState.slug;
      }
      if (btnDownloadRenderDock) {
        btnDownloadRenderDock.classList.remove("hidden");
        btnDownloadRenderDock.href = `/api/download/${mState.slug}`;
        btnDownloadRenderDock.download = `${mState.slug}-final.mp4`;
      }
    } else {
      backgroundRenderDock.classList.add("dock-failed");
      backgroundRenderDock.classList.remove("dock-completed");
      if (renderDockTitle) {
        renderDockTitle.textContent =
          mState.status === "stopped" ? "영상 합치기 중지됨" : "영상 합치기 실패";
      }
      if (renderDockDetail) {
        renderDockDetail.textContent =
          mState.stage ||
          (mState.status === "stopped"
            ? `'${mState.slug}' 병합이 중지되었습니다.`
            : `'${mState.slug}' 병합 중 오류가 발생했습니다.`);
      }
      if (btnOpenRenderedDock) btnOpenRenderedDock.classList.add("hidden");
      if (btnDownloadRenderDock) btnDownloadRenderDock.classList.add("hidden");
    }
    return;
  }

  if (lastCompletedRenderTask && renderDockDismissedTaskId !== lastCompletedRenderTask.id) {
    const doneTask = lastCompletedRenderTask;
    backgroundRenderDock.classList.remove("hidden");
    if (renderDockSlug) renderDockSlug.textContent = doneTask.slug || "-";
    if (renderDockFps) renderDockFps.textContent = `${doneTask.fps || 30}fps`;
    if (renderDockQueue) renderDockQueue.classList.add("hidden");
    if (btnStopRenderDock) btnStopRenderDock.classList.add("hidden");
    if (btnCloseRenderDock) btnCloseRenderDock.classList.remove("hidden");

    if (doneTask.status === "completed") {
      backgroundRenderDock.classList.add("dock-completed");
      backgroundRenderDock.classList.remove("dock-failed");
      if (renderDockTitle) renderDockTitle.textContent = "최종 MP4 렌더링 완료";
      if (renderDockProgressFill) renderDockProgressFill.style.width = "100%";
      const elapsedSec =
        doneTask.endTime && doneTask.startTime
          ? ((doneTask.endTime - doneTask.startTime) / 1000).toFixed(1)
          : null;
      if (renderDockDetail) {
        renderDockDetail.textContent = elapsedSec
          ? `'${doneTask.slug}' 합성 완료 (${elapsedSec}초 소요)`
          : `'${doneTask.slug}' 합성 완료`;
      }
      if (btnOpenRenderedDock) {
        btnOpenRenderedDock.classList.remove("hidden");
        btnOpenRenderedDock.dataset.slug = doneTask.slug;
      }
      if (btnDownloadRenderDock) {
        btnDownloadRenderDock.classList.remove("hidden");
        btnDownloadRenderDock.href = `/api/download/${doneTask.slug}`;
        btnDownloadRenderDock.download = `${doneTask.slug}-final.mp4`;
      }
    } else {
      backgroundRenderDock.classList.add("dock-failed");
      backgroundRenderDock.classList.remove("dock-completed");
      if (renderDockTitle) {
        renderDockTitle.textContent =
          doneTask.status === "stopped" ? "백그라운드 렌더링 취소됨" : "백그라운드 렌더링 실패";
      }
      if (renderDockDetail) {
        renderDockDetail.textContent =
          doneTask.status === "stopped"
            ? `'${doneTask.slug}' 렌더링이 취소되었습니다.`
            : `'${doneTask.slug}' 렌더링 중 오류가 발생했습니다.`;
      }
      if (btnOpenRenderedDock) btnOpenRenderedDock.classList.add("hidden");
      if (btnDownloadRenderDock) btnDownloadRenderDock.classList.add("hidden");
    }
    return;
  }

  backgroundRenderDock.classList.add("hidden");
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
          activeRenderTask = d.task || null;
          renderQueueList = Array.isArray(d.queue) ? d.queue : [];
          updateRenderUI(true);
        }
      }).catch(() => {});
      fetch("/api/video-edit/merge/status").then((r) => (r.ok ? r.json() : null)).then((d) => {
        if (d && d.job) {
          activeMergeProgressState = d.job;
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
          activeMergeProgressState = {
            slug: data.slug || activeMergeProgressState?.slug || "merged-demo",
            percent: Number(data.percent ?? 0),
            stage: data.stage || "",
            status: mergeStatus,
            startTime: data.startTime || activeMergeProgressState?.startTime || Date.now(),
            endTime: data.endTime || (isDone ? Date.now() : undefined),
            done: isDone,
          };
          updateStudioInlineProgress("video-merge", data.percent, data.stage, isDone);
          updateRenderUI(isDone);
          return;
        }
        if (!selectedScenario || !data.slug || data.slug === selectedScenario) {
          if (data.jobType === "narration-save" && autoTtsInFlight) {
            return;
          }
          updateStudioInlineProgress(data.jobType, data.percent, data.stage, Boolean(data.done));
        }
        return;
      }
      if (data.type === "render-snapshot") {
        activeRenderTask = data.task || null;
        renderQueueList = Array.isArray(data.queue) ? data.queue : [];
        updateRenderUI(true);
        return;
      }
      if (data.type === "render-progress" || data.type === "render-log") {
        if (data.task) {
          activeRenderTask = data.task;
        } else if (activeRenderTask && (!data.slug || activeRenderTask.slug === data.slug)) {
          if (typeof data.percent === "number") activeRenderTask.progress = data.percent;
          if (typeof data.renderedFrames === "number") activeRenderTask.renderedFrames = data.renderedFrames;
          if (typeof data.totalFrames === "number") activeRenderTask.totalFrames = data.totalFrames;
        }
        if (Array.isArray(data.queue)) {
          renderQueueList = data.queue;
        }
        updateRenderUI(false);
        return;
      }
      if (data.type === "render-status") {
        const rTask = data.task;
        renderQueueList = Array.isArray(data.queue) ? data.queue : [];
        if (rTask && (rTask.status === "running" || rTask.status === "queued")) {
          if (
            rTask.status === "running" ||
            !activeRenderTask ||
            activeRenderTask.status !== "running" ||
            activeRenderTask.id === rTask.id
          ) {
            activeRenderTask = rTask;
          }
          updateRenderUI(true);
        } else if (rTask) {
          lastCompletedRenderTask = rTask;
          if (activeRenderTask && activeRenderTask.id === rTask.id) {
            activeRenderTask = null;
          }
          if (rTask.status === "completed") {
            delete scenarioDetailsCache[rTask.slug];
            fetchScenarios();
            fetchStatus();
            // If the user is currently viewing this exact scenario in Studio and not actively editing/playing, refresh its rendered view
            if (selectedScenario === rTask.slug) {
              const isUserPlaying = videoPlayer && !videoPlayer.paused;
              const isNarrationDirty = Boolean(
                document.getElementById("narration-unapplied-banner") &&
                  !document.getElementById("narration-unapplied-banner").classList.contains("hidden")
              );
              const isUserEditing = (typeof isBlurEditingBusy === "function" && isBlurEditingBusy()) || isNarrationDirty;
              if (!isUserPlaying && !isUserEditing) {
                selectScenario(rTask.slug, "rendered");
              } else {
                fetch(`/api/render/info/${rTask.slug}`)
                  .then((r) => (r.ok ? r.json() : null))
                  .then((rInfo) => {
                    if (rInfo && rInfo.exists && btnDownloadVideo) {
                      btnDownloadVideo.classList.remove("hidden");
                      btnDownloadVideo.href = rInfo.downloadUrl;
                      btnDownloadVideo.download = `${rTask.slug}-final.mp4`;
                      const sizeMb = ((rInfo.fileSizeBytes || 0) / (1024 * 1024)).toFixed(1);
                      btnDownloadVideo.innerHTML = `${uiIcon("download")}<span>다운로드 <small>(${sizeMb}MB)</small></span>`;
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
          if (terminalLoginBanner) terminalLoginBanner.style.display = "flex";
        }
      } else if (data.type === "snapshot") {
        const livePulse = document.getElementById("terminal-live-pulse");
        if (data.task && data.task.logs) {
          if (terminalOutput) terminalOutput.innerHTML = "";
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
              if (data.task.status === "running" && terminalLoginBanner) {
                terminalLoginBanner.style.display = "flex";
              }
            }
          });
          const isRunning = data.task.status === "running";
          if (livePulse) livePulse.classList.toggle("hidden", !isRunning);
          if (btnStopTask) btnStopTask.disabled = !isRunning;
          if (isRunning) {
            terminalStatusText.textContent = `실행 중 (${data.task.slug})`;
          }
        } else {
          if (livePulse) livePulse.classList.add("hidden");
          if (btnStopTask) btnStopTask.disabled = true;
        }
      } else if (data.type === "status") {
        const livePulse = document.getElementById("terminal-live-pulse");
        const isRunning = data.task.status === "running";
        if (livePulse) livePulse.classList.toggle("hidden", !isRunning);
        if (btnStopTask) btnStopTask.disabled = !isRunning;
        if (isRunning) {
          terminalStatusText.textContent = `실행 중 (${data.task.slug})`;
        } else if (data.task.status === "completed") {
          terminalStatusText.textContent = "녹화 완료";
          if (terminalLoginBanner) terminalLoginBanner.style.display = "none";
          if (data.task.slug) {
            delete scenarioDetailsCache[data.task.slug];
            if (currentSlug === data.task.slug) {
              fetch(`/api/scenarios/${encodeURIComponent(data.task.slug)}`)
                .then((r) => (r.ok ? r.json() : null))
                .then((d) => {
                  if (d?.browsePlan && currentSlug === data.task.slug) {
                    currentPlan = JSON.parse(JSON.stringify(d.browsePlan));
                    syncRecordOptionsUI();
                    renderActionCards();
                  }
                })
                .catch(() => {});
            }
          }
          fetchScenarios();
          fetchStatus();
          const wasOnTerminal = document.getElementById("tab-terminal")?.classList.contains("active");
          setTimeout(() => {
            if (data.task.slug) {
              delete scenarioDetailsCache[data.task.slug];
            }
            if (wasOnTerminal && document.getElementById("tab-terminal")?.classList.contains("active")) {
              selectScenario(data.task.slug, "raw");
              switchTab("tab-scenarios");
            }
          }, 1500);
        } else if (data.task.status === "failed") {
          terminalStatusText.textContent = "녹화 실패";
          if (terminalLoginBanner) terminalLoginBanner.style.display = "none";
        } else if (data.task.status === "stopped") {
          terminalStatusText.textContent = "작업 중단됨";
          if (terminalLoginBanner) terminalLoginBanner.style.display = "none";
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
      if (terminalLoginBanner) terminalLoginBanner.style.display = "none";
    }
  } catch (err) {
    appendTerminalLog(`⚠️ 서버 통신 오류: ${err.message}`, "log-error");
  }
}

function appendTerminalLog(text, className = "") {
  if (!terminalOutput) return;
  while (terminalOutput.childElementCount >= 1500) {
    terminalOutput.firstElementChild?.remove();
  }
  const line = document.createElement("div");
  line.className = `terminal-line ${className}`;
  line.textContent = text;
  terminalOutput.appendChild(line);
  terminalOutput.scrollTop = terminalOutput.scrollHeight;
}

// 14. Event Bindings
function bindEvents() {
  if (btnValidateProject) btnValidateProject.addEventListener("click", handleSaveConfig);
  if (btnSavePlan) btnSavePlan.addEventListener("click", () => handleSavePlan(false));
  if (btnRunPipeline) btnRunPipeline.addEventListener("click", handleRunPipeline);
  if (btnPlayerRender) {
    btnPlayerRender.addEventListener("click", () => handleRenderVideo(selectedScenario));
  }
  if (btnStopRenderDock) {
    btnStopRenderDock.addEventListener("click", () => {
      if (
        (!activeRenderTask || activeRenderTask.status !== "running") &&
        activeMergeProgressState?.status === "running"
      ) {
        handleStopVideoMerge();
        return;
      }
      handleStopRender();
    });
  }
  if (btnCloseRenderDock) {
    btnCloseRenderDock.addEventListener("click", () => {
      if (lastCompletedRenderTask) {
        renderDockDismissedTaskId = lastCompletedRenderTask.id;
      }
      mergeDockDismissed = true;
      if (backgroundRenderDock) backgroundRenderDock.classList.add("hidden");
    });
  }
  if (btnOpenRenderedDock) {
    btnOpenRenderedDock.addEventListener("click", () => {
      const targetSlug =
        btnOpenRenderedDock.dataset.slug ||
        (lastDockActivityKind === "merge" ? activeMergeProgressState?.slug : lastCompletedRenderTask?.slug);
      if (targetSlug) {
        switchTab("tab-scenarios");
        selectScenario(targetSlug, "rendered");
      }
    });
  }
  if (btnModeRaw) {
    btnModeRaw.addEventListener("click", () => setVideoMode("raw"));
  }
  if (btnModeRendered) {
    btnModeRendered.addEventListener("click", () => setVideoMode("rendered"));
  }

  // Way A: Live Eyedropper & Action Demonstration Recorder Bindings
  const btnLiveDemoRecorder = document.getElementById("btn-live-demo-recorder");
  const btnConfirmRecorderDone = document.getElementById("btn-confirm-recorder-done");
  const btnUndoRecorderLast = document.getElementById("btn-undo-recorder-last");
  const btnCancelRecorderModal = document.getElementById("btn-cancel-recorder-modal");
  const btnCloseRecorderModal = document.getElementById("btn-close-recorder-modal");

  if (btnLiveDemoRecorder) {
    btnLiveDemoRecorder.addEventListener("click", () => {
      startLiveDemoRecorder();
    });
  }
  if (btnUndoRecorderLast) {
    btnUndoRecorderLast.addEventListener("click", async () => {
      btnUndoRecorderLast.disabled = true;
      let statusUpdated = false;
      try {
        const res = await fetch("/api/recorder/undo", { method: "POST" });
        const data = await res.json();
        if (res.ok && data.status) {
          renderRecorderLiveEvents(data.status);
          statusUpdated = true;
        }
      } catch (err) {
        console.warn("Undo recorder event failed:", err);
      } finally {
        if (!statusUpdated) btnUndoRecorderLast.disabled = false;
      }
    });
  }
  if (btnConfirmRecorderDone) {
    btnConfirmRecorderDone.addEventListener("click", () => {
      finishLiveDemoRecorder();
    });
  }
  if (btnCancelRecorderModal) {
    btnCancelRecorderModal.addEventListener("click", () => {
      cancelLiveDemoRecorder();
    });
  }
  if (btnCloseRecorderModal) {
    btnCloseRecorderModal.addEventListener("click", () => {
      cancelLiveDemoRecorder();
    });
  }

  const pillAiEl = document.getElementById("pill-ai");
  if (pillAiEl) {
    pillAiEl.addEventListener("click", () => {
      openAiUsageModal();
    });
  }

  document.querySelectorAll(".ai-mode-seg-btn").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const targetMode = btn.getAttribute("data-ai-mode");
      if (targetMode === "api" || targetMode === "cli") {
        switchAiExecutionModeQuick(targetMode);
      }
    });
  });

  if (pillGw) {
    pillGw.addEventListener("click", () => {
      switchTab("tab-generator");
      const popover = document.getElementById("record-options-popover");
      const toggleBtn = document.getElementById("btn-toggle-record-options");
      if (popover) popover.classList.remove("hidden");
      if (toggleBtn) toggleBtn.classList.add("active");
      const details = targetBaseUrlInput.closest("details");
      if (details) details.open = true;
      targetBaseUrlInput.focus();
      targetBaseUrlInput.select();
    });
  }

  const pillAuth = document.getElementById("pill-auth");
  const loginModalOverlay = document.getElementById("login-modal-overlay");
  const btnCloseLoginModal = document.getElementById("btn-close-login-modal");
  const btnCancelLoginModal = document.getElementById("btn-cancel-login-modal");
  const btnConfirmLoginDone = document.getElementById("btn-confirm-login-done");
  const loginModalStatusText = document.getElementById("login-modal-status-text");

  const closeLoginModal = () => {
    if (loginModalOverlay) loginModalOverlay.classList.add("hidden");
  };

  if (btnCloseLoginModal) {
    btnCloseLoginModal.addEventListener("click", () => {
      fetch("/api/auth/complete", { method: "POST" }).catch(() => { });
      closeLoginModal();
    });
  }

  if (btnCancelLoginModal) {
    btnCancelLoginModal.addEventListener("click", () => {
      fetch("/api/auth/complete", { method: "POST" }).catch(() => { });
      closeLoginModal();
    });
  }

  if (btnConfirmLoginDone) {
    btnConfirmLoginDone.addEventListener("click", async () => {
      if (loginModalStatusText) {
        loginModalStatusText.textContent = "⏳ 세션 저장 및 브라우저 창 닫는 중...";
      }
      btnConfirmLoginDone.disabled = true;
      try {
        await fetch("/api/auth/complete", { method: "POST" });
      } catch (e) {
        console.error("로그인 완료 신호 전송 실패:", e);
      } finally {
        setTimeout(() => {
          btnConfirmLoginDone.disabled = false;
        }, 1000);
      }
    });
  }

  if (pillAuth) {
    pillAuth.addEventListener("click", () => {
      openAuthSessionModal();
    });
  }

  if (btnAddAction) {
    btnAddAction.addEventListener("click", () => {
      const targetIdx = currentPlan && currentPlan.actions ? currentPlan.actions.length : 0;
      insertActionAt(targetIdx);
    });
  }

  const btnClearPlan = document.getElementById("btn-clear-plan");
  if (btnClearPlan) {
    btnClearPlan.addEventListener("click", () => {
      currentPlan = {
        url: targetBaseUrlInput ? targetBaseUrlInput.value.trim() : "",
        viewport: { width: 1920, height: 1080 },
        requiresLogin: true,
        recordOptions: { generateNarration: true, generateSlide: true },
        actions: [],
      };
      currentSlug = "";
      if (slugInput) slugInput.value = "";
      if (editorScenarioSelect) editorScenarioSelect.value = "";
      if (planSlugBadge) planSlugBadge.textContent = "시나리오 미선택";
      if (explanationText) {
        explanationText.textContent =
          "상단 [브라우저 띄워서 시범 보이기]로 동작을 시연하거나, 드롭다운에서 기존 시나리오를 선택하면 단계별 액션 카드가 표시됩니다.";
      }
      syncRecordOptionsUI();
      renderActionCards();
    });
  }

  if (btnClearTerminal) {
    btnClearTerminal.addEventListener("click", () => {
      if (terminalOutput) terminalOutput.innerHTML = "";
    });
  }

  if (btnStopTask) {
    btnStopTask.addEventListener("click", async () => {
      const origHtml = btnStopTask.innerHTML;
      btnStopTask.disabled = true;
      btnStopTask.textContent = "중단 중...";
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
          btnStopTask.disabled = false;
          btnStopTask.innerHTML = origHtml || `${uiIcon("square", "xs")}<span>작업 중단</span>`;
        }, 800);
      }
    });
  }

  if (btnReRecord) {
    btnReRecord.addEventListener("click", () => {
      if (!selectedScenario) return;
      loadScenarioIntoEditor(selectedScenario, true);
    });
  }

  const planNarToggle = document.getElementById("plan-generate-narration-toggle");
  const planSlideToggle = document.getElementById("plan-generate-slide-toggle");
  const handleRecordOptionToggleChange = () => {
    syncRecordOptionsToPlan();
    if (currentSlug && currentPlan && Array.isArray(currentPlan.actions) && currentPlan.actions.length > 0) {
      void handleSavePlan(true);
    }
  };
  if (planNarToggle) planNarToggle.addEventListener("change", handleRecordOptionToggleChange);
  if (planSlideToggle) planSlideToggle.addEventListener("change", handleRecordOptionToggleChange);

  if (btnDirectRerecord) {
    btnDirectRerecord.addEventListener("click", async () => {
      if (!selectedScenario) {
        void showAppAlert("먼저 재녹화할 시나리오를 선택해주세요.");
        return;
      }
      const slug = selectedScenario;
      const isLocked = Boolean(
        scenarioDetailsCache[slug]?.browsePlan?.locked ||
          allScenariosList.find((x) => x.slug === slug)?.locked
      );
      if (isLocked) {
        void showAppAlert(`🔒 '${slug}' 시나리오는 잠금 보호 상태입니다. 재녹화하려면 먼저 잠금을 해제해주세요.`);
        return;
      }
      const savedOpts =
        currentSlug === slug && currentPlan?.recordOptions
          ? currentPlan.recordOptions
          : scenarioDetailsCache[slug]?.browsePlan?.recordOptions || {};
      stopRealtimeHoldAndAudio();
      await releaseVideoFileLock();
      switchTab("tab-terminal");
      appendTerminalLog(`🚀 '${slug}' 시나리오 즉시 재녹화 파이프라인 요청 중...`, "system-line");
      try {
        const res = await fetch("/api/scenarios/record", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            slug,
            headed: headedToggle ? headedToggle.checked : true,
            login: loginToggle ? loginToggle.checked : false,
            generateNarration: savedOpts.generateNarration !== false,
            generateSlide: savedOpts.generateSlide !== false,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error);
        if (terminalStatusText) terminalStatusText.textContent = `실행 중 (${slug})`;
      } catch (err) {
        restoreVideoFileLockIfReleased();
        appendTerminalLog(`❌ 재녹화 시작 실패: ${err.message}`, "log-error");
      }
    });
  }

  if (editorScenarioSelect) {
    editorScenarioSelect.addEventListener("change", (e) => {
      const slug = e.target.value;
      if (slug) {
        loadScenarioIntoEditor(slug, false);
      }
    });
  }

  if (btnToggleCompactWaits) {
    btnToggleCompactWaits.addEventListener("click", () => {
      compactWaitsEnabled = !compactWaitsEnabled;
      btnToggleCompactWaits.classList.toggle("active-toggle", compactWaitsEnabled);
      btnToggleCompactWaits.textContent = compactWaitsEnabled
        ? "⏳ 대기(WAIT) 간소화"
        : "⏳ 대기(WAIT) 전체 펼침";
      renderActionCards();
    });
  }

  // Scenario Library Search & Filter Chips
  if (scenarioSearchInput) {
    scenarioSearchInput.addEventListener("input", (e) => {
      scenarioSearchQuery = e.target.value || "";
      renderScenarioList();
    });
  }

  scenarioFilterChips.forEach((chip) => {
    chip.addEventListener("click", () => {
      scenarioFilterChips.forEach((c) => c.classList.remove("active"));
      chip.classList.add("active");
      scenarioFilterMode = chip.getAttribute("data-filter") || "all";
      renderScenarioList();
    });
  });

  const scenarioDomainSelect = document.getElementById("scenario-domain-select");
  if (scenarioDomainSelect) {
    scenarioDomainSelect.addEventListener("change", (e) => {
      scenarioDomainFilter = e.target.value || "all";
      renderScenarioList();
    });
  }

  const scenarioLabelSelect = document.getElementById("scenario-label-select");
  if (scenarioLabelSelect) {
    scenarioLabelSelect.addEventListener("change", (e) => {
      scenarioLabelFilter = e.target.value || "all";
      renderScenarioList();
    });
  }

  const scenarioSortSelect = document.getElementById("scenario-sort-select");
  if (scenarioSortSelect) {
    scenarioSortSelect.addEventListener("change", (e) => {
      scenarioSortMode = e.target.value || "recent";
      renderScenarioList();
    });
  }

  const groupModeToggleBtn = document.getElementById("btn-toggle-group-mode");
  if (groupModeToggleBtn) {
    groupModeToggleBtn.addEventListener("click", () => {
      scenarioGroupMode = scenarioGroupMode === "label" ? "domain" : "label";
      try {
        localStorage.setItem("sd_scenario_group_mode", scenarioGroupMode);
      } catch {}
      renderScenarioList();
    });
  }

  const btnRenderAllOutdated = document.getElementById("btn-render-all-outdated");
  if (btnRenderAllOutdated) {
    btnRenderAllOutdated.addEventListener("click", async () => {
      const fps = renderFpsSelect && renderFpsSelect.value === "60" ? 60 : 30;
      btnRenderAllOutdated.disabled = true;
      try {
        const res = await fetch("/api/render/start-outdated", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ fps }),
        });
        const data = await res.json();
        if (!res.ok || !data.success) {
          throw new Error(data.error || "구버전 일괄 렌더링 요청 실패");
        }
        const queuedSlugs = Array.isArray(data.tasks) ? data.tasks.map((t) => t.slug).filter(Boolean) : [];
        const queuedCount = Number(data.queuedCount ?? queuedSlugs.length);
        if (data.task && (data.task.status === "running" || !activeRenderTask)) {
          activeRenderTask = data.task;
        }
        if (Array.isArray(data.queue)) {
          renderQueueList = data.queue;
        }
        if (queuedCount > 0) {
          updateRenderUI(true);
        }
        if (queuedCount === 0) {
          void showAppAlert("현재 재렌더링이 필요한 구버전 시나리오가 없습니다.");
        } else {
          void showAppAlert(
            `🔄 구버전 시나리오 ${queuedCount}건 (${queuedSlugs.join(", ")})을 백그라운드 렌더링 대기열에 등록했습니다.`
          );
          await fetchScenarios();
        }
      } catch (err) {
        void showAppAlert(`❌ 구버전 일괄 재렌더링 오류: ${err.message}`);
      } finally {
        btnRenderAllOutdated.disabled = false;
      }
    });
  }

  // Studio Workspace Sub-Tabs (Moments / Narration / Cut / Blur / JSON)
  studioSubtabBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      switchStudioSubtab(btn.getAttribute("data-subtab"));
    });
  });

  // Video Player Timecode, Playhead & Step Sync (including Real-Time Hold/Stretch Preview)
  if (videoPlayer) {
    videoPlayer.addEventListener("timeupdate", updateVideoPlaybackSync);
    videoPlayer.addEventListener("loadedmetadata", () => {
      stopRealtimeHoldAndAudio();
      updateVideoPlaybackSync();
    });
    videoPlayer.addEventListener("play", () => {
      if (realtimeHoldState.isProgrammaticResume) {
        realtimeHoldState.isProgrammaticResume = false;
        startRealtimePreviewLoop();
        return;
      }
      // If user manually clicked play while a hold was active, complete the current hold and continue forward
      if (realtimeHoldState.active) {
        if (realtimeHoldState.regionIdx >= 0) {
          realtimeHoldState.completedRegions.add(realtimeHoldState.regionIdx);
        }
        realtimeHoldState.active = false;
        realtimeHoldState.isProgrammaticPause = false;
        realtimeHoldState.regionIdx = -1;
        const badgeEl = document.getElementById("live-timewarp-badge");
        if (badgeEl) badgeEl.classList.add("hidden");
      }
      // If playing from the very start of the video, reset completed hold & cue sets
      if ((videoPlayer.currentTime || 0) <= 0.15) {
        realtimeHoldState.completedRegions.clear();
        realtimeHoldState.playedCueIds.clear();
        realtimeHoldState.lastPlayedCueId = null;
      }
      startRealtimePreviewLoop();
    });
    videoPlayer.addEventListener("pause", () => {
      if (realtimeHoldState.isProgrammaticPause || realtimeHoldState.active) {
        realtimeHoldState.isProgrammaticPause = false;
        return;
      }
      // User manually paused playback: preserve completed hold regions so unpausing doesn't re-trigger past holds
      cutPreviewStopRawSec = null;
      stopRealtimeHoldAndAudio(true);
      updateVideoPlaybackSync();
    });
    videoPlayer.addEventListener("seeking", () => {
      if (realtimeHoldState.isProgrammaticSeek) {
        realtimeHoldState.isProgrammaticSeek = false;
        return;
      }
      // Genuine user scrub on native video player controls
      cutPreviewStopRawSec = null;
      realtimeHoldState.active = false;
      realtimeHoldState.isProgrammaticPause = false;
      realtimeHoldState.isProgrammaticResume = false;
      realtimeHoldState.regionIdx = -1;
      if (activePreviewAudio) {
        try {
          activePreviewAudio.pause();
        } catch { }
        activePreviewAudio = null;
      }
      const badgeEl = document.getElementById("live-timewarp-badge");
      if (badgeEl) badgeEl.classList.add("hidden");
      syncCompletedHoldRegionsForSeek(videoPlayer.currentTime || 0, null);
    });
    videoPlayer.addEventListener("ended", () => {
      stopRealtimeHoldAndAudio();
      updateVideoPlaybackSync();
    });
  }

  if (videoSpeedSelect && videoPlayer) {
    videoSpeedSelect.addEventListener("change", () => {
      const spd = parseFloat(videoSpeedSelect.value) || 1.0;
      videoPlayer.playbackRate = spd;
      if (activePreviewAudio) activePreviewAudio.playbackRate = spd;
    });
  }

  if (btnTimelineZoomIn) {
    btnTimelineZoomIn.addEventListener("click", () => {
      const next = timelineZoomLevel < 2 ? timelineZoomLevel + 0.5 : Math.round(timelineZoomLevel * 1.4 * 2) / 2;
      setTimelineZoom(next);
    });
  }
  if (btnTimelineZoomOut) {
    btnTimelineZoomOut.addEventListener("click", () => {
      const next = timelineZoomLevel <= 2 ? timelineZoomLevel - 0.5 : Math.round((timelineZoomLevel / 1.4) * 2) / 2;
      setTimelineZoom(next);
    });
  }
  if (timelineZoomPresetBtns && timelineZoomPresetBtns.length > 0) {
    timelineZoomPresetBtns.forEach((btn) => {
      btn.addEventListener("click", () => {
        const z = parseFloat(btn.getAttribute("data-zoom") || "1");
        setTimelineZoom(z);
      });
    });
  }

  if (timelineBarWrapper && videoPlayer) {
    const getStageRect = () => (timelineVisualBar || timelineBarWrapper).getBoundingClientRect();

    const clientXToRawSec = (clientX) => {
      const rect = getStageRect();
      const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / Math.max(1, rect.width)));
      const details = scenarioDetailsCache[selectedScenario];
      const editPlan = details?.editPlan;
      const narration = details?.narration || editPlan?.narration;
      const isMergedScenario =
        (Array.isArray(narration?.mergedFromSlugs) && narration.mergedFromSlugs.length > 0) ||
        (Array.isArray(details?.browsePlan?.mergedFromSlugs) && details.browsePlan.mergedFromSlugs.length > 0);
      if (!isMergedScenario && editPlan?.totalDurationFrames) {
        const fps = Number(editPlan.fps || 60);
        const compTotalMs = (editPlan.totalDurationFrames / fps) * 1000;
        const targetCompMs =
          currentVideoMode === "rendered" && videoPlayer.duration
            ? ratio * (videoPlayer.duration * 1000)
            : ratio * compTotalMs;
        const targetRawMs = compTimeMsToVideoTimeMs(targetCompMs, editPlan);
        const rawTotalCap =
          editPlan.rawDurationFrames > 0 ? editPlan.rawDurationFrames / fps : videoPlayer.duration || 0;
        return Math.min(rawTotalCap || Math.max(0, targetRawMs / 1000), Math.max(0, targetRawMs / 1000));
      }
      return ratio * (videoPlayer.duration || 0);
    };

    const wheelTarget = timelineScrollViewport || timelineBarWrapper;
    wheelTarget.addEventListener(
      "wheel",
      (e) => {
        if (e.ctrlKey || e.metaKey) {
          e.preventDefault();
          const vpRect = wheelTarget.getBoundingClientRect();
          const cursorOffsetX = Math.max(0, Math.min(vpRect.width, e.clientX - vpRect.left));
          const anchorRatio = (wheelTarget.scrollLeft + cursorOffsetX) / Math.max(1, wheelTarget.scrollWidth);
          const factor = e.deltaY < 0 ? 1.25 : 0.8;
          setTimelineZoom(timelineZoomLevel * factor, anchorRatio, cursorOffsetX);
        }
      },
      { passive: false }
    );

    timelineBarWrapper.addEventListener("mousedown", (e) => {
      if (e.target && e.target.closest && e.target.closest(".timeline-track-labels")) return;
      if (!e.shiftKey || !videoPlayer.duration) return;
      e.preventDefault();
      const startRawSec = clientXToRawSec(e.clientX);
      timelineDragCutState = { startRawSec, moved: false };
    });

    window.addEventListener("mousemove", (e) => {
      if (!timelineDragCutState || !videoPlayer.duration) return;
      timelineDragCutState.moved = true;
      const curRawSec = clientXToRawSec(e.clientX);
      const inSec = Math.min(timelineDragCutState.startRawSec, curRawSec);
      const outSec = Math.max(timelineDragCutState.startRawSec, curRawSec);
      const cutInInput = document.getElementById("cut-in-input");
      const cutOutInput = document.getElementById("cut-out-input");
      if (cutInInput) cutInInput.value = inSec.toFixed(2);
      if (cutOutInput) cutOutInput.value = outSec.toFixed(2);
      updateCutSelectionUI();
    });

    window.addEventListener("mouseup", () => {
      if (timelineDragCutState) {
        setTimeout(() => {
          timelineDragCutState = null;
        }, 30);
      }
    });

    timelineBarWrapper.addEventListener("click", (e) => {
      if (e.target && e.target.closest && e.target.closest(".timeline-track-labels")) return;
      if (!videoPlayer.duration) return;
      if (timelineDragCutState && timelineDragCutState.moved) return;
      const wasPlaying = !videoPlayer.paused || realtimeHoldState.active;
      stopRealtimeHoldAndAudio();
      const rect = getStageRect();
      const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / Math.max(1, rect.width)));
      const details = scenarioDetailsCache[selectedScenario];
      const editPlan = details?.editPlan;
      const narration = details?.narration || editPlan?.narration;
      const isMergedScenario =
        (Array.isArray(narration?.mergedFromSlugs) && narration.mergedFromSlugs.length > 0) ||
        (Array.isArray(details?.browsePlan?.mergedFromSlugs) && details.browsePlan.mergedFromSlugs.length > 0);
      if (currentVideoMode === "raw" && !isMergedScenario && editPlan?.totalDurationFrames) {
        const fps = Number(editPlan.fps || 60);
        const compTotalMs = (editPlan.totalDurationFrames / fps) * 1000;
        const targetCompMs = ratio * compTotalMs;
        const targetRawMs = compTimeMsToVideoTimeMs(targetCompMs, editPlan);
        const targetRawSec = Math.min(videoPlayer.duration, Math.max(0, targetRawMs / 1000));
        syncCompletedHoldRegionsForSeek(targetRawSec, targetCompMs);
        realtimeHoldState.isProgrammaticSeek = true;
        videoPlayer.currentTime = targetRawSec;
      } else {
        realtimeHoldState.isProgrammaticSeek = true;
        videoPlayer.currentTime = ratio * videoPlayer.duration;
      }
      if (wasPlaying) {
        realtimeHoldState.isProgrammaticResume = true;
        videoPlayer.play().catch(() => {
          realtimeHoldState.isProgrammaticResume = false;
        });
      }
      updateVideoPlaybackSync();
    });
  }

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

  if (btnCopyJson && jsonViewerContent) {
    btnCopyJson.addEventListener("click", () => {
      const txt = jsonViewerContent.textContent || "";
      navigator.clipboard.writeText(txt).then(() => {
        const origHtml = btnCopyJson.innerHTML;
        btnCopyJson.innerHTML = `${uiIcon("check", "xs")}<span>복사 완료</span>`;
        setTimeout(() => {
          btnCopyJson.innerHTML = origHtml || `${uiIcon("copy", "xs")}<span>JSON 복사</span>`;
        }, 1500);
      });
    });
  }

  jsonTabBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      updateJsonViewer(btn.getAttribute("data-json"));
    });
  });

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
        if (!selectedScenario || !scenarioDetailsCache[selectedScenario]) return;
        const updated = collectNarrationFromUI({ sortByStartTime: false });
        scenarioDetailsCache[selectedScenario].narration = updated;
        if (scenarioDetailsCache[selectedScenario].editPlan) {
          scenarioDetailsCache[selectedScenario].editPlan.narration = updated;
        }
        renderIntroTocEditor(scenarioDetailsCache[selectedScenario], updated);
        updateVideoPlaybackSync();
        updateJsonViewer("narration");
        markNarrationUnapplied("음성·자막·목차 표시 설정이 변경되었습니다. 영상에 반영하려면 [지금 영상에 즉시 반영]을 눌러주세요.", {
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
  const btnToggleCutEditor = document.getElementById("btn-toggle-cut-editor");
  if (btnToggleCutEditor) {
    btnToggleCutEditor.addEventListener("click", () => toggleCutEditorBar());
  }
  const btnCloseCutEditor = document.getElementById("btn-close-cut-editor");
  if (btnCloseCutEditor) {
    btnCloseCutEditor.addEventListener("click", () => toggleCutEditorBar(false));
  }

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

  const btnToggleIntroTocDrawer = document.getElementById("btn-toggle-intro-toc-drawer");
  if (btnToggleIntroTocDrawer) {
    btnToggleIntroTocDrawer.addEventListener("click", () => {
      const tocEl = document.getElementById("narration-intro-toc-editor");
      if (!tocEl) return;
      isIntroTocDrawerOpen = !isIntroTocDrawerOpen;
      tocEl.classList.toggle("hidden", !isIntroTocDrawerOpen);
      btnToggleIntroTocDrawer.classList.toggle("active", isIntroTocDrawerOpen);
      btnToggleIntroTocDrawer.innerHTML = `<svg class="ui-icon-sm"><use href="#ico-file-text"></use></svg><span>오프닝 목차</span> <span class="drawer-caret">${isIntroTocDrawerOpen ? "▴" : "▾"}</span>`;
    });
  }

  const btnToggleBrandDrawer = document.getElementById("btn-toggle-brand-drawer");
  if (btnToggleBrandDrawer) {
    btnToggleBrandDrawer.addEventListener("click", () => {
      const brandEl = document.getElementById("narration-site-brand-bar");
      if (!brandEl) return;
      isSiteBrandDrawerOpen = !isSiteBrandDrawerOpen;
      if (isSiteBrandDrawerOpen) {
        isSiteBrandEditorExpanded = true;
      }
      const details = scenarioDetailsCache[selectedScenario];
      renderSiteBrandBar(details, details?.narration);
    });
  }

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

  // Rendered Video Chapter Merger Bindings
  const btnToggleMergeDrawer = document.getElementById("btn-toggle-merge-drawer");
  if (btnToggleMergeDrawer) {
    btnToggleMergeDrawer.addEventListener("click", () => toggleMergeDrawer());
  }

  // Disk Storage Optimizer Bindings
  const btnToggleStorageDrawer = document.getElementById("btn-toggle-storage-drawer");
  if (btnToggleStorageDrawer) {
    btnToggleStorageDrawer.addEventListener("click", () => toggleStorageDrawer());
  }

  const btnRefreshStorageStats = document.getElementById("btn-refresh-storage-stats");
  if (btnRefreshStorageStats) {
    btnRefreshStorageStats.addEventListener("click", () => loadStorageStats());
  }

  const btnExecuteStorageCleanup = document.getElementById("btn-execute-storage-cleanup");
  if (btnExecuteStorageCleanup) {
    btnExecuteStorageCleanup.addEventListener("click", async () => {
      stopRealtimeHoldAndAudio();
      await releaseVideoFileLock();
      try {
        await handleExecuteStorageCleanup();
      } finally {
        restoreVideoFileLockIfReleased();
      }
    });
  }

  for (const chkId of [
    "chk-storage-hardlinks",
    "chk-storage-temp",
    "chk-storage-orphan",
    "chk-storage-undo",
  ]) {
    const chkEl = document.getElementById(chkId);
    if (chkEl) {
      chkEl.addEventListener("change", updateSelectedStorageReclaimUI);
    }
  }
  loadStorageStats();

  const btnClearMergeQueue = document.getElementById("btn-clear-merge-queue");
  if (btnClearMergeQueue) {
    btnClearMergeQueue.addEventListener("click", clearMergeQueue);
  }

  const btnExecuteVideoMerge = document.getElementById("btn-execute-video-merge");
  if (btnExecuteVideoMerge) {
    btnExecuteVideoMerge.addEventListener("click", handleExecuteVideoMerge);
  }
  const btnStopVideoMerge = document.getElementById("btn-stop-video-merge");
  if (btnStopVideoMerge) {
    btnStopVideoMerge.addEventListener("click", handleStopVideoMerge);
  }

  // Scenario Library Sidebar Collapse / Expand Toggle
  const scenariosGridEl = document.getElementById("scenarios-grid");
  const btnCollapseLibrary = document.getElementById("btn-collapse-library");
  const btnExpandLibrary = document.getElementById("btn-expand-library");

  const applyLibraryCollapsed = (collapsed) => {
    if (!scenariosGridEl) return;
    scenariosGridEl.classList.toggle("library-collapsed", Boolean(collapsed));
    if (btnExpandLibrary) {
      btnExpandLibrary.classList.toggle("hidden", !collapsed);
    }
    localStorage.setItem("screen_demo_library_collapsed", collapsed ? "true" : "false");
  };

  if (localStorage.getItem("screen_demo_library_collapsed") === "true") {
    applyLibraryCollapsed(true);
  }

  if (btnCollapseLibrary) {
    btnCollapseLibrary.addEventListener("click", () => {
      applyLibraryCollapsed(true);
      requestAnimationFrame(autoFitStudioLeftWidth);
    });
  }
  if (btnExpandLibrary) {
    btnExpandLibrary.addEventListener("click", () => {
      applyLibraryCollapsed(false);
      requestAnimationFrame(autoFitStudioLeftWidth);
    });
  }
  document.querySelectorAll('[data-tab="tab-scenarios"]').forEach((tabBtn) => {
    tabBtn.addEventListener("click", () => setTimeout(autoFitStudioLeftWidth, 40));
  });

  // Side-by-Side Wide Studio Layout Toggle & Draggable Splitter
  const playerStudioSplitEl = document.getElementById("player-studio-split");
  const btnToggleStudioLayout = document.getElementById("btn-toggle-studio-layout");
  const studioSplitResizer = document.getElementById("studio-split-resizer");

  const autoFitStudioLeftWidth = () => {
    if (!playerStudioSplitEl || playerStudioSplitEl.classList.contains("layout-stacked")) return;
    const cuesEl = document.getElementById("narration-cues-container");
    const active = document.activeElement;
    if (
      autoTtsInFlight ||
      (cuesEl && active && cuesEl.contains(active) && (active.tagName === "TEXTAREA" || active.tagName === "INPUT"))
    ) {
      return;
    }
    const customPct = parseFloat(localStorage.getItem("screen_demo_studio_left_custom_pct") || "NaN");
    if (Number.isFinite(customPct) && customPct >= 36 && customPct <= 72) {
      playerStudioSplitEl.style.setProperty("--studio-left-width", `${customPct.toFixed(1)}%`);
      return;
    }
    const splitRect = playerStudioSplitEl.getBoundingClientRect();
    if (splitRect.width <= 600 || splitRect.height <= 300) return;
    const modeBarEl = document.getElementById("video-mode-container");
    const timelineSectionEl = playerStudioSplitEl.querySelector(".timeline-visual-section");
    const unappliedBannerEl = document.getElementById("narration-unapplied-banner");
    const modeH = modeBarEl ? modeBarEl.getBoundingClientRect().height : 40;
    const timelineH = timelineSectionEl ? timelineSectionEl.getBoundingClientRect().height : 185;
    const bannerH =
      unappliedBannerEl && !unappliedBannerEl.classList.contains("hidden")
        ? unappliedBannerEl.getBoundingClientRect().height + 6
        : 0;
    const availVideoH = Math.max(200, splitRect.height - modeH - timelineH - bannerH - 4);
    const idealLeftPx = availVideoH * (16 / 9) + 8;
    const minRightPx = 485;
    const maxAllowedLeftPx = Math.max(420, splitRect.width - minRightPx);
    const targetLeftPx = Math.min(maxAllowedLeftPx, idealLeftPx);
    const idealPct = Math.min(64, Math.max(42, (targetLeftPx / splitRect.width) * 100));
    playerStudioSplitEl.style.setProperty("--studio-left-width", `${idealPct.toFixed(1)}%`);
    requestAnimationFrame(() => updateLiveVideoBlurOverlay());
  };

  const applyStudioLayoutMode = (mode) => {
    if (!playerStudioSplitEl) return;
    const isStacked = mode === "stacked";
    playerStudioSplitEl.classList.toggle("layout-stacked", isStacked);
    if (btnToggleStudioLayout) {
      btnToggleStudioLayout.classList.toggle("active", !isStacked);
      btnToggleStudioLayout.innerHTML = `<svg class="ui-icon-sm"><use href="#ico-panel-left"></use></svg><span>${
        isStacked ? "상하 뷰" : "와이드 뷰"
      }</span>`;
    }
    localStorage.setItem("screen_demo_studio_layout", isStacked ? "stacked" : "split");
    if (!isStacked) {
      requestAnimationFrame(autoFitStudioLeftWidth);
    } else {
      requestAnimationFrame(() => updateLiveVideoBlurOverlay());
    }
  };

  const savedLayoutMode = localStorage.getItem("screen_demo_studio_layout") || "split";
  applyStudioLayoutMode(savedLayoutMode);
  window.addEventListener("resize", () => requestAnimationFrame(autoFitStudioLeftWidth));
  if (typeof ResizeObserver === "function" && playerStudioSplitEl) {
    const ro = new ResizeObserver(() => requestAnimationFrame(autoFitStudioLeftWidth));
    const tlSec = playerStudioSplitEl.querySelector(".timeline-visual-section");
    if (tlSec) ro.observe(tlSec);
    const bannerEl = document.getElementById("narration-unapplied-banner");
    if (bannerEl) ro.observe(bannerEl);
  }
  setTimeout(autoFitStudioLeftWidth, 120);

  if (btnToggleStudioLayout) {
    btnToggleStudioLayout.addEventListener("click", () => {
      const currentlyStacked = playerStudioSplitEl && playerStudioSplitEl.classList.contains("layout-stacked");
      applyStudioLayoutMode(currentlyStacked ? "split" : "stacked");
    });
  }

  if (studioSplitResizer && playerStudioSplitEl) {
    let isDraggingSplit = false;

    studioSplitResizer.addEventListener("mousedown", (e) => {
      if (playerStudioSplitEl.classList.contains("layout-stacked")) return;
      isDraggingSplit = true;
      studioSplitResizer.classList.add("dragging");
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";
      e.preventDefault();
    });

    window.addEventListener("mousemove", (e) => {
      if (!isDraggingSplit || !playerStudioSplitEl) return;
      const rect = playerStudioSplitEl.getBoundingClientRect();
      if (rect.width <= 400) return;
      const relX = e.clientX - rect.left;
      const pct = Math.min(72, Math.max(36, (relX / rect.width) * 100));
      playerStudioSplitEl.style.setProperty("--studio-left-width", `${pct.toFixed(1)}%`);
      localStorage.setItem("screen_demo_studio_left_custom_pct", pct.toFixed(1));
    });

    window.addEventListener("mouseup", () => {
      if (!isDraggingSplit) return;
      isDraggingSplit = false;
      studioSplitResizer.classList.remove("dragging");
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    });

    studioSplitResizer.addEventListener("dblclick", () => {
      localStorage.removeItem("screen_demo_studio_left_custom_pct");
      autoFitStudioLeftWidth();
    });
  }

  // Terminal Enter & Interactive Input Bindings
  if (btnBannerEnter) {
    btnBannerEnter.addEventListener("click", () => {
      sendTerminalInput("\n");
    });
  }

  if (btnTerminalSend) {
    btnTerminalSend.addEventListener("click", () => {
      const val = terminalInputText ? terminalInputText.value : "";
      if (terminalInputText) terminalInputText.value = "";
      sendTerminalInput(val ? val + "\n" : "\n");
    });
  }

  if (terminalInputText) {
    terminalInputText.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        const val = terminalInputText.value;
        terminalInputText.value = "";
        sendTerminalInput(val ? val + "\n" : "\n");
      }
    });
  }

  if (terminalOutput) {
    terminalOutput.addEventListener("click", () => {
      if (terminalInputText) terminalInputText.focus();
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
        activeEl !== terminalInputText
      ) {
        return;
      }

      const terminalTab = document.getElementById("tab-terminal");
      if (terminalTab && terminalTab.classList.contains("active")) {
        const isButton = activeEl && activeEl.tagName === "BUTTON";
        if (!isButton) {
          e.preventDefault();
          const val = terminalInputText ? terminalInputText.value : "";
          if (terminalInputText) terminalInputText.value = "";
          sendTerminalInput(val ? val + "\n" : "\n");
        }
      }
    }
  });

  // Tab 1 slim record-options popover toggle
  const btnToggleRecordOpts = document.getElementById("btn-toggle-record-options");
  const recordOptsPopover = document.getElementById("record-options-popover");
  if (btnToggleRecordOpts && recordOptsPopover) {
    btnToggleRecordOpts.addEventListener("click", () => {
      const willOpen = recordOptsPopover.classList.contains("hidden");
      recordOptsPopover.classList.toggle("hidden", !willOpen);
      btnToggleRecordOpts.classList.toggle("active", willOpen);
    });
  }

  // Moments tab mini search & zoom filter
  const momentsSearchInput = document.getElementById("moments-search-input");
  const momentsFilterChips = document.getElementById("moments-filter-chips");
  let activeMomentsFilter = "all";

  const applyMomentsStepFilter = () => {
    if (!momentsStepList) return;
    const q = (momentsSearchInput?.value || "").trim().toLowerCase();
    const cards = momentsStepList.querySelectorAll(".moment-step-card");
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

  // Studio editor keyboard shortcuts & cheat-sheet modal
  const shortcutsModal = document.getElementById("modal-shortcuts-help");
  const btnOpenShortcuts = document.getElementById("btn-open-shortcuts-modal");
  const btnCloseShortcuts = document.getElementById("btn-close-shortcuts-modal");

  const toggleShortcutsModal = (forceOpen) => {
    if (!shortcutsModal) return;
    const willOpen = typeof forceOpen === "boolean" ? forceOpen : shortcutsModal.classList.contains("hidden");
    shortcutsModal.classList.toggle("hidden", !willOpen);
  };

  if (btnOpenShortcuts) {
    btnOpenShortcuts.addEventListener("click", () => toggleShortcutsModal(true));
  }
  if (btnCloseShortcuts) {
    btnCloseShortcuts.addEventListener("click", () => toggleShortcutsModal(false));
  }
  if (shortcutsModal) {
    shortcutsModal.addEventListener("click", (e) => {
      if (e.target === shortcutsModal) toggleShortcutsModal(false);
    });
  }

  document.addEventListener("keydown", (e) => {
    const activeEl = document.activeElement;
    const isTyping =
      activeEl &&
      (activeEl.tagName === "INPUT" ||
        activeEl.tagName === "TEXTAREA" ||
        activeEl.tagName === "SELECT" ||
        activeEl.isContentEditable);

    if (document.querySelector(".fluent-dialog-overlay")) {
      return;
    }

    if (e.key === "Escape") {
      if (shortcutsModal && !shortcutsModal.classList.contains("hidden")) {
        toggleShortcutsModal(false);
        return;
      }
      const openOverlay = Array.from(document.querySelectorAll(".login-modal-overlay")).find(
        (el) => !el.classList.contains("hidden")
      );
      if (openOverlay) {
        openOverlay.classList.add("hidden");
        return;
      }
    }

    if (isTyping || e.ctrlKey || e.metaKey || e.altKey) return;

    const scenariosTab = document.getElementById("tab-scenarios");
    if (!scenariosTab || !scenariosTab.classList.contains("active")) return;

    if (e.key === "?") {
      e.preventDefault();
      toggleShortcutsModal();
      return;
    }

    const hasOtherModalOpen = Array.from(document.querySelectorAll(".login-modal-overlay")).some(
      (el) => el !== shortcutsModal && !el.classList.contains("hidden")
    );
    if (hasOtherModalOpen) return;
    if (shortcutsModal && !shortcutsModal.classList.contains("hidden")) return;

    if (e.code === "Space" && videoPlayer && videoPlayer.src) {
      e.preventDefault();
      if (realtimeHoldState.active) {
        stopRealtimeHoldAndAudio(true);
        updateVideoPlaybackSync();
      } else if (videoPlayer.paused) {
        videoPlayer.play().catch(() => {});
      } else {
        videoPlayer.pause();
      }
      return;
    }

    if ((e.code === "ArrowLeft" || e.code === "ArrowRight") && videoPlayer && videoPlayer.duration) {
      e.preventDefault();
      const step = e.shiftKey ? 5 : 1;
      const next = e.code === "ArrowLeft" ? videoPlayer.currentTime - step : videoPlayer.currentTime + step;
      videoPlayer.currentTime = Math.max(0, Math.min(videoPlayer.duration, next));
      return;
    }

    if (!e.shiftKey && (e.code === "KeyI" || e.code === "KeyO")) {
      const blurPane = document.getElementById("subtab-blur");
      const isBlurActive = blurPane && blurPane.classList.contains("active");
      const targetBtnId =
        e.code === "KeyI"
          ? isBlurActive
            ? "btn-set-blur-time-in"
            : "btn-set-cut-in"
          : isBlurActive
          ? "btn-set-blur-time-out"
          : "btn-set-cut-out";
      const targetBtn = document.getElementById(targetBtnId);
      if (targetBtn && !targetBtn.disabled) {
        e.preventDefault();
        targetBtn.click();
      }
    }
  });

  // Auto-refresh scenario list & active scenario when browser window regains focus (e.g. after CLI recording)
  window.addEventListener("focus", () => {
    fetchScenarios();
  });

  document.getElementById("btn-close-snapshot-modal")?.addEventListener("click", () => {
    document.getElementById("snapshot-modal-overlay")?.classList.add("hidden");
  });
  document.getElementById("btn-toggle-lock-plan")?.addEventListener("click", () => {
    const targetSlug = currentSlug || selectedScenario || slugInput?.value?.trim() || "";
    if (!targetSlug) {
      alert("먼저 시나리오를 선택해주세요.");
      return;
    }
    const isLocked = Boolean(currentPlan?.locked || allScenariosList.find((x) => x.slug === targetSlug)?.locked);
    toggleScenarioLock(targetSlug, !isLocked);
  });
  document.getElementById("btn-open-snapshots")?.addEventListener("click", () => {
    const targetSlug = currentSlug || selectedScenario || slugInput?.value?.trim() || "";
    openSnapshotRestoreModal(targetSlug);
  });
}

// ── Narration Style Guide Learning & Quality Lint UI ─────────────────────────────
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
      alert(`${data.scannedScenarios}개 수정 이력 시나리오에서 예시 ${data.extractedExamplesCount}쌍과 용어 사전을 학습했습니다.`);
    } catch (err) {
      alert(`스타일 추출 실패: ${err.message}`);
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
      alert("스타일 가이드가 저장되었습니다. 다음 [AI 대본 생성]부터 자동 반영됩니다.");
    } catch (err) {
      alert(`저장 실패: ${err.message}`);
    }
  });
}
