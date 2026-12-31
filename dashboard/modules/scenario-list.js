// Scenario Library Sidebar, Domain/Label Filters, Labels Modal & Editor Loader
import { escapeHtmlAttr, showAppAlert, showAppConfirm } from "./dialogs.js";
import {
  SCENARIO_LABEL_PRESETS,
  studioState,
  uiIcon,
  markLocalScenarioMutation,
  getScenarioLabelTheme,
  getScenarioLabelStyle,
} from "./studio-state.js";

export function createScenarioListController(deps) {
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

  async function fetchScenarios() {
    try {
      const prevSelectedSummary = studioState.selectedScenario
        ? studioState.allScenariosList.find((x) => x.slug === studioState.selectedScenario)
        : null;
      const prevLastMod = prevSelectedSummary?.lastModified || "";
      const prevVideoSize = prevSelectedSummary?.videoSizeBytes || 0;

      const res = await fetch(`/api/scenarios?t=${Date.now()}`, { cache: "no-store" });
      const data = await res.json();
      studioState.allScenariosList = data.scenarios || [];

      // Populate Tab 1 Quick Scenario Loader Dropdown (grouped by domain/site)
      if (document.getElementById("editor-scenario-select")) {
        const prevVal = document.getElementById("editor-scenario-select").value || studioState.currentSlug || "";
        document.getElementById("editor-scenario-select").innerHTML = `<option value="">📂 기존 시나리오 빠른 불러오기 (${studioState.allScenariosList.length}개)...</option>`;
        const groupsForSelect = buildDomainSummaryGroups(studioState.allScenariosList);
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
          document.getElementById("editor-scenario-select").appendChild(optgroup);
        });
        if (prevVal) document.getElementById("editor-scenario-select").value = prevVal;
      }

      renderScenarioList();
      deps.populateInsertSourceSelect?.();

      // Refresh currently selected scenario only if its disk file was updated externally
      if (studioState.selectedScenario) {
        const curSummary = studioState.allScenariosList.find((x) => x.slug === studioState.selectedScenario);
        const diskChanged =
          curSummary &&
          ((prevLastMod && curSummary.lastModified && curSummary.lastModified !== prevLastMod) ||
            (prevVideoSize && curSummary.videoSizeBytes && curSummary.videoSizeBytes !== prevVideoSize));
        const isEditingCue = Boolean(
          deps.isAutoTtsBusy?.() ||
          document.querySelector("#narration-cues-container .cue-text-input:focus, #narration-cues-container .cue-start-input:focus")
        );
        const isEditingBlur = Boolean(
          deps.isBlurEditingBusy?.() || Date.now() - (deps.getLastAutoSaveAt?.() || 0) < 6000
        );
        const recentlyMutatedLocally = Boolean(
          studioState.recentLocalMutationAt[studioState.selectedScenario] && Date.now() - studioState.recentLocalMutationAt[studioState.selectedScenario] < 5000
        );
        if (diskChanged && !recentlyMutatedLocally && (!document.getElementById("demo-video-player") || document.getElementById("demo-video-player").paused) && !isEditingCue && !isEditingBlur) {
          delete studioState.scenarioDetailsCache[studioState.selectedScenario];
          deps.selectScenario?.(studioState.selectedScenario, studioState.currentVideoMode);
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

    const groups = buildDomainSummaryGroups(studioState.allScenariosList);
    if (scenarioDomainFilter !== "all" && !groups.some((g) => g.domainKey === scenarioDomainFilter)) {
      scenarioDomainFilter = "all";
    }

    const allOpt = `<option value="all" ${scenarioDomainFilter === "all" ? "selected" : ""}>전체 (${studioState.allScenariosList.length})</option>`;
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
    for (const s of studioState.allScenariosList) {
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
        const allTab = `<button type="button" class="scenario-shelf-tab${scenarioLabelFilter === "all" ? " active" : ""}" data-shelf-label="all" style="--tab-accent:var(--accent);">📚 전체 <span class="shelf-tab-count">${studioState.allScenariosList.length}</span></button>`;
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
    const scenarioItem = studioState.allScenariosList.find((s) => s.slug === slug);
    if (!scenarioItem) return;

    const existing = document.querySelector(".fluent-dialog-overlay");
    if (existing) existing.remove();

    const selectedSet = new Set(Array.isArray(scenarioItem.labels) ? scenarioItem.labels : []);
    const allCustomLabels = new Set(SCENARIO_LABEL_PRESETS);
    for (const s of studioState.allScenariosList) {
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

  function updateFilterBadgeUI() {
    const filterToggleBtn = document.getElementById("btn-toggle-scenario-filters");
    const badgeEl = document.getElementById("scenario-filter-active-badge");
    const activeBar = document.getElementById("scenario-active-filter-bar");
    const activeText = document.getElementById("scenario-active-filter-text");

    const filterLabelMap = {
      rendered: "최종본",
      outdated: "구버전",
      recorded: "녹화완료",
      unrecorded: "미녹화",
      eyedropper: "스포이드",
    };
    const sortLabelMap = {
      name: "이름순",
      steps: "단계순",
    };
    const parts = [];
    if (scenarioFilterMode !== "all") parts.push(filterLabelMap[scenarioFilterMode] || scenarioFilterMode);
    if (scenarioDomainFilter !== "all") parts.push(scenarioDomainFilter);
    if (scenarioLabelFilter !== "all") parts.push(`#${scenarioLabelFilter}`);
    if (scenarioSortMode !== "recent") parts.push(sortLabelMap[scenarioSortMode] || scenarioSortMode);

    const count = parts.length;
    if (filterToggleBtn) filterToggleBtn.classList.toggle("has-active-filters", count > 0);
    if (badgeEl) {
      badgeEl.textContent = String(count);
      badgeEl.classList.toggle("hidden", count === 0);
    }
    if (activeBar && activeText) {
      activeText.textContent = count > 0 ? `필터: ${parts.join(" · ")}` : "";
      activeBar.classList.toggle("hidden", count === 0);
    }
  }

  function renderScenarioList() {
    const scenarioCardsContainer = document.getElementById("scenario-cards-container");
    const scenariosCount = document.getElementById("scenarios-count");
    if (!scenarioCardsContainer) return;

    renderScenarioLabelChips();
    renderScenarioDomainChips();
    updateFilterBadgeUI();

    const query = (scenarioSearchQuery || "").trim().toLowerCase();
    const filtered = studioState.allScenariosList.filter((s) => {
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
      const outdatedCount = studioState.allScenariosList.filter((s) => s.isOutdatedRender && s.hasVideo && s.hasEditPlan).length;
      btnRenderAllOutdated.classList.toggle("hidden", outdatedCount === 0);
      btnRenderAllOutdated.innerHTML = `<svg class="ui-icon-sm"><use href="#ico-refresh"></use></svg><span>구버전 일괄 재렌더 (${outdatedCount})</span>`;
    }

    if (scenariosCount) {
      scenariosCount.textContent =
        filtered.length === studioState.allScenariosList.length
          ? `${studioState.allScenariosList.length}개`
          : `${filtered.length} / ${studioState.allScenariosList.length}개`;
    }

    scenarioCardsContainer.innerHTML = "";

    if (filtered.length === 0) {
      scenarioCardsContainer.innerHTML = `
        <div class="studio-empty-box" style="margin-top: 12px;">
          조건에 맞는 시나리오가 없습니다.<br>검색어나 필터/도메인 칩을 변경해보세요.
        </div>
      `;
      deps.renderMergeQueueUI?.();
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
        if (studioState.selectedScenario === s.slug) item.classList.add("selected");

        const isActivelyRendering =
          studioState.activeRenderTask &&
          (studioState.activeRenderTask.status === "running" || studioState.activeRenderTask.status === "queued") &&
          studioState.activeRenderTask.slug === s.slug;
        const isQueuedForRender =
          !isActivelyRendering &&
          Array.isArray(studioState.renderQueueList) &&
          studioState.renderQueueList.some((q) => q && q.slug === s.slug);

        const statusBadgeHtml = isActivelyRendering
          ? `<span class="status-tag status-tag-rendering" data-render-badge="${escapeHtmlAttr(s.slug)}" title="백그라운드 최종 MP4 렌더링 진행 중 (${studioState.activeRenderTask.fps || 30}fps)"><svg class="ui-icon-xs"><use href="#ico-clock"></use></svg><span>렌더링 ${studioState.activeRenderTask.progress || 0}%</span></span>`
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

        const queueIdx = studioState.videoMergeQueue.indexOf(s.slug);
        if (queueIdx >= 0) item.classList.add("in-merge-queue");
        const mergeBtnHtml =
          s.hasRenderedVideo || s.hasVideo
            ? `<button type="button" class="btn-card-merge ${queueIdx >= 0 ? "in-queue" : ""}" title="${queueIdx >= 0
              ? `현재 합치기 목록 #${queueIdx + 1}번에 담겨 있습니다 (클릭 시 해제)`
              : "이 영상을 통합 목차(Master Contents) 슬라이드가 포함된 합치기 목록에 추가합니다"
            }">${queueIdx >= 0 ? `<svg class="ui-icon-xs"><use href="#ico-check"></use></svg><span>#${queueIdx + 1} 담김</span>` : '<svg class="ui-icon-xs"><use href="#ico-plus"></use></svg><span>담기</span>'}</button>`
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
          <div class="scenario-card-labels-row${labelsList.length > 0 ? " has-labels" : ""}">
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
            deps.toggleScenarioInMergeQueue?.(s.slug);
          });
        }

        const lockBtn = item.querySelector(".btn-card-lock");
        if (lockBtn) {
          lockBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            deps.toggleScenarioLock?.(s.slug, !s.locked);
          });
        }

        const snapBtn = item.querySelector(".btn-card-snapshot");
        if (snapBtn) {
          snapBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            deps.openSnapshotRestoreModal?.(s.slug);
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
            studioState.selectedScenario = s.slug;
            document.querySelectorAll(".scenario-item").forEach((el) => {
              el.classList.toggle("selected", el.dataset.slug === s.slug);
            });
            loadScenarioIntoEditor(s.slug, false);
          } else {
            deps.selectScenario?.(s.slug);
          }
        });
        bodyEl.appendChild(item);
      });

      groupEl.appendChild(headerEl);
      groupEl.appendChild(bodyEl);
      scenarioCardsContainer.appendChild(groupEl);
    });

    deps.renderMergeQueueUI?.();
  }

  async function handleDeleteScenario(slug) {
    if (!slug) return;
    const summary = studioState.allScenariosList.find((x) => x.slug === slug);
    if (summary?.locked) {
      showAppAlert(`🔒 '${slug}' 시나리오는 잠금 보호 상태입니다. 먼저 잠금을 해제한 뒤 삭제해주세요.`);
      return;
    }
    const confirmed = await showAppConfirm(
      `⚠️ '${slug}' 시나리오를 정말 삭제하시겠습니까?\n\n브라우징 플랜, 원본 녹화 영상(recording.mp4), AI 나레이션, 최종 렌더링 MP4가 모두 함께 삭제되며 되돌릴 수 없습니다.`
    );
    if (!confirmed) return;

    try {
      // Release Windows file lock if this scenario's video is currently loaded in the player
      if (studioState.selectedScenario === slug) {
        await deps.releaseVideoFileLock?.();
      }

      const res = await fetch(`/api/scenarios/${encodeURIComponent(slug)}`, {
        method: "DELETE",
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || "시나리오 삭제 실패");
      }

      delete studioState.scenarioDetailsCache[slug];
      const qIdx = studioState.videoMergeQueue.indexOf(slug);
      if (qIdx >= 0) {
        studioState.videoMergeQueue.splice(qIdx, 1);
      }

      if (studioState.currentSlug === slug) {
        studioState.currentSlug = "";
        studioState.currentPlan = null;
        if (document.getElementById("slug-input") && document.getElementById("slug-input").value === slug) document.getElementById("slug-input").value = "";
        if (document.getElementById("editor-scenario-select") && document.getElementById("editor-scenario-select").value === slug) document.getElementById("editor-scenario-select").value = "";
        if (document.getElementById("plan-slug-badge")) document.getElementById("plan-slug-badge").textContent = "시나리오 미선택";
        deps.renderActionCards?.();
      }

      const wasSelected = studioState.selectedScenario === slug;
      if (wasSelected) {
        studioState.selectedScenario = null;
      }

      await fetchScenarios();

      if (wasSelected && !studioState.selectedScenario && studioState.allScenariosList.length === 0) {
        if (document.getElementById("player-title")) document.getElementById("player-title").textContent = "영상 미리보기";
        if (document.getElementById("player-flow-subtitle")) document.getElementById("player-flow-subtitle").textContent = "좌측 라이브러리에서 시나리오를 선택해주세요.";
        if (document.getElementById("player-meta")) document.getElementById("player-meta").textContent = "시나리오를 선택해주세요";
        if (document.getElementById("player-status-badges")) document.getElementById("player-status-badges").innerHTML = "";
        if (document.getElementById("demo-video-player")) {
          document.getElementById("demo-video-player").style.display = "none";
          document.getElementById("demo-video-player").src = "";
        }
        if (document.getElementById("video-empty")) document.getElementById("video-empty").style.display = "flex";
      }
    } catch (err) {
      deps.restoreVideoFileLockIfReleased?.();
      showAppAlert(`❌ 시나리오 삭제 실패: ${err.message}`);
    }
  }

  let editorLoadSeq = 0;

  async function loadScenarioIntoEditor(slug, switchToEditorTab = true) {
    if (!slug) return;
    const reqSeq = ++editorLoadSeq;
    try {
      let details = studioState.scenarioDetailsCache[slug];
      if (!details) {
        const res = await fetch(`/api/scenarios/${slug}`);
        if (!res.ok) throw new Error("시나리오 로드 실패");
        details = await res.json();
        if (reqSeq !== editorLoadSeq) return;
        studioState.scenarioDetailsCache[slug] = details;
        deps.loadBlurRegionsForScenario?.(slug, details.editPlan?.blurRegions);
      }
      if (reqSeq !== editorLoadSeq) return;
      if (details && details.browsePlan) {
        studioState.currentPlan = JSON.parse(JSON.stringify(details.browsePlan));
        studioState.currentSlug = slug;
        if (document.getElementById("slug-input")) document.getElementById("slug-input").value = slug;
        if (document.getElementById("editor-scenario-select")) document.getElementById("editor-scenario-select").value = slug;
        if (document.getElementById("plan-slug-badge")) {
          document.getElementById("plan-slug-badge").textContent = `${slug}${details.browsePlan.recordedByEyedropper ? " · 스포이드 실측" : ""}`;
        }
        deps.renderActionCards?.();
        deps.syncRecordOptionsUI?.();
        deps.updateEditorLockButtonUI?.();
        if (switchToEditorTab) {
          deps.switchTab?.("tab-generator");
          const editorCardEl = document.querySelector(".editor-card");
          if (editorCardEl) {
            editorCardEl.scrollIntoView({ behavior: "smooth", block: "start" });
          }
        }
      }
    } catch (err) {
      if (reqSeq !== editorLoadSeq) return;
      showAppAlert(`시나리오 불러오기 실패: ${err.message}`);
    }
  }

  function bindEvents() {
    if (document.getElementById("scenario-search-input")) {
      document.getElementById("scenario-search-input").addEventListener("input", (e) => {
        scenarioSearchQuery = e.target.value || "";
        renderScenarioList();
      });
    }

    const filterToggleBtn = document.getElementById("btn-toggle-scenario-filters");
    const filtersPopover = document.getElementById("scenario-filters-popover");
    if (filterToggleBtn && filtersPopover) {
      filterToggleBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const isOpen = !filtersPopover.classList.contains("hidden");
        filtersPopover.classList.toggle("hidden", isOpen);
        filterToggleBtn.setAttribute("aria-expanded", String(!isOpen));
      });
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && !filtersPopover.classList.contains("hidden")) {
          filtersPopover.classList.add("hidden");
          filterToggleBtn.setAttribute("aria-expanded", "false");
        }
      });
    }

    const resetFiltersBtn = document.getElementById("btn-reset-scenario-filters");
    if (resetFiltersBtn) {
      resetFiltersBtn.addEventListener("click", () => {
        scenarioFilterMode = "all";
        scenarioDomainFilter = "all";
        scenarioLabelFilter = "all";
        scenarioSortMode = "recent";
        document.querySelectorAll(".scenario-filter-chip").forEach((c) => {
          c.classList.toggle("active", c.getAttribute("data-filter") === "all");
        });
        const ds = document.getElementById("scenario-domain-select");
        const ls = document.getElementById("scenario-label-select");
        const ss = document.getElementById("scenario-sort-select");
        if (ds) ds.value = "all";
        if (ls) ls.value = "all";
        if (ss) ss.value = "recent";
        renderScenarioList();
      });
    }

    document.querySelectorAll(".scenario-filter-chip").forEach((chip) => {
      chip.addEventListener("click", () => {
        document.querySelectorAll(".scenario-filter-chip").forEach((c) => c.classList.remove("active"));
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
        const fps = document.getElementById("render-fps-select") && document.getElementById("render-fps-select").value === "60" ? 60 : 30;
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
          if (data.task && (data.task.status === "running" || !studioState.activeRenderTask)) {
            studioState.activeRenderTask = data.task;
          }
          if (Array.isArray(data.queue)) {
            studioState.renderQueueList = data.queue;
          }
          if (queuedCount > 0) {
            deps.updateRenderUI?.(true);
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
  }

  function resetUiPreferences() {
    scenarioGroupMode = "domain";
    collapsedDomainGroups.clear();
    renderScenarioList();
  }

  return {
    fetchScenarios,
    saveCollapsedDomainGroups,
    buildDomainSummaryGroups,
    renderScenarioDomainChips,
    renderScenarioLabelChips,
    buildLabelSummaryGroups,
    openScenarioLabelModal,
    renderScenarioList,
    handleDeleteScenario,
    loadScenarioIntoEditor,
    resetUiPreferences,
    bindEvents,
  };
}
