import { ActionRecorderService, refineRecordedEventsIntoPlan } from "../src/services/actionRecorderService";
import { sanitizeBrowsePlan } from "../src/services/planSanitizer";

async function testScrollCapture() {
  console.log("=== Testing Scroll Capture Pipeline ===");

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

  // Second micro scroll within 400ms (should be accumulated)
  (service as any).recordRawEvent({
    kind: "scroll",
    deltaY: 150,
    selector: ".dynatree-container",
    targetHtml: '<div class="dynatree-container">...</div>',
    label: "화면 아래로 스크롤",
    clickCoords: { x: 500, y: 400 },
  });

  // Third scroll upward after waiting 900ms (should be separate step)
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
  console.log(`Captured events count: ${status.events.length}`);
  if (status.events.length !== 2) {
    throw new Error(`Expected 2 merged scroll events, but got ${status.events.length}`);
  }
  console.log(`Event 1 deltaY: ${status.events[0].deltaY} (expected 450)`);
  if (status.events[0].deltaY !== 450) {
    throw new Error(`Expected accumulated deltaY 450, got ${status.events[0].deltaY}`);
  }
  console.log(`Event 2 deltaY: ${status.events[1].deltaY} (expected -200)`);
  if (status.events[1].deltaY !== -200) {
    throw new Error(`Expected deltaY -200, got ${status.events[1].deltaY}`);
  }

  // 2. Convert to BrowsePlan via refineRecordedEventsIntoPlan
  const { plan } = await refineRecordedEventsIntoPlan(
    status.events,
    "https://example.com/test",
    undefined,
    "scroll-test"
  );
  console.log(`Generated BrowsePlan actions count: ${plan.actions.length}`);

  const scrollActions = plan.actions.filter((a) => a.type === "scroll");
  console.log(`Scroll actions count in BrowsePlan: ${scrollActions.length} (expected 2)`);
  if (scrollActions.length !== 2) {
    throw new Error(`Expected 2 scroll actions in plan, got ${scrollActions.length}`);
  }

  console.log("Action 1:", {
    type: scrollActions[0].type,
    deltaY: scrollActions[0].deltaY,
    selector: scrollActions[0].selector,
    clickCoords: scrollActions[0].clickCoords,
    desc: scrollActions[0].description,
  });

  console.log("Action 2:", {
    type: scrollActions[1].type,
    deltaY: scrollActions[1].deltaY,
    selector: scrollActions[1].selector,
    clickCoords: scrollActions[1].clickCoords,
    desc: scrollActions[1].description,
  });

  // 3. Test sanitizeBrowsePlan preservation
  const { plan: sanitized } = sanitizeBrowsePlan(plan);
  const sanitizedScrolls = sanitized.actions.filter((a) => a.type === "scroll");
  if (sanitizedScrolls.length !== 2) {
    throw new Error(`Sanitizer dropped scroll actions! Got ${sanitizedScrolls.length}`);
  }

  console.log("✅ All scroll capture tests PASSED successfully!");
}

testScrollCapture().catch((err) => {
  console.error("❌ Test failed:", err);
  process.exit(1);
});
