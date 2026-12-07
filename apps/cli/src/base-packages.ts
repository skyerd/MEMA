/**
 * 文件名: base-packages.ts
 * 描述: 宿主内置包（spec / runtime / 领域插件）注册。
 *
 * 这些包来自 contracts/v1/base/，属于宿主自身的一部分，不进用户的安装事务，
 * 但必须先进 Kernel，否则任何插件声明的 requires 都无法满足。
 * 四处调用方（单包装入、已安装恢复、插件库导入、参考宿主）共用同一份实现，
 * 避免各自维护一份依赖顺序逻辑而出现语义漂移。
 */

import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { CoreError } from "../../../packages/common/src/errors.js";
import { validateManifest } from "../../../packages/spec/src/validate.js";
import type { Manifest } from "../../../packages/spec/src/types.js";
import type { PluginImplementation, PluginKernel } from "../../../packages/core/src/kernel.js";

/**
 * 领域插件实现的白名单。
 *
 * 只允许这里列出的插件由宿主提供代码：`contracts/v1/base/` 里的清单是公开契约，
 * 不能凭一份清单就让宿主去加载任意模块。新增领域包时两处都要改，属于有意为之的摩擦。
 */
const BUILTIN_IMPLEMENTATIONS: Record<string, URL> = {
  "org.insertall.plugins.tasks": new URL("../../../packages/domains/src/tasks.js", import.meta.url)
};

/** 读取 base 目录下的全部清单，按文件名顺序返回。 */
export async function readBaseManifests(baseDirectory: string): Promise<Manifest[]> {
  const names = await readdir(baseDirectory).catch(() => [] as string[]);
  const manifests: Manifest[] = [];
  for (const name of names.sort()) {
    if (!name.endsWith(".json")) continue;
    const raw = await readFile(join(baseDirectory, name), "utf8");
    manifests.push(validateManifest(JSON.parse(raw) as unknown));
  }
  return manifests;
}

async function loadBuiltinImplementation(manifest: Manifest): Promise<PluginImplementation> {
  const moduleUrl = BUILTIN_IMPLEMENTATIONS[manifest.id];
  if (!moduleUrl) {
    throw new CoreError(
      "BUILTIN_IMPLEMENTATION_MISSING",
      `Base package ${manifest.id} is a plugin but has no builtin implementation`,
      { packageId: manifest.id }
    );
  }
  const imported = (await import(moduleUrl.href)) as Record<string, unknown>;
  return (imported.default ?? imported) as PluginImplementation;
}

/**
 * 按拓扑序把内置包注册进 Kernel。
 * spec 包之间存在依赖（notes → tool / event），顺序错了 Kernel 会以
 * DEPENDENCY_MISSING 拒绝，所以这里显式做一次后序遍历。
 */
export async function registerBaseManifests(
  kernel: PluginKernel,
  manifests: readonly Manifest[]
): Promise<void> {
  const byId = new Map(manifests.map((item) => [item.id, item]));
  const installed = new Set<string>();
  const visiting = new Set<string>();

  const register = async (manifest: Manifest): Promise<void> => {
    if (installed.has(manifest.id)) return;
    if (visiting.has(manifest.id)) {
      throw new CoreError("DEPENDENCY_CYCLE", `Base package cycle at ${manifest.id}`, {
        packageId: manifest.id
      });
    }
    visiting.add(manifest.id);
    for (const dependency of manifest.requires ?? []) {
      const next = byId.get(dependency.id);
      if (next) await register(next);
    }
    visiting.delete(manifest.id);
    const implementation =
      manifest.kind === "plugin" ? await loadBuiltinImplementation(manifest) : undefined;
    kernel.install(manifest, implementation);
    installed.add(manifest.id);
  };

  for (const manifest of manifests) await register(manifest);
}

/** 一步完成：读 base 目录并注册。返回已注册的清单，供调用方按需激活插件。 */
export async function installBasePackages(
  kernel: PluginKernel,
  contractsDirectory: string
): Promise<Manifest[]> {
  const manifests = await readBaseManifests(join(contractsDirectory, "base"));
  await registerBaseManifests(kernel, manifests);
  return manifests;
}

/**
 * 激活内置插件，并返回第三方插件可以依赖的包 ID 集合。
 *
 * 第三方声明式插件的 `requires` 里会写 `org.insertall.plugins.tasks`，
 * 宿主不激活它，第三方激活就会以 DEPENDENCY_NOT_ACTIVE 失败——所以装载
 * 第三方插件之前必须先把内置插件激活。
 */
export async function activateBuiltinPlugins(
  kernel: PluginKernel,
  manifests: readonly Manifest[]
): Promise<string[]> {
  const activated: string[] = [];
  for (const manifest of manifests) {
    if (manifest.kind !== "plugin") continue;
    await kernel.activate(manifest.id);
    activated.push(manifest.id);
  }
  return activated;
}
