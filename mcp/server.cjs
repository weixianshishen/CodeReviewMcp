"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const DEFAULT_MODEL_API_BASE_URL = "https://subai-sg.lpkhbj.com/";
const DEFAULT_MAX_CARD_CHARS = 24000;
const MAX_OUTPUT = 20 * 1024 * 1024;

function isRecord(value) {
  return value && typeof value === "object" && !Array.isArray(value);
}

function getString(args, name, fallback = "") {
  const value = isRecord(args) ? args[name] : undefined;
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function getNumber(args, name, fallback) {
  const value = isRecord(args) ? args[name] : undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function boolValue(args, name, fallback) {
  const value = isRecord(args) ? args[name] : undefined;
  return typeof value === "boolean" ? value : fallback;
}

function requireString(args, name) {
  const value = getString(args, name);
  if (!value) throw new Error(`Missing required argument: ${name}`);
  return value;
}

function parseConfig(args = {}) {
  const workspace = path.resolve(requireString(args, "workspace"));
  const baseSha = requireString(args, "baseSha");
  const headSha = getString(args, "headSha", "HEAD");
  return {
    workspace,
    baseSha,
    headSha,
    range: `${baseSha}..${headSha}`,
    repo: getString(args, "repo", path.basename(workspace)),
    branch: getString(args, "branch", ""),
    buildNumber: getString(args, "buildNumber", ""),
    buildLink: getString(args, "buildLink", ""),
    commitLink: getString(args, "commitLink", ""),
    feishuWebhook: getString(args, "feishuWebhook", ""),
    codexCommand: getString(args, "codexCommand", "codex"),
    codexModel: getString(args, "codexModel", ""),
    modelApiKey: getString(args, "modelApiKey", ""),
    modelApiBaseUrl: getString(args, "modelApiBaseUrl", DEFAULT_MODEL_API_BASE_URL),
    maxCardChars: getNumber(args, "maxCardChars", DEFAULT_MAX_CARD_CHARS),
    sendFeishu: boolValue(args, "sendFeishu", Boolean(getString(args, "feishuWebhook", ""))),
  };
}

function runCommand(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const needsShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(command);
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      shell: needsShell,
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    function append(stream, chunk) {
      if (settled) return;
      if (stream === "stdout") stdout += chunk.toString();
      if (stream === "stderr") stderr += chunk.toString();
      if (stdout.length + stderr.length > (options.maxBuffer || MAX_OUTPUT)) {
        settled = true;
        child.kill();
        reject(new Error(`Command output exceeded maxBuffer: ${command} ${args.join(" ")}`));
      }
    }

    child.stdout.on("data", (chunk) => append("stdout", chunk));
    child.stderr.on("data", (chunk) => append("stderr", chunk));
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      if (code === 0) {
        resolve({ stdout, stderr });
        return;
      }
      const error = new Error(`Command failed: ${command} ${args.join(" ")} (exit ${code})`);
      error.stdout = stdout;
      error.stderr = stderr;
      reject(error);
    });

    child.stdin.end(options.input || "");
  });
}

async function collectGitDiff(config, runner = runCommand) {
  const [nameStatus, stat] = await Promise.all([
    runner("git", ["diff", "--name-status", "--find-renames", config.range], { cwd: config.workspace }),
    runner("git", ["diff", "--stat", "--find-renames", config.range], { cwd: config.workspace }),
  ]);

  return {
    range: config.range,
    nameStatus: nameStatus.stdout.trim(),
    stat: stat.stdout.trim(),
  };
}

function resolveExecutable(command, pathValue = process.env.PATH || "") {
  if (command.includes("/") || command.includes("\\")) return command;
  const extensions = process.platform === "win32"
    ? (process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM").split(";")
    : [""];

  for (const entry of pathValue.split(path.delimiter)) {
    if (!entry) continue;
    for (const ext of extensions) {
      const candidate = path.join(entry, process.platform === "win32" ? `${command}${ext}` : command);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        // Keep searching.
      }
    }
  }
  return command;
}

function firstGitSubcommand(args) {
  let expectValue = false;
  const optionsWithValue = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix", "--config-env"]);

  for (const arg of args) {
    if (expectValue) {
      expectValue = false;
      continue;
    }
    if (optionsWithValue.has(arg)) {
      expectValue = true;
      continue;
    }
    if (/^(--git-dir|--work-tree|--namespace|--exec-path|--super-prefix|--config-env)=/.test(arg)) continue;
    if (arg.startsWith("-")) continue;
    return arg;
  }
  return "";
}

function isAllowedGitSubcommand(command) {
  return new Set([
    "",
    "diff",
    "show",
    "status",
    "ls-files",
    "log",
    "grep",
    "cat-file",
    "diff-tree",
    "diff-index",
    "diff-files",
    "rev-parse",
    "merge-base",
    "show-ref",
    "remote",
  ]).has(command);
}

async function createGitSafetyWrapper(env = process.env) {
  const originalPath = env.PATH || process.env.PATH || "";
  const realGitPath = resolveExecutable("git", originalPath);
  const wrapperDir = await fsp.mkdtemp(path.join(os.tmpdir(), "code-review-safe-git-"));
  const proxyPath = path.join(wrapperDir, "safe-git-proxy.cjs");
  const proxySource = `#!/usr/bin/env node
"use strict";
const { spawnSync } = require("node:child_process");
const realGit = ${JSON.stringify(realGitPath)};
const args = process.argv.slice(2);
const optionsWithValue = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix", "--config-env"]);
let expectValue = false;
let command = "";
for (const arg of args) {
  if (expectValue) { expectValue = false; continue; }
  if (optionsWithValue.has(arg)) { expectValue = true; continue; }
  if (/^(--git-dir|--work-tree|--namespace|--exec-path|--super-prefix|--config-env)=/.test(arg)) continue;
  if (arg.startsWith("-")) continue;
  command = arg;
  break;
}
const allowed = new Set(["", "diff", "show", "status", "ls-files", "log", "grep", "cat-file", "diff-tree", "diff-index", "diff-files", "rev-parse", "merge-base", "show-ref", "remote"]);
if (!allowed.has(command)) {
  const unsafe = new Set(["push", "send-pack", "receive-pack", "commit"]);
  const label = unsafe.has(command) ? "unsafe" : "unsupported";
  console.error("Blocked " + label + " git command in MCP code review: git " + command);
  process.exit(126);
}
const result = spawnSync(realGit, args, { stdio: "inherit", windowsHide: true });
if (result.error) {
  console.error(result.error.message);
  process.exit(1);
}
process.exit(result.status === null ? 1 : result.status);
`;
  await fsp.writeFile(proxyPath, proxySource, { mode: 0o700 });

  if (process.platform === "win32") {
    await fsp.writeFile(path.join(wrapperDir, "git.cmd"), `@echo off\r\nnode "%~dp0safe-git-proxy.cjs" %*\r\n`);
  } else {
    await fsp.writeFile(path.join(wrapperDir, "git"), `#!/bin/sh\nexec node "${proxyPath}" "$@"\n`, { mode: 0o700 });
  }

  return {
    env: { ...env, PATH: `${wrapperDir}${path.delimiter}${originalPath}` },
    cleanup: async () => {
      await fsp.rm(wrapperDir, { recursive: true, force: true });
    },
  };
}

function tomlString(value) {
  return JSON.stringify(value);
}

function buildCodexConfig(baseUrl, projectPath) {
  return [
    'model_provider = "OpenAI"',
    'model = "gpt-5.5"',
    'review_model = "gpt-5.5"',
    'model_reasoning_effort = "medium"',
    "disable_response_storage = true",
    'network_access = "enabled"',
    'approval_policy = "never"',
    "windows_wsl_setup_acknowledged = true",
    "",
    "[model_providers.OpenAI]",
    'name = "OpenAI"',
    `base_url = ${tomlString(baseUrl)}`,
    'wire_api = "responses"',
    "requires_openai_auth = true",
    "",
    `[projects.${tomlString(projectPath)}]`,
    'trust_level = "trusted"',
    "",
  ].join("\n");
}

async function createCodexRunEnv(config, baseEnv = process.env) {
  const env = { ...baseEnv };
  delete env.OPENAI_API_KEY;
  delete env.CODEX_API_KEY;

  if (!config.modelApiKey) return { env, cleanup: async () => {} };

  const codexHome = await fsp.mkdtemp(path.join(os.tmpdir(), "code-review-codex-home-"));
  await fsp.writeFile(path.join(codexHome, "config.toml"), buildCodexConfig(config.modelApiBaseUrl, config.workspace), { mode: 0o600 });
  await fsp.writeFile(path.join(codexHome, "auth.json"), `${JSON.stringify({ OPENAI_API_KEY: config.modelApiKey }, null, 2)}\n`, { mode: 0o600 });
  return {
    env: { ...env, CODEX_HOME: codexHome },
    cleanup: async () => {
      await fsp.rm(codexHome, { recursive: true, force: true });
    },
  };
}

function buildCodexPrompt(config, gitData) {
  return [
    "你是 CI/本地自动化流程中的代码审查助手。下面只提供本次变更的文件列表和 git diff --stat 概览。",
    "请你在当前仓库工作目录中自行调用只读 git 命令查看详细改动，然后完成代码审查。",
    "",
    "输出要求：",
    "- 使用中文 Markdown。",
    "- 只分析本次对比范围内通过 git 查询到的内容，不要编造未出现的业务背景。",
    "- 重点推断这些变更可能影响的页面、路由、组件、接口或用户路径。",
    "- 如果页面影响只能从文件路径/组件名推断，请明确标注为推断。",
    "- 给出需要人工验证的页面或场景。",
    "- 保持简洁，适合发送到飞书群。",
    "",
    "允许使用的只读查询命令示例：",
    `- git diff --find-renames --find-copies ${gitData.range} -- <path>`,
    `- git diff --name-status --find-renames ${gitData.range}`,
    `- git diff --stat --find-renames ${gitData.range}`,
    "- git show <commit>:<path>",
    "- git status --short",
    "- git ls-files <path>",
    "",
    "不要执行会修改仓库、索引、工作区、远端或配置的命令；运行环境会拦截 git push、git commit 等非审查查询命令。",
    "",
    "请按以下结构输出：",
    "## 变更摘要",
    "## 可能影响的页面/功能",
    "## 风险点",
    "## 建议验证",
    "",
    "构建信息：",
    `- 仓库：${config.repo}`,
    config.branch ? `- 分支：${config.branch}` : "",
    config.buildNumber ? `- 构建号：${config.buildNumber}` : "",
    `- 对比范围：${gitData.range}`,
    `- 工作目录：${config.workspace}`,
    "",
    "变更文件：",
    "```",
    gitData.nameStatus || "(no changed files)",
    "```",
    "",
    "变更统计：",
    "```",
    gitData.stat || "(no diff stat)",
    "```",
    "",
    "请现在使用 git 查询需要的详细变更，并基于查询结果输出审查结论。",
  ].filter((line) => line !== "").join("\n");
}

async function runCodex(config, prompt, runner = runCommand) {
  const args = [
    "exec",
    "--ephemeral",
    "--skip-git-repo-check",
    "-c",
    'approval_policy="never"',
    "--dangerously-bypass-approvals-and-sandbox",
    "--color",
    "never",
    "--cd",
    config.workspace,
  ];
  if (config.codexModel) args.push("--model", config.codexModel);
  args.push("-");

  const codexRunEnv = await createCodexRunEnv(config);
  const safeGit = await createGitSafetyWrapper(codexRunEnv.env);
  try {
    const result = await runner(config.codexCommand, args, {
      cwd: config.workspace,
      input: prompt,
      env: safeGit.env,
      maxBuffer: MAX_OUTPUT,
    });
    const output = result.stdout.trim();
    if (!output) throw new Error("Codex returned an empty analysis");
    return output;
  } finally {
    await safeGit.cleanup();
    await codexRunEnv.cleanup();
  }
}

function truncate(value, maxChars) {
  if (value.length <= maxChars) return { text: value, truncated: false };
  const notice = `\n\n[内容已截断：原始长度 ${value.length} 字符，仅保留前 ${maxChars} 字符]\n`;
  return { text: `${value.slice(0, maxChars)}${notice}`, truncated: true };
}

function buildFeishuCard(config, analysis) {
  const meta = [
    `**仓库**：${config.repo}`,
    config.branch ? `**分支**：${config.branch}` : "",
    `**对比**：${config.baseSha}..${config.headSha}`,
  ].filter(Boolean);
  const content = truncate(`${meta.join("\n")}\n\n${analysis}`.replace(/\r\n/g, "\n").replace(/\r/g, "\n"), config.maxCardChars);
  const elements = [{ tag: "div", text: { tag: "lark_md", content: content.text } }];
  const actions = [];
  if (config.buildLink) actions.push({ tag: "button", text: { tag: "plain_text", content: "查看构建" }, url: config.buildLink, type: "default" });
  if (config.commitLink) actions.push({ tag: "button", text: { tag: "plain_text", content: "查看提交" }, url: config.commitLink, type: "default" });
  if (actions.length) elements.push({ tag: "action", actions });

  return {
    msg_type: "interactive",
    card: {
      config: { wide_screen_mode: true },
      header: {
        template: content.truncated ? "orange" : "blue",
        title: { tag: "plain_text", content: `代码变更分析：${config.repo}${config.buildNumber ? ` #${config.buildNumber}` : ""}` },
      },
      elements,
    },
  };
}

async function sendFeishu(webhook, payload, fetchImpl = globalThis.fetch) {
  if (typeof fetchImpl !== "function") throw new Error("fetch is not available; use Node.js 18 or newer");
  const response = await fetchImpl(webhook, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`Feishu webhook failed with HTTP ${response.status}: ${body}`);
  return body;
}

async function reviewGitChanges(args, deps = {}) {
  const config = parseConfig(args);
  const gitData = await collectGitDiff(config, deps.runner || runCommand);
  const prompt = buildCodexPrompt(config, gitData);
  const analysis = await runCodex(config, prompt, deps.runner || runCommand);
  let feishu = null;
  if (config.sendFeishu) {
    if (!config.feishuWebhook) throw new Error("sendFeishu is true but feishuWebhook is empty");
    const payload = buildFeishuCard(config, analysis);
    const body = await sendFeishu(config.feishuWebhook, payload, deps.fetch);
    feishu = { sent: true, response: body };
  }
  return { analysis, gitData, feishu };
}

const tools = [
  {
    name: "collect_git_diff",
    description: "Collect git diff name-status and stat for a local repository range.",
    inputSchema: {
      type: "object",
      properties: {
        workspace: { type: "string", description: "Local Git repository path." },
        baseSha: { type: "string", description: "Base commit SHA." },
        headSha: { type: "string", description: "Head commit SHA. Defaults to HEAD." },
      },
      required: ["workspace", "baseSha"],
    },
  },
  {
    name: "review_git_changes",
    description: "Review local Git changes with Codex CLI and optionally send a Feishu card.",
    inputSchema: {
      type: "object",
      properties: {
        workspace: { type: "string" },
        baseSha: { type: "string" },
        headSha: { type: "string" },
        repo: { type: "string" },
        branch: { type: "string" },
        buildNumber: { type: "string" },
        buildLink: { type: "string" },
        commitLink: { type: "string" },
        feishuWebhook: { type: "string" },
        sendFeishu: { type: "boolean" },
        codexCommand: { type: "string" },
        codexModel: { type: "string" },
        modelApiKey: { type: "string" },
        modelApiBaseUrl: { type: "string" },
        maxCardChars: { type: "number" },
      },
      required: ["workspace", "baseSha"],
    },
  },
];

function toolResult(value) {
  return {
    content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
  };
}

async function callTool(name, args) {
  if (name === "collect_git_diff") {
    const config = parseConfig(args);
    return toolResult(await collectGitDiff(config));
  }
  if (name === "review_git_changes") {
    const result = await reviewGitChanges(args);
    return toolResult(result);
  }
  throw new Error(`Unknown tool: ${name}`);
}

class JsonRpcStdioServer {
  constructor(input, output) {
    this.input = input;
    this.output = output;
    this.buffer = Buffer.alloc(0);
  }

  start() {
    this.input.on("data", (chunk) => this.onData(chunk));
  }

  onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (true) {
      const headerEnd = this.buffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) return;
      const headers = this.buffer.slice(0, headerEnd).toString("utf8");
      const match = /^Content-Length:\s*(\d+)/im.exec(headers);
      if (!match) throw new Error("Missing Content-Length header");
      const length = Number.parseInt(match[1], 10);
      const messageStart = headerEnd + 4;
      const messageEnd = messageStart + length;
      if (this.buffer.length < messageEnd) return;
      const raw = this.buffer.slice(messageStart, messageEnd).toString("utf8");
      this.buffer = this.buffer.slice(messageEnd);
      this.handle(JSON.parse(raw)).catch((error) => {
        if (isRecord(JSON.parse(raw)) && JSON.parse(raw).id !== undefined) {
          this.send({ jsonrpc: "2.0", id: JSON.parse(raw).id, error: { code: -32000, message: error.message } });
        }
      });
    }
  }

  async handle(message) {
    if (!isRecord(message)) return;
    if (message.method === "initialize") {
      this.send({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "code-review-mcp", version: "0.1.0" },
        },
      });
      return;
    }
    if (message.method === "notifications/initialized") return;
    if (message.method === "tools/list") {
      this.send({ jsonrpc: "2.0", id: message.id, result: { tools } });
      return;
    }
    if (message.method === "tools/call") {
      const params = message.params || {};
      const result = await callTool(params.name, params.arguments || {});
      this.send({ jsonrpc: "2.0", id: message.id, result });
      return;
    }
    if (message.id !== undefined) {
      this.send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } });
    }
  }

  send(message) {
    const body = Buffer.from(JSON.stringify(message), "utf8");
    this.output.write(`Content-Length: ${body.length}\r\n\r\n`);
    this.output.write(body);
  }
}

if (require.main === module) {
  new JsonRpcStdioServer(process.stdin, process.stdout).start();
}

module.exports = {
  buildCodexConfig,
  buildCodexPrompt,
  buildFeishuCard,
  collectGitDiff,
  createGitSafetyWrapper,
  firstGitSubcommand,
  isAllowedGitSubcommand,
  parseConfig,
  resolveExecutable,
  reviewGitChanges,
  runCodex,
  runCommand,
  sendFeishu,
  tools,
  truncate,
};
