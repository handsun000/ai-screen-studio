import {
  escapeHtmlAttr,
  initTheme,
  applyTheme,
  showAppAlert,
  showAppConfirm,
} from "./modules/dialogs.js";
import { initAppUpdateWidget } from "./modules/app-update.js";
import { createBlurEditorController } from "./modules/blur-editor.js";
import {
  loadStorageStats,
  updateSelectedStorageReclaimUI,
  toggleStorageDrawer,
  handleExecuteStorageCleanup,
} from "./modules/storage-optimizer.js";

import {
  studioState,
  bindStudioStateAccessors,
  uiIcon,
  markLocalScenarioMutation,
  formatTimecode,
  isPasswordLikeAction,
  collectKnownPasswords,
  redactPasswordString,
} from "./modules/studio-state.js";
import {
  isMergedScenarioDetails,
  playerSecToRawSec,
} from "./modules/timeline-adapter.js";
import { createSettingsAiController } from "./modules/settings-ai-modal.js";
import { createScenarioListController } from "./modules/scenario-list.js";
import { createMergeQueueController } from "./modules/merge-queue.js";
import { createVideoCutEditorController } from "./modules/video-cut-editor.js";
import { createTimelinePlayerController } from "./modules/timeline-player.js";
import { createBrandTocController } from "./modules/brand-toc-editor.js";
import { createNarrationStudioController } from "./modules/narration-studio.js";
import { createPlanEditorController } from "./modules/plan-editor.js";
import { createRenderTerminalController } from "./modules/render-terminal.js";

// State Management
let currentPlan = null;
let currentSlug = "";
let currentExplanation = "";
let selectedScenario = null;
let scenarioDetailsCache = {};
let currentProjectAnalysis = null;
let allScenariosList = [];
let videoMergeQueue = [];
const recentLocalMutationAt = studioState.recentLocalMutationAt;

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
let activeMergeProgressState = null;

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

const settingsAi = createSettingsAiController({
  getTargetBaseUrlInput: () => targetBaseUrlInput,
  getBtnValidateProject: () => btnValidateProject,
  getProjectStatusBadge: () => projectStatusBadge,
  getProjectStatusText: () => projectStatusText,
  getPillProjectName: () => pillProjectName,
  getPillGw: () => pillGw,
  switchTab: (tabId) => switchTab(tabId),
  setProjectAnalysis: (analysis) => {
    currentProjectAnalysis = analysis;
  },
  alert: (msg) => window.alert(msg),
});

const scenarioList = createScenarioListController({
  isAutoTtsBusy: () => narrationStudio.isAutoTtsBusy(),
  isBlurEditingBusy: () => isBlurEditingBusy(),
  getLastAutoSaveAt: () => getLastAutoSaveAt(),
  loadBlurRegionsForScenario: (slug, blurs) => loadBlurRegionsForScenario(slug, blurs),
  populateInsertSourceSelect: () => populateInsertSourceSelect(),
  selectScenario: (slug, mode) => selectScenario(slug, mode),
  toggleScenarioInMergeQueue: (slug) => toggleScenarioInMergeQueue(slug),
  renderMergeQueueUI: () => renderMergeQueueUI(),
  releaseVideoFileLock: (slug) => releaseVideoFileLock(slug),
  restoreVideoFileLockIfReleased: () => restoreVideoFileLockIfReleased(),
  renderActionCards: () => renderActionCards(),
  syncRecordOptionsUI: () => syncRecordOptionsUI(),
  updateEditorLockButtonUI: () => updateEditorLockButtonUI(),
  toggleScenarioLock: (slug, locked) => toggleScenarioLock(slug, locked),
  openSnapshotRestoreModal: (slug) => openSnapshotRestoreModal(slug),
  switchTab: (tabId) => switchTab(tabId),
  updateRenderUI: (force) => updateRenderUI(force),
});
const fetchScenarios = () => scenarioList.fetchScenarios();
const renderScenarioList = () => scenarioList.renderScenarioList();
const loadScenarioIntoEditor = (slug, switchToEditorTab = true) =>
  scenarioList.loadScenarioIntoEditor(slug, switchToEditorTab);

const mergeQueue = createMergeQueueController({
  renderScenarioList: () => renderScenarioList(),
  fetchScenarios: () => fetchScenarios(),
  selectScenario: (slug, mode) => selectScenario(slug, mode),
  updateRenderUI: (force) => updateRenderUI(force),
  onMergeStarted: () => renderTerminal.markMergeStarted(),
});
const toggleScenarioInMergeQueue = (slug) => mergeQueue.toggleScenarioInMergeQueue(slug);
const renderMergeQueueUI = () => mergeQueue.renderMergeQueueUI();
const handleStopVideoMerge = () => mergeQueue.handleStopVideoMerge();
const positionMergeDrawer = () => mergeQueue.positionMergeDrawer();

const videoCutEditor = createVideoCutEditorController({
  getCurrentRawVideoTimeSec: () => getCurrentRawVideoTimeSec(),
  syncScenarioTimelineInMemory: (details) => syncScenarioTimelineInMemory(details),
  loadBlurRegionsForScenario: (slug, blurs) => loadBlurRegionsForScenario(slug, blurs),
  updateRenderUI: (force) => updateRenderUI(force),
  setVideoMode: (mode, details) => setVideoMode(mode, details),
  stopRealtimeHoldAndAudio: (keep) => stopRealtimeHoldAndAudio(keep),
  syncCompletedHoldRegionsForSeek: (rawSec, compMs) => syncCompletedHoldRegionsForSeek(rawSec, compMs),
  updateVideoPlaybackSync: () => updateVideoPlaybackSync(),
  releaseVideoFileLock: () => releaseVideoFileLock(),
  restoreVideoFileLockIfReleased: () => restoreVideoFileLockIfReleased(),
  renderTimelineVisual: (details) => renderTimelineVisual(details),
  renderMomentsStepList: (details) => renderMomentsStepList(details),
  renderNarrationStudio: (details) => renderNarrationStudio(details),
  updateJsonViewer: (tab) => updateJsonViewer(tab),
  fetchScenarios: () => fetchScenarios(),
  switchStudioSubtab: (id) => switchStudioSubtab(id),
  setProgrammaticSeek: (v) => { realtimeHoldState.isProgrammaticSeek = v; },
  setProgrammaticResume: (v) => { realtimeHoldState.isProgrammaticResume = v; },
});
const toggleCutEditorBar = (forceOpen = null) => videoCutEditor.toggleCutEditorBar(forceOpen);
const updateCutSelectionUI = () => videoCutEditor.updateCutSelectionUI();
const updateExtendMarkerUI = () => videoCutEditor.updateExtendMarkerUI();
const applyVideoEditResultAndResumePlayback = (slug, data, wasRenderedMode, resumeRawSec) =>
  videoCutEditor.applyVideoEditResultAndResumePlayback(slug, data, wasRenderedMode, resumeRawSec);
const handleClearCutRange = (clearQueue = false) => videoCutEditor.handleClearCutRange(clearQueue);
const handleClearExtend = () => videoCutEditor.handleClearExtend();
const handleClearInsert = () => videoCutEditor.handleClearInsert();
const populateInsertSourceSelect = () => videoCutEditor.populateInsertSourceSelect();
const startStudioInlineProgress = (jobType, initialStage) =>
  videoCutEditor.startStudioInlineProgress(jobType, initialStage);
const updateStudioInlineProgress = (jobType, percent, stage, done) =>
  videoCutEditor.updateStudioInlineProgress(jobType, percent, stage, done);
const stopStudioInlineProgress = (jobType, completed) =>
  videoCutEditor.stopStudioInlineProgress(jobType, completed);

const timelinePlayer = createTimelinePlayerController({
  updatePlayerStatusAndModeBadges: (d, rInfo) => updatePlayerStatusAndModeBadges(d, rInfo),
  updateLiveVideoBlurOverlay: (rawSec, compMs) => updateLiveVideoBlurOverlay(rawSec, compMs),
  updateCutSelectionUI: () => updateCutSelectionUI(),
  updateExtendMarkerUI: () => updateExtendMarkerUI(),
});
const releaseVideoFileLock = () => timelinePlayer.releaseVideoFileLock();
const restoreVideoFileLockIfReleased = () => timelinePlayer.restoreVideoFileLockIfReleased();
const setVideoMode = (mode, details = null, renderInfo = null) =>
  timelinePlayer.setVideoMode(mode, details, renderInfo);
const stopRealtimeHoldAndAudio = (preserve = false) => timelinePlayer.stopRealtimeHoldAndAudio(preserve);
const syncCompletedHoldRegionsForSeek = (rawTimeSec, compTimeMs = null) =>
  timelinePlayer.syncCompletedHoldRegionsForSeek(rawTimeSec, compTimeMs);
const syncScenarioTimelineInMemory = (details) => timelinePlayer.syncScenarioTimelineInMemory(details);
const startRealtimePreviewLoop = () => timelinePlayer.startRealtimePreviewLoop();
const updateVideoPlaybackSync = () => timelinePlayer.updateVideoPlaybackSync();
const scrollTimelineToCompMs = (compMs, center = true) =>
  timelinePlayer.scrollTimelineToCompMs(compMs, center);
const renderTimelineVisual = (details) => timelinePlayer.renderTimelineVisual(details);
const renderMomentsStepList = (details) => timelinePlayer.renderMomentsStepList(details);

const brandToc = createBrandTocController({
  isBlurEditingBusy: () => isBlurEditingBusy(),
  loadBlurRegionsForScenario: (slug, blurs) => loadBlurRegionsForScenario(slug, blurs),
  markNarrationUnapplied: (reason, options) => markNarrationUnapplied(reason, options),
  clearNarrationUnapplied: () => clearNarrationUnapplied(),
  setVideoMode: (mode, details) => setVideoMode(mode, details),
  renderNarrationStudio: (details, focusIdx) => renderNarrationStudio(details, focusIdx),
  renderTimelineVisual: (details) => renderTimelineVisual(details),
  renderMomentsStepList: (details) => renderMomentsStepList(details),
  updateVideoPlaybackSync: () => updateVideoPlaybackSync(),
  updateJsonViewer: (tab) => updateJsonViewer(tab),
  collectNarrationFromUI: (opts) => collectNarrationFromUI(opts),
  saveNarrationTimingQuick: () => saveNarrationTimingQuick(),
  syncScenarioTimelineInMemory: (details) => syncScenarioTimelineInMemory(details),
  fetchScenarios: () => fetchScenarios(),
  selectScenario: (slug, mode) => selectScenario(slug, mode),
  stopRealtimeHoldAndAudio: (keep) => stopRealtimeHoldAndAudio(keep),
  releaseVideoFileLock: () => releaseVideoFileLock(),
  restoreVideoFileLockIfReleased: () => restoreVideoFileLockIfReleased(),
  updateRenderUI: (force) => updateRenderUI(force),
  onMergeStarted: () => renderTerminal.markMergeStarted(),
});
const getOpeningTemplateByStyle = (style) => brandToc.getOpeningTemplateByStyle(style);
const deriveDefaultIntroToc = (narration) => brandToc.deriveDefaultIntroToc(narration);
const renderSiteBrandBar = (details, narration) => brandToc.renderSiteBrandBar(details, narration);
const renderIntroTocEditor = (details, narration) => brandToc.renderIntroTocEditor(details, narration);
const extractDynamicMergedChapters = (details, narration) =>
  brandToc.extractDynamicMergedChapters(details, narration);

const narrationStudio = createNarrationStudioController({
  loadBlurRegionsForScenario: (slug, blurs) => loadBlurRegionsForScenario(slug, blurs),
  isBlurEditingBusy: () => isBlurEditingBusy(),
  getCurrentRawVideoTimeSec: () => getCurrentRawVideoTimeSec(),
  syncScenarioTimelineInMemory: (details) => syncScenarioTimelineInMemory(details),
  setVideoMode: (mode, details, rInfo) => setVideoMode(mode, details, rInfo),
  markNarrationUnapplied: (reason, options) => markNarrationUnapplied(reason, options),
  clearNarrationUnapplied: () => clearNarrationUnapplied(),
  renderTimelineVisual: (details) => renderTimelineVisual(details),
  renderMomentsStepList: (details) => renderMomentsStepList(details),
  updateJsonViewer: (tab) => updateJsonViewer(tab),
  updateVideoPlaybackSync: () => updateVideoPlaybackSync(),
  scrollTimelineToCompMs: (ms, center) => scrollTimelineToCompMs(ms, center),
  stopRealtimeHoldAndAudio: (keep) => stopRealtimeHoldAndAudio(keep),
  syncCompletedHoldRegionsForSeek: (rawSec, compMs) => syncCompletedHoldRegionsForSeek(rawSec, compMs),
  releaseVideoFileLock: () => releaseVideoFileLock(),
  restoreVideoFileLockIfReleased: () => restoreVideoFileLockIfReleased(),
  fetchScenarios: () => fetchScenarios(),
  startStudioInlineProgress: (jobType, label) => startStudioInlineProgress(jobType, label),
  stopStudioInlineProgress: (jobType, ok) => stopStudioInlineProgress(jobType, ok),
  renderSiteBrandBar: (details, narration) => renderSiteBrandBar(details, narration),
  renderIntroTocEditor: (details, narration) => renderIntroTocEditor(details, narration),
  extractDynamicMergedChapters: (details, narration) => extractDynamicMergedChapters(details, narration),
  deriveDefaultIntroToc: (narration) => deriveDefaultIntroToc(narration),
  getOpeningTemplateByStyle: (style) => getOpeningTemplateByStyle(style),
});
const renderNarrationStudio = (details, focusIndex = null) =>
  narrationStudio.renderNarrationStudio(details, focusIndex);
const collectNarrationFromUI = (options = {}) => narrationStudio.collectNarrationFromUI(options);
const saveNarrationTimingQuick = () => narrationStudio.saveNarrationTimingQuick();

const planEditor = createPlanEditorController({
  appendTerminalLog: (msg, cls) => appendTerminalLog(msg, cls),
  fetchScenarios: () => fetchScenarios(),
  fetchStatus: () => settingsAi.fetchStatus(),
  loadScenarioIntoEditor: (slug, sw) => loadScenarioIntoEditor(slug, sw),
  releaseVideoFileLock: () => releaseVideoFileLock(),
  restoreVideoFileLockIfReleased: () => restoreVideoFileLockIfReleased(),
  selectScenario: (slug, mode) => selectScenario(slug, mode),
  stopRealtimeHoldAndAudio: (keep) => stopRealtimeHoldAndAudio(keep),
  switchTab: (id) => switchTab(id),
});
const updateEditorLockButtonUI = (...args) => planEditor.updateEditorLockButtonUI(...args);
const toggleScenarioLock = (...args) => planEditor.toggleScenarioLock(...args);
const openSnapshotRestoreModal = (...args) => planEditor.openSnapshotRestoreModal(...args);
const renderActionCards = (...args) => planEditor.renderActionCards(...args);
const syncRecordOptionsUI = (...args) => planEditor.syncRecordOptionsUI(...args);

const renderTerminal = createRenderTerminalController({
  fetchScenarios: () => fetchScenarios(),
  fetchStatus: () => settingsAi.fetchStatus(),
  handleStopVideoMerge: () => handleStopVideoMerge(),
  isAutoTtsInFlight: () => narrationStudio.isAutoTtsInFlight(),
  isBlurEditingBusy: () => isBlurEditingBusy(),
  renderActionCards: () => renderActionCards(),
  renderScenarioList: () => renderScenarioList(),
  selectScenario: (slug, mode) => selectScenario(slug, mode),
  switchTab: (id) => switchTab(id),
  syncRecordOptionsUI: () => syncRecordOptionsUI(),
  updateStudioInlineProgress: (jobType, percent, stage, done) =>
    updateStudioInlineProgress(jobType, percent, stage, done),
});
const updateRenderUI = (forceRebuildCards = false) => renderTerminal.updateRenderUI(forceRebuildCards);
const initSSE = () => renderTerminal.initSSE();
const appendTerminalLog = (text, className = "") => renderTerminal.appendTerminalLog(text, className);

// Initialization
document.addEventListener("DOMContentLoaded", () => {
  bindStudioStateAccessors({
    currentPlan: { get: () => currentPlan, set: (v) => { currentPlan = v; } },
    currentSlug: { get: () => currentSlug, set: (v) => { currentSlug = v; } },
    currentExplanation: { get: () => currentExplanation, set: (v) => { currentExplanation = v; } },
    selectedScenario: { get: () => selectedScenario, set: (v) => { selectedScenario = v; } },
    scenarioDetailsCache: { get: () => scenarioDetailsCache, set: (v) => { scenarioDetailsCache = v; } },
    allScenariosList: { get: () => allScenariosList, set: (v) => { allScenariosList = v; } },
    currentVideoMode: { get: () => currentVideoMode, set: (v) => { currentVideoMode = v; } },
    studioLoadedSlug: { get: () => studioLoadedSlug, set: (v) => { studioLoadedSlug = v; } },
    latestAiStatusData: { get: () => latestAiStatusData, set: (v) => { latestAiStatusData = v; } },
    latestAuthStatusData: { get: () => latestAuthStatusData, set: (v) => { latestAuthStatusData = v; } },
    activeRenderTask: { get: () => activeRenderTask, set: (v) => { activeRenderTask = v; } },
    renderQueueList: { get: () => renderQueueList, set: (v) => { renderQueueList = v; } },
    activeMergeProgressState: { get: () => activeMergeProgressState, set: (v) => { activeMergeProgressState = v; } },
    videoMergeQueue: { get: () => videoMergeQueue, set: (v) => { videoMergeQueue = v; } },
    timelineZoomLevel: { get: () => timelineZoomLevel, set: (v) => { timelineZoomLevel = v; } },
    lastTimelineTotalMs: { get: () => lastTimelineTotalMs, set: (v) => { lastTimelineTotalMs = v; } },
    unappliedNarrationState: { get: () => unappliedNarrationState, set: (v) => { unappliedNarrationState = v; } },
    cutPreviewStopRawSec: { get: () => cutPreviewStopRawSec, set: (v) => { cutPreviewStopRawSec = v; } },
    timelineDragCutState: { get: () => timelineDragCutState, set: (v) => { timelineDragCutState = v; } },
    isCutEditorOpen: { get: () => isCutEditorOpen, set: (v) => { isCutEditorOpen = v; } },
    activePreviewAudio: { get: () => activePreviewAudio, set: (v) => { activePreviewAudio = v; } },
  });
  initTheme();
  initTabs();
  initSSE();
  settingsAi.fetchConfig();
  settingsAi.fetchStatus();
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
  if (isTerminal) {
    mergeQueue.toggleMergeDrawer(false);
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
  renderTerminal.onTabChanged?.(tabId);
}

const directingStyleSelect = document.getElementById("directing-style-select");

// 3. Dynamic Target URL Config & Status (moved to ./modules/settings-ai-modal.js)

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


let latestAuthStatusData = {
  hasAuthSession: false,
  authSessionPath: "",
  authSessionUpdatedAt: null,
  autoLoginConfigured: false,
  autoLoginHosts: [],
  targetBaseUrl: "",
};


// 5. Scenarios List & Quick Search / Filter
// 5. Scenarios List & Quick Search / Filter (moved to ./modules/scenario-list.js)

// Rendered Video Chapter Merger (moved to ./modules/merge-queue.js)


// 6. Select & View Scenario
async function selectScenario(slug, preferMode = null) {
  if (selectedScenario !== slug) {
    narrationStudio.resetOpenCueTools();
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
  const rInfo = unappliedNarrationState.renderInfo || {};
  const needsBlurRender = Boolean(rInfo.blurOutdated);
  const needsNarrationSync = Boolean(
    unappliedNarrationState.dirty || rInfo.hasUnsynthesizedCues || !needsBlurRender
  );

  if (applyBtn) {
    applyBtn.disabled = true;
    applyBtn.innerHTML = needsBlurRender
      ? `${uiIcon("clock")}<span>${needsNarrationSync ? "대본 반영 및 " : ""}블러 렌더링 시작 중...</span>`
      : `${uiIcon("clock")}<span>영상·음성·슬라이드 반영 중...</span>`;
  }
  stopRealtimeHoldAndAudio();
  if (typeof releaseVideoFileLock === "function") {
    await releaseVideoFileLock();
  }

  let renderTriggered = false;
  try {
    const details = scenarioDetailsCache[slug];
    if (needsNarrationSync) {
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
    }

    if (needsBlurRender) {
      const fpsSelectEl = document.getElementById("render-fps-select");
      const targetFps = fpsSelectEl && fpsSelectEl.value === "60" ? 60 : 30;
      const rRes = await fetch("/api/render/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ slug, fps: targetFps }),
      });
      const rData = await rRes.json();
      if (!rRes.ok) throw new Error(rData.error || "블러 적용 렌더링 시작 실패");
      if (rData.task) {
        if (rData.task.status === "running" || !activeRenderTask) {
          activeRenderTask = rData.task;
        }
        updateRenderUI(true);
      }
      renderTriggered = true;
      unappliedNarrationState.dirty = false;
      unappliedNarrationState.needsSlideBake = false;
      unappliedNarrationState.reason = "";
      unappliedNarrationState.dismissed = true;
      updatePlayerStatusAndModeBadges(details, unappliedNarrationState.renderInfo);
      if (needsNarrationSync) {
        renderNarrationStudio(details);
        renderTimelineVisual(details);
        renderMomentsStepList(details);
        updateJsonViewer("narration");
      }
      fetchScenarios();
      return;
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
    showAppAlert(`변경 사항 영상 반영 오류: ${err.message}`);
  } finally {
    restoreVideoFileLockIfReleased();
    if (applyBtn && !renderTriggered) {
      const curInfo = unappliedNarrationState.renderInfo || {};
      const curNeedsBlur = Boolean(curInfo.blurOutdated);
      const curIsBlurOnly = curNeedsBlur && !unappliedNarrationState.dirty && !curInfo.hasUnsynthesizedCues;
      applyBtn.disabled = false;
      applyBtn.innerHTML = curIsBlurOnly
        ? `<span>🎬 블러 적용 MP4 렌더링</span>`
        : curNeedsBlur
          ? `${uiIcon("zap")}<span>대본 반영 후 블러 MP4 렌더링</span>`
          : `${uiIcon("zap")}<span>지금 영상에 즉시 반영</span>`;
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
  const isMergedScenario = isMergedScenarioDetails(d);
  const mergedSlugs = Array.isArray(narration?.mergedFromSlugs)
    ? narration.mergedFromSlugs
    : Array.isArray(d.browsePlan?.mergedFromSlugs)
      ? d.browsePlan.mergedFromSlugs
      : [];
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
      const needsBlurRender = Boolean(rInfo.blurOutdated);
      const isBlurOnlyOutdated = needsBlurRender && !unappliedNarrationState.dirty && !hasUnsynthesized;
      const applyBtnLabel = isBlurOnlyOutdated
        ? "🎬 블러 적용 MP4 렌더링"
        : needsBlurRender
          ? "⚡ 대본 반영 후 블러 MP4 렌더링"
          : "⚡ 지금 영상에 즉시 반영 (TTS·슬라이드 재합성)";
      const bannerSubText = needsBlurRender
        ? "변경된 블러 영역을 최종 MP4 영상에 바로 렌더링하여 반영합니다."
        : "원본·최종 영상 파일에 변경 사항을 즉시 동기화할 수 있습니다.";
      bannerEl.classList.remove("hidden");
      bannerEl.innerHTML = `
        <div class="unapplied-banner-left">
          <span class="unapplied-banner-icon">⚠️</span>
          <span class="unapplied-banner-text" id="narration-unapplied-text">${escapeHtmlAttr(bannerReason)}</span>
          <span class="unapplied-banner-sub">${escapeHtmlAttr(bannerSubText)}</span>
        </div>
        <div class="unapplied-banner-actions">
          <button type="button" class="btn btn-sm btn-primary" id="btn-apply-unapplied-narration" style="padding:4px 11px;font-size:11.5px;font-weight:700;">
            ${escapeHtmlAttr(applyBtnLabel)}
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

// Video Lock/Mode & Realtime Hold Engine (moved to ./modules/timeline-player.js)

// 6.8 Real-Time Segment Stretch/Shrink & 100% Sync Engine (Browser Memory + Live Preview)
const realtimeHoldState = studioState.realtimeHoldState;

// 6.9 Direct Video Cut (Trim) Editor & Undo/Restore
let cutPreviewStopRawSec = null;
let timelineDragCutState = null;
let isCutEditorOpen = false;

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


function getCurrentRawVideoTimeSec() {
  if (!videoPlayer) return 0;
  const details = scenarioDetailsCache[selectedScenario];
  const rawSec = playerSecToRawSec(videoPlayer.currentTime || 0, details, currentVideoMode);
  return Number(rawSec.toFixed(2));
}


// Video Cut / Extend / Insert / Selective Restore (moved to ./modules/video-cut-editor.js)

// 7. Multi-Track Timeline Visual Bar, Zoom Controls & Bidirectional Script Jump
// Multi-Track Timeline Visual Bar & Moments List (moved to ./modules/timeline-player.js)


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

  jsonViewerContent.textContent = formatSafeJsonForViewer(data, details);
}

function formatSafeJsonForViewer(data, details = null) {
  if (!data) return "데이터가 없습니다.";
  const knownPwds = collectKnownPasswords(details || (data?.actions ? { browsePlan: data } : data?.moments ? { moments: data } : null));
  const redactNode = (val) => {
    if (typeof val === "string") {
      return redactPasswordString(val, knownPwds, false);
    }
    if (Array.isArray(val)) {
      return val.map(redactNode);
    }
    if (val && typeof val === "object") {
      const isPwdObj = isPasswordLikeAction(val);
      const out = {};
      for (const [k, v] of Object.entries(val)) {
        if (k === "_lastHumanTarget") continue;
        if (isPwdObj && (k === "text" || k === "keys") && typeof v === "string" && v.length > 0) {
          out[k] = "••••••••";
        } else if (isPwdObj && k === "description" && typeof v === "string") {
          out[k] = redactPasswordString(v, knownPwds, true);
        } else {
          out[k] = redactNode(v);
        }
      }
      return out;
    }
    return val;
  };
  return JSON.stringify(redactNode(data), null, 2);
}

// 8.5 AI Narration Script & Edge Neural TTS Studio
let activePreviewAudio = null;


// AI Narration Studio & Auto-TTS (moved to ./modules/narration-studio.js)

// 9.5 Way A: Live Eyedropper & Action Demonstration Recorder
// 9.5~12 Live Eyedropper, Snapshot/Lock, Action Card Editor & Record Pipeline (moved to ./modules/plan-editor.js)

// 12-2. Run Video Render (Scenario-Isolated Background Remotion Render)
// 12-2~13 Background Render Dock, SSE & Terminal (moved to ./modules/render-terminal.js)

// 14. Event Bindings
function bindEvents() {
  settingsAi.bindEvents();
  planEditor.bindEvents();
  renderTerminal.bindEvents();
  timelinePlayer.bindEvents();




  // Scenario Library Search & Filter Chips
  scenarioList.bindEvents();

  // Studio Workspace Sub-Tabs (Moments / Narration / Cut / Blur / JSON)
  studioSubtabBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      switchStudioSubtab(btn.getAttribute("data-subtab"));
    });
  });

  // Video Player Timecode, Playhead & Step Sync (including Real-Time Hold/Stretch Preview)


  videoCutEditor.bindEvents();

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

  narrationStudio.bindEvents();
  brandToc.bindEvents();


  mergeQueue.bindEvents();

  // Disk Storage Optimizer Bindings
  // Unified Top-Bar Environment Status Popover
  const envStatusWrap = document.getElementById("env-status-wrap");
  const btnEnvStatusTrigger = document.getElementById("btn-env-status-trigger");
  const envStatusPopover = document.getElementById("env-status-popover");
  const syncEnvSummaryPill = () => {
    const summaryTextEl = document.getElementById("env-summary-text");
    const summaryDotEl = document.getElementById("env-summary-dot");
    if (!summaryTextEl) return;

    const hostText = (document.getElementById("pill-project-name")?.textContent || "").trim();
    const shortHost =
      !hostText || hostText.includes("로딩")
        ? "연결 확인 중"
        : hostText.length > 22
          ? hostText.slice(0, 20) + "…"
          : hostText;

    const aiData = studioState.latestAiStatusData || {};
    const authData = studioState.latestAuthStatusData || {};
    const isCli = aiData.aiMode === "cli";
    const hasAuth = Boolean(authData.hasAuthSession);
    const hasApiKey = Boolean(
      aiData.geminiApiKeySet || aiData.openaiApiKeySet || aiData.anthropicApiKeySet || aiData.customApiKeySet
    );
    const aiPart = isCli ? "CLI 연결됨" : hasApiKey ? "API 연결됨" : "API 키 필요";
    const authPart = hasAuth ? "" : " · 로그인 필요";
    summaryTextEl.textContent = `${shortHost} · ${aiPart}${authPart}`;

    if (summaryDotEl) {
      const ok = (isCli || hasApiKey) && hasAuth;
      summaryDotEl.style.background = !isCli && !hasApiKey ? "var(--fail)" : ok ? "var(--ok)" : "var(--warn)";
    }
  };
  window.syncEnvSummaryPill = syncEnvSummaryPill;

  const closeEnvStatusPopover = () => {
    if (!envStatusPopover) return;
    envStatusPopover.classList.add("hidden");
    btnEnvStatusTrigger?.setAttribute("aria-expanded", "false");
  };

  if (btnEnvStatusTrigger && envStatusPopover) {
    btnEnvStatusTrigger.addEventListener("click", (e) => {
      e.stopPropagation();
      const willOpen = envStatusPopover.classList.contains("hidden");
      envStatusPopover.classList.toggle("hidden", !willOpen);
      btnEnvStatusTrigger.setAttribute("aria-expanded", String(willOpen));
    });
    document.addEventListener("click", (e) => {
      if (envStatusPopover.classList.contains("hidden")) return;
      if (envStatusWrap && envStatusWrap.contains(e.target)) return;
      closeEnvStatusPopover();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !envStatusPopover.classList.contains("hidden")) {
        closeEnvStatusPopover();
      }
    });
    for (const id of ["pill-ai", "pill-gw", "pill-auth", "btn-reset-ui-settings"]) {
      const el = document.getElementById(id);
      if (el) {
        el.addEventListener("click", () => closeEnvStatusPopover());
      }
    }
  }
  syncEnvSummaryPill();

  const btnToggleStorageDrawer = document.getElementById("btn-toggle-storage-drawer");
  if (btnToggleStorageDrawer) {
    btnToggleStorageDrawer.addEventListener("click", () => toggleStorageDrawer());
  }

  const btnRefreshStorageStats = document.getElementById("btn-refresh-storage-stats");
  if (btnRefreshStorageStats) {
    btnRefreshStorageStats.addEventListener("click", () => loadStorageStats(true));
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
      requestAnimationFrame(() => {
        autoFitStudioLeftWidth();
        positionMergeDrawer();
      });
    });
  }
  if (btnExpandLibrary) {
    btnExpandLibrary.addEventListener("click", () => {
      applyLibraryCollapsed(false);
      requestAnimationFrame(() => {
        autoFitStudioLeftWidth();
        positionMergeDrawer();
      });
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
    if (document.body.classList.contains("is-resizing-split")) return;
    if (!playerStudioSplitEl || playerStudioSplitEl.classList.contains("layout-stacked")) return;
    const cuesEl = document.getElementById("narration-cues-container");
    const active = document.activeElement;
    if (
      narrationStudio.isAutoTtsInFlight() ||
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
    const controlsBarEl = document.getElementById("custom-video-controls");
    const timelineSectionEl = playerStudioSplitEl.querySelector(".timeline-visual-section");
    const unappliedBannerEl = document.getElementById("narration-unapplied-banner");
    const modeH = modeBarEl ? modeBarEl.getBoundingClientRect().height : 40;
    const controlsH = controlsBarEl ? controlsBarEl.getBoundingClientRect().height : 38;
    const timelineH = timelineSectionEl ? timelineSectionEl.getBoundingClientRect().height : 185;
    const bannerH =
      unappliedBannerEl && !unappliedBannerEl.classList.contains("hidden")
        ? unappliedBannerEl.getBoundingClientRect().height + 6
        : 0;
    const availVideoH = Math.max(200, splitRect.height - modeH - controlsH - timelineH - bannerH - 4);
    const vidEl = document.getElementById("demo-video-player");
    const videoAspect =
      vidEl && vidEl.videoWidth > 0 && vidEl.videoHeight > 0
        ? Math.max(0.8, Math.min(2.4, vidEl.videoWidth / vidEl.videoHeight))
        : 16 / 9;
    const idealLeftPx = availVideoH * videoAspect + 8;
    const minRightPx = 440;
    const maxAllowedLeftPx = Math.max(420, splitRect.width - minRightPx);
    const targetLeftPx = Math.min(maxAllowedLeftPx, idealLeftPx);
    const idealPct = Math.min(68, Math.max(42, (targetLeftPx / splitRect.width) * 100));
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

  const btnResetUiSettings = document.getElementById("btn-reset-ui-settings");
  if (btnResetUiSettings) {
    btnResetUiSettings.addEventListener("click", async () => {
      const ok = await showAppConfirm(
        "화면/UI 설정(테마, 와이드/상하 뷰, 좌우 분할 폭, 사이드바·도메인 접힘, 그룹 정렬, 렌더링 FPS, Headed 토글)을 기본값으로 초기화할까요?\n\n※ 저장된 시나리오, AI API 키, 대상 URL, 로그인 세션은 그대로 보존됩니다.",
        { title: "화면/UI 설정 초기화", confirmText: "초기화" }
      );
      if (!ok) return;

      applyTheme("light");
      applyLibraryCollapsed(false);
      applyStudioLayoutMode("split");
      if (renderFpsSelect) renderFpsSelect.value = "30";
      if (headedToggle) headedToggle.checked = false;
      scenarioList.resetUiPreferences();
      for (const key of [
        "screen_demo_theme",
        "screen_demo_studio_layout",
        "screen_demo_studio_left_custom_pct",
        "screen_demo_library_collapsed",
        "screen_demo_collapsed_domains",
        "sd_scenario_group_mode",
        "screen_demo_render_fps",
        "screen_demo_headed",
      ]) {
        localStorage.removeItem(key);
      }
      requestAnimationFrame(() => autoFitStudioLeftWidth());
      void showAppAlert("화면/UI 설정이 기본값으로 초기화되었습니다.");
    });
  }
  window.addEventListener("resize", () => requestAnimationFrame(autoFitStudioLeftWidth));
  const demoVideoElForFit = document.getElementById("demo-video-player");
  if (demoVideoElForFit && !demoVideoElForFit.dataset.autoFitMetaBound) {
    demoVideoElForFit.dataset.autoFitMetaBound = "1";
    demoVideoElForFit.addEventListener("loadedmetadata", () => requestAnimationFrame(autoFitStudioLeftWidth));
  }
  if (typeof ResizeObserver === "function" && playerStudioSplitEl) {
    const ro = new ResizeObserver(() => requestAnimationFrame(autoFitStudioLeftWidth));
    const tlSec = playerStudioSplitEl.querySelector(".timeline-visual-section");
    if (tlSec) ro.observe(tlSec);
    const bannerEl = document.getElementById("narration-unapplied-banner");
    if (bannerEl) ro.observe(bannerEl);
  }
  window.__autoFitStudioLeftWidth = autoFitStudioLeftWidth;
  setTimeout(autoFitStudioLeftWidth, 120);

  if (btnToggleStudioLayout) {
    btnToggleStudioLayout.addEventListener("click", () => {
      const currentlyStacked = playerStudioSplitEl && playerStudioSplitEl.classList.contains("layout-stacked");
      applyStudioLayoutMode(currentlyStacked ? "split" : "stacked");
    });
  }

  if (studioSplitResizer && playerStudioSplitEl) {
    let isDraggingSplit = false;
    let pendingSplitPct = null;
    let splitRafId = null;

    studioSplitResizer.addEventListener("mousedown", (e) => {
      if (playerStudioSplitEl.classList.contains("layout-stacked")) return;
      isDraggingSplit = true;
      pendingSplitPct = null;
      studioSplitResizer.classList.add("dragging");
      document.body.classList.add("is-resizing-split");
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";
      e.preventDefault();
    });

    window.addEventListener("mousemove", (e) => {
      if (!isDraggingSplit || !playerStudioSplitEl) return;
      const rect = playerStudioSplitEl.getBoundingClientRect();
      if (rect.width <= 400) return;
      const relX = e.clientX - rect.left;
      pendingSplitPct = Math.min(72, Math.max(36, (relX / rect.width) * 100));
      if (!splitRafId) {
        splitRafId = requestAnimationFrame(() => {
          splitRafId = null;
          if (pendingSplitPct !== null && playerStudioSplitEl) {
            playerStudioSplitEl.style.setProperty("--studio-left-width", `${pendingSplitPct.toFixed(1)}%`);
          }
        });
      }
    });

    window.addEventListener("mouseup", () => {
      if (!isDraggingSplit) return;
      isDraggingSplit = false;
      studioSplitResizer.classList.remove("dragging");
      document.body.classList.remove("is-resizing-split");
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      if (pendingSplitPct !== null) {
        localStorage.setItem("screen_demo_studio_left_custom_pct", pendingSplitPct.toFixed(1));
        pendingSplitPct = null;
      }
      requestAnimationFrame(() => {
        narrationStudio.syncAllCueTextareaHeights();
        updateLiveVideoBlurOverlay();
      });
    });

    studioSplitResizer.addEventListener("dblclick", () => {
      localStorage.removeItem("screen_demo_studio_left_custom_pct");
      autoFitStudioLeftWidth();
    });
  }



  // Moments tab mini search & zoom filter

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
      const storageDrawer = document.getElementById("storage-optimizer-drawer");
      if (storageDrawer && !storageDrawer.classList.contains("hidden")) {
        toggleStorageDrawer(false);
        return;
      }
      const mergeDrawer = document.getElementById("video-merge-drawer");
      if (mergeDrawer && !mergeDrawer.classList.contains("hidden")) {
        mergeQueue.toggleMergeDrawer(false);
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

}

// ── Narration Style Guide Learning & Quality Lint UI ─────────────────────────────
