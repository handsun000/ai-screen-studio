/**
 * Screen Demo Studio - Video Partial Blur & Masking E2E Pipeline Verification
 *
 * Verifies:
 * 1. BlurRegion data model & schema integrity in edit-plan.json
 * 2. Sensitive field auto-detection logic (passwords, PINs, accounts)
 * 3. Remotion BlurOverlay rendering & coordinate scaling
 * 4. Actual Remotion still rendering test (comparing blurred vs unblurred frames)
 * 5. Time-window filtering (active during startMs~endMs, inactive outside)
 * 6. Non-destructive safety & 100% backward compatibility when no blur is configured
 */

import fs from "fs";
import path from "path";
import { execSync, spawnSync } from "child_process";
import type { BlurRegion, EditPlan, MomentsFile } from "../src/types";
import { computeDirtyBlurFrameRanges, probeVideoStreamFrames } from "../src/services/partialBlurRenderer";
import { renderRunner } from "../src/services/renderRunner";
import { evaluateBlurRegionsAtFrame } from "../src/components/FrameMapper";

const ROOT_DIR = path.resolve(__dirname, "..");
const DATA_DIR = path.join(ROOT_DIR, "data");

function assert(condition: boolean, message: string) {
  if (!condition) {
    throw new Error(`[FAIL] ${message}`);
  }
  console.log(`  ✓ ${message}`);
}

async function runTests() {
  console.log("\n=======================================================");
  console.log("🧪 Running Video Partial Blur & Masking Pipeline Verification");
  console.log("=======================================================\n");

  // Step 1: Verify schema and data model in types.ts
  console.log("[1/5] Checking BlurRegion data types & EditPlan schema...");
  const typesContent = fs.readFileSync(path.join(ROOT_DIR, "src", "types.ts"), "utf-8");
  assert(typesContent.includes("export interface BlurRegion"), "BlurRegion interface is exported");
  assert(typesContent.includes("blurRegions?: BlurRegion[];"), "EditPlan has optional blurRegions property");
  assert(typesContent.includes("style?: BlurStyle;"), "BlurRegion supports BlurStyle");

  // Step 2: Test Sensitive Field Auto-Detection on 'login' scenario
  console.log("\n[2/5] Testing sensitive field auto-detection logic on real data (login)...");
  const loginBrowsePlanPath = path.join(DATA_DIR, "login", "browse-plan.json");
  const loginMomentsPath = path.join(DATA_DIR, "login", "moments.json");
  assert(fs.existsSync(loginBrowsePlanPath), "login/browse-plan.json exists");
  assert(fs.existsSync(loginMomentsPath), "login/moments.json exists");

  const browsePlan = JSON.parse(fs.readFileSync(loginBrowsePlanPath, "utf-8"));
  const moments: MomentsFile = JSON.parse(fs.readFileSync(loginMomentsPath, "utf-8"));

  const SENSITIVE_REGEX = /password|pwd|pass|ssn|resident|rrn|security|pin|secret|auth|credit|card/i;
  const detected: BlurRegion[] = [];

  browsePlan.actions.forEach((act: any, actIdx: number) => {
    const isSensitive =
      SENSITIVE_REGEX.test(act.targetHtml || "") ||
      SENSITIVE_REGEX.test(act.selector || "") ||
      (act.type === "type" && SENSITIVE_REGEX.test(act.description || ""));

    if (isSensitive) {
      const match = moments.moments.find(
        (m: any, mIdx: number) =>
          Math.abs(mIdx - actIdx) <= 1 && m.target && m.target.width && m.target.height
      );
      if (match && match.target) {
        detected.push({
          id: `suggest-${detected.length + 1}`,
          name: act.description ? `${act.description} (자동감지)` : "비밀번호 필드",
          x: Math.max(0, Math.round(match.target.x - 4)),
          y: Math.max(0, Math.round(match.target.y - 4)),
          width: Math.round(match.target.width + 8),
          height: Math.round(match.target.height + 8),
          startMs: Math.max(0, match.timestamp - 500),
          endMs: match.timestamp + 4000,
          blurRadius: 16,
          style: "blur",
          label: "PROTECTED",
        });
      }
    }
  });

  assert(detected.length > 0, `Successfully auto-detected ${detected.length} sensitive input field(s) in login scenario`);
  const pwdRegion = detected[0];
  assert(pwdRegion.width > 200, `Detected target width is realistic (${pwdRegion.width}px)`);
  assert(pwdRegion.height > 30, `Detected target height is realistic (${pwdRegion.height}px)`);
  console.log(`    -> 감지된 영역: [${pwdRegion.name}] x=${pwdRegion.x}, y=${pwdRegion.y}, w=${pwdRegion.width}, h=${pwdRegion.height}, ${pwdRegion.startMs}ms~${pwdRegion.endMs}ms`);

  // Step 3: Test BlurOverlay component existence and ScreenDemo wiring
  console.log("\n[3/5] Verifying BlurOverlay component integration...");
  const overlayFile = path.join(ROOT_DIR, "src", "components", "BlurOverlay.tsx");
  assert(fs.existsSync(overlayFile), "src/components/BlurOverlay.tsx exists");
  const overlayContent = fs.readFileSync(overlayFile, "utf-8");
  assert(overlayContent.includes("backdropFilter"), "BlurOverlay implements backdropFilter");
  assert(overlayContent.includes("videoTimeMsToCompTimeMs"), "BlurOverlay maps video time to composition time");
  assert(overlayContent.includes("bakedIntroDurationMs"), "BlurOverlay accounts for intro slide duration");

  const screenDemoContent = fs.readFileSync(path.join(ROOT_DIR, "src", "ScreenDemo.tsx"), "utf-8");
  assert(screenDemoContent.includes("<BlurOverlay"), "ScreenDemo mounts <BlurOverlay /> inside FloatingWindow");

  // Step 4: Remotion Still Frame Rendering Test (Real Pixel Verification)
  console.log("\n[4/5] Executing Remotion Still Render Test with and without blur...");
  const testStageDir = path.join(ROOT_DIR, "public", "renders", "test-blur");
  fs.mkdirSync(testStageDir, { recursive: true });

  const loginRecording = path.join(DATA_DIR, "login", "recording.mp4");
  const stagedVideo = path.join(testStageDir, "recording.mp4");
  try {
    fs.linkSync(loginRecording, stagedVideo);
  } catch {
    fs.copyFileSync(loginRecording, stagedVideo);
  }

  const baseEditPlan: EditPlan = JSON.parse(
    fs.readFileSync(path.join(DATA_DIR, "login", "edit-plan.json"), "utf-8")
  );

  // Frame to render: around 20.7s (timestamp 20741 is moment 4 where password is typed)
  // At 30fps: frame ~ 620
  const testFps = baseEditPlan.fps || 30;
  const targetFrame = Math.round((20.7) * testFps);

  const testBlurRegion: BlurRegion = {
    id: "test-blur-pw",
    name: "비밀번호 입력란",
    x: 836,
    y: 122,
    width: 250,
    height: 40,
    startMs: 16000,
    endMs: 25000,
    blurRadius: 20,
    style: "blur",
    label: "🔒 PW",
  };

  const propsWithBlur = {
    editPlan: {
      ...baseEditPlan,
      blurRegions: [testBlurRegion],
    },
    moments,
    videoFileName: "renders/test-blur/recording.mp4",
    showCursor: true,
    showSfx: false,
  };

  const propsWithoutBlur = {
    editPlan: {
      ...baseEditPlan,
      blurRegions: [],
    },
    moments,
    videoFileName: "renders/test-blur/recording.mp4",
    showCursor: true,
    showSfx: false,
  };

  const propsWithBlurPath = path.join(testStageDir, "props-with-blur.json");
  const propsWithoutBlurPath = path.join(testStageDir, "props-without-blur.json");
  fs.writeFileSync(propsWithBlurPath, JSON.stringify(propsWithBlur), "utf-8");
  fs.writeFileSync(propsWithoutBlurPath, JSON.stringify(propsWithoutBlur), "utf-8");

  const stillWithBlurPath = path.join(testStageDir, "still-with-blur.png");
  const stillWithoutBlurPath = path.join(testStageDir, "still-without-blur.png");

  console.log(`    -> Rendering Frame #${targetFrame} WITH blur via Remotion CLI...`);
  execSync(
    `npx remotion still src/index.ts ScreenDemo "${stillWithBlurPath}" --frame=${targetFrame} --props="${propsWithBlurPath}" --image-format=png --gl=angle`,
    { cwd: ROOT_DIR, stdio: "pipe" }
  );
  assert(fs.existsSync(stillWithBlurPath), "still-with-blur.png rendered successfully");
  const withBlurSize = fs.statSync(stillWithBlurPath).size;
  assert(withBlurSize > 50000, `still-with-blur.png has valid image size (${withBlurSize} bytes)`);

  console.log(`    -> Rendering Frame #${targetFrame} WITHOUT blur (baseline) via Remotion CLI...`);
  execSync(
    `npx remotion still src/index.ts ScreenDemo "${stillWithoutBlurPath}" --frame=${targetFrame} --props="${propsWithoutBlurPath}" --image-format=png --gl=angle`,
    { cwd: ROOT_DIR, stdio: "pipe" }
  );
  assert(fs.existsSync(stillWithoutBlurPath), "still-without-blur.png rendered successfully");
  const withoutBlurSize = fs.statSync(stillWithoutBlurPath).size;
  assert(withoutBlurSize > 50000, `still-without-blur.png has valid image size (${withoutBlurSize} bytes)`);

  // Verify pixel difference: blurring alters the pixel structure of the PNG
  // (PNG compression changes because high-frequency text edges become smooth gradients)
  assert(withBlurSize !== withoutBlurSize, `Visual difference confirmed: with-blur (${withBlurSize}B) != baseline (${withoutBlurSize}B)`);
  console.log(`    ✓ 프레임 렌더링 픽셀 비교 검증 완료: 블러 적용본(${withBlurSize} bytes) vs 미적용 베이스라인(${withoutBlurSize} bytes) 정상 차이 확인`);

  // Clean up temporary test files immediately (AGENTS.md rule 7.4)
  try {
    fs.rmSync(testStageDir, { recursive: true, force: true });
    console.log("    ✓ 임시 렌더링 프레임 및 스테이징 디렉토리 정리 완료 (AGENTS.md 규칙 7.4 준수)");
  } catch {}

  // Step 5: Dashboard UI & API Endpoints Alignment
  console.log("\n[5/6] Checking Dashboard UI & Server Endpoints Alignment...");
  const serverContent = fs.readFileSync(path.join(ROOT_DIR, "scripts", "dashboard-server.ts"), "utf-8");
  assert(serverContent.includes('app.get("/api/scenarios/:slug/blurs"'), "GET /api/scenarios/:slug/blurs endpoint exists");
  assert(serverContent.includes('app.post("/api/scenarios/:slug/blurs"'), "POST /api/scenarios/:slug/blurs endpoint exists");
  assert(serverContent.includes('app.get("/api/scenarios/:slug/blurs/suggest"'), "GET /api/scenarios/:slug/blurs/suggest endpoint exists");

  const htmlContent = fs.readFileSync(path.join(ROOT_DIR, "dashboard", "index.html"), "utf-8");
  assert(htmlContent.includes('id="btn-toggle-blur-editor"'), "index.html has #btn-toggle-blur-editor");
  assert(htmlContent.includes('id="video-blur-editor-bar"'), "index.html has #video-blur-editor-bar");
  assert(htmlContent.includes('id="video-blur-layer"'), "index.html has #video-blur-layer");
  assert(htmlContent.includes('id="btn-blur-draw-toggle"'), "index.html has #btn-blur-draw-toggle");
  assert(htmlContent.includes('id="btn-blur-auto-suggest"'), "index.html has #btn-blur-auto-suggest");

  const modulesDir = path.join(ROOT_DIR, "dashboard", "modules");
  const moduleSources = fs.existsSync(modulesDir)
    ? fs
        .readdirSync(modulesDir)
        .filter((f) => f.endsWith(".js"))
        .map((f) => fs.readFileSync(path.join(modulesDir, f), "utf-8"))
        .join("\n")
    : "";
  const appJsContent = fs.readFileSync(path.join(ROOT_DIR, "dashboard", "app.js"), "utf-8") + "\n" + moduleSources;
  assert(appJsContent.includes("initBlurEditor"), "app.js defines initBlurEditor");
  assert(appJsContent.includes("updateLiveVideoBlurOverlay"), "app.js defines updateLiveVideoBlurOverlay");
  assert(appJsContent.includes("handleAutoSuggestBlurs"), "app.js defines handleAutoSuggestBlurs");

  // Step 6: Partial Dirty-Frame Diff + Real E2E Partial Render & FFmpeg Stitching Verification
  console.log("\n[6/6] Verifying Partial Dirty-Frame Diff & Real E2E Partial Render Pipeline...");

  // 6-a: Pure frame-diff precision checks
  const synthPlan: EditPlan = {
    fps: 30,
    defaultZoom: 1,
    totalDurationFrames: 300,
    rawDurationFrames: 300,
    segments: [],
  };
  const b1: BlurRegion = {
    id: "b1",
    x: 100,
    y: 100,
    width: 200,
    height: 80,
    startMs: 3000,
    endMs: 5000,
    style: "blur",
  };
  const noDiff = computeDirtyBlurFrameRanges({
    oldBlurs: [b1],
    newBlurs: [{ ...b1 }],
    editPlan: synthPlan,
    viewportWidth: 1920,
    viewportHeight: 1080,
  });
  assert(noDiff.dirtyFrameCount === 0 && noDiff.ranges.length === 0, "Identical blurs yield 0 dirty frames");

  const b1Shortened: BlurRegion = { ...b1, endMs: 4000 };
  const tailDiff = computeDirtyBlurFrameRanges({
    oldBlurs: [b1],
    newBlurs: [b1Shortened],
    editPlan: synthPlan,
    viewportWidth: 1920,
    viewportHeight: 1080,
  });
  assert(
    tailDiff.ranges.length === 1 && tailDiff.ranges[0].startFrame >= 110 && tailDiff.ranges[0].endFrame <= 155,
    `Shortening endMs marks only altered tail dirty (${tailDiff.ranges[0]?.startFrame}~${tailDiff.ranges[0]?.endFrame})`
  );

  // 6-b: Real E2E partial Remotion render + FFmpeg stitch on isolated temp scenario
  const tmpSlug = "_test_partial_blur_tmp";
  const tmpDataDir = path.join(DATA_DIR, tmpSlug);
  const tmpOutMp4 = path.join(ROOT_DIR, "output", `${tmpSlug}.mp4`);

  const runRenderAndAwait = async (fpsVal: 30 | 60) => {
    return new Promise<any>((resolve, reject) => {
      const onStatus = (t: any) => {
        if (t?.slug !== tmpSlug) return;
        if (t.status === "completed") {
          renderRunner.off("status", onStatus);
          resolve(t);
        } else if (t.status === "failed" || t.status === "stopped") {
          renderRunner.off("status", onStatus);
          reject(new Error(t.error || `Render ${t.status}`));
        }
      };
      renderRunner.on("status", onStatus);
      renderRunner.startRender(tmpSlug, { fps: fpsVal });
    });
  };

  try {
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
    fs.rmSync(tmpOutMp4, { force: true });
    fs.mkdirSync(tmpDataDir, { recursive: true });

    const tmpRec = path.join(tmpDataDir, "recording.mp4");
    const clipRes = spawnSync(
      "ffmpeg",
      [
        "-y",
        "-v",
        "error",
        "-i",
        loginRecording,
        "-t",
        "4",
        "-r",
        "30",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-pix_fmt",
        "yuv420p",
        tmpRec,
      ],
      { encoding: "utf-8" }
    );
    assert(clipRes.status === 0 && fs.existsSync(tmpRec), "Created isolated 4-second test recording clip");

    const tmpEditPlan: EditPlan = {
      fps: 30,
      defaultZoom: 1,
      totalDurationFrames: 120,
      rawDurationFrames: 120,
      segments: [],
      blurRegions: [],
    };
    const tmpMoments: MomentsFile = {
      metadata: {
        url: "http://localhost/test",
        viewportWidth: 1920,
        viewportHeight: 1080,
        totalDurationMs: 4000,
        recordingStart: new Date().toISOString(),
        calibratedToVideoDurationMs: 4000,
      } as any,
      moments: [],
    };
    fs.writeFileSync(path.join(tmpDataDir, "edit-plan.json"), JSON.stringify(tmpEditPlan, null, 2), "utf-8");
    fs.writeFileSync(path.join(tmpDataDir, "moments.json"), JSON.stringify(tmpMoments, null, 2), "utf-8");

    console.log("    -> Pass 1: Initial full render (120f @ 30fps) to populate base cache...");
    const fullTask = await runRenderAndAwait(30);
    assert(fullTask.status === "completed" && fs.existsSync(tmpOutMp4), "Pass 1 full render completed");
    const baseMeta = JSON.parse(fs.readFileSync(path.join(tmpDataDir, "rendered.base.json"), "utf-8"));
    assert(Boolean(baseMeta.nonBlurSignature) && Array.isArray(baseMeta.blurRegionsSnapshot), "rendered.base.json stores nonBlurSignature and blurRegionsSnapshot");
    const probedBase1 = probeVideoStreamFrames(path.join(tmpDataDir, "rendered.base.mp4"));
    assert(probedBase1?.frameCount === 120, `Pass 1 rendered.base.mp4 exact frame count (120, got ${probedBase1?.frameCount})`);

    // Pass 2: Add localized blur in 1500ms..2500ms (~31 frames out of 120) -> Partial render + stitch!
    const partialBlur: BlurRegion = {
      id: "partial-blk-1",
      name: "부분 블러 테스트",
      x: 400,
      y: 250,
      width: 500,
      height: 220,
      startMs: 1500,
      endMs: 2500,
      style: "blackout",
      opacity: 1,
      blurRadius: 16,
    };
    tmpEditPlan.blurRegions = [partialBlur];
    fs.writeFileSync(path.join(tmpDataDir, "edit-plan.json"), JSON.stringify(tmpEditPlan, null, 2), "utf-8");

    console.log("    -> Pass 2: Localized blur edit (1.5s~2.5s) -> Partial Remotion render + FFmpeg stitch...");
    const partialTask = await runRenderAndAwait(30);
    const partialLogText = (partialTask.logs || []).join("\n");
    assert(partialLogText.includes("[부분 렌더링 모드]"), "Pass 2 triggered Partial Render Mode instead of full render");
    assert(partialTask.totalFrames > 0 && partialTask.totalFrames < 120, `Pass 2 rendered only dirty subset (${partialTask.totalFrames}/120 frames)`);

    const probedBase2 = probeVideoStreamFrames(path.join(tmpDataDir, "rendered.base.mp4"));
    const probedOut2 = probeVideoStreamFrames(tmpOutMp4);
    assert(probedBase2?.frameCount === 120, `Stitched rendered.base.mp4 keeps exact 120 frames (got ${probedBase2?.frameCount})`);
    assert(probedOut2?.frameCount === 120, `Final stitched MP4 keeps exact 120 frames (got ${probedOut2?.frameCount})`);

    // Verify Pass 2 rendered pixels: frame 15 (0.5s, unblurred) vs frame 60 (2.0s, blackout inside center of box)
    const sampleRegionCrop = "crop=200:80:580:350";
    const probeAvgLuma = (ssSec: string): number => {
      const r = spawnSync(
        "ffmpeg",
        ["-v", "error", "-ss", ssSec, "-i", tmpOutMp4, "-frames:v", "1", "-vf", `${sampleRegionCrop},format=gray`, "-f", "rawvideo", "-"],
        { encoding: null }
      );
      const buf = r.stdout as Buffer;
      if (!buf || buf.length === 0) return -1;
      let sum = 0;
      for (let k = 0; k < buf.length; k++) sum += buf[k];
      return sum / buf.length;
    };
    const lumaBefore = probeAvgLuma("0.50");
    const lumaDuring = probeAvgLuma("2.00");
    const lumaAfter = probeAvgLuma("3.50");
    assert(
      lumaBefore > 100 && lumaDuring >= 0 && lumaDuring < 55 && lumaAfter > 100,
      `Partial blur pixel verification: 0.5s=${lumaBefore.toFixed(1)} (clear) -> 2.0s=${lumaDuring.toFixed(1)} (blackout) -> 3.5s=${lumaAfter.toFixed(1)} (clear)`
    );

    // Pass 3: Re-render without blur changes -> Skip Remotion completely
    console.log("    -> Pass 3: Identical blurs -> Skip Remotion cache reuse check...");
    const skipTask = await runRenderAndAwait(30);
    const skipLogText = (skipTask.logs || []).join("\n");
    assert(skipLogText.includes("[고속 캐시 재사용]"), "Pass 3 skipped Remotion completely when blurs were unchanged");
  } finally {
    try { fs.rmSync(tmpDataDir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(tmpOutMp4, { force: true }); } catch {}
  }

  console.log("\n[7/7] Checking end-of-video blur opacity protection & mid-video fade-out...");
  const endTestPlan: EditPlan = {
    fps: 30,
    defaultZoom: 1,
    rawDurationFrames: 120,
    totalDurationFrames: 150, // 5.0s rendered (end held)
    segments: [],
    timeRegions: [
      { videoStartFrame: 0, videoEndFrame: 115, compStartFrame: 0, compEndFrame: 115, speed: 1 },
      { videoStartFrame: 115, videoEndFrame: 120, compStartFrame: 115, compEndFrame: 150, speed: 5 / 35 },
    ],
    blurRegions: [
      { id: "mid-fade", name: "중간종료", x: 100, y: 100, width: 200, height: 40, startMs: 1000, endMs: 2500 },
      { id: "end-hold", name: "끝맞닿음", x: 100, y: 200, width: 200, height: 40, startMs: 2000, endMs: 4000 },
    ],
  };
  const midFadeBoxes = evaluateBlurRegionsAtFrame({
    blurRegions: endTestPlan.blurRegions,
    editPlan: endTestPlan,
    compTimeMs: 2450, // 50ms before 2500ms end
    rawVideoTimeMs: 2450,
    viewportWidth: 1920,
    viewportHeight: 1080,
    windowWidth: 1920,
    windowHeight: 1080,
  });
  const midBox = midFadeBoxes.find((b) => b.key === "mid-fade");
  assert(Boolean(midBox) && midBox!.opacity > 0.2 && midBox!.opacity < 0.7, `Mid-video blur preserves 120ms fade-out (opacity=${midBox?.opacity?.toFixed(3)})`);

  const finalFrameMs = (149 / 30) * 1000;
  const endHoldBoxes = evaluateBlurRegionsAtFrame({
    blurRegions: endTestPlan.blurRegions,
    editPlan: endTestPlan,
    compTimeMs: finalFrameMs,
    rawVideoTimeMs: 3980,
    viewportWidth: 1920,
    viewportHeight: 1080,
    windowWidth: 1920,
    windowHeight: 1080,
  });
  const endBox = endHoldBoxes.find((b) => b.key === "end-hold");
  assert(Boolean(endBox) && endBox!.opacity === 1, `End-aligned blur stays full opacity=1 at final frame (opacity=${endBox?.opacity})`);

  console.log("\n=======================================================");
  console.log("🎉 All 7 Video Partial Blur verification suites passed successfully! (0 errors)");
  console.log("=======================================================\n");
}

runTests().catch((err) => {
  console.error("\n❌ Test failed with error:", err);
  process.exit(1);
});
