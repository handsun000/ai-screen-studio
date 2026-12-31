import { chromium, Browser, BrowserContext, Page } from "playwright";
import { GoogleGenAI } from "@google/genai";
import * as fs from "fs";
import * as path from "path";
import { BrowsePlan, BrowsePlanAction, WindowBounds } from "../types";
import { getConfig } from "./configManager";
import {
  findExistingAuthSession,
  getAuthFilePath,
  normalizeTargetUrl,
  syncAuthSession,
} from "./authManager";
import { sanitizeBrowsePlan } from "./planSanitizer";

export interface RecordedRawEvent {
  seq: number;
  timestamp: number;
  kind: "click" | "rightclick" | "dblclick" | "hover" | "type" | "dragAndDrop" | "select" | "scroll" | "upload" | "closePopup";
  deltaY?: number;
  selector: string;
  sourceSelector?: string;
  targetSelector?: string;
  targetHtml?: string;
  iframe?: string;
  tagName: string;
  label: string;
  text?: string;
  isPassword?: boolean;
  inputMode?: "type" | "paste";
  filePath?: string;
  pressEnter?: boolean;
  editorParaIndex?: number;
  editorInsertNewline?: boolean;
  cursorOffset?: { x: number; y: number };
  clickCoords?: { x: number; y: number };
  dragFromCoords?: { x: number; y: number };
  dragToCoords?: { x: number; y: number };
  pageUrl: string;
  inModal: boolean;
  windowMetrics?: {
    innerWidth: number;
    innerHeight: number;
    outerWidth: number;
    outerHeight: number;
    screenX: number;
    screenY: number;
  };
}

export interface RecorderSessionStatus {
  active: boolean;
  finishedByBrowserHud?: boolean;
  targetUrl: string;
  eventsCount: number;
  events: RecordedRawEvent[];
  statusMessage: string;
}

function isPasswordEvent(
  evt: Pick<RecordedRawEvent, "isPassword" | "selector" | "targetHtml">
): boolean {
  if (evt.isPassword) return true;
  const combined = `${evt.selector || ""} ${evt.targetHtml || ""}`;
  return /type\s*=\s*['"]?password['"]?/i.test(combined);
}

export class ActionRecorderService {
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private mainPage: Page | null = null;
  private active = false;
  private finishedByBrowserHud = false;
  private stopInFlightPromise: Promise<RecordedRawEvent[]> | null = null;
  private targetUrl = "";
  private slug = "";
  private events: RecordedRawEvent[] = [];
  private initialStorageState: any = null;
  private capturedViewport: { width: number; height: number } = { width: 1920, height: 1080 };
  private capturedWindowBounds?: WindowBounds;
  private statusMessage = "대기 중";
  private eventListeners = new Set<(status: RecorderSessionStatus) => void>();
  private closingPopupPages = new WeakSet<Page>();
  private recordedPageStack: Page[] = [];
  private lastEventOnPage = new WeakMap<
    Page,
    {
      kind: RecordedRawEvent["kind"];
      label: string;
      selector: string;
      targetHtml?: string;
      timestamp: number;
    }
  >();
  private lastClosePopupRecordedAtByPage = new WeakMap<Page, number>();

  private removePageAndFocusParent(closedPage: Page): Page | null {
    const idx = this.recordedPageStack.indexOf(closedPage);
    if (idx !== -1) this.recordedPageStack.splice(idx, 1);
    this.recordedPageStack = this.recordedPageStack.filter((pg) => !pg.isClosed());
    const parentPage =
      this.recordedPageStack[this.recordedPageStack.length - 1] ||
      (this.mainPage && !this.mainPage.isClosed() ? this.mainPage : null);
    if (parentPage && !parentPage.isClosed()) {
      void parentPage.bringToFront().catch(() => {});
    }
    return parentPage;
  }

  public getActivePage(): Page | null {
    if (!this.context) return null;
    const pages = this.context.pages().filter((p) => !p.isClosed());
    return pages.length > 0 ? pages[pages.length - 1] : null;
  }

  public getStatus(): RecorderSessionStatus {
    return {
      active: this.active,
      finishedByBrowserHud: this.finishedByBrowserHud,
      targetUrl: this.targetUrl,
      eventsCount: this.events.length,
      events: this.events.map((e) =>
        isPasswordEvent(e) && e.text ? { ...e, isPassword: true, text: "••••••••" } : e
      ),
      statusMessage: this.statusMessage,
    };
  }

  public onStatusChange(listener: (status: RecorderSessionStatus) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  private formatEventStatusLabel(evt: RecordedRawEvent): string {
    const icon =
      evt.kind === "click"
        ? "💧 클릭"
        : evt.kind === "dblclick"
        ? "🖱️ 더블클릭"
        : evt.kind === "rightclick"
        ? "🖱️ 우클릭"
        : evt.kind === "hover"
        ? "🖱️ 호버"
        : evt.kind === "type"
        ? "⌨️ 입력"
        : evt.kind === "dragAndDrop"
        ? "✊ 드래그앤드롭"
        : evt.kind === "upload"
        ? "📎 파일 첨부"
        : evt.kind === "scroll"
        ? "📜 스크롤"
        : evt.kind === "closePopup"
        ? "🪟 팝업 닫기"
        : "🖱️ 동작";
    const maskedText = isPasswordEvent(evt) && evt.text ? "••••••••" : evt.text;
    const typeSuffix =
      evt.kind === "type"
        ? ` (${maskedText ? `'${maskedText.replace(/\n/g, "↵")}'` : "⌫ 내용 지우기"}${evt.pressEnter ? " + ⏎엔터" : ""})`
        : evt.kind === "upload"
        ? evt.text && !evt.label.includes(evt.text)
          ? ` ('${evt.text}')`
          : ""
        : maskedText
        ? ` ('${maskedText}')`
        : "";
    return `${icon} #${evt.seq}: ${evt.label}${typeSuffix}`;
  }

  private async syncHudLastStepOnActivePages() {
    if (!this.context) return;
    const last = this.events[this.events.length - 1];
    const safeLastText = last && isPasswordEvent(last) && last.text ? "••••••••" : last?.text;
    const displayText = last
      ? `#${last.seq} ${last.label}${safeLastText ? ` ('${safeLastText.slice(0, 18)}')` : ""}`
      : "원하는 버튼 클릭·타이핑·드래그를 진행하세요";
    for (const p of this.context.pages()) {
      if (p.isClosed()) continue;
      await p
        .evaluate((txt) => {
          const el = document.getElementById("__sd_hud_last_step");
          if (el) el.textContent = txt;
        }, displayText)
        .catch(() => {});
    }
  }

  public undoLastEvent(): { removed: RecordedRawEvent | null; eventsCount: number; status: RecorderSessionStatus } {
    if (this.events.length === 0) {
      this.statusMessage = "취소할 이전 동작이 없습니다.";
      this.notifyListeners();
      return { removed: null, eventsCount: 0, status: this.getStatus() };
    }
    const removed = this.events.pop() || null;
    this.events.forEach((ev, idx) => {
      ev.seq = idx + 1;
    });
    const last = this.events[this.events.length - 1];
    this.statusMessage = removed
      ? `↩️ 방금 동작 취소됨 ('${removed.label}') · 현재 ${this.events.length}개${last ? ` (최근: #${last.seq} ${last.label})` : ""}`
      : this.statusMessage;
    console.log(`[Live Action Recorder] ${this.statusMessage}`);
    this.notifyListeners();
    void this.syncHudLastStepOnActivePages();
    return { removed, eventsCount: this.events.length, status: this.getStatus() };
  }

  public removeEventBySeq(seq: number): { removed: RecordedRawEvent | null; eventsCount: number; status: RecorderSessionStatus } {
    const idx = this.events.findIndex((e) => e.seq === seq);
    if (idx < 0) {
      return { removed: null, eventsCount: this.events.length, status: this.getStatus() };
    }
    const [removed] = this.events.splice(idx, 1);
    this.events.forEach((ev, i) => {
      ev.seq = i + 1;
    });
    this.statusMessage = `🗑️ #${seq} 동작 삭제됨 ('${removed.label}') · 남은 ${this.events.length}개`;
    console.log(`[Live Action Recorder] ${this.statusMessage}`);
    this.notifyListeners();
    void this.syncHudLastStepOnActivePages();
    return { removed, eventsCount: this.events.length, status: this.getStatus() };
  }

  private notifyListeners() {
    const snap = this.getStatus();
    for (const listener of this.eventListeners) {
      try {
        listener(snap);
      } catch {}
    }
  }

  private recordRawEvent(raw: Omit<RecordedRawEvent, "seq" | "timestamp">) {
    const now = Date.now();
    const last = this.events[this.events.length - 1];

    if (last) {
      // If a dragAndDrop event arrives and the immediately preceding event was a click on the EXACT SAME drag source element,
      // upgrade that click into the dragAndDrop so the drag start isn't mistakenly logged as an extra click.
      // NEVER overwrite a preceding click on a different element (e.g. clicking [합의] button right before dragging test002)!
      if (
        raw.kind === "dragAndDrop" &&
        last.kind === "click" &&
        (last.selector === raw.sourceSelector || last.selector === raw.selector)
      ) {
        last.kind = "dragAndDrop";
        last.selector = raw.selector;
        last.sourceSelector = raw.sourceSelector;
        last.targetSelector = raw.targetSelector;
        last.targetHtml = raw.targetHtml;
        last.dragFromCoords = raw.dragFromCoords;
        last.dragToCoords = raw.dragToCoords;
        last.label = raw.label;
        last.timestamp = now;
        this.statusMessage = `✊ 드래그앤드롭 #${last.seq}: ${raw.label}`;
        console.log(
          `[Live Action Recorder] ${this.statusMessage} -> source: ${raw.sourceSelector} | target: ${raw.targetSelector}`
        );
        this.notifyListeners();
        return;
      }

      // Ignore any stray click immediately after a dragAndDrop (within 600ms)
      if (raw.kind === "click" && last.kind === "dragAndDrop" && now - last.timestamp < 600) {
        return;
      }

      // If user clicked an input field or rich text editor and immediately typed into the same field,
      // upgrade the preceding click into the type event so we don't have redundant click + type
      const lastPrimarySel = (last.selector || "").split(",")[0].trim();
      const rawPrimarySel = (raw.selector || "").split(",")[0].trim();
      const isPrecedingWrapperOfInput =
        last.kind === "click" &&
        raw.kind === "type" &&
        raw.tagName === "input" &&
        Boolean(
          last.targetHtml &&
            last.targetHtml.includes("<input") &&
            ((raw.selector && raw.selector.includes("select2-input") && last.targetHtml.includes("select2-input")) ||
              (raw.targetHtml && last.targetHtml.includes(raw.targetHtml.slice(0, 40))))
        );
      const isSameField =
        last.selector === raw.selector ||
        (lastPrimarySel && lastPrimarySel === rawPrimarySel) ||
        (last.label && last.label === raw.label) ||
        isPrecedingWrapperOfInput;

      if (
        raw.kind === "type" &&
        last.kind === "click" &&
        isSameField &&
        (last.tagName === "input" ||
          last.tagName === "textarea" ||
          last.tagName === "body" ||
          isPrecedingWrapperOfInput ||
          last.selector.includes("se-contents") ||
          last.selector.includes("contenteditable"))
      ) {
        last.kind = "type";
        last.tagName = raw.tagName;
        last.selector = raw.selector;
        last.text = raw.text;
        if (raw.inputMode) last.inputMode = raw.inputMode;
        last.pressEnter = raw.pressEnter;
        last.editorParaIndex = raw.editorParaIndex;
        last.editorInsertNewline = raw.editorInsertNewline;
        last.cursorOffset = raw.cursorOffset ?? last.cursorOffset;
        last.clickCoords = raw.clickCoords ?? last.clickCoords;
        last.targetHtml = raw.targetHtml || last.targetHtml;
        last.label = raw.label;
        last.timestamp = now;
        const previewTxt = raw.text ? `"${raw.text.replace(/\n/g, "↵")}"` : "⌫ 내용 지우기";
        this.statusMessage = `⌨️ 입력 감지: ${previewTxt}${raw.pressEnter ? " + ⏎엔터" : ""} (${raw.label})`;
        this.notifyListeners();
        return;
      }

      // If multiple type events on the same selector & paragraph happen consecutively:
      // - if the previous one was already submitted via Enter with the exact same text (e.g. blur/flush firing after Enter), ignore the duplicate
      // - otherwise update with the latest final text (including when an initial editorParaIndex=0 flush is followed by a revised full-editor snapshot)
      const lastTxt = String(last.text || "").trim();
      const rawTxt = String(raw.text || "").trim();
      const isFullSnapshotRevision =
        rawTxt.length > 0 &&
        lastTxt.length >= 6 &&
        (rawTxt.startsWith(lastTxt.slice(0, Math.min(20, lastTxt.length))) ||
          lastTxt.startsWith(rawTxt.slice(0, Math.min(20, rawTxt.length)))) &&
        (raw.editorParaIndex === undefined || last.editorParaIndex === undefined);
      const isSameEditorPara =
        (last.editorParaIndex ?? -1) === (raw.editorParaIndex ?? -1) || isFullSnapshotRevision;
      if (raw.kind === "type" && last.kind === "type" && isSameField && isSameEditorPara) {
        if (last.pressEnter && (raw.text || "") === (last.text || "") && now - last.timestamp < 3000) {
          return;
        }
        if (!last.pressEnter) {
          last.selector = raw.selector;
          last.text = raw.text;
          if (raw.inputMode) last.inputMode = raw.inputMode;
          last.pressEnter = raw.pressEnter;
          last.editorParaIndex = raw.editorParaIndex;
          last.editorInsertNewline = raw.editorInsertNewline;
          last.cursorOffset = raw.cursorOffset ?? last.cursorOffset;
          last.label = raw.label;
          last.timestamp = now;
          const previewTxt = raw.text ? `"${raw.text.replace(/\n/g, "↵")}"` : "⌫ 내용 지우기";
          this.statusMessage = `⌨️ 입력 갱신: ${previewTxt}${raw.pressEnter ? " + ⏎엔터" : ""} (${raw.label})`;
          this.notifyListeners();
          return;
        }
      }

      // If multiple hover events happen consecutively (e.g. moving across cards or dwell hover followed by click-triggered hover on same card),
      // keep only the latest hover target so we never create duplicate or stray hover steps
      if (raw.kind === "hover" && last.kind === "hover") {
        last.selector = raw.selector;
        last.targetHtml = raw.targetHtml;
        last.iframe = raw.iframe;
        last.label = raw.label;
        last.timestamp = now;
        this.statusMessage = `🖱️ 호버 #${last.seq}: ${raw.label}`;
        this.notifyListeners();
        return;
      }

      // If user scrolls consecutively within 800ms on the same frame & container, accumulate deltaY into a single smooth scroll step
      if (
        raw.kind === "scroll" &&
        last.kind === "scroll" &&
        (last.iframe || "") === (raw.iframe || "") &&
        (last.selector || "") === (raw.selector || "") &&
        now - last.timestamp < 800
      ) {
        last.deltaY = (last.deltaY || 0) + (raw.deltaY || 0);
        last.label = (last.deltaY || 0) > 0 ? "화면 아래로 스크롤" : "화면 위로 스크롤";
        last.timestamp = now;
        this.statusMessage = `📜 스크롤 #${last.seq}: ${last.label} (${Math.abs(last.deltaY || 0)}px)`;
        this.notifyListeners();
        return;
      }

      // If user clicked a <select> dropdown and then selected an option (firing change with raw.text),
      // upgrade the preceding bare click on the same <select> into the option-selection event
      if (
        raw.kind === "click" &&
        raw.tagName === "select" &&
        raw.text &&
        last.kind === "click" &&
        last.tagName === "select" &&
        last.selector === raw.selector
      ) {
        last.text = raw.text;
        last.label = raw.label;
        last.timestamp = now;
        this.statusMessage = `💧 선택 #${last.seq}: ${raw.label}`;
        console.log(`[Live Action Recorder] ${this.statusMessage} -> ${last.selector}`);
        this.notifyListeners();
        return;
      }

      // If user clicked a file-upload button ([파일 선택], [내 PC], [파일첨부], etc.) and selected a file in the OS dialog,
      // upgrade the preceding click on that button into the "upload" event so the visible button selector & file path are unified!
      if (
        raw.kind === "upload" &&
        last.kind === "click" &&
        (last.selector === raw.selector ||
          (raw.selector && raw.selector.includes(last.selector.split(",")[0].trim())) ||
          /파일|첨부|file|atch|내\s*PC|찾아보기|업로드|사진|이미지|표지|불러오기/i.test(
            `${last.label || ""} ${last.selector || ""} ${last.targetHtml || ""}`
          ))
      ) {
        const mergedParts = Array.from(
          new Set(
            [
              ...last.selector.split(",").map((s) => s.trim()),
              ...(raw.selector || "").split(",").map((s) => s.trim()),
            ].filter(Boolean)
          )
        );
        last.kind = "upload";
        last.selector = mergedParts.join(", ");
        last.filePath = raw.filePath;
        last.text = raw.text;
        last.targetHtml = last.targetHtml || raw.targetHtml;
        const baseBtnLabel = (last.label || raw.label || "'파일 선택' 버튼").replace(/\s*클릭$/, "");
        last.label = `${baseBtnLabel}에 '${raw.text || "첨부파일"}' 첨부`;
        last.timestamp = now;
        this.statusMessage = `📎 파일 첨부 #${last.seq}: ${last.label}`;
        console.log(`[Live Action Recorder] ${this.statusMessage} -> ${last.selector} (file: ${last.filePath})`);
        this.notifyListeners();
        return;
      }

      // If user double-clicked an element (e.g. messenger user row, tree node folder, or list row), upgrade the preceding single click on the same element into a dblclick!
      const rawBaseLabel = (raw.label || "").replace(/\s*(?:클릭|더블클릭)$/, "");
      const lastBaseLabel = (last.label || "").replace(/\s*(?:클릭|더블클릭)$/, "");
      if (
        raw.kind === "dblclick" &&
        last.kind === "click" &&
        now - last.timestamp < 800 &&
        (last.iframe || "") === (raw.iframe || "") &&
        (last.selector === raw.selector ||
          last.selector.split(",")[0].trim() === raw.selector.split(",")[0].trim() ||
          (rawBaseLabel.length >= 2 && rawBaseLabel === lastBaseLabel))
      ) {
        last.kind = "dblclick";
        last.label = raw.label;
        last.timestamp = now;
        this.statusMessage = `🖱️ 더블클릭 #${last.seq}: ${raw.label}`;
        console.log(`[Live Action Recorder] ${this.statusMessage} -> ${last.selector}`);
        this.notifyListeners();
        return;
      }

      // Ignore accidental double-fire on the exact same click selector within 300ms,
      // OR browser's native <label> -> <input type="checkbox"|"radio"> synthetic second click within 300ms
      if (
        raw.kind === "click" &&
        (last.kind === "click" || last.kind === "dblclick") &&
        now - last.timestamp < 300 &&
        (last.selector === raw.selector ||
          (last.tagName === "label" && raw.tagName === "input"))
      ) {
        return;
      }
    }

    const evt: RecordedRawEvent = {
      ...raw,
      seq: this.events.length + 1,
      timestamp: now,
    };
    this.events.push(evt);

    this.statusMessage = this.formatEventStatusLabel(evt);
    console.log(`[Live Action Recorder] ${this.statusMessage} -> ${evt.selector}${evt.iframe ? ` [iframe: ${evt.iframe}]` : ""}`);
    this.notifyListeners();
  }

  /**
   * Starts an interactive Headed Chromium browser with Eyedropper highlight & live DOM action capture.
   */
  public async startRecordingSession(options?: {
    url?: string;
    slug?: string;
    headless?: boolean;
  }): Promise<RecorderSessionStatus> {
    if (this.active) {
      await this.stopRecordingSession(false);
    }

    const config = getConfig();
    const rawUrl = (options?.url || config.targetBaseUrl || "").trim();
    if (!rawUrl) {
      throw new Error("접속 대상 서비스 URL이 설정되지 않았습니다. 대시보드 상단에서 대상 URL을 먼저 입력·저장해주세요.");
    }
    const normalizedUrl = normalizeTargetUrl(rawUrl);

    const entryUrl = normalizedUrl;

    this.targetUrl = entryUrl;
    this.slug = options?.slug || "";
    this.events = [];
    this.capturedViewport = { width: 1920, height: 1080 };
    this.capturedWindowBounds = undefined;
    this.active = true;
    this.finishedByBrowserHud = false;
    this.statusMessage = "🌐 브라우저 시범 창을 여는 중입니다...";
    this.notifyListeners();

    const existingAuth = findExistingAuthSession(this.slug || undefined);
    const hasValidAuth = existingAuth && fs.existsSync(existingAuth);

    const isHeadless = Boolean(options?.headless);
    this.browser = await chromium.launch({
      headless: isHeadless,
      args: ["--start-maximized", "--disable-blink-features=AutomationControlled"],
    });
    this.browser.on("disconnected", () => {
      if (this.active && !this.stopInFlightPromise) {
        console.log("[Live Action Recorder] 브라우저 연결이 종료되어 세션을 정리합니다.");
        const hasCaptured = this.events.length > 0;
        this.active = false;
        this.browser = null;
        this.context = null;
        this.mainPage = null;
        this.recordedPageStack = [];
        if (hasCaptured) {
          this.finishedByBrowserHud = true;
          this.statusMessage = `브라우저가 종료되어 ${this.events.length}개 동작을 보존한 채 세션을 마쳤습니다.`;
        } else {
          this.statusMessage = "브라우저 연결이 종료되었습니다.";
        }
        this.notifyListeners();
      }
    });

    // Use viewport: null so the headed browser uses the real window dimensions (respecting OS DPI scaling & taskbar)
    // and never clips the bottom-right [시범 완료] HUD bar off-screen on the main window.
    this.context = await this.browser.newContext({
      viewport: isHeadless ? { width: 1920, height: 1080 } : null,
      storageState: hasValidAuth ? existingAuth! : undefined,
    });

    // Auto-accept any native JS alert/confirm during user demonstration so it never blocks
    const injectedScriptContent = getInjectedEyedropperScript();
    try {
      new Function(injectedScriptContent);
    } catch (syntaxErr: any) {
      console.error(`[Live Action Recorder] CRITICAL: Injected script syntax error:`, syntaxErr);
      throw syntaxErr;
    }
    this.context.on("page", (p) => {
      this.recordedPageStack = this.recordedPageStack.filter((pg) => !pg.isClosed());
      if (!this.recordedPageStack.includes(p)) {
        this.recordedPageStack.push(p);
      }
      p.on("dialog", async (dialog) => {
        console.log(`[Live Action Recorder] 브라우저 알림창 자동 수락: "${dialog.message()}"`);
        await dialog.accept().catch(() => {});
      });
      p.on("domcontentloaded", () => {
        p.evaluate(injectedScriptContent).catch(() => {});
      });
      p.on("framenavigated", (frame) => {
        frame.evaluate(injectedScriptContent).catch(() => {});
      });
      p.on("close", () => {
        const parentPage = this.removePageAndFocusParent(p);
        if (
          this.active &&
          this.mainPage &&
          !this.mainPage.isClosed() &&
          p !== this.mainPage &&
          !this.closingPopupPages.has(p)
        ) {
          const lastPageEvt = this.lastEventOnPage.get(p);
          const isClosedByRecentButtonClick = Boolean(
            lastPageEvt &&
              lastPageEvt.kind === "click" &&
              Date.now() - lastPageEvt.timestamp < 1500 &&
              /닫기|취소|확인|저장|완료|적용|선택|close|cancel|confirm|btn_close|save/i.test(
                `${lastPageEvt.label} ${lastPageEvt.selector} ${lastPageEvt.targetHtml || ""}`
              )
          );
          const lastClosedAt = this.lastClosePopupRecordedAtByPage.get(p) || 0;
          const justRecordedCloseForThisPage = Date.now() - lastClosedAt < 1000;
          if (!isClosedByRecentButtonClick && !justRecordedCloseForThisPage) {
            this.lastClosePopupRecordedAtByPage.set(p, Date.now());
            this.recordRawEvent({
              kind: "closePopup",
              selector: "",
              tagName: "window",
              label:
                parentPage && parentPage !== this.mainPage
                  ? "열린 팝업 창 닫고 이전 팝업 창으로 복귀"
                  : "열린 팝업 창 닫고 부모 창으로 복귀",
              pageUrl: p.url() || "",
              inModal: false,
            });
          }
          void this.syncHudLastStepOnActivePages();
        }
      });
    });

    // Expose Node bindings to all frames (main page + iframes + popups)
    await this.context.exposeBinding(
      "__screenDemoRecordAction",
      (source, payload: Omit<RecordedRawEvent, "seq" | "timestamp">) => {
        if (!this.active || !payload) return;
        try {
          if (source?.page) {
            if (!this.recordedPageStack.includes(source.page) && !source.page.isClosed()) {
              this.recordedPageStack.push(source.page);
            }
            this.lastEventOnPage.set(source.page, {
              kind: payload.kind,
              label: payload.label || "",
              selector: payload.selector || "",
              targetHtml: payload.targetHtml,
              timestamp: Date.now(),
            });
          }
          if (source?.frame && source?.page && source.frame !== source.page.mainFrame()) {
            const fName = source.frame.name();
            if (fName && (!payload.iframe || payload.iframe.includes(","))) {
              payload.iframe = `iframe[name='${fName}'], iframe#${fName}, ${payload.iframe || "iframe"}`;
            }
          }
          if (source?.page === this.mainPage && payload.windowMetrics) {
            const wm = payload.windowMetrics;
            if (wm.innerWidth >= 320 && wm.innerHeight >= 240) {
              this.capturedViewport = {
                width: Math.max(320, Math.floor(wm.innerWidth / 2) * 2),
                height: Math.max(240, Math.floor(wm.innerHeight / 2) * 2),
              };
            }
            if (wm.outerWidth >= 320 && wm.outerHeight >= 240) {
              this.capturedWindowBounds = {
                left: Math.round(wm.screenX || 0),
                top: Math.round(wm.screenY || 0),
                width: Math.round(wm.outerWidth),
                height: Math.round(wm.outerHeight),
                windowState: this.capturedWindowBounds?.windowState || "normal",
              };
            }
          }
        } catch {}
        this.recordRawEvent(payload);
      }
    );

    await this.context.exposeBinding(
      "__screenDemoSaveUploadedFile",
      async (
        _source,
        filePayload: { name: string; size?: number; type?: string; base64?: string }
      ): Promise<string> => {
        try {
          const rawName = (filePayload?.name || "attachment.txt").trim();
          const safeName = path.basename(rawName).replace(/[<>:"/\\|?*]/g, "_") || "attachment.txt";
          const sharedUploadsDir = path.resolve(process.cwd(), "data", "_uploads");
          fs.mkdirSync(sharedUploadsDir, { recursive: true });
          const sharedDest = path.join(sharedUploadsDir, safeName);
          if (filePayload?.base64) {
            fs.writeFileSync(sharedDest, Buffer.from(filePayload.base64, "base64"));
          } else if (!fs.existsSync(sharedDest)) {
            fs.writeFileSync(sharedDest, `첨부 파일 (${safeName})\n`, "utf-8");
          }
          if (this.slug) {
            const slugUploadsDir = path.resolve(process.cwd(), "data", this.slug, "uploads");
            fs.mkdirSync(slugUploadsDir, { recursive: true });
            const slugDest = path.join(slugUploadsDir, safeName);
            fs.copyFileSync(sharedDest, slugDest);
            return `data/${this.slug}/uploads/${safeName}`;
          }
          return `data/_uploads/${safeName}`;
        } catch (err: any) {
          console.warn(`[Live Action Recorder] 업로드 파일 저장 경고: ${err.message}`);
          return filePayload?.name || "attachment.txt";
        }
      }
    );

    await this.context.exposeBinding("__screenDemoUndoLastEvent", async () => {
      return this.undoLastEvent();
    });

    await this.context.exposeBinding("__screenDemoIsChildPopupPage", (source) => {
      const callerPage = source?.page;
      return Boolean(
        callerPage &&
        this.mainPage &&
        callerPage !== this.mainPage &&
        !this.mainPage.isClosed()
      );
    });

    await this.context.exposeBinding("__screenDemoFinishSession", async (source, mode?: string) => {
      if (!this.active) return { handled: false };
      const callerPage = source?.page;
      const isChildPopupPage = Boolean(
        callerPage &&
        this.mainPage &&
        callerPage !== this.mainPage &&
        !this.mainPage.isClosed()
      );

      // If the user clicked the HUD button inside a child popup window (while the main window is still open),
      // record a closePopup step, close ONLY the popup window, and return focus to its immediate parent window!
      if ((mode === "close_popup" || isChildPopupPage) && mode !== "force_finish" && callerPage) {
        console.log(`[Live Action Recorder] 팝업 창에서 완료/닫기 버튼 클릭 감지 -> 팝업 닫기 동작 기록 후 직전 부모 창으로 시범을 이어갑니다.`);
        const remainingParent =
          this.recordedPageStack.filter((pg) => pg !== callerPage && !pg.isClosed()).slice(-1)[0] ||
          this.mainPage;
        if (isChildPopupPage) {
          this.closingPopupPages.add(callerPage);
          const lastClosedAt = this.lastClosePopupRecordedAtByPage.get(callerPage) || 0;
          const justRecordedCloseForThisPage = Date.now() - lastClosedAt < 1000;
          if (!justRecordedCloseForThisPage) {
            this.lastClosePopupRecordedAtByPage.set(callerPage, Date.now());
            this.recordRawEvent({
              kind: "closePopup",
              selector: "",
              tagName: "window",
              label:
                remainingParent && remainingParent !== this.mainPage
                  ? "열린 팝업 창 닫고 이전 팝업 창으로 복귀"
                  : "열린 팝업 창 닫고 부모 창으로 복귀",
              pageUrl: callerPage.url() || "",
              inModal: false,
            });
          }
        }
        await Promise.race([
          callerPage
            .evaluate(() => {
              const w = window as any;
              if (w.top && Array.isArray(w.top.__sdFlushCallbacks)) {
                for (const fn of w.top.__sdFlushCallbacks) {
                  try {
                    fn();
                  } catch {}
                }
              }
              window.onbeforeunload = null;
            })
            .catch(() => {}),
          new Promise((r) => setTimeout(r, 800)),
        ]);
        await Promise.race([
          callerPage.close().catch(() => {}),
          new Promise((r) => setTimeout(r, 1500)),
        ]);
        if (!callerPage.isClosed()) {
          await callerPage.evaluate(() => {
            try { window.close(); } catch {}
          }).catch(() => {});
        }
        const parentPage = this.removePageAndFocusParent(callerPage);
        this.statusMessage =
          parentPage && parentPage !== this.mainPage
            ? "🪟 하위 팝업 창을 닫고 이전 팝업 창으로 복귀했습니다. 이어서 시범을 진행해 주세요."
            : "🪟 팝업 창을 닫고 부모 창으로 복귀했습니다. 부모 창에서 후속 시범을 진행한 뒤 우측 하단 [✅ 시범 완료]를 눌러주세요.";
        this.notifyListeners();
        void this.syncHudLastStepOnActivePages();
        return { handled: true, closedPopup: true };
      }

      console.log(`[Live Action Recorder] 사용자가 메인 브라우저 HUD에서 [시범 완료] 버튼을 클릭했습니다.`);
      await this.stopRecordingSession(true);
      this.finishedByBrowserHud = true;
      this.notifyListeners();
      return { handled: true, finished: true };
    });

    // Inject Eyedropper + Action Listener into every frame (top window + nested iframes)
    await this.context.addInitScript({
      content: injectedScriptContent,
    });

    const page = await this.context.newPage();
    this.mainPage = page;
    this.recordedPageStack = [page];

    // Belt-and-suspenders: also ensure script is injected on every frame navigation / dynamic iframe load
    page.on("framenavigated", (frame) => {
      frame.evaluate(injectedScriptContent).catch(() => {});
    });

    page.on("close", async () => {
      if (this.active && !this.stopInFlightPromise) {
        console.log(`[Live Action Recorder] 브라우저 창이 닫혔습니다.`);
        const captured = await this.stopRecordingSession(false);
        if (captured.length > 0) {
          this.finishedByBrowserHud = true;
          this.notifyListeners();
        }
      }
    });

    await page.goto(this.targetUrl, { waitUntil: "domcontentloaded", timeout: 30000 }).catch((e) => {
      console.warn(`[Live Action Recorder] 초기 URL 로드 경고: ${e.message}`);
    });
    await page.evaluate(injectedScriptContent).catch(() => {});

    // Snapshot initial logged-in storageState so if the demonstration includes a logout/account switch,
    // we preserve the starting account's session for replay!
    this.initialStorageState = null;
    try {
      const curUrl = page.url().toLowerCase();
      const hasLoginInput = await page.locator("input#userId:visible, input[name='userId']:visible").first().isVisible().catch(() => false);
      if (!/login|signin|userlogin|oauth/i.test(curUrl) && !hasLoginInput) {
        this.initialStorageState = await this.context.storageState();
      }
    } catch {}

    this.statusMessage = "💧 브라우저에서 원하는 동작(클릭·입력·드래그)을 시범 보여주세요!";
    this.notifyListeners();
    return this.getStatus();
  }

  /**
   * Stops the live recording session, saves updated auth cookies, closes the browser,
   * and refines the captured events into a clean BrowsePlan + canonical prompt.
   */
  public async stopAndBuildScenario(options?: {
    customTitleHint?: string;
    slug?: string;
    directingStyle?: "standard" | "fast" | "detailed";
  }): Promise<{
    events: RecordedRawEvent[];
    plan: BrowsePlan;
    suggestedSlug: string;
    canonicalPrompt: string;
    explanation: string;
  }> {
    const capturedEvents = this.active ? await this.stopRecordingSession(true) : [...this.events];
    this.finishedByBrowserHud = false;
    const firstNavUrl = capturedEvents.find((e) => e.pageUrl && /^https?:\/\//i.test(e.pageUrl))?.pageUrl || "";
    const targetBaseUrl = this.targetUrl || getConfig().targetBaseUrl || firstNavUrl;

    // Preserve 100% of user-demonstrated events (including initial login steps if the user demonstrated logging in)
    const effectiveEvents = capturedEvents;

    const refined = await refineRecordedEventsIntoPlan(
      effectiveEvents,
      targetBaseUrl,
      options?.customTitleHint,
      options?.slug || this.slug,
      options?.directingStyle,
      this.capturedViewport,
      this.capturedWindowBounds
    );

    // Ensure any uploaded files are also copied into data/<suggestedSlug>/uploads/ so the scenario folder is self-contained
    if (refined.suggestedSlug) {
      for (const act of refined.plan.actions) {
        if (act.type === "upload" && act.filePath) {
          const updatedPaths: string[] = [];
          for (const rawP of act.filePath.split("|").map((s) => s.trim()).filter(Boolean)) {
            const baseName = path.basename(rawP);
            const srcAbs = path.isAbsolute(rawP) ? rawP : path.resolve(process.cwd(), rawP);
            const sharedFallback = path.resolve(process.cwd(), "data", "_uploads", baseName);
            const destDir = path.resolve(process.cwd(), "data", refined.suggestedSlug, "uploads");
            const destAbs = path.join(destDir, baseName);
            try {
              fs.mkdirSync(destDir, { recursive: true });
              if (fs.existsSync(srcAbs) && srcAbs !== destAbs) {
                fs.copyFileSync(srcAbs, destAbs);
                updatedPaths.push(`data/${refined.suggestedSlug}/uploads/${baseName}`);
              } else if (fs.existsSync(sharedFallback) && sharedFallback !== destAbs) {
                fs.copyFileSync(sharedFallback, destAbs);
                updatedPaths.push(`data/${refined.suggestedSlug}/uploads/${baseName}`);
              } else {
                updatedPaths.push(rawP);
              }
            } catch {
              updatedPaths.push(rawP);
            }
          }
          if (updatedPaths.length > 0) {
            act.filePath = updatedPaths.join("|");
          }
        }
      }
    }

    return {
      events: effectiveEvents,
      ...refined,
    };
  }

  public async stopRecordingSession(saveAuth = true): Promise<RecordedRawEvent[]> {
    if (this.stopInFlightPromise) {
      return this.stopInFlightPromise;
    }
    this.stopInFlightPromise = (async () => {
      try {
        if (this.active && this.context) {
      if (this.mainPage && !this.mainPage.isClosed()) {
        try {
          const metrics = await this.mainPage.evaluate(() => ({
            innerWidth: window.innerWidth,
            innerHeight: window.innerHeight,
            outerWidth: window.outerWidth,
            outerHeight: window.outerHeight,
            screenX: window.screenX,
            screenY: window.screenY,
          }));
          if (metrics.innerWidth >= 320 && metrics.innerHeight >= 240) {
            this.capturedViewport = {
              width: Math.max(320, Math.floor(metrics.innerWidth / 2) * 2),
              height: Math.max(240, Math.floor(metrics.innerHeight / 2) * 2),
            };
          }
          if (metrics.outerWidth >= 320 && metrics.outerHeight >= 240) {
            this.capturedWindowBounds = {
              left: Math.round(metrics.screenX || 0),
              top: Math.round(metrics.screenY || 0),
              width: Math.round(metrics.outerWidth),
              height: Math.round(metrics.outerHeight),
              windowState: "normal",
            };
          }
          const cdp = await this.context.newCDPSession(this.mainPage);
          const winTarget = await cdp.send("Browser.getWindowForTarget").catch(() => null);
          if (winTarget?.bounds) {
            const b = winTarget.bounds;
            this.capturedWindowBounds = {
              left: typeof b.left === "number" ? b.left : this.capturedWindowBounds?.left ?? 0,
              top: typeof b.top === "number" ? b.top : this.capturedWindowBounds?.top ?? 0,
              width: typeof b.width === "number" && b.width >= 320 ? b.width : this.capturedWindowBounds?.width ?? 1920,
              height: typeof b.height === "number" && b.height >= 240 ? b.height : this.capturedWindowBounds?.height ?? 1080,
              windowState: (b.windowState as any) || "normal",
            };
          }
          await cdp.detach().catch(() => {});
        } catch {}
      }
      for (const p of this.context.pages()) {
        if (!p.isClosed()) {
          await p
            .evaluate(() => {
              const w = window as any;
              if (w.top && Array.isArray(w.top.__sdFlushCallbacks)) {
                for (const fn of w.top.__sdFlushCallbacks) {
                  try {
                    fn();
                  } catch {}
                }
              }
            })
            .catch(() => {});
        }
      }
    }
    const captured = [...this.events];
    this.active = false;
    this.statusMessage = `✅ 총 ${captured.length}개 동작 캡처 완료. 시나리오 정제 대기 중...`;

    if (saveAuth && this.context) {
      try {
        const authPath = getAuthFilePath(this.slug || undefined);
        const hadLogout = captured.some((e) =>
          /로그아웃|btn_logout|goLogout|topMenu_logon/i.test(
            `${e.label || ""} ${e.selector || ""} ${e.targetHtml || ""}`
          )
        );
        if (hadLogout && this.initialStorageState) {
          fs.writeFileSync(authPath, JSON.stringify(this.initialStorageState, null, 2), "utf-8");
          syncAuthSession(authPath);
        } else {
          await this.context.storageState({ path: authPath });
          syncAuthSession(authPath);
        }
      } catch {}
    }

    await this.cleanupBrowser();
    return captured;
      } finally {
        this.stopInFlightPromise = null;
      }
    })();
    return this.stopInFlightPromise;
  }

  private async cleanupBrowser() {
    this.active = false;
    this.mainPage = null;
    if (this.context) {
      await this.context.close().catch(() => {});
      this.context = null;
    }
    if (this.browser) {
      await this.browser.close().catch(() => {});
      this.browser = null;
    }
    this.notifyListeners();
  }
}

export const actionRecorderService = new ActionRecorderService();

/**
 * Browser-side script injected into top window and all iframes.
 * Provides:
 * 1. Visual Eyedropper hover highlight box + tag/selector badge
 * 2. Floating HUD controller bar in the top window
 * 3. Precision DOM selector + iframe path extraction for click, type, dragAndDrop, select
 */
export function getInjectedEyedropperScript(): string {
  return `
(function() {
  if (window.__sdEyedropperInstalled) return;
  window.__sdEyedropperInstalled = true;

  const isTopWindow = (window === window.top);
  let eyedropperHighlightEnabled = true;
  let lastTypedElement = null;
  let lastTypedValue = "";
  let lastTypedHadDeletion = false;
  let lastTypedPressEnter = false;
  let lastTypedIsProxy = false;
  let lastObservedDomValue = "";
  let proxyCommittedBuffer = "";
  let proxyComposingText = "";
  let isProxyComposing = false;
  let lastCompositionEndTime = 0;
  let lastCompositionEndData = "";
  let proxySelectAllPending = false;
  let lastProxyKeydownDeleteAt = 0;
  let lastProxyPasteTime = 0;
  let lastProxyPasteData = "";
  let lastNonProxyInputTime = 0;
  let lastNonProxyPasteTime = 0;
  let lastNonProxyPasteTarget = null;
  let lastTypedInputMode = "";
  let lastFlushedElement = null;
  let lastFlushedValue = "";
  let lastFlushedTime = 0;
  let lastKeydownEnterTime = 0;
  let lastKeydownEnterEl = null;
  let lastFormEnterTime = 0;
  let lastFormEnterEl = null;
  let pendingTextareaEnter = null;

  function cancelPendingTextareaEnter() {
    if (pendingTextareaEnter && pendingTextareaEnter.timer) {
      clearTimeout(pendingTextareaEnter.timer);
    }
    pendingTextareaEnter = null;
  }

  function commitPendingTextareaEnterAsSubmit() {
    if (!pendingTextareaEnter) return;
    const snap = pendingTextareaEnter;
    cancelPendingTextareaEnter();
    if (snap.preVal && snap.preVal.trim()) {
      lastTypedElement = snap.el;
      lastTypedValue = snap.preVal;
      lastTypedPressEnter = true;
      lastKeydownEnterEl = snap.el;
      lastKeydownEnterTime = Date.now();
      lastFormEnterEl = snap.el;
      lastFormEnterTime = Date.now();
      flushPendingType();
    }
  }
  let lastEditorBaselineElement = null;
  let lastEditorBaselineParas = null;
  let lastEditorClickedParaIndex = undefined;
  let lastEditorClickOffset = undefined;
  let dragSourceInfo = null;

  // Determine iframe selector if running inside an iframe
  function getCurrentIframeSelector() {
    if (isTopWindow) return undefined;
    try {
      const fe = window.frameElement;
      if (!fe) return "iframe[name='setup_iframe'], iframe#subBody, iframe#contentFrame, iframe";
      if (fe.id) return "iframe#" + fe.id;
      if (fe.getAttribute("name")) return "iframe[name='" + fe.getAttribute("name") + "']";
      return "iframe[name='setup_iframe'], iframe#subBody, iframe#contentFrame, iframe";
    } catch (e) {
      return "iframe[name='setup_iframe'], iframe#subBody, iframe#contentFrame, iframe";
    }
  }

  function getTopWindowMetrics() {
    try {
      const topWin = window.top || window;
      return {
        innerWidth: topWin.innerWidth || window.innerWidth || 1920,
        innerHeight: topWin.innerHeight || window.innerHeight || 1080,
        outerWidth: topWin.outerWidth || window.outerWidth || 1920,
        outerHeight: topWin.outerHeight || window.outerHeight || 1080,
        screenX: typeof topWin.screenX === "number" ? topWin.screenX : 0,
        screenY: typeof topWin.screenY === "number" ? topWin.screenY : 0
      };
    } catch (e) {
      return {
        innerWidth: window.innerWidth || 1920,
        innerHeight: window.innerHeight || 1080,
        outerWidth: window.outerWidth || 1920,
        outerHeight: window.outerHeight || 1080,
        screenX: typeof window.screenX === "number" ? window.screenX : 0,
        screenY: typeof window.screenY === "number" ? window.screenY : 0
      };
    }
  }

  // Check if an ID is a dynamically generated ephemeral entity ID (e.g. TA01m60td..., aglTaskView_opinTY01..., TT01..., TB01..., TG01...)
  function isEphemeralEntityId(val) {
    if (!val || typeof val !== "string") return false;
    return /(?:^|_)(?:TA|TB|TG|TT|TY|ATCL|DOC|WKS|BRD|EML|NOT|SCD|TSK|WBB|WBP)[0-9a-z]{12,}$/i.test(val) || /^[0-9]{10,}$/.test(val);
  }

  // Check if an ID looks auto-generated / unstable (e.g. ui-id-14, jqg123, ext-gen102, mentiony-content-xxxxxx) or is duplicated across multiple visible elements
  function isStableId(id) {
    if (!id || typeof id !== "string") return false;
    if (/^(ui-id-|jqg|ext-gen|select2-|mceu_|cke_|tinymce|mentiony-|th\\d+$|dp\\d+$|ADRGR\\d+$)/i.test(id)) return false;
    if (/^[0-9]+$/.test(id)) return false;
    if (isEphemeralEntityId(id)) return false;
    // Long random hex/uuid suffix (must contain UUID dashes or mixed hex [a-f] + digits, never rejecting Naonsoft M123456789 IDs)
    if (/[0-9a-f]{8}-[0-9a-f]{4}/i.test(id) || (/[0-9a-f]{12,}/i.test(id) && /[a-f]/i.test(id) && /[0-9]/.test(id))) return false;
    try {
      const allSameId = Array.from(document.querySelectorAll("[id='" + id.replace(/'/g, "\\\\'") + "']"));
      if (allSameId.length > 1) {
        const visibleSameId = allSameId.filter(function(node) {
          const r = node.getBoundingClientRect ? node.getBoundingClientRect() : { width: 0, height: 0 };
          return r.width > 0 && r.height > 0;
        });
        if (visibleSameId.length > 1) {
          return false;
        }
      }
    } catch (e) {}
    return true;
  }

  // Clean visible text of an element (with fallbacks for human-readable descriptions)
  function getCleanText(el) {
    if (!el) return "";
    if (el.classList && (el.classList.contains("btn_ico") || el.classList.contains("btn_logout")) && el.getAttribute) {
      const icoTitle = (el.getAttribute("title") || "").trim();
      if (icoTitle) return icoTitle.replace(/\\s+/g, " ").slice(0, 40);
    }
    const raw = (el.innerText || el.textContent || el.value || el.getAttribute("title") || el.getAttribute("placeholder") || el.getAttribute("data-placeholder") || el.getAttribute("alt") || "").trim();
    return raw.replace(/\\s+/g, " ").slice(0, 40);
  }

  // Strictly visible DOM text for Playwright :has-text / :text-is selectors (excludes title/placeholder/alt and hidden/blind/0px child spans on icon buttons like a.btn_logout)
  function getVisibleDomText(el) {
    if (!el || !el.tagName) return "";
    const tName = el.tagName.toLowerCase();
    if (tName === "input" || tName === "textarea" || tName === "select") return "";
    if (el.classList && (el.classList.contains("btn_logout") || el.classList.contains("btn_ico") || el.classList.contains("ico"))) {
      return "";
    }
    try {
      const st = window.getComputedStyle(el);
      if (
        st &&
        (st.display === "none" ||
          st.visibility === "hidden" ||
          st.fontSize === "0px" ||
          parseInt(st.textIndent || "0", 10) < -99)
      ) {
        return "";
      }
      if (el.childNodes && el.childNodes.length > 0) {
        const parts = [];
        for (let i = 0; i < el.childNodes.length; i++) {
          const node = el.childNodes[i];
          if (node.nodeType === 3) {
            const nt = (node.nodeValue || "").trim();
            if (nt) parts.push(nt);
          } else if (node.nodeType === 1) {
            const ch = node;
            if (ch.classList && (ch.classList.contains("hide") || ch.classList.contains("blind") || ch.classList.contains("sr_only") || ch.classList.contains("sr-only") || ch.classList.contains("visually-hidden") || ch.classList.contains("screen-reader-text"))) {
              continue;
            }
            const cst = window.getComputedStyle(ch);
            const cr = ch.getBoundingClientRect ? ch.getBoundingClientRect() : { width: 10, height: 10 };
            if (
              cst &&
              (cst.display === "none" ||
                cst.visibility === "hidden" ||
                cst.opacity === "0" ||
                cst.fontSize === "0px" ||
                parseInt(cst.textIndent || "0", 10) < -99 ||
                cr.width <= 1 ||
                cr.height <= 1)
            ) {
              continue;
            }
            const ct = (ch.innerText || "").trim();
            if (ct) parts.push(ct);
          }
        }
        return parts.join(" ").replace(/\\s+/g, " ").trim().slice(0, 40);
      }
      return (el.innerText || "").replace(/\\s+/g, " ").trim().slice(0, 40);
    } catch (e) {
      return (el.innerText || "").replace(/\\s+/g, " ").trim().slice(0, 40);
    }
  }

  // Find nearest interactive element using universal DOM semantics (without widget-specific class hardcoding)
  function resolveInteractiveElement(target) {
    if (!target || !target.closest) return target;
    const editorSurface = target.closest(
      "div.se-contents, [role='textbox'].se-contents, [contenteditable='true']"
    );
    if (editorSurface) return editorSurface;
    if (target.classList && target.classList.contains("se-ime")) {
      const seRoot = target.closest(".se-main, .se-container, .editor_area, td, body") || document;
      const seCanvas = seRoot.querySelector && seRoot.querySelector("div.se-contents, [role='textbox'].se-contents");
      if (seCanvas) return seCanvas;
    }
    // 0. If target is inside a file button wrapper or is a transparent <input type="file">, resolve to the visible button/label wrapper
    const fileBtnWrapper = target.closest(".fileinput-button, .btn_file, label.file_btn, label.btn_file");
    if (fileBtnWrapper) return fileBtnWrapper;
    if (
      target.tagName &&
      target.tagName.toLowerCase() === "input" &&
      (target.getAttribute("type") || "").toLowerCase() === "file"
    ) {
      const btnParent = target.closest("button, a.btn, span.btn, label.btn, label");
      if (btnParent) return btnParent;
    }

    // 0b. Universal composite text-input box detection: if user clicks an empty area of a compact wrapper (height <= 80)
    // that contains a single visible text <input> (and user did not click an <a>, <button>, or <label>), resolve to that <input>
    if (!target.closest("a, button, label, input, textarea, select")) {
      let box = target;
      for (let d = 0; d < 2 && box && box !== document.body; d++) {
        try {
          const r = box.getBoundingClientRect ? box.getBoundingClientRect() : null;
          if (r && r.width > 0 && r.height > 0 && r.height <= 80 && box.querySelectorAll) {
            const innerInputs = Array.from(
              box.querySelectorAll("input[type='text'], input:not([type]), input[type='search']")
            ).filter(function(inp) {
              const ir = inp.getBoundingClientRect ? inp.getBoundingClientRect() : null;
              return ir && ir.width > 0 && ir.height > 0;
            });
            if (innerInputs.length === 1) {
              return innerInputs[0];
            }
          }
        } catch (e) {}
        box = box.parentElement;
      }
    }

    // 1. Standard atomic interactive controls
    const primaryInteractive = target.closest(
      "button, a, input, textarea, select, label, .dynatree-title, .dynatree-checkbox, .dynatree-expander, .fancytree-title, .fancytree-checkbox, .fancytree-expander, [role='button'], [role='tab'], [role='menuitem'], [role='option'], [role='slider'], [onclick]"
    );
    if (primaryInteractive) return primaryInteractive;

    // 2. Compact ancestor (within 4 levels, stopping before tr/td/table/body) with cursor:pointer or compact <li> item
    let cur = target;
    let depth = 0;
    while (cur && cur !== document.body && depth < 4) {
      const cTag = (cur.tagName || "").toLowerCase();
      if (cTag === "tr" || cTag === "td" || cTag === "th" || cTag === "table" || cTag === "tbody") break;
      const hasHookCls =
        cur.classList &&
        Array.from(cur.classList).some(function(c) {
          return /^_[a-zA-Z0-9_-]+$/.test(c) || /^(btn|ico|tab|swatch|plt_|scvr)/i.test(c);
        });
      if (hasHookCls) return cur;
      try {
        const rect = cur.getBoundingClientRect ? cur.getBoundingClientRect() : null;
        if (rect && rect.width > 0 && rect.height > 0 && rect.height <= 120) {
          const style = window.getComputedStyle ? window.getComputedStyle(cur) : null;
          if (style && style.cursor === "pointer") {
            return cur;
          }
          if (cTag === "li" && rect.height <= 90) {
            return cur;
          }
        }
      } catch (e) {}
      cur = cur.parentElement;
      depth++;
    }

    // 3. Table cell fallback when clicking directly on a table cell
    const rawTag = (target.tagName || "").toLowerCase();
    if (rawTag === "td" || rawTag === "th") return target;
    if (rawTag === "span" || rawTag === "strong" || rawTag === "em" || rawTag === "b" || rawTag === "i") {
      const parentCell = target.parentElement && (target.parentElement.tagName === "TD" || target.parentElement.tagName === "TH") ? target.parentElement : null;
      if (parentCell) return parentCell;
    }
    return target;
  }

  // Extract concise HTML snippet of the target element (opening tag + child input/cover/id + text + closing tag)
  function extractTargetHtml(rawEl) {
    const el = resolveInteractiveElement(rawEl);
    if (!el || !el.outerHTML) return "";
    const raw = el.outerHTML
      .replace(/\\s+/g, " ")
      .replace(/\\sstyle="[^"]{60,}"/gi, "")
      .replace(/\\s(?:oldtitle|data-original-title|data-qtip|aria-describedby)="[^"]*"/gi, "")
      .trim();
    if (raw.length <= 420) return raw;
    const openTagMatch = raw.match(/^<[^>]+>/);
    let openTag = "<" + (el.tagName || "el").toLowerCase() + ">";
    if (openTagMatch) {
      if (openTagMatch[0].length <= 360) {
        openTag = openTagMatch[0];
      } else {
        const slicedOpen = openTagMatch[0]
          .slice(0, 360)
          .replace(/\\s+[a-zA-Z0-9_:-]+=["'][^"']*$/, "")
          .replace(/\\s+[a-zA-Z0-9_:-]+=?$/, "");
        openTag = slicedOpen + ">";
      }
    }
    let childMeta = "";
    try {
      const innerSlice = raw.slice(openTag.length);
      const innerInputMatch = innerSlice.match(/<input\\b[^>]*>/i);
      if (innerInputMatch && innerInputMatch[0].length <= 160) {
        childMeta += innerInputMatch[0];
      }
      const innerCoverMatch = innerSlice.match(/<(?:div|span|i)\\b[^>]*class=["'][^"']*\\b(?:scvr\\d+|plt_\\d+|ico_[a-zA-Z0-9_]+|_ai[a-zA-Z0-9_]+)\\b[^"']*["'][^>]*>/i);
      if (innerCoverMatch && innerCoverMatch[0].length <= 120) {
        childMeta += innerCoverMatch[0];
      }
      const innerIdMatch = innerSlice.match(/<(?!input\\b)[a-zA-Z0-9]+\\b[^>]*\\bid=["'][^"']+["'][^>]*>/i);
      if (innerIdMatch && innerIdMatch[0].length <= 140 && !childMeta.includes(innerIdMatch[0])) {
        childMeta += innerIdMatch[0];
      }
    } catch (e) {}
    const txt = getCleanText(el).slice(0, 35);
    return openTag + childMeta + txt + "</" + (el.tagName || "el").toLowerCase() + ">";
  }

  // Filter meaningful CSS classes on an element (ignoring transient hover/active/jQuery/Dynatree/Select2 state classes and numeric-leading classes)
  function getMeaningfulClasses(el, maxCount) {
    if (!el || !el.classList || el.classList.length === 0) return [];
    const filtered = Array.from(el.classList).filter(function(c) {
      return (
        c &&
        /^[a-zA-Z_-][a-zA-Z0-9_-]*$/.test(c) &&
        !/^(active|selected|on|hover|focus|open|opened|closed|collapsed|expanded|disabled|checked|chkbox_on|rdobtn_on|ico_chk_on|ac_over|_punchHandle|_search_option_hide|_blind|_hide|_hidden)$/i.test(c) &&
        !/^(ui-state-|ui-corner-|ui-widget|ui-draggable|ui-droppable|ui-sortable|select2-(focused|active|dropdown-open|container-active|drop-above|highlighted|results-dept-\d+)|dynatree-(focused|active|selected|expanded|has-children|folder|lastsib|partsel|loading|statusnode|exp-|ico-)|fancytree-(focused|active|selected|expanded|has-children|folder|lastsib|partsel|loading|statusnode|exp-|ico-))/i.test(c)
      );
    });
    // Keep semantic component classes (e.g. dynatree-title, user_info, chkbox, sub) and action hook classes ahead of generic layout/button classes (btn, btn_ico, etc.)
    const genericPattern = /^(btn|btn_ico|btn_pri|btn_med|btn_sml|btn_lar|btn_block|btn_tp\\d*|input_txt|frm_txt|frm_select|fl|fr|al|ar|ac|mgl|mgr|mgt|mgb|pdl|pdr)$/i;
    filtered.sort(function(a, b) {
      const aScore = genericPattern.test(a) ? 1 : 0;
      const bScore = genericPattern.test(b) ? 1 : 0;
      return aScore - bScore;
    });
    return filtered.slice(0, maxCount || 3);
  }

  // Return a modal scope prefix matching the actual modal container class/role instead of hardcoding jQuery UI .ui-dialog
  function getModalScopePrefix(modalEl) {
    if (!modalEl || !modalEl.classList) return "";
    if (modalEl.classList.contains("ui-dialog")) return ".ui-dialog:visible ";
    if (modalEl.classList.contains("modal")) return ".modal:visible ";
    if (modalEl.classList.contains("layer_pop")) return ".layer_pop:visible ";
    if (modalEl.getAttribute && modalEl.getAttribute("role") === "dialog") return "[role='dialog']:visible ";
    return "";
  }

  function stripLeadingModalScopePrefix(sel) {
    if (!sel) return "";
    return sel
      .replace(/^\\.ui-dialog:visible\\s+/, "")
      .replace(/^\\.modal:visible\\s+/, "")
      .replace(/^\\.layer_pop:visible\\s+/, "")
      .replace(/^\\[role='dialog'\\]:visible\\s+/, "")
      .trim();
  }

  // Reusable live-DOM evaluator for a single candidate selector against the exact clicked element
  function evaluateCandidateInLiveDom(cand, el, modalEl) {
    if (!cand || !el) return { status: "unverified", matchIdx: -1, visibleCount: 0 };

    function isNodeVisible(node) {
      if (!node || !node.getBoundingClientRect) return false;
      if (node === el) return true;
      const r = node.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      try {
        const st = window.getComputedStyle(node);
        if (st && (st.display === "none" || st.visibility === "hidden" || st.opacity === "0")) return false;
      } catch (e) {}
      return true;
    }

    function matchesTextFilter(node, mode, val) {
      if (!mode) return true;
      const nClean = getCleanText(node);
      const nRaw = ((node.innerText || node.textContent || "") + "").replace(/\\s+/g, " ").trim();
      const nVis = getVisibleDomText(node);
      if (mode === "text-is") {
        return nClean === val || nRaw === val || nVis === val;
      }
      return nClean.indexOf(val) !== -1 || nRaw.indexOf(val) !== -1 || nVis.indexOf(val) !== -1;
    }

    let queryStr = cand.trim();
    let searchRoot = document;
    const stripped = stripLeadingModalScopePrefix(queryStr);
    if (stripped !== queryStr) {
      queryStr = stripped;
      if (modalEl) searchRoot = modalEl;
    }
    if (queryStr.slice(-8) === ":visible") {
      queryStr = queryStr.slice(0, -8).trim();
    }

    // Reject internal :visible or :has(...:has-text/text-is(...)) which querySelectorAll cannot directly evaluate
    const hasUnsupportedPseudo =
      queryStr.indexOf(":visible") !== -1 ||
      /:has\\([^)]*:(?:has-text|text-is)\\(/.test(queryStr);
    if (hasUnsupportedPseudo) {
      return { status: "unverified", matchIdx: -1, visibleCount: 0 };
    }

    // Support compound ancestor text + optional descendant text pseudo:
    // e.g. div.flow_block.flow_node:has-text('접수 검토') div.link_style button.select_code:text-is('없음')
    const dualTextMatch = queryStr.match(
      /^(.+?):(has-text|text-is)\\(['"]([^'"]+)['"]\\)\\s+(.+?)(?::(has-text|text-is)\\(['"]([^'"]+)['"]\\))?$/
    );
    const tailTextMatch = !dualTextMatch
      ? queryStr.match(/^(.*):(has-text|text-is)\\(['"]([^'"]+)['"]\\)$/)
      : null;

    try {
      let visibleNodes = [];
      if (dualTextMatch) {
        const ancCss = dualTextMatch[1].trim() || "*";
        const ancMode = dualTextMatch[2];
        const ancVal = dualTextMatch[3];
        const descCss = dualTextMatch[4].trim();
        const descMode = dualTextMatch[5] || "";
        const descVal = dualTextMatch[6] || "";

        // Ensure ancCss does not itself contain another unsupported Playwright text pseudo
        if (/:(?:has-text|text-is)\\(/.test(ancCss) || /:(?:has-text|text-is)\\(/.test(descCss)) {
          return { status: "unverified", matchIdx: -1, visibleCount: 0 };
        }

        const ancNodes = Array.from(searchRoot.querySelectorAll(ancCss)).filter(function(aNode) {
          return isNodeVisible(aNode) && matchesTextFilter(aNode, ancMode, ancVal);
        });
        for (let ai = 0; ai < ancNodes.length; ai++) {
          const isChildCombinator = descCss.indexOf(">") === 0;
          const descQuery = isChildCombinator ? ":scope " + descCss : descCss;
          const descNodes = Array.from(ancNodes[ai].querySelectorAll(descQuery));
          for (let di = 0; di < descNodes.length; di++) {
            const dn = descNodes[di];
            if (isNodeVisible(dn) && matchesTextFilter(dn, descMode, descVal) && visibleNodes.indexOf(dn) === -1) {
              visibleNodes.push(dn);
            }
          }
        }
      } else {
        const baseCss = tailTextMatch ? (tailTextMatch[1].trim() || "*") : queryStr;
        const textMode = tailTextMatch ? tailTextMatch[2] : "";
        const textVal = tailTextMatch ? tailTextMatch[3] : "";
        if (/:(?:has-text|text-is)\\(/.test(baseCss)) {
          return { status: "unverified", matchIdx: -1, visibleCount: 0 };
        }
        const rawNodes = Array.from(searchRoot.querySelectorAll(baseCss));
        visibleNodes = rawNodes.filter(function(n) {
          return isNodeVisible(n) && matchesTextFilter(n, textMode, textVal);
        });
      }

      const matchIdx = visibleNodes.indexOf(el);
      if (matchIdx === 0 && visibleNodes.length === 1) {
        return { status: "unique", matchIdx: 0, visibleCount: 1 };
      }
      if (matchIdx === 0 && visibleNodes.length > 1) {
        return { status: "first", matchIdx: 0, visibleCount: visibleNodes.length };
      }
      return { status: "mismatch", matchIdx: matchIdx, visibleCount: visibleNodes.length };
    } catch (err) {
      return { status: "unverified", matchIdx: -1, visibleCount: 0 };
    }
  }

  // Build exact DOM structural path from nearest stable #id ancestor (or modal root) down to el.
  // Dynamically climbs beyond depth 6 (up to maxDepth=16) until the selector uniquely matches 1-of-1 in live DOM!
  function buildExactDomPathSelector(el, modalEl, forcePureNth) {
    if (!el || !el.tagName || el === document.body || el === document.documentElement) return "";

    const parts = [];
    let cur = el;
    let depth = 0;
    const maxDepth = 16;
    let anchoredById = false;
    const modalPrefix = getModalScopePrefix(modalEl);

    while (cur && cur !== document.body && cur !== document.documentElement && depth < maxDepth) {
      const curTag = cur.tagName.toLowerCase();
      const curId = cur.getAttribute("id") || "";

      if (isStableId(curId)) {
        parts.unshift(curTag + "#" + curId);
        anchoredById = true;
        break;
      }

      // Stop if we reached the modal root container
      if (modalEl && cur === modalEl) {
        break;
      }

      const clsList = getMeaningfulClasses(cur, 3);
      let step = curTag + (clsList.length > 0 ? "." + clsList.join(".") : "");

      // If element has a numeric class token (e.g., <dd class="1400"> timetable slot), use valid CSS [class~='1400'] attribute selector
      if (cur.classList && cur.classList.length > 0) {
        const numCls = Array.from(cur.classList).find(function(c) {
          return /^[0-9][a-zA-Z0-9_-]*$/.test(c);
        });
        if (numCls) {
          step += "[class~='" + numCls + "']";
        }
      }

      // Check any distinguishing non-ephemeral data-* attribute on cur automatically (without requiring a pre-defined attribute whitelist!)
      const ignoredDataAttrPattern = /^data-(?:toggle|dismiss|backdrop|keyboard|spy|ride|slide|placement|original-title|qtip|tooltip|placeholder|i18n|bind|reactid|v-|unique-id$|start$|full$|end$|time$|date$|message-id$|msg-id$|chat-id$|session-id$|turn-id$)/i;
      if (cur.attributes && cur.attributes.length > 0) {
        for (let i = 0; i < cur.attributes.length; i++) {
          const attr = cur.attributes[i];
          const attrName = attr && attr.name ? attr.name.toLowerCase() : "";
          const attrVal = attr && attr.value ? attr.value.trim() : "";
          if (
            attrName.indexOf("data-") === 0 &&
            !ignoredDataAttrPattern.test(attrName) &&
            attrVal &&
            attrVal.toLowerCase() !== "empty" &&
            !isEphemeralEntityId(attrVal) &&
            attrVal.length <= 35 &&
            !/[0-9a-f]{8}-[0-9a-f]{4}-/i.test(attrVal) &&
            !/['"\\\\=]|\\s{2,}/.test(attrVal)
          ) {
            step += "[" + attrName + "='" + attrVal + "']";
            break;
          }
        }
      }

      // Disambiguate among same-tag siblings
      const parent = cur.parentElement;
      if (parent) {
        const sameTagSiblings = Array.from(parent.children).filter(function(ch) {
          return ch.tagName === cur.tagName;
        });
        const isDynatreeNode = cur.classList && cur.classList.contains("dynatree-node");
        const titleNode = isDynatreeNode
          ? cur.querySelector(".dynatree-title")
          : curTag === "li"
            ? cur.querySelector("strong.tit, .tit, .name")
            : null;
        const nodeTxt = !forcePureNth && titleNode ? getCleanText(titleNode).slice(0, 20).replace(/'/g, "") : "";
        if ((isDynatreeNode || (curTag === "li" && sameTagSiblings.length > 1)) && nodeTxt) {
          step += ":has-text('" + nodeTxt + "')";
        } else if (sameTagSiblings.length > 1) {
          const nth = sameTagSiblings.indexOf(cur) + 1;
          if (nth > 0) {
            step += ":nth-of-type(" + nth + ")";
          }
        }
      }

      parts.unshift(step);
      cur = parent;
      depth++;

      // Early exit once the path built so far uniquely identifies el (1-of-1) in live DOM
      if (depth >= 4 && parts.length >= 2) {
        const prefixCheck = modalEl && cur === modalEl ? modalPrefix : "";
        const candSoFar = prefixCheck + parts.join(" > ") + ":visible";
        const evalRes = evaluateCandidateInLiveDom(candSoFar, el, modalEl);
        if (evalRes.status === "unique") {
          break;
        }
      }
    }

    if (parts.length === 0) return "";
    const prefix = modalEl && !anchoredById ? modalPrefix : "";
    return prefix + parts.join(" > ") + ":visible";
  }

  // Tag-agnostic repeating row/card scoping: finds the nearest repeating ancestor (div/section/article/li/tr/etc. with >=2 same-tag siblings)
  // and scopes the target element by a distinguishing visible row label verified as 1-of-1 in the live DOM!
  function buildRepeatingRowScopedSelectors(el, modalEl, scopePrefix) {
    const verified = [];
    if (!el || !el.parentElement) return verified;

    const leafTag = el.tagName.toLowerCase();
    const leafCls = getMeaningfulClasses(el, 2);
    const leafTagCls = leafTag + (leafCls.length > 0 ? "." + leafCls.join(".") : "");
    const leafText =
      leafTag !== "input" && leafTag !== "textarea" && leafTag !== "select" && !el.isContentEditable
        ? getVisibleDomText(el).replace(/['"\\\\]/g, "").trim()
        : "";
    const leafTextPseudo =
      leafText && leafText.length >= 1 && leafText.length <= 24
        ? (leafText.length <= 4 ? ":text-is('" + leafText + "')" : ":has-text('" + leafText + "')")
        : "";

    function isNodeVis(node) {
      if (!node || !node.getBoundingClientRect) return false;
      const r = node.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      try {
        const st = window.getComputedStyle(node);
        return !st || (st.display !== "none" && st.visibility !== "hidden" && st.opacity !== "0");
      } catch (e) {
        return true;
      }
    }

    function getNonMenuText(container) {
      const chunks = [];
      try {
        const nodes = container.querySelectorAll("*");
        for (let i = 0; i < nodes.length; i++) {
          const n = nodes[i];
          if (n.closest && n.closest(".drop_menu, .dropdown-menu, [role='menu'], [role='listbox']")) continue;
          if (!isNodeVis(n)) continue;
          for (let ci = 0; ci < n.childNodes.length; ci++) {
            const ch = n.childNodes[ci];
            if (ch.nodeType === 3) {
              const tv = (ch.nodeValue || "").replace(/\\s+/g, " ").trim();
              if (tv) chunks.push(tv);
            }
          }
        }
      } catch (e) {}
      return chunks.join(" ");
    }

    function buildRelativePathFromAncestor(anc, target) {
      const segs = [];
      let cur = target;
      let d = 0;
      while (cur && cur !== anc && d < 7) {
        const t = cur.tagName.toLowerCase();
        const c = getMeaningfulClasses(cur, 2);
        let seg = t + (c.length > 0 ? "." + c.join(".") : "");
        const p = cur.parentElement;
        if (p && p !== anc) {
          const sibs = Array.from(p.children).filter(function(ch) { return ch.tagName === cur.tagName; });
          if (sibs.length > 1) {
            const nth = sibs.indexOf(cur) + 1;
            if (nth > 0) seg += ":nth-of-type(" + nth + ")";
          }
        } else if (p === anc) {
          const sibs = Array.from(anc.children).filter(function(ch) { return ch.tagName === cur.tagName; });
          if (sibs.length > 1) {
            const nth = sibs.indexOf(cur) + 1;
            if (nth > 0) seg += ":nth-of-type(" + nth + ")";
          }
        }
        segs.unshift(seg);
        cur = p;
        d++;
      }
      if (cur !== anc) return "";
      return segs.join(" > ");
    }

    const elRect = el.getBoundingClientRect ? el.getBoundingClientRect() : { left: 0, top: 0 };
    let anc = el.parentElement;
    let ancDepth = 0;

    while (anc && anc !== document.body && anc !== document.documentElement && anc !== modalEl && ancDepth < 10) {
      const ancTag = anc.tagName.toLowerCase();
      if (
        ancTag !== "form" &&
        ancTag !== "main" &&
        ancTag !== "table" &&
        ancTag !== "tbody" &&
        !(anc.classList && (anc.classList.contains("drop_menu") || anc.classList.contains("dropdown-menu"))) &&
        !(anc.getAttribute && (anc.getAttribute("role") === "menu" || anc.getAttribute("role") === "listbox"))
      ) {
        const parent = anc.parentElement;
        const ancRect = anc.getBoundingClientRect ? anc.getBoundingClientRect() : { height: 0 };
        if (parent && ancRect.height > 0 && ancRect.height < Math.max((window.innerHeight || 900) * 3, 3000)) {
          const ancCls = getMeaningfulClasses(anc, 2);
          const sameTagSibs = Array.from(parent.children).filter(function(ch) {
            return ch.tagName === anc.tagName && isNodeVis(ch);
          });
          const matchingSibs = ancCls.length > 0
            ? sameTagSibs.filter(function(ch) { return ch.classList && ch.classList.contains(ancCls[0]); })
            : sameTagSibs;
          const repeatingSibs = matchingSibs.length >= 2 ? matchingSibs : sameTagSibs;

          if (repeatingSibs.length >= 2) {
            const sibTexts = repeatingSibs
              .filter(function(s) { return s !== anc; })
              .map(function(s) { return getNonMenuText(s); });

            // Collect short, visible, distinguishing label texts inside this repeating row/card
            const labelScores = [];
            const seenLabels = {};
            const descNodes = anc.querySelectorAll("button, a, th, td, h1, h2, h3, h4, h5, strong, label, span, p, div");
            for (let di = 0; di < Math.min(descNodes.length, 90); di++) {
              const dn = descNodes[di];
              if (dn === el || el.contains(dn) || dn.contains(el)) continue;
              if (dn.closest && dn.closest(".drop_menu, .dropdown-menu, [role='menu'], [role='listbox']")) continue;
              if (!isNodeVis(dn)) continue;
              if (dn.children && dn.children.length > 2) continue;

              const txt = getVisibleDomText(dn).replace(/['"\\\\]/g, "").trim();
              if (!txt || txt.length < 2 || txt.length > 32) continue;
              if (leafText && txt === leafText) continue;
              if (seenLabels[txt]) continue;
              if (/^(?:없음|선택|닫기|확인|취소|추가|삭제|수정|보기|설정|더보기)$/.test(txt)) continue;
              seenLabels[txt] = true;

              const r = dn.getBoundingClientRect();
              const isUniqueAmongSibs = sibTexts.every(function(st) { return st.indexOf(txt) === -1; });
              let score = isUniqueAmongSibs ? 200 : 20;
              if (r.right <= elRect.left + 12) score += 60; // Left-hand row label (very common in tables/cards/lists)
              if (r.bottom <= elRect.top + 8) score += 30;  // Header above the control
              const dTag = dn.tagName.toLowerCase();
              if (dTag === "th" || dTag === "h3" || dTag === "h4" || dTag === "strong" || dTag === "label" || dTag === "button") score += 20;
              labelScores.push({ txt: txt, score: score });
            }

            labelScores.sort(function(a, b) { return b.score - a.score; });

            const ancToken = ancTag + (ancCls.length > 0 ? "." + ancCls.join(".") : "");
            const relPath = buildRelativePathFromAncestor(anc, el);

            if (labelScores.length > 0) {
              const maxTry = Math.min(3, labelScores.length);
              for (let li = 0; li < maxTry; li++) {
                const lbl = labelScores[li].txt;
                const trials = [];
                if (relPath && leafTextPseudo) {
                  trials.push(scopePrefix + ancToken + ":has-text('" + lbl + "') " + relPath + leafTextPseudo + ":visible");
                }
                if (relPath) {
                  trials.push(scopePrefix + ancToken + ":has-text('" + lbl + "') " + relPath + ":visible");
                }
                if (leafTextPseudo) {
                  trials.push(scopePrefix + ancToken + ":has-text('" + lbl + "') " + leafTagCls + leafTextPseudo + ":visible");
                }
                for (let ti = 0; ti < trials.length; ti++) {
                  const res = evaluateCandidateInLiveDom(trials[ti], el, modalEl);
                  if (res.status === "unique" && verified.indexOf(trials[ti]) === -1) {
                    verified.push(trials[ti]);
                  }
                }
              }
              if (verified.length > 0) {
                return verified;
              }
            }

            // Positional sibling fallback when repeating cards/rows share no unique label text
            const allSameTagSibs = Array.from(parent.children).filter(function(ch) {
              return ch.tagName === anc.tagName;
            });
            const ancNth = allSameTagSibs.indexOf(anc) + 1;
            if (ancNth > 0) {
              const parentId = parent.id && /^[a-zA-Z][a-zA-Z0-9_-]*$/.test(parent.id) ? parent.id : "";
              const parentCls = !parentId ? getMeaningfulClasses(parent, 1) : [];
              const parentPrefix = parentId
                ? parent.tagName.toLowerCase() + "#" + parentId + " > "
                : parentCls.length > 0
                  ? parent.tagName.toLowerCase() + "." + parentCls[0] + " > "
                  : "";
              const targetTail = (relPath || leafTagCls) + leafTextPseudo + ":visible";
              const posCand = scopePrefix + parentPrefix + ancToken + ":nth-of-type(" + ancNth + ") " + targetTail;
              const posRes = evaluateCandidateInLiveDom(posCand, el, modalEl);
              if (posRes.status === "unique" && verified.indexOf(posCand) === -1) {
                verified.push(posCand);
                return verified;
              }
            }
          }
        }
      }
      anc = anc.parentElement;
      ancDepth++;
    }

    return verified;
  }

  // Extract HTML attribute-based selector directly from the element's HTML attributes
  function buildExactHtmlAttributeSelector(el, scopePrefix) {
    if (!el || !el.tagName) return [];
    const tag = el.tagName.toLowerCase();
    const results = [];

    // 1. Automatically extract distinguishing data-* attributes on the element itself ordered by specificity tier
    // (Tier 1: human-readable name/subject/role -> Tier 2: unique entity ID -> skip Tier 3 status/type/ROOT flags)
    const ignoredDataAttrPattern = /^data-(?:toggle|dismiss|backdrop|keyboard|spy|ride|slide|placement|original-title|qtip|tooltip|placeholder|i18n|bind|reactid|v-|unique-id$|start$|full$|end$|time$|date$|message-id$|msg-id$|chat-id$|session-id$|turn-id$)/i;
    const tier3SharedAttrPattern = /^data-(?!app-type-se$|app-type-ordr$|search-type$)(?:.*status|.*type|.*mode|.*yn|up-.*|parent-.*|reg-emp-id)$/i;
    const elDistClasses = (tag === "button" || tag === "a" || (tag === "li" && el.classList && el.classList.contains("nt_li"))) ? getMeaningfulClasses(el, 2) : [];
    const elClsQual = elDistClasses.length > 0 ? "." + elDistClasses.join(".") : "";
    const elCleanTxt = getCleanText(el).replace(/['"\\\\]/g, "").trim();
    const tier1Attrs = [];
    const tier2Attrs = [];
    if (el.attributes && el.attributes.length > 0) {
      for (let i = 0; i < el.attributes.length; i++) {
        const attr = el.attributes[i];
        const attrName = attr && attr.name ? attr.name.toLowerCase() : "";
        const attrVal = attr && attr.value ? attr.value.trim() : "";
        if (
          attrName.indexOf("data-") === 0 &&
          !ignoredDataAttrPattern.test(attrName) &&
          !tier3SharedAttrPattern.test(attrName) &&
          attrVal &&
          attrVal.toLowerCase() !== "empty" &&
          attrVal !== "ROOT" &&
          attrVal.length <= 40 &&
          !/[0-9a-f]{8}-[0-9a-f]{4}-/i.test(attrVal) &&
          !/['"\\\\=]|\\s{2,}/.test(attrVal)
        ) {
          const isTier1 = /^data-(?:testid|test|cy|.*name|subject|title|menu-id|tab|search-type|app-type-se|app-type-ordr)$/i.test(attrName);
          const needsMenuTxt =
            /^data-(?:menu-id|menu-name)$/i.test(attrName) &&
            elCleanTxt.length >= 2 &&
            elCleanTxt.length <= 25 &&
            attrVal !== elCleanTxt;
          const txtSuffix = needsMenuTxt ? ":has-text('" + elCleanTxt + "')" : "";
          const useCls = elClsQual && !/^data-(?:menu-id|menu-name|tab|search-type|app-type-se|app-type-ordr)$/i.test(attrName);
          const bucket = isTier1 ? tier1Attrs : tier2Attrs;
          if (useCls) {
            bucket.push(scopePrefix + tag + elClsQual + "[" + attrName + "='" + attrVal + "']" + txtSuffix + ":visible");
          }
          bucket.push(scopePrefix + tag + "[" + attrName + "='" + attrVal + "']" + txtSuffix + ":visible");
        }
      }
      for (let t1 = 0; t1 < tier1Attrs.length; t1++) results.push(tier1Attrs[t1]);
    }

    // 1.2 If clicking an action <button> inside a list item (<li> or <tr>) that has an item title/name, add item-scoped candidate BEFORE Tier-2 IDs
    if (tag === "button" && elClsQual && el.closest) {
      const parentItem = el.closest("li, tr");
      if (
        parentItem &&
        !parentItem.classList.contains("dynatree-node") &&
        !(parentItem.parentElement && /drop_menu|dropdown|context/i.test(parentItem.parentElement.className || ""))
      ) {
        const itemTitNode = parentItem.querySelector(
          ".sub strong, .tit strong, strong.tit, .sub a, .tit a, td.sub a, td.al a, .subject a, a._atcl, a._doc, a._work, a._mail, a.page_item, .el a, [data-book-name], [data-subject], [data-title]"
        );
        let itemTit = itemTitNode
          ? (itemTitNode.getAttribute("data-book-name") ||
              itemTitNode.getAttribute("data-subject") ||
              itemTitNode.getAttribute("data-title") ||
              getCleanText(itemTitNode))
          : "";
        itemTit = (itemTit || "").replace(/['"\\\\]/g, "").trim();
        if (itemTit && itemTit.length >= 2 && itemTit.length <= 35 && itemTit !== elCleanTxt) {
          const itemTag = parentItem.tagName.toLowerCase();
          results.push(scopePrefix + itemTag + ":has-text('" + itemTit + "') " + tag + elClsQual + ":visible");
        }
      }
    }

    for (let t2 = 0; t2 < tier2Attrs.length; t2++) results.push(tier2Attrs[t2]);

    // 1.5 Check underscore-prefixed JS action/hook classes ONLY on <button> or <input> (e.g. _eapSearchUIsearchBtn, _confirmBtn, _draftBtn)
    // Never emit bare underscore classes on <a>, <li>, <tr>, <div> (like _punchHandle on tree nodes or _doc on document rows) or multi-instance action buttons (_appendBtn, _writeBtn, _lineSelect, _search)!
    let ancestorIdEl = null;
    let ancestorIdPrefix = "";
    let p = el.parentElement;
    let d = 0;
    while (p && p !== document.body && d < 5) {
      const pid = p.getAttribute && p.getAttribute("id");
      if (pid && isStableId(pid) && !/^(body|wrap|layout|content|container|main)$/i.test(pid)) {
        ancestorIdEl = p;
        ancestorIdPrefix = p.tagName.toLowerCase() + "#" + pid + " ";
        break;
      }
      p = p.parentElement;
      d++;
    }
    const modalRoot = el.closest && el.closest(".ui-dialog, .modal, .layer_pop, [role='dialog']");

    if ((tag === "button" || tag === "input") && el.classList && el.classList.length > 0) {
      for (let i = 0; i < el.classList.length; i++) {
        const cls = el.classList[i];
        if (
          cls &&
          /^_[a-zA-Z0-9_-]*(?:btn|button|search|srch|confirm|save|draft|send|write|ok|cancel|close|text|word)[a-zA-Z0-9_-]*$/i.test(cls) &&
          !/^_(?:search_option|search|blind|hide|hidden|punchHandle|appendBtn|writeBtn|lineSelect|addBtn|delBtn|selectBtn|setProcess|write)$/i.test(cls)
        ) {
          if (ancestorIdEl && ancestorIdPrefix) {
            try {
              const matchesInAncestor = ancestorIdEl.querySelectorAll(tag + "." + cls);
              if (matchesInAncestor.length === 1 && matchesInAncestor[0] === el) {
                results.push(getModalScopePrefix(modalRoot) + ancestorIdPrefix + tag + "." + cls + ":visible");
              }
            } catch (e) {}
          }
          try {
            const checkScope = modalRoot || document;
            const matchesInScope = checkScope.querySelectorAll(tag + "." + cls);
            if (matchesInScope.length === 1 && matchesInScope[0] === el) {
              results.push(scopePrefix + tag + "." + cls + ":visible");
            }
          } catch (e) {}
        }
      }
    }

    // 1.6 If <label>, <a>, <button>, or <li> has no stable id of its own, inspect child elements for distinguishing data-*, unique _hook/scvr/plt_ classes, or primary .name/.tit text
    if ((!el.id || !isStableId(el.id)) && (tag === "a" || tag === "button" || tag === "label" || tag === "li") && el.querySelectorAll) {
      try {
        const children = el.querySelectorAll("*");
        const checkScope = modalRoot || document;
        const maxChildren = Math.min(children.length, 12);
        for (let ci = 0; ci < maxChildren; ci++) {
          const ch = children[ci];
          if (ch.attributes && ch.attributes.length > 0) {
            for (let ai = 0; ai < ch.attributes.length; ai++) {
              const cAttr = ch.attributes[ai];
              const cName = cAttr && cAttr.name ? cAttr.name.toLowerCase() : "";
              const cVal = cAttr && cAttr.value ? cAttr.value.trim() : "";
              if (
                cName.indexOf("data-") === 0 &&
                !ignoredDataAttrPattern.test(cName) &&
                !tier3SharedAttrPattern.test(cName) &&
                cVal &&
                cVal.toLowerCase() !== "empty" &&
                cVal !== "ROOT" &&
                cVal.length <= 40 &&
                !/['"\\\\=]|\\s{2,}/.test(cVal)
              ) {
                results.push(scopePrefix + tag + ":has([" + cName + "='" + cVal + "']):visible");
              }
            }
          }
          if (ch.classList && ch.classList.length > 0) {
            for (let cli = 0; cli < ch.classList.length; cli++) {
              const cCls = ch.classList[cli];
              if (
                cCls &&
                /^(?:scvr\\d+|plt_\\d+|_[a-zA-Z0-9_-]{3,})$/.test(cCls) &&
                !/^_(?:search_option|search|blind|hide|hidden|punchHandle|appendBtn|writeBtn|lineSelect|addBtn|delBtn|selectBtn|setProcess|write|toolTip)$/i.test(cCls)
              ) {
                if (ancestorIdEl && ancestorIdPrefix) {
                  try {
                    const mAnc = ancestorIdEl.querySelectorAll(tag + ":has(." + cCls + ")");
                    if (mAnc.length === 1 && mAnc[0] === el) {
                      results.push(getModalScopePrefix(modalRoot) + ancestorIdPrefix + tag + ":has(." + cCls + "):visible");
                    }
                  } catch (e) {}
                }
                try {
                  const mScope = checkScope.querySelectorAll(tag + ":has(." + cCls + ")");
                  if (mScope.length === 1 && mScope[0] === el) {
                    results.push(scopePrefix + tag + ":has(." + cCls + "):visible");
                  }
                } catch (e) {}
              }
            }
          }
        }
        const primaryNameNode = el.querySelector(".name, .tit, .subj, strong.tit");
        if (primaryNameNode) {
          const pTxt = getCleanText(primaryNameNode).replace(/['"\\\\]/g, "").trim();
          const fullTxt = getCleanText(el).replace(/['"\\\\]/g, "").trim();
          if (pTxt && pTxt.length >= 2 && pTxt.length <= 25) {
            const rowCls = elClsQual || "";
            if (ancestorIdEl && ancestorIdPrefix) {
              results.push(getModalScopePrefix(modalRoot) + ancestorIdPrefix + tag + rowCls + ":has-text('" + pTxt + "'):visible");
            }
            results.push(scopePrefix + tag + rowCls + ":has-text('" + pTxt + "'):visible");
          }
        }
      } catch (e) {}
    }

    // 2. Check name / title / onclick / value attributes
    const nameAttr = el.getAttribute("name") || "";
    const valueAttr = el.getAttribute("value") || "";
    const typeAttr = (el.getAttribute("type") || "").toLowerCase();
    const isRadioOrCheckbox = tag === "input" && (typeAttr === "radio" || typeAttr === "checkbox");
    if (nameAttr && !/['"\\\\]/.test(nameAttr)) {
      if (isRadioOrCheckbox) {
        if (valueAttr && valueAttr.length <= 35 && !/['"\\\\]/.test(valueAttr) && !/^(on|true|false|y|n|1|0)$/i.test(valueAttr)) {
          results.push(scopePrefix + tag + "[name='" + nameAttr + "'][value='" + valueAttr + "']:visible");
        }
      } else {
        results.push(scopePrefix + tag + "[name='" + nameAttr + "']:visible");
      }
    }

    const titleAttr = (el.getAttribute("title") || "").trim();
    const meaningfulBtnClasses = getMeaningfulClasses(el, 2);
    const primaryBtnCls = meaningfulBtnClasses.length > 0 ? meaningfulBtnClasses[0] : "";
    if (
      titleAttr &&
      titleAttr.length >= 2 &&
      titleAttr.length <= 30 &&
      !/['"\\\\]/.test(titleAttr) &&
      !/^(선택|체크)$/i.test(titleAttr) &&
      !(el.classList && el.classList.contains("dynatree-title")) &&
      tag !== "input"
    ) {
      if (primaryBtnCls) {
        results.push(scopePrefix + tag + "." + primaryBtnCls + "[title='" + titleAttr + "']:visible");
      }
      results.push(scopePrefix + tag + "[title='" + titleAttr + "']:visible");
    }

    const ariaLabelAttr = (el.getAttribute("aria-label") || "").trim();
    if (
      ariaLabelAttr &&
      ariaLabelAttr.length >= 2 &&
      ariaLabelAttr.length <= 35 &&
      !/['"\\\\]/.test(ariaLabelAttr) &&
      !/^(선택|체크)$/i.test(ariaLabelAttr)
    ) {
      if (primaryBtnCls) {
        results.push(scopePrefix + tag + "." + primaryBtnCls + "[aria-label='" + ariaLabelAttr + "']:visible");
      }
      results.push(scopePrefix + tag + "[aria-label='" + ariaLabelAttr + "']:visible");
    }

    const onclickAttr = (el.getAttribute("onclick") || "").trim();
    if (onclickAttr) {
      const scrMatch = onclickAttr.match(/(\\/ekp\\/(?:scr|view)\\/[a-zA-Z0-9_\\/?=&.-]+)/i);
      if (scrMatch && scrMatch[1]) {
        results.push(scopePrefix + tag + "[onclick*='" + scrMatch[1] + "']:visible");
      } else if (
        onclickAttr.length <= 45 &&
        !/['"\\\\]/.test(onclickAttr) &&
        !/^(javascript:|return\\s+(false|true)|void\\s*\\(0\\)|if\\s*\\(|for\\s*\\(|while\\s*\\(|switch\\s*\\()/i.test(onclickAttr) &&
        onclickAttr.indexOf("checkedEditMode") === -1
      ) {
        const fnToken = onclickAttr.split(";")[0].trim().slice(0, 28);
        results.push(scopePrefix + tag + "[onclick*='" + fnToken + "']:visible");
      }
    }

    if (primaryBtnCls && /^btn_(?:logout|login|srch|rfsh|setup|admin|write|save|confirm|close)$/i.test(primaryBtnCls)) {
      results.push(scopePrefix + tag + "." + primaryBtnCls + ":visible");
    }

    if (
      valueAttr &&
      valueAttr.length <= 20 &&
      !/['"\\\\]/.test(valueAttr) &&
      !/^(on|true|false|y|n|1|0)$/i.test(valueAttr) &&
      (tag === "button" || typeAttr === "button" || typeAttr === "submit" || typeAttr === "radio" || typeAttr === "checkbox")
    ) {
      results.push(scopePrefix + tag + "[value='" + valueAttr + "']:visible");
    }

    return results;
  }

  // Verify candidate selectors against the live browser DOM at capture time so any selector whose .first()
  // would match a different visible element is discarded, and 1-of-1 unique matches are ranked first!
  function verifyAndRankCandidatesInLiveDom(candidates, el, modalEl) {
    if (!candidates || !el) return candidates;
    const uniqueMatches = [];
    const unverifiedSpecific = [];
    const firstMatches = [];

    for (let i = 0; i < candidates.length; i++) {
      const cand = candidates[i];
      if (!cand) continue;
      const res = evaluateCandidateInLiveDom(cand, el, modalEl);
      if (res.status === "unique") {
        uniqueMatches.push(cand);
      } else if (res.status === "first") {
        firstMatches.push(cand);
      } else if (res.status === "unverified") {
        unverifiedSpecific.push(cand);
      }
      // If status === "mismatch", discard! Because Playwright's .first() would click visibleNodes[0] !== el!
    }

    const combined = uniqueMatches.concat(unverifiedSpecific).concat(firstMatches);
    if (combined.length > 0) {
      return combined;
    }

    // Never revive discarded wrong candidates! Synthesize a full pure-DOM 1-of-1 path instead.
    const fullUniquePath = buildExactDomPathSelector(el, modalEl, true);
    if (fullUniquePath) {
      const checkFull = evaluateCandidateInLiveDom(fullUniquePath, el, modalEl);
      if (checkFull.status === "unique") {
        return [fullUniquePath];
      }
    }
    return fullUniquePath ? [fullUniquePath] : candidates;
  }

  // Build a rock-solid Playwright selector for an element prioritizing actual HTML attributes & DOM structural path
  function buildRobustSelector(rawEl) {
    const el = resolveInteractiveElement(rawEl);
    if (!el || !el.tagName) return "";

    const tag = el.tagName.toLowerCase();
    const id = el.getAttribute("id") || "";
    const name = el.getAttribute("name") || "";
    const placeholder = el.getAttribute("placeholder") || el.getAttribute("data-placeholder") || "";
    const hasDataPlaceholder = Boolean(!el.getAttribute("placeholder") && el.getAttribute("data-placeholder"));
    const title = el.getAttribute("title") || "";
    const typeAttr = el.getAttribute("type") || "";
    const text = (el.classList && el.classList.contains("dynatree-title"))
      ? getCleanText(el)
      : getVisibleDomText(el);

    const modalEl = el.closest(".ui-dialog, .modal, .layer_pop, [role='dialog']");
    const scopePrefix = getModalScopePrefix(modalEl);

    const candidates = [];

    // 0. Synap Rich Text Editor Canvas (.se-contents)
    if (el.classList && el.classList.contains("se-contents")) {
      return scopePrefix + "div.se-contents:visible, " + scopePrefix + "[role='textbox'].se-contents:visible";
    }

    // 1. Stable HTML ID (Highest priority)
    if (isStableId(id)) {
      candidates.push(scopePrefix + tag + "#" + id + ":visible");
      if (!modalEl) {
        candidates.push("#" + id + ":visible");
      }
    }

    // 1.5 Universal Child/For Fingerprinting: If <label>, <a>, or <button> lacks its own id, inspect [for], child [id], child <input>, and child distinguishing classes (scvr*, plt_*, ico_*)
    if ((tag === "label" || tag === "a" || tag === "button") && !id && el.querySelector) {
      const baseCls =
        tag === "label"
          ? el.classList && el.classList.contains("chkbox")
            ? "label.chkbox"
            : el.classList && el.classList.contains("rdobtn")
              ? "label.rdobtn"
              : "label"
          : tag;
      if (tag === "label") {
        const forAttr = (el.getAttribute("for") || "").replace(/'/g, "").trim();
        if (forAttr && isStableId(forAttr)) {
          candidates.push(scopePrefix + "label[for='" + forAttr + "']:visible");
        }
      }
      const childWithId = el.querySelector("[id]");
      const childId = childWithId ? childWithId.getAttribute("id") || "" : "";
      if (childId && isStableId(childId)) {
        candidates.push(scopePrefix + baseCls + ":has(#" + childId + "):visible");
      }
      const childInput = el.querySelector("input");
      const childName = childInput ? (childInput.getAttribute("name") || "").replace(/'/g, "").trim() : "";
      const childVal = childInput ? (childInput.getAttribute("value") || "").replace(/'/g, "").trim() : "";
      const isEphemeralChildVal = /^[0-9]{8,}$|^(?:ATCL|DOC|WKS|BRD|EML|NOT|SCD|TSK|WBB|WBP)[0-9a-zA-Z]{8,}$/i.test(childVal);
      if (
        tag === "label" &&
        !text &&
        (!childId || !isStableId(childId)) &&
        (!childVal || /^(on|true|false)$/i.test(childVal) || isEphemeralChildVal) &&
        (el.classList.contains("chkbox") || el.classList.contains("rdobtn"))
      ) {
        const rowAnc = el.closest("tr, li");
        if (rowAnc && rowAnc.querySelectorAll && rowAnc.querySelectorAll(baseCls).length === 1) {
          const rTag = rowAnc.tagName.toLowerCase();
          const subjNode = rowAnc.querySelector("td.sub, td.al a, a._atcl, .sub a, .tit, .subject, a");
          const rawRowSubj = getCleanText(subjNode || rowAnc).slice(0, 24).replace(/'/g, "").trim();
          if (rawRowSubj && rawRowSubj.length >= 2) {
            candidates.push(scopePrefix + rTag + ":has-text('" + rawRowSubj + "') " + baseCls + ":visible");
          }
        }
      }
      if (childVal && childVal.length <= 35 && !/^(on|true|false|y|n|1|0)$/i.test(childVal)) {
        if (childName) {
          candidates.push(
            scopePrefix +
              baseCls +
              ":has(input[name='" +
              childName +
              "'][value='" +
              childVal +
              "']):visible"
          );
        }
        candidates.push(scopePrefix + baseCls + ":has(input[value='" + childVal + "']):visible");
      }
      const childDataEl = el.querySelector("[data-search-type], [data-chat-room-id], [data-task-subject], [data-emp-id], [data-trgt-id], [data-res-id], [data-dept-id]");
      if (childDataEl && childDataEl.getAttribute) {
        const cAttrs = ["data-search-type", "data-chat-room-id", "data-task-subject", "data-emp-id", "data-trgt-id", "data-res-id", "data-dept-id"];
        for (let ci = 0; ci < cAttrs.length; ci++) {
          const cVal = (childDataEl.getAttribute(cAttrs[ci]) || "").replace(/'/g, "").trim();
          if (cVal && cVal.toLowerCase() !== "empty" && cVal.length <= 35) {
            candidates.unshift(scopePrefix + baseCls + ":has([" + cAttrs[ci] + "='" + cVal + "']):visible");
            break;
          }
        }
      }
      const childDistinguishingEl = el.querySelector("[class*='scvr'], [class*='plt_'], [class*='_ai']");
      if (childDistinguishingEl && childDistinguishingEl.classList) {
        const distCls = Array.from(childDistinguishingEl.classList).find(function(c) {
          return /^(?:scvr\d+|plt_\d+|_ai[a-zA-Z0-9_]+)$/i.test(c);
        });
        if (distCls) {
          candidates.push(scopePrefix + baseCls + ":has(." + distCls + "):visible");
        }
      }
    }

    // 2. Exact HTML Attributes (data-*, unique button/input hook classes, name, title, value, onclick)
    const htmlAttrSelectors = buildExactHtmlAttributeSelector(el, scopePrefix);
    for (let i = 0; i < htmlAttrSelectors.length; i++) {
      candidates.push(htmlAttrSelectors[i]);
    }

    // 2.5 If an ancestor within 4 levels has a distinguishing data-trgt-id / data-res-id / data-emp-id (e.g. approval line box [data-trgt-id='M438014134'] label.chkbox),
    // prepend the ancestor-scoped selector so it never hits the wrong row/card!
    const goodClasses = getMeaningfulClasses(el, 3);
    {
      let anc = el.parentElement;
      let ancD = 0;
      const ancAttrs = ["data-trgt-id", "data-res-id", "data-emp-id", "data-dept-id", "data-work-id"];
      while (anc && anc !== document.body && ancD < 4) {
        let matchedAnc = false;
        for (let ai = 0; ai < ancAttrs.length; ai++) {
          const aName = ancAttrs[ai];
          const aVal = anc.getAttribute && anc.getAttribute(aName);
          if (aVal && aVal.toLowerCase() !== "empty" && aVal.length <= 35 && !/['"\\\\]/.test(aVal)) {
            const clsPart = goodClasses.length > 0 ? "." + goodClasses.join(".") : "";
            candidates.push(scopePrefix + "[" + aName + "='" + aVal + "'] " + tag + clsPart + ":visible");
            matchedAnc = true;
            break;
          }
        }
        if (matchedAnc) break;
        anc = anc.parentElement;
        ancD++;
      }
    }

    // 3. Tree node (.dynatree-title): prioritize :text-is('...') and :has-text('...'), and always scope [title='...'] with :has-text('...')
    // because in Naonsoft org trees, user nodes share their parent department's title attribute (e.g. title="유니슨 그룹>유니슨>테스트 부서")!
    if (el.classList && el.classList.contains("dynatree-title") && text) {
      const safeText = text.replace(/'/g, "").trim();
      const safeTitle = title ? title.replace(/'/g, "").trim() : "";
      if (safeText) {
        candidates.push(scopePrefix + ".dynatree-title:text-is('" + safeText + "'):visible");
        candidates.push(scopePrefix + ".dynatree-title:has-text('" + safeText + "'):visible");
      }
      if (safeTitle && safeText) {
        candidates.push(scopePrefix + tag + ".dynatree-title[title='" + safeTitle + "']:has-text('" + safeText + "'):visible");
      } else if (safeTitle) {
        candidates.push(scopePrefix + tag + ".dynatree-title[title='" + safeTitle + "']:visible");
      }
    }

    // 4. Scoped Class + Identifying Text vs Exact DOM Path
    const trEl = el.closest ? el.closest("tr") : null;
    const thEl = trEl ? trEl.querySelector("th") : null;
    const rowThText = thEl ? getCleanText(thEl).replace(/^\\*\\s*/, "").slice(0, 15).replace(/'/g, "").trim() : "";
    const rowScopePrefix = rowThText ? scopePrefix + "tr:has(th:has-text('" + rowThText + "')) " : scopePrefix;
    const domPathSel = buildExactDomPathSelector(el, modalEl);

    // Check if parent has a numeric slot class (e.g., <dd class="1400"><a class="unuse"> in resource timetable)
    const parentEl = el.parentElement;
    const parentNumCls =
      parentEl && parentEl.classList
        ? Array.from(parentEl.classList).find(function(c) {
            return /^[0-9][a-zA-Z0-9_-]*$/.test(c);
          })
        : null;
    if (parentEl && parentNumCls) {
      const pTag = parentEl.tagName.toLowerCase();
      const clsSuffix = goodClasses.length > 0 ? "." + goodClasses.join(".") : "";
      candidates.push(scopePrefix + pTag + "[class~='" + parentNumCls + "'] > " + tag + clsSuffix + ":visible");
    }

    // Find nearest stable #id container ancestor (within 5 levels) to scope repeated buttons like '검색'
    let nearestIdContainerPrefix = "";
    let nearestIdContainerEl = null;
    {
      let anc = el.parentElement;
      let ancDepth = 0;
      while (anc && anc !== document.body && ancDepth < 5) {
        const ancId = anc.getAttribute && anc.getAttribute("id");
        if (ancId && isStableId(ancId) && !/^(body|wrap|layout|content|container|main)$/i.test(ancId)) {
          nearestIdContainerPrefix = scopePrefix + anc.tagName.toLowerCase() + "#" + ancId + " ";
          nearestIdContainerEl = anc;
          break;
        }
        anc = anc.parentElement;
        ancDepth++;
      }
    }

    // Check if multiple visible elements in the current scope (or even within nearestIdContainerEl, such as 28 radio items in ul#wikiBookReg_imgList) share the exact same text
    let isDuplicateTextInScope = false;
    let isDuplicateTextInContainer = false;
    let isDuplicateTextInRow = false;
    if (text && tag !== "input" && tag !== "textarea" && tag !== "select" && !el.isContentEditable) {
      try {
        const searchRoot = modalEl || document;
        const sameTagEls = Array.from(searchRoot.querySelectorAll(tag));
        let sameTextCount = 0;
        for (let i = 0; i < sameTagEls.length; i++) {
          if (getCleanText(sameTagEls[i]) === text) {
            sameTextCount++;
            if (sameTextCount > 1) {
              isDuplicateTextInScope = true;
              break;
            }
          }
        }
        if (nearestIdContainerEl) {
          const containerTagEls = Array.from(nearestIdContainerEl.querySelectorAll(tag));
          let containerSameCount = 0;
          for (let j = 0; j < containerTagEls.length; j++) {
            if (getCleanText(containerTagEls[j]) === text) {
              containerSameCount++;
              if (containerSameCount > 1) {
                isDuplicateTextInContainer = true;
                break;
              }
            }
          }
        } else {
          isDuplicateTextInContainer = isDuplicateTextInScope;
        }
        if (trEl) {
          const rowTagEls = Array.from(trEl.querySelectorAll(tag));
          let rowSameCount = 0;
          for (let k = 0; k < rowTagEls.length; k++) {
            if (getCleanText(rowTagEls[k]) === text) {
              rowSameCount++;
              if (rowSameCount > 1) {
                isDuplicateTextInRow = true;
                break;
              }
            }
          }
        }
      } catch (err) {}
    }

    if (!id || !isStableId(id)) {
      const repeatingRowCands = buildRepeatingRowScopedSelectors(el, modalEl, scopePrefix);
      for (let rci = 0; rci < repeatingRowCands.length; rci++) {
        if (!candidates.includes(repeatingRowCands[rci])) {
          candidates.push(repeatingRowCands[rci]);
        }
      }
    }

    if (isDuplicateTextInScope && domPathSel && !rowThText) {
      candidates.push(domPathSel);
    }

    // ContentEditable element specific selectors (placed AFTER id/data-* and WITHOUT :has-text of typed content!)
    if (el.isContentEditable && tag !== "input" && tag !== "textarea") {
      if (placeholder) {
        const phAttr = hasDataPlaceholder ? "data-placeholder" : "placeholder";
        candidates.push(
          scopePrefix + tag + "[contenteditable='true'][" + phAttr + "*='" + placeholder.slice(0, 15).replace(/'/g, "") + "']:visible"
        );
      }
      if (goodClasses.length > 0) {
        const cls = goodClasses.join(".");
        if (nearestIdContainerPrefix) {
          candidates.push(nearestIdContainerPrefix + tag + "." + cls + "[contenteditable='true']:visible");
        }
        candidates.push(scopePrefix + tag + "." + cls + "[contenteditable='true']:visible");
      }
    }

    if (goodClasses.length > 0 && text && text.length >= 2 && tag !== "input" && tag !== "textarea" && tag !== "select" && !el.isContentEditable) {
      const cls = goodClasses.join(".");
      const safeText = text.slice(0, 28).replace(/'/g, "").trim();
      const strippedDateText = safeText.replace(/\\s+\\d{4}[-.]\\d{2}[-.]\\d{2}(?:\\s+.*)?$/, "").trim();
      const primaryToken = safeText.split(/\\s+/)[0];
      if (!isDuplicateTextInContainer && strippedDateText && strippedDateText.length >= 2 && strippedDateText !== safeText) {
        if (nearestIdContainerPrefix) {
          candidates.push(nearestIdContainerPrefix + tag + "." + cls + ":has-text('" + strippedDateText + "'):visible");
        }
        if (!isDuplicateTextInScope) {
          candidates.push(scopePrefix + tag + "." + cls + ":has-text('" + strippedDateText + "'):visible");
        }
      }
      if (rowThText && !isDuplicateTextInRow) {
        candidates.push(rowScopePrefix + tag + "." + cls + ":has-text('" + safeText + "'):visible");
      }
      if (nearestIdContainerPrefix && !isDuplicateTextInContainer) {
        candidates.push(nearestIdContainerPrefix + tag + "." + cls + ":has-text('" + safeText + "'):visible");
        if (el.children && el.children.length > 0 && primaryToken && primaryToken.length >= 2 && primaryToken !== safeText) {
          candidates.push(nearestIdContainerPrefix + tag + "." + cls + ":has-text('" + primaryToken + "'):visible");
        }
      }
      if ((!isDuplicateTextInScope || (nearestIdContainerPrefix && !isDuplicateTextInContainer)) && !isDuplicateTextInContainer) {
        candidates.push(scopePrefix + tag + "." + cls + ":has-text('" + safeText + "'):visible");
        if (el.children && el.children.length > 0 && primaryToken && primaryToken.length >= 2 && primaryToken !== safeText) {
          candidates.push(scopePrefix + tag + "." + cls + ":has-text('" + primaryToken + "'):visible");
        }
      }
    }

    // 5. Exact DOM Hierarchy Path from Nearest #id Ancestor
    if (domPathSel && !candidates.includes(domPathSel)) {
      candidates.push(domPathSel);
    }

    // 6. Tree Node Checkboxes & Expanders
    if (
      el.classList &&
      (el.classList.contains("dynatree-checkbox") ||
        el.classList.contains("dynatree-expander") ||
        el.classList.contains("fancytree-checkbox"))
    ) {
      const nodeEl = el.closest(".dynatree-node, .fancytree-node, li");
      const titleEl = nodeEl ? nodeEl.querySelector(".dynatree-title, .fancytree-title, a") : null;
      const nodeText = titleEl ? getCleanText(titleEl).slice(0, 22).replace(/'/g, "") : "";
      const targetCls = el.classList.contains("dynatree-expander")
        ? "span.dynatree-expander"
        : "span.dynatree-checkbox";
      if (nodeText) {
        candidates.unshift(scopePrefix + ".dynatree-node:has-text('" + nodeText + "') " + targetCls + ":visible");
        candidates.push(scopePrefix + "li:has-text('" + nodeText + "') " + targetCls + ":visible");
      }
    }

    // 7. Input / Textarea specific attributes
    if (tag === "input" || tag === "textarea" || tag === "select") {
      if (typeAttr === "checkbox" || typeAttr === "radio") {
        const row = el.closest("tr, li, label, .chk_div");
        const rowText = row ? getCleanText(row).slice(0, 20).replace(/'/g, "") : "";
        if (rowText && !isDuplicateTextInContainer) {
          candidates.unshift(scopePrefix + "tr:has-text('" + rowText + "') input[type='" + typeAttr + "']:visible");
          candidates.unshift(scopePrefix + "li:has-text('" + rowText + "') input[type='" + typeAttr + "']:visible");
        }
      } else if (name) {
        candidates.push(scopePrefix + tag + "[name='" + name + "']:visible");
      }
      if (placeholder) candidates.push(scopePrefix + tag + "[placeholder*='" + placeholder.slice(0, 15).replace(/'/g, "") + "']:visible");
      if (title && typeAttr !== "checkbox" && typeAttr !== "radio") {
        candidates.push(scopePrefix + tag + "[title*='" + title.slice(0, 15).replace(/'/g, "") + "']:visible");
      }
    }

    // 8. Scoped Class + Text Fallback (only after DOM path and HTML attributes)
    let listCtxPrefix = "";
    let isDuplicateTextInListCtx = isDuplicateTextInContainer;
    if (parentEl && parentEl !== document.body) {
      let ctxEl = parentEl;
      let pClasses = getMeaningfulClasses(ctxEl, 2);
      if (pClasses.length === 0 && ctxEl.parentElement && ctxEl.parentElement !== document.body) {
        ctxEl = ctxEl.parentElement;
        pClasses = getMeaningfulClasses(ctxEl, 2);
      }
      if (pClasses.length > 0 && ctxEl !== modalEl) {
        listCtxPrefix = ctxEl.tagName.toLowerCase() + "." + pClasses.join(".") + " ";
        // Check uniqueness against the ENTIRE searchRoot (modalEl or document), NOT just ctxEl!
        // Repeated sibling wrappers like div.combobox contain 1 button each but duplicate across rows.
        try {
          const globalSearchRoot = modalEl || document;
          const globalCtxMatches = Array.from(globalSearchRoot.querySelectorAll(listCtxPrefix + tag));
          let globalVisCount = 0;
          for (let m = 0; m < globalCtxMatches.length; m++) {
            const gn = globalCtxMatches[m];
            const gr = gn.getBoundingClientRect ? gn.getBoundingClientRect() : { width: 0, height: 0 };
            if (gr.width <= 0 || gr.height <= 0) continue;
            if (!text || getCleanText(gn) === text) {
              globalVisCount++;
            }
          }
          isDuplicateTextInListCtx = globalVisCount > 1;
        } catch (err) {
          isDuplicateTextInListCtx = true;
        }
      }
    }
    if (goodClasses.length > 0 && !el.isContentEditable) {
      const cls = goodClasses.join(".");
      if (text && text.length <= 20 && tag !== "input" && tag !== "textarea") {
        const safeText = text.replace(/'/g, "");
        const textPseudo = safeText.length <= 2 ? ":text-is('" + safeText + "')" : ":has-text('" + safeText + "')";
        if (listCtxPrefix && !isDuplicateTextInListCtx) {
          candidates.unshift(scopePrefix + listCtxPrefix + tag + "." + cls + textPseudo + ":visible");
        }
        if (rowThText && !isDuplicateTextInRow) {
          candidates.push(rowScopePrefix + tag + "." + cls + textPseudo + ":visible");
        }
        if (!isDuplicateTextInContainer) {
          candidates.push(scopePrefix + tag + "." + cls + textPseudo + ":visible");
        }
      }
      if (rowThText && !isDuplicateTextInRow && !isDuplicateTextInContainer) {
        candidates.push(rowScopePrefix + tag + "." + cls + ":visible");
      }
      if (listCtxPrefix && !isDuplicateTextInListCtx) {
        candidates.push(scopePrefix + listCtxPrefix + tag + "." + cls + ":visible");
      }
      const isListItemChild = Boolean(el.closest && el.closest("li, tr"));
      if (!isListItemChild || !text || !isDuplicateTextInContainer) {
        candidates.push(scopePrefix + tag + "." + cls + ":visible");
      }
    } else if (text && text.length >= 1 && text.length <= 25 && tag !== "input" && tag !== "textarea" && !el.isContentEditable) {
      const safeText = text.replace(/'/g, "");
      const textPseudo = safeText.length <= 2 ? ":text-is('" + safeText + "')" : ":has-text('" + safeText + "')";
      if (listCtxPrefix && !isDuplicateTextInListCtx) {
        candidates.unshift(scopePrefix + listCtxPrefix + tag + textPseudo + ":visible");
      }
      if (rowThText && !isDuplicateTextInRow) {
        candidates.push(rowScopePrefix + tag + textPseudo + ":visible");
      }
      if (!isDuplicateTextInScope) {
        candidates.push(scopePrefix + tag + textPseudo + ":visible");
      }
    }

    if (el.isContentEditable && tag !== "input" && tag !== "textarea") {
      candidates.push(scopePrefix + tag + "[contenteditable='true']:visible");
    }

    if (candidates.length === 0) {
      if (title) {
        candidates.push(scopePrefix + tag + "[title*='" + title.slice(0, 15).replace(/'/g, "") + "']:visible");
      } else {
        candidates.push(scopePrefix + tag + ":visible");
      }
    }

    // Deduplicate, verify against live DOM so non-first matches are discarded and 1-of-1 matches come first, and take top 4
    const deduped = Array.from(new Set(candidates));
    const verified = verifyAndRankCandidatesInLiveDom(deduped, el, modalEl);
    return verified.slice(0, 4).join(", ");
  }

  function buildHumanLabel(rawEl) {
    const el = resolveInteractiveElement(rawEl);
    if (!el || !el.tagName) return "요소";
    const tag = el.tagName.toLowerCase();
    const modalEl = el.closest(".ui-dialog, .modal, .layer_pop, [role='dialog']");
    let modalTitle = "";
    if (modalEl) {
      const titleNode = modalEl.querySelector(".ui-dialog-title, .tit, h3, h4");
      if (titleNode) modalTitle = getCleanText(titleNode).slice(0, 15);
    }
    const trEl = el.closest ? el.closest("tr") : null;
    const thEl = trEl ? trEl.querySelector("th") : null;
    const rowThText = thEl ? getCleanText(thEl).replace(/^\\*\\s*/, "").slice(0, 14).trim() : "";
    const prefix = modalTitle
      ? "[" + modalTitle + " 팝업] "
      : modalEl
      ? "[팝업] "
      : rowThText && (tag === "button" || tag === "input" || tag === "select" || tag === "label")
      ? "[" + rowThText + "] "
      : "";

    const text = getCleanText(el);
    const placeholder = el.getAttribute("placeholder") || el.getAttribute("data-placeholder") || "";
    const title = el.getAttribute("title") || "";
    const id = el.getAttribute("id") || "";

    if (el.classList && (el.classList.contains("dynatree-checkbox") || el.classList.contains("fancytree-checkbox"))) {
      const nodeEl = el.closest(".dynatree-node, .fancytree-node, li");
      const titleEl = nodeEl ? nodeEl.querySelector(".dynatree-title, .fancytree-title, a") : null;
      const nodeText = titleEl ? getCleanText(titleEl).slice(0, 20) : "";
      return prefix + (nodeText ? "트리 '" + nodeText + "' 체크박스" : "트리 체크박스");
    }

    if (el.classList && el.classList.contains("se-contents")) {
      return prefix + "'에디터 본문' 입력 영역";
    }
    if (el.isContentEditable && tag !== "input" && tag !== "textarea") {
      if (placeholder || /subject|title/i.test(id) || (el.classList && el.classList.contains("title"))) {
        return prefix + "'" + (placeholder || title || "제목") + "' 입력창";
      }
      return prefix + "'에디터 본문' 입력 영역";
    }

    if (tag === "label" && !text && el.classList && (el.classList.contains("chkbox") || el.classList.contains("rdobtn"))) {
      const rowAnc = el.closest("tr, li");
      const subjNode = rowAnc ? rowAnc.querySelector("td.sub, td.al a, a._atcl, .sub a, .tit, .subject, a") : null;
      const rowTxt = getCleanText(subjNode || rowAnc).slice(0, 22).trim();
      if (rowTxt) {
        return prefix + "'" + rowTxt + "' 체크박스";
      }
    }

    if (tag === "input" || tag === "textarea") {
      const typeAttr = (el.getAttribute("type") || "text").toLowerCase();
      if (typeAttr === "checkbox" || typeAttr === "radio") {
        const container = el.closest("li, tr, label");
        const containerTxt = container ? getCleanText(container).slice(0, 20) : "";
        return prefix + (containerTxt ? "'" + containerTxt + "' 체크박스" : "체크박스");
      }
      if (typeAttr === "file") {
        const fileBtnName = title || placeholder || "파일 선택";
        return prefix + "'" + fileBtnName + "' 버튼";
      }
      const fieldName = placeholder || title || id || "입력란";
      return prefix + "'" + fieldName + "' 입력창";
    }

    if (el.classList && el.classList.contains("dynatree-title")) {
      return prefix + "트리 '" + (text || id) + "' 항목";
    }

    if (text) {
      const isBtnLike =
        tag === "button" ||
        (el.classList && (el.classList.contains("btn") || el.classList.contains("fileinput-button")));
      return prefix + "'" + text.slice(0, 22) + "' " + (tag === "a" ? "메뉴/링크" : isBtnLike ? "버튼" : "요소");
    }
    if (title) {
      return prefix + "'" + title.slice(0, 22) + "' 버튼";
    }
    if (id) {
      return prefix + "#" + id + " (" + tag + ")";
    }
    return prefix + tag + " 요소";
  }

  function normalizeEditorLine(raw) {
    return String(raw || "")
      .replace(/\\u200B/g, "")
      .replace(/\\u00a0/g, " ")
      .replace(/\\r?\\n/g, "");
  }

  function getEditorParagraphNodes(editorEl) {
    if (!editorEl || !editorEl.querySelectorAll) return [];
    const paras = Array.from(editorEl.querySelectorAll("p.se-text-paragraph, p"));
    if (paras.length > 0) return paras;
    const blocks = Array.from(editorEl.children || []).filter(function(ch) {
      return ch && ch.tagName && /^(DIV|LI|H[1-6]|BLOCKQUOTE)$/i.test(ch.tagName);
    });
    return blocks;
  }

  function getEditorParagraphs(editorEl) {
    const nodes = getEditorParagraphNodes(editorEl);
    const hasLooseDirectText =
      editorEl &&
      editorEl.childNodes &&
      Array.from(editorEl.childNodes).some(function(ch) {
        return (
          ch &&
          (ch.nodeType === 3 || (ch.tagName && ch.tagName.toLowerCase() === "span")) &&
          String(ch.textContent || "").replace(/\\u200B/g, "").trim().length > 0
        );
      });
    if (nodes.length > 0 && !hasLooseDirectText) {
      return nodes.map(function(p) {
        return normalizeEditorLine(p.innerText !== undefined ? p.innerText : p.textContent);
      });
    }
    const raw = String(editorEl.innerText !== undefined ? editorEl.innerText : editorEl.textContent || "")
      .replace(/\\u200B/g, "")
      .replace(/\\u00a0/g, " ")
      .replace(/\\r\\n/g, "\\n")
      .replace(/^[ \\t\\r\\n]+|[ \\t\\r\\n]+$/g, "");
    return raw ? raw.split("\\n") : [""];
  }

  function getClickedParagraphIndex(editorEl, rawTarget, clientY) {
    const nodes = getEditorParagraphNodes(editorEl);
    if (nodes.length === 0) return 0;
    if (rawTarget && rawTarget.closest) {
      const pNode = rawTarget.closest("p.se-text-paragraph, p");
      if (pNode) {
        const idx = nodes.indexOf(pNode);
        if (idx !== -1) return idx;
      }
    }
    if (typeof clientY === "number" && clientY > 0) {
      for (let i = 0; i < nodes.length; i++) {
        const r = nodes[i].getBoundingClientRect ? nodes[i].getBoundingClientRect() : null;
        if (r && clientY >= r.top - 4 && clientY <= r.bottom + 4) {
          return i;
        }
      }
      const lastRect = nodes[nodes.length - 1].getBoundingClientRect
        ? nodes[nodes.length - 1].getBoundingClientRect()
        : null;
      if (lastRect && clientY > lastRect.bottom) {
        return nodes.length - 1;
      }
    }
    return 0;
  }

  function computeEditorTypedDelta(baseParas, finalParas, clickedParaIdx) {
    if (!Array.isArray(finalParas) || finalParas.length === 0) {
      return null;
    }
    const hasBaseContent =
      Array.isArray(baseParas) &&
      baseParas.some(function(line) {
        return String(line || "").trim().length > 0;
      });
    if (!hasBaseContent) {
      const fullTxt = finalParas
        .map(function(s) { return String(s || "").trimEnd(); })
        .join("\\n")
        .replace(/^[ \\t\\r\\n]+|[ \\t\\r\\n]+$/g, "");
      return {
        text: fullTxt,
        editorParaIndex: typeof clickedParaIdx === "number" ? clickedParaIdx : 0,
        editorInsertNewline: false,
        noChange: fullTxt.length === 0
      };
    }

    const I = baseParas.map(function(s) { return String(s || ""); });
    const F = finalParas.map(function(s) { return String(s || ""); });

    let prefixLen = 0;
    while (
      prefixLen < I.length &&
      prefixLen < F.length &&
      I[prefixLen].trimEnd() === F[prefixLen].trimEnd()
    ) {
      prefixLen++;
    }

    let suffixLen = 0;
    while (
      suffixLen < I.length - prefixLen &&
      suffixLen < F.length - prefixLen &&
      I[I.length - 1 - suffixLen].trimEnd() === F[F.length - 1 - suffixLen].trimEnd()
    ) {
      suffixLen++;
    }

    const oldSlice = I.slice(prefixLen, I.length - suffixLen);
    const newSlice = F.slice(prefixLen, F.length - suffixLen);

    if (oldSlice.length === 0 && newSlice.length === 0) {
      return { text: "", editorParaIndex: clickedParaIdx || 0, editorInsertNewline: false, noChange: true };
    }

    // Case 1: Pure insertion of new paragraph line(s) (e.g. pressed Enter at end of I[prefixLen - 1] and typed new line)
    if (oldSlice.length === 0 && newSlice.length > 0) {
      const insertedText = newSlice
        .map(function(s) { return s.trimEnd(); })
        .join("\\n")
        .replace(/^[ \\t\\r\\n]+|[ \\t\\r\\n]+$/g, "");
      if (prefixLen > 0) {
        return {
          text: insertedText,
          editorParaIndex: prefixLen - 1,
          editorInsertNewline: true,
          noChange: insertedText.length === 0
        };
      }
      return {
        text: insertedText,
        editorParaIndex: 0,
        editorInsertNewline: false,
        noChange: insertedText.length === 0
      };
    }

    // Case 2: Modified existing paragraph(s)
    if (oldSlice.length > 0 && newSlice.length > 0) {
      const oldFirst = oldSlice[0];
      const newFirst = newSlice[0];

      // 2a. Typed into an existing blank line
      if (oldFirst.trim() === "") {
        const typedTxt = newSlice
          .map(function(s) { return s.trimEnd(); })
          .join("\\n")
          .replace(/^[ \\t\\r\\n]+|[ \\t\\r\\n]+$/g, "");
        return {
          text: typedTxt,
          editorParaIndex: prefixLen,
          editorInsertNewline: false,
          noChange: typedTxt.length === 0
        };
      }

      // 2b. Appended to the end of an existing non-empty line (e.g. "- " -> "- 결함 내용", or "■ 교육 요청 내용 작성" -> "■ 교육 요청 내용 작성...")
      const oldTrimEnd = oldFirst.trimEnd();
      if (newFirst.indexOf(oldFirst) === 0 || (oldTrimEnd.length > 0 && newFirst.indexOf(oldTrimEnd) === 0)) {
        const matchPrefix = newFirst.indexOf(oldFirst) === 0 ? oldFirst : oldTrimEnd;
        let firstRemainder = newFirst.slice(matchPrefix.length);
        if (matchPrefix !== oldFirst && firstRemainder.charAt(0) === " ") {
          firstRemainder = firstRemainder.slice(1);
        }
        const restLines = newSlice.slice(1).map(function(s) { return s.trimEnd(); });
        if (firstRemainder.trim() === "" && restLines.length > 0) {
          const restTxt = restLines.join("\\n").replace(/^[ \\t\\r\\n]+|[ \\t\\r\\n]+$/g, "");
          return {
            text: restTxt,
            editorParaIndex: prefixLen,
            editorInsertNewline: true,
            noChange: restTxt.length === 0
          };
        }
        const combinedLines = [firstRemainder.trimEnd()]
          .concat(restLines)
          .join("\\n")
          .replace(/^[ \\t\\r\\n]+|[ \\t\\r\\n]+$/g, "");
        return {
          text: combinedLines,
          editorParaIndex: prefixLen,
          editorInsertNewline: false,
          noChange: combinedLines.length === 0
        };
      }
    }

    const fallbackTxt = newSlice
      .map(function(s) { return s.trimEnd(); })
      .join("\\n")
      .replace(/^[ \\t\\r\\n]+|[ \\t\\r\\n]+$/g, "");
    return {
      text: fallbackTxt,
      editorParaIndex: prefixLen,
      editorInsertNewline: false,
      noChange: fallbackTxt.length === 0
    };
  }

  function readEditableValue(t, rawTarget, isDeletion) {
    if (!t) return "";
    const tag = (t.tagName || "").toLowerCase();
    const isSeEditor = Boolean(t.classList && t.classList.contains("se-contents"));
    if (isSeEditor) {
      const seParas = t.querySelectorAll ? Array.from(t.querySelectorAll("p.se-text-paragraph, p")) : [];
      const seTxt =
        seParas.length > 0
          ? seParas
              .map(function(p) {
                return normalizeEditorLine(p.innerText || p.textContent || "").trim();
              })
              .join("\\n")
              .replace(/^[ \\t\\r\\n]+|[ \\t\\r\\n]+$/g, "")
          : normalizeEditorLine(t.innerText || t.textContent || "")
              .replace(/^[ \\t\\r\\n]+|[ \\t\\r\\n]+$/g, "");
      if (isDeletion || seTxt) return seTxt;
      const imeTxt = rawTarget && rawTarget.value !== undefined ? String(rawTarget.value).trim() : "";
      return imeTxt;
    }
    if (tag === "input") {
      return String(t.value !== undefined ? t.value : "").trim();
    }
    if (tag === "textarea") {
      return String(t.value !== undefined ? t.value : "")
        .replace(/\\u200B/g, "")
        .replace(/\\r\\n/g, "\\n")
        .replace(/^[ \\t\\r\\n]+|[ \\t\\r\\n]+$/g, "");
    }
    // Rich text contenteditable (.ProseMirror, CKEditor, etc.): if structured with <p> blocks, join <p> lines with a single newline per Enter
    const paras = t.querySelectorAll ? Array.from(t.querySelectorAll("p")) : [];
    if (paras.length > 0) {
      return paras
        .map(function(p) {
          return normalizeEditorLine(p.innerText || p.textContent || "").trim();
        })
        .join("\\n")
        .replace(/^[ \\t\\r\\n]+|[ \\t\\r\\n]+$/g, "");
    }
    const rawStr = t.value !== undefined ? String(t.value) : String(t.innerText || t.textContent || "");
    return rawStr.replace(/\\u200B/g, "").replace(/\\r\\n/g, "\\n").replace(/^[ \\t\\r\\n]+|[ \\t\\r\\n]+$/g, "");
  }

  // Universally detect hidden/micro IME proxy inputs (WebHWP #ImeWrapper_Elm, canvas editors, etc.)
  function isHiddenImeProxyInput(el) {
    if (!el || !el.tagName) return false;
    const tag = (el.tagName || "").toLowerCase();
    if (tag !== "input" && tag !== "textarea") return false;
    const cls = (el.className && typeof el.className === "string" ? el.className : "").toLowerCase();
    const id = (el.id || "").toLowerCase();
    if (cls.includes("se-ime") || /imewrapper|ime[_-]?input|ime[_-]?proxy|texteventtarget/.test(id + " " + cls)) {
      return true;
    }
    try {
      const r = el.getBoundingClientRect();
      const cs = window.getComputedStyle(el);
      if (cs.opacity === "0" || r.width <= 6 || r.height <= 6 || r.right < 0 || r.bottom < 0) {
        return true;
      }
    } catch (e) {}
    return false;
  }

  // Universally detect compact single-line/prompt contenteditable inputs vs full-page rich document editors
  function isPromptOrSingleLineEditable(el) {
    if (!el || !el.tagName) return false;
    if (isHiddenImeProxyInput(el)) return false;
    if ((el.tagName || "").toLowerCase() === "textarea") return false;
    const cls = el.classList;
    if (
      cls &&
      (cls.contains("se-contents") ||
        cls.contains("ProseMirror") ||
        cls.contains("bn-editor") ||
        cls.contains("note-editable") ||
        cls.contains("ck-editor__editable"))
    ) {
      return false;
    }
    if (el.getAttribute && (el.getAttribute("data-placeholder") || el.getAttribute("placeholder"))) return true;
    try {
      const r = el.getBoundingClientRect();
      if (r && r.height > 0 && r.height <= 120) return true;
    } catch (e) {}
    return false;
  }

  function flushPendingType(exceptEl) {
    if (!lastTypedElement) return;
    if (exceptEl && lastTypedElement === exceptEl) return;
    if (pendingTextareaEnter && pendingTextareaEnter.el === lastTypedElement) {
      const pSnap = pendingTextareaEnter;
      const wasCleared = !pSnap.el.isConnected || String(pSnap.el.value || "").trim() === "";
      if (wasCleared && pSnap.preVal && pSnap.preVal.trim()) {
        lastTypedValue = pSnap.preVal;
        lastTypedPressEnter = true;
      }
      cancelPendingTextareaEnter();
    }
    const el = lastTypedElement;
    const tag = (el.tagName || "input").toLowerCase();
    const wasProxy = lastTypedIsProxy;
    let rawVal = wasProxy ? (proxyCommittedBuffer + proxyComposingText) : (lastTypedValue || "");
    const normalizedRaw = rawVal.replace(/\\r\\n/g, "\\n");
    const hadTrailingNewline = wasProxy && /\\n$/.test(normalizedRaw);
    let val =
      tag === "input" && !wasProxy
        ? rawVal.trim()
        : normalizedRaw.replace(/^[ \\t\\r\\n]+|[ \\t\\r\\n]+$/g, "");
    const hadDeletion = lastTypedHadDeletion;
    const hadPressEnter = lastTypedPressEnter || hadTrailingNewline;
    const wasInputMode = lastTypedInputMode;
    lastTypedElement = null;
    lastTypedValue = "";
    lastTypedHadDeletion = false;
    lastTypedPressEnter = false;
    lastTypedIsProxy = false;
    lastTypedInputMode = "";
    lastObservedDomValue = "";
    proxyCommittedBuffer = "";
    proxyComposingText = "";
    isProxyComposing = false;
    proxySelectAllPending = false;
    lastProxyKeydownDeleteAt = 0;

    const isSeEditor = Boolean(el.classList && el.classList.contains("se-contents"));
    const isPromptEditable = isPromptOrSingleLineEditable(el);
    const isRichEditor = Boolean(
      !isPromptEditable && (isSeEditor || el.isContentEditable || (tag === "body" && !isTopWindow))
    );
    let editorParaIndex = undefined;
    let editorInsertNewline = undefined;
    let cursorOffset = undefined;

    if (isRichEditor) {
      const finalParas = getEditorParagraphs(el);
      const baseParas =
        lastEditorBaselineElement === el && Array.isArray(lastEditorBaselineParas)
          ? lastEditorBaselineParas
          : null;
      const diff = computeEditorTypedDelta(baseParas, finalParas, lastEditorClickedParaIndex);
      if (diff) {
        if (diff.noChange && !hadDeletion && !hadPressEnter && !val) {
          lastEditorBaselineParas = finalParas;
          lastEditorBaselineElement = el;
          return;
        }
        // Only overwrite val with diff.text if diff.text is non-empty OR user explicitly pressed Backspace/Delete!
        if (diff.text || (hadDeletion && !val)) {
          val = diff.text;
        }
        editorParaIndex = diff.editorParaIndex;
        editorInsertNewline = diff.editorInsertNewline || undefined;
      }
      if (lastEditorBaselineElement === el && lastEditorClickOffset) {
        cursorOffset = lastEditorClickOffset;
      }
      lastEditorBaselineParas = finalParas;
      lastEditorBaselineElement = el;
    }

    if (!val && !hadDeletion && !hadPressEnter) return;
    if (
      el === lastFlushedElement &&
      val === lastFlushedValue &&
      !hadPressEnter &&
      !hadDeletion &&
      Date.now() - lastFlushedTime < 15000
    ) {
      return;
    }
    lastFlushedElement = el;
    lastFlushedValue = val;
    lastFlushedTime = Date.now();

    const selector = buildRobustSelector(el);
    const label = buildHumanLabel(el);
    const targetHtml = extractTargetHtml(el);
    const iframe = getCurrentIframeSelector();
    const inModal = Boolean(el.closest && el.closest(".ui-dialog, .modal, .layer_pop"));

    const isPasswordField = Boolean(
      tag === "input" &&
        (String(el.type || "").toLowerCase() === "password" ||
          /password/i.test(String((el.getAttribute && el.getAttribute("autocomplete")) || "")))
    );

    try {
      const topDoc = window.top.document;
      const hudStep = topDoc.getElementById("__sd_hud_last_step");
      if (hudStep) {
        const previewVal = val ? (isPasswordField ? "'••••••••'" : ("'" + val.replace(/\\n/g, "↵").slice(0, 20) + "'")) : "내용 지우기(⌫ 백스페이스)";
        hudStep.textContent = "최근 감지: ⌨️ " + label + " ➔ " + previewVal + (hadPressEnter ? " + ⏎엔터" : "");
      }
    } catch (err) {}

    if (typeof window.__screenDemoRecordAction === "function") {
      window.__screenDemoRecordAction({
        kind: "type",
        selector: selector || "input:visible, textarea:visible",
        targetHtml,
        iframe,
        tagName: tag,
        label,
        text: val,
        isPassword: isPasswordField || undefined,
        inputMode: wasInputMode === "paste" ? "paste" : undefined,
        pressEnter: hadPressEnter || undefined,
        editorParaIndex,
        editorInsertNewline,
        cursorOffset,
        pageUrl: location.href,
        inModal
      });
    }
  }

  try {
    if (window.top) {
      window.top.__sdFlushCallbacks = window.top.__sdFlushCallbacks || [];
      window.top.__sdFlushCallbacks.push(flushPendingType);
    }
  } catch (e) {}

  function flushAllFrames(exceptEl) {
    flushPendingType(exceptEl);
    try {
      if (window.top && Array.isArray(window.top.__sdFlushCallbacks)) {
        for (let i = 0; i < window.top.__sdFlushCallbacks.length; i++) {
          try {
            window.top.__sdFlushCallbacks[i](exceptEl);
          } catch (err) {}
        }
      }
    } catch (e) {}
  }

  // Create Eyedropper Hover Overlay & Top HUD on DOMContentLoaded
  function setupVisualOverlays() {
    if (!document.body) return;

    // 1. Eyedropper highlight box (in every frame)
    let box = document.getElementById("__sd_eyedropper_box");
    if (!box) {
      box = document.createElement("div");
      box.id = "__sd_eyedropper_box";
      box.style.cssText = [
        "position: fixed",
        "pointer-events: none",
        "z-index: 2147483645",
        "border: 2px solid #06b6d4",
        "background: rgba(6, 182, 212, 0.12)",
        "border-radius: 5px",
        "box-shadow: 0 0 0 1px rgba(15,23,42,0.5), 0 0 12px rgba(6, 182, 212, 0.45)",
        "transition: all 0.05s ease-out",
        "display: none"
      ].join(";");
      document.body.appendChild(box);
    }

    let badge = document.getElementById("__sd_eyedropper_badge");
    if (!badge) {
      badge = document.createElement("div");
      badge.id = "__sd_eyedropper_badge";
      badge.style.cssText = [
        "position: fixed",
        "pointer-events: none",
        "z-index: 2147483646",
        "background: #0f172a",
        "color: #38bdf8",
        "border: 1px solid #06b6d4",
        "padding: 3px 8px",
        "border-radius: 4px",
        "font-family: Pretendard, -apple-system, sans-serif",
        "font-size: 11px",
        "font-weight: 600",
        "white-space: nowrap",
        "box-shadow: 0 4px 12px rgba(0,0,0,0.4)",
        "display: none"
      ].join(";");
      document.body.appendChild(badge);
    }

    // 2. Top-window Floating Recorder HUD Bar
    if (isTopWindow && !document.getElementById("__sd_recorder_hud")) {
      let resolvedIsPopupWindow =
        Boolean(window.__sdKnownIsPopup) ||
        Boolean(window.opener && window.opener !== window) ||
        /[?&]newWindowYn=Y|Popup/i.test(location.href);

      const hud = document.createElement("div");
      hud.id = "__sd_recorder_hud";
      hud.style.cssText = [
        "position: fixed",
        "bottom: 16px",
        "right: 16px",
        "z-index: 2147483647",
        "background: rgba(15, 23, 42, 0.88)",
        "backdrop-filter: blur(8px)",
        "border: 1.5px solid #06b6d4",
        "border-radius: 12px",
        "padding: 8px 12px",
        "color: #f8fafc",
        "font-family: Pretendard, -apple-system, BlinkMacSystemFont, sans-serif",
        "box-shadow: 0 10px 28px rgba(0, 0, 0, 0.45)",
        "display: flex",
        "align-items: center",
        "gap: 10px",
        "user-select: none",
        "pointer-events: none",
        "transition: top 0.18s ease, bottom 0.18s ease, left 0.18s ease, right 0.18s ease, opacity 0.15s ease"
      ].join(";");

      const getHudThemeForPopup = (isPop) => ({
        bg: isPop ? "linear-gradient(135deg, #3b82f6, #2563eb)" : "linear-gradient(135deg, #10b981, #059669)",
        shadow: isPop ? "0 4px 12px rgba(59,130,246,0.35)" : "0 4px 12px rgba(16,185,129,0.35)",
        label: isPop ? "🪟 팝업 닫기 (부모 창에서 시범 계속)" : "✅ 시범 완료 (AI 시나리오 변환)",
        modeText: isPop ? "🪟 팝업 동작 감지 중 (하단 투과됨)" : "💧 스포이드 감지 중 (텍스트 영역 클릭 투과)"
      });

      const initTheme = getHudThemeForPopup(resolvedIsPopupWindow);

      // Status text area has pointer-events:none so any button behind the text can be clicked directly through it!
      // Interactive controls container has pointer-events:auto + position cycle [⇅] + minimize [➖] + drag support.
      hud.innerHTML = \`
        <div id="__sd_hud_status_wrap" style="display:flex; align-items:center; gap:8px; pointer-events:none;">
          <span style="width:9px; height:9px; border-radius:50%; background:#ef4444; display:inline-block; box-shadow:0 0 10px #ef4444;"></span>
          <div>
            <div id="__sd_hud_mode_title" style="font-size:11px; font-weight:700; color:#38bdf8;">\${initTheme.modeText}</div>
            <div id="__sd_hud_last_step" style="font-size:11px; color:#cbd5e1; max-width:230px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">
              원하는 버튼 클릭·타이핑·드래그를 진행하세요
            </div>
          </div>
        </div>
        <div id="__sd_hud_ctrl_wrap" style="display:flex; align-items:center; gap:6px; pointer-events:auto;">
          <button id="__sd_btn_undo" type="button" title="방금 잘못 클릭·입력한 마지막 동작 1개를 즉시 취소합니다" style="background:rgba(245,158,11,0.18); color:#fde68a; border:1px solid rgba(245,158,11,0.45); border-radius:6px; padding:6px 8px; font-size:11px; font-weight:700; cursor:pointer; line-height:1; white-space:nowrap;">
            ↩️ 취소
          </button>
          <button id="__sd_btn_move" type="button" title="HUD 위치 이동 (클릭 시 모서리 전환 / 드래그하여 자유 이동)" style="background:rgba(51,65,85,0.9); color:#e2e8f0; border:1px solid #475569; border-radius:6px; padding:6px 8px; font-size:11px; font-weight:700; cursor:grab; line-height:1;">
            ⇅ 위치
          </button>
          <button id="__sd_btn_min" type="button" title="상태창 접기/펼치기" style="background:rgba(51,65,85,0.9); color:#e2e8f0; border:1px solid #475569; border-radius:6px; padding:6px 7px; font-size:11px; font-weight:700; cursor:pointer; line-height:1;">
            ➖
          </button>
          <button id="__sd_btn_finish" type="button" style="background:\${initTheme.bg}; color:#fff; border:none; border-radius:8px; padding:7px 12px; font-size:12px; font-weight:700; cursor:pointer; box-shadow:\${initTheme.shadow}; white-space:nowrap;">
            \${initTheme.label}
          </button>
        </div>
      \`;

      document.body.appendChild(hud);

      const applyPopupHudMode = (isPop) => {
        resolvedIsPopupWindow = Boolean(isPop);
        window.__sdKnownIsPopup = resolvedIsPopupWindow;
        const theme = getHudThemeForPopup(resolvedIsPopupWindow);
        const modeTitleEl = document.getElementById("__sd_hud_mode_title");
        const finBtnEl = document.getElementById("__sd_btn_finish");
        if (modeTitleEl) modeTitleEl.textContent = theme.modeText;
        if (finBtnEl && !finBtnEl.disabled) {
          finBtnEl.style.background = theme.bg;
          finBtnEl.style.boxShadow = theme.shadow;
          finBtnEl.textContent = theme.label;
        }
      };

      if (typeof window.__screenDemoIsChildPopupPage === "function") {
        window.__screenDemoIsChildPopupPage().then(function(isChild) {
          if (isChild) applyPopupHudMode(true);
        }).catch(function() {});
      }

      const dockPresets = [
        { top: "auto", bottom: "16px", left: "auto", right: "16px", transform: "none" },
        { top: "12px", bottom: "auto", left: "50%", right: "auto", transform: "translateX(-50%)" },
        { top: "auto", bottom: "16px", left: "16px", right: "auto", transform: "none" },
        { top: "56px", bottom: "auto", left: "auto", right: "16px", transform: "none" }
      ];
      window.__sdHudDockIdx = typeof window.__sdHudDockIdx === "number" ? window.__sdHudDockIdx : 0;
      window.__sdHudManualDragged = Boolean(window.__sdHudManualDragged);

      function applyHudDock(idx) {
        const p = dockPresets[idx % dockPresets.length];
        hud.style.top = p.top;
        hud.style.bottom = p.bottom;
        hud.style.left = p.left;
        hud.style.right = p.right;
        hud.style.transform = p.transform;
      }
      applyHudDock(window.__sdHudDockIdx);

      const undoBtn = document.getElementById("__sd_btn_undo");
      if (undoBtn) {
        undoBtn.addEventListener("click", function(e) {
          e.preventDefault();
          e.stopPropagation();
          if (typeof window.__screenDemoUndoLastEvent === "function") {
            window.__screenDemoUndoLastEvent().catch(function() {});
          }
        }, true);
      }

      const moveBtn = document.getElementById("__sd_btn_move");
      if (moveBtn) {
        let isDraggingHud = false;
        let dragMoved = false;
        let startX = 0;
        let startY = 0;
        let origLeft = 0;
        let origTop = 0;

        moveBtn.addEventListener("mousedown", function(e) {
          if (e.button !== 0) return;
          e.preventDefault();
          e.stopPropagation();
          isDraggingHud = true;
          dragMoved = false;
          startX = e.clientX;
          startY = e.clientY;
          const r = hud.getBoundingClientRect();
          origLeft = r.left;
          origTop = r.top;
          moveBtn.style.cursor = "grabbing";
        }, true);

        window.addEventListener("mousemove", function(e) {
          if (!isDraggingHud) return;
          const dx = e.clientX - startX;
          const dy = e.clientY - startY;
          if (Math.hypot(dx, dy) > 5) {
            dragMoved = true;
            window.__sdHudManualDragged = true;
            hud.style.transition = "none";
            hud.style.bottom = "auto";
            hud.style.right = "auto";
            hud.style.transform = "none";
            hud.style.left = Math.max(8, Math.min(window.innerWidth - hud.offsetWidth - 8, origLeft + dx)) + "px";
            hud.style.top = Math.max(8, Math.min(window.innerHeight - hud.offsetHeight - 8, origTop + dy)) + "px";
          }
        }, true);

        window.addEventListener("mouseup", function() {
          if (!isDraggingHud) return;
          isDraggingHud = false;
          moveBtn.style.cursor = "grab";
          hud.style.transition = "top 0.18s ease, bottom 0.18s ease, left 0.18s ease, right 0.18s ease, opacity 0.15s ease";
        }, true);

        moveBtn.addEventListener("click", function(e) {
          e.preventDefault();
          e.stopPropagation();
          if (dragMoved) {
            dragMoved = false;
            return;
          }
          window.__sdHudManualDragged = false;
          window.__sdHudDockIdx = (window.__sdHudDockIdx + 1) % dockPresets.length;
          applyHudDock(window.__sdHudDockIdx);
        }, true);
      }

      const minBtn = document.getElementById("__sd_btn_min");
      const statusWrap = document.getElementById("__sd_hud_status_wrap");
      if (minBtn && statusWrap) {
        minBtn.addEventListener("click", function(e) {
          e.preventDefault();
          e.stopPropagation();
          const isHidden = statusWrap.style.display === "none";
          statusWrap.style.display = isHidden ? "flex" : "none";
          minBtn.textContent = isHidden ? "➖" : "➕";
        }, true);
      }

      const finishBtn = document.getElementById("__sd_btn_finish");
      if (finishBtn) {
        finishBtn.addEventListener("click", async function(e) {
          e.preventDefault();
          e.stopPropagation();
          flushAllFrames();
          let isPopNow = Boolean(window.__sdKnownIsPopup || resolvedIsPopupWindow);
          if (!isPopNow && typeof window.__screenDemoIsChildPopupPage === "function") {
            try {
              isPopNow = Boolean(await Promise.race([
                window.__screenDemoIsChildPopupPage(),
                new Promise(function(r) { setTimeout(function() { r(false); }, 400); })
              ]));
              if (isPopNow) applyPopupHudMode(true);
            } catch (err) {}
          }
          finishBtn.textContent = isPopNow ? "⏳ 팝업 닫는 중..." : "⏳ 시나리오 변환 중...";
          finishBtn.disabled = true;

          const failsafeTimer = setTimeout(function() {
            if (isPopNow) {
              try { window.close(); } catch (err) {}
            }
            if (!window.closed) {
              finishBtn.disabled = false;
              const t = getHudThemeForPopup(isPopNow);
              finishBtn.textContent = t.label;
            }
          }, 3500);

          if (typeof window.__screenDemoFinishSession === "function") {
            try {
              await window.__screenDemoFinishSession(isPopNow ? "close_popup" : "finish");
              clearTimeout(failsafeTimer);
            } catch (err) {
              clearTimeout(failsafeTimer);
              if (isPopNow) {
                try { window.close(); } catch (e2) {}
              }
              finishBtn.disabled = false;
              const t = getHudThemeForPopup(isPopNow);
              finishBtn.textContent = t.label;
            }
          } else {
            clearTimeout(failsafeTimer);
            if (isPopNow) {
              try { window.close(); } catch (err) {}
            }
            finishBtn.disabled = false;
            const t = getHudThemeForPopup(isPopNow);
            finishBtn.textContent = t.label;
          }
        }, true);
      }
    }

    // 3. Auto-dodge when a webpage interactive button/input is directly underneath the HUD buttons
    // (Only runs when the user's mouse is NOT hovering the HUD controls, so the HUD never runs away while clicking [시범 완료])
    if (isTopWindow && !window.__sdHudManualDragged) {
      const hud = document.getElementById("__sd_recorder_hud");
      const ctrlWrap = document.getElementById("__sd_hud_ctrl_wrap");
      if (hud && ctrlWrap && typeof document.elementsFromPoint === "function") {
        const r = ctrlWrap.getBoundingClientRect();
        const mx = window.__sdLastMouseX || -100;
        const my = window.__sdLastMouseY || -100;
        const isMouseNearHud =
          mx >= r.left - 35 && mx <= r.right + 35 && my >= r.top - 35 && my <= r.bottom + 35;

        if (!isMouseNearHud && r.width > 0 && r.height > 0) {
          const samplePoints = [
            [r.left + r.width * 0.25, r.top + r.height * 0.5],
            [r.left + r.width * 0.5, r.top + r.height * 0.5],
            [r.left + r.width * 0.8, r.top + r.height * 0.5]
          ];
          let hasUnderlyingButton = false;
          for (let sp = 0; sp < samplePoints.length; sp++) {
            const stack = document.elementsFromPoint(samplePoints[sp][0], samplePoints[sp][1]) || [];
            for (let si = 0; si < stack.length; si++) {
              const node = stack[si];
              if (!node || node === document.body || node === document.documentElement) continue;
              if (node.closest && node.closest("#__sd_recorder_hud, #__sd_eyedropper_box, #__sd_eyedropper_badge")) continue;
              const hitInteractive =
                node.closest &&
                node.closest("button, a.btn, input[type='button'], input[type='submit'], input[type='text'], textarea, select, [role='button'], .btn_pri, .btn_med, .btn_sml, .btn_lar, .ui-dialog-buttonpane");
              if (hitInteractive) {
                hasUnderlyingButton = true;
                break;
              }
            }
            if (hasUnderlyingButton) break;
          }
          if (hasUnderlyingButton) {
            const dockPresets = [
              { top: "auto", bottom: "16px", left: "auto", right: "16px", transform: "none" },
              { top: "12px", bottom: "auto", left: "50%", right: "auto", transform: "translateX(-50%)" },
              { top: "auto", bottom: "16px", left: "16px", right: "auto", transform: "none" },
              { top: "56px", bottom: "auto", left: "auto", right: "16px", transform: "none" }
            ];
            window.__sdHudDockIdx = ((window.__sdHudDockIdx || 0) + 1) % dockPresets.length;
            const p = dockPresets[window.__sdHudDockIdx];
            hud.style.top = p.top;
            hud.style.bottom = p.bottom;
            hud.style.left = p.left;
            hud.style.right = p.right;
            hud.style.transform = p.transform;
          }
        }
      }
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", setupVisualOverlays);
  } else {
    setupVisualOverlays();
  }
  setInterval(setupVisualOverlays, 750);

  let suppressClickUntil = 0;
  let lastCommitDragTime = 0;

  // Check if an element is a floating drag helper, modal dimmer/backdrop overlay, or our own HUD overlay
  function isDragHelperOrOverlay(el) {
    if (!el || !el.closest) return true;
    if (
      el.id === "__sd_eyedropper_box" ||
      el.id === "__sd_eyedropper_badge" ||
      (el.id && /_blind$/i.test(el.id)) ||
      (el.classList && (el.classList.contains("blind") || el.classList.contains("ui-widget-overlay") || el.classList.contains("modal-backdrop") || el.classList.contains("dimmed"))) ||
      el.closest("#__sd_recorder_hud") ||
      el.closest(
        ".ui-draggable-dragging, .ui-sortable-helper, .dynatree-drag-helper, .fancytree-drag-helper, .jstree-dnd, ._orgTreeItem, .lyr_count_move, .lyr_count_notmove, .blind, .ui-widget-overlay, .modal-backdrop"
      )
    ) {
      return true;
    }
    return false;
  }

  // Resolve the best drag source element when starting a drag
  function resolveDragSourceElement(rawTarget) {
    if (!rawTarget || !rawTarget.closest) return rawTarget;
    const src = rawTarget.closest(
      "[role='slider'], [draggable='true'], .ui-draggable, a.dynatree-title, .fancytree-title, a, label, button, li, tr"
    );
    return src || resolveInteractiveElement(rawTarget);
  }

  // Check if candidate is the same element, a child inside sourceEl, or the same tree node as sourceEl
  // (Never reject candidate.contains(sourceEl), so dragging a handle inside a track/container naturally resolves to the parent track/container!)
  function isSameOrSelfDropTarget(sourceEl, candidate) {
    if (!sourceEl || !candidate) return true;
    if (candidate === sourceEl || sourceEl.contains(candidate)) return true;
    if (sourceEl.closest && candidate.closest) {
      const sNode = sourceEl.closest(".dynatree-node, .fancytree-node");
      const tNode = candidate.closest(".dynatree-node, .fancytree-node");
      if (sNode && tNode && sNode === tNode) return true;
      const sTree = sourceEl.closest(".dynatree-container, .fancytree-container");
      const tTree = candidate.closest(".dynatree-container, .fancytree-container");
      if (sTree && tTree && sTree === tTree && !candidate.closest(".ui-droppable, [droppable='true']")) {
        return true;
      }
    }
    return false;
  }

  // Find the actual drop target underneath the cursor at (x, y) using standard hit-testing
  function resolveDropTargetAtPoint(x, y, sourceEl) {
    if (typeof document.elementsFromPoint !== "function") return null;
    if (typeof x !== "number" || typeof y !== "number" || (x === 0 && y === 0)) return null;

    const stack = document.elementsFromPoint(x, y) || [];
    for (let i = 0; i < stack.length; i++) {
      const candidate = stack[i];
      if (!candidate || candidate === document.body || candidate === document.documentElement) continue;
      if (isDragHelperOrOverlay(candidate)) continue;
      if (isSameOrSelfDropTarget(sourceEl, candidate)) continue;

      const resolved = resolveInteractiveElement(candidate);
      if (resolved && !isSameOrSelfDropTarget(sourceEl, resolved) && !isDragHelperOrOverlay(resolved)) {
        return resolved;
      }
      return candidate;
    }
    return null;
  }

  function buildDropTargetSelector(dropEl) {
    if (!dropEl || !dropEl.tagName) return "";
    return buildRobustSelector(dropEl);
  }

  function buildDropTargetLabel(dropEl) {
    if (!dropEl) return "드롭 영역";
    return buildHumanLabel(dropEl);
  }

  function commitDragAndDrop(endX, endY, explicitTargetEl) {
    if (!dragSourceInfo) return false;
    if (Date.now() - lastCommitDragTime < 400) {
      dragSourceInfo = null;
      return false;
    }

    const useX = endX || dragSourceInfo.lastX || 0;
    const useY = endY || dragSourceInfo.lastY || 0;
    const dist = Math.hypot(useX - dragSourceInfo.startX, useY - dragSourceInfo.startY);
    if (!dragSourceInfo.isDragging && dist < 24 && !explicitTargetEl) {
      dragSourceInfo = null;
      return false;
    }

    const targetEl =
      (explicitTargetEl && !isSameOrSelfDropTarget(dragSourceInfo.el, explicitTargetEl) ? explicitTargetEl : null) ||
      resolveDropTargetAtPoint(useX, useY, dragSourceInfo.el) ||
      dragSourceInfo.lastDropEl;

    const srcInfo = dragSourceInfo;
    dragSourceInfo = null;

    if (!targetEl || isSameOrSelfDropTarget(srcInfo.el, targetEl)) return false;

    lastCommitDragTime = Date.now();
    flushPendingType();
    suppressClickUntil = Date.now() + 750;

    const targetSelector = buildDropTargetSelector(targetEl);
    const targetLabel = buildDropTargetLabel(targetEl);
    const iframe = getCurrentIframeSelector();
    const fullLabel = srcInfo.label + "을(를) " + targetLabel + "으로 드래그 앤 드롭";

    try {
      const topDoc = window.top.document;
      const hudStep = topDoc.getElementById("__sd_hud_last_step");
      if (hudStep) {
        hudStep.textContent = "최근 감지: ✊ " + fullLabel;
      }
    } catch (err) {}

    if (typeof window.__screenDemoRecordAction === "function") {
      window.__screenDemoRecordAction({
        kind: "dragAndDrop",
        selector: srcInfo.selector,
        sourceSelector: srcInfo.selector,
        targetSelector: targetSelector,
        targetHtml: extractTargetHtml(targetEl),
        iframe,
        tagName: (srcInfo.el.tagName || "div").toLowerCase(),
        label: fullLabel,
        pageUrl: location.href,
        inModal: Boolean(targetEl.closest && targetEl.closest(".ui-dialog, .modal")),
        dragFromCoords: { x: Math.round(srcInfo.startX), y: Math.round(srcInfo.startY) },
        dragToCoords: { x: Math.round(useX), y: Math.round(useY) },
        windowMetrics: getTopWindowMetrics()
      });
    }
    return true;
  }

  // Hook jQuery UI droppable 'drop' events directly if jQuery is present on page
  function ensureJqueryDropHook() {
    const $ = window.jQuery || window.$;
    if (!$ || window.__sdJqueryDropHooked) return;
    try {
      window.__sdJqueryDropHooked = true;
      $(document).on("drop", ".ui-droppable, [droppable='true']", function(event, ui) {
        const dropZone = this;
        if (!dragSourceInfo && ui && ui.helper) {
          const dtNode = ui.helper.data && ui.helper.data("dtSourceNode");
          const srcSpan = dtNode && dtNode.span ? dtNode.span.querySelector("a.dynatree-title") || dtNode.span : (ui.draggable && ui.draggable[0]);
          if (srcSpan) {
            dragSourceInfo = {
              el: srcSpan,
              selector: buildRobustSelector(srcSpan),
              label: buildHumanLabel(srcSpan),
              startX: 0,
              startY: 0,
              lastX: 100,
              lastY: 100,
              isDragging: true,
              lastDropEl: dropZone
            };
          }
        }
        if (dragSourceInfo) {
          dragSourceInfo.isDragging = true;
          commitDragAndDrop(dragSourceInfo.lastX, dragSourceInfo.lastY, dropZone);
        }
      });
    } catch (e) {}
  }
  setInterval(ensureJqueryDropHook, 1000);

  // Update Eyedropper box on mousemove + track live mouse drag (registered on window capture phase)
  window.addEventListener("mousemove", function(e) {
    if (isTopWindow) {
      window.__sdLastMouseX = e.clientX;
      window.__sdLastMouseY = e.clientY;
    }
    // Check if user is holding left mouse button and dragging
    if (dragSourceInfo && (e.buttons & 1) === 1) {
      dragSourceInfo.lastX = e.clientX;
      dragSourceInfo.lastY = e.clientY;
      const dist = Math.hypot(e.clientX - dragSourceInfo.startX, e.clientY - dragSourceInfo.startY);
      if (dist >= 22) {
        dragSourceInfo.isDragging = true;
        const dropEl = resolveDropTargetAtPoint(e.clientX, e.clientY, dragSourceInfo.el);
        if (dropEl) {
          dragSourceInfo.lastDropEl = dropEl;
          const box = document.getElementById("__sd_eyedropper_box");
          const badge = document.getElementById("__sd_eyedropper_badge");
          if (box && badge && dropEl.getBoundingClientRect) {
            const rect = dropEl.getBoundingClientRect();
            box.style.display = "block";
            box.style.borderColor = "#f59e0b";
            box.style.background = "rgba(245, 158, 11, 0.16)";
            box.style.left = rect.left + "px";
            box.style.top = rect.top + "px";
            box.style.width = rect.width + "px";
            box.style.height = rect.height + "px";

            badge.style.display = "block";
            badge.style.borderColor = "#f59e0b";
            badge.style.color = "#fde047";
            badge.textContent = "✊ 드래그 중: " + dragSourceInfo.label + " ➔ " + buildDropTargetLabel(dropEl);
            badge.style.top = Math.max(4, rect.top - 28) + "px";
            badge.style.left = Math.min(window.innerWidth - 320, Math.max(4, rect.left)) + "px";
          }
        }
        return;
      }
    }

    if (!eyedropperHighlightEnabled) return;
    const rawTarget = e.target;
    if (!rawTarget || (rawTarget.closest && rawTarget.closest("#__sd_recorder_hud"))) {
      const box = document.getElementById("__sd_eyedropper_box");
      const badge = document.getElementById("__sd_eyedropper_badge");
      if (box) box.style.display = "none";
      if (badge) badge.style.display = "none";
      return;
    }

    let box = document.getElementById("__sd_eyedropper_box");
    let badge = document.getElementById("__sd_eyedropper_badge");
    if (!box || !badge) {
      setupVisualOverlays();
      box = document.getElementById("__sd_eyedropper_box");
      badge = document.getElementById("__sd_eyedropper_badge");
    }

    const el = resolveInteractiveElement(rawTarget);
    if (!el || !box || !badge || !el.getBoundingClientRect) return;

    const rect = el.getBoundingClientRect();
    if (rect.width < 4 || rect.height < 4 || rect.width > window.innerWidth * 0.95) {
      box.style.display = "none";
      badge.style.display = "none";
      return;
    }

    box.style.display = "block";
    box.style.borderColor = "#06b6d4";
    box.style.background = "rgba(6, 182, 212, 0.12)";
    box.style.left = rect.left + "px";
    box.style.top = rect.top + "px";
    box.style.width = rect.width + "px";
    box.style.height = rect.height + "px";

    const label = buildHumanLabel(el);
    const sel = buildRobustSelector(el).split(",")[0] || "";
    badge.style.display = "block";
    badge.style.borderColor = "#06b6d4";
    badge.style.color = "#38bdf8";
    badge.textContent = "💧 " + label + "  [" + sel.slice(0, 42) + "]";
    const badgeTop = Math.max(4, rect.top - 26);
    const badgeLeft = Math.min(window.innerWidth - 260, Math.max(4, rect.left));
    badge.style.top = badgeTop + "px";
    badge.style.left = badgeLeft + "px";
  }, true);

  let proxyNewlineCommittedForKeydown = false;

  // Capture typing on input / textarea / contenteditable / Synap Editor (.se-contents & .se-ime) / Hidden IME Proxies
  function handleProxyComposition(e) {
    const rawTarget = e && e.target;
    if (!rawTarget || (rawTarget.closest && rawTarget.closest("#__sd_recorder_hud"))) return;
    if (!isHiddenImeProxyInput(rawTarget) && !(lastTypedIsProxy && lastTypedElement === rawTarget)) return;

    if (e.type === "compositionstart") {
      if (lastTypedElement && lastTypedElement !== rawTarget) {
        flushPendingType();
      }
      if (proxySelectAllPending) {
        proxyCommittedBuffer = "";
        proxySelectAllPending = false;
      }
      lastTypedElement = rawTarget;
      lastTypedIsProxy = true;
      isProxyComposing = true;
      proxyComposingText = "";
    } else if (e.type === "compositionupdate") {
      if (lastTypedElement === rawTarget && lastTypedIsProxy) {
        proxyComposingText = String(e.data || "");
      }
    } else if (e.type === "compositionend") {
      if (lastTypedElement === rawTarget && lastTypedIsProxy) {
        const committed = String(e.data || proxyComposingText || "");
        if (committed) {
          proxyCommittedBuffer += committed;
          lastCompositionEndData = committed;
          lastCompositionEndTime = Date.now();
        }
        proxyComposingText = "";
        isProxyComposing = false;
      }
    }
  }
  window.addEventListener("compositionstart", handleProxyComposition, true);
  window.addEventListener("compositionupdate", handleProxyComposition, true);
  window.addEventListener("compositionend", handleProxyComposition, true);

  function trackTypedElement(e) {
    const rawTarget = e && e.target;
    if (!rawTarget || (rawTarget.closest && rawTarget.closest("#__sd_recorder_hud"))) return;
    let t = rawTarget;
    if (t.classList && t.classList.contains("se-ime")) {
      const seRoot = t.closest(".se-main, .se-container, .editor_area, td, body") || document;
      const seCanvas = seRoot.querySelector && seRoot.querySelector("div.se-contents, [role='textbox'].se-contents");
      if (seCanvas) t = seCanvas;
    } else if (t.closest && t.closest("div.se-contents, [role='textbox'].se-contents")) {
      t = t.closest("div.se-contents, [role='textbox'].se-contents");
    }
    const tag = (t.tagName || "").toLowerCase();
    const isSeEditor = Boolean(t.classList && t.classList.contains("se-contents"));
    const isEditable = t.isContentEditable || isSeEditor || (tag === "body" && !isTopWindow);
    const isProxyTarget = isHiddenImeProxyInput(t) || (lastTypedIsProxy && lastTypedElement === t);

    if (e && e.type === "keyup") {
      const k = e.key || "";
      if (isProxyTarget) {
        if ((k === "Enter" || e.keyCode === 13) && !e.shiftKey) {
          if (lastTypedElement === t && !proxyNewlineCommittedForKeydown) {
            if (proxyComposingText) {
              proxyCommittedBuffer += proxyComposingText;
              proxyComposingText = "";
              isProxyComposing = false;
            }
            proxyCommittedBuffer += "\\n";
          }
          proxyNewlineCommittedForKeydown = false;
        }
        return;
      }
      // Korean IME Enter handling: when the user presses Enter while the last Hangul character is still composing,
      // keydown fires with e.key === "Process" (keyCode 229) and keyup fires with e.key === "Enter" (keyCode 13).
      if ((k === "Enter" || e.keyCode === 13) && !e.shiftKey && (tag === "input" || isPromptOrSingleLineEditable(t))) {
        lastFormEnterEl = t;
        lastFormEnterTime = Date.now();
        if (lastTypedElement === t) {
          const curVal = readEditableValue(t, rawTarget, false);
          if (curVal) lastTypedValue = curVal;
          if (lastTypedValue) {
            lastTypedPressEnter = true;
            flushPendingType();
          }
          return;
        }
        // Only treat keyup(Enter) as a deferred IME commit if keydown did NOT already fire Enter for this element
        const recentlyFlushedByKeydownEnter = lastKeydownEnterEl === t && Date.now() - lastKeydownEnterTime < 800;
        if (!recentlyFlushedByKeydownEnter && !lastTypedElement && lastFlushedElement === t && Date.now() - lastFlushedTime < 800 && lastFlushedValue) {
          lastTypedElement = t;
          lastTypedValue = lastFlushedValue;
          lastTypedPressEnter = true;
          lastFlushedElement = null;
          flushPendingType();
          return;
        }
      }
      // For single-line <input> or prompt/chat contenteditable, Enter was already flushed; for multi-line editors, allow keyup(Enter) so newlines are captured!
      if (
        (k === "Enter" && (tag === "input" || isPromptOrSingleLineEditable(t) || t === lastFlushedElement)) ||
        k === "Tab" ||
        k === "Escape" ||
        k === "Shift" ||
        k === "Control" ||
        k === "Alt" ||
        k === "Meta" ||
        k === "CapsLock" ||
        /^Arrow|^Page|^Home|^End|^F\\d+$/i.test(k)
      ) {
        return;
      }
    }

    if (tag === "input" || tag === "textarea" || isEditable) {
      const typeAttr = ((t.getAttribute && t.getAttribute("type")) || "").toLowerCase();
      if (
        typeAttr === "checkbox" ||
        typeAttr === "radio" ||
        typeAttr === "button" ||
        typeAttr === "submit" ||
        typeAttr === "reset" ||
        typeAttr === "file" ||
        typeAttr === "image" ||
        typeAttr === "hidden"
      ) {
        return;
      }
      const isDeletion = Boolean(
        e &&
          (e.key === "Backspace" ||
            e.key === "Delete" ||
            (e.inputType && String(e.inputType).indexOf("delete") === 0))
      );

      if (isProxyTarget) {
        if (lastTypedElement && lastTypedElement !== t) {
          flushPendingType();
        }
        lastTypedElement = t;
        lastTypedIsProxy = true;
        if (e && e.type === "input") {
          const inputType = String(e.inputType || "");
          if (e.isComposing) {
            if (proxySelectAllPending) {
              proxyCommittedBuffer = "";
              proxySelectAllPending = false;
            }
            proxyComposingText = typeof e.data === "string" ? e.data : readEditableValue(t, rawTarget, false);
          } else if (isDeletion) {
            const recentlyHandledInKeydown = Date.now() - lastProxyKeydownDeleteAt < 40;
            if (!recentlyHandledInKeydown) {
              if (proxySelectAllPending) {
                proxyCommittedBuffer = "";
                proxyComposingText = "";
                proxySelectAllPending = false;
              } else if (proxyComposingText) {
                proxyComposingText = proxyComposingText.slice(0, -1);
              } else if (proxyCommittedBuffer.length > 0) {
                proxyCommittedBuffer = proxyCommittedBuffer.slice(0, -1);
              }
            }
            if (!proxyCommittedBuffer && !proxyComposingText) {
              lastTypedHadDeletion = true;
            }
          } else if (inputType === "insertCompositionText" || inputType === "insertFromComposition") {
            const dataStr = typeof e.data === "string" ? e.data : "";
            const dupFromCompEnd = Date.now() - lastCompositionEndTime < 45 && dataStr === lastCompositionEndData;
            if (dataStr && !dupFromCompEnd) {
              if (proxySelectAllPending) {
                proxyCommittedBuffer = "";
                proxySelectAllPending = false;
              }
              proxyCommittedBuffer += dataStr;
              lastTypedHadDeletion = false;
            }
          } else {
            const chunk = typeof e.data === "string" ? e.data : readEditableValue(t, rawTarget, false);
            const dupFromCompEnd =
              chunk &&
              Date.now() - lastCompositionEndTime < 45 &&
              chunk === lastCompositionEndData &&
              proxyCommittedBuffer.endsWith(chunk);
            const dupFromPaste =
              Date.now() - lastProxyPasteTime < 80 &&
              (inputType === "insertFromPaste" ||
                (chunk && (chunk === lastProxyPasteData || lastProxyPasteData.indexOf(chunk) !== -1)));
            if (chunk && !dupFromCompEnd && !dupFromPaste) {
              if (proxySelectAllPending) {
                proxyCommittedBuffer = "";
                proxySelectAllPending = false;
              }
              proxyCommittedBuffer += chunk;
              lastTypedHadDeletion = false;
            }
          }
          lastTypedValue = proxyCommittedBuffer + proxyComposingText;
          try {
            const topDoc = window.top.document;
            const hudStep = topDoc.getElementById("__sd_hud_last_step");
            if (hudStep) {
              const lbl = buildHumanLabel(t);
              hudStep.textContent = lastTypedValue
                ? "최근 감지: ⌨️ " + lbl + " 입력 중: '" + lastTypedValue.replace(/\\n/g, "↵").slice(-20) + "'"
                : "최근 감지: ⌨️ " + lbl + " 내용 지움(⌫ 백스페이스)";
            }
          } catch (err) {}
        }
        return;
      }

      if (isDeletion) {
        lastTypedHadDeletion = true;
      }
      const newVal = readEditableValue(t, rawTarget, isDeletion);
      // Dynamic consumer detection: if non-empty input was suddenly emptied on non-delete text input, upgrade to proxy mode
      if (
        e &&
        e.type === "input" &&
        !isDeletion &&
        !isEditable &&
        lastTypedElement === t &&
        lastObservedDomValue &&
        !newVal &&
        typeof e.data === "string" &&
        e.data.length > 0
      ) {
        lastTypedIsProxy = true;
        proxyCommittedBuffer = lastObservedDomValue + e.data;
        proxyComposingText = "";
        lastTypedValue = proxyCommittedBuffer;
        lastObservedDomValue = "";
        return;
      }
      // Never arm or overwrite lastTypedValue with an empty string unless the user explicitly pressed Backspace/Delete!
      // (Prevents programmatic input clearing after Enter/Send or non-character keyup from wiping out typed text or recording a bogus Backspace step)
      if (!isDeletion && !newVal) {
        return;
      }
      // If this exact element & value was already flushed (e.g. via Enter key), do NOT re-arm lastTypedElement unless user explicitly pressed Backspace/Delete!
      if (t === lastFlushedElement && newVal === lastFlushedValue && !isDeletion) {
        return;
      }
      if (e && e.type === "input") {
        lastNonProxyInputTime = Date.now();
      }
      if (lastTypedElement && lastTypedElement !== t) {
        flushPendingType();
      }
      if (
        e &&
        e.type === "input" &&
        lastNonProxyPasteTarget === t &&
        Date.now() - lastNonProxyPasteTime < 250
      ) {
        lastTypedInputMode = "paste";
      } else if (e && e.type === "input" && lastTypedElement !== t) {
        lastTypedInputMode = "";
      }
      lastTypedElement = t;
      lastTypedValue = newVal;
      lastObservedDomValue = newVal;

      try {
        const topDoc = window.top.document;
        const hudStep = topDoc.getElementById("__sd_hud_last_step");
        if (hudStep) {
          const lbl = buildHumanLabel(t);
          const previewVal = newVal
            ? "'" + newVal.replace(/\\n/g, "↵").slice(0, 20) + "'"
            : "내용 지움(⌫ 백스페이스)";
          hudStep.textContent = "최근 감지: ⌨️ " + lbl + " 입력 중: " + previewVal;
        }
      } catch (err) {}
    }
  }
  window.addEventListener("input", trackTypedElement, true);
  window.addEventListener("keyup", trackTypedElement, true);

  // Capture Ctrl+V / clipboard paste even on canvas/proxy editors that consume paste events without firing DOM input
  window.addEventListener("paste", function(e) {
    if (!e || !e.clipboardData) return;
    const rawTarget = e.target;
    if (rawTarget && rawTarget.closest && rawTarget.closest("#__sd_recorder_hud")) return;
    const rawClip = e.clipboardData.getData("text/plain") || "";
    if (!rawClip) return;
    const clipText = String(rawClip).replace(/\\r\\n/g, "\\n");

    let t = rawTarget;
    if (t && t.classList && t.classList.contains("se-ime")) {
      const seRoot = t.closest(".se-main, .se-container, .editor_area, td, body") || document;
      const seCanvas = seRoot.querySelector && seRoot.querySelector("div.se-contents, [role='textbox'].se-contents");
      if (seCanvas) t = seCanvas;
    } else if (t && t.closest && t.closest("div.se-contents, [role='textbox'].se-contents")) {
      t = t.closest("div.se-contents, [role='textbox'].se-contents");
    }

    const isStrictlyEditable = function(node) {
      if (!node || !node.tagName) return false;
      const nt = (node.tagName || "").toLowerCase();
      return (
        nt === "input" ||
        nt === "textarea" ||
        Boolean(node.isContentEditable) ||
        Boolean(node.classList && node.classList.contains("se-contents"))
      );
    };

    if (!isStrictlyEditable(t)) {
      const active = document.activeElement;
      if (isStrictlyEditable(active)) {
        t = active;
      } else {
        const inputs = document.querySelectorAll("input, textarea");
        for (let i = 0; i < inputs.length; i++) {
          if (isHiddenImeProxyInput(inputs[i])) {
            t = inputs[i];
            break;
          }
        }
      }
    }
    if (!isStrictlyEditable(t) && !(!isTopWindow && t && (t.tagName || "").toLowerCase() === "body")) return;

    const isProxyTarget = isHiddenImeProxyInput(t) || (lastTypedIsProxy && lastTypedElement === t);
    if (isProxyTarget) {
      if (lastTypedElement && lastTypedElement !== t) {
        flushPendingType();
      }
      if (proxySelectAllPending) {
        proxyCommittedBuffer = "";
        proxySelectAllPending = false;
      }
      lastTypedElement = t;
      lastTypedIsProxy = true;
      lastTypedInputMode = "paste";
      proxyCommittedBuffer += clipText;
      lastTypedValue = proxyCommittedBuffer + proxyComposingText;
      lastTypedHadDeletion = false;
      lastProxyPasteTime = Date.now();
      lastProxyPasteData = clipText;
      try {
        const topDoc = window.top.document;
        const hudStep = topDoc.getElementById("__sd_hud_last_step");
        if (hudStep) {
          const lbl = buildHumanLabel(t);
          hudStep.textContent = "최근 감지: 📋 " + lbl + " 붙여넣기: '" + clipText.replace(/\\n/g, "↵").slice(0, 20) + "'";
        }
      } catch (err) {}
      return;
    }

    const pasteAt = Date.now();
    lastNonProxyPasteTime = pasteAt;
    lastNonProxyPasteTarget = t;
    if (lastTypedElement === t) {
      lastTypedInputMode = "paste";
    }
    const prevVal = readEditableValue(t, rawTarget, false);
    setTimeout(function() {
      // Only fall back to clipboard text if the target handled paste natively/via preventDefault without emitting a DOM input event
      if (lastNonProxyInputTime >= pasteAt) return;
      if (lastTypedElement && lastTypedElement !== t) {
        flushPendingType();
      }
      lastTypedElement = t;
      lastTypedInputMode = "paste";
      lastTypedValue = prevVal ? (prevVal + clipText) : clipText;
      lastObservedDomValue = lastTypedValue;
    }, 60);
  }, true);

  function saveAndRecordUploadedFiles(fileList, targetEl) {
    const files = fileList ? Array.from(fileList) : [];
    if (files.length === 0) return;
    flushAllFrames();
    const visualEl = resolveInteractiveElement(targetEl) || targetEl;
    const visualSel = buildRobustSelector(visualEl);
    let rawInputSel = "";
    if (targetEl && targetEl !== visualEl && (targetEl.tagName || "").toLowerCase() === "input") {
      const inpId = targetEl.getAttribute && targetEl.getAttribute("id");
      const inpName = targetEl.getAttribute && targetEl.getAttribute("name");
      if (inpId && isStableId(inpId)) {
        rawInputSel = "input#" + inpId;
      } else if (inpName && !/['"\\\\]/.test(inpName)) {
        rawInputSel = "input[type='file'][name='" + inpName + "']";
      } else {
        rawInputSel = "input[type='file']";
      }
    }
    const selector =
      rawInputSel && visualSel && visualSel.indexOf(rawInputSel) === -1
        ? visualSel + ", " + rawInputSel
        : visualSel || rawInputSel || ".fileinput-button:visible, input[type='file']";
    const label = buildHumanLabel(visualEl);
    const targetHtml = extractTargetHtml(visualEl);
    const iframe = getCurrentIframeSelector();
    const inModal = Boolean(targetEl && targetEl.closest && targetEl.closest(".ui-dialog, .modal, .layer_pop"));
    const fileNames = files.map(function(f) { return f.name; }).join(", ");

    try {
      const topDoc = window.top.document;
      const hudStep = topDoc.getElementById("__sd_hud_last_step");
      if (hudStep) {
        hudStep.textContent = "최근 감지: 📎 파일 첨부: '" + fileNames.slice(0, 28) + "'";
      }
    } catch (err) {}

    Promise.all(
      files.map(function(file) {
        return new Promise(function(resolve) {
          if (typeof window.__screenDemoSaveUploadedFile !== "function" || file.size > 30 * 1024 * 1024) {
            resolve(file.name);
            return;
          }
          const reader = new FileReader();
          reader.onload = function() {
            const dataUrl = String(reader.result || "");
            const commaIdx = dataUrl.indexOf(",");
            const base64 = commaIdx !== -1 ? dataUrl.slice(commaIdx + 1) : "";
            window
              .__screenDemoSaveUploadedFile({
                name: file.name,
                size: file.size,
                type: file.type || "",
                base64: base64
              })
              .then(function(savedPath) {
                resolve(savedPath || file.name);
              })
              .catch(function() {
                resolve(file.name);
              });
          };
          reader.onerror = function() {
            resolve(file.name);
          };
          reader.readAsDataURL(file);
        });
      })
    ).then(function(savedPaths) {
      if (typeof window.__screenDemoRecordAction === "function") {
        window.__screenDemoRecordAction({
          kind: "upload",
          selector: selector,
          targetHtml: targetHtml,
          iframe: iframe,
          tagName: "input",
          label: label + "에 '" + fileNames + "' 첨부",
          text: fileNames,
          filePath: savedPaths.join("|"),
          pageUrl: location.href,
          inModal: inModal
        });
      }
    });
  }

  window.addEventListener("change", function(e) {
    const t = e.target;
    if (!t || (t.closest && t.closest("#__sd_recorder_hud"))) return;
    const tag = (t.tagName || "").toLowerCase();
    if (tag === "input" && ((t.getAttribute && t.getAttribute("type")) || "").toLowerCase() === "file") {
      if (t.files && t.files.length > 0) {
        saveAndRecordUploadedFiles(t.files, t);
      }
      return;
    }
    if (tag === "select") {
      flushAllFrames();
      const selectedOpt = t.options && t.options[t.selectedIndex];
      const optText = selectedOpt ? (selectedOpt.text || t.value) : t.value;
      const selector = buildRobustSelector(t);
      const label = buildHumanLabel(t);
      const targetHtml = extractTargetHtml(t);
      const iframe = getCurrentIframeSelector();
      if (typeof window.__screenDemoRecordAction === "function") {
        window.__screenDemoRecordAction({
          kind: "click",
          selector,
          targetHtml,
          iframe,
          tagName: "select",
          label: label + "에서 '" + optText + "' 선택",
          text: optText,
          pageUrl: location.href,
          inModal: Boolean(t.closest && t.closest(".ui-dialog, .modal"))
        });
      }
      return;
    }
    if (t === lastTypedElement) {
      flushPendingType();
    }
  }, true);

  window.addEventListener("blur", function(e) {
    if (e.target && (e.target === lastTypedElement || e.target === window || e.target === document)) {
      flushPendingType();
    }
  }, true);

  window.addEventListener("submit", function() {
    commitPendingTextareaEnterAsSubmit();
    flushAllFrames();
  }, true);

  window.addEventListener("beforeunload", function() {
    commitPendingTextareaEnterAsSubmit();
    flushAllFrames();
  }, true);

  let pendingMouseDown = null;

  function computeClickOffsets(el, clientX, clientY) {
    const clickCoords =
      typeof clientX === "number" && typeof clientY === "number" && (clientX !== 0 || clientY !== 0)
        ? { x: Math.round(clientX), y: Math.round(clientY) }
        : undefined;
    let cursorOffset = undefined;
    try {
      const r = el && el.getBoundingClientRect ? el.getBoundingClientRect() : null;
      if (r && r.width > 0 && r.height > 0 && clickCoords) {
        cursorOffset = {
          x: Math.max(2, Math.min(Math.round(r.width - 2), Math.round(clientX - r.left))),
          y: Math.max(2, Math.min(Math.round(r.height - 2), Math.round(clientY - r.top)))
        };
      }
    } catch (e) {}
    return { clickCoords: clickCoords, cursorOffset: cursorOffset };
  }

  // 1) Mouse & Pointer Drag & Drop + Universal Mousedown Snapshot (captures popups/dropdowns like Select2/Datepicker/Autocomplete that close on mousedown/mouseup before click)
  window.addEventListener("mousedown", function(e) {
    if (e.button !== 0) return;
    ensureJqueryDropHook();
    const rawTarget = e.target;
    if (!rawTarget || isDragHelperOrOverlay(rawTarget)) return;

    const downEl = resolveInteractiveElement(rawTarget);

    // If user was typing into an element and clicks outside it (e.g. clicking a Send/Search button or autocomplete item whose mousedown/mouseup handler immediately mutates the DOM),
    // flush the pending typed text right on mousedown BEFORE the page handler mutates the DOM!
    if (
      lastTypedElement &&
      !(rawTarget.closest && rawTarget.closest("#__sd_recorder_hud")) &&
      !(lastTypedElement === rawTarget || (lastTypedElement.contains && lastTypedElement.contains(rawTarget)) || lastTypedElement === downEl)
    ) {
      flushAllFrames(downEl);
    }

    // Universal Mousedown Snapshot: record the exact element, selector, HTML, and coordinates while the element is still guaranteed visible in the DOM
    if (downEl && downEl.tagName && e.isTrusted !== false) {
      const downTag = downEl.tagName.toLowerCase();
      const downRect = downEl.getBoundingClientRect ? downEl.getBoundingClientRect() : { width: 0, height: 0, left: 0, top: 0 };
      const offsets = computeClickOffsets(downEl, e.clientX, e.clientY);
      pendingMouseDown = {
        rawTarget: rawTarget,
        el: downEl,
        tagName: downTag,
        selector: buildRobustSelector(downEl),
        label: buildHumanLabel(downEl),
        targetHtml: extractTargetHtml(downEl),
        text: getCleanText(downEl).slice(0, 40),
        iframe: getCurrentIframeSelector(),
        inModal: Boolean(
          (downEl.closest && downEl.closest(".ui-dialog, .modal, .layer_pop, .select2-drop, .ui-autocomplete")) ||
          (rawTarget.closest && rawTarget.closest(".ui-dialog, .modal, .layer_pop, .select2-drop, .ui-autocomplete"))
        ),
        clientX: e.clientX,
        clientY: e.clientY,
        clickCoords: offsets.clickCoords,
        cursorOffset: offsets.cursorOffset,
        rect: { width: downRect.width, height: downRect.height },
        time: Date.now(),
        committed: false
      };
    } else {
      pendingMouseDown = null;
    }

    const tag = (rawTarget.tagName || "").toLowerCase();
    if (tag === "input" || tag === "textarea" || tag === "select") return;

    // Snapshot rich editor paragraphs & clicked paragraph index BEFORE typing starts (and flush if moving to a different paragraph inside the same editor)
    const editorSurface =
      rawTarget.closest &&
      rawTarget.closest("div.se-contents, [role='textbox'].se-contents, [contenteditable='true']");
    if (editorSurface && !isPromptOrSingleLineEditable(editorSurface)) {
      const clickedParaIdx = getClickedParagraphIndex(editorSurface, rawTarget, e.clientY);
      if (
        lastTypedElement === editorSurface &&
        lastTypedValue &&
        lastEditorClickedParaIndex !== undefined &&
        clickedParaIdx !== lastEditorClickedParaIndex
      ) {
        flushPendingType();
      }
      if (lastTypedElement !== editorSurface) {
        lastEditorBaselineElement = editorSurface;
        lastEditorBaselineParas = getEditorParagraphs(editorSurface);
        lastEditorClickedParaIndex = clickedParaIdx;
        const edRect = editorSurface.getBoundingClientRect ? editorSurface.getBoundingClientRect() : null;
        if (edRect && edRect.width > 0 && edRect.height > 0) {
          lastEditorClickOffset = {
            x: Math.max(8, Math.min(Math.round(edRect.width - 8), Math.round(e.clientX - edRect.left))),
            y: Math.max(8, Math.min(Math.round(edRect.height - 8), Math.round(e.clientY - edRect.top)))
          };
        } else {
          lastEditorClickOffset = undefined;
        }
      }
    }

    const srcEl = resolveDragSourceElement(rawTarget);
    if (!srcEl || !srcEl.tagName) return;

    dragSourceInfo = {
      el: srcEl,
      selector: buildRobustSelector(srcEl),
      label: buildHumanLabel(srcEl),
      startX: e.clientX,
      startY: e.clientY,
      lastX: e.clientX,
      lastY: e.clientY,
      isDragging: false,
      lastDropEl: null
    };
  }, true);

  window.addEventListener("mouseup", function(e) {
    if (dragSourceInfo && commitDragAndDrop(e.clientX, e.clientY, null)) {
      pendingMouseDown = null;
      return;
    }
    // If a widget (e.g. Select2, custom dropdown, autocomplete, popover) handled selection on mousedown/mouseup
    // and detached/hidden the element so the browser never dispatches a 'click' event, commit the mousedown snapshot!
    const snap = pendingMouseDown;
    if (snap && !snap.committed && Date.now() >= suppressClickUntil) {
      const moveDist = Math.hypot((e.clientX || snap.clientX) - snap.clientX, (e.clientY || snap.clientY) - snap.clientY);
      if (moveDist < 24) {
        setTimeout(function() {
          if (!snap.committed && Date.now() >= suppressClickUntil && Date.now() - lastCommitDragTime >= 400) {
            const sTag = snap.tagName;
            if (sTag === "html" || (sTag === "body" && !(snap.el && snap.el.isContentEditable))) return;
            if (sTag === "select" || sTag === "textarea") return;
            if (sTag === "input") {
              const inpType = ((snap.el && snap.el.getAttribute && snap.el.getAttribute("type")) || "text").toLowerCase();
              if (inpType !== "button" && inpType !== "submit" && inpType !== "reset" && inpType !== "checkbox" && inpType !== "radio") {
                return;
              }
            }
            const isFullPageContainer =
              (sTag === "div" || sTag === "section" || sTag === "main" || sTag === "form") &&
              snap.rect.width > window.innerWidth * 0.85 &&
              snap.rect.height > window.innerHeight * 0.45 &&
              !(snap.el && snap.el.getAttribute && (snap.el.getAttribute("onclick") || snap.el.getAttribute("role")));
            if (isFullPageContainer) return;

            snap.committed = true;
            try {
              const topDoc = window.top.document;
              const hudStep = topDoc.getElementById("__sd_hud_last_step");
              if (hudStep) {
                hudStep.textContent = "최근 감지: " + snap.label;
              }
            } catch (err) {}

            if (typeof window.__screenDemoRecordAction === "function") {
              window.__screenDemoRecordAction({
                kind: "click",
                selector: snap.selector,
                targetHtml: snap.targetHtml,
                iframe: snap.iframe,
                tagName: snap.tagName,
                label: snap.label,
                text: snap.text || undefined,
                pageUrl: location.href,
                inModal: snap.inModal,
                clickCoords: snap.clickCoords,
                cursorOffset: snap.cursorOffset,
                windowMetrics: getTopWindowMetrics()
              });
            }
          }
        }, 65);
      }
    }
  }, true);

  // 2) HTML5 Drag & Drop (draggable="true" or <a href="#"> link drags firing dragstart / dragover / drop / dragend)
  window.addEventListener("dragstart", function(e) {
    const srcEl = resolveDragSourceElement(e.target);
    if (!srcEl) return;
    dragSourceInfo = {
      el: srcEl,
      selector: buildRobustSelector(srcEl),
      label: buildHumanLabel(srcEl),
      startX: e.clientX || 0,
      startY: e.clientY || 0,
      lastX: e.clientX || 0,
      lastY: e.clientY || 0,
      isDragging: true,
      lastDropEl: null
    };
  }, true);

  window.addEventListener("dragover", function(e) {
    if (!dragSourceInfo) return;
    dragSourceInfo.isDragging = true;
    if (e.clientX) dragSourceInfo.lastX = e.clientX;
    if (e.clientY) dragSourceInfo.lastY = e.clientY;
    const dropEl = resolveDropTargetAtPoint(e.clientX, e.clientY, dragSourceInfo.el);
    if (dropEl) {
      dragSourceInfo.lastDropEl = dropEl;
      const box = document.getElementById("__sd_eyedropper_box");
      const badge = document.getElementById("__sd_eyedropper_badge");
      if (box && badge && dropEl.getBoundingClientRect) {
        const rect = dropEl.getBoundingClientRect();
        box.style.display = "block";
        box.style.borderColor = "#f59e0b";
        box.style.background = "rgba(245, 158, 11, 0.16)";
        box.style.left = rect.left + "px";
        box.style.top = rect.top + "px";
        box.style.width = rect.width + "px";
        box.style.height = rect.height + "px";
        badge.style.display = "block";
        badge.style.borderColor = "#f59e0b";
        badge.style.color = "#fde047";
        badge.textContent = "✊ 드래그 중: " + dragSourceInfo.label + " ➔ " + buildDropTargetLabel(dropEl);
        badge.style.top = Math.max(4, rect.top - 28) + "px";
        badge.style.left = Math.min(window.innerWidth - 320, Math.max(4, rect.left)) + "px";
      }
    }
  }, true);

  window.addEventListener("drop", function(e) {
    if (!dragSourceInfo && e && e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      const dropTarget = e.target;
      const attachContainer =
        (dropTarget &&
          dropTarget.closest &&
          dropTarget.closest(".fileupload_manger, .attach_atch_box, .multi_upload_box, .fileupload-buttonbar, form, body")) ||
        document;
      const fileInp =
        (attachContainer.querySelector && attachContainer.querySelector("input[type='file']")) || dropTarget;
      saveAndRecordUploadedFiles(e.dataTransfer.files, fileInp);
      return;
    }
    if (!dragSourceInfo) return;
    commitDragAndDrop(e.clientX || dragSourceInfo.lastX, e.clientY || dragSourceInfo.lastY, null);
  }, true);

  window.addEventListener("dragend", function(e) {
    if (!dragSourceInfo) return;
    commitDragAndDrop(dragSourceInfo.lastX || e.clientX, dragSourceInfo.lastY || e.clientY, dragSourceInfo.lastDropEl);
  }, true);

  let lastClickedLabelEl = null;
  let lastClickedLabelTime = 0;
  let lastClickedDrawerLinkEl = null;
  let lastClickedDrawerLinkTime = 0;

  // Capture clicks (on click in capture phase, ignoring clicks suppressed by a completed drag-and-drop)
  window.addEventListener("click", function(e) {
    if (e.isTrusted === false) {
      return;
    }
    if (Date.now() < suppressClickUntil) {
      return;
    }
    const rawTarget = e.target;
    if (!rawTarget || (rawTarget.closest && rawTarget.closest("#__sd_recorder_hud"))) return;

    const rawSnap =
      pendingMouseDown && Date.now() - pendingMouseDown.time < 800 ? pendingMouseDown : null;
    const isDifferentKeyboardClick = Boolean(
      rawSnap &&
      rawSnap.committed &&
      e.detail === 0 &&
      rawSnap.el &&
      rawSnap.el !== rawTarget &&
      !(rawSnap.el.contains && rawSnap.el.contains(rawTarget))
    );
    const snap = isDifferentKeyboardClick ? null : rawSnap;
    if (snap && snap.committed) {
      return;
    }
    if (snap) {
      snap.committed = true;
    }

    // If user was typing into a DIFFERENT element (including in another iframe), flush the typed text first!
    let el = resolveInteractiveElement(rawTarget);

    // Suppress browser implicit-form-submission synthetic click on submit buttons triggered by pressing Enter inside the same <form>
    if (
      lastFormEnterEl &&
      Date.now() - lastFormEnterTime < 500 &&
      e.detail === 0 &&
      !snap &&
      el &&
      el !== lastFormEnterEl
    ) {
      const clickTag = (el.tagName || "").toLowerCase();
      const clickTypeAttr = ((el.getAttribute && el.getAttribute("type")) || "").toLowerCase();
      const isFormSubmitControl =
        (clickTag === "button" && (!clickTypeAttr || clickTypeAttr === "submit")) ||
        (clickTag === "input" && (clickTypeAttr === "submit" || clickTypeAttr === "image"));
      const btnForm = el.form || (el.closest && el.closest("form"));
      const enterForm = lastFormEnterEl.form || (lastFormEnterEl.closest && lastFormEnterEl.closest("form"));
      if (isFormSubmitControl && btnForm && enterForm && btnForm === enterForm) {
        if (lastTypedElement === lastFormEnterEl && lastTypedValue) {
          lastTypedPressEnter = true;
          flushPendingType();
        }
        return;
      }
    }

    flushAllFrames(el);

    if (!el || !el.tagName) return;

    const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : { width: 0, height: 0 };
    // If the mousedown target was detached/hidden on mouseup (rect 0x0 or disconnected) or the click bubbled to a container after child removal,
    // restore the exact snapshot captured at mousedown!
    const useSnap = Boolean(
      snap &&
      snap.el &&
      (!el.isConnected ||
        (rect.width === 0 && rect.height === 0 && snap.rect.width > 0) ||
        (snap.el !== el && (!snap.el.isConnected || el.contains(snap.el))))
    );
    if (useSnap) {
      el = snap.el;
    }

    const tag = (useSnap ? snap.tagName : el.tagName).toLowerCase();

    // Suppress the browser's automatic <label> -> <input type="checkbox"|"radio"> synthetic second click event (both nested <label><input></label> and sibling <input id="x"><label for="x">)
    if (
      tag === "label" &&
      ((el.querySelector && el.querySelector("input[type='checkbox'], input[type='radio']")) ||
        el.getAttribute("for"))
    ) {
      lastClickedLabelEl = el;
      lastClickedLabelTime = Date.now();
    } else if (
      tag === "input" &&
      lastClickedLabelEl &&
      Date.now() - lastClickedLabelTime < 300 &&
      (lastClickedLabelEl.contains(el) ||
        (el.id && lastClickedLabelEl.getAttribute("for") === el.id) ||
        (lastClickedLabelEl.parentElement && lastClickedLabelEl.parentElement === el.parentElement))
    ) {
      return;
    }

    // Only ignore clicks on html/body or full-viewport background layout containers (never reject dropdown items, list items, or wide controls!)
    if (tag === "html") return;
    if (tag === "body" && !el.isContentEditable) return;
    const effRect = useSnap ? snap.rect : rect;
    if (
      (tag === "div" || tag === "section" || tag === "article" || tag === "main" || tag === "aside" || tag === "form" || tag === "header" || tag === "nav") &&
      effRect.width > window.innerWidth * 0.85 &&
      effRect.height > window.innerHeight * 0.45 &&
      !el.getAttribute("onclick") &&
      !el.getAttribute("role")
    ) {
      return;
    }

    const selector = useSnap && snap.selector ? snap.selector : buildRobustSelector(el);
    const label = useSnap && snap.label ? snap.label : buildHumanLabel(el);
    const targetHtml = useSnap && snap.targetHtml ? snap.targetHtml : extractTargetHtml(el);
    const iframe = useSnap && snap.iframe !== undefined ? snap.iframe : getCurrentIframeSelector();
    const inModal = useSnap
      ? snap.inModal
      : Boolean(el.closest && el.closest(".ui-dialog, .modal, .layer_pop"));
    const offsets =
      useSnap && snap.clickCoords
        ? { clickCoords: snap.clickCoords, cursorOffset: snap.cursorOffset }
        : computeClickOffsets(el, e.clientX, e.clientY);

    // Update HUD text if in top window
    try {
      const topDoc = window.top.document;
      const hudStep = topDoc.getElementById("__sd_hud_last_step");
      if (hudStep) {
        hudStep.textContent = "최근 감지: " + label;
      }
    } catch (err) {}

    if (typeof window.__screenDemoRecordAction === "function") {
      window.__screenDemoRecordAction({
        kind: "click",
        selector,
        targetHtml,
        iframe,
        tagName: tag,
        label,
        pageUrl: location.href,
        inModal,
        clickCoords: offsets.clickCoords,
        cursorOffset: offsets.cursorOffset,
        windowMetrics: getTopWindowMetrics()
      });
    }
  }, true);

  // Universally capture double-clicks on list rows, messenger/org items, cards, and tree nodes
  // while excluding text-selection in inputs/editors and single-action buttons/navigation links
  window.addEventListener("dblclick", function(e) {
    if (!e || e.isTrusted === false) return;
    const rawTarget = e.target;
    if (!rawTarget || (rawTarget.closest && rawTarget.closest("#__sd_recorder_hud"))) return;
    if (
      rawTarget.closest &&
      rawTarget.closest("input, textarea, select, option, [contenteditable='true'], [contenteditable=''], div.se-contents, [role='textbox'], .ProseMirror, .bn-editor")
    ) {
      return;
    }

    const el = resolveInteractiveElement(rawTarget) || rawTarget;
    if (!el || !el.tagName) return;
    const tag = el.tagName.toLowerCase();
    if (
      tag === "html" ||
      tag === "body" ||
      tag === "input" ||
      tag === "textarea" ||
      tag === "select" ||
      tag === "option" ||
      tag === "label" ||
      tag === "button" ||
      tag === "video" ||
      tag === "audio"
    ) {
      return;
    }
    const role = (el.getAttribute && el.getAttribute("role")) || "";
    if (role === "button" || role === "checkbox" || role === "radio" || role === "textbox") return;
    if (tag === "a") {
      const href = (el.getAttribute && el.getAttribute("href")) || "";
      const isTreeAnchor = Boolean(el.classList && (el.classList.contains("dynatree-title") || el.classList.contains("fancytree-title")));
      const isPseudoHref = !href || href === "#" || href.indexOf("javascript:") === 0;
      if (!isTreeAnchor && !isPseudoHref) return;
    }
    try {
      const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
      if (
        r &&
        (tag === "div" || tag === "section" || tag === "article" || tag === "main" || tag === "aside" || tag === "form" || tag === "header" || tag === "nav") &&
        r.width > window.innerWidth * 0.85 &&
        r.height > window.innerHeight * 0.45 &&
        !el.getAttribute("onclick") &&
        !role
      ) {
        return;
      }
    } catch (err) {}

    const selector = buildRobustSelector(el);
    const label = buildHumanLabel(el);
    const targetHtml = extractTargetHtml(el);
    const iframe = getCurrentIframeSelector();
    const inModal = Boolean(el.closest && el.closest(".ui-dialog, .modal, .layer_pop"));
    const offsets = computeClickOffsets(el, e.clientX, e.clientY);

    if (typeof window.__screenDemoRecordAction === "function") {
      window.__screenDemoRecordAction({
        kind: "dblclick",
        selector,
        targetHtml,
        iframe,
        tagName: tag,
        label: label.replace(/\s*클릭$/, "") + " 더블클릭",
        pageUrl: location.href,
        inModal,
        clickCoords: offsets.clickCoords,
        cursorOffset: offsets.cursorOffset,
        windowMetrics: getTopWindowMetrics()
      });
    }
  }, true);

  // Capture right-click (contextmenu) on elements (e.g. tree nodes, table rows, folders, files, editor cells)
  window.addEventListener("contextmenu", function(e) {
    if (!e) return;
    const rawTarget = e.target;
    if (!rawTarget || (rawTarget.closest && rawTarget.closest("#__sd_recorder_hud"))) return;

    flushAllFrames();

    let el = resolveInteractiveElement(rawTarget);
    if (rawTarget.closest) {
      const ctxRow = rawTarget.closest(
        "li.nt_li, .context-menu-one, .ctxt-one, .dynatree-title, .fancytree-title, .user_item, .chat_item, .item_box, tr.lst_tr, li"
      );
      if (ctxRow && ctxRow.getBoundingClientRect) {
        const r = ctxRow.getBoundingClientRect();
        const elTag = el && el.tagName ? el.tagName.toLowerCase() : "";
        if (r.height > 0 && r.height <= 120 && (!el || elTag === "div" || elTag === "span" || elTag === "i" || elTag === "em" || elTag === "img")) {
          el = ctxRow;
        }
      }
    }
    if (!el) return;
    const tag = (el.tagName || "").toLowerCase();
    if (tag === "html" || (tag === "body" && !el.isContentEditable)) return;

    const selector = buildRobustSelector(el);
    const label = buildHumanLabel(el);
    const targetHtml = extractTargetHtml(el);
    const iframe = getCurrentIframeSelector();
    const inModal = Boolean(el.closest && el.closest(".ui-dialog, .modal, .layer_pop"));
    const offsets = computeClickOffsets(el, e.clientX, e.clientY);

    try {
      const topDoc = window.top.document;
      const hudStep = topDoc.getElementById("__sd_hud_last_step");
      if (hudStep) {
        hudStep.textContent = "최근 감지: 🖱️ " + label + " 우클릭";
      }
    } catch (err) {}

    if (typeof window.__screenDemoRecordAction === "function") {
      window.__screenDemoRecordAction({
        kind: "rightclick",
        selector,
        targetHtml,
        iframe,
        tagName: tag,
        label: label + " 우클릭",
        pageUrl: location.href,
        inModal,
        clickCoords: offsets.clickCoords,
        cursorOffset: offsets.cursorOffset,
        windowMetrics: getTopWindowMetrics()
      });
    }
  }, true);

  // Capture Mouse Wheel Scrolling by measuring which container/document actually scrolled during the gesture
  let wheelAccumulator = 0;
  let wheelTimer = null;
  let wheelStartTarget = null;
  let wheelCursorCoords = null;
  let wheelSnapshots = [];
  let lastActualScrollTarget = null;

  window.addEventListener("scroll", function(se) {
    if (!wheelTimer || !se || !se.target) return;
    lastActualScrollTarget = se.target;
  }, { capture: true, passive: true });

  window.addEventListener("wheel", function(e) {
    if (!e || typeof e.deltaY !== "number") return;
    const rawTarget = e.target;
    if (rawTarget && rawTarget.closest && rawTarget.closest("#__sd_recorder_hud")) return;

    if (!wheelStartTarget) {
      wheelStartTarget = rawTarget;
      wheelCursorCoords = { x: e.clientX, y: e.clientY };
      wheelSnapshots = [];
      lastActualScrollTarget = null;
      const seen = new Set();
      let node = rawTarget && rawTarget.nodeType === 1 ? rawTarget : (rawTarget && rawTarget.parentElement ? rawTarget.parentElement : null);
      while (node) {
        if (!seen.has(node)) {
          seen.add(node);
          wheelSnapshots.push({ el: node, top: typeof node.scrollTop === "number" ? node.scrollTop : 0 });
        }
        node = node.parentElement;
      }
      const rootEls = [document.scrollingElement, document.documentElement, document.body, document];
      for (let ri = 0; ri < rootEls.length; ri++) {
        const re = rootEls[ri];
        if (re && !seen.has(re)) {
          seen.add(re);
          const rTop = re === document ? (window.scrollY || 0) : (typeof re.scrollTop === "number" ? re.scrollTop : 0);
          wheelSnapshots.push({ el: re, top: rTop });
        }
      }
    }
    wheelAccumulator += e.deltaY;

    if (wheelTimer) clearTimeout(wheelTimer);
    wheelTimer = setTimeout(function() {
      const totalDelta = Math.round(wheelAccumulator);
      const targetEl = wheelStartTarget;
      const coords = wheelCursorCoords;
      const snapshots = wheelSnapshots;
      const observedScrollTarget = lastActualScrollTarget;
      wheelAccumulator = 0;
      wheelTimer = null;
      wheelStartTarget = null;
      wheelCursorCoords = null;
      wheelSnapshots = [];
      lastActualScrollTarget = null;

      // Filter out micro vibrations (< 35px)
      if (Math.abs(totalDelta) < 35) return;

      flushAllFrames();

      const isRootScrollNode = function(n) {
        return !n || n === document || n === document.body || n === document.documentElement || n === document.scrollingElement;
      };

      // Priority 1: Pick the element whose scrollTop actually moved the most during this wheel gesture
      let movedEl = null;
      let bestDiff = 0;
      for (let si = 0; si < snapshots.length; si++) {
        const snap = snapshots[si];
        const curTop = snap.el === document ? (window.scrollY || 0) : (typeof snap.el.scrollTop === "number" ? snap.el.scrollTop : 0);
        const diff = Math.abs(curTop - snap.top);
        if (diff >= 2 && diff > bestDiff) {
          bestDiff = diff;
          movedEl = snap.el;
        }
      }
      if (!movedEl && observedScrollTarget) {
        movedEl = observedScrollTarget;
      }

      let el = null;
      if (movedEl) {
        el = isRootScrollNode(movedEl) ? null : movedEl;
      } else {
        // Priority 2 (custom JS scrollbars where native scrollTop does not change):
        // find nearest ancestor with remaining scroll capacity in the requested wheel direction
        let cur = targetEl && targetEl.nodeType === 1 ? targetEl : (targetEl && targetEl.parentElement ? targetEl.parentElement : null);
        while (cur && !isRootScrollNode(cur)) {
          try {
            const st = window.getComputedStyle(cur);
            const oy = (st.overflowY || "").toLowerCase();
            if ((oy === "auto" || oy === "scroll" || oy === "overlay") && cur.scrollHeight > cur.clientHeight + 4) {
              const hasRoom = totalDelta > 0
                ? (cur.scrollTop + cur.clientHeight < cur.scrollHeight - 2)
                : (cur.scrollTop > 2);
              if (hasRoom) {
                el = cur;
                break;
              }
            }
          } catch (err) {}
          cur = cur.parentElement;
        }
        if (!el && targetEl && targetEl.closest) {
          el = targetEl.closest(
            ".mCSB_container, .scroll_area, .doc_view_scroll, .dynatree-container, .fancytree-container, .ui-dialog-content"
          );
        }
      }

      const selector = el ? buildRobustSelector(el) : "";
      const isDown = totalDelta > 0;
      const label = isDown ? "화면 아래로 스크롤" : "화면 위로 스크롤";

      try {
        const topDoc = window.top.document;
        const hudStep = topDoc.getElementById("__sd_hud_last_step");
        if (hudStep) {
          hudStep.textContent = "최근 감지: 📜 " + label + " (" + Math.abs(totalDelta) + "px)";
        }
      } catch (err) {}

      if (typeof window.__screenDemoRecordAction === "function") {
        window.__screenDemoRecordAction({
          kind: "scroll",
          deltaY: totalDelta,
          selector: selector,
          targetHtml: el ? extractTargetHtml(el) : "",
          iframe: getCurrentIframeSelector(),
          tagName: el && el.tagName ? el.tagName.toLowerCase() : "window",
          label: label,
          pageUrl: location.href,
          inModal: Boolean(el && el.closest && el.closest(".ui-dialog, .modal, .layer_pop")),
          clickCoords: coords,
          windowMetrics: getTopWindowMetrics()
        });
      }
    }, 320);
  }, { capture: true, passive: true });

  // Capture Backspace/Delete clearing and Enter key submission inside input / editor fields
  // Attached on window in capture phase so it runs BEFORE page/element keydown handlers (e.g. AI Chat mentiony-content which clears innerText on Enter!)
  window.addEventListener("keydown", function(e) {
    if (!e) return;
    const rawTarget = e.target;
    if (!rawTarget || (rawTarget.closest && rawTarget.closest("#__sd_recorder_hud"))) return;
    let t = rawTarget;
    if (t.classList && t.classList.contains("se-ime")) {
      const seRoot = t.closest(".se-main, .se-container, .editor_area, td, body") || document;
      const seCanvas = seRoot.querySelector && seRoot.querySelector("div.se-contents, [role='textbox'].se-contents");
      if (seCanvas) t = seCanvas;
    } else if (t.closest && t.closest("div.se-contents, [role='textbox'].se-contents")) {
      t = t.closest("div.se-contents, [role='textbox'].se-contents");
    }
    const tag = (t && t.tagName ? t.tagName : "").toLowerCase();
    const isSeEditor = Boolean(t && t.classList && t.classList.contains("se-contents"));
    const isEditable = Boolean(t && (t.isContentEditable || isSeEditor || (tag === "body" && !isTopWindow)));
    const isPromptEditable = isPromptOrSingleLineEditable(t);
    const isInputField = tag === "input" || tag === "textarea" || isEditable;

    const isProxyTarget = isHiddenImeProxyInput(t) || (lastTypedIsProxy && lastTypedElement === t);

    if (isProxyTarget) {
      if ((e.ctrlKey || e.metaKey) && !e.altKey) {
        if (e.code === "KeyA" || (e.key || "").toLowerCase() === "a") {
          proxySelectAllPending = true;
          return;
        }
        if ((e.code === "KeyX" || (e.key || "").toLowerCase() === "x") && proxySelectAllPending) {
          proxyCommittedBuffer = "";
          proxyComposingText = "";
          isProxyComposing = false;
          proxySelectAllPending = false;
          lastTypedValue = "";
          lastTypedHadDeletion = true;
          lastProxyKeydownDeleteAt = Date.now();
          return;
        }
      } else if (/^Arrow|^Home|^End|^Page|^Escape$/.test(e.key || "")) {
        proxySelectAllPending = false;
      }
    }

    if (isEditable && !isPromptEditable && lastTypedElement !== t && lastEditorBaselineElement !== t) {
      lastEditorBaselineElement = t;
      lastEditorBaselineParas = getEditorParagraphs(t);
    }

    if ((e.key === "Backspace" || e.key === "Delete") && isInputField) {
      const typeAttr = ((t.getAttribute && t.getAttribute("type")) || "").toLowerCase();
      if (
        typeAttr === "checkbox" ||
        typeAttr === "radio" ||
        typeAttr === "button" ||
        typeAttr === "submit" ||
        typeAttr === "reset" ||
        typeAttr === "file" ||
        typeAttr === "image" ||
        typeAttr === "hidden"
      ) {
        return;
      }
      if (lastTypedElement && lastTypedElement !== t) {
        flushPendingType();
      }
      lastTypedElement = t;
      if (isProxyTarget) {
        lastTypedIsProxy = true;
        const domHasVal = Boolean(rawTarget && rawTarget.value !== undefined && String(rawTarget.value).length > 0);
        if (proxySelectAllPending) {
          proxyCommittedBuffer = "";
          proxyComposingText = "";
          isProxyComposing = false;
          proxySelectAllPending = false;
          lastTypedValue = "";
          lastTypedHadDeletion = true;
          lastProxyKeydownDeleteAt = Date.now();
        } else if (!domHasVal && !isProxyComposing) {
          // Proxy input value is already empty after the editor consumed prior chars,
          // so browser does not fire 'input(deleteContentBackward)' — trim buffer directly here.
          if (e.key === "Backspace") {
            if (e.ctrlKey || e.metaKey) {
              proxyCommittedBuffer = proxyCommittedBuffer.replace(/[^\\s\\n]+[ \\t]*$|\\n$/, "");
            } else if (proxyCommittedBuffer.length > 0) {
              proxyCommittedBuffer = proxyCommittedBuffer.slice(0, -1);
            }
          }
          lastTypedValue = proxyCommittedBuffer;
          lastProxyKeydownDeleteAt = Date.now();
          if (!proxyCommittedBuffer) {
            lastTypedHadDeletion = true;
          }
        }
        try {
          const topDoc = window.top.document;
          const hudStep = topDoc.getElementById("__sd_hud_last_step");
          if (hudStep) {
            const lbl = buildHumanLabel(t);
            hudStep.textContent = lastTypedValue
              ? "최근 감지: ⌨️ " + lbl + " 입력 중: '" + lastTypedValue.replace(/\\n/g, "↵").slice(-20) + "'"
              : "최근 감지: ⌨️ " + lbl + " 내용 지움(⌫ 백스페이스)";
          }
        } catch (err) {}
        return;
      }
      lastTypedHadDeletion = true;
      setTimeout(function() {
        if (lastTypedElement === t) {
          lastTypedValue = readEditableValue(t, rawTarget, true);
        }
      }, 0);
      return;
    }

    if (e.key === "Tab") {
      lastFormEnterEl = null;
      lastFormEnterTime = 0;
    }

    if (
      (e.key === "Enter" || e.keyCode === 13 || e.code === "Enter") &&
      !e.shiftKey &&
      tag === "input"
    ) {
      const formEnterTypeAttr = ((t.getAttribute && t.getAttribute("type")) || "").toLowerCase();
      if (
        formEnterTypeAttr !== "checkbox" &&
        formEnterTypeAttr !== "radio" &&
        formEnterTypeAttr !== "button" &&
        formEnterTypeAttr !== "submit" &&
        formEnterTypeAttr !== "reset" &&
        formEnterTypeAttr !== "file" &&
        formEnterTypeAttr !== "image" &&
        formEnterTypeAttr !== "hidden"
      ) {
        lastFormEnterEl = t;
        lastFormEnterTime = Date.now();
      }
    }

    if ((e.key === "Enter" || e.keyCode === 13) && !e.shiftKey) {
      if (isProxyTarget) {
        if (lastTypedElement && lastTypedElement !== t) {
          flushPendingType();
        }
        lastTypedElement = t;
        lastTypedIsProxy = true;
        if (!e.isComposing && !isProxyComposing) {
          proxyCommittedBuffer += "\\n";
          proxyNewlineCommittedForKeydown = true;
        } else {
          proxyNewlineCommittedForKeydown = false;
        }
        return;
      }
      // Flush on Enter for single-line <input> and prompt/chat contenteditable fields (e.g. AI Chat mentiony-content)
      // even if Korean IME composition is active (e.isComposing), because chat/search handlers often submit & clear DOM on Enter keydown!
      // For multi-line <textarea>/rich editors (.se-contents, .ProseMirror), observe DOM reaction or insert newline.
      if (tag === "input" || isPromptEditable) {
        const typeAttr = ((t.getAttribute && t.getAttribute("type")) || "").toLowerCase();
        if (
          typeAttr === "checkbox" ||
          typeAttr === "radio" ||
          typeAttr === "button" ||
          typeAttr === "submit" ||
          typeAttr === "reset" ||
          typeAttr === "file" ||
          typeAttr === "image" ||
          typeAttr === "hidden"
        ) {
          return;
        }
        if (lastTypedElement && lastTypedElement !== t) {
          flushPendingType();
        }
        lastTypedElement = t;
        const curVal = readEditableValue(t, rawTarget, false);
        if (curVal) {
          lastTypedValue = curVal;
        }
        if (lastTypedValue) {
          lastTypedPressEnter = true;
          lastKeydownEnterEl = t;
          lastKeydownEnterTime = Date.now();
          flushPendingType();
        }
      } else if (tag === "textarea") {
        const preVal = readEditableValue(t, rawTarget, false) || (lastTypedElement === t ? lastTypedValue : "");
        const preNewlines = (preVal.match(/\\n/g) || []).length;
        if (preVal && preVal.trim()) {
          cancelPendingTextareaEnter();
          const snap = { el: t, preVal, preNewlines, timer: null };
          snap.timer = setTimeout(function() {
            if (!pendingTextareaEnter || pendingTextareaEnter.el !== t) return;
            pendingTextareaEnter = null;
            const isDetached = !t.isConnected;
            const curVal = isDetached ? "" : String(t.value || "");
            const curNewlines = (curVal.match(/\\n/g) || []).length;
            if (!isDetached && curNewlines > snap.preNewlines && curVal.trim().length >= snap.preVal.trim().length) {
              lastTypedElement = t;
              lastTypedValue = curVal;
              lastObservedDomValue = curVal;
            } else if (isDetached || curVal.trim() === "") {
              lastTypedElement = t;
              lastTypedValue = snap.preVal;
              lastTypedPressEnter = true;
              lastKeydownEnterEl = t;
              lastKeydownEnterTime = Date.now();
              lastFormEnterEl = t;
              lastFormEnterTime = Date.now();
              flushPendingType();
            }
          }, 110);
          pendingTextareaEnter = snap;
        }
      }
    }
  }, true);
})();
`;
}

/**
 * Computes smart post-action wait duration by combining transition heuristics
 * with the actual dwell time the user waited before the next recorded interaction.
 */
export function computeSmartPostClickWaitMs(
  ev: RecordedRawEvent,
  nextEv: RecordedRawEvent | undefined,
  isHeavyTransition: boolean,
  paceMultiplier: number
): { ms: number; isAsyncWait: boolean } {
  const scale = (v: number) => Math.round((v * paceMultiplier) / 100) * 100;
  const baselineMs = scale(isHeavyTransition ? 1600 : 1000);
  const label = String(ev.label || "");
  const isAsyncTrigger =
    /보내기|전송|실행|생성|요청|분석|조회|새로고침|저장|상신|발송|결재|등록|승인|완료|제출/.test(label) ||
    Boolean(ev.pressEnter);

  if (nextEv && Number.isFinite(ev.timestamp) && Number.isFinite(nextEv.timestamp)) {
    const rawGapMs = nextEv.timestamp - ev.timestamp;
    if (rawGapMs >= 3000) {
      const capMs = isAsyncTrigger ? 25000 : 8000;
      const factor = isAsyncTrigger ? 0.9 : 0.65;
      const observedMs = Math.min(capMs, Math.round((rawGapMs * factor) / 100) * 100);
      if (observedMs > baselineMs) {
        return { ms: observedMs, isAsyncWait: isAsyncTrigger || observedMs >= 3000 };
      }
    }
  }

  return { ms: baselineMs, isAsyncWait: false };
}

/**
 * Converts raw user demonstration events captured by the Eyedropper Recorder
 * into a clean, well-paced BrowsePlan + Canonical Arrow-Chain Prompt.
 * Preserves 100% of captured DOM selectors & iframes while using AI (or deterministic director rules)
 * to polish descriptions and insert appropriate wait steps between transitions.
 */
export async function refineRecordedEventsIntoPlan(
  events: RecordedRawEvent[],
  targetUrl: string,
  _customTitleHint?: string,
  slugHint?: string,
  directingStyle: "standard" | "fast" | "detailed" = "standard",
  capturedViewport: { width: number; height: number } = { width: 1920, height: 1080 },
  capturedWindowBounds?: WindowBounds
): Promise<{
  plan: BrowsePlan;
  suggestedSlug: string;
  canonicalPrompt: string;
  explanation: string;
}> {
  const paceMultiplier = directingStyle === "fast" ? 0.7 : directingStyle === "detailed" ? 1.4 : 1.0;
  const scaleMs = (baseMs: number) => Math.round((baseMs * paceMultiplier) / 100) * 100;

  // 1. Build deterministic baseline actions preserving exact captured selectors & iframes
  const actions: BrowsePlanAction[] = [
    {
      type: "wait",
      ms: scaleMs(1500),
      description: "초기 그룹웨어 메인 화면 렌더링 및 상태 안정화 대기",
    },
  ];

  const promptSteps: string[] = [];

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];

    if (ev.kind === "hover") {
      const desc = `${ev.label}`;
      promptSteps.push(desc);
      actions.push({
        type: "hover",
        selector: ev.selector,
        iframe: ev.iframe,
        description: desc,
        recordedByEyedropper: true,
        targetHtml: ev.targetHtml,
      });
      actions.push({
        type: "wait",
        ms: scaleMs(600),
        description: "마우스 호버 후 하위 버튼 노출 대기",
      });
    } else if (ev.kind === "dragAndDrop" && ev.sourceSelector && ev.targetSelector) {
      const desc = `${ev.label}`;
      promptSteps.push(desc);
      actions.push({
        type: "dragAndDrop",
        sourceSelector: ev.sourceSelector,
        targetSelector: ev.targetSelector,
        iframe: ev.iframe,
        ...(ev.dragFromCoords ? { dragFromCoords: ev.dragFromCoords } : {}),
        ...(ev.dragToCoords ? { dragToCoords: ev.dragToCoords } : {}),
        description: desc,
        recordedByEyedropper: true,
        targetHtml: ev.targetHtml,
      });
      actions.push({
        type: "wait",
        ms: scaleMs(1200),
        description: "드래그 앤 드롭 반영 대기",
      });
    } else if (ev.kind === "type" && ev.text !== undefined) {
      const formattedText = ev.text.replace(/\n/g, " ↵ ");
      const desc =
        ev.text === ""
          ? `${ev.label} 내용 지우기 (백스페이스)${ev.pressEnter ? " 후 엔터(Enter)" : ""}`
          : `${ev.label}에 '${formattedText}' 입력${ev.pressEnter ? " 후 엔터(Enter)" : ""}`;
      promptSteps.push(desc);
      actions.push({
        type: "type",
        selector: ev.selector,
        iframe: ev.iframe,
        text: ev.text,
        ...(ev.inputMode === "paste" ? { inputMode: "paste" as const } : {}),
        ...(ev.pressEnter ? { pressEnter: true } : {}),
        ...(ev.editorParaIndex !== undefined ? { editorParaIndex: ev.editorParaIndex } : {}),
        ...(ev.editorInsertNewline ? { editorInsertNewline: true } : {}),
        ...(ev.cursorOffset ? { cursorOffset: ev.cursorOffset } : {}),
        ...(ev.clickCoords ? { clickCoords: ev.clickCoords } : {}),
        description: desc,
        recordedByEyedropper: true,
        targetHtml: ev.targetHtml,
      });
      actions.push({
        type: "wait",
        ms: scaleMs(900),
        description: "입력 텍스트 확인 여유 대기",
      });
    } else if (ev.kind === "upload") {
      const fileLabel = ev.text || (ev.filePath ? path.basename(ev.filePath.split("|")[0]) : "첨부파일");
      const desc = ev.label.includes("첨부") ? ev.label : `${ev.label}에 '${fileLabel}' 파일 첨부`;
      promptSteps.push(desc);
      actions.push({
        type: "upload",
        selector: ev.selector,
        iframe: ev.iframe,
        filePath: ev.filePath || ev.text,
        text: fileLabel,
        description: desc,
        recordedByEyedropper: true,
        targetHtml: ev.targetHtml,
      });
      actions.push({
        type: "wait",
        ms: scaleMs(1400),
        description: "첨부 파일 업로드 및 목록 반영 대기",
      });
    } else if (ev.kind === "rightclick") {
      const desc = ev.label.endsWith("우클릭") ? ev.label : `${ev.label} 우클릭`;
      promptSteps.push(desc);
      actions.push({
        type: "rightclick",
        selector: ev.selector,
        iframe: ev.iframe,
        ...(ev.cursorOffset ? { cursorOffset: ev.cursorOffset } : {}),
        ...(ev.clickCoords ? { clickCoords: ev.clickCoords } : {}),
        description: desc,
        recordedByEyedropper: true,
        targetHtml: ev.targetHtml,
      });
      actions.push({
        type: "wait",
        ms: scaleMs(900),
        description: "우클릭 컨텍스트 메뉴 표시 대기",
      });
    } else if (ev.kind === "dblclick") {
      const desc = ev.label.endsWith("더블클릭") ? ev.label : `${ev.label.replace(/\s*클릭$/, "")} 더블클릭`;
      promptSteps.push(desc);
      actions.push({
        type: "dblclick",
        selector: ev.selector,
        iframe: ev.iframe,
        ...(ev.cursorOffset ? { cursorOffset: ev.cursorOffset } : {}),
        ...(ev.clickCoords ? { clickCoords: ev.clickCoords } : {}),
        description: desc,
        recordedByEyedropper: true,
        targetHtml: ev.targetHtml,
      });
      actions.push({
        type: "wait",
        ms: scaleMs(1000),
        description: `${desc} 반응 및 하위 노드 로드 대기`,
      });
    } else if (ev.kind === "scroll") {
      const desc = ev.label || (ev.deltaY && ev.deltaY > 0 ? "화면 아래로 스크롤" : "화면 위로 스크롤");
      promptSteps.push(desc);
      actions.push({
        type: "scroll",
        deltaY: ev.deltaY || 300,
        selector: ev.selector || undefined,
        iframe: ev.iframe,
        ...(ev.clickCoords ? { clickCoords: ev.clickCoords } : {}),
        description: desc,
        recordedByEyedropper: true,
        targetHtml: ev.targetHtml,
      });
      actions.push({
        type: "wait",
        ms: scaleMs(600),
        description: "스크롤 후 화면 렌더링 안정화 대기",
      });
    } else if (ev.kind === "closePopup") {
      const desc = ev.label || "열린 팝업 창 닫고 부모 창으로 복귀";
      promptSteps.push(desc);
      actions.push({
        type: "closePopup",
        description: desc,
        recordedByEyedropper: true,
      });
      actions.push({
        type: "wait",
        ms: scaleMs(600),
        description: "부모 창 복귀 후 화면 안정화 대기",
      });
    } else {
      // If a native <select> was clicked to open the dropdown and immediately followed by selecting an option (change event),
      // skip the bare opening click so Playwright directly executes selectOption(...) on the <select>.
      if (ev.tagName === "select" && !ev.text && events[i + 1]?.tagName === "select" && events[i + 1]?.text) {
        continue;
      }

      const desc = ev.label.endsWith("선택") ? ev.label : `${ev.label} 클릭`;
      promptSteps.push(desc);
      actions.push({
        type: "click",
        selector: ev.selector,
        iframe: ev.iframe,
        ...(ev.text ? { text: ev.text } : {}),
        ...(ev.cursorOffset ? { cursorOffset: ev.cursorOffset } : {}),
        ...(ev.clickCoords ? { clickCoords: ev.clickCoords } : {}),
        description: desc,
        recordedByEyedropper: true,
        targetHtml: ev.targetHtml,
      });

      // Determine smart wait duration based on transition type AND actual observed user dwell time
      const isHeavyTransition =
        /작성|등록|상신|저장|발송|결재분류|결재선|검색|전자결재|일정관리|자원예약|문서관리|게시판|공지사항|전자우편|받은메일|사내쪽지|쪽지쓰기|메일\s*쓰기|위키|스마트워크|주소록|조직도|확인/.test(ev.label) ||
        Boolean(ev.targetHtml && /GwMainMenu\.fn\.goPage|GwMainMenu\.fn\.openDropMenu/i.test(ev.targetHtml));
      const { ms: smartWaitMs, isAsyncWait } = computeSmartPostClickWaitMs(
        ev,
        events[i + 1],
        isHeavyTransition,
        paceMultiplier
      );
      actions.push({
        type: "wait",
        ms: smartWaitMs,
        description: isAsyncWait
          ? `${ev.label} 후 비동기 응답/처리 완료 대기`
          : isHeavyTransition
          ? `${ev.label} 클릭 후 화면/팝업 전환 대기`
          : `${ev.label} 반응 대기`,
      });
    }
  }

  actions.push({
    type: "wait",
    ms: scaleMs(2000),
    description: "최종 시연 결과 화면 클로즈업 확인 대기",
  });

  const canonicalPrompt = promptSteps.join(" -> ");
  let suggestedSlug = (slugHint || "").trim();
  const explanation = `💧 [스포이드 시범 감지 완료] 사용자가 브라우저에서 직접 시연한 ${events.length}개의 실제 동작(클릭·호버·입력·드래그)에서 실제 HTML 태그 속성과 DOM 트리 경로를 추출하여 즉시 촬영 대본으로 변환했습니다.`;

  if (!suggestedSlug) {
    suggestedSlug = `live-demo-${Date.now().toString().slice(-6)}`;
  }

  const rawPlan: BrowsePlan = {
    url: targetUrl,
    viewport: capturedViewport,
    ...(capturedWindowBounds ? { windowBounds: capturedWindowBounds } : {}),
    requiresLogin: true,
    recordedByEyedropper: true,
    actions,
  };

  const { plan: sanitizedPlan } = sanitizeBrowsePlan(rawPlan);

  return {
    plan: sanitizedPlan,
    suggestedSlug,
    canonicalPrompt,
    explanation,
  };
}
