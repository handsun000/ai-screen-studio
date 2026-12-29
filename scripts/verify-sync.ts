import * as fs from "fs";
import * as path from "path";
import { bundle } from "@remotion/bundler";
import { renderStill, selectComposition } from "@remotion/renderer";
import { videoTimeMsToCompTimeMs } from "../src/components/FrameMapper";
import type { MomentsFile, EditPlan } from "../src/types";

async function main() {
  const slug = process.argv[2] || "approval-draft";
  const rootDir = path.resolve(__dirname, "..");
  const dataDir = path.join(rootDir, "data", slug);
  const momentsPath = path.join(dataDir, "moments.json");
  const editPlanPath = path.join(dataDir, "edit-plan.json");
  const recordingPath = path.join(dataDir, "recording.mp4");

  if (!fs.existsSync(momentsPath)) {
    console.error(`moments.json not found at ${momentsPath}`);
    process.exit(1);
  }
  if (!fs.existsSync(editPlanPath)) {
    console.error(`edit-plan.json not found at ${editPlanPath}`);
    process.exit(1);
  }
  if (!fs.existsSync(recordingPath)) {
    console.error(`recording.mp4 not found at ${recordingPath}`);
    process.exit(1);
  }

  const momentsData: MomentsFile = JSON.parse(fs.readFileSync(momentsPath, "utf-8"));
  const editPlan: EditPlan = JSON.parse(fs.readFileSync(editPlanPath, "utf-8"));

  const clickMoments = momentsData.moments.filter((m) => m.type === "click" && m.cursor);
  console.log(`\n======================================================`);
  console.log(`🔍 [Verify Sync] 검증 대상: "${slug}" (총 ${clickMoments.length}개 클릭 액션)`);
  console.log(`======================================================\n`);

  const outDir = path.join(rootDir, "scratch", `verify_${slug}`);
  if (!fs.existsSync(outDir)) {
    fs.mkdirSync(outDir, { recursive: true });
  }

  // Stage recording.mp4 into an isolated path under public/renders/ (never overwrite shared public/recording.mp4)
  const stageName = `verify-${slug}-${Date.now().toString(36)}`;
  const stageDir = path.join(rootDir, "public", "renders", stageName);
  const stagedVideoPath = path.join(stageDir, "recording.mp4");
  const videoFileName = `renders/${stageName}/recording.mp4`;
  fs.mkdirSync(stageDir, { recursive: true });
  try {
    fs.linkSync(recordingPath, stagedVideoPath);
  } catch {
    fs.copyFileSync(recordingPath, stagedVideoPath);
  }

  try {
    const inputProps = {
      editPlan,
      moments: momentsData,
      videoFileName,
      showCursor: true,
      showSfx: false,
    };

    console.log("Remotion 프로젝트 번들링 중...");
    const entry = path.join(rootDir, "src", "index.ts");
    const bundleLocation = await bundle({ entryPoint: entry });

    const composition = await selectComposition({
      serveUrl: bundleLocation,
      id: "ScreenDemo",
      inputProps,
    });

    const fps = editPlan.fps || composition.fps || 30;
    const maxFrame = Math.max(0, composition.durationInFrames - 1);
    // Sample up to 6 key clicks across the video (first, middle, last, etc.)
    const sampleIndices = [
      0,
      Math.floor(clickMoments.length * 0.2),
      Math.floor(clickMoments.length * 0.4),
      Math.floor(clickMoments.length * 0.6),
      Math.floor(clickMoments.length * 0.8),
      clickMoments.length - 1,
    ];
    const uniqueIndices = Array.from(new Set(sampleIndices)).filter((i) => i >= 0 && i < clickMoments.length);

    for (const idx of uniqueIndices) {
      const m = clickMoments[idx];
      const compTimeMs = videoTimeMsToCompTimeMs(m.timestamp, editPlan);
      const rawClickFrame = Math.round((compTimeMs / 1000) * fps);
      const clickFrame = Math.max(0, Math.min(maxFrame, rawClickFrame));

      console.log(`\n[검증 #${m.id}] ${m.description}`);
      console.log(`  - 타임스탬프: raw=${m.timestamp}ms / comp=${Math.round(compTimeMs)}ms (프레임: ${clickFrame}/${maxFrame})`);
      console.log(`  - 커서 좌표: (${m.cursor?.x}, ${m.cursor?.y})`);

      const clickImg = path.join(outDir, `moment_${m.id}_frame_${clickFrame}.png`);
      await renderStill({
        composition,
        serveUrl: bundleLocation,
        inputProps,
        frame: clickFrame,
        output: clickImg,
      });
      console.log(`  - 캡처 완료: ${clickImg}`);
    }

    console.log(`\n======================================================`);
    console.log(`✅ 검증 프레임 캡처 완료! (${outDir})`);
    console.log(`======================================================\n`);
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
