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
  notice: "",
};

let appUpdatePollTimer = null;
let appUpdateCheckTimer = null;
let downloadStallTimer = null;
let lastWebUpdateCheckAt = 0;
const WEB_UPDATE_CHECK_INTERVAL_MS = 15 * 60 * 1000;
const WEB_UPDATE_FOCUS_COOLDOWN_MS = 5 * 60 * 1000;
const DOWNLOAD_STALL_TIMEOUT_MS = 20 * 1000;

function clearDownloadStallTimer() {
  if (downloadStallTimer) {
    clearTimeout(downloadStallTimer);
    downloadStallTimer = null;
  }
}

function resetDownloadStallTimer() {
  clearDownloadStallTimer();
  downloadStallTimer = setTimeout(() => {
    if (appUpdateState.status === "downloading") {
      updateAppUpdateState({
        notice: "⚠️ 다운로드 응답이 20초 이상 지연되고 있습니다. [다운로드 취소] 후 다시 시도하거나 네트워크 상태를 확인해 주세요.",
      });
    }
  }, DOWNLOAD_STALL_TIMEOUT_MS);
}

function translateUpdateError(rawErr) {
  const msg = String(rawErr || "").trim();
  if (!msg) return "업데이트 다운로드 중 알 수 없는 오류가 발생했습니다.";
  if (/404|not\s*found/i.test(msg)) {
    return "서버에서 설치 파일을 찾을 수 없습니다 (404). 잠시 후 다시 시도해 주세요.";
  }
  if (/sha512|checksum|integrity|mismatch/i.test(msg)) {
    return "다운로드한 설치 파일의 무결성 검증에 실패했습니다. 다시 시도해 주세요.";
  }
  if (/ETIMEDOUT|timeout|timed?\s*out/i.test(msg)) {
    return "다운로드 요청 시간이 초과되었습니다. 네트워크 연결을 확인한 뒤 다시 시도해 주세요.";
  }
  if (/ENOTFOUND|EAI_AGAIN|ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|network/i.test(msg)) {
    return "네트워크 연결을 확인할 수 없습니다. 인터넷 연결 후 다시 시도해 주세요.";
  }
  if (/ECONNRESET|ECONNREFUSED|EPIPE/i.test(msg)) {
    return "업데이트 서버와의 연결이 끊겼습니다. 다시 시도해 주세요.";
  }
  return msg.length > 160 ? `${msg.slice(0, 157)}...` : msg;
}

function formatInlineMarkdown(text) {
  return escapeHtmlAttr(text)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\*([^*]+)\*/g, "<em>$1</em>");
}

function getDefaultReleaseNotesHtml() {
  return [
    `<p class="update-notes-para"><strong>Screen Demo Studio</strong>의 최신 개선 사항이 포함되어 있습니다.</p>`,
    `<ul class="update-notes-list">`,
    `<li>최신 기능 개선 및 화면 사용성 향상</li>`,
    `<li>안정성 강화 및 오류 수정</li>`,
    `</ul>`,
  ].join("");
}

function formatReleaseNotesMarkdown(md) {
  if (!md) return getDefaultReleaseNotesHtml();
  // electron-updater는 GitHub Release 노트를 HTML로 전달할 수 있으므로
  // 먼저 원시 태그·GitHub 주소·개발 파일명을 제거해 깔끔한 블록 목록으로 렌더링합니다.
  const normalized = String(md)
    .replace(/\r\n/g, "\n")
    .replace(/<a\b[^>]*href=["'][^"']*["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, label) =>
      String(label || "").replace(/<[^>]+>/g, "").trim()
    )
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/?(?:p|div)[^>]*>/gi, "\n")
    .replace(/<\/?(?:ul|ol)[^>]*>/gi, "\n")
    .replace(/<li[^>]*>/gi, "\n- ")
    .replace(/<\/li>/gi, "")
    .replace(/<\/?(?:strong|b)[^>]*>/gi, "**")
    .replace(/<\/?(?:em|i)[^>]*>/gi, "*")
    .replace(/<\/?(?:code|tt)[^>]*>/gi, "`")
    .replace(/<h[1-3][^>]*>/gi, "\n### ")
    .replace(/<\/h[1-6]>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");

  const lines = normalized.split("\n");
  const blocks = [];
  let listItems = [];

  const flushList = () => {
    if (listItems.length > 0) {
      blocks.push(`<ul class="update-notes-list">${listItems.map((item) => `<li>${item}</li>`).join("")}</ul>`);
      listItems = [];
    }
  };

  for (const rawLine of lines) {
    let line = rawLine.trim();
    if (!line) {
      flushList();
      continue;
    }
    // GitHub 저장소 주소 및 자동 생성 Full Changelog 줄 제거
    if (/full\s*changelog/i.test(line) || /https?:\/\/github\.com\/handsun000\//i.test(line)) {
      continue;
    }
    // 개발용 소스 파일 목록 괄호만 제거 예: (`foo.ts`, `bar.js`) — 일반 설명 (`-`) 등은 보존
    line = line
      .replace(
        /\s*\((?:`[^`]*\.(?:ts|tsx|js|cjs|mjs|yml|yaml|json|py|md|html|css)`(?:\s*,\s*`[^`]*\.(?:ts|tsx|js|cjs|mjs|yml|yaml|json|py|md|html|css)`)*)\)/gi,
        ""
      )
      .trim();
    if (!line) continue;

    if (/^#{1,3}\s+/.test(line)) {
      flushList();
      const headingText = line.replace(/^#{1,3}\s+/, "").replace(/\s*:\s*$/, "").trim();
      blocks.push(`<div class="update-notes-heading">${formatInlineMarkdown(headingText)}</div>`);
      continue;
    }

    if (/^[-*•]\s+/.test(line)) {
      listItems.push(formatInlineMarkdown(line.replace(/^[-*•]\s+/, "").trim()));
      continue;
    }

    const numMatch = line.match(/^\d+\.\s+(.+)$/);
    if (numMatch) {
      flushList();
      const cleanHeading = numMatch[1].replace(/\s*:\s*$/, "").trim();
      blocks.push(`<div class="update-notes-heading">${formatInlineMarkdown(cleanHeading)}</div>`);
      continue;
    }

    flushList();
    blocks.push(`<p class="update-notes-para">${formatInlineMarkdown(line)}</p>`);
  }
  flushList();

  return blocks.length > 0 ? blocks.join("") : getDefaultReleaseNotesHtml();
}

function renderAppUpdateModalContent() {
  const modalOverlay = document.getElementById("app-update-modal-overlay");
  if (!modalOverlay || modalOverlay.classList.contains("hidden")) return;

  const tagEl = document.getElementById("app-update-version-tag");
  const curVerEl = document.getElementById("app-update-current-ver");
  const dateEl = document.getElementById("app-update-release-date");
  const notesBody = document.getElementById("app-update-notes-body");
  const errorBanner = document.getElementById("app-update-error-banner");
  const progressWrap = document.getElementById("app-update-progress-wrap");
  const progressStatus = document.getElementById("app-update-progress-status");
  const progressPercent = document.getElementById("app-update-progress-percent");
  const progressFill = document.getElementById("app-update-progress-fill");
  const progressSpeed = document.getElementById("app-update-progress-speed");
  const btnCancel = document.getElementById("btn-cancel-app-update");
  const btnDismiss = document.getElementById("btn-dismiss-app-update");
  const btnAction = document.getElementById("btn-action-app-update");

  const {
    status,
    latestVersion,
    currentVersion,
    publishedAt,
    releaseNotes,
    downloadProgress,
    isSimulation,
    error,
    notice,
    downloadUrl,
  } = appUpdateState;
  const isDesktop = Boolean(window.electronAPI && window.electronAPI.appUpdate);

  if (tagEl) tagEl.textContent = latestVersion ? `v${latestVersion}` : (currentVersion ? `v${currentVersion}` : "-");
  if (curVerEl) curVerEl.textContent = `현재 버전: ${currentVersion ? `v${currentVersion}` : "확인 중"}${isSimulation ? " (미리보기)" : ""}`;
  if (dateEl) {
    dateEl.textContent = publishedAt ? new Date(publishedAt).toLocaleDateString() : "";
  }

  if (notesBody) {
    notesBody.innerHTML = releaseNotes ? formatReleaseNotesMarkdown(releaseNotes) : getDefaultReleaseNotesHtml();
  }

  if (errorBanner) {
    if (status === "error") {
      errorBanner.className = "app-update-error-banner";
      errorBanner.textContent = `⚠️ ${translateUpdateError(error)}`;
    } else if (notice) {
      errorBanner.className = "app-update-error-banner is-warning";
      errorBanner.textContent = notice;
    } else {
      errorBanner.className = "app-update-error-banner hidden";
      errorBanner.textContent = "";
    }
  }

  if (btnCancel) {
    btnCancel.classList.toggle("hidden", status !== "downloading");
    btnCancel.disabled = false;
  }
  if (btnDismiss) {
    btnDismiss.textContent = status === "downloading" ? "백그라운드에서 받기" : "나중에";
  }

  if (status === "downloading") {
    if (progressWrap) progressWrap.classList.remove("hidden");
    const pct = Math.max(0, Math.min(100, Math.round(Number(downloadProgress?.percent ?? 0))));
    if (progressStatus) {
      progressStatus.textContent = pct === 0 ? "업데이트 서버에 연결하는 중..." : "최신 앱 패키지 다운로드 중...";
    }
    if (progressPercent) progressPercent.textContent = `${pct}%`;
    if (progressFill) {
      progressFill.style.width = `${pct}%`;
      progressFill.style.background = "";
    }

    if (progressSpeed) {
      const transferred = Number(downloadProgress?.transferred || 0);
      const total = Number(downloadProgress?.total || 0);
      const bps = Number(downloadProgress?.bytesPerSecond || 0);
      const parts = [];
      if (total > 0) {
        parts.push(`${(transferred / (1024 * 1024)).toFixed(1)} MB / ${(total / (1024 * 1024)).toFixed(1)} MB`);
      }
      if (bps > 0) {
        parts.push(`${(bps / (1024 * 1024)).toFixed(1)} MB/s`);
      }
      progressSpeed.textContent = parts.length > 0 ? parts.join(" · ") : "응답을 기다리는 중...";
    }

    if (btnAction) {
      btnAction.disabled = true;
      btnAction.textContent = `다운로드 중 (${pct}%)`;
      btnAction.className = "btn btn-secondary";
      btnAction.style.background = "";
      btnAction.style.borderColor = "";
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
    if (progressStatus) progressStatus.textContent = "다운로드 실패";
    if (progressPercent) progressPercent.textContent = "실패";
    if (progressFill) {
      progressFill.style.width = "100%";
      progressFill.style.background = "#ef4444";
    }
    if (progressSpeed) progressSpeed.textContent = "네트워크 상태 확인 후 [다시 시도]를 눌러 주세요.";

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

  if (updateAvailable || status === "available" || status === "downloading" || status === "downloaded" || status === "error") {
    widget.style.display = "inline-flex";
    btnUpdate.classList.remove("downloading", "ready-to-restart");

    if (status === "downloading") {
      btnUpdate.classList.add("downloading");
      const pct = Math.max(0, Math.min(100, Math.round(Number(downloadProgress?.percent ?? 0))));
      updateLabel.textContent = `다운로드 ${pct}%`;
      updateIcon.innerHTML = '<svg class="ui-icon-xs"><use href="#ico-clock"></use></svg>';
    } else if (status === "downloaded") {
      btnUpdate.classList.add("ready-to-restart");
      updateLabel.textContent = "재시작하여 적용";
      updateIcon.innerHTML = '<svg class="ui-icon-xs"><use href="#ico-refresh"></use></svg>';
    } else if (status === "error") {
      updateLabel.textContent = latestVersion ? `업데이트 실패 · v${latestVersion}` : "업데이트 실패";
      updateIcon.innerHTML = '<svg class="ui-icon-xs"><use href="#ico-alert"></use></svg>';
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
  const isDesktop = Boolean(window.electronAPI && window.electronAPI.appUpdate);
  try {
    const res = await fetch("/api/app-update/status");
    if (res.ok) {
      const data = await res.json();
      if (isDesktop && (appUpdateState.status === "downloading" || appUpdateState.status === "downloaded" || appUpdateState.status === "error")) {
        return;
      }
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
      updateAppUpdateState({ status: "checking", error: "", notice: "" });
      break;
    case "available":
      clearDownloadStallTimer();
      updateAppUpdateState({
        status: "available",
        updateAvailable: true,
        latestVersion: payload.version,
        releaseName: payload.releaseName || `v${payload.version}`,
        releaseNotes: payload.releaseNotes || "",
        publishedAt: payload.releaseDate || "",
        isSimulation: Boolean(payload.isSimulation),
        error: "",
        notice: "",
      });
      break;
    case "not-available":
      clearDownloadStallTimer();
      updateAppUpdateState({
        status: "not-available",
        updateAvailable: false,
        currentVersion: payload.version || appUpdateState.currentVersion,
        error: "",
        notice: "",
      });
      break;
    case "download-progress":
      resetDownloadStallTimer();
      updateAppUpdateState({
        status: "downloading",
        updateAvailable: true,
        downloadProgress: payload,
        error: "",
        notice: "",
      });
      break;
    case "downloaded":
      clearDownloadStallTimer();
      updateAppUpdateState({
        status: "downloaded",
        updateAvailable: true,
        latestVersion: payload.version,
        downloadProgress: { percent: 100 },
        error: "",
        notice: "",
      });
      break;
    case "cancelled":
      clearDownloadStallTimer();
      if (appUpdatePollTimer) {
        clearInterval(appUpdatePollTimer);
        appUpdatePollTimer = null;
      }
      updateAppUpdateState({
        status: "available",
        updateAvailable: Boolean(appUpdateState.latestVersion),
        downloadProgress: null,
        error: "",
        notice: payload?.message || "다운로드가 취소되었습니다. 필요할 때 다시 다운로드할 수 있습니다.",
      });
      break;
    case "error":
      clearDownloadStallTimer();
      console.warn("[AppUpdate] Error:", payload?.message);
      updateAppUpdateState({
        status: "error",
        updateAvailable: Boolean(appUpdateState.latestVersion),
        error: payload?.message || "업데이트 다운로드 중 오류가 발생했습니다.",
        notice: "",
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
          clearDownloadStallTimer();
          clearInterval(appUpdatePollTimer);
          appUpdatePollTimer = null;
        }
      }
    } catch {
      clearDownloadStallTimer();
      clearInterval(appUpdatePollTimer);
      appUpdatePollTimer = null;
    }
  }, 400);
}

async function handleCancelAppUpdate() {
  const isDesktop = Boolean(window.electronAPI && window.electronAPI.appUpdate);
  const { isSimulation } = appUpdateState;
  clearDownloadStallTimer();
  if (appUpdatePollTimer) {
    clearInterval(appUpdatePollTimer);
    appUpdatePollTimer = null;
  }
  if (isDesktop && !isSimulation && typeof window.electronAPI.appUpdate.cancelDownload === "function") {
    window.electronAPI.appUpdate.cancelDownload();
  } else if (isSimulation) {
    try {
      await fetch("/api/app-update/reset", { method: "POST" });
    } catch {}
  }
  updateAppUpdateState({
    status: "available",
    downloadProgress: null,
    error: "",
    notice: "다운로드가 취소되었습니다. 필요할 때 다시 다운로드할 수 있습니다.",
  });
}

async function handleAppUpdateAction() {
  const isDesktop = Boolean(window.electronAPI && window.electronAPI.appUpdate);
  const { status, isSimulation } = appUpdateState;

  if (status === "downloaded") {
    if (isDesktop && !isSimulation) {
      window.electronAPI.appUpdate.quitAndInstall();
    } else {
      await showFluentDialog("미리보기 완료: 실제 설치 앱에서는 지금 재시작되어 최신 버전으로 자동 설치됩니다.", {
        title: "업데이트 미리보기 완료",
      });
      closeAppUpdateModal();
      try {
        await fetch("/api/app-update/reset", { method: "POST" });
        fetchAppUpdateStatus();
      } catch {}
    }
    return;
  }

  if (isDesktop && !isSimulation) {
    updateAppUpdateState({ status: "downloading", downloadProgress: { percent: 0 }, error: "", notice: "" });
    resetDownloadStallTimer();
    window.electronAPI.appUpdate.downloadUpdate();
  } else if (!isSimulation) {
    const targetUrl = appUpdateState.downloadUrl || appUpdateState.htmlUrl;
    if (targetUrl) {
      window.open(targetUrl, "_blank", "noopener,noreferrer");
    } else {
      await showFluentDialog("다운로드할 최신 설치 파일 주소를 찾지 못했습니다. 잠시 후 다시 시도해 주세요.", {
        title: "다운로드 안내",
      });
    }
  } else {
    updateAppUpdateState({ status: "downloading", downloadProgress: { percent: 0 }, error: "", notice: "" });
    resetDownloadStallTimer();
    try {
      await fetch("/api/app-update/simulate-download", { method: "POST" });
      pollSimulationDownloadProgress();
    } catch (e) {
      clearDownloadStallTimer();
      updateAppUpdateState({ status: "error", error: e?.message || "다운로드를 시작하지 못했습니다." });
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
      updateAppUpdateState({ ...data, error: "", notice: "" });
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
  const btnCancel = document.getElementById("btn-cancel-app-update");
  const btnAction = document.getElementById("btn-action-app-update");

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
  if (btnCancel) btnCancel.addEventListener("click", handleCancelAppUpdate);
  if (modalOverlay) {
    modalOverlay.addEventListener("click", (e) => {
      if (e.target === modalOverlay) closeAppUpdateModal();
    });
  }
  if (btnAction) btnAction.addEventListener("click", handleAppUpdateAction);
}
