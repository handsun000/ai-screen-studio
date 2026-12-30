const { app, BrowserWindow, ipcMain, nativeTheme, shell } = require("electron");
const path = require("path");
const fs = require("fs");
const http = require("http");
const { spawn, execSync } = require("child_process");
const { setupBundledEnvironment } = require("./bundled-env.cjs");

let autoUpdater = null;
let CancellationToken = null;
try {
  const updaterModule = require("electron-updater");
  autoUpdater = updaterModule.autoUpdater;
  CancellationToken = updaterModule.CancellationToken || null;
  if (autoUpdater) {
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = true;
  }
} catch (err) {
  console.warn("[Desktop] electron-updater not loaded:", err.message);
}

const ROOT_DIR = path.resolve(__dirname, "..");
setupBundledEnvironment(ROOT_DIR);

const envPath = path.join(ROOT_DIR, ".env");
const exampleEnvPath = path.join(ROOT_DIR, ".env.example");
if (!fs.existsSync(envPath) && fs.existsSync(exampleEnvPath)) {
  try {
    fs.copyFileSync(exampleEnvPath, envPath);
  } catch {}
}
const ICON_PATH = path.join(ROOT_DIR, "assets", "icon.ico");
const PRELOAD_PATH = path.join(__dirname, "desktop-preload.cjs");
const PORT = process.env.DASHBOARD_PORT || 3333;
const DASHBOARD_URL = `http://localhost:${PORT}`;

const UPDATE_CHECK_INTERVAL_MS = 15 * 60 * 1000;
const UPDATE_FOCUS_COOLDOWN_MS = 5 * 60 * 1000;

let mainWindow = null;
let updateCheckTimer = null;
let lastAutoUpdateCheckAt = 0;
let isUpdateDownloadingOrReady = false;
let activeDownloadCancelToken = null;

function triggerBackgroundUpdateCheck() {
  if (!app.isPackaged || !autoUpdater || !mainWindow || mainWindow.isDestroyed() || isUpdateDownloadingOrReady) {
    return;
  }
  lastAutoUpdateCheckAt = Date.now();
  autoUpdater.checkForUpdates().catch(() => {});
}
let serverProcess = null;
let spawnedByDesktop = false;

app.setName("Screen Demo Studio");
if (process.platform === "win32") {
  app.setAppUserModelId("com.screendemo.studio");
}

const gotSingleLock = app.requestSingleInstanceLock();
if (!gotSingleLock) {
  app.quit();
  process.exit(0);
}

app.on("second-instance", () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

function applyOverlayTheme(theme) {
  const isDark = theme === "dark";
  nativeTheme.themeSource = isDark ? "dark" : "light";
  if (mainWindow && !mainWindow.isDestroyed() && typeof mainWindow.setTitleBarOverlay === "function") {
    try {
      mainWindow.setTitleBarOverlay({
        color: isDark ? "#272727" : "#f9f9f9",
        symbolColor: isDark ? "#ffffff" : "#1a1a1a",
        height: 51,
      });
    } catch {
      // ignore if unsupported on older OS builds
    }
  }
}

ipcMain.on("desktop:set-theme", (_event, theme) => {
  applyOverlayTheme(theme);
});

function setupAutoUpdater(win) {
  if (!autoUpdater || !win) return;

  function broadcast(eventName, payload) {
    if (win && !win.isDestroyed()) {
      win.webContents.send("app-update-event", eventName, payload);
    }
  }

  autoUpdater.removeAllListeners();

  autoUpdater.on("checking-for-update", () => {
    broadcast("checking", { version: app.getVersion() });
  });

  autoUpdater.on("update-available", (info) => {
    broadcast("available", {
      version: info.version,
      releaseName: info.releaseName || `v${info.version}`,
      releaseNotes: typeof info.releaseNotes === "string" ? info.releaseNotes : "",
      releaseDate: info.releaseDate,
      isSimulation: false,
    });
  });

  autoUpdater.on("update-not-available", (info) => {
    isUpdateDownloadingOrReady = false;
    broadcast("not-available", {
      version: info?.version || app.getVersion(),
      isSimulation: false,
    });
  });

  autoUpdater.on("download-progress", (progressObj) => {
    isUpdateDownloadingOrReady = true;
    broadcast("download-progress", {
      percent: Math.round(progressObj.percent),
      bytesPerSecond: progressObj.bytesPerSecond,
      transferred: progressObj.transferred,
      total: progressObj.total,
    });
  });

  autoUpdater.on("update-downloaded", (info) => {
    isUpdateDownloadingOrReady = true;
    broadcast("downloaded", {
      version: info.version,
      releaseName: info.releaseName,
    });
  });

  autoUpdater.on("error", (err) => {
    if (activeDownloadCancelToken && activeDownloadCancelToken.cancelled) {
      return;
    }
    const msg = err?.message || String(err);
    if (/cancel(?:led|ed)/i.test(msg)) {
      return;
    }
    isUpdateDownloadingOrReady = false;
    broadcast("error", {
      message: msg,
    });
  });
}

ipcMain.on("desktop:app-update-check", async () => {
  if (!autoUpdater) return;
  try {
    if (app.isPackaged) {
      await autoUpdater.checkForUpdates();
    } else {
      console.log("[Desktop] Dev mode update check triggered (trying GitHub release)...");
      try {
        await autoUpdater.checkForUpdates();
      } catch (err) {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send("app-update-event", "not-available", {
            version: app.getVersion(),
            message: "개발 모드: GitHub 릴리즈 에셋이 아직 없거나 로컬 개발 중입니다.",
          });
        }
      }
    }
  } catch (err) {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("app-update-event", "error", { message: err.message });
    }
  }
});

ipcMain.on("desktop:app-update-download", async () => {
  if (!autoUpdater) return;
  const token = CancellationToken ? new CancellationToken() : null;
  activeDownloadCancelToken = token;
  isUpdateDownloadingOrReady = true;
  try {
    if (token) {
      await autoUpdater.downloadUpdate(token);
    } else {
      await autoUpdater.downloadUpdate();
    }
  } catch (err) {
    const msg = err?.message || String(err);
    const wasCancelled = Boolean(token && token.cancelled) || /cancel(?:led|ed)/i.test(msg);
    isUpdateDownloadingOrReady = false;
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (wasCancelled) {
        mainWindow.webContents.send("app-update-event", "cancelled", {
          message: "업데이트 다운로드가 취소되었습니다.",
        });
      } else {
        mainWindow.webContents.send("app-update-event", "error", { message: msg });
      }
    }
  } finally {
    if (activeDownloadCancelToken === token) {
      activeDownloadCancelToken = null;
    }
  }
});

ipcMain.on("desktop:app-update-cancel", () => {
  const token = activeDownloadCancelToken;
  if (token && typeof token.cancel === "function") {
    try {
      token.cancel();
    } catch {}
  }
  activeDownloadCancelToken = null;
  isUpdateDownloadingOrReady = false;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("app-update-event", "cancelled", {
      message: "업데이트 다운로드가 취소되었습니다.",
    });
  }
});

ipcMain.on("desktop:app-update-quit-and-install", () => {
  if (!autoUpdater) return;
  stopBackendServer();
  autoUpdater.quitAndInstall(false, true);
});

// 테스트 및 시뮬레이션용 IPC 핸들러
ipcMain.on("desktop:app-update-simulate", (_event, options) => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const targetVer =
    options?.version ||
    (() => {
      const parts = String(app.getVersion() || "0.4.0")
        .split(".")
        .map((n) => parseInt(n, 10) || 0);
      parts[1] = (parts[1] || 0) + 1;
      parts[2] = 0;
      return parts.slice(0, 3).join(".");
    })();

  // 1. Available 알림
  mainWindow.webContents.send("app-update-event", "available", {
    version: targetVer,
    releaseName: `Screen Demo Studio v${targetVer} (시뮬레이션)`,
    releaseNotes: `### ✨ 주요 변경 내역 (v${targetVer})\n\n- Antigravity 스타일 우측 상단 자동 업데이트 위젯\n- 원클릭 다운로드 & 백그라운드 설치 지원\n- 헬스체크 및 안정성 최적화`,
    isSimulation: true,
  });
});

function checkServerReady() {
  return new Promise((resolve) => {
    const req = http.get(`${DASHBOARD_URL}/api/ai-usage`, { timeout: 1200 }, (res) => {
      const ct = String(res.headers["content-type"] || "");
      res.resume();
      resolve(res.statusCode === 200 && ct.includes("application/json"));
    });
    req.on("error", () => resolve(false));
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
  });
}

function killStalePortServer() {
  if (process.platform !== "win32") return;
  try {
    const out = execSync(
      `powershell -NoProfile -Command "(Get-NetTCPConnection -LocalPort ${PORT} -State Listen -ErrorAction SilentlyContinue).OwningProcess"`,
      { encoding: "utf8", windowsHide: true }
    ).trim();
    const pid = parseInt(out.split(/\r?\n/)[0], 10);
    if (pid && pid > 0) {
      console.log(`[Desktop] Killing stale server process PID ${pid} on port ${PORT}...`);
      execSync(`taskkill /pid ${pid} /T /F`, { stdio: "ignore", windowsHide: true });
    }
  } catch {
    // ignore if none
  }
}

async function ensureBackendServer() {
  const alreadyRunning = await checkServerReady();
  if (alreadyRunning) {
    console.log(`[Desktop] Existing up-to-date dashboard server detected at ${DASHBOARD_URL}`);
    return true;
  }

  killStalePortServer();

  console.log(`[Desktop] Starting dashboard server on port ${PORT}...`);
  const tsxCli = path.join(ROOT_DIR, "node_modules", "tsx", "dist", "cli.mjs");
  const serverScript = path.join(ROOT_DIR, "scripts", "dashboard-server.ts");

  let nodeBin = "node";
  let spawnArgs = [tsxCli, "watch", serverScript];
  const spawnEnv = {
    ...process.env,
    DESKTOP_APP: "1",
  };

  if (app.isPackaged) {
    // In packaged Electron app, use Electron executable itself as Node runner (no host Node needed)
    nodeBin = process.execPath;
    spawnEnv.ELECTRON_RUN_AS_NODE = "1";
    // Check if compiled cjs server exists, otherwise run tsx cli bundled in app
    const bundledCjs = path.join(__dirname, "dashboard-server.cjs");
    if (fs.existsSync(bundledCjs)) {
      spawnArgs = [bundledCjs];
    } else {
      spawnArgs = [tsxCli, serverScript];
    }
  } else {
    const defaultNode = "C:\\Program Files\\nodejs\\node.exe";
    nodeBin = fs.existsSync(defaultNode) ? defaultNode : "node";
  }

  serverProcess = spawn(nodeBin, spawnArgs, {
    cwd: ROOT_DIR,
    env: spawnEnv,
    stdio: "ignore",
    windowsHide: true,
  });
  spawnedByDesktop = true;

  for (let i = 0; i < 60; i++) {
    const ready = await checkServerReady();
    if (ready) {
      console.log(`[Desktop] Dashboard server is ready at ${DASHBOARD_URL}`);
      return true;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

function stopBackendServer() {
  if (!serverProcess || !spawnedByDesktop) return;
  try {
    if (process.platform === "win32" && serverProcess.pid) {
      execSync(`taskkill /pid ${serverProcess.pid} /T /F`, { stdio: "ignore", windowsHide: true });
    } else {
      serverProcess.kill("SIGTERM");
    }
  } catch {
    // ignore cleanup errors
  }
  serverProcess = null;
}

function getSplashDataUrl() {
  const html = `<!DOCTYPE html>
<html lang="ko">
<head>
<meta charset="UTF-8">
<style>
  body {
    margin: 0;
    height: 100vh;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    background: #f3f3f3;
    color: #1a1a1a;
    font-family: "Segoe UI Variable Text", "Pretendard Variable", "Malgun Gothic", sans-serif;
    user-select: none;
    -webkit-app-region: drag;
  }
  .logo-card {
    width: 84px;
    height: 84px;
    margin-bottom: 18px;
    filter: drop-shadow(0 8px 20px rgba(0, 95, 184, 0.25));
    animation: pulse 1.8s ease-in-out infinite;
  }
  h1 {
    margin: 0 0 6px;
    font-size: 20px;
    font-weight: 700;
    letter-spacing: -0.02em;
  }
  h1 span { color: #005fb8; }
  p {
    margin: 0;
    font-size: 13px;
    color: #5c5c5c;
  }
  @keyframes pulse {
    0%, 100% { transform: scale(1); }
    50% { transform: scale(1.04); }
  }
</style>
</head>
<body>
  <svg class="logo-card" viewBox="0 0 512 512" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <linearGradient id="bgA" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="#0086F0"/>
        <stop offset="55%" stop-color="#005FB8"/>
        <stop offset="100%" stop-color="#003E7E"/>
      </linearGradient>
    </defs>
    <rect x="24" y="24" width="464" height="464" rx="108" fill="url(#bgA)"/>
    <rect x="88" y="144" width="232" height="224" rx="42" fill="#FFFFFF"/>
    <path d="M338 214 L412 162 C424 153 440 162 440 177 L440 335 C440 350 424 359 412 350 L338 298 Z" fill="#FFFFFF"/>
    <path d="M174 210 C174 202 183 197 190 202 L254 246 C260 250 260 262 254 266 L190 310 C183 315 174 310 174 302 Z" fill="#005FB8"/>
  </svg>
  <h1>Screen Demo <span>Studio</span></h1>
  <p>로컬 AI 스튜디오 엔진을 준비하고 있습니다...</p>
</body>
</html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

async function createWindow() {
  mainWindow = new BrowserWindow({
    title: "Screen Demo Studio",
    width: 1540,
    height: 940,
    minWidth: 1120,
    minHeight: 720,
    backgroundColor: "#f3f3f3",
    icon: ICON_PATH,
    autoHideMenuBar: true,
    titleBarStyle: "hidden",
    titleBarOverlay: {
      color: "#f9f9f9",
      symbolColor: "#1a1a1a",
      height: 51,
    },
    show: false,
    webPreferences: {
      preload: PRELOAD_PATH,
      nodeIntegration: false,
      contextIsolation: true,
    },
  });

  mainWindow.once("ready-to-show", () => {
    if (mainWindow) mainWindow.show();
  });

  // Sync overlay theme whenever page finishes loading
  mainWindow.webContents.on("did-finish-load", async () => {
    try {
      const currentTheme = await mainWindow.webContents.executeJavaScript(
        `document.documentElement.setAttribute("data-desktop", "true");
         localStorage.getItem("screen_demo_theme") || document.documentElement.getAttribute("data-theme") || "light";`
      );
      applyOverlayTheme(currentTheme);
    } catch {
      // ignore on splash screen
    }
  });

  // Open external target links in default browser
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (!url.startsWith(DASHBOARD_URL)) {
      shell.openExternal(url);
      return { action: "deny" };
    }
    return { action: "allow" };
  });

  // Keyboard shortcuts for convenience (F5 Reload, F12 DevTools)
  mainWindow.webContents.on("before-input-event", (event, input) => {
    if (input.type === "keyDown") {
      if (input.key === "F5" || (input.control && input.key.toLowerCase() === "r")) {
        event.preventDefault();
        mainWindow.webContents.reload();
      } else if (input.key === "F12" || (input.control && input.shift && input.key.toLowerCase() === "i")) {
        event.preventDefault();
        mainWindow.webContents.toggleDevTools();
      }
    }
  });

  const isAlreadyUp = await checkServerReady();
  if (!isAlreadyUp) {
    await mainWindow.loadURL(getSplashDataUrl());
    await ensureBackendServer();
  }

  await mainWindow.loadURL(DASHBOARD_URL);

  setupAutoUpdater(mainWindow);

  // Check for updates in background shortly after startup, periodically, and on focus return
  setTimeout(triggerBackgroundUpdateCheck, 4000);
  if (updateCheckTimer) clearInterval(updateCheckTimer);
  updateCheckTimer = setInterval(triggerBackgroundUpdateCheck, UPDATE_CHECK_INTERVAL_MS);

  mainWindow.on("focus", () => {
    if (Date.now() - lastAutoUpdateCheckAt >= UPDATE_FOCUS_COOLDOWN_MS) {
      triggerBackgroundUpdateCheck();
    }
  });

  mainWindow.on("closed", () => {
    if (updateCheckTimer) {
      clearInterval(updateCheckTimer);
      updateCheckTimer = null;
    }
    mainWindow = null;
  });
}

app.whenReady().then(createWindow);

app.on("window-all-closed", () => {
  stopBackendServer();
  app.quit();
});

app.on("before-quit", () => {
  if (updateCheckTimer) {
    clearInterval(updateCheckTimer);
    updateCheckTimer = null;
  }
  stopBackendServer();
});
