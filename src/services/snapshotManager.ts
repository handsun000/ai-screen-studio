import * as fs from "fs";
import * as path from "path";
import { replaceFileSafeWithNewInode } from "./storageOptimizerService";

const ROOT_DIR = path.resolve(__dirname, "..", "..");
const DATA_DIR = path.join(ROOT_DIR, "data");
const OUTPUT_DIR = path.join(ROOT_DIR, "output");
const PUBLIC_DIR = path.join(ROOT_DIR, "public");
const MAX_SNAPSHOTS_PER_SCENARIO = 5;

const SNAPSHOT_FILES = [
  "browse-plan.json",
  "recording.mp4",
  "recording.body.mp4",
  "moments.json",
  "moments.body.json",
  "edit-plan.json",
  "narration.json",
  "video-edits.json",
  "intro-slide.png",
  "intro-slide-render.png",
];

export type SnapshotTrigger =
  | "before_eyedropper"
  | "before_ai_plan"
  | "before_record"
  | "before_restore"
  | "manual";

export interface ScenarioSnapshotMeta {
  id: string;
  slug: string;
  createdAt: string;
  trigger: SnapshotTrigger;
  files: string[];
  hasAudioDir: boolean;
  hasOutputMp4: boolean;
  totalBytes: number;
}

function getSnapshotsRoot(slug: string): string {
  return path.join(DATA_DIR, slug, "_snapshots");
}

function linkOrCopyFile(src: string, dst: string): number {
  const stat = fs.statSync(src);
  if (!stat.isFile()) return 0;
  // Text/JSON files are small and often overwritten in-place via fs.writeFileSync,
  // so always copy them independently; only hardlink large binary media assets.
  if (src.toLowerCase().endsWith(".json")) {
    fs.copyFileSync(src, dst);
    return stat.size;
  }
  try {
    if (fs.existsSync(dst)) fs.unlinkSync(dst);
    fs.linkSync(src, dst);
  } catch {
    fs.copyFileSync(src, dst);
  }
  return stat.size;
}

function copyOrLinkDir(srcDir: string, dstDir: string): number {
  if (!fs.existsSync(srcDir)) return 0;
  fs.mkdirSync(dstDir, { recursive: true });
  let total = 0;
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const s = path.join(srcDir, entry.name);
    const d = path.join(dstDir, entry.name);
    if (entry.isFile()) {
      total += linkOrCopyFile(s, d);
    }
  }
  return total;
}

function formatSnapshotTimestamp(d: Date): string {
  const pad = (n: number, len = 2) => String(n).padStart(len, "0");
  return (
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-` +
    `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${pad(d.getMilliseconds(), 3)}`
  );
}

/**
 * Creates a fast NTFS-hardlinked snapshot of all core files for a scenario
 * before any destructive overwrite (eyedropper save, AI plan regeneration, re-recording, restore).
 */
export function createScenarioSnapshot(
  slug: string,
  trigger: SnapshotTrigger,
  excludePruneId?: string
): ScenarioSnapshotMeta | null {
  const sDir = path.join(DATA_DIR, slug);
  if (!fs.existsSync(sDir)) return null;

  const existingFiles = SNAPSHOT_FILES.filter((f) => {
    const p = path.join(sDir, f);
    try {
      return fs.existsSync(p) && fs.statSync(p).isFile();
    } catch {
      return false;
    }
  });
  const audioDir = path.join(sDir, "audio");
  const hasAudioDir = fs.existsSync(audioDir) && fs.readdirSync(audioDir).some((f) => f.endsWith(".mp3"));
  const outputMp4 = path.join(OUTPUT_DIR, `${slug}.mp4`);
  const hasOutputMp4 = fs.existsSync(outputMp4);

  if (existingFiles.length === 0 && !hasAudioDir && !hasOutputMp4) {
    return null;
  }

  const now = new Date();
  const snapshotId = `${formatSnapshotTimestamp(now)}_${trigger}`;
  const snapRoot = getSnapshotsRoot(slug);
  const snapDir = path.join(snapRoot, snapshotId);
  fs.mkdirSync(snapDir, { recursive: true });

  let totalBytes = 0;
  for (const fname of existingFiles) {
    totalBytes += linkOrCopyFile(path.join(sDir, fname), path.join(snapDir, fname));
  }
  if (hasAudioDir) {
    totalBytes += copyOrLinkDir(audioDir, path.join(snapDir, "audio"));
  }
  if (hasOutputMp4) {
    totalBytes += linkOrCopyFile(outputMp4, path.join(snapDir, "__output.mp4"));
  }

  const meta: ScenarioSnapshotMeta = {
    id: snapshotId,
    slug,
    createdAt: now.toISOString(),
    trigger,
    files: existingFiles,
    hasAudioDir,
    hasOutputMp4,
    totalBytes,
  };
  fs.writeFileSync(path.join(snapDir, "meta.json"), JSON.stringify(meta, null, 2), "utf-8");

  // Prune oldest snapshots beyond MAX_SNAPSHOTS_PER_SCENARIO
  pruneOldSnapshots(slug, MAX_SNAPSHOTS_PER_SCENARIO, excludePruneId);

  return meta;
}

function pruneOldSnapshots(slug: string, maxKeep: number, excludeSnapshotId?: string): void {
  const snapRoot = getSnapshotsRoot(slug);
  if (!fs.existsSync(snapRoot)) return;
  const dirs = fs
    .readdirSync(snapRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort()
    .reverse();

  for (const oldName of dirs.slice(maxKeep)) {
    if (excludeSnapshotId && oldName === excludeSnapshotId) continue;
    try {
      fs.rmSync(path.join(snapRoot, oldName), { recursive: true, force: true });
    } catch {}
  }
}

export function listScenarioSnapshots(slug: string): ScenarioSnapshotMeta[] {
  const snapRoot = getSnapshotsRoot(slug);
  if (!fs.existsSync(snapRoot)) return [];

  const dirs = fs
    .readdirSync(snapRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort()
    .reverse();

  const out: ScenarioSnapshotMeta[] = [];
  for (const dirName of dirs) {
    const metaPath = path.join(snapRoot, dirName, "meta.json");
    if (!fs.existsSync(metaPath)) continue;
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, "utf-8")) as ScenarioSnapshotMeta;
      out.push(meta);
    } catch {}
  }
  return out;
}

export function deleteScenarioSnapshot(slug: string, snapshotId: string): boolean {
  if (!snapshotId || snapshotId.includes("..") || snapshotId.includes("/") || snapshotId.includes("\\")) {
    return false;
  }
  const snapDir = path.join(getSnapshotsRoot(slug), snapshotId);
  if (!fs.existsSync(snapDir)) return false;
  fs.rmSync(snapDir, { recursive: true, force: true });
  return true;
}

/**
 * Restores a scenario from a saved snapshot.
 * Automatically creates a safety snapshot ("before_restore") of the current state first.
 */
export function restoreScenarioSnapshot(
  slug: string,
  snapshotId: string
): { restoredFiles: string[]; backupId?: string } {
  if (!snapshotId || snapshotId.includes("..") || snapshotId.includes("/") || snapshotId.includes("\\")) {
    throw new Error("유효하지 않은 스냅샷 ID입니다.");
  }
  const snapDir = path.join(getSnapshotsRoot(slug), snapshotId);
  if (!fs.existsSync(snapDir)) {
    throw new Error(`스냅샷을 찾을 수 없습니다: ${snapshotId}`);
  }

  // Create safety backup of current state before overwriting (never prune the snapshot being restored!)
  const safetyBackup = createScenarioSnapshot(slug, "before_restore", snapshotId);

  const sDir = path.join(DATA_DIR, slug);
  fs.mkdirSync(sDir, { recursive: true });
  const restoredFiles: string[] = [];

  for (const fname of SNAPSHOT_FILES) {
    const src = path.join(snapDir, fname);
    const dst = path.join(sDir, fname);
    if (fs.existsSync(src)) {
      if (fname.endsWith(".mp4")) {
        const tmpCopy = path.join(sDir, `${fname}.restore_tmp`);
        fs.copyFileSync(src, tmpCopy);
        replaceFileSafeWithNewInode(tmpCopy, dst);
      } else {
        if (fs.existsSync(dst)) {
          try {
            fs.unlinkSync(dst);
          } catch {}
        }
        fs.copyFileSync(src, dst);
      }
      restoredFiles.push(fname);
    }
  }

  for (const staleCache of ["rendered.base.mp4", "rendered.base.json"]) {
    const sp = path.join(sDir, staleCache);
    if (fs.existsSync(sp)) {
      try {
        fs.unlinkSync(sp);
      } catch {}
    }
  }

  const snapAudio = path.join(snapDir, "audio");
  if (fs.existsSync(snapAudio)) {
    const dstAudio = path.join(sDir, "audio");
    try {
      fs.rmSync(dstAudio, { recursive: true, force: true });
    } catch {}
    copyOrLinkDir(snapAudio, dstAudio);
    restoredFiles.push("audio/");

    const pubNarDir = path.join(PUBLIC_DIR, "narration", slug);
    try {
      fs.rmSync(pubNarDir, { recursive: true, force: true });
    } catch {}
    copyOrLinkDir(snapAudio, pubNarDir);
  }

  // Sync recording.mp4 -> public/videos/<slug>.mp4 so preview player sees restored video
  const restoredRec = path.join(sDir, "recording.mp4");
  if (fs.existsSync(restoredRec)) {
    try {
      const pubVideosDir = path.join(PUBLIC_DIR, "videos");
      fs.mkdirSync(pubVideosDir, { recursive: true });
      const pubRec = path.join(pubVideosDir, `${slug}.mp4`);
      if (fs.existsSync(pubRec)) fs.unlinkSync(pubRec);
      linkOrCopyFile(restoredRec, pubRec);
    } catch {}
  }

  // Remove stale video-edits.json / .undo backups if snapshot predates them
  if (!fs.existsSync(path.join(snapDir, "video-edits.json"))) {
    for (const stale of ["video-edits.json", "video-edits.undo.json"]) {
      const sp = path.join(sDir, stale);
      if (fs.existsSync(sp)) {
        try {
          fs.unlinkSync(sp);
        } catch {}
      }
    }
  }

  const snapOut = path.join(snapDir, "__output.mp4");
  if (fs.existsSync(snapOut)) {
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
    const dstOut = path.join(OUTPUT_DIR, `${slug}.mp4`);
    if (fs.existsSync(dstOut)) {
      try {
        fs.unlinkSync(dstOut);
      } catch {}
    }
    linkOrCopyFile(snapOut, dstOut);
    restoredFiles.push(`output/${slug}.mp4`);
  }

  return {
    restoredFiles,
    backupId: safetyBackup?.id,
  };
}
