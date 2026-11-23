import fs from "fs";
import path from "path";
import https from "https";

export type AppUpdateStatus =
  | "idle"
  | "checking"
  | "available"
  | "not-available"
  | "downloading"
  | "downloaded"
  | "error";

export interface AppUpdateProgress {
  percent: number;
  bytesPerSecond: number;
  transferred: number;
  total: number;
}

export interface AppUpdateInfo {
  status: AppUpdateStatus;
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  releaseName?: string;
  releaseNotes?: string;
  publishedAt?: string;
  downloadUrl?: string;
  htmlUrl?: string;
  downloadProgress?: AppUpdateProgress;
  error?: string;
  isSimulation?: boolean;
}

const GITHUB_OWNER = "handsun000";
const GITHUB_REPO = "ai-screen-studio";

class AppUpdateService {
  private currentVersion: string = "0.1.0";
  private latestState: AppUpdateInfo;
  private cacheExpiresAt: number = 0;
  private cachedRelease: any = null;
  private simulationTimer: NodeJS.Timeout | null = null;

  constructor() {
    this.loadCurrentVersion();
    this.latestState = {
      status: "idle",
      currentVersion: this.currentVersion,
      latestVersion: null,
      updateAvailable: false,
    };
  }

  private loadCurrentVersion(): void {
    try {
      const pkgPath = path.resolve(process.cwd(), "package.json");
      if (fs.existsSync(pkgPath)) {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
        if (pkg.version) {
          this.currentVersion = pkg.version;
        }
      }
    } catch {
      this.currentVersion = "0.1.0";
    }
  }

  public getCurrentVersion(): string {
    return this.currentVersion;
  }

  public getState(): AppUpdateInfo {
    return { ...this.latestState };
  }

  public updateState(patch: Partial<AppUpdateInfo>): AppUpdateInfo {
    this.latestState = {
      ...this.latestState,
      ...patch,
      currentVersion: this.currentVersion,
    };
    return this.getState();
  }

  /**
   * Semver 버전 비교 (v1 > v2 이면 1, v1 < v2 이면 -1, 같으면 0)
   */
  public compareVersions(v1: string, v2: string): number {
    const clean1 = (v1 || "").replace(/^v/i, "").trim();
    const clean2 = (v2 || "").replace(/^v/i, "").trim();
    const parts1 = clean1.split(".").map((n) => parseInt(n, 10) || 0);
    const parts2 = clean2.split(".").map((n) => parseInt(n, 10) || 0);

    const len = Math.max(parts1.length, parts2.length);
    for (let i = 0; i < len; i++) {
      const num1 = parts1[i] ?? 0;
      const num2 = parts2[i] ?? 0;
      if (num1 > num2) return 1;
      if (num1 < num2) return -1;
    }
    return 0;
  }

  /**
   * GitHub Releases API 호출하여 최신 버전 확인
   */
  public async checkForUpdates(force: boolean = false): Promise<AppUpdateInfo> {
    this.loadCurrentVersion();
    this.latestState.status = "checking";
    this.latestState.currentVersion = this.currentVersion;

    const now = Date.now();
    if (!force && this.cachedRelease && now < this.cacheExpiresAt) {
      return this.formatReleaseState(this.cachedRelease);
    }

    try {
      const release = await this.fetchLatestGitHubRelease();
      this.cachedRelease = release;
      // 10분간 캐시
      this.cacheExpiresAt = now + 10 * 60 * 1000;
      return this.formatReleaseState(release);
    } catch (err: any) {
      // 릴리즈가 아직 없거나 네트워크 오프라인일 때의 안전 처리
      const isNotFound = err?.statusCode === 404;
      const errMsg = isNotFound
        ? "아직 발행된 GitHub Release가 없습니다."
        : String(err?.message || err);

      this.latestState = {
        status: isNotFound ? "not-available" : "error",
        currentVersion: this.currentVersion,
        latestVersion: null,
        updateAvailable: false,
        error: isNotFound ? undefined : errMsg,
      };
      return this.getState();
    }
  }

  private formatReleaseState(release: any): AppUpdateInfo {
    const tagName = (release.tag_name || "").trim();
    const cleanTag = tagName.replace(/^v/i, "");
    const isNewer = this.compareVersions(cleanTag, this.currentVersion) > 0;

    let downloadUrl = release.html_url;
    if (Array.isArray(release.assets)) {
      const exeAsset = release.assets.find((a: any) =>
        String(a.name || "").toLowerCase().endsWith(".exe")
      );
      if (exeAsset?.browser_download_url) {
        downloadUrl = exeAsset.browser_download_url;
      }
    }

    this.latestState = {
      status: isNewer ? "available" : "not-available",
      currentVersion: this.currentVersion,
      latestVersion: cleanTag || tagName,
      updateAvailable: isNewer,
      releaseName: release.name || tagName,
      releaseNotes: release.body || "",
      publishedAt: release.published_at,
      downloadUrl,
      htmlUrl: release.html_url,
      isSimulation: false,
    };
    return this.getState();
  }

  private fetchLatestGitHubRelease(): Promise<any> {
    return new Promise((resolve, reject) => {
      const options = {
        hostname: "api.github.com",
        path: `/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`,
        method: "GET",
        headers: {
          "User-Agent": "Screen-Demo-Studio-App-Updater",
          Accept: "application/vnd.github.v3+json",
        },
        timeout: 8000,
      };

      const req = https.request(options, (res) => {
        let rawData = "";
        res.on("data", (chunk) => {
          rawData += chunk;
        });
        res.on("end", () => {
          if (res.statusCode === 200) {
            try {
              const parsed = JSON.parse(rawData);
              resolve(parsed);
            } catch (e) {
              reject(new Error("GitHub 응답 파싱 실패"));
            }
          } else {
            const err: any = new Error(
              `GitHub API HTTP ${res.statusCode}: ${res.statusMessage}`
            );
            err.statusCode = res.statusCode;
            reject(err);
          }
        });
      });

      req.on("error", (err) => reject(err));
      req.on("timeout", () => {
        req.destroy();
        reject(new Error("GitHub API 요청 시간 초과 (8초)"));
      });
      req.end();
    });
  }

  /**
   * 사용자 요구사항: "무조건 테스트할 수 있도록" 시뮬레이션 모드 제공
   * @param targetVersion 시뮬레이션할 가상 신규 버전 (기본값: 현재 버전 다음 마이너 버전)
   */
  public simulateUpdate(targetVersion?: string): AppUpdateInfo {
    this.loadCurrentVersion();
    const nextVer =
      targetVersion ||
      (() => {
        const parts = this.currentVersion.split(".").map(Number);
        parts[1] = (parts[1] || 0) + 1;
        return parts.join(".");
      })();

    this.latestState = {
      status: "available",
      currentVersion: this.currentVersion,
      latestVersion: nextVer,
      updateAvailable: true,
      releaseName: `Screen Demo Studio v${nextVer} (시뮬레이션 테스트 릴리즈)`,
      releaseNotes: `### ✨ 주요 변경 내역 (v${nextVer})\n\n- Antigravity 스타일 우측 상단 자동 업데이트 위젯 도입\n- 다운로드 진행률 실시간 반영 및 원클릭 재시작 설치 연동\n- 시스템 헬스체크 및 안정성 최적화`,
      publishedAt: new Date().toISOString(),
      downloadUrl: `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases/tag/v${nextVer}`,
      htmlUrl: `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases/tag/v${nextVer}`,
      isSimulation: true,
      downloadProgress: undefined,
    };

    return this.getState();
  }

  /**
   * 시뮬레이션 다운로드 진행 (0% -> 100%)
   */
  public simulateDownloadProgress(
    onProgress?: (progress: AppUpdateProgress) => void,
    onComplete?: () => void
  ): void {
    if (this.simulationTimer) {
      clearInterval(this.simulationTimer);
      this.simulationTimer = null;
    }

    this.latestState.status = "downloading";
    let percent = 0;
    const totalBytes = 85 * 1024 * 1024; // 85MB 가상 용량

    this.simulationTimer = setInterval(() => {
      percent += 15;
      if (percent >= 100) {
        percent = 100;
        if (this.simulationTimer) clearInterval(this.simulationTimer);
        this.simulationTimer = null;

        this.latestState.status = "downloaded";
        this.latestState.downloadProgress = {
          percent: 100,
          bytesPerSecond: 12 * 1024 * 1024,
          transferred: totalBytes,
          total: totalBytes,
        };
        onProgress?.(this.latestState.downloadProgress);
        onComplete?.();
      } else {
        this.latestState.downloadProgress = {
          percent,
          bytesPerSecond: 10 * 1024 * 1024 + Math.floor(Math.random() * 2000000),
          transferred: Math.floor((totalBytes * percent) / 100),
          total: totalBytes,
        };
        onProgress?.(this.latestState.downloadProgress);
      }
    }, 400);
  }

  /**
   * 시뮬레이션 상태 초기화
   */
  public resetState(): AppUpdateInfo {
    if (this.simulationTimer) {
      clearInterval(this.simulationTimer);
      this.simulationTimer = null;
    }
    this.latestState = {
      status: "idle",
      currentVersion: this.currentVersion,
      latestVersion: null,
      updateAvailable: false,
    };
    return this.getState();
  }
}

export const appUpdateService = new AppUpdateService();
