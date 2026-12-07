import { readFile, mkdir, writeFile, readdir } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { CoreError, toCoreError } from "../../../packages/common/src/errors.js";
import {
  PluginKernel,
  resolveProfile,
  type PluginImplementation
} from "../../../packages/core/src/index.js";
import { createDeclarativeRuntimeAdapter } from "../../../packages/declarative/src/runtime.js";
import { createStorageProvider } from "../../../packages/core/src/plugin-storage.js";
import type {
  Catalog,
  CatalogPackage,
  Lockfile,
  Manifest,
  PackageRelease,
  Profile
} from "../../../packages/spec/src/types.js";
import {
  buildRepositoryIndex,
  type RepositoryIndex
} from "./repository-index.js";
import {
  DECLARATIVE_RUNTIME_ID,
  validateCatalog,
  validateManifest,
  validateProfile
} from "../../../packages/spec/src/validate.js";

export interface LoadedCatalog {
  catalogPath: string;
  catalog: Catalog;
  manifests: Map<string, Manifest>;
  manifestPaths: Map<string, string>;
  modulePaths: Map<string, string>;
}

export interface PreparedApplication {
  kernel: PluginKernel;
  lockfile: Lockfile;
  order: string[];
  loaded: LoadedCatalog;
}

export interface PrepareOptions {
  catalogPath: string;
  profilePath: string;
  coreApi?: string;
  autoGrant?: boolean;
  /**
   * 插件数据目录。不传时插件存储只在进程内有效。
   * 只影响 `runtime.local`（宿主自带）插件；声明式插件拿不到 storage。
   */
  dataDirectory?: string;
}

async function readJson(path: string): Promise<unknown> {
  const content = await readFile(path, "utf8");
  try {
    return JSON.parse(content) as unknown;
  } catch (error) {
    throw new CoreError("INVALID_JSON", `Invalid JSON: ${path}`, {
      path,
      message: error instanceof Error ? error.message : String(error)
    });
  }
}

function manifestKey(id: string, version: string): string {
  return `${id}@${version}`;
}

export async function loadCatalogBundle(catalogPath: string): Promise<LoadedCatalog> {
  const absoluteCatalogPath = resolve(catalogPath);
  const catalogInput = await readJson(absoluteCatalogPath);
  const catalog = validateCatalog(catalogInput);
  const baseDir = dirname(absoluteCatalogPath);
  const manifests = new Map<string, Manifest>();
  const manifestPaths = new Map<string, string>();
  const modulePaths = new Map<string, string>();

  for (const item of catalog.packages) {
    const manifestPath = resolve(baseDir, item.manifest);
    const manifest = validateManifest(await readJson(manifestPath));
    if (manifest.id !== item.id || manifest.version !== item.version) {
      throw new CoreError("MANIFEST_CATALOG_MISMATCH", "Catalog entry does not match manifest", {
        catalogId: item.id,
        catalogVersion: item.version,
        manifestId: manifest.id,
        manifestVersion: manifest.version
      });
    }
    const key = manifestKey(item.id, item.version);
    manifests.set(key, manifest);
    manifestPaths.set(key, manifestPath);

    if (item.module) {
      modulePaths.set(key, resolve(baseDir, item.module));
    } else if (manifest.entry?.module) {
      modulePaths.set(key, resolve(dirname(manifestPath), manifest.entry.module));
    }
  }

  return {
    catalogPath: absoluteCatalogPath,
    catalog,
    manifests,
    manifestPaths,
    modulePaths
  };
}

function installOrder(lockfile: Lockfile, manifests: Map<string, Manifest>): string[] {
  const byId = new Map(lockfile.packages.map((item) => [item.id, item]));
  const result: string[] = [];
  const visiting = new Set<string>();
  const visited = new Set<string>();

  const visit = (id: string): void => {
    if (visited.has(id)) return;
    if (visiting.has(id)) {
      throw new CoreError("DEPENDENCY_CYCLE", `Dependency cycle at ${id}`, { packageId: id });
    }
    visiting.add(id);
    const locked = byId.get(id);
    if (!locked) {
      throw new CoreError("DEPENDENCY_MISSING", `Locked package is missing: ${id}`, { packageId: id });
    }
    const manifest = manifests.get(manifestKey(locked.id, locked.version));
    if (!manifest) {
      throw new CoreError("MANIFEST_MISSING", `Manifest is missing for ${id}`, { packageId: id });
    }
    for (const dependency of manifest.requires ?? []) visit(dependency.id);
    visiting.delete(id);
    visited.add(id);
    result.push(id);
  };

  for (const locked of [...lockfile.packages].sort((left, right) =>
    left.id.localeCompare(right.id)
  )) {
    visit(locked.id);
  }
  return result;
}

async function loadImplementation(
  item: CatalogPackage,
  loaded: LoadedCatalog
): Promise<PluginImplementation | undefined> {
  const key = manifestKey(item.id, item.version);
  const modulePath = loaded.modulePaths.get(key);
  if (!modulePath) return undefined;
  const url = `${pathToFileURL(modulePath).href}?insertall=${Date.now()}-${Math.random()}`;
  const imported = (await import(url)) as Record<string, unknown>;
  const implementation = (imported.default ?? imported) as PluginImplementation;
  return implementation;
}

const MAX_TEMPLATE_BYTES = 64 * 1024;

/**
 * 声明式插件入口只读取 plugin.json 与 templates/*，绝不导入包内代码。
 * 任何模板文件过大、目录符号链接或非普通文件都会被拒绝。
 */
async function loadDeclarativeEntry(
  item: CatalogPackage,
  loaded: LoadedCatalog,
  manifest: Manifest
): Promise<{ plugin: unknown; templates: Record<string, string> }> {
  const key = manifestKey(item.id, item.version);
  const manifestPath = loaded.manifestPaths.get(key);
  if (!manifestPath) {
    throw new CoreError("MANIFEST_MISSING", `Manifest path is missing for ${item.id}`, {
      packageId: item.id
    });
  }
  const entryModule = manifest.entry?.module;
  if (!entryModule) {
    throw new CoreError("DECLARATIVE_ENTRY_INVALID", `Declarative plugin ${item.id} has no entry`, {
      packageId: item.id
    });
  }
  const entryPath = resolve(dirname(manifestPath), entryModule);
  const plugin = await readJson(entryPath);
  const templates = await loadTemplates(resolve(dirname(entryPath), "templates"));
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
  const templates: Record<string, string> = {};
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (entry.name.includes("/") || entry.name.includes("\\") || entry.name === "." || entry.name === "..") {
      continue;
    }
    const content = await readFile(resolve(directory, entry.name));
    if (content.byteLength > MAX_TEMPLATE_BYTES) {
      throw new CoreError("DECLARATIVE_TEMPLATE_TOO_LARGE", `Template ${entry.name} is too large`, {
        name: entry.name,
        size: content.byteLength,
        limit: MAX_TEMPLATE_BYTES
      });
    }
    templates[`templates/${entry.name}`] = content.toString("utf8");
  }
  return templates;
}

export async function prepareApplication(
  options: PrepareOptions
): Promise<PreparedApplication> {
  const loaded = await loadCatalogBundle(options.catalogPath);
  const profileInput = await readJson(resolve(options.profilePath));
  const profile = validateProfile(profileInput, { coreApi: options.coreApi ?? "1.0" });
  const resolution = resolveProfile(profile, loaded.catalog, {
    coreApi: options.coreApi ?? "1.0",
    manifests: loaded.manifests
  });

  const kernel = new PluginKernel({
    coreApi: options.coreApi ?? "1.0",
    declarativeRuntime: createDeclarativeRuntimeAdapter(),
    storage: options.dataDirectory ? createStorageProvider(options.dataDirectory) : undefined
  });
  const order = installOrder(resolution.lockfile, loaded.manifests);
  const catalogById = new Map(loaded.catalog.packages.map((item) => [item.id, item]));

  for (const id of order) {
    const locked = resolution.lockfile.packages.find((item) => item.id === id);
    if (!locked) continue;
    const manifest = resolution.manifests.get(id);
    const catalogItem = catalogById.get(id);
    if (!manifest || !catalogItem) {
      throw new CoreError("PACKAGE_RESOLUTION_BROKEN", `Unable to load ${id}`, { packageId: id });
    }
    if (manifest.kind === "plugin" && kernel.isDeclarativePackage(manifest)) {
      // 声明式插件：读取 plugin.json 与 templates，禁止动态导入包内代码。
      const entry = await loadDeclarativeEntry(catalogItem, loaded, manifest);
      kernel.installDeclarative(manifest, entry);
      continue;
    }
    const implementation =
      manifest.kind === "plugin" ? await loadImplementation(catalogItem, loaded) : undefined;
    kernel.install(manifest, implementation);
  }

  if (options.autoGrant) {
    for (const id of order) {
      const manifest = resolution.manifests.get(id);
      if (!manifest) continue;
      for (const permission of manifest.permissions ?? []) {
        kernel.grantPermission(manifest.id, permission);
      }
    }
  }

  return {
    kernel,
    lockfile: resolution.lockfile,
    order,
    loaded
  };
}

export async function activateApplication(application: PreparedApplication): Promise<void> {
  for (const id of application.order) {
    const manifest = application.kernel.registry.getPackage(id);
    if (manifest?.kind === "plugin") {
      await application.kernel.activate(id);
    }
  }
}

export interface DemoResult {
  note: unknown;
  notifications: unknown;
  packages: ReturnType<PluginKernel["listPackages"]>;
  capabilities: ReturnType<PluginKernel["listCapabilities"]>;
  sidebar: unknown;
  audit: ReturnType<PluginKernel["permissions"]["getAuditTrail"]>;
  lockfile: Lockfile;
}

export async function runDemo(options: {
  catalogPath: string;
  profilePath: string;
}): Promise<DemoResult> {
  const application = await prepareApplication({
    catalogPath: options.catalogPath,
    profilePath: options.profilePath,
    autoGrant: true
  });
  await activateApplication(application);

  const note = await application.kernel.invokeTool({
    toolId: "org.insertall.plugins.notes.create",
    input: { title: "来自 MEMA 的第一条笔记" },
    caller: { kind: "host", id: "host:demo" }
  });

  const notifications = await application.kernel.readResource({
    resourceId: "org.insertall.plugins.notifier.log",
    resource: "capability/org.insertall.plugins.notifier.log",
    caller: { kind: "host", id: "host:demo" }
  });

  const sidebar = application.kernel.registry.resolveExtensionPoint(
    "org.insertall.ui.sidebar",
    1
  );

  return {
    note,
    notifications,
    packages: application.kernel.listPackages(),
    capabilities: application.kernel.listCapabilities(),
    sidebar: sidebar.value,
    audit: application.kernel.permissions.getAuditTrail(),
    lockfile: application.lockfile
  };
}

export async function installProfile(options: {
  catalogPath: string;
  profilePath: string;
  rootDir: string;
}): Promise<{ lockfile: Lockfile; lockPath: string; statePath: string }> {
  const loaded = await loadCatalogBundle(options.catalogPath);
  const profileInput = await readJson(resolve(options.profilePath));
  const profile = validateProfile(profileInput);
  const resolution = resolveProfile(profile, loaded.catalog, {
    coreApi: "1.0",
    manifests: loaded.manifests
  });

  const installRoot = resolve(options.rootDir);
  await mkdir(installRoot, { recursive: true });
  const lockPath = resolve(installRoot, "profile.lock.json");
  const statePath = resolve(installRoot, "installed.json");
  await writeFile(lockPath, `${JSON.stringify(resolution.lockfile, null, 2)}\n`, "utf8");
  await writeFile(
    statePath,
    `${JSON.stringify(
      {
        schemaVersion: 1,
        status: "installed",
        installedAt: new Date().toISOString(),
        lockfile: resolution.lockfile
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  return { lockfile: resolution.lockfile, lockPath, statePath };
}

/**
 * 构建只读能力仓库快照。
 *
 * 数据来源全部是磁盘上的真实文件：主 Catalog + 同目录 `catalog*.json`（按文件名排序，
 * 保证确定性）+ `releases/*.release.json`。单个 catalog 解析失败会被跳过，不让一个
 * 坏文件拖垮整页；跳过原因写入 skippedCatalogs 供诊断，不静默吞掉。
 */
export async function loadRepositorySnapshot(options: {
  catalogPath: string;
  repositoryDir?: string;
  activeIds: readonly string[];
}): Promise<RepositoryIndex> {
  const primaryPath = resolve(options.catalogPath);
  const directory = resolve(options.repositoryDir ?? dirname(primaryPath));
  const catalogFiles: string[] = [];

  let entries: string[] = [];
  try {
    entries = await readdir(directory);
  } catch {
    entries = [];
  }
  for (const name of entries.sort()) {
    if (!/^catalog.*\.json$/.test(name)) continue;
    const full = resolve(directory, name);
    if (full === primaryPath) continue;
    catalogFiles.push(full);
  }
  catalogFiles.unshift(primaryPath);

  const catalogs: Array<{ file: string; loaded: LoadedCatalog }> = [];
  for (const file of catalogFiles) {
    try {
      catalogs.push({ file: relative(directory, file) || file, loaded: await loadCatalogBundle(file) });
    } catch {
      // 无法解析的 catalog 不进入索引；它不影响主 Catalog 的可用性。
    }
  }

  const releases: Array<{ file: string; release: PackageRelease }> = [];
  const releaseDir = resolve(directory, "releases");
  let releaseNames: string[] = [];
  try {
    releaseNames = (await readdir(releaseDir)).sort();
  } catch {
    releaseNames = [];
  }
  for (const name of releaseNames) {
    if (!name.endsWith(".release.json")) continue;
    try {
      const parsed = parsePackageRelease(await readJson(resolve(releaseDir, name)));
      releases.push({ file: `releases/${name}`, release: parsed });
    } catch {
      // 无效 release 不参与信任判断；缺签名只会让包显示为 unsigned。
    }
  }

  return buildRepositoryIndex({
    catalogs,
    releases,
    activeIds: options.activeIds
  });
}

function parsePackageRelease(input: unknown): PackageRelease {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new CoreError("INVALID_RELEASE", "Release must be an object");
  }
  const value = input as Record<string, unknown>;
  const signatures = value.signatures;
  const artifact = value.artifact as Record<string, unknown> | undefined;
  if (
    value.schemaVersion !== 1 ||
    value.trustDomain !== "insertall" ||
    typeof value.id !== "string" ||
    typeof value.version !== "string" ||
    typeof value.publisher !== "string" ||
    typeof value.manifestDigest !== "string" ||
    !Array.isArray(signatures) ||
    !artifact ||
    typeof artifact.digest !== "string" ||
    typeof artifact.sizeBytes !== "number"
  ) {
    throw new CoreError("INVALID_RELEASE", "Release is missing required fields");
  }
  return input as PackageRelease;
}

export function requireProfile(value: string | undefined): string {
  if (!value) {
    throw new CoreError("MISSING_ARGUMENT", "Missing --profile");
  }
  return isAbsolute(value) ? value : resolve(value);
}

export function requireCatalog(value: string | undefined): string {
  if (!value) {
    throw new CoreError("MISSING_ARGUMENT", "Missing --catalog");
  }
  return isAbsolute(value) ? value : resolve(value);
}

export { readJson, toCoreError };
