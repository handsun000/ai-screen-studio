// Antigravity Style In-App Auto-Update Widget & Modal Logic
import { escapeHtmlAttr, showFluentDialog } from "./dialogs.js";

let appUpdateState = {
  status: "idle", // "idle" | "checking" | "available" | "downloading" | "downloaded" | "error"
  currentVersion: "",
  latestVersion: null,
  updateAvailable: false,
  releaseName: "",
  releaseNotes: "",
  publishedAt: "",
  downloadUrl: "",
  htmlUrl: "",
  downloadProgress: null,
  isSimulation: false,
  error: "",
};

let appUpdatePollTimer = null;
let appUpdateCheckTimer = null;
let lastWebUpdateCheckAt = 0;
const WEB_UPDATE_CHECK_INTERVAL_MS = 15 * 60 * 1000;
const WEB_UPDATE_FOCUS_COOLDOWN_MS = 5 * 60 * 1000;

function formatReleaseNotesMarkdown(md) {
  if (!md) return "";
  // electron-updater는 GitHub Release 노트를 HTML로 전달할 수 있으므로
  // 먼저 안전한 마크다운/텍스트 형태로 정규화한 뒤 이스케이프합니다.
  let normalized = String(md)
    .replace(/\r\n/g, "\n")
    .replace(/<a\b[^>]*href=["'](https:\/\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href, label) => {
      const cleanLabel = String(label || "").replace(/<[^>]+>/g, "").trim() || href;
      return `[${cleanLabel}](${href})`;
    })
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/?(?:p|div)[^>]*>/gi, "\n\n")
    .replace(/<\/?(?:ul|ol)[^>]*>/gi, "\n")
    .replace(/<li[^>]*>/gi, "\n- ")
    .replace(/<\/li>/gi, "")
    .replace(/<\/?(?:strong|b)[^>]*>/gi, "**")
    .replace(/<\/?(?:em|i)[^>]*>/gi, "*")
    .replace(/<\/?(?:code|tt)[^>]*>/gi, "`")
    .replace(/<h1[^>]*>/gi, "\n# ")
    .replace(/<h2[^>]*>/gi, "\n## ")
    .replace(/<h3[^>]*>/gi, "\n### ")
    .replace(/<\/h[1-6]>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  const safe = escapeHtmlAttr(normalized);
  return safe
    .replace(/^### (.*$)/gim, "<h3>$1</h3>")
    .replace(/^## (.*$)/gim, "<h2>$1</h2>")
    .replace(/^# (.*$)/gim, "<h1>$1</h1>")
    .replace(/^\s*-\s+(.*$)/gim, "<li>$1</li>")
    .replace(/\[([^\]]+)\]\((https:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\*([^*]+)\*/g, "<em>$1</em>")
    .replace(/\n\n/g, "<br><br>")
    .replace(/\n/g, "<br>")
    .replace(/<\/li>(?:<br>)+<li>/gi, "</li><li>");
}

function renderAppUpdateModalContent() {
  const modalOverlay = document.getElementById("app-update-modal-overlay");
  if (!modalOverlay || modalOverlay.classList.contains("hidden")) return;

  const tagEl = document.getElementById("app-update-version-tag");
  const curVerEl = document.getElementById("app-update-current-ver");
  const dateEl = document.getElementById("app-update-release-date");
  const notesBody = document.getElementById("app-update-notes-body");
  const progressWrap = document.getElementById("app-update-progress-wrap");
  const progressStatus = document.getElementById("app-update-progress-status");
  const progressPercent = document.getElementById("app-update-progress-percent");
  const progressFill = document.getElementById("app-update-progress-fill");
  const progressSpeed = document.getElementById("app-update-progress-speed");
  const btnAction = document.getElementById("btn-action-app-update");

  const { status, latestVersion, currentVersion, publishedAt, releaseNotes, downloadProgress, isSimulation, error, downloadUrl } = appUpdateState;
  const isDesktop = Boolean(window.electronAPI && window.electronAPI.appUpdate);

  if (tagEl) tagEl.textContent = latestVersion ? `v${latestVersion}` : (currentVersion ? `v${currentVersion}` : "-");
  if (curVerEl) curVerEl.textContent = `현재 버전: ${currentVersion ? `v${currentVersion}` : "확인 중"}${isSimulation ? " (🧪 시뮬레이션 모드)" : ""}`;
  if (dateEl) {
    dateEl.textContent = publishedAt ? new Date(publishedAt).toLocaleDateString() : "";
  }

  if (notesBody) {
    if (releaseNotes) {
      notesBody.innerHTML = formatReleaseNotesMarkdown(releaseNotes);
    } else {
      notesBody.innerHTML = `
        <p><strong>Screen Demo Studio</strong>의 최신 개선 사항 및 새로운 기능이 포함되어 있습니다.</p>
        <ul>
          <li>신규 기능 및 UI 최적화</li>
          <li>안정성 향상 및 버그 수정</li>
        </ul>
      `;
    }
  }

  if (status === "downloading") {
    if (progressWrap) progressWrap.classList.remove("hidden");
    const pct = downloadProgress?.percent ?? 0;
    if (progressStatus) progressStatus.textContent = "최신 앱 패키지 다운로드 중...";
    if (progressPercent) progressPercent.textContent = `${pct}%`;
    if (progressFill) progressFill.style.width = `${pct}%`;

    if (progressSpeed && downloadProgress?.bytesPerSecond) {
      const mbps = (downloadProgress.bytesPerSecond / (1024 * 1024)).toFixed(1);
      progressSpeed.textContent = `다운로드 속도: ${mbps} MB/s`;
    }

    if (btnAction) {
      btnAction.disabled = true;
      btnAction.textContent = `다운로드 중 (${pct}%)`;
      btnAction.className = "btn btn-secondary";
    }
  } else if (status === "downloaded") {
    if (progressWrap) progressWrap.classList.remove("hidden");
    if (progressStatus) progressStatus.textContent = "새 버전 다운로드 완료";
    if (progressPercent) progressPercent.textContent = "100%";
    if (progressFill) {
      progressFill.style.width = "100%";
      progressFill.style.background = "linear-gradient(90deg, #10b981, #059669)";
    }
    if (progressSpeed) progressSpeed.textContent = "앱을 재시작하면 새 버전이 자동으로 교체 설치됩니다.";

    if (btnAction) {
      btnAction.disabled = false;
      btnAction.textContent = "재시작하여 업데이트 적용";
      btnAction.className = "btn btn-primary btn-glow";
      btnAction.style.background = "#10b981";
      btnAction.style.borderColor = "#10b981";
    }
  } else if (status === "error") {
    if (progressWrap) progressWrap.classList.remove("hidden");
    if (progressStatus) progressStatus.textContent = error ? `업데이트 오류: ${error}` : "업데이트 다운로드 중 오류가 발생했습니다.";
    if (progressPercent) progressPercent.textContent = "!";
    if (progressFill) {
      progressFill.style.width = "100%";
      progressFill.style.background = "#ef4444";
    }
    if (progressSpeed) progressSpeed.textContent = "네트워크 상태를 확인한 뒤 다시 시도해 주세요.";

    if (btnAction) {
      btnAction.disabled = false;
      btnAction.textContent = "다시 시도";
      btnAction.className = "btn btn-primary btn-glow";
      btnAction.style.background = "";
      btnAction.style.borderColor = "";
    }
  } else {
    if (progressWrap) progressWrap.classList.add("hidden");
    if (progressFill) progressFill.style.background = "";
    if (btnAction) {
      btnAction.disabled = false;
      btnAction.textContent = !isDesktop && !isSimulation && downloadUrl ? "설치 파일 다운로드 (.exe)" : "지금 다운로드";
      btnAction.className = "btn btn-primary btn-glow";
      btnAction.style.background = "";
      btnAction.style.borderColor = "";
    }
  }
}

function renderAppUpdateUI() {
  const widget = document.getElementById("app-update-widget");
  const btnUpdate = document.getElementById("btn-app-update");
  const updateLabel = document.getElementById("app-update-label");
  const updateIcon = document.getElementById("app-update-icon");

  if (!widget || !btnUpdate || !updateLabel || !updateIcon) return;

  const { status, updateAvailable, latestVersion, downloadProgress } = appUpdateState;

  if (updateAvailable || status === "available" || status === "downloading" || status === "downloaded") {
    widget.style.display = "inline-flex";
    btnUpdate.classList.remove("downloading", "ready-to-restart");

    if (status === "downloading") {
      btnUpdate.classList.add("downloading");
      const pct = downloadProgress?.percent ?? 0;
      updateLabel.textContent = `다운로드 ${pct}%`;
      updateIcon.innerHTML = '<svg class="ui-icon-xs"><use href="#ico-clock"></use></svg>';
    } else if (status === "downloaded") {
      btnUpdate.classList.add("ready-to-restart");
      updateLabel.textContent = "재시작하여 적용";
      updateIcon.innerHTML = '<svg class="ui-icon-xs"><use href="#ico-refresh"></use></svg>';
    } else {
      updateLabel.textContent = latestVersion ? `Update v${latestVersion}` : "Update";
      updateIcon.innerHTML = '<svg class="ui-icon-xs"><use href="#ico-sparkles"></use></svg>';
    }
  } else {
    widget.style.display = "none";
  }

  renderAppUpdateModalContent();
}

function updateAppUpdateState(patch) {
  appUpdateState = { ...appUpdateState, ...patch };
  renderAppUpdateUI();
}

function openAppUpdateModal() {
  const modalOverlay = document.getElementById("app-update-modal-overlay");
  if (!modalOverlay) return;
  modalOverlay.classList.remove("hidden");
  renderAppUpdateModalContent();
}

function closeAppUpdateModal() {
  const modalOverlay = document.getElementById("app-update-modal-overlay");
  if (modalOverlay) modalOverlay.classList.add("hidden");
}

async function fetchAppUpdateStatus() {
  try {
    const res = await fetch("/api/app-update/status");
    if (res.ok) {
      const data = await res.json();
      updateAppUpdateState(data);
    }
  } catch {
    // offline
  }
}

async function checkAppUpdateFromServer(force = false) {
  if (appUpdateState.isSimulation) return;
  if (appUpdateState.status === "downloading" || appUpdateState.status === "downloaded") return;
  lastWebUpdateCheckAt = Date.now();
  try {
    const res = await fetch("/api/app-update/check", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ force: Boolean(force) }),
    });
    if (res.ok) {
      const data = await res.json();
      updateAppUpdateState(data);
    }
  } catch {
    // offline
  }
}

function handleAppUpdateEvent(eventName, payload) {
  console.log(`[AppUpdate Event] ${eventName}:`, payload);
  switch (eventName) {
    case "checking":
      updateAppUpdateState({ status: "checking", error: "" });
      break;
    case "available":
      updateAppUpdateState({
        status: "available",
        updateAvailable: true,
        latestVersion: payload.version,
        releaseName: payload.releaseName || `v${payload.version}`,
        releaseNotes: payload.releaseNotes || "",
        publishedAt: payload.releaseDate || "",
        isSimulation: Boolean(payload.isSimulation),
        error: "",
      });
      break;
    case "not-available":
      updateAppUpdateState({
        status: "not-available",
        updateAvailable: false,
        currentVersion: payload.version || appUpdateState.currentVersion,
        error: "",
      });
      break;
    case "download-progress":
      updateAppUpdateState({
        status: "downloading",
        updateAvailable: true,
        downloadProgress: payload,
        error: "",
      });
      break;
    case "downloaded":
      updateAppUpdateState({
        status: "downloaded",
        updateAvailable: true,
        latestVersion: payload.version,
        downloadProgress: { percent: 100 },
        error: "",
      });
      break;
    case "error":
      console.warn("[AppUpdate] Error:", payload.message);
      updateAppUpdateState({
        status: "error",
        updateAvailable: Boolean(appUpdateState.latestVersion),
        error: payload?.message || "업데이트 다운로드 중 오류가 발생했습니다.",
      });
      break;
  }
}

function pollSimulationDownloadProgress() {
  if (appUpdatePollTimer) clearInterval(appUpdatePollTimer);
  appUpdatePollTimer = setInterval(async () => {
    try {
      const res = await fetch("/api/app-update/status");
      if (res.ok) {
        const data = await res.json();
        updateAppUpdateState(data);
        if (data.status === "downloaded") {
          clearInterval(appUpdatePollTimer);
          appUpdatePollTimer = null;
        }
      }
    } catch {
      clearInterval(appUpdatePollTimer);
      appUpdatePollTimer = null;
    }
  }, 400);
}

async function handleAppUpdateAction() {
  const isDesktop = Boolean(window.electronAPI && window.electronAPI.appUpdate);
  const { status, isSimulation } = appUpdateState;

  if (status === "downloaded") {
    if (isDesktop && !isSimulation) {
      window.electronAPI.appUpdate.quitAndInstall();
    } else {
      await showFluentDialog("🎉 [시뮬레이션 완료] 실제 패키징된 데스크톱 앱에서는 지금 즉시 재시작되며 최신 버전으로 자동 설치가 완료됩니다!", { title: "업데이트 시뮬레이션 완료" });
      closeAppUpdateModal();
      try {
        await fetch("/api/app-update/reset", { method: "POST" });
        fetchAppUpdateStatus();
      } catch {}
    }
    return;
  }

  if (isDesktop && !isSimulation) {
    window.electronAPI.appUpdate.downloadUpdate();
    updateAppUpdateState({ status: "downloading", downloadProgress: { percent: 0 }, error: "" });
  } else if (!isSimulation) {
    const targetUrl = appUpdateState.downloadUrl || appUpdateState.htmlUrl;
    if (targetUrl) {
      window.open(targetUrl, "_blank", "noopener,noreferrer");
    } else {
      await showFluentDialog("다운로드할 최신 설치 파일 URL을 찾지 못했습니다. GitHub Releases 페이지를 확인해 주세요.", { title: "다운로드 안내" });
    }
  } else {
    updateAppUpdateState({ status: "downloading", downloadProgress: { percent: 0 }, error: "" });
    try {
      await fetch("/api/app-update/simulate-download", { method: "POST" });
      pollSimulationDownloadProgress();
    } catch (e) {
      console.warn("Failed to trigger simulation download:", e);
    }
  }
}

async function triggerSimulationTest(targetVer = "") {
  try {
    const isDesktop = Boolean(window.electronAPI && window.electronAPI.appUpdate);
    if (isDesktop) {
      window.electronAPI.appUpdate.simulateTest(targetVer ? { version: targetVer } : {});
    }
    const res = await fetch("/api/app-update/simulate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(targetVer ? { targetVersion: targetVer } : {}),
    });
    if (res.ok) {
      const data = await res.json();
      updateAppUpdateState(data);
      openAppUpdateModal();
    }
  } catch (err) {
    console.error("Simulation test failed:", err);
  }
}

export function initAppUpdateWidget() {
  const widget = document.getElementById("app-update-widget");
  const btnUpdate = document.getElementById("btn-app-update");
  const modalOverlay = document.getElementById("app-update-modal-overlay");
  const btnCloseModal = document.getElementById("btn-close-app-update-modal");
  const btnDismiss = document.getElementById("btn-dismiss-app-update");
  const btnAction = document.getElementById("btn-action-app-update");
  const btnSimulate = document.getElementById("btn-simulate-update-test");

  if (!widget || !btnUpdate) return;

  const isDesktop = Boolean(window.electronAPI && window.electronAPI.appUpdate);
  if (isDesktop) {
    try {
      window.electronAPI.appUpdate.onUpdateEvent((eventName, payload) => {
        handleAppUpdateEvent(eventName, payload);
      });
      setTimeout(() => {
        window.electronAPI.appUpdate.checkForUpdates();
      }, 3000);
    } catch (err) {
      console.warn("[AppUpdate] Electron IPC listener registration failed:", err);
    }
    fetchAppUpdateStatus();
  } else {
    fetchAppUpdateStatus().then(() => checkAppUpdateFromServer(false));
    if (appUpdateCheckTimer) clearInterval(appUpdateCheckTimer);
    appUpdateCheckTimer = setInterval(() => checkAppUpdateFromServer(false), WEB_UPDATE_CHECK_INTERVAL_MS);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && Date.now() - lastWebUpdateCheckAt >= WEB_UPDATE_FOCUS_COOLDOWN_MS) {
        checkAppUpdateFromServer(false);
      }
    });
  }

  btnUpdate.addEventListener("click", openAppUpdateModal);
  btnUpdate.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    triggerSimulationTest();
  });

  if (btnCloseModal) btnCloseModal.addEventListener("click", closeAppUpdateModal);
  if (btnDismiss) btnDismiss.addEventListener("click", closeAppUpdateModal);
  if (modalOverlay) {
    modalOverlay.addEventListener("click", (e) => {
      if (e.target === modalOverlay) closeAppUpdateModal();
    });
  }
  if (btnAction) btnAction.addEventListener("click", handleAppUpdateAction);
  if (btnSimulate) btnSimulate.addEventListener("click", () => triggerSimulationTest());
}
