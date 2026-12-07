/**
 * 文件名: copy-assets.mjs
 * 描述: 构建后将非 TypeScript 资产复制进 dist。
 */

import { cp, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";

const root = dirname(import.meta.dirname);
const dist = join(root, "dist");

const assets = [
  ["packages/spec/schemas", "packages/spec/schemas"],
  ["packages/runtime/bootstrap", "packages/runtime/bootstrap"],
  // 领域插件是 .js 实现，tsc 不会编译它，必须原样带上
  ["packages/domains/src", "packages/domains/src"],
  ["packages/domains/manifests", "packages/domains/manifests"],
  ["apps/shell/public", "apps/shell/public"]
];

for (const [source, target] of assets) {
  const destination = join(dist, target);
  await mkdir(destination, { recursive: true });
  await cp(join(root, source), destination, { recursive: true });
}