import fs from "fs";
import path from "path";
import { spawnSync } from "child_process";
import { mergeRenderedVideos } from "../src/services/videoEditorService";

const ROOT_DIR = path.resolve(__dirname, "..");

async function runMergeTests() {
  console.log("======================================================================");
  console.log("🧪 1. [단일 영상 병합 (Single Mode)] 테스트 시작: login + document");
  console.log("======================================================================");

  const tSingleStart = Date.now();
  const testSingleSlug = "test-merged-single";
  const singleResult = await mergeRenderedVideos({
    slugs: ["login", "document"],
    outputSlug: testSingleSlug,
    mergeMode: "single",
  });
  const tSingleSec = ((Date.now() - tSingleStart) / 1000).toFixed(2);

  console.log("결과:", singleResult, `(소요 시간: ${tSingleSec}s)`);
  if (!singleResult.success) {
    throw new Error("단일 영상 병합 실패!");
  }

  const outSingleMp4 = path.join(ROOT_DIR, "output", `${testSingleSlug}.mp4`);
  if (!fs.existsSync(outSingleMp4)) {
    throw new Error(`출력 파일이 없습니다: ${outSingleMp4}`);
  }

  console.log(`✅ 생성된 단일 영상 길이: ${singleResult.totalDurationSec.toFixed(2)}초`);

  const singleNarrPath = path.join(ROOT_DIR, "data", testSingleSlug, "narration.json");
  const singleNarr = JSON.parse(fs.readFileSync(singleNarrPath, "utf-8"));
  const singleEdit = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "data", testSingleSlug, "edit-plan.json"), "utf-8"));
  console.log(`✅ narration.json mergeMode: ${singleNarr.mergeMode}`);
  console.log(`✅ edit-plan.json fps (30fps 보존 확인): ${singleEdit.fps}`);
  console.log(`✅ introBakedIntoVideo: ${singleNarr.introBakedIntoVideo}`);
  console.log(`✅ bakedIntroDurationMs: ${singleNarr.bakedIntroDurationMs}ms`);

  const introCues = singleNarr.cues.filter((c: any) => c.isIntro);
  const bodyCues = singleNarr.cues.filter((c: any) => !c.isIntro);
  console.log(`✅ 오프닝 슬라이드 큐 개수: ${introCues.length}개 (정확히 1개여야 함)`);
  console.log(`✅ 본문 대본 큐 개수: ${bodyCues.length}개`);

  if (introCues.length !== 1) {
    throw new Error(`오프닝 슬라이드 큐가 1개가 아닙니다: ${introCues.length}`);
  }

  console.log("\n======================================================================");
  console.log("🧪 2. [챕터별 종합 매뉴얼 (Chapters Mode)] 이종 해상도 안전 Fallback 테스트: login + document");
  console.log("======================================================================");

  const tChapStart = Date.now();
  const testChaptersSlug = "test-merged-chapters";
  const chaptersResult = await mergeRenderedVideos({
    slugs: ["login", "document"],
    outputSlug: testChaptersSlug,
    mergeMode: "chapters",
  });
  const tChapSec = ((Date.now() - tChapStart) / 1000).toFixed(2);

  console.log("결과:", chaptersResult, `(소요 시간: ${tChapSec}s)`);
  if (!chaptersResult.success) {
    throw new Error("챕터별 종합 매뉴얼 병합 실패!");
  }
  if (chaptersResult.usedFastCopy !== false) {
    throw new Error(`이종 해상도(1080p vs 944p)는 재인코딩 fallback이어야 합니다! usedFastCopy=${chaptersResult.usedFastCopy}`);
  }

  const outChaptersMp4 = path.join(ROOT_DIR, "output", `${testChaptersSlug}.mp4`);
  if (!fs.existsSync(outChaptersMp4)) {
    throw new Error(`출력 파일이 없습니다: ${outChaptersMp4}`);
  }

  const chaptersEdit = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "data", testChaptersSlug, "edit-plan.json"), "utf-8"));
  if (chaptersEdit.fps !== 30) {
    throw new Error(`30fps 원본 병합 시 fps가 30으로 보존되어야 합니다: got ${chaptersEdit.fps}`);
  }
  console.log(`✅ 생성된 챕터 종합 영상 길이: ${chaptersResult.totalDurationSec.toFixed(2)}초 (fps=${chaptersEdit.fps})`);

  const chaptersNarrPath = path.join(ROOT_DIR, "data", testChaptersSlug, "narration.json");
  const chaptersNarr = JSON.parse(fs.readFileSync(chaptersNarrPath, "utf-8"));
  const chaptersIntroCues = chaptersNarr.cues.filter((c: any) => c.isIntro);
  console.log(`✅ 챕터 모드 오프닝 슬라이드 큐 개수: ${chaptersIntroCues.length}개 (표지+대목차 2개)`);

  console.log("\n======================================================================");
  console.log("⚡ 3. [동일 규격 -c copy 고속 무손실 병합 & 비블로킹] 테스트: login + live-demo-486622");
  console.log("======================================================================");

  const testFastSlug = "test-merged-fastcopy";
  let timerTicks = 0;
  let maxGapMs = 0;
  let lastTick = Date.now();
  const hb = setInterval(() => {
    const now = Date.now();
    maxGapMs = Math.max(maxGapMs, now - lastTick);
    lastTick = now;
    timerTicks++;
  }, 50);

  const tFastStart = Date.now();
  let fastResult;
  try {
    fastResult = await mergeRenderedVideos({
      slugs: ["login", "live-demo-486622"],
      outputSlug: testFastSlug,
      mergeMode: "chapters",
    });
  } finally {
    clearInterval(hb);
  }
  const tFastSec = ((Date.now() - tFastStart) / 1000).toFixed(2);
  console.log("결과:", fastResult, `(소요 시간: ${tFastSec}s, 이벤트 루프 틱: ${timerTicks}회, 최대 지연: ${maxGapMs}ms)`);

  if (!fastResult.success || !fastResult.usedFastCopy) {
    throw new Error(`동일 규격 1920x1080 30fps 클립 고속 병합 실패! usedFastCopy=${fastResult.usedFastCopy}`);
  }
  if (timerTicks < 10) {
    throw new Error(`비동기 실행 중 이벤트 루프 틱이 너무 적습니다(${timerTicks}회)`);
  }

  const probeFast = spawnSync(
    "ffprobe",
    [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=width,height,r_frame_rate,codec_name",
      "-of",
      "compact",
      path.join(ROOT_DIR, "output", `${testFastSlug}.mp4`),
    ],
    { encoding: "utf-8" }
  );
  console.log(`✅ FastCopy 출력 스트림 검증: ${probeFast.stdout.trim()}`);
  if (!probeFast.stdout.includes("width=1920|height=1080") || !probeFast.stdout.includes("r_frame_rate=30/1")) {
    throw new Error(`FastCopy 출력 스트림 규격 이상: ${probeFast.stdout}`);
  }

  console.log("\n======================================================================");
  console.log("🧹 4. 테스트 임시 데이터 정리");
  console.log("======================================================================");

  for (const s of [testSingleSlug, testChaptersSlug, testFastSlug]) {
    const d = path.join(ROOT_DIR, "data", s);
    const o = path.join(ROOT_DIR, "output", `${s}.mp4`);
    const p = path.join(ROOT_DIR, "public", "narration", s);
    if (fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true });
    if (fs.existsSync(o)) fs.rmSync(o, { force: true });
    if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true });
  }

  console.log("🎉 모든 병합 모드(Single · Chapters Fallback · FastCopy -c copy · 비블로킹) 검증 완료! (0 오류)");
}

runMergeTests().catch((err) => {
  console.error("❌ 검증 실패:", err);
  process.exit(1);
});
