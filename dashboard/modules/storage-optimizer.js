// Disk Storage Optimizer Drawer Controller
import { formatBytesToMbOrGb, showFluentDialog } from "./dialogs.js";

let latestStorageStats = null;
let storageStatsPromise = null;
let lastStorageStatsLoadedAt = 0;
let storageStatsReqSeq = 0;
const STORAGE_STATS_FRESH_MS = 15000;

export function updateSelectedStorageReclaimUI() {
  if (!latestStorageStats) return;
  const r = latestStorageStats.reclaimable || {};
  const chkHardlinks = document.getElementById("chk-storage-hardlinks");
  const chkTemp = document.getElementById("chk-storage-temp");
  const chkOrphan = document.getElementById("chk-storage-orphan");
  const chkUndo = document.getElementById("chk-storage-undo");
  const badgeEl = document.getElementById("storage-reclaim-badge");
  const execBtn = document.getElementById("btn-execute-storage-cleanup");

  let selectedBytes = 0;
  if (!chkHardlinks || chkHardlinks.checked) {
    selectedBytes += Number(r.deduplicateHardlinks?.bytes || 0);
  }
  if (!chkTemp || chkTemp.checked) {
    selectedBytes += Number(r.tempCacheFiles?.bytes || 0);
  }
  if (!chkOrphan || chkOrphan.checked) {
    selectedBytes += Number(r.orphanOutputs?.bytes || 0);
  }
  if (chkUndo && chkUndo.checked) {
    selectedBytes += Number(r.undoBackups?.bytes || 0);
  }

  if (badgeEl) {
    badgeEl.textContent =
      selectedBytes > 100 * 1024 ? `약 ${formatBytesToMbOrGb(selectedBytes)} 절감 가능` : "최적화 완료됨";
  }
  if (execBtn) {
    execBtn.disabled = selectedBytes <= 0;
  }
}

export async function loadStorageStats(force = false) {
  if (!force && storageStatsPromise) {
    return storageStatsPromise;
  }

  const reqId = ++storageStatsReqSeq;
  const summaryEl = document.getElementById("storage-stats-summary");
  const badgeEl = document.getElementById("storage-reclaim-badge");

  const task = (async () => {
    try {
      if (badgeEl) badgeEl.textContent = "분석 중...";
      const res = await fetch("/api/storage/stats");
      if (!res.ok) throw new Error("용량 조회 실패");
      const data = await res.json();
      if (reqId !== storageStatsReqSeq) return;
      const stats = data.stats;
      if (!stats) return;
      latestStorageStats = stats;
      lastStorageStatsLoadedAt = Date.now();

      const r = stats.reclaimable || {};
      const hlSizeEl = document.getElementById("storage-size-hardlinks");
      const tmpSizeEl = document.getElementById("storage-size-temp");
      const orpSizeEl = document.getElementById("storage-size-orphan");
      const undoSizeEl = document.getElementById("storage-size-undo");
      const toggleBtn = document.getElementById("btn-toggle-storage-drawer");

      if (hlSizeEl) {
        hlSizeEl.textContent = `${formatBytesToMbOrGb(r.deduplicateHardlinks?.bytes || 0)} (${r.deduplicateHardlinks?.count || 0}개)`;
      }
      if (tmpSizeEl) {
        tmpSizeEl.textContent = `${formatBytesToMbOrGb(r.tempCacheFiles?.bytes || 0)} (${r.tempCacheFiles?.count || 0}개)`;
      }
      if (orpSizeEl) {
        orpSizeEl.textContent = `${formatBytesToMbOrGb(r.orphanOutputs?.bytes || 0)} (${r.orphanOutputs?.count || 0}개)`;
      }
      if (undoSizeEl) {
        undoSizeEl.textContent = `${formatBytesToMbOrGb(r.undoBackups?.bytes || 0)} (${r.undoBackups?.count || 0}개)`;
      }

      if (summaryEl) {
        const savedText =
          stats.hardlinkSavedBytes > 1024 * 1024
            ? ` · 하드링크 절감 중: <strong>${formatBytesToMbOrGb(stats.hardlinkSavedBytes)}</strong>`
            : "";
        summaryEl.innerHTML = `실제 디스크 점유: <strong>${formatBytesToMbOrGb(stats.physicalTotalBytes)}</strong> <span style="opacity:0.8">(논리 합계: ${formatBytesToMbOrGb(stats.logicalTotalBytes)})</span>${savedText}`;
      }

      if (toggleBtn) {
        const reclaimBytes = Math.max(0, Number(r.totalBytes || 0));
        const hasReclaim = reclaimBytes > 10 * 1024 * 1024;
        const reclaimFormatted = formatBytesToMbOrGb(reclaimBytes);
        const label = hasReclaim ? `용량 · ${reclaimFormatted} 정리` : "용량";
        toggleBtn.innerHTML = `<svg class="ui-icon-sm"><use href="#ico-hard-drive"></use></svg><span>${label}</span>`;
        toggleBtn.title = hasReclaim
          ? `불필요한 캐시·중복 파일 약 ${reclaimFormatted} 정리 가능 · 클릭하여 디스크 용량 최적화 열기`
          : "하드링크 중복 제거 및 임시·캐시·고아 파일 원클릭 디스크 용량 최적화";
      }

      updateSelectedStorageReclaimUI();
    } catch (err) {
      if (reqId !== storageStatsReqSeq) return;
      if (badgeEl) badgeEl.textContent = "분석 실패";
      if (summaryEl) {
        summaryEl.textContent = `용량 분석 실패: ${err.message}`;
      }
    } finally {
      if (reqId === storageStatsReqSeq) {
        storageStatsPromise = null;
      }
    }
  })();

  storageStatsPromise = task;
  return task;
}

export function toggleStorageDrawer(forceOpen = null) {
  const drawer = document.getElementById("storage-optimizer-drawer");
  const btn = document.getElementById("btn-toggle-storage-drawer");
  if (!drawer) return;
  const shouldOpen = forceOpen !== null ? Boolean(forceOpen) : drawer.classList.contains("hidden");
  drawer.classList.toggle("hidden", !shouldOpen);
  if (btn) btn.classList.toggle("active", shouldOpen);
  if (shouldOpen) {
    if (latestStorageStats && Date.now() - lastStorageStatsLoadedAt < STORAGE_STATS_FRESH_MS) {
      updateSelectedStorageReclaimUI();
    } else {
      loadStorageStats(false);
    }
  }
}

export async function handleExecuteStorageCleanup() {
  const execBtn = document.getElementById("btn-execute-storage-cleanup");
  const resultEl = document.getElementById("storage-cleanup-result");
  const chkHardlinks = document.getElementById("chk-storage-hardlinks");
  const chkTemp = document.getElementById("chk-storage-temp");
  const chkOrphan = document.getElementById("chk-storage-orphan");
  const chkUndo = document.getElementById("chk-storage-undo");

  const origHtml = execBtn ? execBtn.innerHTML : "";
  try {
    if (execBtn) {
      execBtn.disabled = true;
      execBtn.innerHTML = `<span class="spinner" style="width:12px;height:12px;border-width:2px"></span> 최적화 진행 중...`;
    }
    if (resultEl) resultEl.classList.add("hidden");
    if (typeof window.releaseVideoFileLock === "function") {
      await window.releaseVideoFileLock();
    }

    const res = await fetch("/api/storage/cleanup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        deduplicateHardlinks: chkHardlinks ? chkHardlinks.checked : true,
        cleanTempFiles: chkTemp ? chkTemp.checked : true,
        cleanOrphanOutputs: chkOrphan ? chkOrphan.checked : true,
        cleanUndoBackups: chkUndo ? chkUndo.checked : false,
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "디스크 용량 최적화 실패");

    if (resultEl) {
      const reclaimedStr = formatBytesToMbOrGb(data.reclaimedBytes || 0);
      resultEl.innerHTML = `<strong>최적화 완료</strong> — 물리 디스크 용량 <strong>${reclaimedStr}</strong> 절감 (하드링크 통합 ${data.hardlinkedCount || 0}건 · 임시/불필요 파일 정리 ${data.deletedCount || 0}건)`;
      resultEl.classList.remove("hidden");
    }

    await loadStorageStats(true);
  } catch (err) {
    void showFluentDialog(`디스크 용량 최적화 오류: ${err.message}`, { title: "용량 최적화 오류" });
  } finally {
    if (typeof window.restoreVideoFileLockIfReleased === "function") {
      window.restoreVideoFileLockIfReleased();
    }
    if (execBtn) {
      execBtn.innerHTML = origHtml || '<svg class="ui-icon-sm"><use href="#ico-zap"></use></svg><span>선택한 항목 즉시 최적화</span>';
      updateSelectedStorageReclaimUI();
    }
  }
}
