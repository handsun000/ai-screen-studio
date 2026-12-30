import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "child_process";
import * as path from "path";
import * as fs from "fs";
import * as os from "os";
import { EventEmitter } from "events";
import {
  computeTimeRegionsAndSyncCues,
  ensurePublicNarrationAssets,
  getNarration,
  hasCorruptedOrMissingNarrationAudio,
  synthesizeNarrationAudioAsync,
} from "./narrationService";
import {
  areBlurRegionsBodyEqual,
  areBlurRegionsVisuallyEqual,
  cloneBlurRegionsSnapshot,
  planPartialBlurRender,
  stitchPartialRenderedBase,
} from "./partialBlurRenderer";
import {
  applyMergedBlurRegionsToMp4,
  computeOutputNarrationSignature,
  fastApplyNarrationToRenderedMp4,
  fastApplyPartialBlurToOutputMp4,
  type RenderedBaseMeta,
} from "./slideVideoComposer";
import { linkOrCopyFileSafe, replaceFileSafeWithNewInode } from "./storageOptimizerService";
import type { EditPlan, MomentsFile, TimeRegion } from "../types";

export interface RenderOptions {
  fps?: 30 | 60;
}

export interface RenderTask {
  id: string;
  slug: string;
  fps: 30 | 60;
  status: "queued" | "running" | "completed" | "failed" | "stopped";
  logs: string[];
  progress?: number;
  progressPercent?: number;
  renderedFrames?: number;
  currentFrame?: number;
  totalFrames?: number;
  startTime: number;
  endTime?: number;
  outputFile?: string;
  outputSizeBytes?: number;
  error?: string;
}

export interface RenderInfo {
  exists: boolean;
  slug: string;
  filePath?: string;
  fileSizeBytes?: number;
  lastModified?: string;
  videoUrl?: string;
  downloadUrl?: string;
  isOutdated?: boolean;
  blurOutdated?: boolean;
  outdatedReason?: string;
  hasUnsynthesizedCues?: boolean;
}

function linkOrCopyFileSync(srcPath: string, destPath: string): void {
  if (!fs.existsSync(srcPath)) return;
  const destDir = path.dirname(destPath);
  if (!fs.existsSync(destDir)) {
    fs.mkdirSync(destDir, { recursive: true });
  }
  if (fs.existsSync(destPath)) {
    try {
      fs.unlinkSync(destPath);
    } catch {
      // Windows에서 output/*.mp4가 재생기로 잠겨있으면 새 inode로 안전 교체
      const tmpDest = `${destPath}.swap_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      try {
        fs.linkSync(srcPath, tmpDest);
      } catch {
        fs.copyFileSync(srcPath, tmpDest);
      }
      replaceFileSafeWithNewInode(tmpDest, destPath);
      return;
    }
  }
  try {
    fs.linkSync(srcPath, destPath);
  } catch {
    fs.copyFileSync(srcPath, destPath);
  }
}

function getLatestMtimeMs(targetPath: string): number {
  if (!fs.existsSync(targetPath)) return 0;
  try {
    const stat = fs.statSync(targetPath);
    if (!stat.isDirectory()) {
      return stat.mtimeMs;
    }
    let maxMtime = stat.mtimeMs;
    for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
      if (entry.name === "services" || entry.name.startsWith(".")) continue;
      const childMtime = getLatestMtimeMs(path.join(targetPath, entry.name));
      if (childMtime > maxMtime) maxMtime = childMtime;
    }
    return maxMtime;
  } catch {
    return 0;
  }
}

export function scaleEditPlanForFps(
  rawEditPlan: EditPlan,
  momentsFile: MomentsFile,
  targetFps: 30 | 60
): EditPlan {
  const cloned: EditPlan = JSON.parse(JSON.stringify(rawEditPlan));
  const sourceFps = Math.max(1, Number(cloned.fps) || 60);
  const scale = targetFps / sourceFps;

  const rawTotalMs =
    momentsFile?.metadata?.totalDurationMs && momentsFile.metadata.totalDurationMs > 0
      ? Math.round(momentsFile.metadata.totalDurationMs)
      : Math.max(
          1000,
          Math.round(((cloned.rawDurationFrames || cloned.totalDurationFrames || sourceFps * 10) / sourceFps) * 1000)
        );

  if (Array.isArray(cloned.segments)) {
    cloned.segments = cloned.segments.map((seg) => {
      const startFrame = Math.max(0, Math.round(Number(seg.startFrame || 0) * scale));
      const endFrame = Math.max(startFrame + 1, Math.round(Number(seg.endFrame || 0) * scale));
      return {
        ...seg,
        startFrame,
        endFrame,
      };
    });
  }

  cloned.fps = targetFps;

  if (cloned.narration && Array.isArray(cloned.narration.cues) && cloned.narration.cues.length > 0) {
    const bakedIntroMs = cloned.narration.introBakedIntoVideo
      ? Math.round(Number(cloned.narration.bakedIntroDurationMs) || 0)
      : 0;
    const { timeRegions, totalCompFrames, rawTotalFrames } = computeTimeRegionsAndSyncCues(
      cloned.narration.cues,
      rawTotalMs,
      targetFps,
      bakedIntroMs
    );
    cloned.timeRegions = timeRegions;
    cloned.totalDurationFrames = totalCompFrames;
    cloned.rawDurationFrames = rawTotalFrames;
  } else if (Array.isArray(cloned.timeRegions) && cloned.timeRegions.length > 0) {
    let compCursor = 0;
    let videoCursor = 0;
    const scaledRegions: TimeRegion[] = [];
    for (const r of cloned.timeRegions) {
      const vStart = scaledRegions.length === 0 ? Math.max(0, Math.round(r.videoStartFrame * scale)) : videoCursor;
      const vEnd = Math.max(vStart + 1, Math.round(r.videoEndFrame * scale));
      const cStart = scaledRegions.length === 0 ? Math.max(0, Math.round(r.compStartFrame * scale)) : compCursor;
      const cEnd = Math.max(cStart + 1, Math.round(r.compEndFrame * scale));
      const rawFrames = Math.max(1, vEnd - vStart);
      const compFrames = Math.max(1, cEnd - cStart);
      scaledRegions.push({
        videoStartFrame: vStart,
        videoEndFrame: vEnd,
        compStartFrame: cStart,
        compEndFrame: cEnd,
        speed: Number((rawFrames / compFrames).toFixed(5)),
        cueId: r.cueId,
      });
      videoCursor = vEnd;
      compCursor = cEnd;
    }
    cloned.timeRegions = scaledRegions;
    cloned.rawDurationFrames = Math.max(1, videoCursor);
    cloned.totalDurationFrames = Math.max(1, compCursor);
  } else {
    const totalFrames = Math.max(1, Math.round((rawTotalMs / 1000) * targetFps));
    cloned.rawDurationFrames = totalFrames;
    cloned.totalDurationFrames = totalFrames;
  }

  return cloned;
}

class RenderRunner extends EventEmitter {
  private currentTask: RenderTask | null = null;
  private queue: RenderTask[] = [];
  private recentTasksBySlug = new Map<string, RenderTask>();
  private childProcess: ChildProcessWithoutNullStreams | null = null;
  private bundlePromise: Promise<string> | null = null;

  getCurrentTask(): RenderTask | null {
    return this.currentTask;
  }

  getQueue(): RenderTask[] {
    return [...this.queue];
  }

  getTaskForSlug(slug: string): RenderTask | null {
    if (this.currentTask && this.currentTask.slug === slug) {
      return this.currentTask;
    }
    const queued = this.queue.find((q) => q.slug === slug);
    if (queued) return queued;
    return this.recentTasksBySlug.get(slug) || null;
  }

  getAllActiveAndQueuedTasks(): { currentTask: RenderTask | null; queue: RenderTask[] } {
    return {
      currentTask: this.currentTask,
      queue: [...this.queue],
    };
  }

  getRenderInfo(slug: string): RenderInfo {
    const rootDir = path.resolve(__dirname, "..", "..");
    const outputPath = path.join(rootDir, "output", `${slug}.mp4`);
    const recordingPath = path.join(rootDir, "data", slug, "recording.mp4");
    const narrationPath = path.join(rootDir, "data", slug, "narration.json");

    let hasUnsynthesizedCues = false;
    let narMtimeMs = 0;
    let narObj: any = null;
    if (fs.existsSync(narrationPath)) {
      try {
        const narStat = fs.statSync(narrationPath);
        narMtimeMs = narStat.mtimeMs;
        narObj = JSON.parse(fs.readFileSync(narrationPath, "utf-8"));
        if (narObj && narObj.enabled !== false && Array.isArray(narObj.cues) && narObj.cues.length > 0) {
          hasUnsynthesizedCues = narObj.cues.some(
            (c: any) => String(c?.text || "").trim().length > 0 && !c.audioFile
          );
        }
      } catch {}
    }

    if (fs.existsSync(outputPath)) {
      try {
        const stat = fs.statSync(outputPath);
        const outMtimeMs = stat.mtimeMs;
        let isOutdated = false;
        let blurOutdated = false;
        let outdatedReason: string | undefined;

        if (hasUnsynthesizedCues) {
          isOutdated = true;
          outdatedReason = "아직 음성(TTS)이 합성되지 않은 새 대본 구간이 있습니다.";
        } else if (fs.existsSync(recordingPath)) {
          try {
            const recStat = fs.statSync(recordingPath);
            if (recStat.mtimeMs > outMtimeMs + 3500) {
              isOutdated = true;
              outdatedReason = "원본 녹화 영상(컷 편집·오프닝 슬라이드)이 최종 MP4 생성 이후 변경되었습니다.";
            }
          } catch {}
        }

        if (!isOutdated && narMtimeMs > outMtimeMs + 3500) {
          isOutdated = true;
          outdatedReason = "나레이션 대본·목차 또는 브랜드 설정이 최종 MP4 생성 이후 변경되었습니다.";
        }

        try {
          const baseJsonPath = path.join(rootDir, "data", slug, "rendered.base.json");
          const baseMp4Path = path.join(rootDir, "data", slug, "rendered.base.mp4");
          const editPlanPath = path.join(rootDir, "data", slug, "edit-plan.json");
          if (fs.existsSync(baseJsonPath) && fs.existsSync(editPlanPath)) {
            const baseMeta = JSON.parse(fs.readFileSync(baseJsonPath, "utf-8"));
            const ep = JSON.parse(fs.readFileSync(editPlanPath, "utf-8"));
            if (Array.isArray(baseMeta?.blurRegionsSnapshot)) {
              const baseBakedIntroMs = Math.max(0, Number(baseMeta?.bakedIntroDurationMs || 0));
              const currentBakedIntroMs = narObj?.introBakedIntoVideo
                ? Math.max(0, Number(narObj.bakedIntroDurationMs || 0))
                : ep?.narration?.introBakedIntoVideo
                  ? Math.max(0, Number(ep.narration.bakedIntroDurationMs || 0))
                  : 0;
              blurOutdated = !areBlurRegionsBodyEqual(
                baseMeta.blurRegionsSnapshot,
                baseBakedIntroMs,
                ep?.blurRegions,
                currentBakedIntroMs
              );
              if (!isOutdated && blurOutdated) {
                isOutdated = true;
                outdatedReason = "블러 영역이 변경되어 최종 MP4 재적용이 필요합니다.";
              }
            }
            if (!isOutdated && narObj) {
              const narActive =
                Array.isArray(narObj.cues) &&
                narObj.cues.length > 0 &&
                (narObj.enabled !== false || narObj.showSubtitles !== false);
              if (narActive) {
                if (
                  typeof baseMeta?.outputNarrationSignature === "string" &&
                  baseMeta.outputNarrationSignature.length > 0
                ) {
                  const currentSig = computeOutputNarrationSignature(narObj, ep, baseMeta.fps || 30);
                  if (currentSig !== baseMeta.outputNarrationSignature) {
                    isOutdated = true;
                    outdatedReason = "대본·자막·브랜드 설정이 최종 MP4와 일치하지 않습니다.";
                  }
                } else if (fs.existsSync(baseMp4Path)) {
                  const baseStat = fs.statSync(baseMp4Path);
                  if (baseStat.size === stat.size && Math.abs(stat.mtimeMs - baseStat.mtimeMs) < 5000) {
                    isOutdated = true;
                    outdatedReason = "최종 MP4에 대본·자막 합성이 누락되어 재합성이 필요합니다.";
                  }
                }
              }
            }
          }
        } catch {}

        return {
          exists: true,
          slug,
          filePath: outputPath,
          fileSizeBytes: stat.size,
          lastModified: stat.mtime.toISOString(),
          videoUrl: `/api/rendered-video/${slug}`,
          downloadUrl: `/api/download/${slug}`,
          isOutdated,
          blurOutdated,
          outdatedReason,
          hasUnsynthesizedCues,
        };
      } catch {}
    }

    return {
      exists: false,
      slug,
      hasUnsynthesizedCues,
    };
  }

  startRender(slug: string, options?: RenderOptions): RenderTask {
    const rootDir = path.resolve(__dirname, "..", "..");
    const dataDir = path.join(rootDir, "data", slug);
    const outputDir = path.join(rootDir, "output");
    const recordingPath = path.join(dataDir, "recording.mp4");
    const editPlanPath = path.join(dataDir, "edit-plan.json");

    if (!fs.existsSync(dataDir)) {
      throw new Error(`시나리오 디렉토리 'data/${slug}'가 존재하지 않습니다.`);
    }
    if (!fs.existsSync(recordingPath)) {
      throw new Error(`녹화 파일 'data/${slug}/recording.mp4'가 없습니다. 먼저 녹화를 진행해주세요.`);
    }
    if (!fs.existsSync(editPlanPath)) {
      throw new Error(`줌 플랜 'data/${slug}/edit-plan.json'이 없습니다. 먼저 녹화 및 줌 생성을 완료해주세요.`);
    }

    if (!fs.existsSync(outputDir)) {
      fs.mkdirSync(outputDir, { recursive: true });
    }

    let targetFps: 30 | 60 = options?.fps === 60 ? 60 : options?.fps === 30 ? 30 : 30;
    if (!options?.fps) {
      try {
        const baseJsonPath = path.join(dataDir, "rendered.base.json");
        if (fs.existsSync(baseJsonPath)) {
          const baseMeta = JSON.parse(fs.readFileSync(baseJsonPath, "utf-8"));
          if (baseMeta?.fps === 60 || baseMeta?.fps === 30) {
            targetFps = baseMeta.fps;
          }
        }
      } catch {}
    }

    // If this exact slug is already running, return it (or if queued, update its fps)
    if (this.currentTask && this.currentTask.status === "running" && this.currentTask.slug === slug) {
      return this.currentTask;
    }
    const existingQueued = this.queue.find((q) => q.slug === slug);
    if (existingQueued) {
      existingQueued.fps = targetFps;
      this.emit("status", existingQueued);
      return existingQueued;
    }

    const outputFilePath = path.join(outputDir, `${slug}.mp4`);
    const taskId = "render-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6);

    const task: RenderTask = {
      id: taskId,
      slug,
      fps: targetFps,
      status: this.currentTask && this.currentTask.status === "running" ? "queued" : "running",
      logs: [],
      progress: 0,
      progressPercent: 0,
      renderedFrames: 0,
      currentFrame: 0,
      totalFrames: 0,
      startTime: Date.now(),
      outputFile: outputFilePath,
    };

    this.recentTasksBySlug.set(slug, task);

    if (task.status === "queued") {
      this.queue.push(task);
      this.logForTask(
        task,
        `🕒 [렌더링 대기열 등록] '${slug}' (${targetFps}fps) 작업이 대기열(#${this.queue.length})에 추가되었습니다.`
      );
      this.emit("status", task);
      return task;
    }

    this.currentTask = task;
    this.emit("status", task);
    void this.executeTask(task);
    return task;
  }

  private async getOrBuildRemotionBundle(rootDir: string, task: RenderTask): Promise<string> {
    if (this.bundlePromise) {
      return this.bundlePromise;
    }

    this.bundlePromise = (async () => {
      const cacheRoot = path.join(rootDir, "node_modules", ".cache");
      const bundleDir = path.join(cacheRoot, "screen-demo-remotion-bundle");
      const metaPath = path.join(bundleDir, ".bundle-meta.json");
      const indexHtmlPath = path.join(bundleDir, "index.html");
      const bundleJsPath = path.join(bundleDir, "bundle.js");

      const srcDir = path.join(rootDir, "src");
      const latestSrcMtime = Math.round(getLatestMtimeMs(srcDir));

      let cacheValid = false;
      if (fs.existsSync(indexHtmlPath) && fs.existsSync(bundleJsPath) && fs.existsSync(metaPath)) {
        try {
          const meta = JSON.parse(fs.readFileSync(metaPath, "utf-8"));
          if (meta && meta.latestSrcMtime === latestSrcMtime) {
            cacheValid = true;
          }
        } catch {}
      }

      if (!cacheValid) {
        this.logForTask(task, `⚡ [Webpack 번들 캐시 생성] Remotion 컴포지션 번들을 빌드합니다 (최초 1회)...`);
        const t0 = Date.now();
        if (fs.existsSync(bundleDir)) {
          try {
            fs.rmSync(bundleDir, { recursive: true, force: true });
          } catch {}
        }
        fs.mkdirSync(bundleDir, { recursive: true });

        // Dynamic require of @remotion/bundler to build reusable bundle directory
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { bundle } = require("@remotion/bundler");
        await bundle({
          entryPoint: path.join(rootDir, "src", "index.ts"),
          outDir: bundleDir,
          publicDir: path.join(rootDir, "public"),
        });

        // 번들러가 public/videos 및 public/recording.mp4를 복사해 캐시 용량을 낭비하지 않도록 즉시 제거 (렌더링 시 renders/<taskId>에 하드링크로 스테이징됨)
        for (const redundantPath of [
          path.join(bundleDir, "public", "videos"),
          path.join(bundleDir, "public", "recording.mp4"),
        ]) {
          if (fs.existsSync(redundantPath)) {
            try {
              fs.rmSync(redundantPath, { recursive: true, force: true });
            } catch {}
          }
        }

        fs.writeFileSync(
          metaPath,
          JSON.stringify({ latestSrcMtime, builtAt: new Date().toISOString() }, null, 2),
          "utf-8"
        );
        this.logForTask(
          task,
          `✅ [번들 캐시 준비 완료] ${((Date.now() - t0) / 1000).toFixed(1)}초 소요 (이후 렌더링은 0초 즉시 재사용)`
        );
      }

      // Ensure static sfx and brand assets (including site-brands subdirectories) exist in bundleDir/public
      const copyDirRecursiveSync = (srcDir: string, dstDir: string) => {
        if (!fs.existsSync(srcDir)) return;
        fs.mkdirSync(dstDir, { recursive: true });
        for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
          const sPath = path.join(srcDir, entry.name);
          const dPath = path.join(dstDir, entry.name);
          if (entry.isDirectory()) {
            copyDirRecursiveSync(sPath, dPath);
          } else if (!fs.existsSync(dPath)) {
            linkOrCopyFileSync(sPath, dPath);
          }
        }
      };
      for (const subDir of ["sfx", "assets"]) {
        copyDirRecursiveSync(
          path.join(rootDir, "public", subDir),
          path.join(bundleDir, "public", subDir)
        );
      }

      return bundleDir;
    })();

    try {
      return await this.bundlePromise;
    } finally {
      this.bundlePromise = null;
    }
  }

  private runPythonAsync(rootDir: string, scriptArgs: string[]): Promise<void> {
    return new Promise((resolve) => {
      const proc = spawn("python", scriptArgs, {
        cwd: rootDir,
        stdio: "ignore",
        windowsHide: true,
      });
      proc.on("close", () => resolve());
      proc.on("error", () => resolve());
    });
  }

  private async executeTask(task: RenderTask): Promise<void> {
    const { slug, fps: targetFps } = task;
    const rootDir = path.resolve(__dirname, "..", "..");
    const dataDir = path.join(rootDir, "data", slug);
    const recordingPath = path.join(dataDir, "recording.mp4");
    const momentsPath = path.join(dataDir, "moments.json");
    const editPlanPath = path.join(dataDir, "edit-plan.json");
    const outputFilePath = task.outputFile || path.join(rootDir, "output", `${slug}.mp4`);

    let bundleDir = "";
    const stageFolderName = `${slug}-${task.id}`;
    const propsFilePath = path.join(dataDir, `.render-props-${task.id}.json`);

    try {
      task.startTime = Date.now();
      this.logForTask(
        task,
        `🎞️ [백그라운드 렌더러 시작] '${slug}' 최종 MP4 렌더링 (${targetFps}fps · 완전 격리 모드)`
      );

      // 1. Check if moments.json is already calibrated or has a baked opening slide; only run calibrate-moments.py if needed
      let needsCalibration = true;
      const existingNarrationForCalib = getNarration(slug);
      if (existingNarrationForCalib?.introBakedIntoVideo) {
        needsCalibration = false;
      } else if (fs.existsSync(momentsPath) && fs.existsSync(editPlanPath)) {
        try {
          const mData = JSON.parse(fs.readFileSync(momentsPath, "utf-8"));
          if (
            mData?.metadata?.calibratedToVideoDurationMs &&
            mData.metadata.calibratedToVideoDurationMs === mData.metadata.totalDurationMs
          ) {
            needsCalibration = false;
          }
        } catch {}
      }

      if (needsCalibration) {
        this.logForTask(task, `  * 프레임 타임스탬프 자동 보정 확인 중...`);
        await this.runPythonAsync(rootDir, ["scripts/calibrate-moments.py", slug]);
      }

      if ((task.status as string) === "stopped") return;

      // 2. Ensure narration audio files exist and pass integrity checks (slot-shift / missing / length mismatch)
      try {
        const existingNarration = getNarration(slug);
        if (existingNarration && existingNarration.cues?.length) {
          const isMergedNar =
            Array.isArray((existingNarration as any).mergedFromSlugs) &&
            (existingNarration as any).mergedFromSlugs.length > 0;
          const needsAudioRepair = !isMergedNar && hasCorruptedOrMissingNarrationAudio(slug, existingNarration);
          const missingPublicAudio = existingNarration.cues.some(
            (c) =>
              Boolean(String(c?.text || "").trim()) &&
              (!c.audioFile || !fs.existsSync(path.join(rootDir, "public", c.audioFile)))
          );
          if (needsAudioRepair) {
            this.logForTask(task, "  * 오디오 파일 무결성 불일치/누락 감지 -> TTS 자동 재합성으로 복구 중...");
            await synthesizeNarrationAudioAsync(
              slug,
              existingNarration.voice,
              existingNarration.rate,
              existingNarration.pitch
            );
            ensurePublicNarrationAssets(slug);
          } else if (missingPublicAudio) {
            ensurePublicNarrationAssets(slug);
            const refreshedNar = getNarration(slug);
            const stillMissing = Boolean(
              refreshedNar?.cues?.some(
                (c) =>
                  Boolean(String(c?.text || "").trim()) &&
                  (!c.audioFile || !fs.existsSync(path.join(rootDir, "public", c.audioFile)))
              )
            );
            if (stillMissing && refreshedNar) {
              await synthesizeNarrationAudioAsync(
                slug,
                refreshedNar.voice,
                refreshedNar.rate,
                refreshedNar.pitch
              );
              ensurePublicNarrationAssets(slug);
            }
          } else {
            ensurePublicNarrationAssets(slug);
          }
        }
      } catch (e) {
        console.warn("나레이션 오디오 에셋 동기화 경고:", e);
      }

      if ((task.status as string) === "stopped") return;

      // 통합 병합 시나리오(mergedFromSlugs)는 각 챕터가 이미 Remotion 렌더링 완료된 상태이므로
      // 이중 FloatingWindow 래핑 없이 고속 하이브리드 자막·오디오 합성(fastApplyNarrationToRenderedMp4)으로 즉시 갱신합니다.
      const bpPath = path.join(dataDir, "browse-plan.json");
      let isMergedScenario = false;
      try {
        const nCheck = getNarration(slug) as any;
        if (Array.isArray(nCheck?.mergedFromSlugs) && nCheck.mergedFromSlugs.length > 0) {
          isMergedScenario = true;
        } else if (fs.existsSync(bpPath)) {
          const bpCheck = JSON.parse(fs.readFileSync(bpPath, "utf-8"));
          if (Array.isArray(bpCheck?.mergedFromSlugs) && bpCheck.mergedFromSlugs.length > 0) {
            isMergedScenario = true;
          }
        }
      } catch {}

      if (isMergedScenario) {
        this.logForTask(task, `  * 통합 병합 시나리오 고속 자막·음성·홀드·블러 반영 중...`);
        task.progress = 35;
        task.progressPercent = 35;
        this.emit("progress", task);
        const prevOutMtimeMs = fs.existsSync(outputFilePath) ? fs.statSync(outputFilePath).mtimeMs : 0;
        const fastMergedRes = await fastApplyNarrationToRenderedMp4(slug);
        const noblurPath = path.join(dataDir, "merged.noblur.mp4");
        const nextOutMtimeMs = fs.existsSync(outputFilePath) ? fs.statSync(outputFilePath).mtimeMs : 0;
        if (fastMergedRes.updated && fs.existsSync(outputFilePath) && (nextOutMtimeMs > prevOutMtimeMs + 100 || !fs.existsSync(noblurPath))) {
          linkOrCopyFileSafe(outputFilePath, noblurPath);
        }

        let blurAppliedCount = 0;
        let finalOk = fastMergedRes.updated;
        try {
          const ep = JSON.parse(fs.readFileSync(editPlanPath, "utf-8"));
          const hasBlurs = Array.isArray(ep?.blurRegions) && ep.blurRegions.length > 0;
          const hadPrevBlurSnapshot = fs.existsSync(path.join(dataDir, "rendered.base.json"));
          if (hasBlurs || hadPrevBlurSnapshot) {
            this.logForTask(task, `  * 통합 병합 시나리오 부분 블러(${ep?.blurRegions?.length || 0}개) FFmpeg 합성 중...`);
            const blurRes = await applyMergedBlurRegionsToMp4(slug, {
              onProgress: (ratio, msg) => {
                const p = Math.min(98, Math.round(50 + ratio * 48));
                task.progress = p;
                task.progressPercent = p;
                this.emit("progress", task);
                if (msg) this.logForTask(task, `    · ${msg}`);
              },
            });
            if (blurRes.updated) {
              blurAppliedCount = blurRes.appliedCount;
              finalOk = true;
            }
          }
        } catch (blurErr: any) {
          console.warn(`[RenderRunner] 통합 시나리오 블러 합성 경고:`, blurErr?.message || blurErr);
        }

        task.endTime = Date.now();
        const elapsed = ((task.endTime - task.startTime) / 1000).toFixed(1);
        if (finalOk && fs.existsSync(outputFilePath)) {
          const stat = fs.statSync(outputFilePath);
          const sizeMb = (stat.size / (1024 * 1024)).toFixed(2);
          task.status = "completed";
          task.progress = 100;
          task.progressPercent = 100;
          task.outputSizeBytes = stat.size;
          this.logForTask(
            task,
            `\n🎉 [렌더링 완료!] '${slug}' 통합 시나리오 MP4 갱신 완료 (${sizeMb}MB${blurAppliedCount > 0 ? `, 블러 ${blurAppliedCount}개 적용` : ""}, 소요 시간: ${elapsed}초)`
          );
        } else {
          task.status = "failed";
          task.error = "통합 시나리오 고속 합성 실패";
          this.logForTask(task, `❌ [렌더링 실패] '${slug}' 통합 시나리오 합성에 실패했습니다.`);
        }
        this.emit("status", task);
        return;
      }

      // 3. Load edit-plan/moments and decide Full vs Partial Blur vs Cache-Reuse render mode
      const rawEditPlan: EditPlan = JSON.parse(fs.readFileSync(editPlanPath, "utf-8"));
      const momentsFile: MomentsFile = fs.existsSync(momentsPath)
        ? JSON.parse(fs.readFileSync(momentsPath, "utf-8"))
        : {
            metadata: {
              url: "",
              viewportWidth: 1920,
              viewportHeight: 1080,
              totalDurationMs: 10000,
              recordingStart: new Date().toISOString(),
            },
            moments: [],
          };

      const scaledEditPlan = scaleEditPlanForFps(rawEditPlan, momentsFile, targetFps);
      const baseMp4Path = path.join(dataDir, "rendered.base.mp4");
      const baseJsonPath = path.join(dataDir, "rendered.base.json");
      const latestSrcMtimeMs = getLatestMtimeMs(path.join(rootDir, "src"));

      const partialPlan = planPartialBlurRender({
        dataDir,
        targetFps,
        recordingPath,
        latestSrcMtimeMs,
        scaledEditPlan,
        momentsFile,
      });

      const saveRenderedBaseMeta = (preserveOutputNarSig = false) => {
        let prevOutputNarSig: string | undefined;
        if (preserveOutputNarSig && fs.existsSync(baseJsonPath)) {
          try {
            const oldMeta = JSON.parse(fs.readFileSync(baseJsonPath, "utf-8"));
            if (typeof oldMeta?.outputNarrationSignature === "string") {
              prevOutputNarSig = oldMeta.outputNarrationSignature;
            }
          } catch {}
        }
        const baseMeta: RenderedBaseMeta = {
          fps: targetFps,
          width: 1920,
          height: 1080,
          bakedIntroDurationMs: Number(scaledEditPlan.narration?.bakedIntroDurationMs || 0),
          totalDurationFrames: scaledEditPlan.totalDurationFrames,
          planFps: targetFps,
          timeRegions: scaledEditPlan.timeRegions || [],
          nonBlurSignature: partialPlan.nonBlurSignature,
          blurRegionsSnapshot: cloneBlurRegionsSnapshot(scaledEditPlan.blurRegions),
          outputNarrationSignature: prevOutputNarSig,
        };
        fs.writeFileSync(baseJsonPath, JSON.stringify(baseMeta, null, 2), "utf-8");
      };

      const emitSubStageProgress = (percent: number, stageLabel: string) => {
        const clamped = Math.max(0, Math.min(99, Math.round(percent)));
        if (clamped > (task.progress ?? 0) || stageLabel) {
          task.progress = Math.max(task.progress ?? 0, clamped);
          task.progressPercent = task.progress;
          const filled = Math.min(20, Math.max(0, Math.round((task.progress / 100) * 20)));
          const empty = 20 - filled;
          const bar = `[${"█".repeat(filled)}${"░".repeat(empty)}]`;
          this.logForTask(task, `🎞️ [${slug}] ${stageLabel}: ${bar} ${task.progress}%`, true);
          this.emit("progress", task);
        }
      };

      const checkRequiresNarrationCompose = (): boolean => {
        const narPath = path.join(dataDir, "narration.json");
        if (!fs.existsSync(narPath)) return false;
        try {
          const nar = JSON.parse(fs.readFileSync(narPath, "utf-8"));
          const cues = Array.isArray(nar?.cues) ? nar.cues : [];
          const hasAudio = nar?.enabled !== false && cues.some((c: any) => Boolean(c?.audioFile));
          const hasSubtitles =
            nar?.showSubtitles !== false &&
            cues.some((c: any) => String(c?.text || "").trim().length > 0);
          const hasIntro =
            nar?.introBakedIntoVideo !== false &&
            nar?.showIntroToc !== false &&
            nar?.introToc?.enabled !== false &&
            Boolean(nar?.introToc) &&
            Number(nar?.bakedIntroDurationMs || 0) > 500;
          return hasAudio || hasSubtitles || hasIntro;
        } catch {
          return false;
        }
      };

      const finalizeOutputFromBase = async (
        allowPartialOutputPatch = false
      ): Promise<{ ok: boolean; error?: string }> => {
        saveRenderedBaseMeta(allowPartialOutputPatch);
        const requiresNarration = checkRequiresNarrationCompose();
        try {
          if (allowPartialOutputPatch && partialPlan.dirtyRanges.length > 0) {
            this.logForTask(
              task,
              `  * 최종 MP4 키프레임 부분 패치 시도 (무변경 구간·오디오 -c copy 유지)...`
            );
            const patchRes = await fastApplyPartialBlurToOutputMp4({
              slug,
              dirtyRanges: partialPlan.dirtyRanges,
              onProgress: (ratio) => emitSubStageProgress(87 + ratio * 12, "최종 MP4 부분 패치"),
            });
            if (patchRes.updated) {
              this.logForTask(task, `  ✅ 최종 MP4 키프레임 초고속 패치 완료 (무재인코딩 -c copy)`);
              return { ok: true };
            }
          }

          this.logForTask(task, `  * 자막·음성 고속 레이어 합성 중 (rendered.base.mp4 -> output/${slug}.mp4)...`);
          let lastPct = -1;
          const fastRes = await fastApplyNarrationToRenderedMp4(slug, {
            onProgress: (ratio) => {
              const p = Math.round(88 + ratio * 11);
              if (p > lastPct) {
                lastPct = p;
                emitSubStageProgress(p, "자막·음성 합성");
              }
            },
          });
          if (fastRes.updated) {
            this.logForTask(task, `  ✅ 자막·음성 고속 레이어 합성 완료`);
            return { ok: true };
          }
          if (!requiresNarration) {
            linkOrCopyFileSync(baseMp4Path, outputFilePath);
            return { ok: true };
          }
          const errMsg = fastRes.error || "자막·음성 레이어 합성이 완료되지 않았습니다.";
          this.logForTask(task, `❌ [자막·음성 합성 실패] ${errMsg}`);
          return { ok: false, error: errMsg };
        } catch (composeErr: any) {
          const errMsg = composeErr?.message || String(composeErr);
          if (!requiresNarration) {
            console.warn(`[RenderRunner] 무대본 베이스 복사 폴백:`, errMsg);
            linkOrCopyFileSync(baseMp4Path, outputFilePath);
            return { ok: true };
          }
          console.error(`[RenderRunner] 자막·음성 합성 치명 오류:`, composeErr);
          this.logForTask(task, `❌ [자막·음성 합성 오류] ${errMsg}`);
          return { ok: false, error: `자막·음성 합성 오류: ${errMsg}` };
        }
      };

      if (partialPlan.mode === "skip-remotion" && fs.existsSync(baseMp4Path)) {
        task.totalFrames = scaledEditPlan.totalDurationFrames;
        this.logForTask(task, `⚡ [고속 캐시 재사용] ${partialPlan.reason}`);
        task.progress = 60;
        task.progressPercent = 60;
        this.emit("progress", task);

        const finalizeRes = await finalizeOutputFromBase(false);

        task.endTime = Date.now();
        const elapsed = ((task.endTime - task.startTime) / 1000).toFixed(1);
        if (finalizeRes.ok && fs.existsSync(outputFilePath)) {
          const stat = fs.statSync(outputFilePath);
          const sizeMb = (stat.size / (1024 * 1024)).toFixed(2);
          task.status = "completed";
          task.progress = 100;
          task.progressPercent = 100;
          task.renderedFrames = task.totalFrames;
          task.currentFrame = task.totalFrames;
          task.outputSizeBytes = stat.size;
          this.logForTask(
            task,
            `\n🎉 [렌더링 완료!] '${slug}' 최종 MP4 고속 갱신 완료 (${sizeMb}MB, ${targetFps}fps, 소요 시간: ${elapsed}초)`
          );
        } else {
          task.status = "failed";
          task.error = finalizeRes.error || "고속 재합성 출력 파일 생성 실패";
          this.logForTask(task, `❌ [렌더링 실패] '${slug}' 고속 재합성에 실패했습니다: ${task.error}`);
        }
        this.emit("status", task);
        return;
      }

      // 4. Get or build cached Remotion bundle (0ms on cache hit)
      bundleDir = await this.getOrBuildRemotionBundle(rootDir, task);

      if ((task.status as string) === "stopped") return;

      // 5. Stage isolated scenario video & narration assets into bundleDir/public and rootDir/public via NTFS hardlinks (0ms)
      const videoRelPath = `renders/${stageFolderName}/recording.mp4`;
      const publicStageVideo = path.join(rootDir, "public", "renders", stageFolderName, "recording.mp4");
      const bundleStageVideo = path.join(bundleDir, "public", "renders", stageFolderName, "recording.mp4");
      linkOrCopyFileSync(recordingPath, publicStageVideo);
      linkOrCopyFileSync(recordingPath, bundleStageVideo);

      const srcAudioDir = path.join(dataDir, "audio");
      if (fs.existsSync(srcAudioDir)) {
        const publicNarrDir = path.join(rootDir, "public", "narration", slug);
        const bundleNarrDir = path.join(bundleDir, "public", "narration", slug);
        fs.mkdirSync(publicNarrDir, { recursive: true });
        fs.mkdirSync(bundleNarrDir, { recursive: true });
        for (const f of fs.readdirSync(srcAudioDir)) {
          if (f.endsWith(".mp3")) {
            const srcMp3 = path.join(srcAudioDir, f);
            linkOrCopyFileSync(srcMp3, path.join(publicNarrDir, f));
            linkOrCopyFileSync(srcMp3, path.join(bundleNarrDir, f));
          }
        }
      }

      // 6. Build isolated inputProps JSON scaled to targetFps (30fps or 60fps) without touching src/Root.tsx
      const baseEditPlan: EditPlan = {
        ...scaledEditPlan,
        narration: scaledEditPlan.narration
          ? {
              ...scaledEditPlan.narration,
              enabled: false,
              showSubtitles: false,
            }
          : undefined,
      };

      const inputProps = {
        editPlan: baseEditPlan,
        moments: momentsFile,
        videoFileName: videoRelPath,
        showCursor: true,
        showSfx: false,
      };
      fs.writeFileSync(propsFilePath, JSON.stringify(inputProps), "utf-8");

      const cpuThreads = os.cpus()?.length || 8;
      const concurrency = Math.max(4, Math.min(8, Math.floor(cpuThreads * 0.7)));
      const remotionCliPath = path.join(rootDir, "node_modules", "@remotion", "cli", "remotion-cli.js");

      const commonCliPrefix = [
        remotionCliPath,
        "render",
        bundleDir,
        "ScreenDemo",
      ];
      const commonCliSuffix = [
        `--props=${propsFilePath}`,
        "--gl=angle",
        `--concurrency=${concurrency}`,
        "--image-format=jpeg",
        "--jpeg-quality=85",
        "--x264-preset=veryfast",
        "--overwrite",
      ];

      const tempPartialFiles: string[] = [];
      const tempStitchedPath = path.join(dataDir, `.render-base-stitched-${task.id}.mp4`);
      const cleanupStaging = () => {
        try {
          if (fs.existsSync(propsFilePath)) {
            fs.unlinkSync(propsFilePath);
          }
        } catch {}
        for (const pf of tempPartialFiles) {
          try {
            if (fs.existsSync(pf)) fs.unlinkSync(pf);
          } catch {}
        }
        try {
          if (fs.existsSync(tempStitchedPath)) fs.unlinkSync(tempStitchedPath);
        } catch {}
        try {
          const pubStageDir = path.join(rootDir, "public", "renders", stageFolderName);
          if (fs.existsSync(pubStageDir)) {
            fs.rmSync(pubStageDir, { recursive: true, force: true });
          }
        } catch {}
        try {
          if (bundleDir) {
            const bdlStageDir = path.join(bundleDir, "public", "renders", stageFolderName);
            if (fs.existsSync(bdlStageDir)) {
              fs.rmSync(bdlStageDir, { recursive: true, force: true });
            }
          }
        } catch {}
      };

      let renderExitCode = 0;
      let baseReady = false;
      let partialSucceeded = false;

      if (partialPlan.mode === "partial") {
        task.totalFrames = partialPlan.dirtyFrameCount;
        this.logForTask(
          task,
          `⚡ [부분 렌더링 모드] ${partialPlan.reason} (${targetFps}fps · 멀티코어 ${concurrency}스레드)`
        );
        this.emit("status", task);

        let renderedSoFar = 0;
        for (let i = 0; i < partialPlan.dirtyRanges.length; i++) {
          if ((task.status as string) === "stopped") break;
          const r = partialPlan.dirtyRanges[i];
          const chunkCount = r.endFrame - r.startFrame + 1;
          const chunkRel = `data/${slug}/.render-partial-${task.id}-${i}.mp4`;
          const chunkAbs = path.join(rootDir, chunkRel);
          tempPartialFiles.push(chunkAbs);

          this.logForTask(
            task,
            `  * 부분 구간 #${i + 1}/${partialPlan.dirtyRanges.length}: 프레임 ${r.startFrame}~${r.endFrame} (${chunkCount}f)`
          );

          const chunkArgs = [
            ...commonCliPrefix,
            chunkRel,
            ...commonCliSuffix,
            `--frames=${r.startFrame}-${r.endFrame}`,
          ];

          renderExitCode = await this.runRemotionCliRender({
            rootDir,
            cliArgs: chunkArgs,
            task,
            slug,
            targetFps,
            frameOffset: renderedSoFar,
            overallTotalFrames: partialPlan.dirtyFrameCount,
            maxProgressPercent: 75,
          });
          if (renderExitCode !== 0 || (task.status as string) === "stopped") {
            break;
          }
          renderedSoFar += chunkCount;
        }

        if ((task.status as string) === "stopped") {
          cleanupStaging();
          return;
        }

        if (renderExitCode === 0) {
          try {
            emitSubStageProgress(76, "베이스 키프레임 병합 준비");
            this.logForTask(
              task,
              `  * FFmpeg 프레임 정밀 병합 중 (기존 베이스 + 수정 구간 ${partialPlan.dirtyRanges.length}개)...`
            );

            let lastStitchPct = 76;
            const stitchRes = await stitchPartialRenderedBase({
              baseMp4Path,
              totalFrames: scaledEditPlan.totalDurationFrames,
              fps: targetFps,
              dirtyRanges: partialPlan.dirtyRanges,
              chunkPaths: tempPartialFiles,
              tempOutPath: tempStitchedPath,
              onProgress: (ratio) => {
                const p = Math.round(76 + ratio * 11);
                if (p > lastStitchPct) {
                  lastStitchPct = p;
                  emitSubStageProgress(p, "베이스 GOP 병합");
                }
              },
            });
            baseReady = fs.existsSync(baseMp4Path);
            partialSucceeded = baseReady;
            if (baseReady) {
              this.logForTask(
                task,
                `  ✅ 베이스 병합 완료 (${stitchRes.mode === "gop-copy" ? "키프레임 무재인코딩 -c copy" : "전체 트림 병합"})`
              );
            }
          } catch (stitchErr: any) {
            this.logForTask(
              task,
              `⚠️ 부분 병합 실패(${stitchErr?.message || stitchErr}) — 전체 렌더링으로 안전 전환합니다.`
            );
            baseReady = false;
          }
        }

        if (!baseReady && (task.status as string) !== "stopped") {
          task.totalFrames = scaledEditPlan.totalDurationFrames;
          this.logForTask(
            task,
            `  * 전체 렌더링 폴백 실행: ${targetFps}fps (총 ${scaledEditPlan.totalDurationFrames}프레임)`
          );
          const fullArgs = [
            ...commonCliPrefix,
            `data/${slug}/rendered.base.mp4`,
            ...commonCliSuffix,
          ];
          renderExitCode = await this.runRemotionCliRender({
            rootDir,
            cliArgs: fullArgs,
            task,
            slug,
            targetFps,
            frameOffset: 0,
            overallTotalFrames: scaledEditPlan.totalDurationFrames,
            maxProgressPercent: 88,
          });
          baseReady = renderExitCode === 0 && fs.existsSync(baseMp4Path);
        }
      } else {
        task.totalFrames = scaledEditPlan.totalDurationFrames;
        this.logForTask(
          task,
          `  * 설정: ${targetFps}fps (총 ${scaledEditPlan.totalDurationFrames}프레임) · 멀티코어 ${concurrency}스레드 · JPEG/veryfast 가속`
        );
        this.logForTask(task, `  * 사유: ${partialPlan.reason}`);
        this.emit("status", task);

        const fullArgs = [
          ...commonCliPrefix,
          `data/${slug}/rendered.base.mp4`,
          ...commonCliSuffix,
        ];
        renderExitCode = await this.runRemotionCliRender({
          rootDir,
          cliArgs: fullArgs,
          task,
          slug,
          targetFps,
          frameOffset: 0,
          overallTotalFrames: scaledEditPlan.totalDurationFrames,
          maxProgressPercent: 88,
        });
        baseReady = renderExitCode === 0 && fs.existsSync(baseMp4Path);
      }

      cleanupStaging();

      if ((task.status as string) === "stopped") {
        return;
      }

      let finalizeRes: { ok: boolean; error?: string } = { ok: false };
      if (baseReady && fs.existsSync(baseMp4Path)) {
        finalizeRes = await finalizeOutputFromBase(partialSucceeded);
      }

      task.endTime = Date.now();
      const elapsed = ((task.endTime - task.startTime) / 1000).toFixed(1);

      if (baseReady && finalizeRes.ok && fs.existsSync(outputFilePath)) {
        const stat = fs.statSync(outputFilePath);
        const sizeMb = (stat.size / (1024 * 1024)).toFixed(2);
        task.status = "completed";
        task.progress = 100;
        task.progressPercent = 100;
        if (task.totalFrames) {
          task.renderedFrames = task.totalFrames;
          task.currentFrame = task.totalFrames;
        }
        task.outputSizeBytes = stat.size;
        this.logForTask(
          task,
          `\n🎉 [렌더링 완료!] '${slug}' 최종 MP4 파일 생성 완료 (${sizeMb}MB, ${targetFps}fps, 소요 시간: ${elapsed}초)`
        );
      } else {
        task.status = "failed";
        task.error = finalizeRes.error || `종료 코드: ${renderExitCode}`;
        this.logForTask(
          task,
          `❌ [렌더링 실패] '${slug}' 처리에 실패했습니다 (${task.error}, 소요 시간: ${elapsed}초)`
        );
      }

      this.emit("status", task);
    } catch (err: any) {
      if (task.status !== "stopped") {
        task.status = "failed";
        task.error = err?.message || String(err);
        task.endTime = Date.now();
        this.logForTask(task, `❌ [렌더링 준비 오류] ${task.error}`);
        this.emit("status", task);
      }
    } finally {
      // Clean up temporary isolated staging files immediately
      try {
        if (fs.existsSync(propsFilePath)) {
          fs.unlinkSync(propsFilePath);
        }
      } catch {}
      try {
        const pubStageDir = path.join(rootDir, "public", "renders", stageFolderName);
        if (fs.existsSync(pubStageDir)) {
          fs.rmSync(pubStageDir, { recursive: true, force: true });
        }
      } catch {}
      try {
        if (bundleDir) {
          const bdlStageDir = path.join(bundleDir, "public", "renders", stageFolderName);
          if (fs.existsSync(bdlStageDir)) {
            fs.rmSync(bdlStageDir, { recursive: true, force: true });
          }
        }
      } catch {}
      try {
        if (fs.existsSync(dataDir)) {
          for (const entry of fs.readdirSync(dataDir)) {
            if (
              entry.startsWith(`.render-partial-${task.id}-`) ||
              entry === `.render-base-stitched-${task.id}.mp4`
            ) {
              try {
                fs.unlinkSync(path.join(dataDir, entry));
              } catch {}
            }
          }
        }
      } catch {}

      // Advance to next queued render task if any
      if (this.queue.length > 0) {
        const nextTask = this.queue.shift()!;
        nextTask.status = "running";
        this.currentTask = nextTask;
        this.emit("status", nextTask);
        void this.executeTask(nextTask);
      }
    }
  }

  private runRemotionCliRender(params: {
    rootDir: string;
    cliArgs: string[];
    task: RenderTask;
    slug: string;
    targetFps: 30 | 60;
    frameOffset: number;
    overallTotalFrames: number;
    maxProgressPercent: number;
  }): Promise<number> {
    const {
      rootDir,
      cliArgs,
      task,
      slug,
      targetFps,
      frameOffset,
      overallTotalFrames,
      maxProgressPercent,
    } = params;

    return new Promise<number>((resolve) => {
      const child = spawn(process.execPath, cliArgs, {
        cwd: rootDir,
        shell: false,
        env: { ...process.env, FORCE_COLOR: "1" },
        windowsHide: true,
      });

      this.childProcess = child;

      let isRenderingFrames = false;
      let lastLoggedPercent = -1;
      let lastLogTime = 0;
      let stdoutBuffer = "";

      child.stdout.on("data", (data) => {
        const rawText = data.toString("utf-8");
        stdoutBuffer += rawText;

        const chunks = stdoutBuffer.split(/[\r\n]+/);
        if (!rawText.endsWith("\n") && !rawText.endsWith("\r")) {
          stdoutBuffer = chunks.pop() || "";
        } else {
          stdoutBuffer = "";
        }

        for (const rawLine of chunks) {
          const line = rawLine.replace(/\u001b\[[0-9;]*[a-zA-Z]/g, "").trim();
          if (!line) continue;

          if (line.includes("Composition ") || line.includes("Concurrency ") || line.includes("Codec ")) {
            isRenderingFrames = true;
            lastLoggedPercent = -1;
            this.logForTask(task, line);
            continue;
          }

          const percentMatch = line.match(/(\d+(?:\.\d+)?)%/);
          const frameMatch = line.match(/(\d+)\s*(?:\/|of)\s*(\d+)/i);

          if (isRenderingFrames && (frameMatch || percentMatch)) {
            let localCurrent = 0;
            let localTotal = overallTotalFrames;
            let globalPercent = 0;

            if (frameMatch) {
              localCurrent = parseInt(frameMatch[1], 10);
              localTotal = Math.max(1, parseInt(frameMatch[2], 10));
              const globalCurrent = frameOffset + localCurrent;
              globalPercent = Math.min(
                maxProgressPercent,
                Math.round((globalCurrent / Math.max(1, overallTotalFrames)) * maxProgressPercent)
              );
              task.renderedFrames = globalCurrent;
              task.currentFrame = globalCurrent;
              task.totalFrames = overallTotalFrames;
            } else if (percentMatch) {
              const localRatio = Math.max(0, Math.min(1, parseFloat(percentMatch[1]) / 100));
              const approxLocal = Math.round(localRatio * localTotal);
              const globalCurrent = frameOffset + approxLocal;
              globalPercent = Math.min(
                maxProgressPercent,
                Math.round((globalCurrent / Math.max(1, overallTotalFrames)) * maxProgressPercent)
              );
            }

            task.progress = globalPercent;
            task.progressPercent = globalPercent;

            const now = Date.now();
            if (globalPercent > lastLoggedPercent || now - lastLogTime >= 450 || localCurrent >= localTotal) {
              lastLoggedPercent = globalPercent;
              lastLogTime = now;
              const filled = Math.min(20, Math.max(0, Math.round((globalPercent / 100) * 20)));
              const empty = 20 - filled;
              const bar = `[${"█".repeat(filled)}${"░".repeat(empty)}]`;
              const shownFrame = task.currentFrame ?? frameOffset + localCurrent;
              const frameInfo =
                overallTotalFrames > 0
                  ? ` (${shownFrame}/${overallTotalFrames}f · ${targetFps}fps)`
                  : "";
              this.logForTask(task, `🎞️ [${slug}] 렌더링: ${bar} ${globalPercent}%${frameInfo}`, true);
              this.emit("progress", task);
            }
            continue;
          }

          if (!isRenderingFrames && percentMatch) {
            continue;
          }

          this.logForTask(task, line);
        }
      });

      child.stderr.on("data", (data) => {
        const text = data.toString("utf-8");
        if (
          text.includes("ExperimentalWarning") ||
          text.includes("DeprecationWarning") ||
          text.includes("Debugger attached")
        ) {
          return;
        }

        const lines = text.split("\n");
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line) continue;
          if (
            line.includes("[Warn]") ||
            line.includes("WARNING") ||
            line.includes("⚠️") ||
            line.toLowerCase().startsWith("warning:")
          ) {
            this.logForTask(task, `⚠️ ${line}`);
          } else if (line.includes("[ERR]") || line.includes("Error:") || line.includes("❌")) {
            this.logForTask(task, `[ERR] ${line}`);
          } else {
            this.logForTask(task, line);
          }
        }
      });

      child.on("close", (code) => {
        this.childProcess = null;
        resolve(code ?? 1);
      });

      child.on("error", (err) => {
        this.childProcess = null;
        if (task.status !== "stopped") {
          this.logForTask(task, `❌ [렌더러 프로세스 오류] ${err.message}`);
        }
        resolve(1);
      });
    });
  }

  stopCurrentTask(slug?: string): boolean {
    // 1. If a specific slug is requested and it's in the waiting queue, remove only that queued item
    if (slug) {
      const qIdx = this.queue.findIndex((q) => q.slug === slug);
      if (qIdx >= 0) {
        const [removed] = this.queue.splice(qIdx, 1);
        removed.status = "stopped";
        removed.endTime = Date.now();
        this.logForTask(removed, `⏹️ '${slug}' 렌더링 대기열 작업이 취소되었습니다.`);
        this.emit("status", removed);
        return true;
      }
      if (this.currentTask && this.currentTask.slug !== slug) {
        return false;
      }
    } else {
      // If stopping all without slug, clear waiting queue too
      while (this.queue.length > 0) {
        const q = this.queue.shift()!;
        q.status = "stopped";
        q.endTime = Date.now();
        this.emit("status", q);
      }
    }

    if (this.childProcess || (this.currentTask && this.currentTask.status === "running")) {
      const pid = this.childProcess?.pid;
      if (pid) {
        if (process.platform === "win32") {
          try {
            spawnSync("taskkill", ["/pid", pid.toString(), "/T", "/F"], { stdio: "ignore", windowsHide: true });
          } catch (e) {
            console.error("taskkill error:", e);
          }
        } else {
          try {
            this.childProcess?.kill("SIGKILL");
          } catch {}
        }
      }

      if (this.currentTask) {
        this.currentTask.status = "stopped";
        this.currentTask.endTime = Date.now();
        this.logForTask(this.currentTask, `⏹️ 사용자에 의해 '${this.currentTask.slug}' 비디오 렌더링이 중단되었습니다.`);
        this.emit("status", this.currentTask);
      }

      this.childProcess = null;
      return true;
    }
    return false;
  }

  private logForTask(task: RenderTask, message: string, isProgress = false) {
    const lines = message.split("\n");
    for (const line of lines) {
      if (!line.trim()) continue;
      if (isProgress) {
        const lastIdx = task.logs.length - 1;
        if (
          lastIdx >= 0 &&
          (task.logs[lastIdx].includes("렌더링:") ||
            task.logs[lastIdx].includes("비디오 프레임 렌더링:") ||
            task.logs[lastIdx].includes("렌더링 진행:"))
        ) {
          task.logs[lastIdx] = line;
        } else {
          task.logs.push(line);
        }
        this.emit("log", {
          taskId: task.id,
          slug: task.slug,
          line,
          isProgress: true,
          percent: task.progress ?? task.progressPercent ?? 0,
          renderedFrames: task.renderedFrames ?? task.currentFrame ?? 0,
          totalFrames: task.totalFrames ?? 0,
          task,
        });
      } else {
        task.logs.push(line);
        this.emit("log", { taskId: task.id, slug: task.slug, line, isProgress: false, task });
      }
    }
  }
}

export const renderRunner = new RenderRunner();
