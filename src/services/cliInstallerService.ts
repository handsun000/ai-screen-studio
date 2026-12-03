import { spawn } from "child_process";
import { AiCliProvider } from "./configManager";
import { detectAvailableClis } from "./aiClient";

export interface CliInstallRecipe {
  id: AiCliProvider;
  name: string;
  installType: "npm" | "winget" | "manual";
  command: string;
  args: string[];
  packageName?: string;
  description: string;
  docsUrl: string;
}

export const CLI_INSTALL_RECIPES: Record<string, CliInstallRecipe> = {
  claude: {
    id: "claude",
    name: "Claude Code CLI",
    installType: "npm",
    command: process.platform === "win32" ? "npm.cmd" : "npm",
    args: ["install", "-g", "@anthropic-ai/claude-code"],
    packageName: "@anthropic-ai/claude-code",
    description: "Anthropic 공식 Claude Code CLI 도구 (npm install -g @anthropic-ai/claude-code)",
    docsUrl: "https://docs.anthropic.com/en/docs/agents-and-tools/claude-code/overview",
  },
  gemini: {
    id: "gemini",
    name: "Google Gemini CLI",
    installType: "npm",
    command: process.platform === "win32" ? "npm.cmd" : "npm",
    args: ["install", "-g", "@google/gemini-cli"],
    packageName: "@google/gemini-cli",
    description: "Google 공식 Gemini CLI 도구 (npm install -g @google/gemini-cli)",
    docsUrl: "https://github.com/google-gemini/gemini-cli",
  },
  codex: {
    id: "codex",
    name: "OpenAI Codex CLI",
    installType: "npm",
    command: process.platform === "win32" ? "npm.cmd" : "npm",
    args: ["install", "-g", "@openai/codex"],
    packageName: "@openai/codex",
    description: "OpenAI Codex CLI 도구 (npm install -g @openai/codex)",
    docsUrl: "https://github.com/openai/codex",
  },
  copilot: {
    id: "copilot",
    name: "GitHub Copilot CLI",
    installType: "npm",
    command: process.platform === "win32" ? "npm.cmd" : "npm",
    args: ["install", "-g", "@github/copilot-cli"],
    packageName: "@github/copilot-cli",
    description: "GitHub Copilot CLI 도구 (npm install -g @github/copilot-cli)",
    docsUrl: "https://github.com/github/copilot-cli",
  },
  ollama: {
    id: "ollama",
    name: "Ollama Local LLM",
    installType: "winget",
    command: "winget",
    args: ["install", "Ollama.Ollama", "--accept-source-agreements", "--accept-package-agreements"],
    description: "로컬 LLM 구동용 Ollama 런타임 (winget install Ollama.Ollama)",
    docsUrl: "https://ollama.com",
  },
  naoncode: {
    id: "naoncode",
    name: "NAON CODE CLI",
    installType: "npm",
    command: process.platform === "win32" ? "npm.cmd" : "npm",
    args: ["install", "-g", "naoncode"],
    packageName: "naoncode",
    description: "나온소프트 사내 NAON AI Gateway CLI 도구",
    docsUrl: "https://www.npmjs.com/package/naoncode",
  },
  agy: {
    id: "agy",
    name: "Antigravity CLI (agy)",
    installType: "manual",
    command: "",
    args: [],
    description: "Google Antigravity IDE 및 CLI 도구 (IDE 설치 시 자동 탑재)",
    docsUrl: "https://antigravity.google",
  },
};

class CliInstallerService {
  /**
   * 지원하는 모든 CLI의 설치 레시피 목록 반환
   */
  public getRecipes(): CliInstallRecipe[] {
    return Object.values(CLI_INSTALL_RECIPES);
  }

  /**
   * 특정 CLI의 설치 레시피 반환
   */
  public getRecipe(cliId: string): CliInstallRecipe | null {
    return CLI_INSTALL_RECIPES[cliId] || null;
  }

  /**
   * CLI 자동 설치 실행
   */
  public async installCli(
    cliId: string,
    onProgress?: (chunk: string) => void
  ): Promise<{ success: boolean; message: string; output: string }> {
    const recipe = this.getRecipe(cliId);
    if (!recipe) {
      throw new Error(`지원하지 않는 CLI 식별자입니다: '${cliId}'`);
    }

    if (recipe.installType === "manual") {
      return {
        success: false,
        message: `${recipe.name}는 Antigravity IDE 설치 번들로 제공됩니다. 공식 페이지(${recipe.docsUrl})를 확인해 주세요.`,
        output: "",
      };
    }

    return new Promise((resolve) => {
      let output = "";
      const proc = spawn(recipe.command, recipe.args, {
        shell: true,
        windowsHide: true,
      });

      proc.stdout?.on("data", (data) => {
        const text = data.toString();
        output += text;
        onProgress?.(text);
      });

      proc.stderr?.on("data", (data) => {
        const text = data.toString();
        output += text;
        onProgress?.(text);
      });

      proc.on("close", (code) => {
        // 캐시 무효화 및 재감지
        detectAvailableClis(true);

        if (code === 0) {
          resolve({
            success: true,
            message: `${recipe.name} 설치가 성공적으로 완료되었습니다!`,
            output,
          });
        } else {
          resolve({
            success: false,
            message: `${recipe.name} 설치 중 오류가 발생했습니다 (종료 코드: ${code}).\n수동 설치 명령어: ${recipe.command} ${recipe.args.join(" ")}`,
            output,
          });
        }
      });

      proc.on("error", (err) => {
        resolve({
          success: false,
          message: `설치 프로세스 실행 실패: ${err.message}`,
          output,
        });
      });
    });
  }

  /**
   * 테스트 및 시뮬레이션용 설치
   */
  public simulateInstall(cliId: string): { success: boolean; message: string; output: string } {
    const recipe = this.getRecipe(cliId);
    if (!recipe) {
      return {
        success: false,
        message: `알 수 없는 CLI ID: ${cliId}`,
        output: "",
      };
    }
    return {
      success: true,
      message: `[시뮬레이션] ${recipe.name} 설치 성공 시뮬레이션 완료!`,
      output: `+ ${recipe.packageName || cliId}@latest\nadded 1 package in 2.34s\n[Mock Install Success]`,
    };
  }
}

export const cliInstallerService = new CliInstallerService();
