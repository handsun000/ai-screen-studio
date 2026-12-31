// Live Eyedropper Recorder, Snapshot/Lock Guards, Action Card Plan Editor & Record Pipeline Controller
import { escapeHtmlAttr, showAppAlert, showAppConfirm, showFluentDialog } from "./dialogs.js";
import {
  studioState,
  uiIcon,
  markLocalScenarioMutation,
  isPasswordLikeAction,
  collectKnownPasswords,
  redactPasswordString,
} from "./studio-state.js";

function isPasswordAction(act) {
  if (!act || act.type !== "type") return false;
  return isPasswordLikeAction(act);
}

export function createPlanEditorController(deps) {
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
    const moreBtn = document.getElementById("btn-toggle-plan-more-actions");
    const moreLabel = document.getElementById("plan-more-actions-label");
    const targetSlug = studioState.currentSlug || studioState.selectedScenario || "";
    const isLocked = Boolean(studioState.currentPlan?.locked || studioState.allScenariosList.find((x) => x.slug === targetSlug)?.locked);
    if (lockBtn) {
      lockBtn.textContent = isLocked ? "🔒 잠금됨 (해제)" : "🔓 잠금 보호";
      lockBtn.classList.toggle("is-locked", isLocked);
    }
    if (moreBtn) {
      moreBtn.classList.toggle("is-locked", isLocked);
    }
    if (moreLabel) {
      moreLabel.textContent = isLocked ? "🔒 잠금됨 · 보호·복원·비우기" : "⋯ 보호 · 복원 · 비우기";
    }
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
      if (studioState.currentPlan && (studioState.currentSlug === slug || studioState.selectedScenario === slug)) {
        studioState.currentPlan.locked = nextLocked ? true : undefined;
      }
      delete studioState.scenarioDetailsCache[slug];
      await deps.fetchScenarios?.();
      updateEditorLockButtonUI();
    } catch (err) {
      showAppAlert(`잠금 변경 오류: ${err.message}`);
    }
  }

  async function openSnapshotRestoreModal(slug) {
    if (!slug) {
      showAppAlert("먼저 시나리오를 선택해주세요.");
      return;
    }
    const overlay = document.getElementById("snapshot-modal-overlay");
    const titleEl = document.getElementById("snapshot-modal-title");
    const listEl = document.getElementById("snapshot-list-container");
    if (!overlay || !listEl) return;

    if (titleEl) titleEl.textContent = `'${slug}' 이전 버전 스냅샷 복원`;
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
          if (studioState.selectedScenario === slug) {
            deps.stopRealtimeHoldAndAudio?.();
            await deps.releaseVideoFileLock?.();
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
            delete studioState.scenarioDetailsCache[slug];
            overlay.classList.add("hidden");
            await deps.fetchScenarios?.();
            if (studioState.currentSlug === slug) {
              await deps.loadScenarioIntoEditor?.(slug, false);
            }
            if (studioState.selectedScenario === slug) {
              await deps.selectScenario?.(slug, studioState.currentVideoMode);
            }
            showAppAlert(`✅ 스냅샷 복원 완료! (${(rData.restoredFiles || []).length}개 항목 복원)`);
          } catch (err) {
            deps.restoreVideoFileLockIfReleased?.();
            showAppAlert(`복원 실패: ${err.message}`);
          } finally {
            deps.restoreVideoFileLockIfReleased?.();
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
          showAppAlert("유효한 새 시나리오 ID(영문, 숫자, -, _)를 입력해주세요.");
          return;
        }
        if (studioState.allScenariosList.some((x) => x.slug === nextSlug && x.locked)) {
          showAppAlert(`🔒 '${nextSlug}'는 잠금 보호된 기존 시나리오입니다. 다른 이름을 입력해주세요.`);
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
    const url = document.getElementById("target-base-url") ? document.getElementById("target-base-url").value.trim() : "";
    let slug = document.getElementById("slug-input") ? document.getElementById("slug-input").value.trim() : "";

    if (slug) {
      const existing = studioState.allScenariosList.find((x) => x.slug === slug);
      if (existing && (existing.hasBrowsePlan || existing.hasVideo || existing.locked)) {
        const decision = await promptEyedropperOverwriteGuard(existing);
        if (decision.action === "cancel") return;
        slug = decision.slug;
        if (document.getElementById("slug-input")) document.getElementById("slug-input").value = slug;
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
      showAppAlert("스포이드 시범 모드 시작 실패: " + err.message);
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
      const slug = document.getElementById("slug-input") ? document.getElementById("slug-input").value.trim() : "";
      const dirSelect = document.getElementById("directing-style-select");
      const directingStyle = dirSelect ? dirSelect.value : "standard";
      const videoIntent = (document.getElementById("plan-video-intent")?.value || "").trim();
      const res = await fetch("/api/recorder/stop", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          slug: slug || undefined,
          directingStyle,
          videoIntent: videoIntent || undefined,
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
        showAppAlert("감지된 클릭/입력 동작이 없습니다. 브라우저에서 최소 1개 이상의 동작을 수행해주세요.");
        return;
      }

      studioState.currentPlan = data.plan;
      studioState.currentSlug = data.suggestedSlug;
      studioState.currentExplanation = data.explanation;

      if (document.getElementById("slug-input")) document.getElementById("slug-input").value = studioState.currentSlug;

      const polishFeedbackEl = document.getElementById("prompt-polish-feedback");
      if (polishFeedbackEl) {
        polishFeedbackEl.classList.remove("hidden");
        polishFeedbackEl.style.display = "block";
        polishFeedbackEl.innerHTML = `💧 <b>스포이드 시범 감지 완료 (${data.events.length}개 실제 동작 ➔ ${data.plan.actions.length}개 액션 정제):</b> 모든 셀렉터와 iframe이 실제 화면 DOM에서 100% 정확하게 추출되었습니다!`;
      }

      if (document.getElementById("plan-slug-badge")) document.getElementById("plan-slug-badge").textContent = `시나리오: ${studioState.currentSlug} 💧 (스포이드 실측 완료 · 자동 저장됨)`;

      syncRecordOptionsToPlan();
      renderActionCards();
      updateEditorLockButtonUI();
      deps.fetchScenarios?.();
      deps.fetchStatus?.();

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
  let draggedActionCount = 1;

  function createDefaultAction(type = "click", description = "새 액션") {
    return {
      type,
      selector: "",
      description,
      force: false,
    };
  }

  function insertActionAt(targetIndex, actionData = null) {
    const targetUrl = document.getElementById("target-base-url") ? document.getElementById("target-base-url").value.trim() : "";
    if (!studioState.currentPlan) {
      studioState.currentPlan = {
        url: targetUrl,
        viewport: { width: 1920, height: 1080 },
        requiresLogin: true,
        actions: [],
      };
    }
    const newAction = actionData ? JSON.parse(JSON.stringify(actionData)) : createDefaultAction();
    const validIndex = Math.max(0, Math.min(targetIndex, studioState.currentPlan.actions.length));
    studioState.currentPlan.actions.splice(validIndex, 0, newAction);
    renderActionCards();

    setTimeout(() => {
      const cards = document.getElementById("actions-list").querySelectorAll(".action-item-card");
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

  function moveActionGroup(fromStart, count, toIndex) {
    if (!studioState.currentPlan || !studioState.currentPlan.actions) return;
    const acts = studioState.currentPlan.actions;
    const safeCount = Math.max(1, Number(count) || 1);
    if (fromStart < 0 || fromStart + safeCount > acts.length) return;
    if (toIndex >= fromStart && toIndex < fromStart + safeCount) return;

    const movedItems = acts.splice(fromStart, safeCount);
    const insertAt = toIndex > fromStart ? Math.max(0, Math.min(acts.length, toIndex - safeCount)) : Math.max(0, Math.min(acts.length, toIndex));
    acts.splice(insertAt, 0, ...movedItems);
    renderActionCards();

    setTimeout(() => {
      const card = document.getElementById("actions-list")?.querySelector(`.action-item-card[data-index="${insertAt}"]`);
      if (card) {
        card.scrollIntoView({ behavior: "smooth", block: "nearest" });
        card.style.borderColor = "var(--accent)";
        setTimeout(() => { card.style.borderColor = ""; }, 900);
      }
    }, 30);
  }

  function moveAction(fromIndex, toIndex) {
    if (!studioState.currentPlan || !studioState.currentPlan.actions) return;
    if (toIndex < 0 || toIndex >= studioState.currentPlan.actions.length || fromIndex === toIndex) return;
    const [moved] = studioState.currentPlan.actions.splice(fromIndex, 1);
    studioState.currentPlan.actions.splice(toIndex, 0, moved);
    renderActionCards();

    setTimeout(() => {
      const cards = document.getElementById("actions-list").querySelectorAll(".action-item-card");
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
    if (!studioState.currentPlan || !studioState.currentPlan.actions || !studioState.currentPlan.actions[index]) return;
    const clone = JSON.parse(JSON.stringify(studioState.currentPlan.actions[index]));
    clone.description = `${clone.description || "액션"} (복제)`;
    insertActionAt(index + 1, clone);
  }

  function deleteAction(index) {
    if (!studioState.currentPlan || !studioState.currentPlan.actions) return;
    studioState.currentPlan.actions.splice(index, 1);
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
    document.getElementById("actions-list").innerHTML = "";
    if (!studioState.currentPlan || !studioState.currentPlan.actions || studioState.currentPlan.actions.length === 0) {
      if (document.getElementById("plan-stats-pills")) document.getElementById("plan-stats-pills").innerHTML = "";
      document.getElementById("actions-list").innerHTML = `
        <div class="empty-state">
          <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" x2="12" y1="8" y2="12"/><line x1="12" x2="12.01" y1="16" y2="16"/></svg>
          <p>생성되거나 불러온 액션 플랜이 없습니다.</p>
          <span>상단 [스포이드 시작]으로 시연하거나 좌측 라이브러리에서 시나리오를 선택해보세요.</span>
          <button class="btn btn-sm btn-secondary" style="margin-top: 10px;" id="btn-empty-add-action">+ 첫 번째 액션 추가</button>
        </div>`;
      const btnEmptyAdd = document.getElementById("btn-empty-add-action");
      if (btnEmptyAdd) btnEmptyAdd.addEventListener("click", () => insertActionAt(0));
      return;
    }

    // Update Plan Breakdown Stats Pills
    if (document.getElementById("plan-stats-pills")) {
      const acts = studioState.currentPlan.actions;
      const clickCount = acts.filter((a) => a.type === "click" || a.type === "rightclick" || a.type === "dblclick" || a.type === "hover").length;
      const typeCount = acts.filter((a) => a.type === "type").length;
      const uploadCount = acts.filter((a) => a.type === "upload").length;
      const dragCount = acts.filter((a) => a.type === "dragAndDrop" || (a.sourceSelector && a.targetSelector)).length;
      const scrollCount = acts.filter((a) => a.type === "scroll").length;
      const waitCount = acts.filter((a) => a.type === "wait").length;
      document.getElementById("plan-stats-pills").innerHTML = [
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

    const acts = studioState.currentPlan.actions;
    const totalActions = acts.length;
    const groups = [];
    for (let i = 0; i < totalActions; ) {
      const act = acts[i];
      if (act.type === "click" && act.sourceSelector && act.targetSelector) {
        act.type = "dragAndDrop";
      } else if (act.type === "click" && act.filePath) {
        act.type = "upload";
      }
      const attachedWaits = [];
      let nextIdx = i + 1;
      if (studioState.compactWaitsEnabled && act.type !== "wait") {
        while (nextIdx < totalActions && acts[nextIdx]?.type === "wait") {
          attachedWaits.push({ waitIdx: nextIdx, waitAct: acts[nextIdx] });
          nextIdx++;
        }
      }
      groups.push({ idx: i, act, attachedWaits, groupCount: 1 + attachedWaits.length });
      i = nextIdx;
    }

    groups.forEach((grp, gIdx) => {
      const { idx, act, attachedWaits, groupCount } = grp;
      const prevGrp = gIdx > 0 ? groups[gIdx - 1] : null;
      const nextGrp = gIdx < groups.length - 1 ? groups[gIdx + 1] : null;

      const card = document.createElement("div");
      card.className = "action-item-card storyboard-card";
      if (studioState.compactWaitsEnabled && act.type === "wait") {
        card.classList.add("compact-wait-card");
      }
      card.draggable = true;
      card.dataset.index = idx;
      card.dataset.groupCount = String(groupCount);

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
      const isPwd = isPasswordAction(act);
      const knownPwds = collectKnownPasswords({ browsePlan: studioState.currentPlan });
      const displayDesc = redactPasswordString(act.description || "", knownPwds, isPwd);

      let inlineValueHtml = "";
      if (act.type === "type") {
        const displayVal = (act.text || "").replace(/\n/g, " ↵ ");
        const inputType = isPwd ? "password" : "text";
        const tagLabel = isPwd ? "비밀번호" : act.pressEnter ? "입력+엔터" : act.text === "" ? "지우기" : "입력값";
        inlineValueHtml = `
          <div class="storyboard-inline-field storyboard-type-field">
            <span class="storyboard-field-tag">${tagLabel}</span>
            <input type="${inputType}" class="storyboard-inline-input" placeholder="비워두면 기존 내용 지우기 (백스페이스)" value="${escapeHtmlAttr(displayVal)}" data-field="text">
            ${isPwd ? `<button type="button" class="btn-pwd-toggle" title="비밀번호 표시/숨기기" style="background:none;border:none;cursor:pointer;padding:0 4px;font-size:12px;color:var(--text-3);flex-shrink:0;">👁</button>` : ""}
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

          <input type="text" class="storyboard-desc-input" placeholder="단계 설명 (예: '결재' 메뉴 클릭)" value="${escapeHtmlAttr(displayDesc)}" data-field="description">

          ${inlineValueHtml}
          ${healBadgeHtml}

          <div class="action-row-right">
            ${attachedWaits.length > 0 ? `
            <div class="action-attached-waits-inline">
              ${attachedWaits.map(({ waitIdx, waitAct }) => {
                const wSec = ((waitAct.ms || 1000) / 1000).toFixed(1);
                return `
                  <span class="attached-wait-pill" data-wait-index="${waitIdx}" title="후속 대기 #${waitIdx + 1} (숫자 클릭하여 초 수정)">
                    <span class="attached-wait-pill-prefix">+ 후속 대기</span>
                    <input type="number" step="0.5" min="0.1" max="30" class="attached-wait-input" value="${wSec}" data-field="attachedWaitSec" data-wait-index="${waitIdx}" title="후속 대기 시간 (초) — 독립 wait 액션 #${waitIdx + 1}">
                    <span class="attached-wait-unit">s</span>
                    <button type="button" class="attached-wait-del-btn" data-wait-index="${waitIdx}" title="후속 대기(#${waitIdx + 1})만 삭제">✕</button>
                  </span>
                `;
              }).join("")}
            </div>` : ""}

            <div class="action-hover-controls">
              <div class="action-floating-toolbar">
                <button type="button" class="btn-action-float action-move-up btn-inline-icon" title="위로 이동" ${!prevGrp ? "disabled" : ""}>${uiIcon("chevron-up", "xs")}</button>
                <button type="button" class="btn-action-float action-move-down btn-inline-icon" title="아래로 이동" ${!nextGrp ? "disabled" : ""}>${uiIcon("chevron-down", "xs")}</button>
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
            const safeDescVal = isPasswordAction(act) && input.value ? "••••••••" : input.value;
            if (act.description && /\('[^']*'\)$/.test(act.description)) {
              act.description = act.description.replace(/\('[^']*'\)$/, `('${safeDescVal}')`);
              if (descInputEl) descInputEl.value = act.description;
            }
          } else if (field === "filePath") {
            act.filePath = input.value.trim();
          } else if (field === "deltaY") {
            const dy = parseInt(input.value, 10);
            act.deltaY = !isNaN(dy) ? dy : 300;
          } else if (field === "attachedWaitSec") {
            const wIdx = parseInt(input.getAttribute("data-wait-index"), 10);
            const wAct = !isNaN(wIdx) ? studioState.currentPlan.actions[wIdx] : null;
            const sec = parseFloat(input.value);
            if (wAct && !isNaN(sec) && sec > 0) {
              wAct.ms = Math.round(sec * 1000);
            }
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
          } else if (field === "attachedWaitSec") {
            const wIdx = parseInt(input.getAttribute("data-wait-index"), 10);
            const wAct = !isNaN(wIdx) ? studioState.currentPlan.actions[wIdx] : null;
            const sec = parseFloat(input.value);
            if (wAct) {
              wAct.ms = !isNaN(sec) && sec > 0 ? Math.round(sec * 1000) : 1000;
            }
          } else if (field === "waitSec") {
            const sec = parseFloat(input.value);
            act.ms = !isNaN(sec) && sec > 0 ? Math.round(sec * 1000) : 2000;
          }
        });
      });

      card.querySelectorAll(".btn-pwd-toggle").forEach((pwdBtn) => {
        pwdBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          const pwdInput = pwdBtn.closest(".storyboard-type-field")?.querySelector('input[data-field="text"]');
          if (!pwdInput) return;
          const willShow = pwdInput.type === "password";
          pwdInput.type = willShow ? "text" : "password";
          pwdBtn.textContent = willShow ? "🙈" : "👁";
        });
      });

      card.querySelectorAll(".attached-wait-del-btn").forEach((delBtn) => {
        delBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          const wIdx = parseInt(delBtn.getAttribute("data-wait-index"), 10);
          if (!isNaN(wIdx)) deleteAction(wIdx);
        });
      });

      // Control Button Listeners
      card.querySelector(".action-move-up").addEventListener("click", () => {
        if (prevGrp) moveActionGroup(idx, groupCount, prevGrp.idx);
      });
      card.querySelector(".action-move-down").addEventListener("click", () => {
        if (nextGrp) moveActionGroup(idx, groupCount, nextGrp.idx + nextGrp.groupCount);
      });
      card.querySelector(".action-dup-btn")?.addEventListener("click", () => duplicateAction(idx));
      card.querySelector(".action-insert-btn").addEventListener("click", () => insertActionAt(idx + groupCount));
      card.querySelector(".action-delete-btn").addEventListener("click", () => deleteAction(idx));

      // HTML5 Drag & Drop
      card.addEventListener("dragstart", (e) => {
        draggedActionIndex = idx;
        draggedActionCount = groupCount;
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
          const targetIdx = draggedActionIndex < idx ? idx + groupCount : idx;
          moveActionGroup(draggedActionIndex, draggedActionCount, targetIdx);
        }
      });

      card.addEventListener("dragend", () => {
        card.classList.remove("is-dragging");
        document.querySelectorAll(".action-item-card").forEach((c) => c.classList.remove("drag-over"));
        draggedActionIndex = null;
        draggedActionCount = 1;
      });

      document.getElementById("actions-list").appendChild(card);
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
    const targetOpts = opts || studioState.currentPlan?.recordOptions || {};
    const narEl = document.getElementById("plan-generate-narration-toggle");
    const slideEl = document.getElementById("plan-generate-slide-toggle");
    if (narEl) narEl.checked = targetOpts.generateNarration !== false;
    if (slideEl) slideEl.checked = targetOpts.generateSlide !== false;
    const intentEl = document.getElementById("plan-video-intent");
    if (intentEl) {
      const cachedNarBrief = studioState.currentSlug
        ? studioState.scenarioDetailsCache[studioState.currentSlug]?.narration?.briefHint || ""
        : "";
      intentEl.value = studioState.currentPlan?.videoIntent || cachedNarBrief || "";
    }
    syncPlanIntentChipsState();
  }

  function syncPlanIntentChipsState() {
    const intentVal = (document.getElementById("plan-video-intent")?.value || "").trim();
    document.querySelectorAll("#plan-intent-chips .plan-intent-chip").forEach((chip) => {
      const preset = chip.dataset.intentPreset || "";
      const isAdded = Boolean(preset && intentVal.includes(preset));
      chip.classList.toggle("is-added", isAdded);
      const rawLabel = chip.dataset.chipLabel || chip.textContent.replace(/^[+✓]\s*/, "").trim();
      chip.dataset.chipLabel = rawLabel;
      chip.textContent = `${isAdded ? "✓ " : "+ "}${rawLabel}`;
    });
  }

  function syncRecordOptionsToPlan() {
    if (!studioState.currentPlan) return;
    studioState.currentPlan.recordOptions = getRecordOptionsFromUI();
    const intentEl = document.getElementById("plan-video-intent");
    if (intentEl) {
      studioState.currentPlan.videoIntent = intentEl.value.trim();
    }
  }

  // 10.5 Sync DOM Card Inputs to studioState.currentPlan
  function syncCardsToPlan() {
    if (!studioState.currentPlan || !studioState.currentPlan.actions) return;
    syncRecordOptionsToPlan();
    const cards = document.getElementById("actions-list").querySelectorAll(".action-item-card");
    cards.forEach((card) => {
      const idxAttr = card.getAttribute("data-index");
      if (idxAttr === null) return;
      const idx = parseInt(idxAttr, 10);
      const act = studioState.currentPlan.actions[idx];
      if (!act) return;
      card.querySelectorAll("input, select, textarea").forEach((inp) => {
        const field = inp.getAttribute("data-field");
        if (!field || field === "humanTarget") return;
        if (field === "attachedWaitSec") {
          const wIdx = parseInt(inp.getAttribute("data-wait-index"), 10);
          const wAct = !isNaN(wIdx) ? studioState.currentPlan.actions[wIdx] : null;
          const sec = parseFloat(inp.value);
          if (wAct && !isNaN(sec) && sec > 0) {
            wAct.ms = Math.round(sec * 1000);
          }
        } else if (field === "waitSec") {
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
    let slug = (document.getElementById("slug-input") ? document.getElementById("slug-input").value.trim() : "") || studioState.currentSlug;
    if (!slug && studioState.currentPlan && Array.isArray(studioState.currentPlan.actions) && studioState.currentPlan.actions.length > 0) {
      const now = new Date();
      const pad2 = (n) => String(n).padStart(2, "0");
      slug = `custom-plan-${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`;
      studioState.currentSlug = slug;
      if (document.getElementById("slug-input")) document.getElementById("slug-input").value = slug;
      if (document.getElementById("plan-slug-badge")) document.getElementById("plan-slug-badge").textContent = `📌 ${slug}`;
    }
    return slug;
  }

  // 11. Save Plan
  async function handleSavePlan(silent = false) {
    const isSilent = typeof silent === "boolean" ? silent : false;
    syncCardsToPlan();
    if (!studioState.currentPlan || !Array.isArray(studioState.currentPlan.actions) || studioState.currentPlan.actions.length === 0) {
      if (!isSilent) void showAppAlert("저장할 액션 플랜이 없습니다. 먼저 스포이드로 시범을 보이거나 액션을 추가해주세요.");
      return false;
    }
    const slug = resolveOrAutoGenerateSlug();
    if (!slug) {
      if (!isSilent) void showAppAlert("시나리오 식별자(Slug)를 입력해주세요.");
      return false;
    }

    try {
      const cleanPlan = {
        ...studioState.currentPlan,
        actions: Array.isArray(studioState.currentPlan?.actions)
          ? studioState.currentPlan.actions.map(({ _lastHumanTarget, ...rest }) => rest)
          : [],
      };
      const res = await fetch("/api/scenarios/save", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ slug, plan: cleanPlan }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        if (!isSilent) void showAppAlert(data?.error || `플랜 저장 실패 (HTTP ${res.status})`);
        return false;
      }
      studioState.currentSlug = slug;
      if (studioState.scenarioDetailsCache[slug]) {
        const savedIntent = (studioState.currentPlan?.videoIntent || "").trim();
        if (studioState.scenarioDetailsCache[slug].browsePlan) {
          studioState.scenarioDetailsCache[slug].browsePlan.videoIntent = savedIntent;
        }
        if (studioState.scenarioDetailsCache[slug].narration) {
          if (savedIntent) {
            studioState.scenarioDetailsCache[slug].narration.briefHint = savedIntent;
          } else {
            delete studioState.scenarioDetailsCache[slug].narration.briefHint;
          }
        }
      }
      if (document.getElementById("plan-slug-badge")) document.getElementById("plan-slug-badge").textContent = `📌 ${slug}`;
      updateEditorLockButtonUI();
      if (document.getElementById("btn-save-plan")) {
        const originalHtml = document.getElementById("btn-save-plan").innerHTML;
        document.getElementById("btn-save-plan").innerHTML = `${uiIcon("check", "xs")}<span>저장 완료</span>`;
        document.getElementById("btn-save-plan").style.background = "var(--ok)";
        document.getElementById("btn-save-plan").style.color = "#fff";
        setTimeout(() => {
          document.getElementById("btn-save-plan").innerHTML = originalHtml || `${uiIcon("save", "xs")}<span>플랜 저장</span>`;
          document.getElementById("btn-save-plan").style.background = "";
          document.getElementById("btn-save-plan").style.color = "";
        }, 2000);
      }
      if (!isSilent) {
        void showAppAlert(`'${slug}' 브라우징 플랜이 성공적으로 저장되었습니다!`);
      }
      deps.fetchScenarios?.();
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
      showAppAlert("녹화할 시나리오를 선택하거나 액션을 추가해주세요.");
      return;
    }

    // 1. Fetch latest server browse-plan to ensure we don't overwrite with stale memory state
    try {
      const checkRes = await fetch(`/api/scenarios/${slug}`);
      if (checkRes.ok) {
        const details = await checkRes.json();
        if (details && details.browsePlan && (!studioState.currentPlan || !studioState.currentPlan.actions || studioState.currentPlan.actions.length === 0)) {
          studioState.currentPlan = details.browsePlan;
          renderActionCards();
        }
      }
    } catch (syncErr) {
      console.warn("Could not sync server plan before run:", syncErr);
    }

    // 1.5. Validate if any non-wait action is missing a selector
    if (studioState.currentPlan && studioState.currentPlan.actions) {
      const missingActions = studioState.currentPlan.actions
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
          const targetCard = document.getElementById("actions-list").querySelector(`[data-index="${firstMissingIndex}"]`);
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

    // 2. Save only if studioState.currentPlan is valid
    if (studioState.currentPlan && studioState.currentPlan.actions && studioState.currentPlan.actions.length > 0) {
      const savedOk = await handleSavePlan(true);
      if (!savedOk) {
        void showAppAlert(`'${slug}' 플랜을 저장할 수 없습니다 (잠금 보호 상태이거나 저장 오류).`);
        return;
      }
    }

    deps.switchTab?.("tab-terminal");
    deps.appendTerminalLog?.(`🚀 '${slug}' 원클릭 자동 녹화 파이프라인 요청 중...`, "system-line");

    try {
      const recOpts = getRecordOptionsFromUI();
      const res = await fetch("/api/scenarios/record", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          slug,
          headed: document.getElementById("headed-toggle").checked,
          login: document.getElementById("login-toggle").checked,
          generateNarration: recOpts.generateNarration,
          generateSlide: recOpts.generateSlide,
        }),
      });

      const data = await res.json();
      if (!data.success) {
        throw new Error(data.error);
      }
      document.getElementById("terminal-status-text").textContent = `실행 중 (${slug})`;
    } catch (err) {
      deps.appendTerminalLog?.(`❌ 파이프라인 시작 실패: ${err.message}`, "log-error");
    }
  }

  function bindEvents() {
    if (document.getElementById("btn-save-plan")) document.getElementById("btn-save-plan").addEventListener("click", () => handleSavePlan(false));
    if (document.getElementById("btn-run-pipeline")) document.getElementById("btn-run-pipeline").addEventListener("click", handleRunPipeline);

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

    if (document.getElementById("btn-add-action")) {
      document.getElementById("btn-add-action").addEventListener("click", () => {
        const targetIdx = studioState.currentPlan && studioState.currentPlan.actions ? studioState.currentPlan.actions.length : 0;
        insertActionAt(targetIdx);
      });
    }

    const btnClearPlan = document.getElementById("btn-clear-plan");
    if (btnClearPlan) {
      btnClearPlan.addEventListener("click", () => {
        studioState.currentPlan = {
          url: document.getElementById("target-base-url") ? document.getElementById("target-base-url").value.trim() : "",
          viewport: { width: 1920, height: 1080 },
          requiresLogin: true,
          recordOptions: { generateNarration: true, generateSlide: true },
          videoIntent: "",
          actions: [],
        };
        studioState.currentSlug = "";
        if (document.getElementById("slug-input")) document.getElementById("slug-input").value = "";
        if (document.getElementById("editor-scenario-select")) document.getElementById("editor-scenario-select").value = "";
        if (document.getElementById("plan-slug-badge")) document.getElementById("plan-slug-badge").textContent = "시나리오 미선택";
        syncRecordOptionsUI();
        renderActionCards();
      });
    }

    if (document.getElementById("btn-re-record")) {
      document.getElementById("btn-re-record").addEventListener("click", () => {
        if (!studioState.selectedScenario) return;
        deps.loadScenarioIntoEditor?.(studioState.selectedScenario, true);
      });
    }

    const planNarToggle = document.getElementById("plan-generate-narration-toggle");
    const planSlideToggle = document.getElementById("plan-generate-slide-toggle");
    const handleRecordOptionToggleChange = () => {
      syncRecordOptionsToPlan();
      if (studioState.currentSlug && studioState.currentPlan && Array.isArray(studioState.currentPlan.actions) && studioState.currentPlan.actions.length > 0) {
        void handleSavePlan(true);
      }
    };
    if (planNarToggle) planNarToggle.addEventListener("change", handleRecordOptionToggleChange);
    if (planSlideToggle) planSlideToggle.addEventListener("change", handleRecordOptionToggleChange);
    const planIntentEl = document.getElementById("plan-video-intent");
    if (planIntentEl) {
      planIntentEl.addEventListener("input", () => {
        syncRecordOptionsToPlan();
        syncPlanIntentChipsState();
      });
    }
    document.querySelectorAll("#plan-intent-chips .plan-intent-chip").forEach((chip) => {
      chip.addEventListener("click", () => {
        const inputEl = document.getElementById("plan-video-intent");
        const preset = (chip.dataset.intentPreset || "").trim();
        if (!inputEl || !preset) return;
        const cur = inputEl.value.trim();
        if (cur.includes(preset)) {
          const nextParts = cur
            .split(/\s*\/\s*/)
            .map((p) => p.trim())
            .filter((p) => p && p !== preset);
          inputEl.value = nextParts.join(" / ");
        } else {
          inputEl.value = cur ? `${cur} / ${preset}` : preset;
        }
        syncRecordOptionsToPlan();
        syncPlanIntentChipsState();
        inputEl.focus();
      });
    });

    if (document.getElementById("btn-direct-rerecord")) {
      document.getElementById("btn-direct-rerecord").addEventListener("click", async () => {
        if (!studioState.selectedScenario) {
          void showAppAlert("먼저 재녹화할 시나리오를 선택해주세요.");
          return;
        }
        const slug = studioState.selectedScenario;
        const isLocked = Boolean(
          studioState.scenarioDetailsCache[slug]?.browsePlan?.locked ||
            studioState.allScenariosList.find((x) => x.slug === slug)?.locked
        );
        if (isLocked) {
          void showAppAlert(`🔒 '${slug}' 시나리오는 잠금 보호 상태입니다. 재녹화하려면 먼저 잠금을 해제해주세요.`);
          return;
        }
        const savedOpts =
          studioState.currentSlug === slug && studioState.currentPlan?.recordOptions
            ? studioState.currentPlan.recordOptions
            : studioState.scenarioDetailsCache[slug]?.browsePlan?.recordOptions || {};
        deps.stopRealtimeHoldAndAudio?.();
        await deps.releaseVideoFileLock?.();
        deps.switchTab?.("tab-terminal");
        deps.appendTerminalLog?.(`🚀 '${slug}' 시나리오 즉시 재녹화 파이프라인 요청 중...`, "system-line");
        try {
          const res = await fetch("/api/scenarios/record", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              slug,
              headed: document.getElementById("headed-toggle") ? document.getElementById("headed-toggle").checked : true,
              login: document.getElementById("login-toggle") ? document.getElementById("login-toggle").checked : false,
              generateNarration: savedOpts.generateNarration !== false,
              generateSlide: savedOpts.generateSlide !== false,
            }),
          });
          const data = await res.json();
          if (!data.success) throw new Error(data.error);
          if (document.getElementById("terminal-status-text")) document.getElementById("terminal-status-text").textContent = `실행 중 (${slug})`;
        } catch (err) {
          deps.restoreVideoFileLockIfReleased?.();
          deps.appendTerminalLog?.(`❌ 재녹화 시작 실패: ${err.message}`, "log-error");
        }
      });
    }

    if (document.getElementById("editor-scenario-select")) {
      document.getElementById("editor-scenario-select").addEventListener("change", (e) => {
        const slug = e.target.value;
        if (slug) {
          deps.loadScenarioIntoEditor?.(slug, false);
        }
      });
    }

    if (document.getElementById("btn-toggle-compact-waits")) {
      document.getElementById("btn-toggle-compact-waits").addEventListener("click", () => {
        studioState.compactWaitsEnabled = !studioState.compactWaitsEnabled;
        document.getElementById("btn-toggle-compact-waits").classList.toggle("active-toggle", studioState.compactWaitsEnabled);
        document.getElementById("btn-toggle-compact-waits").innerHTML = studioState.compactWaitsEnabled
          ? '<svg class="ui-icon-xs"><use href="#ico-clock"></use></svg><span>대기 간소화</span>'
          : '<svg class="ui-icon-xs"><use href="#ico-clock"></use></svg><span>대기 전체 펼침</span>';
        renderActionCards();
      });
    }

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

    const btnToggleMoreActions = document.getElementById("btn-toggle-plan-more-actions");
    const moreActionsWrap = document.getElementById("plan-more-actions-wrap");
    const moreActionsPopover = document.getElementById("plan-more-actions-popover");
    const closeMoreActionsPopover = () => {
      if (!moreActionsPopover) return;
      moreActionsPopover.classList.add("hidden");
      btnToggleMoreActions?.setAttribute("aria-expanded", "false");
    };
    if (btnToggleMoreActions && moreActionsPopover) {
      btnToggleMoreActions.addEventListener("click", (e) => {
        e.stopPropagation();
        const willOpen = moreActionsPopover.classList.contains("hidden");
        moreActionsPopover.classList.toggle("hidden", !willOpen);
        btnToggleMoreActions.setAttribute("aria-expanded", String(willOpen));
      });
      document.addEventListener("click", (e) => {
        if (moreActionsPopover.classList.contains("hidden")) return;
        if (moreActionsWrap && moreActionsWrap.contains(e.target)) return;
        closeMoreActionsPopover();
      });
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && !moreActionsPopover.classList.contains("hidden")) {
          closeMoreActionsPopover();
        }
      });
      for (const id of ["btn-toggle-lock-plan", "btn-open-snapshots", "btn-clear-plan"]) {
        const el = document.getElementById(id);
        if (el) {
          el.addEventListener("click", () => closeMoreActionsPopover());
        }
      }
    }

    document.getElementById("btn-close-snapshot-modal")?.addEventListener("click", () => {
      document.getElementById("snapshot-modal-overlay")?.classList.add("hidden");
    });
    document.getElementById("btn-toggle-lock-plan")?.addEventListener("click", () => {
      const targetSlug = studioState.currentSlug || studioState.selectedScenario || document.getElementById("slug-input")?.value?.trim() || "";
      if (!targetSlug) {
        showAppAlert("먼저 시나리오를 선택해주세요.");
        return;
      }
      const isLocked = Boolean(studioState.currentPlan?.locked || studioState.allScenariosList.find((x) => x.slug === targetSlug)?.locked);
      toggleScenarioLock(targetSlug, !isLocked);
    });
    document.getElementById("btn-open-snapshots")?.addEventListener("click", () => {
      const targetSlug = studioState.currentSlug || studioState.selectedScenario || document.getElementById("slug-input")?.value?.trim() || "";
      openSnapshotRestoreModal(targetSlug);
    });
  }

  return {
    renderRecorderLiveEvents,
    updateEditorLockButtonUI,
    toggleScenarioLock,
    openSnapshotRestoreModal,
    promptEyedropperOverwriteGuard,
    startLiveDemoRecorder,
    finishLiveDemoRecorder,
    cancelLiveDemoRecorder,
    createDefaultAction,
    insertActionAt,
    moveAction,
    duplicateAction,
    deleteAction,
    createInsertDivider,
    extractHumanTargetLabel,
    splitSelectorCandidatesJS,
    applyHumanTargetLabelChange,
    renderActionCards,
    getRecordOptionsFromUI,
    syncRecordOptionsUI,
    syncRecordOptionsToPlan,
    syncCardsToPlan,
    resolveOrAutoGenerateSlug,
    handleSavePlan,
    handleRunPipeline,
    bindEvents,
  };
}
