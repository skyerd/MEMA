/**
 * 文件名: declarative-install.ts
 * 描述: 把 ProfileInstaller 装入 CAS/Generation 的声明式包装配到受限声明式 Runtime。
 *
 * 该桥只读取 CAS 解包目录中的 plugin.json 与 templates/*，绝不 import/执行包内任意代码。
 * 本地（Native/Worker/local）插件必须由调用方显式提供 implementation，桥本身不改变其安全状态。
 */

import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { CoreError } from "../../../packages/common/src/errors.js";
import {
  PluginKernel,
  type PluginImplementation
} from "../../../packages/core/src/index.js";
import type {
  InstallationRuntimeAssembler,
  InstalledGenerationView,
  InstalledPackageView
} from "../../../packages/install/src/installer.js";
import {
  assertRuntimeChannelOpen,
  DECLARATIVE_RUNTIME_ID,
  runtimeModeForManifest
} from "../../../packages/spec/src/validate.js";
import type { DeclarativePlugin } from "../../../packages/spec/src/types.js";

const MAX_TEMPLATE_BYTES = 64 * 1024;
const MAX_TEMPLATES = 128;

export interface DeclarativeInstallAssemblerOptions {
  readonly kernel: PluginKernel;
  /** 本地插件实现；只有明确提供时才装配，声明式插件从不使用。 */
  readonly implementations?: ReadonlyMap<string, PluginImplementation>;
  /** 是否在激活前把 Manifest 声明的权限授予宿主（默认 false，交由调用方显式授权）。 */
  readonly autoGrant?: boolean;
  /** 显式安装动作：只替换这个包、这个精确制品的授权。 */
  readonly grantPackage?: {
    readonly packageId: string;
    readonly sourceDigest: string;
  };
}

function parseJson(bytes: Buffer, path: string): unknown {
  try {
    return JSON.parse(bytes.toString("utf8")) as unknown;
  } catch (error) {
    throw new CoreError("DECLARATIVE_ENTRY_INVALID", `Invalid JSON: ${path}`, {
      path,
      message: error instanceof Error ? error.message : String(error)
    });
  }
}

/** 读取包内 plugin.json 与 templates/*，全部为普通文件且受大小/数量限制。 */
export async function readDeclarativeEntryFromContents(
  pkg: InstalledPackageView
): Promise<{ plugin: DeclarativePlugin; templates: Record<string, string> }> {
  const entryModule = pkg.manifest.entry?.module ?? "plugin.json";
  if (entryModule !== "plugin.json") {
    throw new CoreError(
      "DECLARATIVE_ENTRY_INVALID",
      `Declarative entry.module must be plugin.json, got ${entryModule}`,
      { packageId: pkg.id, entry: entryModule }
    );
  }
  const entryPath = resolve(pkg.contentsDirectory, entryModule);
  const plugin = parseJson(await readFile(entryPath), entryPath) as DeclarativePlugin;
  const templates = await loadTemplates(resolve(pkg.contentsDirectory, "templates"));
  return { plugin, templates };
}

async function loadTemplates(directory: string): Promise<Record<string, string>> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  if (entries.length > MAX_TEMPLATES) {
    throw new CoreError("DECLARATIVE_TEMPLATE_TOO_LARGE", "Too many template files", {
      count: entries.length,
      limit: MAX_TEMPLATES
    });
  }
  const templates: Record<string, string> = {};
  for (const entry of entries) {
    if (!entry.isFile()) {
      throw new CoreError("DECLARATIVE_ENTRY_INVALID", "Templates must be regular files", {
        name: entry.name
      });
    }
    const content = await readFile(resolve(directory, entry.name));
    if (content.byteLength > MAX_TEMPLATE_BYTES) {
      throw new CoreError("DECLARATIVE_TEMPLATE_TOO_LARGE", "Template is too large", {
        name: entry.name,
        size: content.byteLength,
        limit: MAX_TEMPLATE_BYTES
      });
    }
    templates[`templates/${entry.name}`] = content.toString("utf8");
  }
  return templates;
}

/** 依据 requires 的拓扑序安装 Generation 内的包；缺依赖即失败。 */
function orderPackages(generation: InstalledGenerationView): InstalledPackageView[] {
  const byId = new Map(generation.packages.map((item) => [item.id, item]));
  const ordered: InstalledPackageView[] = [];
  const visiting = new Set<string>();
  const visited = new Set<string>();

  const visit = (id: string): void => {
    if (visited.has(id)) return;
    if (visiting.has(id)) {
      throw new CoreError("DEPENDENCY_CYCLE", `Dependency cycle at ${id}`, { packageId: id });
    }
    const pkg = byId.get(id);
    if (!pkg) {
      throw new CoreError("DEPENDENCY_MISSING", `Generation is missing package ${id}`, {
        packageId: id
      });
    }
    visiting.add(id);
    for (const dependency of pkg.manifest.requires ?? []) {
      if (byId.has(dependency.id)) visit(dependency.id);
    }
    visiting.delete(id);
    visited.add(id);
    ordered.push(pkg);
  };

  for (const pkg of [...generation.packages].sort((left, right) =>
    left.id.localeCompare(right.id)
  )) {
    visit(pkg.id);
  }
  return ordered;
}

/**
 * 创建声明式装配器。
 * 非插件包（spec/runtime）直接注册；声明式插件读取 CAS 内容后交给 kernel.installDeclarative；
 * 其余插件必须由调用方提供 implementation，否则失败关闭，绝不回退为执行包内代码。
 */
export function createDeclarativeInstallAssembler(
  options: DeclarativeInstallAssemblerOptions
): InstallationRuntimeAssembler {
  const { kernel } = options;
  return {
    async assemble(generation: InstalledGenerationView): Promise<void> {
      const ordered = orderPackages(generation);
      const plugins: InstalledPackageView[] = [];

      for (const pkg of ordered) {
        if (pkg.manifest.kind !== "plugin") {
          kernel.install(pkg.manifest);
          continue;
        }
        // 纵深防御：安装入口已经拦过通道，这里再判一次，
        // 保证任何绕过 CLI 直接调用装配器的路径都不会把 Worker/Native 包放进来。
        assertRuntimeChannelOpen(runtimeModeForManifest(pkg.manifest), pkg.id);
        if (pkg.manifest.runtime?.id === DECLARATIVE_RUNTIME_ID) {
          if (!kernel.isDeclarativePackage(pkg.manifest)) {
            throw new CoreError(
              "DECLARATIVE_RUNTIME_NOT_CONFIGURED",
              "Declarative runtime adapter is not configured on the kernel",
              { packageId: pkg.id }
            );
          }
          const entry = await readDeclarativeEntryFromContents(pkg);
          kernel.installDeclarative(pkg.manifest, entry, { sourceDigest: pkg.artifactDigest });
        } else {
          const implementation = options.implementations?.get(pkg.id);
          if (!implementation) {
            throw new CoreError(
              "IMPLEMENTATION_MISSING",
              `Local plugin ${pkg.id} requires an explicit implementation`,
              { packageId: pkg.id }
            );
          }
          kernel.install(pkg.manifest, implementation, { sourceDigest: pkg.artifactDigest });
        }
        plugins.push(pkg);
      }

      for (const pkg of plugins) {
        if (options.grantPackage?.packageId === pkg.id) {
          kernel.permissions.revokeGrants({ subjectId: pkg.id });
          for (const permission of pkg.manifest.permissions ?? []) {
            kernel.grantPermission(pkg.manifest.id, permission, {
              sourceDigest: options.grantPackage.sourceDigest
            });
          }
        } else if (options.autoGrant) {
          for (const permission of pkg.manifest.permissions ?? []) {
            kernel.grantPermission(pkg.manifest.id, permission, {
              sourceDigest: pkg.artifactDigest
            });
          }
        }
        await kernel.activate(pkg.id);
      }
    }
  };
}
