"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const os = require("node:os");
const path = require("node:path");

const {
  buildCodexConfig,
  buildCodexPrompt,
  buildFeishuCard,
  collectGitDiff,
  firstGitSubcommand,
  isAllowedGitSubcommand,
  parseConfig,
  truncate,
} = require("../mcp/server.cjs");

test("parseConfig maps required arguments and defaults", () => {
  const config = parseConfig({ workspace: ".", baseSha: "abc123" });

  assert.equal(config.baseSha, "abc123");
  assert.equal(config.headSha, "HEAD");
  assert.equal(config.range, "abc123..HEAD");
  assert.equal(config.sendFeishu, false);
  assert.equal(config.codexCommand, "codex");
});

test("collectGitDiff runs expected git commands", async () => {
  const calls = [];
  const config = parseConfig({ workspace: ".", baseSha: "abc123", headSha: "def456" });
  const result = await collectGitDiff(config, async (command, args, options) => {
    calls.push({ command, args, options });
    if (args.includes("--name-status")) return { stdout: "M\tsrc/App.jsx\n", stderr: "" };
    if (args.includes("--stat")) return { stdout: " src/App.jsx | 2 +-\n", stderr: "" };
    throw new Error("unexpected command");
  });

  assert.equal(result.range, "abc123..def456");
  assert.equal(result.nameStatus, "M\tsrc/App.jsx");
  assert.equal(result.stat, "src/App.jsx | 2 +-");
  assert.equal(calls.length, 2);
});

test("buildCodexPrompt contains review structure and diff metadata", () => {
  const config = parseConfig({ workspace: ".", baseSha: "abc123", headSha: "def456", repo: "org/app" });
  const prompt = buildCodexPrompt(config, {
    range: "abc123..def456",
    nameStatus: "M\tsrc/pages/Home.jsx",
    stat: "src/pages/Home.jsx | 1 +",
  });

  assert.match(prompt, /可能影响的页面\/功能/);
  assert.match(prompt, /src\/pages\/Home.jsx/);
  assert.match(prompt, /abc123..def456/);
  assert.match(prompt, /仓库：org\/app/);
});

test("buildFeishuCard creates interactive card", () => {
  const config = parseConfig({
    workspace: ".",
    baseSha: "abc123",
    headSha: "def456",
    repo: "org/app",
    buildNumber: "42",
    buildLink: "https://drone.example/build/42",
  });
  const payload = buildFeishuCard(config, "## 变更摘要\nok");

  assert.equal(payload.msg_type, "interactive");
  assert.match(payload.card.header.title.content, /org\/app #42/);
  assert.equal(payload.card.elements[1].actions[0].url, "https://drone.example/build/42");
});

test("git subcommand parser handles global options", () => {
  assert.equal(firstGitSubcommand(["-C", "/repo", "diff", "HEAD"]), "diff");
  assert.equal(firstGitSubcommand(["--git-dir=/repo/.git", "push", "origin", "main"]), "push");
  assert.equal(isAllowedGitSubcommand("diff"), true);
  assert.equal(isAllowedGitSubcommand("commit"), false);
});

test("buildCodexConfig uses temporary project path", () => {
  const workspace = path.join(os.tmpdir(), "repo");
  const config = buildCodexConfig("https://example.test/", workspace);

  assert.match(config, /model_provider = "OpenAI"/);
  assert.match(config, /base_url = "https:\/\/example.test\/"/);
  assert.match(config, /trust_level = "trusted"/);
});

test("truncate appends a notice", () => {
  const result = truncate("abcdef", 3);

  assert.equal(result.truncated, true);
  assert.match(result.text, /^abc/);
  assert.match(result.text, /内容已截断/);
});
