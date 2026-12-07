/**
 * 文件名: install-package.ts
 * 描述: 单包安装的对外入口。
 *
 * 这里只做"路径 → 字节"的适配，真正的安装走 `PluginLibrary.import`。
 *
 * 为什么要并进库里，而不是自己拼 Lockfile：
 * 安装的本质是"用一套**完整**的包集合提交新一代 Generation"。如果只按这一个包
 * 构造 Lockfile，第二次安装就会把当前代里其他插件顶掉——用户看到的是"装 B 之后 A 消失了"，
 * 而 CAS 里的字节还在，数据没丢、状态却错了，比直接报错更难查。
 * 同时，自己拼 Lockfile 也不会写 `.mema/trust/releases`，界面上的"移除"会因为
 * 找不到原始发布文件而失败。
 *
 * 库里已经有合并已有包、写 releases、合并信任库、清理无引用内容这一整套逻辑，
 * 这里不再保留第二份实现。CLI 命令与参数保持不变。
 */

import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { CoreError } from "../../../../packages/common/src/errors.js";
import { PluginLibrary } from "../plugin-library.js";

export interface InstallPackageResult {
  readonly status: string;
  readonly generationId: string;
  readonly id: string;
  readonly version: string;
  readonly activated: boolean;
  /** 安装完成后本机已装的全部插件（不是只有本次这一个）。 */
  readonly packages: readonly string[];
  readonly tools: readonly string[];
  /** 派生视图（plugins/ 目录）写失败时的提示；安装本身已成功。 */
  readonly viewFailures?: readonly string[];
}

async function assertFile(path: string, label: string): Promise<void> {
  try {
    const info = await stat(path);
    if (info.isFile()) return;
  } catch {
    // 落到下面统一报错。
  }
  throw new CoreError("MISSING_ARGUMENT", `${label} not found: ${path}`, { path, label });
}

export async function installPackage(options: {
  artifactPath: string;
  releasePath: string;
  trustStorePath: string;
  revocationListPath: string;
  rootDirectory: string;
  contractsDirectory?: string;
  /**
   * 已废弃：幂等键由库按"基线代 + 目标包集合"计算。
   * 调用方传入的单包键无法表达"合并已有包"的语义，会让事务误判为已完成。
   * 参数保留只为不破坏既有脚本，不再生效。
   */
  idempotencyKey?: string;
}): Promise<InstallPackageResult> {
  const artifactPath = resolve(options.artifactPath);
  const releasePath = resolve(options.releasePath);
  const trustStorePath = resolve(options.trustStorePath);
  const revocationListPath = resolve(options.revocationListPath);

  await assertFile(artifactPath, "artifact");
  await assertFile(releasePath, "release");
  await assertFile(trustStorePath, "trust-store");
  await assertFile(revocationListPath, "revocation-list");

  const library = new PluginLibrary({
    rootDirectory: options.rootDirectory,
    contractsDirectory: options.contractsDirectory
  });

  const result = await library.import({
    artifactBytes: await readFile(artifactPath),
    releaseBytes: await readFile(releasePath),
    trustStoreBytes: await readFile(trustStorePath),
    revocationBytes: [await readFile(revocationListPath)]
  });

  const entry = result.installed.find((item) => item.id === result.id);

  return {
    status: result.status,
    generationId: result.generationId,
    id: result.id,
    version: result.version,
    activated: result.status === "active",
    packages: result.installed.map((item) => item.id),
    tools: entry?.tools ?? [],
    ...(result.viewFailures && result.viewFailures.length > 0
      ? { viewFailures: result.viewFailures }
      : {})
  };
}
