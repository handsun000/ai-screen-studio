import { chromium } from "playwright";
import { ActionRecorderService, getInjectedEyedropperScript, refineRecordedEventsIntoPlan } from "../src/services/actionRecorderService";
import { sanitizeBrowsePlan } from "../src/services/planSanitizer";

async function testScrollCapture() {
  console.log("=== Testing Scroll Capture & Iframe Playback Pipeline ===");

  // 1. Simulate recorded raw scroll events into ActionRecorderService
  const service = new ActionRecorderService();

  // First scroll downward 300px
  (service as any).recordRawEvent({
    kind: "scroll",
    deltaY: 300,
    selector: ".dynatree-container",
    targetHtml: '<div class="dynatree-container">...</div>',
    label: "화면 아래로 스크롤",
    clickCoords: { x: 500, y: 400 },
  });

  // Second micro scroll within 400ms on same container & frame (should be accumulated)
  (service as any).recordRawEvent({
    kind: "scroll",
    deltaY: 150,
    selector: ".dynatree-container",
    targetHtml: '<div class="dynatree-container">...</div>',
    label: "화면 아래로 스크롤",
    clickCoords: { x: 500, y: 400 },
  });

  // Third scroll within 400ms BUT in a different iframe (must NOT merge into previous event!)
  (service as any).recordRawEvent({
    kind: "scroll",
    deltaY: 220,
    selector: "#chat_scroll",
    iframe: "iframe#chat_iframe",
    targetHtml: '<div id="chat_scroll">...</div>',
    label: "화면 아래로 스크롤",
    clickCoords: { x: 180, y: 300 },
  });

  // Fourth scroll upward after waiting 900ms (should be separate step)
  await new Promise((r) => setTimeout(r, 900));
  (service as any).recordRawEvent({
    kind: "scroll",
    deltaY: -200,
    selector: "",
    targetHtml: "",
    label: "화면 위로 스크롤",
    clickCoords: { x: 800, y: 600 },
  });

  const status = service.getStatus();
  console.log(`Captured events count: ${status.events.length} (expected 3)`);
  if (status.events.length !== 3) {
    throw new Error(`Expected 3 scroll events, but got ${status.events.length}`);
  }
  if (status.events[0].deltaY !== 450) {
    throw new Error(`Expected accumulated deltaY 450, got ${status.events[0].deltaY}`);
  }
  if (status.events[1].iframe !== "iframe#chat_iframe" || status.events[1].deltaY !== 220) {
    throw new Error(`Expected separate iframe scroll event (deltaY=220), got ${JSON.stringify(status.events[1])}`);
  }
  if (status.events[2].deltaY !== -200) {
    throw new Error(`Expected deltaY -200, got ${status.events[2].deltaY}`);
  }

  // 2. Convert to BrowsePlan via refineRecordedEventsIntoPlan & check sanitizeBrowsePlan
  const { plan } = await refineRecordedEventsIntoPlan(
    status.events,
    "https://example.com/test",
    undefined,
    "scroll-test"
  );
  const scrollActions = plan.actions.filter((a) => a.type === "scroll");
  if (scrollActions.length !== 3) {
    throw new Error(`Expected 3 scroll actions in plan, got ${scrollActions.length}`);
  }
  const { plan: sanitized } = sanitizeBrowsePlan(plan);
  const sanitizedScrolls = sanitized.actions.filter((a) => a.type === "scroll");
  if (sanitizedScrolls.length !== 3) {
    throw new Error(`Sanitizer dropped scroll actions! Got ${sanitizedScrolls.length}`);
  }

  // 3. Real Playwright browser test: nested scroll measurement + right-side iframe scroll
  const injectedScript = getInjectedEyedropperScript();
  // Ensure injected script compiles cleanly
  new Function(injectedScript);

  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const captured: any[] = [];
    await context.exposeBinding("__screenDemoRecordAction", (_source: any, payload: any) => {
      if (payload && payload.kind === "scroll") {
        captured.push(payload);
      }
    });
    await context.addInitScript({ content: injectedScript });

    const page = await context.newPage();

    // 3a. Nested scroll test: #outer_scroll (scrollTop=200) wrapping #inner_scroll (scrollTop=0)
    const nestedHtml = `
      <html><body style="margin:0;">
        <div id="outer_scroll" style="width:500px;height:400px;overflow-y:auto;border:1px solid #333;">
          <div style="height:200px;">Top Spacer</div>
          <div id="inner_scroll" style="width:350px;height:150px;overflow-y:auto;border:1px solid blue;">
            <div style="height:500px;">Inner Content</div>
          </div>
          <div style="height:600px;">Bottom Spacer</div>
        </div>
      </body></html>
    `;
    await page.goto("data:text/html;charset=utf-8," + encodeURIComponent(nestedHtml));
    await page.evaluate(() => {
      document.getElementById("outer_scroll")!.scrollTop = 200;
      document.getElementById("inner_scroll")!.scrollTop = 0;
    });
    await page.waitForTimeout(150);

    const innerBox = await page.locator("#inner_scroll").boundingBox();
    if (!innerBox) throw new Error("Missing #inner_scroll box");
    await page.mouse.move(innerBox.x + 80, innerBox.y + 60);

    // Wheel UP while cursor is inside #inner_scroll (whose scrollTop === 0) -> browser must scroll #outer_scroll!
    await page.mouse.wheel(0, -120);
    await page.waitForTimeout(550);
    const lenAfterUp = captured.length;
    if (lenAfterUp !== 1 || !captured[0].selector.includes("#outer_scroll")) {
      const tops = await page.evaluate(() => ({
        outer: document.getElementById("outer_scroll")?.scrollTop,
        inner: document.getElementById("inner_scroll")?.scrollTop,
        installed: (window as any).__sdEyedropperInstalled,
      }));
      throw new Error(`Expected wheel-up inside at-top #inner_scroll to record #outer_scroll, got captured=${JSON.stringify(captured)} tops=${JSON.stringify(tops)}`);
    }
    console.log("  ✓ Nested wheel-up at inner top recorded outer container:", captured[0].selector);

    // Re-locate #inner_scroll after #outer_scroll moved it on screen, then wheel DOWN inside #inner_scroll -> must record #inner_scroll!
    const innerBoxAfter = await page.locator("#inner_scroll").boundingBox();
    if (!innerBoxAfter) throw new Error("Missing #inner_scroll box after outer scroll");
    await page.mouse.move(innerBoxAfter.x + 80, innerBoxAfter.y + 60);
    await page.mouse.wheel(0, 120);
    await page.waitForTimeout(550);
    const lenAfterDown = captured.length;
    if (lenAfterDown !== 2 || !captured[1].selector.includes("#inner_scroll")) {
      throw new Error(`Expected wheel-down inside #inner_scroll to record #inner_scroll, got: ${JSON.stringify(captured[1])}`);
    }
    console.log("  ✓ Nested wheel-down inside inner box recorded inner container:", captured[1].selector);

    // 3b. Right-side same-origin iframe (srcdoc) scroll isolation test (main page tall + right-side iframe#chat_iframe)
    captured.length = 0;
    const iframeSrcDoc = `
      <html><body style="margin:0;">
        <div id="chat_scroll" style="height:100vh;overflow-y:auto;padding:12px;">
          <div data-message-id="msg-ephemeral-123" style="height:1400px;">
            <p id="chat_top">Top of chat</p>
            <p style="margin-top:900px;">Bottom of chat</p>
          </div>
        </div>
      </body></html>
    `.replace(/"/g, "&quot;");
    const parentHtml = `
      <html><body style="margin:0;">
        <div style="height:2200px;width:700px;padding:20px;">Main Portal Content</div>
        <iframe id="chat_iframe" srcdoc="${iframeSrcDoc}"
          style="position:fixed;right:20px;top:20px;width:420px;height:600px;border:1px solid #999;"></iframe>
      </body></html>
    `;
    await page.goto("data:text/html;charset=utf-8," + encodeURIComponent(parentHtml));
    await page.waitForTimeout(400);

    const frameBox = await page.locator("iframe#chat_iframe").boundingBox();
    if (!frameBox) throw new Error("Missing iframe#chat_iframe box");

    // Simulate wheel inside iframe#chat_iframe
    await page.mouse.move(frameBox.x + 180, frameBox.y + 300);
    await page.mouse.wheel(0, 240);
    await page.waitForTimeout(550);

    if (captured.length !== 1) {
      throw new Error(`Expected 1 captured iframe scroll, got ${captured.length}`);
    }
    const iframeScrollEvt = captured[0];
    if (iframeScrollEvt.iframe !== "iframe#chat_iframe") {
      throw new Error(`Expected iframe="iframe#chat_iframe", got ${iframeScrollEvt.iframe}`);
    }
    if (!iframeScrollEvt.selector.includes("#chat_scroll") || iframeScrollEvt.selector.includes("data-message-id")) {
      throw new Error(`Expected stable #chat_scroll selector without ephemeral data-message-id, got: ${iframeScrollEvt.selector}`);
    }
    const mainWinYAfterCapture = await page.evaluate(() => window.scrollY);
    if (mainWinYAfterCapture !== 0) {
      throw new Error(`Expected main window.scrollY === 0 after iframe scroll, got ${mainWinYAfterCapture}`);
    }
    console.log("  ✓ Right-side iframe scroll captured:", {
      iframe: iframeScrollEvt.iframe,
      selector: iframeScrollEvt.selector,
      clickCoords: iframeScrollEvt.clickCoords,
    });

    // Simulate iframe coordinate translation when selector is stale -> main window MUST stay 0 while iframe scrolls
    const fEl = await page.locator("iframe#chat_iframe").elementHandle();
    const cf = await fEl?.contentFrame();
    const box = await fEl?.boundingBox();
    if (!cf || !box) throw new Error("Missing iframe handle");
    const targetX = Math.round(box.x + iframeScrollEvt.clickCoords.x);
    const targetY = Math.round(box.y + iframeScrollEvt.clickCoords.y);
    const beforeIframeScrollTop = await cf.evaluate(() => document.getElementById("chat_scroll")!.scrollTop);
    await page.mouse.move(targetX, targetY);
    await page.mouse.wheel(0, -140);
    await page.waitForTimeout(200);
    const afterIframeScrollTop = await cf.evaluate(() => document.getElementById("chat_scroll")!.scrollTop);
    const mainWinYAfterReplay = await page.evaluate(() => window.scrollY);
    if (afterIframeScrollTop >= beforeIframeScrollTop || mainWinYAfterReplay !== 0) {
      throw new Error(
        `Iframe scroll translation failed! iframeTop: ${beforeIframeScrollTop}->${afterIframeScrollTop}, mainY: ${mainWinYAfterReplay}`
      );
    }
    console.log(`  ✓ Translated iframe replay scrolled iframe (${beforeIframeScrollTop} -> ${afterIframeScrollTop}) with main window scrollY=${mainWinYAfterReplay}`);
  } finally {
    await browser.close();
  }

  console.log("✅ All scroll capture & iframe playback tests PASSED successfully!");
  process.exit(0);
}

testScrollCapture().catch((err) => {
  console.error("❌ Test failed:", err);
  process.exit(1);
});
