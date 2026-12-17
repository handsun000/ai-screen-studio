import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawn, spawnSync, type ChildProcess } from "child_process";
import { GoogleGenAI } from "@google/genai";
import { getConfig, AiExecutionMode, AiCliProvider, AiApiProvider } from "./configManager";
import { recordAiUsage } from "./aiUsageTracker";
import {
  discoverCliBinaries,
  getCliModelOptions,
  getDefaultModelForApiProvider,
  getDefaultModelForCliProvider,
  getGeminiFallbackModels,
  triggerDailyRefreshInBackground,
} from "./modelCatalogService";

export interface CliModelOption {
  id: string;
  label: string;
}

export interface AvailableCliInfo {
  id: AiCliProvider;
  name: string;
  installed: boolean;
  binaryPath: string;
  models: CliModelOption[];
  note: string;
}

export interface GenerateAiOptions {
  feature: string;
  prompt: string;
  systemInstruction?: string;
  imagesBase64?: Array<{ mimeType: string; data: string }>;
  temperature?: number;
  jsonMode?: boolean;
  slug?: string;
  forceMode?: AiExecutionMode;
  cliProviderOverride?: AiCliProvider;
  cliModelOverride?: string;
  disableCliFallback?: boolean;
  timeoutMs?: number;
  apiProviderOverride?: AiApiProvider;
  apiModelOverride?: string;
}

export interface GenerateAiResult {
  text: string;
  modelUsed: string;
  mode: AiExecutionMode;
  usageMetadata?: any;
}

export function getGeminiApiKeys(): string[] {
  const keys: string[] = [];
  if (process.env.GEMINI_API_KEYS) {
    keys.push(
      ...process.env.GEMINI_API_KEYS.split(",")
        .map((k) => k.trim())
        .filter(Boolean)
    );
  }
  if (process.env.GEMINI_API_KEY) {
    const primary = process.env.GEMINI_API_KEY.trim();
    if (primary && !keys.includes(primary)) {
      keys.unshift(primary);
    }
  }
  for (let i = 2; i <= 10; i++) {
    const extra = process.env[`GEMINI_API_KEY_${i}`]?.trim();
    if (extra && !keys.includes(extra)) {
      keys.push(extra);
    }
  }
  return keys;
}

export function normalizeApiModelId(configured: string): string {
  const m = (configured || "").trim();
  if (!m || m === "gemini-3.8-flash" || m === "gemini-3-flash") {
    return getDefaultModelForApiProvider("gemini");
  }
  return m;
}

let cachedClis: AvailableCliInfo[] | null = null;
let cachedClisAt = 0;

export function detectAvailableClis(forceRefresh = false): AvailableCliInfo[] {
  const now = Date.now();
  if (!forceRefresh && cachedClis && now - cachedClisAt < 30_000) {
    return cachedClis;
  }

  // Trigger daily-once non-blocking background refresh if not yet refreshed today
  triggerDailyRefreshInBackground();

  const binaries = discoverCliBinaries();
  const agyModels = getCliModelOptions("agy");

  const rawList: AvailableCliInfo[] = [
    {
      id: "agy",
      name: "Antigravity CLI (agy)",
      installed: Boolean(binaries.agy),
      binaryPath: binaries.agy,
      models: agyModels,
      note: `Google Antigravity 로그인 세션 (API 키 불필요 · 요금 ₩0 · ${agyModels.length}종 모델)`,
    },
    {
      id: "naoncode",
      name: "NAON CODE CLI (naoncode)",
      installed: Boolean(binaries.naoncode),
      binaryPath: binaries.naoncode,
      models: getCliModelOptions("naoncode"),
      note: "나온소프트 사내 NAON AI Gateway 로그인 세션 (API 키 불필요 · 요금 ₩0 · ACP JSON-RPC 스트림)",
    },
    {
      id: "claude",
      name: "Claude Code CLI (claude)",
      installed: Boolean(binaries.claude),
      binaryPath: binaries.claude,
      models: getCliModelOptions("claude"),
      note: "Claude Code 구독 로그인 세션 사용 (API 키 불필요 · 요금 ₩0)",
    },
    {
      id: "gemini",
      name: "Google Gemini CLI (gemini)",
      installed: Boolean(binaries.gemini),
      binaryPath: binaries.gemini,
      models: getCliModelOptions("gemini"),
      note: "Google Gemini CLI 로그인 세션 사용",
    },
    {
      id: "codex",
      name: "OpenAI Codex CLI (codex)",
      installed: Boolean(binaries.codex),
      binaryPath: binaries.codex,
      models: getCliModelOptions("codex"),
      note: "ChatGPT Plus/Pro/Team 로그인 세션 사용 (@openai/codex)",
    },
    {
      id: "ollama",
      name: "Ollama Local LLM (ollama)",
      installed: Boolean(binaries.ollama),
      binaryPath: binaries.ollama,
      models: getCliModelOptions("ollama"),
      note: "완전 오프라인 로컬 GPU/CPU LLM 실행 (API 요금 ₩0 · ollama list 연동)",
    },
    {
      id: "copilot",
      name: "GitHub Copilot CLI (copilot)",
      installed: Boolean(binaries.copilot),
      binaryPath: binaries.copilot,
      models: getCliModelOptions("copilot"),
      note: "GitHub Copilot 구독 로그인 세션 사용 (@github/copilot)",
    },
  ];

  // Sort installed CLIs first while preserving relative order
  cachedClis = [
    ...rawList.filter((c) => c.installed),
    ...rawList.filter((c) => !c.installed),
  ];
  cachedClisAt = now;
  return cachedClis;
}

/**
 * Strips markdown code fences and extracts clean JSON when jsonMode is requested.
 */
export function cleanJsonResponse(raw: string): string {
  let trimmed = String(raw || "").trim();
  if (!trimmed) return "";

  // Strip ```json ... ``` fences if present
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch && fenceMatch[1]) {
    trimmed = fenceMatch[1].trim();
  }

  // Find outermost JSON object or array if there is leading/trailing commentary
  const firstBrace = trimmed.indexOf("{");
  const firstBracket = trimmed.indexOf("[");
  let startIdx = -1;
  let endChar = "}";

  if (firstBrace >= 0 && (firstBracket < 0 || firstBrace < firstBracket)) {
    startIdx = firstBrace;
    endChar = "}";
  } else if (firstBracket >= 0) {
    startIdx = firstBracket;
    endChar = "]";
  }

  if (startIdx >= 0) {
    const endIdx = trimmed.lastIndexOf(endChar);
    if (endIdx > startIdx) {
      return trimmed.slice(startIdx, endIdx + 1).trim();
    }
  }

  return trimmed;
}

function killProcessTree(child: ChildProcess): void {
  const pid = child?.pid;
  if (!pid) {
    try {
      child.kill();
    } catch { }
    return;
  }
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      return;
    } catch { }
  }
  try {
    child.kill("SIGKILL");
  } catch { }
}

/**
 * Resolves a Windows npm .cmd/.bat shim to its underlying Node .js entry point so it can be
 * spawned directly with shell: false (avoiding cmd.exe 8KB length limit & quoting corruption).
 */
function resolveCliLaunchSpec(
  binaryPath: string,
  args: string[]
): { cmd: string; args: string[]; useShell: boolean; extraEnv?: Record<string, string> } {
  const lower = binaryPath.toLowerCase();
  if (process.platform === "win32" && (lower.endsWith(".cmd") || lower.endsWith(".bat"))) {
    try {
      const shimContent = fs.readFileSync(binaryPath, "utf-8");
      const m = shimContent.match(/["']?(?:%~dp0|%dp0%)\\([^"'\r\n]+\.(?:m?js|cjs))["']?/i);
      if (m && m[1]) {
        const resolvedJs = path.resolve(path.dirname(binaryPath), m[1].replace(/\\/g, path.sep));
        if (fs.existsSync(resolvedJs)) {
          return {
            cmd: process.execPath,
            args: [resolvedJs, ...args],
            useShell: false,
            extraEnv: { ELECTRON_RUN_AS_NODE: "1" },
          };
        }
      }
    } catch { }
    return { cmd: binaryPath, args, useShell: true };
  }
  return { cmd: binaryPath, args, useShell: false };
}

function buildCliPromptString(options: GenerateAiOptions): string {
  const parts: string[] = [];
  const hasImages = Array.isArray(options.imagesBase64) && options.imagesBase64.length > 0;

  parts.push(
    hasImages
      ? "[중요 실행 규칙: 파일 쓰기, 수정, 터미널 명령 실행 도구는 절대 호출하지 마십시오. 오직 아래 첨부된 임시 이미지 파일 경로만 read_file 또는 이미지 읽기 도구로 직접 확인하여 분석한 뒤 응답하십시오.]"
      : "[중요 실행 규칙: 파일 읽기/쓰기, 디렉터리 탐색, 터미널 명령 실행 등 어떠한 도구(Tool)도 절대 호출하지 마십시오. 오직 아래 주어진 텍스트 정보만 분석하여 즉시 텍스트로 답변하십시오.]"
  );

  if (options.jsonMode) {
    parts.push(
      "[JSON 출력 규칙: 마크다운 코드블록(```json)이나 인사말, 부연 설명 없이 오직 유효한 순수 JSON 문자열만 즉시 출력하십시오.]"
    );
  }

  if (options.systemInstruction) {
    parts.push(`=== 시스템 지침 (System Instruction) ===\n${options.systemInstruction.trim()}`);
  }

  parts.push(`=== 사용자 요청 (Prompt) ===\n${options.prompt.trim()}`);

  return parts.join("\n\n");
}

async function spawnAgyCli(
  binaryPath: string,
  model: string,
  fullPrompt: string,
  timeoutMs: number,
  extraDirs: string[] = []
): Promise<{ text: string; usage?: any }> {
  const candidateModel = model && model !== "default" ? model : getDefaultModelForCliProvider("agy");
  const modelArgs = candidateModel && candidateModel !== "default" ? ["--model", candidateModel] : [];
  const args = [
    ...modelArgs,
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--disable-slash-commands",
    ...extraDirs.flatMap((d) => ["--add-dir", d]),
    "-p=",
  ];

  return new Promise((resolve, reject) => {
    const child = spawn(binaryPath, args, {
      cwd: os.tmpdir(),
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdoutBuf = "";
    let stderrBuf = "";
    let finished = false;

    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      killProcessTree(child);
      reject(new Error(`Antigravity CLI (agy) 응답 시간 초과 (${Math.round(timeoutMs / 1000)}s)`));
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdoutBuf += chunk.toString("utf-8");
    });

    child.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString("utf-8");
    });

    child.on("error", (err) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);

      const lines = stdoutBuf
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);

      let resultResponse = "";
      let assistantFallback = "";
      let usage: any = undefined;
      let errorDetail = "";

      for (const line of lines) {
        try {
          const parsed = JSON.parse(line);
          if (parsed.event === "result" && parsed.result) {
            if (parsed.result.status === "SUCCESS" && typeof parsed.result.response === "string") {
              resultResponse = parsed.result.response;
              usage = parsed.result.usage;
            } else if (parsed.result.error) {
              errorDetail = JSON.stringify(parsed.result.error);
            }
          } else if (parsed.event === "assistant" && Array.isArray(parsed.message?.content)) {
            for (const item of parsed.message.content) {
              if (item?.type === "text" && typeof item.text === "string") {
                assistantFallback += item.text;
              }
            }
          }
        } catch {
          // ignore non-json line
        }
      }

      const finalText = (resultResponse || assistantFallback).trim();
      if (finalText) {
        resolve({ text: finalText, usage });
        return;
      }

      reject(
        new Error(
          `Antigravity CLI 오류 (exit ${code}): ${errorDetail || stderrBuf.trim() || stdoutBuf.trim().slice(0, 300) || "응답이 비어있습니다."
          }`
        )
      );
    });

    try {
      const inputPayload =
        JSON.stringify({
          event: "user",
          message: {
            text: fullPrompt,
            content: fullPrompt,
          },
        }) + "\n";
      child.stdin.write(inputPayload, "utf-8");
      child.stdin.end();
    } catch (writeErr) {
      if (!finished) {
        finished = true;
        clearTimeout(timer);
        reject(writeErr);
      }
    }
  });
}

async function spawnClaudeCli(
  binaryPath: string,
  model: string,
  fullPrompt: string,
  timeoutMs: number,
  extraDirs: string[] = []
): Promise<{ text: string; usage?: any }> {
  const args: string[] = [];
  if (model && model !== "default" && !model.startsWith("gemini-")) {
    args.push("--model", model);
  }
  for (const d of extraDirs) {
    args.push("--add-dir", d);
  }
  args.push("-p", "--output-format", "json");

  const launch = resolveCliLaunchSpec(binaryPath, args);

  return new Promise((resolve, reject) => {
    const child = spawn(launch.cmd, launch.args, {
      cwd: os.tmpdir(),
      windowsHide: true,
      shell: launch.useShell,
      env: launch.extraEnv ? { ...process.env, ...launch.extraEnv } : process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdoutBuf = "";
    let stderrBuf = "";
    let finished = false;

    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      killProcessTree(child);
      reject(new Error(`Claude CLI 응답 시간 초과 (${Math.round(timeoutMs / 1000)}s)`));
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdoutBuf += chunk.toString("utf-8");
    });

    child.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString("utf-8");
    });

    child.on("error", (err) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);

      const rawOut = stdoutBuf.trim();
      try {
        const parsed = JSON.parse(rawOut);
        if (parsed && !parsed.is_error && typeof parsed.result === "string") {
          resolve({ text: parsed.result.trim(), usage: parsed.usage });
          return;
        }
        if (parsed?.is_error) {
          reject(new Error(`Claude CLI 에러: ${parsed.result || JSON.stringify(parsed)}`));
          return;
        }
      } catch {
        if (code === 0 && rawOut) {
          resolve({ text: rawOut });
          return;
        }
      }

      reject(
        new Error(
          `Claude CLI 실행 실패 (exit ${code}): ${stderrBuf.trim() || rawOut.slice(0, 300) || "응답 없음"}`
        )
      );
    });

    try {
      child.stdin.write(fullPrompt, "utf-8");
      child.stdin.end();
    } catch (writeErr) {
      if (!finished) {
        finished = true;
        clearTimeout(timer);
        reject(writeErr);
      }
    }
  });
}

async function spawnGeminiCli(
  binaryPath: string,
  model: string,
  fullPrompt: string,
  timeoutMs: number,
  extraDirs: string[] = []
): Promise<{ text: string; usage?: any }> {
  const args: string[] = [];
  if (model && model !== "default" && model.startsWith("gemini-")) {
    args.push("-m", model);
  }
  if (extraDirs.length > 0) {
    args.push("--include-directories", extraDirs.join(","));
  }
  args.push("-p", " ", "-o", "json");

  const launch = resolveCliLaunchSpec(binaryPath, args);

  return new Promise((resolve, reject) => {
    const child = spawn(launch.cmd, launch.args, {
      cwd: os.tmpdir(),
      windowsHide: true,
      shell: launch.useShell,
      env: launch.extraEnv ? { ...process.env, ...launch.extraEnv } : process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdoutBuf = "";
    let stderrBuf = "";
    let finished = false;

    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      killProcessTree(child);
      reject(new Error(`Gemini CLI 응답 시간 초과 (${Math.round(timeoutMs / 1000)}s)`));
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdoutBuf += chunk.toString("utf-8");
    });

    child.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString("utf-8");
    });

    child.on("error", (err) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);

      const rawOut = stdoutBuf.trim();
      if (code === 0 && rawOut) {
        try {
          const parsed = JSON.parse(rawOut);
          if (typeof parsed.response === "string") {
            resolve({ text: parsed.response.trim(), usage: parsed.stats });
            return;
          }
        } catch {
          resolve({ text: rawOut });
          return;
        }
      }

      reject(
        new Error(
          `Gemini CLI 실행 실패 (exit ${code}): ${stderrBuf.trim() || rawOut.slice(0, 300) || "응답 없음"}`
        )
      );
    });

    try {
      child.stdin.write(fullPrompt, "utf-8");
      child.stdin.end();
    } catch (writeErr) {
      if (!finished) {
        finished = true;
        clearTimeout(timer);
        reject(writeErr);
      }
    }
  });
}

async function spawnCodexCli(
  binaryPath: string,
  model: string,
  fullPrompt: string,
  timeoutMs: number
): Promise<{ text: string; usage?: any }> {
  const args: string[] = ["exec", "--skip-git-repo-check"];
  if (model && model !== "default") {
    args.push("-m", model);
  }
  args.push("-");

  const launch = resolveCliLaunchSpec(binaryPath, args);

  return new Promise((resolve, reject) => {
    const child = spawn(launch.cmd, launch.args, {
      cwd: os.tmpdir(),
      windowsHide: true,
      shell: launch.useShell,
      env: launch.extraEnv ? { ...process.env, ...launch.extraEnv } : process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdoutBuf = "";
    let stderrBuf = "";
    let finished = false;

    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      killProcessTree(child);
      reject(new Error(`Codex CLI 응답 시간 초과 (${Math.round(timeoutMs / 1000)}s)`));
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdoutBuf += chunk.toString("utf-8");
    });

    child.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString("utf-8");
    });

    child.on("error", (err) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);

      const rawOut = stdoutBuf.trim();
      if (code === 0 && rawOut) {
        resolve({ text: rawOut });
        return;
      }

      reject(
        new Error(
          `Codex CLI 실행 실패 (exit ${code}): ${stderrBuf.trim() || rawOut.slice(0, 300) || "응답 없음"}`
        )
      );
    });

    try {
      child.stdin.write(fullPrompt, "utf-8");
      child.stdin.end();
    } catch (writeErr) {
      if (!finished) {
        finished = true;
        clearTimeout(timer);
        reject(writeErr);
      }
    }
  });
}

async function spawnOllamaCli(
  binaryPath: string,
  model: string,
  fullPrompt: string,
  timeoutMs: number
): Promise<{ text: string; usage?: any }> {
  const effectiveModel = model && model !== "default" ? model : "qwen3:8b";
  const args = ["run", effectiveModel];

  return new Promise((resolve, reject) => {
    const child = spawn(binaryPath, args, {
      cwd: os.tmpdir(),
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdoutBuf = "";
    let stderrBuf = "";
    let finished = false;

    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      killProcessTree(child);
      reject(new Error(`Ollama CLI 응답 시간 초과 (${Math.round(timeoutMs / 1000)}s)`));
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdoutBuf += chunk.toString("utf-8");
    });

    child.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString("utf-8");
    });

    child.on("error", (err) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);

      // Strip terminal ANSI escape sequences if present
      const cleanOut = stdoutBuf.replace(/\x1B\[[0-9;?]*[a-zA-Z]/g, "").trim();
      if (code === 0 && cleanOut) {
        resolve({ text: cleanOut });
        return;
      }

      reject(
        new Error(
          `Ollama CLI 실행 실패 (exit ${code}): ${stderrBuf.trim() || cleanOut.slice(0, 300) || "응답 없음"}`
        )
      );
    });

    try {
      child.stdin.write(fullPrompt, "utf-8");
      child.stdin.end();
    } catch (writeErr) {
      if (!finished) {
        finished = true;
        clearTimeout(timer);
        reject(writeErr);
      }
    }
  });
}

async function spawnCopilotCli(
  binaryPath: string,
  model: string,
  fullPrompt: string,
  timeoutMs: number
): Promise<{ text: string; usage?: any }> {
  const args: string[] = [];
  if (model && model !== "default") {
    args.push("--model", model);
  }
  args.push("-p", fullPrompt);

  const launch = resolveCliLaunchSpec(binaryPath, args);

  return new Promise((resolve, reject) => {
    const child = spawn(launch.cmd, launch.args, {
      cwd: os.tmpdir(),
      windowsHide: true,
      shell: launch.useShell,
      env: launch.extraEnv ? { ...process.env, ...launch.extraEnv } : process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdoutBuf = "";
    let stderrBuf = "";
    let finished = false;

    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      killProcessTree(child);
      reject(new Error(`Copilot CLI 응답 시간 초과 (${Math.round(timeoutMs / 1000)}s)`));
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdoutBuf += chunk.toString("utf-8");
    });

    child.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString("utf-8");
    });

    child.on("error", (err) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);

      const rawOut = stdoutBuf.trim();
      if (code === 0 && rawOut) {
        resolve({ text: rawOut });
        return;
      }

      reject(
        new Error(
          `Copilot CLI 실행 실패 (exit ${code}): ${stderrBuf.trim() || rawOut.slice(0, 300) || "응답 없음"}`
        )
      );
    });
  });
}

async function spawnNaoncodeCli(
  binaryPath: string,
  model: string,
  fullPrompt: string,
  timeoutMs: number,
  jsonMode = false
): Promise<{ text: string; usage?: any }> {
  const trimmedModel = String(model || "").trim();
  const fallbackNaon = getDefaultModelForCliProvider("naoncode");
  const effectiveModel =
    trimmedModel &&
      trimmedModel !== "default" &&
      !trimmedModel.startsWith("gemini-3.8-") &&
      !trimmedModel.startsWith("gemini-4-")
      ? trimmedModel
      : fallbackNaon;

  let entryJs = binaryPath;
  if (!entryJs.toLowerCase().endsWith(".js")) {
    const candidateJs = path.join(path.dirname(binaryPath), "node_modules", "naoncode", "dist", "index.js");
    if (fs.existsSync(candidateJs)) {
      entryJs = candidateJs;
    }
  }

  const isJsEntry = entryJs.toLowerCase().endsWith(".js");
  const cmd = isJsEntry ? process.execPath : binaryPath;
  const acpFlags = [
    "acp",
    "--model",
    effectiveModel,
    "--tools",
    "readonly",
    "--mode",
    "plan",
    "--no-skills",
    "--no-project-md",
    "--effort",
    "low",
  ];
  const args = isJsEntry ? [entryJs, ...acpFlags] : acpFlags;
  const isCmdShim = !isJsEntry && (binaryPath.toLowerCase().endsWith(".cmd") || binaryPath.toLowerCase().endsWith(".bat"));

  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: os.tmpdir(),
      windowsHide: true,
      shell: isCmdShim,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        NMS_MCP_ENABLED: "0",
      },
    });

    let stdoutLineBuf = "";
    let stdoutAll = "";
    let stderrBuf = "";
    let finished = false;
    let responseText = "";
    let usedTokens = 0;
    let sentSessionNew = false;
    let sentPrompt = false;
    let errorDetail = "";

    const finishWithSuccess = (fromTimeout = false) => {
      if (finished) return true;
      const cleanedText = responseText.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
      if (!cleanedText) return false;
      if (fromTimeout && jsonMode) {
        try {
          JSON.parse(cleanJsonResponse(cleanedText));
        } catch {
          return false;
        }
      }
      finished = true;
      clearTimeout(timer);
      try {
        child.stdin.end();
      } catch { }
      try {
        child.kill();
      } catch { }
      let usage: any = undefined;
      if (usedTokens > 0) {
        const estOut = Math.max(1, Math.round(cleanedText.length / 3));
        const estIn = Math.max(1, usedTokens - estOut);
        usage = {
          promptTokenCount: estIn,
          candidatesTokenCount: estOut,
          totalTokenCount: usedTokens,
        };
      }
      resolve({ text: cleanedText, usage });
      return true;
    };

    const timer = setTimeout(() => {
      if (finished) return;
      if (finishWithSuccess(true)) return;
      finished = true;
      killProcessTree(child);
      reject(new Error(`NAON CODE CLI (naoncode) 응답 시간 초과 (${Math.round(timeoutMs / 1000)}s)`));
    }, timeoutMs);

    const handleAcpJsonLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line.startsWith("{")) return;
      try {
        const msg = JSON.parse(line);
        if (msg.id === 1 && !sentSessionNew) {
          sentSessionNew = true;
          const newReq =
            JSON.stringify({
              jsonrpc: "2.0",
              id: 2,
              method: "session/new",
              params: { cwd: os.tmpdir(), mcpServers: [] },
            }) + "\n";
          child.stdin.write(newReq, "utf-8");
        } else if (msg.id === 2 && !sentPrompt) {
          if (msg.error) {
            errorDetail = msg.error.message || JSON.stringify(msg.error);
            if (!finished) {
              finished = true;
              clearTimeout(timer);
              try {
                child.kill();
              } catch { }
              reject(new Error(`NAON CODE CLI 세션 생성 실패: ${errorDetail}`));
            }
            return;
          }
          const sessionId = msg.result?.sessionId;
          if (sessionId) {
            sentPrompt = true;
            const promptReq =
              JSON.stringify({
                jsonrpc: "2.0",
                id: 3,
                method: "session/prompt",
                params: {
                  sessionId,
                  prompt: [{ type: "text", text: fullPrompt }],
                },
              }) + "\n";
            child.stdin.write(promptReq, "utf-8");
          }
        } else if (msg.method === "session/update") {
          const u = msg.params?.update;
          if (u?.sessionUpdate === "agent_message_chunk" && typeof u?.content?.text === "string") {
            responseText += u.content.text;
          } else if (u?.sessionUpdate === "usage_update" && typeof u?.used === "number") {
            usedTokens = u.used;
          }
        } else if (msg.id === 3) {
          if (msg.error) {
            errorDetail = msg.error.message || JSON.stringify(msg.error);
          }
          if (!finishWithSuccess() && !finished) {
            finished = true;
            clearTimeout(timer);
            try {
              child.kill();
            } catch { }
            reject(
              new Error(
                `NAON CODE CLI (naoncode) 오류: ${errorDetail || stderrBuf.trim() || "응답이 비어있습니다."
                }`
              )
            );
          }
        }
      } catch {
        // ignore non-json line
      }
    };

    child.stdout.on("data", (chunk) => {
      const str = chunk.toString("utf-8");
      stdoutAll += str;
      stdoutLineBuf += str;
      const lines = stdoutLineBuf.split(/\r?\n/);
      stdoutLineBuf = lines.pop() ?? "";
      for (const l of lines) {
        if (finished) break;
        handleAcpJsonLine(l);
      }
    });

    child.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString("utf-8");
    });

    child.on("error", (err) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code) => {
      if (finished) return;
      if (stdoutLineBuf.trim()) {
        handleAcpJsonLine(stdoutLineBuf);
        stdoutLineBuf = "";
      }
      if (finishWithSuccess()) return;
      finished = true;
      clearTimeout(timer);

      reject(
        new Error(
          `NAON CODE CLI (naoncode) 오류 (exit ${code}): ${errorDetail || stderrBuf.trim() || stdoutAll.trim().slice(0, 300) || "응답이 비어있습니다."
          }`
        )
      );
    });

    try {
      const initReq =
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: 1, clientCapabilities: {} },
        }) + "\n";
      child.stdin.write(initReq, "utf-8");
    } catch (writeErr) {
      if (!finished) {
        finished = true;
        clearTimeout(timer);
        reject(writeErr);
      }
    }
  });
}

function stageImagesForCli(imagesBase64?: Array<{ mimeType: string; data: string }>): {
  tempDir: string | null;
  imagePaths: string[];
  cleanup: () => void;
} {
  if (!Array.isArray(imagesBase64) || imagesBase64.length === 0) {
    return { tempDir: null, imagePaths: [], cleanup: () => { } };
  }
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "sd-cli-vision-"));
  const imagePaths: string[] = [];
  imagesBase64.forEach((img, idx) => {
    const ext = String(img.mimeType || "").includes("jpeg") || String(img.mimeType || "").includes("jpg") ? "jpg" : "png";
    const filePath = path.join(tempDir, `frame_${idx + 1}.${ext}`);
    try {
      fs.writeFileSync(filePath, Buffer.from(img.data, "base64"));
      imagePaths.push(filePath);
    } catch { }
  });
  return {
    tempDir,
    imagePaths,
    cleanup: () => {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch { }
    },
  };
}

export async function runCliPrompt(options: GenerateAiOptions): Promise<GenerateAiResult> {
  const config = getConfig();
  const available = detectAvailableClis();
  const preferredProvider: AiCliProvider = options.cliProviderOverride || config.aiCliProvider || "agy";
  const preferredModel: string =
    options.cliModelOverride || config.aiCliModel || getDefaultModelForCliProvider(preferredProvider);
  const timeoutMs = options.timeoutMs || 180_000;

  // Build ordered list: primary CLI + optional user-configured fallback CLI only
  const providerOrder: AvailableCliInfo[] = [];
  const primaryEntry = available.find((c) => c.id === preferredProvider);
  if (primaryEntry && primaryEntry.installed) {
    providerOrder.push(primaryEntry);
  }
  if (!options.disableCliFallback) {
    const fbProvider = config.aiCliFallbackProvider || "none";
    if (fbProvider !== "none" && fbProvider !== preferredProvider) {
      const fbEntry = available.find((c) => c.id === fbProvider);
      if (fbEntry && fbEntry.installed) {
        providerOrder.push(fbEntry);
      }
    }
  }

  if (providerOrder.length === 0) {
    if (!primaryEntry || !primaryEntry.installed) {
      throw new Error(
        `선택한 로컬 CLI 도구(${primaryEntry?.name || preferredProvider})가 PC에 설치되어 있지 않습니다. 대시보드 AI 설정에서 설치하거나 다른 CLI/API 모드를 선택해 주세요.`
      );
    }
    throw new Error(
      "설치된 로컬 AI CLI 도구(Antigravity, NAON CODE, Claude, Gemini, Codex, Ollama, Copilot)를 찾을 수 없습니다. 대시보드에서 API 모드로 전환하거나 CLI를 설치해주세요."
    );
  }

  const staged = stageImagesForCli(options.imagesBase64);
  const extraDirs = staged.tempDir ? [staged.tempDir] : [];
  const imageInstruction =
    staged.imagePaths.length > 0
      ? `\n\n[Attached Visual Frame File(s) — MUST inspect visually using file/image tools]\n${staged.imagePaths
        .map((p, idx) => `- Image #${idx + 1}: ${p}`)
        .join("\n")}\n`
      : "";
  const fullPrompt = buildCliPromptString(options) + imageInstruction;
  let lastError: any = null;

  try {
    for (const cliInfo of providerOrder) {
      const rawModelForCli =
        cliInfo.id === preferredProvider
          ? preferredModel
          : config.aiCliFallbackModel || getDefaultModelForCliProvider(cliInfo.id);
      const modelForCli =
        cliInfo.id === "naoncode"
          ? !rawModelForCli ||
            rawModelForCli === "default" ||
            rawModelForCli.startsWith("gemini-3.8-") ||
            rawModelForCli.startsWith("gemini-4-")
            ? getDefaultModelForCliProvider("naoncode")
            : rawModelForCli
          : rawModelForCli;

      try {
        const effectiveTimeoutMs =
          cliInfo.id === "naoncode"
            ? Math.max(timeoutMs, 240_000)
            : cliInfo.id === "ollama"
            ? Math.max(timeoutMs, 180_000)
            : timeoutMs;
        console.log(
          `  💻 [AI CLI 요청] ${options.feature} -> ${cliInfo.name} (모델: ${modelForCli}, 제한: ${Math.round(effectiveTimeoutMs / 1000)}s)${staged.imagePaths.length > 0 ? ` · 이미지 ${staged.imagePaths.length}장 첨부` : ""
          }`
        );
        let res: { text: string; usage?: any };
        if (cliInfo.id === "agy") {
          res = await spawnAgyCli(cliInfo.binaryPath, modelForCli, fullPrompt, effectiveTimeoutMs, extraDirs);
        } else if (cliInfo.id === "naoncode") {
          res = await spawnNaoncodeCli(
            cliInfo.binaryPath,
            modelForCli,
            fullPrompt,
            effectiveTimeoutMs,
            Boolean(options.jsonMode)
          );
        } else if (cliInfo.id === "claude") {
          res = await spawnClaudeCli(cliInfo.binaryPath, modelForCli, fullPrompt, effectiveTimeoutMs, extraDirs);
        } else if (cliInfo.id === "codex") {
          res = await spawnCodexCli(cliInfo.binaryPath, modelForCli, fullPrompt, effectiveTimeoutMs);
        } else if (cliInfo.id === "ollama") {
          res = await spawnOllamaCli(cliInfo.binaryPath, modelForCli, fullPrompt, effectiveTimeoutMs);
        } else if (cliInfo.id === "copilot") {
          res = await spawnCopilotCli(cliInfo.binaryPath, modelForCli, fullPrompt, effectiveTimeoutMs);
        } else {
          res = await spawnGeminiCli(cliInfo.binaryPath, modelForCli, fullPrompt, effectiveTimeoutMs, extraDirs);
        }

        const finalText = options.jsonMode ? cleanJsonResponse(res.text) : res.text.trim();
        if (!finalText) {
          throw new Error(`${cliInfo.name} 응답이 비어있습니다.`);
        }

        const modelLabel = `[CLI] ${cliInfo.id}/${modelForCli}`;
        recordAiUsage({
          feature: options.feature,
          model: modelLabel,
          mode: "cli",
          usageMetadata: res.usage,
          slug: options.slug,
          fallbackPromptChars: fullPrompt.length,
          fallbackOutputChars: finalText.length,
        });

        return {
          text: finalText,
          modelUsed: modelLabel,
          mode: "cli",
          usageMetadata: res.usage,
        };
      } catch (err: any) {
        lastError = err;
        const firstLineErr = String(err?.message || err || "").split(/\r?\n/)[0].trim();
        console.warn(
          `  [AI CLI 폴백] ${cliInfo.name} 호출 실패: ${firstLineErr}`
        );
      }
    }
  } finally {
    staged.cleanup();
  }

  throw lastError || new Error("모든 AI CLI 호출이 실패했습니다.");
}

export async function runGeminiApiPrompt(options: GenerateAiOptions): Promise<GenerateAiResult> {
  const apiKeys = getGeminiApiKeys();
  if (apiKeys.length === 0) {
    throw new Error(
      "Gemini API Key가 설정되지 않았습니다. 대시보드 상단 AI 모달에서 API 키를 입력하거나 '💻 CLI 모드'로 전환해주세요."
    );
  }

  const config = getConfig();
  const primaryModel = normalizeApiModelId(options.apiModelOverride || config.geminiModel);
  const candidateModels = getGeminiFallbackModels(primaryModel);

  const contentsParts: any[] = [];
  if (Array.isArray(options.imagesBase64)) {
    for (const img of options.imagesBase64) {
      if (img && img.data) {
        contentsParts.push({
          inlineData: {
            mimeType: img.mimeType || "image/jpeg",
            data: img.data,
          },
        });
      }
    }
  }
  contentsParts.push({ text: options.prompt });

  let lastError: any = null;
  for (let kIdx = 0; kIdx < apiKeys.length; kIdx++) {
    const ai = new GoogleGenAI({ apiKey: apiKeys[kIdx] });
    for (const modelName of candidateModels) {
      try {
        const reqConfig: any = {
          temperature: options.temperature ?? 0.2,
        };
        if (options.systemInstruction) {
          reqConfig.systemInstruction = options.systemInstruction;
        }
        if (options.jsonMode) {
          reqConfig.responseMimeType = "application/json";
        }

        const response = await ai.models.generateContent({
          model: modelName,
          contents: contentsParts.length === 1 ? options.prompt : contentsParts,
          config: reqConfig,
        });

        const rawText = (response.text || "").trim();
        const finalText = options.jsonMode ? cleanJsonResponse(rawText) : rawText;
        if (!finalText) {
          throw new Error("Gemini API 응답이 비어있습니다.");
        }

        recordAiUsage({
          feature: options.feature,
          model: modelName,
          mode: "api",
          usageMetadata: (response as any).usageMetadata,
          slug: options.slug,
          fallbackPromptChars: (options.systemInstruction?.length || 0) + options.prompt.length,
          fallbackOutputChars: finalText.length,
        });

        return {
          text: finalText,
          modelUsed: modelName,
          mode: "api",
          usageMetadata: (response as any).usageMetadata,
        };
      } catch (err: any) {
        lastError = err;
        const msg = String(err?.message || err);
        if (msg.includes("429") || msg.includes("quota") || msg.includes("404") || msg.includes("not found")) {
          continue;
        }
        break;
      }
    }
  }

  throw lastError || new Error("Gemini API 호출에 실패했습니다.");
}

export async function runOpenAiApiPrompt(options: GenerateAiOptions, isCustom = false): Promise<GenerateAiResult> {
  const config = getConfig();
  const apiKey = isCustom
    ? (config.customApiKey || process.env.CUSTOM_API_KEY || "no-key")
    : (config.openaiApiKey || process.env.OPENAI_API_KEY || "");
  const baseUrl = isCustom
    ? (config.customBaseUrl || process.env.CUSTOM_BASE_URL || "https://api.deepseek.com/v1")
    : "https://api.openai.com/v1";
  const model =
    options.apiModelOverride ||
    (isCustom ? (config.customModel || "deepseek-chat") : (config.openaiModel || "gpt-4o-mini"));

  if (!isCustom && !apiKey) {
    throw new Error("OpenAI API Key가 설정되지 않았습니다. 대시보드 상단 AI 모달에서 API 키를 입력해주세요.");
  }

  const messages: any[] = [];
  if (options.systemInstruction) {
    messages.push({ role: "system", content: options.systemInstruction });
  }

  if (Array.isArray(options.imagesBase64) && options.imagesBase64.length > 0) {
    const userContent: any[] = [];
    for (const img of options.imagesBase64) {
      if (img && img.data) {
        const mime = img.mimeType || "image/jpeg";
        userContent.push({
          type: "image_url",
          image_url: { url: `data:${mime};base64,${img.data}` },
        });
      }
    }
    userContent.push({ type: "text", text: options.prompt });
    messages.push({ role: "user", content: userContent });
  } else {
    messages.push({ role: "user", content: options.prompt });
  }

  const reqBody: any = {
    model,
    messages,
    temperature: options.temperature ?? 0.2,
  };
  if (options.jsonMode) {
    reqBody.response_format = { type: "json_object" };
  }

  const endpoint = `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const controller = new AbortController();
  const timeoutMs = options.timeoutMs || 45000;
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(reqBody),
      signal: controller.signal,
    });

    if (!res.ok) {
      const errText = await res.text();
      let errMsg = `HTTP ${res.status}`;
      try {
        const errJson = JSON.parse(errText);
        errMsg = errJson.error?.message || errJson.message || errText;
      } catch {
        errMsg = errText || errMsg;
      }
      throw new Error(`[${isCustom ? "Custom/DeepSeek" : "OpenAI"}] API 오류: ${errMsg}`);
    }

    const data: any = await res.json();
    const rawText = String(data.choices?.[0]?.message?.content || "").trim();
    const finalText = options.jsonMode ? cleanJsonResponse(rawText) : rawText;
    if (!finalText) {
      throw new Error(`[${isCustom ? "Custom" : "OpenAI"}] 응답이 비어있습니다.`);
    }

    const usage = data.usage || {};
    recordAiUsage({
      feature: options.feature,
      model,
      mode: "api",
      usageMetadata: {
        promptTokenCount: usage.prompt_tokens || 0,
        candidatesTokenCount: usage.completion_tokens || 0,
        totalTokenCount: usage.total_tokens || 0,
      },
      slug: options.slug,
      fallbackPromptChars: (options.systemInstruction?.length || 0) + options.prompt.length,
      fallbackOutputChars: finalText.length,
    });

    return {
      text: finalText,
      modelUsed: model,
      mode: "api",
      usageMetadata: usage,
    };
  } finally {
    clearTimeout(timeoutId);
  }
}

export async function runAnthropicApiPrompt(options: GenerateAiOptions): Promise<GenerateAiResult> {
  const config = getConfig();
  const apiKey = config.anthropicApiKey || process.env.ANTHROPIC_API_KEY || "";
  const model = options.apiModelOverride || config.anthropicModel || getDefaultModelForApiProvider("anthropic");

  if (!apiKey) {
    throw new Error("Anthropic Claude API Key가 설정되지 않았습니다. 대시보드 상단 AI 모달에서 API 키를 입력해주세요.");
  }

  const userContent: any[] = [];
  if (Array.isArray(options.imagesBase64) && options.imagesBase64.length > 0) {
    for (const img of options.imagesBase64) {
      if (img && img.data) {
        userContent.push({
          type: "image",
          source: {
            type: "base64",
            media_type: img.mimeType || "image/jpeg",
            data: img.data,
          },
        });
      }
    }
  }
  userContent.push({ type: "text", text: options.prompt });

  let systemPrompt = options.systemInstruction || "";
  if (options.jsonMode && !systemPrompt.includes("JSON")) {
    systemPrompt += "\nYou must respond strictly with a valid JSON object only. No markdown formatting, no code fences.";
  }

  const reqBody: any = {
    model,
    max_tokens: 4096,
    temperature: options.temperature ?? 0.2,
    messages: [{ role: "user", content: userContent }],
  };
  if (systemPrompt) {
    reqBody.system = systemPrompt;
  }

  const endpoint = "https://api.anthropic.com/v1/messages";
  const controller = new AbortController();
  const timeoutMs = options.timeoutMs || 45000;
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(reqBody),
      signal: controller.signal,
    });

    if (!res.ok) {
      const errText = await res.text();
      let errMsg = `HTTP ${res.status}`;
      try {
        const errJson = JSON.parse(errText);
        errMsg = errJson.error?.message || errJson.message || errText;
      } catch {
        errMsg = errText || errMsg;
      }
      throw new Error(`[Claude API] 오류: ${errMsg}`);
    }

    const data: any = await res.json();
    const rawText = String(data.content?.[0]?.text || "").trim();
    const finalText = options.jsonMode ? cleanJsonResponse(rawText) : rawText;
    if (!finalText) {
      throw new Error("[Claude API] 응답이 비어있습니다.");
    }

    const usage = data.usage || {};
    recordAiUsage({
      feature: options.feature,
      model,
      mode: "api",
      usageMetadata: {
        promptTokenCount: usage.input_tokens || 0,
        candidatesTokenCount: usage.output_tokens || 0,
        totalTokenCount: (usage.input_tokens || 0) + (usage.output_tokens || 0),
      },
      slug: options.slug,
      fallbackPromptChars: (options.systemInstruction?.length || 0) + options.prompt.length,
      fallbackOutputChars: finalText.length,
    });

    return {
      text: finalText,
      modelUsed: model,
      mode: "api",
      usageMetadata: usage,
    };
  } finally {
    clearTimeout(timeoutId);
  }
}

export async function runApiPrompt(options: GenerateAiOptions): Promise<GenerateAiResult> {
  const config = getConfig();
  const provider = options.apiProviderOverride || config.aiApiProvider || "gemini";

  if (provider === "openai") {
    return runOpenAiApiPrompt(options, false);
  }
  if (provider === "anthropic") {
    return runAnthropicApiPrompt(options);
  }
  if (provider === "custom") {
    return runOpenAiApiPrompt(options, true);
  }
  return runGeminiApiPrompt(options);
}

export async function generateAiContent(options: GenerateAiOptions): Promise<GenerateAiResult> {
  const config = getConfig();
  const activeMode: AiExecutionMode = options.forceMode || config.aiMode || "api";

  if (activeMode === "cli") {
    return runCliPrompt(options);
  }
  return runApiPrompt(options);
}
