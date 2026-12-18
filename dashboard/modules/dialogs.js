// Shared UI utilities: Theme, Fluent In-App Dialogs, Escaping, Formatting

let activeDialogCleanup = null;

export function escapeHtmlAttr(str) {
  if (str === null || str === undefined) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function formatBytesToMbOrGb(bytes) {
  const num = Number(bytes || 0);
  if (num <= 0) return "0 MB";
  const mb = num / (1024 * 1024);
  if (mb >= 1024) {
    return `${(mb / 1024).toFixed(2)} GB (${mb.toFixed(0)} MB)`;
  }
  return `${mb.toFixed(1)} MB`;
}

export function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  const labelEl = document.getElementById("theme-toggle-label");
  if (labelEl) {
    labelEl.innerHTML =
      theme === "dark"
        ? '<svg class="ui-icon-sm"><use href="#ico-moon"></use></svg><span>다크</span>'
        : '<svg class="ui-icon-sm"><use href="#ico-sun"></use></svg><span>라이트</span>';
  }
  if (window.electronAPI && typeof window.electronAPI.setTheme === "function") {
    window.electronAPI.setTheme(theme);
  }
}

export function initTheme() {
  const savedTheme = localStorage.getItem("screen_demo_theme") || "light";
  applyTheme(savedTheme);
  const toggleBtn = document.getElementById("btn-theme-toggle");
  if (toggleBtn) {
    toggleBtn.addEventListener("click", () => {
      const current = document.documentElement.getAttribute("data-theme") || "light";
      const next = current === "dark" ? "light" : "dark";
      localStorage.setItem("screen_demo_theme", next);
      applyTheme(next);
    });
  }
}

// Windows 11 Fluent In-App Dialog (Replaces native Electron alert/confirm)
export function showFluentDialog(message, options = {}) {
  const mode = options.mode || "alert"; // "alert" | "confirm"
  const rawText = String(message == null ? "" : message).trim();

  let dialogType = "info";
  let titleText = "Screen Demo Studio";
  let badgeSymbol = "i";

  if (mode === "confirm") {
    dialogType = "warn";
    titleText = "실행 확인";
    badgeSymbol = "!";
  } else if (/실패|오류|에러|Error|❌/i.test(rawText)) {
    dialogType = "error";
    titleText = "작업 오류 안내";
    badgeSymbol = "✕";
  } else if (/성공|저장되었습니다|지정되었습니다|완료되었습니다|🎉|✅/.test(rawText)) {
    dialogType = "success";
    titleText = "완료 안내";
    badgeSymbol = "✓";
  } else if (/⚠️|입력해주세요|선택해주세요|없습니다|비어/.test(rawText)) {
    dialogType = "warn";
    titleText = "확인이 필요합니다";
    badgeSymbol = "!";
  }

  const cleanBody = rawText.replace(/^(?:⚠️|🎉|✅|❌)\s*/, "");

  return new Promise((resolve) => {
    if (typeof activeDialogCleanup === "function") {
      try {
        activeDialogCleanup(false);
      } catch {}
    }
    const existing = document.querySelector(".fluent-dialog-overlay");
    if (existing) existing.remove();

    const overlay = document.createElement("div");
    overlay.className = "fluent-dialog-overlay";

    const card = document.createElement("div");
    card.className = "fluent-dialog-card";
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-modal", "true");

    const header = document.createElement("div");
    header.className = "fluent-dialog-header";

    const iconEl = document.createElement("div");
    iconEl.className = `fluent-dialog-icon type-${dialogType}`;
    iconEl.textContent = badgeSymbol;

    const titleEl = document.createElement("div");
    titleEl.className = "fluent-dialog-title";
    titleEl.textContent = options.title || titleText;

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "fluent-dialog-close";
    closeBtn.title = "닫기 (Esc)";
    closeBtn.textContent = "✕";

    header.appendChild(iconEl);
    header.appendChild(titleEl);
    header.appendChild(closeBtn);

    const body = document.createElement("div");
    body.className = "fluent-dialog-body";
    body.textContent = cleanBody;

    const footer = document.createElement("div");
    footer.className = "fluent-dialog-footer";

    let cancelBtn = null;
    if (mode === "confirm") {
      cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "btn btn-secondary";
      cancelBtn.textContent = options.cancelText || "취소";
      footer.appendChild(cancelBtn);
    }

    const okBtn = document.createElement("button");
    okBtn.type = "button";
    okBtn.className = "btn btn-primary";
    okBtn.textContent = options.okText || (mode === "confirm" ? "계속 진행" : "확인");
    footer.appendChild(okBtn);

    card.appendChild(header);
    card.appendChild(body);
    card.appendChild(footer);
    overlay.appendChild(card);
    document.body.appendChild(overlay);

    let settled = false;
    const cleanup = (result) => {
      if (settled) return;
      settled = true;
      if (activeDialogCleanup === cleanup) {
        activeDialogCleanup = null;
      }
      document.removeEventListener("keydown", onKeyDown, true);
      overlay.remove();
      resolve(result);
    };
    activeDialogCleanup = cleanup;

    const onKeyDown = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        cleanup(false);
      } else if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        cleanup(true);
      }
    };

    document.addEventListener("keydown", onKeyDown, true);
    okBtn.addEventListener("click", () => cleanup(true));
    closeBtn.addEventListener("click", () => cleanup(false));
    if (cancelBtn) {
      cancelBtn.addEventListener("click", () => cleanup(false));
    }
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay && mode === "alert") {
        cleanup(false);
      }
    });

    setTimeout(() => okBtn.focus(), 10);
  });
}

export function showAppAlert(message, options = {}) {
  return showFluentDialog(message, { ...options, mode: "alert" });
}

export function showAppConfirm(message, options = {}) {
  return showFluentDialog(message, { ...options, mode: "confirm" });
}

export function showAppPrompt(message, options = {}) {
  const rawText = String(message == null ? "" : message).trim();
  return new Promise((resolve) => {
    if (typeof activeDialogCleanup === "function") {
      try {
        activeDialogCleanup(null);
      } catch {}
    }
    const existing = document.querySelector(".fluent-dialog-overlay");
    if (existing) existing.remove();

    const overlay = document.createElement("div");
    overlay.className = "fluent-dialog-overlay";

    const card = document.createElement("div");
    card.className = "fluent-dialog-card";
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-modal", "true");

    const header = document.createElement("div");
    header.className = "fluent-dialog-header";

    const iconEl = document.createElement("div");
    iconEl.className = "fluent-dialog-icon type-info";
    iconEl.textContent = "✎";

    const titleEl = document.createElement("div");
    titleEl.className = "fluent-dialog-title";
    titleEl.textContent = options.title || "입력";

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "fluent-dialog-close";
    closeBtn.title = "닫기 (Esc)";
    closeBtn.textContent = "✕";

    header.appendChild(iconEl);
    header.appendChild(titleEl);
    header.appendChild(closeBtn);

    const body = document.createElement("div");
    body.className = "fluent-dialog-body";
    if (rawText) {
      const desc = document.createElement("div");
      desc.textContent = rawText;
      desc.style.marginBottom = "10px";
      body.appendChild(desc);
    }

    const textarea = document.createElement("textarea");
    textarea.className = "fluent-dialog-textarea";
    textarea.rows = 3;
    textarea.value = options.defaultValue || "";
    textarea.placeholder = options.placeholder || "";
    body.appendChild(textarea);

    const footer = document.createElement("div");
    footer.className = "fluent-dialog-footer";

    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "btn btn-secondary";
    cancelBtn.textContent = options.cancelText || "취소";
    footer.appendChild(cancelBtn);

    const okBtn = document.createElement("button");
    okBtn.type = "button";
    okBtn.className = "btn btn-primary";
    okBtn.textContent = options.okText || "확인";
    footer.appendChild(okBtn);

    card.appendChild(header);
    card.appendChild(body);
    card.appendChild(footer);
    overlay.appendChild(card);
    document.body.appendChild(overlay);

    let settled = false;
    const cleanup = (result) => {
      if (settled) return;
      settled = true;
      if (activeDialogCleanup === cleanup) {
        activeDialogCleanup = null;
      }
      document.removeEventListener("keydown", onKeyDown, true);
      overlay.remove();
      resolve(result);
    };
    activeDialogCleanup = cleanup;

    const onKeyDown = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        cleanup(null);
      } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        e.stopPropagation();
        cleanup(textarea.value);
      }
    };

    document.addEventListener("keydown", onKeyDown, true);
    okBtn.addEventListener("click", () => cleanup(textarea.value));
    closeBtn.addEventListener("click", () => cleanup(null));
    cancelBtn.addEventListener("click", () => cleanup(null));

    setTimeout(() => {
      textarea.focus();
      const len = textarea.value.length;
      textarea.setSelectionRange(len, len);
    }, 10);
  });
}
