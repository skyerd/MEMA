/**
 * 文件名: contract-verify.mjs
 * 描述: 校验 contracts/v1 契约快照未漂移，且与 packages/spec/schemas 同源。
 * 用法: npm run contract:verify          （只校验）
 *       npm run contract:verify -- --write （重新生成 SHA256SUMS）
 */

import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";

const root = dirname(import.meta.dirname);
const contractDir = join(root, "contracts", "v1");
const schemaSource = join(root, "packages", "spec", "schemas");
const sumsPath = join(contractDir, "SHA256SUMS");
const write = process.argv.includes("--write");

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function walk(directory, base = directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await walk(full, base)));
    else if (entry.isFile()) files.push(relative(base, full).split(sep).join("/"));
  }
  return files;
}

async function readSums() {
  try {
    const text = await readFile(sumsPath, "utf8");
    const map = new Map();
    for (const line of text.split("\n")) {
      const match = /^([0-9a-f]{64})\s{2}(.+)$/.exec(line.trim());
      if (match) map.set(match[2], match[1]);
    }
    return map;
  } catch {
    return new Map();
  }
}

async function main() {
  const files = await walk(contractDir);
  const next = new Map();
  for (const file of files) {
    if (file === "SHA256SUMS") continue;
    next.set(file, sha256(await readFile(join(contractDir, file))));
  }

  if (write) {
    const lines = [...next.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([file, hash]) => `${hash}  ${file}`);
    await writeFile(sumsPath, `${lines.join("\n")}\n`, "utf8");
    console.log(`已写入 SHA256SUMS，共 ${lines.length} 个文件。`);
    return;
  }

  const recorded = await readSums();
  const problems = [];

  if (recorded.size === 0) problems.push("缺少 SHA256SUMS，先运行 npm run contract:verify -- --write");

  for (const [file, hash] of next) {
    if (!recorded.has(file)) problems.push(`未登记: ${file}`);
    else if (recorded.get(file) !== hash) problems.push(`已改动: ${file}`);
  }
  for (const file of recorded.keys()) {
    if (!next.has(file)) problems.push(`已删除: ${file}`);
  }

  // 契约 Schema 必须与实现侧同源，否则说明有人改了实现没更新契约
  for (const [file, hash] of next) {
    if (!file.startsWith("schemas/")) continue;
    const name = file.slice("schemas/".length);
    try {
      const upstream = sha256(await readFile(join(schemaSource, name)));
      if (upstream !== hash) problems.push(`与实现漂移: schemas/${name}（实现已改，契约未同步）`);
    } catch {
      problems.push(`实现侧缺少: packages/spec/schemas/${name}`);
    }
  }

  if (problems.length > 0) {
    console.error("契约校验失败：");
    for (const problem of problems) console.error(`  - ${problem}`);
    console.error("\n如果改动是有意的，评审后运行：npm run contract:verify -- --write");
    process.exitCode = 1;
    return;
  }

  console.log(`契约 v1 校验通过：${next.size} 个文件，Schema 与实现同源。`);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
