#!/usr/bin/env node
/**
 * 文件名: verify.mjs
 * 描述: 一条命令跑完整门禁，并顺手检查"文档里写的测试数"是否还是真的。
 *
 * 为什么需要它：
 * 384/386 项测试一直是靠人记住"先 typecheck 再 test 再 contract:verify"的顺序去跑，
 * 漏一步就会把没验过的状态当成验过的。更麻烦的是文档里的"当前 N 项测试"
 * 会随着每次加测试而失真——上一轮就出现 5 份文档还写着 314、实际已经 386 的情况。
 * 这里把两件事合成一条命令：跑门禁 + 用**本次真实输出**去校对文档声明。
 *
 * 用法: npm run verify
 * 退出码: 0 全绿；1 任一阶段失败或文档漂移。
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
// Windows 下 npm 是 npm.cmd，spawnSync 直接找 "npm" 会 ENOENT。
const NPM = process.platform === "win32" ? "npm.cmd" : "npm";
const CURATED_PACKAGE = (() => {
  try {
    const manifest = JSON.parse(readFileSync(join(ROOT, ".mema-package.json"), "utf8"));
    return manifest.kind === "mema-curated-source";
  } catch {
    return false;
  }
})();

/**
 * 只检查"当前状态"类文档。历史报告（DESIGN_VERIFICATION）故意不在列表里：
 * 它的数字属于当时的快照，随演进改写会毁掉可复核性。
 */
const STATUS_DOCS = [
  "docs/M2_PROGRESS.md",
  "docs/DESIGN_COMPLETE.md",
  "docs/CONTEXT_PACK.md",
  "docs/ROADMAP.md",
  "docs/M4_AI_DEVELOPMENT.md",
  "AGENTS.md",
  "CONTRIBUTING.md"
];

/** 当前测试数的写法在这几份文档里并不统一，这里按实际出现过的形态收集。 */
const COUNT_PATTERNS = [
  /当前\s*(?:\*\*)?(\d+)(?:\*\*)?\s*项/g,
  /当前(?:测试)?注册(?:规模)?(?:是|为|：|:)?\s*(?:\*\*)?(\d+)(?:\*\*)?\s*项/g,
  /(\d+)\s*\/\s*(\d+)\s*通过/g,
  /测试基线[^\n]{0,40}?(\d+)\s*项/g,
  /回归基线是\s*(?:\*\*)?(\d+)(?:\*\*)?\s*项/g,
  // CONTRIBUTING 的句式："当前文档基线为 N 项测试"——上面三条都匹配不到，曾漏过一次。
  /当前文档基线为\s*(?:\*\*)?(\d+)(?:\*\*)?\s*项/g
];

function fail(message) {
  process.stderr.write(`\n✗ ${message}\n`);
  process.exit(1);
}

function stage(label, command, args, { capture = false } = {}) {
  process.stdout.write(`\n▶ ${label}\n`);
  // 直接用 process.execPath 跑 npm-cli.js，避开 Windows 下 npm.cmd 不能无 shell 启动的问题。
  const viaNpmCli = process.env.npm_execpath;
  const result = spawnSync(
    viaNpmCli ? process.execPath : command,
    viaNpmCli ? [viaNpmCli, ...args] : args,
    {
      cwd: ROOT,
      stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
      encoding: capture ? "utf8" : undefined,
      env: process.env
    }
  );
  if (capture) process.stdout.write(result.stdout ?? "");
  if (result.error) fail(`${label} 无法启动：${result.error.message}`);
  if (result.status !== 0) fail(`${label} 失败（退出码 ${result.status}）`);
  return result.stdout ?? "";
}

const statusOnly = process.argv.includes("--status-only");

// 1. 类型
if (!statusOnly) stage("typecheck", NPM, ["run", "--silent", "typecheck"]);

// 2. 全量测试（捕获输出，拿真实数量）
const testOutput = stage("test", NPM, ["test"], { capture: true });
const summary = testOutput.match(/^# tests (\d+)$/m);
if (!summary) fail("测试输出里没有 `# tests N` 汇总行，无法校对文档基线");
const testCount = Number.parseInt(summary[1], 10);
const failed = testOutput.match(/^# fail (\d+)$/m);
if (failed && Number.parseInt(failed[1], 10) > 0) fail(`有 ${failed[1]} 项测试失败`);

// 3. 契约快照未漂移
if (!statusOnly) stage("contract:verify", NPM, ["run", "--silent", "contract:verify"]);

// 4. 文档基线校对：用本次真实数量，而不是从文档抄一个数
const drift = [];
let skippedStatusDocs = 0;
for (const relative of STATUS_DOCS) {
  let text;
  try {
    text = readFileSync(join(ROOT, relative), "utf8");
  } catch {
    if (CURATED_PACKAGE) {
      skippedStatusDocs += 1;
      continue;
    }
    drift.push(`${relative}: 文件不存在（STATUS_DOCS 需要同步维护）`);
    continue;
  }
  // 行内代码与成对引号里的数字是"引述"（例如转述旧表述），不是当前声明，先抹掉避免误报。
  const scannable = text
    .replace(/`[^`\n]*`/g, (match) => " ".repeat(match.length))
    .replace(/\u201c[^\u201d\n]*\u201d/g, (match) => " ".repeat(match.length))
    .replace(/"[^"\n]*"/g, (match) => " ".repeat(match.length));
  const seen = new Set();
  for (const pattern of COUNT_PATTERNS) {
    pattern.lastIndex = 0;
    for (const match of scannable.matchAll(pattern)) {
      // `N / M 通过` 取右侧；其余取第一个捕获组
      const raw = match[2] ?? match[1];
      const value = Number.parseInt(raw, 10);
      if (!Number.isFinite(value)) continue;
      if (seen.has(value)) continue;
      seen.add(value);
      if (value !== testCount) {
        const line = text.slice(0, match.index).split("\n").length;
        drift.push(`${relative}:${line} 写的是 ${value} 项，实际 ${testCount} 项`);
      }
    }
  }
}

if (drift.length > 0) {
  process.stderr.write("\n✗ 文档里的测试基线已漂移：\n");
  for (const item of drift) process.stderr.write(`  - ${item}\n`);
  process.stderr.write(
    "\n把这些位置改成实际数量后重跑。历史快照文档（DESIGN_VERIFICATION）不在检查范围。\n"
  );
  process.exit(1);
}
process.stdout.write(`\n✓ 文档基线一致：${STATUS_DOCS.length - skippedStatusDocs} 份现存文档均为 ${testCount} 项\n`);
if (skippedStatusDocs > 0) {
  process.stdout.write(`✓ 精简包省略 ${skippedStatusDocs} 份历史状态文档\n`);
}

if (statusOnly) {
  process.stdout.write("\n✓ 仅校对文档基线（--status-only，其余阶段已跳过）\n");
  process.exit(0);
}

// 5. 插件作者全链路
stage("plugin:selftest", NPM, ["run", "--silent", "plugin:selftest"]);

// 6. 构建
stage("build", NPM, ["run", "--silent", "build"]);

process.stdout.write("\n✓ 全部通过：typecheck / test / contract / 文档基线 / selftest / build\n");
