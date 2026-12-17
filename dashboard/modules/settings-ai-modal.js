// Target URL Config, Auth Session Management & AI Execution Mode Controller
import { escapeHtmlAttr, showAppAlert, showAppConfirm } from "./dialogs.js";
import { studioState, uiIcon } from "./studio-state.js";

export function createSettingsAiController(deps) {
  const getTargetBaseUrlInput = () => deps.getTargetBaseUrlInput?.();
  const getBtnValidateProject = () => deps.getBtnValidateProject?.();
  const getProjectStatusBadge = () => deps.getProjectStatusBadge?.();
  const getProjectStatusText = () => deps.getProjectStatusText?.();
  const getPillProjectName = () => deps.getPillProjectName?.();
  const getPillGw = () => deps.getPillGw?.();
  const notifyAlert = (msg) => (deps.alert ? deps.alert(msg) : showAppAlert(msg));

  async function fetchConfig() {
    try {
      const res = await fetch("/api/config");
      const data = await res.json();
      const config = data.config;
      const analysis = data.analysis;
      if (typeof deps.setProjectAnalysis === "function") {
        deps.setProjectAnalysis(analysis);
      }

      const targetBaseUrlInput = getTargetBaseUrlInput();
      if (targetBaseUrlInput) {
        targetBaseUrlInput.value = config.targetBaseUrl || "";
      }

      updateProjectAnalysisUI(analysis, config.targetBaseUrl);
    } catch (err) {
      console.error("fetchConfig failed:", err);
    }
  }

  function updateProjectAnalysisUI(analysis, targetUrlOverride) {
    const projectStatusBadge = getProjectStatusBadge();
    const projectStatusText = getProjectStatusText();
    const pillProjectName = getPillProjectName();
    const targetBaseUrlInput = getTargetBaseUrlInput();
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
    const targetBaseUrlInput = getTargetBaseUrlInput();
    const btnValidateProject = getBtnValidateProject();
    let targetBaseUrl = targetBaseUrlInput ? targetBaseUrlInput.value.trim() : "";

    if (!targetBaseUrl) {
      notifyAlert("접속 대상 서비스 URL을 입력해주세요.");
      return;
    }
    if (!/^https?:\/\//i.test(targetBaseUrl)) {
      targetBaseUrl = "http://" + targetBaseUrl;
      if (targetBaseUrlInput) targetBaseUrlInput.value = targetBaseUrl;
    }

    if (btnValidateProject) {
      btnValidateProject.disabled = true;
      btnValidateProject.textContent = "저장 중...";
    }

    try {
      const res = await fetch("/api/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetProjectPath: "", targetBaseUrl }),
      });

      const data = await res.json();
      updateProjectAnalysisUI(data.analysis, data.config.targetBaseUrl);
      notifyAlert(`타겟 접속 URL이 저장되었습니다!\n- 접속 URL: ${data.config.targetBaseUrl}`);
    } catch (err) {
      notifyAlert("설정 저장 실패: " + err.message);
    } finally {
      if (btnValidateProject) {
        btnValidateProject.disabled = false;
        btnValidateProject.textContent = "💾 URL 저장";
      }
    }
  }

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

      studioState.latestAuthStatusData = {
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
    const targetBaseUrlInput = getTargetBaseUrlInput();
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

    const targetBaseUrlInput = getTargetBaseUrlInput();
    const authData = studioState.latestAuthStatusData || {};
    const effectiveUrl = (targetBaseUrlInput?.value || authData.targetBaseUrl || "").trim();
    const hasSession = Boolean(authData.hasAuthSession);
    const autoConfigured = Boolean(authData.autoLoginConfigured);
    const autoHosts = Array.isArray(authData.autoLoginHosts) ? authData.autoLoginHosts : [];
    const autoHostsText =
      autoConfigured && autoHosts.length > 0
        ? `설정됨 (${autoHosts.join(", ")})`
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
              <span id="auth-modal-path-text" style="color:var(--text);font-family:var(--font-mono);word-break:break-all;">${escapeHtmlAttr(authData.authSessionPath || "없음")}</span>
            </div>
            <div style="display:flex;gap:10px;align-items:baseline;">
              <span style="min-width:96px;color:var(--text-3);font-weight:600;flex-shrink:0;">마지막 저장</span>
              <span id="auth-modal-updated-text" style="color:var(--text-2);font-family:var(--font-mono);">${escapeHtmlAttr(formatAuthTimestamp(authData.authSessionUpdatedAt))}</span>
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

  function getActiveApiProviderInfo(data = studioState.latestAiStatusData) {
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
      studioState.latestAiStatusData = {
        ...studioState.latestAiStatusData,
        ...data,
      };
    }
    const mode = studioState.latestAiStatusData.aiMode === "cli" ? "cli" : "api";

    document.querySelectorAll(".ai-mode-seg-btn").forEach((btn) => {
      const btnMode = btn.getAttribute("data-ai-mode");
      btn.classList.toggle("active", btnMode === mode);
    });

    const pillAi = document.getElementById("pill-ai");
    if (!pillAi) return;

    if (mode === "cli") {
      const provider = escapeHtmlAttr(studioState.latestAiStatusData.aiCliProvider || "agy");
      const cliModel = escapeHtmlAttr(studioState.latestAiStatusData.aiCliModel || "default");
      pillAi.innerHTML = `<span class="status-dot" style="background:var(--ok)"></span><span>CLI · ${provider} (${cliModel})</span>`;
      pillAi.title = `현재 💻 로컬 CLI 모드 활성 (${studioState.latestAiStatusData.aiCliProvider || "agy"}/${studioState.latestAiStatusData.aiCliModel || "default"} · API 요금 ₩0) — 클릭하여 모델 변경 및 사용량 보기`;
    } else {
      const activeApi = getActiveApiProviderInfo(studioState.latestAiStatusData);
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
          availableClis: data.availableClis || studioState.latestAiStatusData.availableClis,
          modelCatalog: data.modelCatalog || studioState.latestAiStatusData.modelCatalog,
        });
      }
      await fetchStatus();
    } catch (err) {
      showAppAlert("AI 실행 모드 전환 실패: " + err.message);
    }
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

      studioState.latestAiStatusData = {
        ...studioState.latestAiStatusData,
        ...usage,
      };
      syncAiModeUI();

      const currentMode = usage.aiMode || studioState.latestAiStatusData.aiMode || "api";
      let selectedApiProvider = usage.aiApiProvider || studioState.latestAiStatusData.aiApiProvider || "gemini";
      let currentCliProvider = usage.aiCliProvider || studioState.latestAiStatusData.aiCliProvider || "agy";
      let modelCatalog = usage.modelCatalog || studioState.latestAiStatusData.modelCatalog || { api: {}, cli: {} };
      const rawClis = Array.isArray(usage.availableClis)
        ? usage.availableClis
        : studioState.latestAiStatusData.availableClis || [];
      let availableClis = [
        ...rawClis.filter((c) => c.installed),
        ...rawClis.filter((c) => !c.installed),
      ];
      const initialCliEntry = availableClis.find((c) => c.id === currentCliProvider) || availableClis[0];
      let currentCliModel =
        usage.aiCliModel ||
        studioState.latestAiStatusData.aiCliModel ||
        initialCliEntry?.models?.[0]?.id ||
        "default";
      let currentCliFallbackProvider =
        usage.aiCliFallbackProvider || studioState.latestAiStatusData.aiCliFallbackProvider || "none";
      let currentCliFallbackModel =
        usage.aiCliFallbackModel || studioState.latestAiStatusData.aiCliFallbackModel || "";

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

            studioState.latestAiStatusData = {
              ...studioState.latestAiStatusData,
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
              studioState.latestAiStatusData.modelCatalog = modelCatalog;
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
              studioState.latestAiStatusData.availableClis = availableClis;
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
            studioState.latestAiStatusData.modelCatalog = modelCatalog;
            if (catalogMetaEl) {
              catalogMetaEl.textContent = formatCatalogMetaText(modelCatalog);
            }
          }
          if (Array.isArray(dataRef.availableClis)) {
            availableClis = [
              ...dataRef.availableClis.filter((c) => c.installed),
              ...dataRef.availableClis.filter((c) => !c.installed),
            ];
            studioState.latestAiStatusData.availableClis = availableClis;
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

  function bindEvents() {
    const btnValidateProject = getBtnValidateProject();
    if (btnValidateProject) btnValidateProject.addEventListener("click", handleSaveConfig);

    const pillGw = getPillGw();
    const targetBaseUrlInput = getTargetBaseUrlInput();
    if (pillGw && targetBaseUrlInput) {
      pillGw.addEventListener("click", () => {
        if (typeof deps.switchTab === "function") deps.switchTab("tab-generator");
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
        fetch("/api/auth/complete", { method: "POST" }).catch(() => {});
        closeLoginModal();
      });
    }

    if (btnCancelLoginModal) {
      btnCancelLoginModal.addEventListener("click", () => {
        fetch("/api/auth/complete", { method: "POST" }).catch(() => {});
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
  }
  }

  return {
    fetchConfig,
    updateProjectAnalysisUI,
    handleSaveConfig,
    formatAuthTimestamp,
    fetchStatus,
    startInteractiveLoginFlow,
    openAuthSessionModal,
    getActiveApiProviderInfo,
    syncAiModeUI,
    switchAiExecutionModeQuick,
    openAiUsageModal,
    bindEvents,
  };
}
