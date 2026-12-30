const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("electronAPI", {
  isDesktop: true,
  setTheme: (theme) => {
    ipcRenderer.send("desktop:set-theme", theme);
  },
  appUpdate: {
    checkForUpdates: () => {
      ipcRenderer.send("desktop:app-update-check");
    },
    downloadUpdate: () => {
      ipcRenderer.send("desktop:app-update-download");
    },
    cancelDownload: () => {
      ipcRenderer.send("desktop:app-update-cancel");
    },
    quitAndInstall: () => {
      ipcRenderer.send("desktop:app-update-quit-and-install");
    },
    simulateTest: (options) => {
      ipcRenderer.send("desktop:app-update-simulate", options);
    },
    onUpdateEvent: (callback) => {
      const listener = (_event, eventName, data) => callback(eventName, data);
      ipcRenderer.on("app-update-event", listener);
      return () => ipcRenderer.removeListener("app-update-event", listener);
    },
  },
});

window.addEventListener("DOMContentLoaded", () => {
  document.documentElement.setAttribute("data-desktop", "true");
  const savedTheme =
    localStorage.getItem("screen_demo_theme") ||
    document.documentElement.getAttribute("data-theme") ||
    "light";
  ipcRenderer.send("desktop:set-theme", savedTheme);
});
