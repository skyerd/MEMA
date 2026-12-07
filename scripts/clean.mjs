/**
 * 文件名: clean.mjs
 * 描述: 清理可再生的构建产物与临时证据，只保留源码真相。
 * 用法: npm run clean            （清 dist / 覆盖率 / 测试残留 / 旧截图）
 *       npm run clean -- --keep-shots
 */

import { readdir, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";

const root = dirname(import.meta.dirname);
const keepShots = process.argv.includes("--keep-shots");

/** 只删除明确可再生的路径，绝不递归删仓库根。 */
const targets = [
  ["dist", "TypeScript 构建产物（npm run build 重建）"],
  ["coverage", "测试覆盖率报告"],
  ["test-artifacts", "测试临时文件"]
];

let freed = 0;

async function sizeOf(path) {
  try {
    const info = await stat(path);
    if (!info.isDirectory()) return info.size;
    const entries = await readdir(path, { withFileTypes: true });
    let total = 0;
    for (const entry of entries) {
      total += await sizeOf(join(path, entry.name));
    }
    return total;
  } catch {
    return 0;
  }
}

for (const [name, note] of targets) {
  const path = join(root, name);
  const bytes = await sizeOf(path);
  if (bytes === 0) continue;
  await rm(path, { recursive: true, force: true });
  freed += bytes;
  console.log(`已删除 ${name}/  ${(bytes / 1024 / 1024).toFixed(1)} MB  — ${note}`);
}

if (!keepShots) {
  const shots = join(root, "..", "artifacts", "screenshots");
  const bytes = await sizeOf(shots);
  if (bytes > 0) {
    const entries = await readdir(shots);
    for (const entry of entries) {
      await rm(join(shots, entry), { recursive: true, force: true });
    }
    freed += bytes;
    console.log(
      `已清空 artifacts/screenshots/  ${(bytes / 1024).toFixed(0)} KB  — 用 npm run screenshot 重拍`
    );
  }
}

if (freed === 0) {
  console.log("没有需要清理的内容。");
} else {
  console.log(`合计释放 ${(freed / 1024 / 1024).toFixed(1)} MB。源码、文档、示例未改动。`);
}
