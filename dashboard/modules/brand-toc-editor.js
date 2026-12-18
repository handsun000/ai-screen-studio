// Site Brand, Intro TOC Overlay/Editor & Merged Chapter Rebuild Controller
import { escapeHtmlAttr, showAppAlert, showAppConfirm } from "./dialogs.js";
import { studioState, uiIcon, markLocalScenarioMutation } from "./studio-state.js";
import { videoTimeMsToCompTimeMs } from "./timeline-adapter.js";

export function createBrandTocController(deps) {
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
      extractSmartTitleFromOpening(openingText, narration?.slug || studioState.selectedScenario)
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

  function renderSiteBrandBar(details, narration) {
    const barEl = document.getElementById("narration-site-brand-bar");
    if (!barEl) return;

    if (!details || !studioState.selectedScenario) {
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
      brandToggleBtn.title = `사이트 브랜드 (${siteName}) 설정 열기/닫기`;
      brandToggleBtn.innerHTML = `<span class="brand-dot-swatch" style="background:${escapeHtmlAttr(
        primaryColor
      )};"></span><span class="drawer-btn-label">브랜드</span> <span class="drawer-caret">${isSiteBrandDrawerOpen ? "▴" : "▾"}</span>`;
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
      if (!studioState.selectedScenario) return;
      const slug = studioState.selectedScenario;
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
        deps.stopRealtimeHoldAndAudio?.();
        await deps.releaseVideoFileLock?.();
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
          Object.keys(studioState.scenarioDetailsCache).forEach((cachedSlug) => {
            if (cachedSlug !== slug) {
              delete studioState.scenarioDetailsCache[cachedSlug];
            }
          });
        }

        const curDetails = studioState.scenarioDetailsCache[slug];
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
          deps.syncScenarioTimelineInMemory?.(curDetails);
          if (!deps.isBlurEditingBusy?.()) {
          deps.loadBlurRegionsForScenario?.(slug, curDetails.editPlan?.blurRegions);
        }
        }

        const overlayEl = document.getElementById("live-intro-toc-overlay");
        if (overlayEl) delete overlayEl.dataset.tocSig;

        await deps.fetchScenarios?.();
        if (bakeSlide && curDetails) {
          await deps.clearNarrationUnapplied?.();
          deps.setVideoMode?.(curDetails.hasRenderedVideo && data.renderedVideoUpdated ? studioState.currentVideoMode : "raw", curDetails);
        } else {
          deps.markNarrationUnapplied?.(
            "사이트 브랜드(테마 색상·기관명·매뉴얼 배지)가 수정되었습니다. 오프닝 슬라이드 영상에 반영하려면 [지금 영상에 즉시 반영]을 눌러주세요.",
            { needsSlideBake: true }
          );
        }
        deps.renderNarrationStudio?.(curDetails);
        deps.renderTimelineVisual?.(curDetails);
        deps.renderMomentsStepList?.(curDetails);
        deps.updateVideoPlaybackSync?.();
        deps.updateJsonViewer?.("narration");
      } catch (err) {
        showAppAlert(`사이트 브랜드 저장 오류: ${err.message}`);
      } finally {
        deps.restoreVideoFileLockIfReleased?.();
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
      tocDrawerBtn.innerHTML = `<svg class="ui-icon-sm"><use href="#ico-file-text"></use></svg><span class="drawer-btn-label">오프닝 목차</span> <span class="drawer-caret">${isIntroTocDrawerOpen ? "▴" : "▾"}</span>`;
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
      const updated = deps.collectNarrationFromUI?.({ sortByStartTime: false });
      if (studioState.scenarioDetailsCache[studioState.selectedScenario]) {
        studioState.scenarioDetailsCache[studioState.selectedScenario].narration = updated;
        if (studioState.scenarioDetailsCache[studioState.selectedScenario].editPlan) {
          studioState.scenarioDetailsCache[studioState.selectedScenario].editPlan.narration = updated;
        }
      }
      const overlayEl = document.getElementById("live-intro-toc-overlay");
      if (overlayEl) {
        delete overlayEl.dataset.tocSig;
      }
      deps.updateVideoPlaybackSync?.();
      deps.updateJsonViewer?.("narration");
      deps.markNarrationUnapplied?.(
        "오프닝 목차(Contents) 슬라이드 내용이 수정되었습니다. 영상 앞단에 반영하려면 [🎬 슬라이드 영상에 반영] 또는 [지금 영상에 즉시 반영]을 눌러주세요.",
        { needsSlideBake: true }
      );
      deps.saveNarrationTimingQuick?.();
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
        renderIntroTocEditor(studioState.scenarioDetailsCache[studioState.selectedScenario], studioState.scenarioDetailsCache[studioState.selectedScenario]?.narration);
      });
    });

    const addBtn = editorEl.querySelector("#btn-add-intro-toc-item");
    if (addBtn) {
      addBtn.addEventListener("click", () => {
        const updated = deps.collectNarrationFromUI?.({ sortByStartTime: false });
        if (!updated.introToc) updated.introToc = getEffectiveIntroToc(updated);
        updated.introToc.items.push({
          title: `주요 기능 ${updated.introToc.items.length + 1}`,
          description: "해당 기능의 주요 구성과 사용 방법을 안내합니다.",
        });
        if (studioState.scenarioDetailsCache[studioState.selectedScenario]) {
          studioState.scenarioDetailsCache[studioState.selectedScenario].narration = updated;
        }
        renderIntroTocEditor(studioState.scenarioDetailsCache[studioState.selectedScenario], updated);
        syncTocEdits();
      });
    }

    const bakeBtn = editorEl.querySelector("#btn-bake-intro-toc");
    if (bakeBtn) {
      bakeBtn.addEventListener("click", async () => {
        if (!studioState.selectedScenario) return;
        const slug = studioState.selectedScenario;
        const origHtml = bakeBtn.innerHTML;
        bakeBtn.disabled = true;
        bakeBtn.innerHTML = `${uiIcon("clock")}<span>합성 중...</span>`;
        deps.stopRealtimeHoldAndAudio?.();
        await deps.releaseVideoFileLock?.();
        try {
          const updated = deps.collectNarrationFromUI?.({ sortByStartTime: false });
          const res = await fetch(`/api/narration/${slug}/bake-slide`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ narration: updated }),
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || "슬라이드 합성 실패");
          const details = studioState.scenarioDetailsCache[slug];
          if (details) {
            if (data.narration) details.narration = data.narration;
            if (data.editPlan) details.editPlan = data.editPlan;
            if (data.moments) details.moments = data.moments;
            deps.syncScenarioTimelineInMemory?.(details);
            deps.loadBlurRegionsForScenario?.(slug, details.editPlan?.blurRegions);
          }
          window.__forcePreviewIntroToc = false;
          await deps.clearNarrationUnapplied?.();
          deps.setVideoMode?.("raw", details);
          deps.renderNarrationStudio?.(details);
          deps.renderTimelineVisual?.(details);
          deps.renderMomentsStepList?.(details);
          deps.updateJsonViewer?.("narration");
        } catch (err) {
          showAppAlert(`슬라이드 영상 합성 오류: ${err.message}`);
        } finally {
          deps.restoreVideoFileLockIfReleased?.();
          bakeBtn.disabled = false;
          bakeBtn.innerHTML = origHtml || `${uiIcon("film")}<span>슬라이드 영상에 반영</span>`;
        }
      });
    }

    const previewBtn = editorEl.querySelector("#btn-preview-intro-toc");
    if (previewBtn) {
      previewBtn.addEventListener("click", () => {
        if (document.getElementById("demo-video-player")) {
          deps.stopRealtimeHoldAndAudio?.();
          document.getElementById("demo-video-player").pause();
          window.__hideIntroTocPreview = false;
          window.__forcePreviewIntroToc = !narration.introBakedIntoVideo;
          document.getElementById("demo-video-player").currentTime = 0.1;
          deps.updateVideoPlaybackSync?.();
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

  async function handleRebuildMergedScenario(mergedSlugs, triggerBtn = null) {
    if (!studioState.selectedScenario || !Array.isArray(mergedSlugs) || mergedSlugs.length < 2) return;
    const targetSlug = studioState.selectedScenario;
    const confirmed = await showAppConfirm(
      `원본 챕터 시나리오(${mergedSlugs.join(" → ")})의 최신 영상과 대본을 기반으로 '${targetSlug}' 병합 시나리오를 처음부터 다시 빌드하시겠습니까?\n\n(수정한 통합 목차 및 각 챕터의 최신 렌더링본이 결합됩니다.)`
    );
    if (!confirmed) return;

    const btn = triggerBtn;
    const origTxt = btn ? btn.textContent : "";
    if (btn) {
      btn.disabled = true;
      btn.textContent = "⏳ 원본 챕터 병합 재빌드 중...";
    }
    deps.stopRealtimeHoldAndAudio?.();
    await deps.releaseVideoFileLock?.();
    deps.onMergeStarted?.();
    studioState.activeMergeProgressState = {
      slug: targetSlug,
      percent: 3,
      stage: "원본 챕터 병합 재빌드 준비 중...",
      status: "running",
      startTime: Date.now(),
      done: false,
    };
    deps.startStudioInlineProgress?.("video-merge", "원본 챕터 병합 재빌드 준비 중...");
    deps.updateRenderUI?.(false);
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
          deps.stopStudioInlineProgress?.("video-merge", false);
          return;
        }
        throw new Error(data.error || "병합 시나리오 재빌드 실패");
      }
      delete studioState.scenarioDetailsCache[targetSlug];
      await deps.fetchScenarios?.();
      await deps.selectScenario?.(targetSlug);
    } catch (err) {
      showAppAlert(`병합본 재빌드 오류: ${err.message}`);
    } finally {
      deps.restoreVideoFileLockIfReleased?.();
      if (btn) {
        btn.disabled = false;
        btn.textContent = origTxt || "🔄 원본 챕터로 병합본 재빌드";
      }
    }
  }

  function bindEvents() {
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
        const details = studioState.scenarioDetailsCache[studioState.selectedScenario];
        renderSiteBrandBar(details, details?.narration);
      });
    }
  }

  return {
    getOpeningTemplateByStyle,
    extractSmartTitleFromOpening,
    extractSmartStepTitleFromCueText,
    toOverviewBulletTextJS,
    stripVersionAndConversationalTextJS,
    formatLeftCoverHeadingJS,
    deriveDefaultIntroToc,
    getEffectiveIntroToc,
    renderLiveIntroTocOverlay,
    renderSiteBrandBar,
    renderIntroTocEditor,
    extractDynamicMergedChapters,
    handleRebuildMergedScenario,
    bindEvents,
  };
}
