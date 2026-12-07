/**
 * 文件名: repository-index.ts
 * 描述: 能力仓库只读索引。把多个 Catalog、Release 与内核实际激活状态聚合成
 *       确定性的视图模型，供 /api/repository 与仓库工作台使用。
 *
 * 约束:
 * - 只读聚合，不安装、不授权、不下载。
 * - 同 id@version 重复出现时保留首个（按 catalog 文件名排序），其余记入 conflicts，
 *   不静默覆盖，也不合并不同来源的字段。
 * - 输入顺序不影响输出：包按 id、version 字典序排列。
 */

import type { LoadedCatalog } from "./application.js";
import type { Manifest, PackageRelease } from "../../../packages/spec/src/types.js";
import { sha256Json } from "../../../packages/common/src/digest.js";

export const REPOSITORY_INDEX_SCHEMA_VERSION = 1;

export type ExecutionChannel = "declarative" | "legacy-local" | "provider" | "unknown";

export type PackageStatus = "active" | "installed" | "available";

export interface RepositoryPermissionView {
  action: string;
  resource: string;
  reason?: string;
}

export interface RepositoryDependencyView {
  id: string;
  version: string;
  optional: boolean;
}

export interface RepositoryTrustView {
  /** publisher: 有匹配的发布签名；none: 未签名（示例/本地）。 */
  level: "publisher" | "none";
  keyId?: string;
  artifactDigest?: string;
  artifactSizeBytes?: number;
  releaseFile?: string;
}

export interface RepositoryPackageView {
  id: string;
  version: string;
  kind: string;
  publisher: string;
  displayName: string;
  description: string;
  executionChannel: ExecutionChannel;
  status: PackageStatus;
  trust: RepositoryTrustView;
  permissions: RepositoryPermissionView[];
  dependencies: RepositoryDependencyView[];
  sourceCatalogs: string[];
  warnings: string[];
}

export interface RepositoryConflict {
  id: string;
  version: string;
  keptFrom: string;
  skippedFrom: string;
  reason: string;
}

export interface RepositoryIndex {
  schemaVersion: typeof REPOSITORY_INDEX_SCHEMA_VERSION;
  generatedAt: string;
  sources: {
    catalogs: string[];
    releases: string[];
  };
  packages: RepositoryPackageView[];
  conflicts: RepositoryConflict[];
  summary: {
    total: number;
    active: number;
    declarative: number;
    legacyLocal: number;
    unsigned: number;
  };
  /** 仓库工作台的已知能力边界，前端据此禁用变更操作，不靠猜测。 */
  capabilities: {
    install: false;
    activate: false;
    revoke: false;
    reason: string;
  };
}

export interface RepositoryIndexInput {
  catalogs: ReadonlyArray<{ file: string; loaded: LoadedCatalog }>;
  releases: ReadonlyArray<{ file: string; release: PackageRelease }>;
  activeIds: readonly string[];
  installedIds?: readonly string[];
  generatedAt?: string;
}

const DECLARATIVE_RUNTIME_ID = "org.insertall.runtime.declarative";

/**
 * 由 manifest.runtime.id 判定执行渠道。没有 runtime 的包（spec/workload）与
 * 运行时不执行插件代码，统一归为 unknown，由 UI 按 kind 解释。
 */
export function classifyExecutionChannel(manifest: Manifest): ExecutionChannel {
  if (manifest.kind !== "plugin") return "unknown";
  const runtimeId = manifest.runtime?.id;
  if (typeof runtimeId !== "string" || runtimeId.length === 0) return "unknown";
  if (runtimeId === DECLARATIVE_RUNTIME_ID) return "declarative";
  if (runtimeId === "org.insertall.runtime.local") return "legacy-local";
  return "unknown";
}

function packageKey(id: string, version: string): string {
  return `${id}@${version}`;
}

function comparePackages(
  left: RepositoryPackageView,
  right: RepositoryPackageView
): number {
  if (left.id !== right.id) return left.id < right.id ? -1 : 1;
  if (left.version !== right.version) return left.version < right.version ? -1 : 1;
  return 0;
}

function channelWarning(channel: ExecutionChannel): string[] {
  switch (channel) {
    case "legacy-local":
      return ["executionChannel=legacy-local：可执行任意 JS，仅限受信任开发/示例，不构成沙箱"];
    case "unknown":
      return ["执行渠道未知：不得按声明式或受信任本地任一方宣传"];
    default:
      return [];
  }
}

function collectPermissions(manifest: Manifest): RepositoryPermissionView[] {
  return (manifest.permissions ?? []).map((permission) => ({
    action: permission.action,
    resource: permission.resource,
    ...(permission.reason ? { reason: permission.reason } : {})
  }));
}

function collectDependencies(manifest: Manifest): RepositoryDependencyView[] {
  const required = (manifest.requires ?? []).map((dependency) => ({
    id: dependency.id,
    version: dependency.version,
    optional: false
  }));
  const optional = (manifest.optional ?? []).map((dependency) => ({
    id: dependency.id,
    version: dependency.version,
    optional: true
  }));
  return [...required, ...optional].sort((left, right) => {
    if (left.id !== right.id) return left.id < right.id ? -1 : 1;
    if (left.optional !== right.optional) return left.optional ? 1 : -1;
    return 0;
  });
}

function resolveTrust(
  releases: ReadonlyMap<string, { file: string; release: PackageRelease }>,
  id: string,
  version: string
): RepositoryTrustView {
  const matched = releases.get(packageKey(id, version));
  if (!matched) return { level: "none" };
  const signature = matched.release.signatures[0];
  return {
    level: "publisher",
    ...(signature ? { keyId: signature.keyId } : {}),
    artifactDigest: matched.release.artifact.digest,
    artifactSizeBytes: matched.release.artifact.sizeBytes,
    releaseFile: matched.file
  };
}

/**
 * 聚合只读索引。catalogs 必须已由调用方按文件名字典序排列；本函数再做一次
 * 稳定排序，保证同输入同输出。
 */
export function buildRepositoryIndex(input: RepositoryIndexInput): RepositoryIndex {
  const active = new Set(input.activeIds);
  const installed = new Set(input.installedIds ?? input.activeIds);

  const releaseMap = new Map<string, { file: string; release: PackageRelease }>();
  for (const entry of [...input.releases].sort((left, right) =>
    left.file < right.file ? -1 : left.file > right.file ? 1 : 0
  )) {
    const key = packageKey(entry.release.id, entry.release.version);
    if (!releaseMap.has(key)) releaseMap.set(key, entry);
  }

  const byKey = new Map<string, RepositoryPackageView>();
  const digests = new Map<string, string>();
  const conflicts: RepositoryConflict[] = [];
  const catalogOrder = [...input.catalogs].sort((left, right) =>
    left.file < right.file ? -1 : left.file > right.file ? 1 : 0
  );

  for (const { file, loaded } of catalogOrder) {
    for (const [key, manifest] of loaded.manifests) {
      const existing = byKey.get(key);
      if (existing) {
        // 同一 id@version 在多个 Catalog 中重复是示例目录的常态：内容一致时只合并来源；
        // 内容不一致才按协议记为冲突并保留首个，避免静默覆盖"同版本不同内容"。
        const incoming = sha256Json(manifest);
        if (digests.get(key) === incoming) {
          if (!existing.sourceCatalogs.includes(file)) existing.sourceCatalogs.push(file);
        } else {
          conflicts.push({
            id: manifest.id,
            version: manifest.version,
            keptFrom: existing.sourceCatalogs[0] ?? "",
            skippedFrom: file,
            reason: "same id@version with different manifest content; first catalog in filename order wins"
          });
        }
        continue;
      }
      const channel = classifyExecutionChannel(manifest);
      digests.set(key, sha256Json(manifest));
      const status: PackageStatus = active.has(manifest.id)
        ? "active"
        : installed.has(manifest.id)
          ? "installed"
          : "available";
      byKey.set(key, {
        id: manifest.id,
        version: manifest.version,
        kind: manifest.kind,
        publisher: manifest.publisher,
        displayName: manifest.displayName ?? manifest.id,
        description: manifest.description ?? "",
        executionChannel: channel,
        status,
        trust: resolveTrust(releaseMap, manifest.id, manifest.version),
        permissions: collectPermissions(manifest),
        dependencies: collectDependencies(manifest),
        sourceCatalogs: [file],
        warnings: [...channelWarning(channel)]
      });
    }
  }

  const packages = [...byKey.values()].sort(comparePackages);
  const summary = {
    total: packages.length,
    active: packages.filter((item) => item.status === "active").length,
    declarative: packages.filter((item) => item.executionChannel === "declarative").length,
    legacyLocal: packages.filter((item) => item.executionChannel === "legacy-local").length,
    unsigned: packages.filter((item) => item.trust.level === "none").length
  };

  return {
    schemaVersion: REPOSITORY_INDEX_SCHEMA_VERSION,
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    sources: {
      catalogs: catalogOrder.map((item) => item.file),
      releases: [...releaseMap.values()].map((item) => item.file).sort()
    },
    packages,
    conflicts,
    summary,
    capabilities: {
      install: false,
      activate: false,
      revoke: false,
      reason:
        "W1 只读：安装事务与 Host Admin 变更通道尚未接线（见 docs/M7_LAUNCHER_TASKS.md W2/W3）"
    }
  };
}
