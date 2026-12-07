/**
 * 文件名: plugin-library.ts
 * 描述: 本机插件库。把"用户导入的声明式插件包"作为一个可增量合并的集合管理在安装根下。
 *
 * 为什么需要这一层：
 * ProfileInstaller.apply() 的一次调用就是"用一个完整 Lockfile 覆盖当前 Generation"。
 * 如果每次导入都只构造"包含单个包"的 Lockfile，那么装第二个插件会把第一个顶掉。
 * 所以导入必须先读当前 Generation 的 Lockfile，把已有包重新收集回来，和新包合并，
 * 再整体提交成新一代。
 *
 * 信任模型（这是本模块的核心约束，不得放松）：
 * 1. 没有对应公钥的包一律拒绝，绝不静默信任。公钥来自导入方提供的 truststore；
 *    界面的职责是把 publisher / keyId / 指纹显示给用户确认。
 * 2. 多个发布者的公钥合并进同一个 TrustStore；策略取更严格的一方。
 * 3. 撤销列表全部加载并参与 checkRelease；但库模式不把"列表新鲜度"作为安装阻断条件
 *    （不同发布者的 listId 都是 "main"，无法在单一 policy 里共存）。这是一处明确的
 *    安全降级，理由与影响写在 docs/PLUGIN_LIBRARY.md。
 */

import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseJsonStrict } from "../../../packages/common/src/canonical-json.js";
import { CoreError } from "../../../packages/common/src/errors.js";
import { sha256Bytes, sha256Json } from "../../../packages/common/src/digest.js";
import { compareVersions } from "../../../packages/common/src/semver.js";
import {
  evaluatePackageTrust,
  parseTrustStore,
  trustLevelRank,
  validateTrustStore
} from "../../../packages/security/src/trust-store.js";
import {
  RevocationStore,
  parseRevocationList
} from "../../../packages/security/src/revocation-store.js";
import {
  validatePackageRelease
} from "../../../packages/security/src/schemas.js";
import { verifyPackageArtifact } from "../../../packages/security/src/package-verifier.js";
import {
  runtimeModeForManifest as runtimeModeFor,
  validateManifest
} from "../../../packages/spec/src/validate.js";
import { ContentStore } from "../../../packages/install/src/content-store.js";
import { GenerationStore } from "../../../packages/install/src/generation-store.js";
import { ProfileInstaller, type InstalledGenerationView } from "../../../packages/install/src/installer.js";
import {
  TransactionJournalStore,
  isTerminalState
} from "../../../packages/install/src/transaction-journal.js";
import { PermissionBroker, PluginKernel } from "../../../packages/core/src/index.js";
import { createDeclarativeRuntimeAdapter } from "../../../packages/declarative/src/runtime.js";
import type {
  LockedPackageV2,
  LockfileV2,
  Manifest,
  PackageRelease,
  PermissionRequest,
  RevocationList,
  RuntimeMode,
  TrustStore
} from "../../../packages/spec/src/types.js";
import { createDeclarativeInstallAssembler } from "./declarative-install.js";
import { activateBuiltinPlugins, installBasePackages } from "./base-packages.js";
import { findContractsDirectory } from "./plugin-kit/test.js";
import {
  ensureWorkspaceLayout,
  syncPluginViews,
  type PluginViewInput
} from "./workspace-layout.js";

export interface LibraryEntry {
  id: string;
  version: string;
  displayName: string;
  description: string;
  publisher: string;
  tools: string[];
  /** 该插件声明的权限，界面与 `plugins/<id>/INFO.txt` 都用它。 */
  permissions: PermissionRequest[];
  digest: string;
  /** 该包由哪把密钥签名；用于界面显示"来自谁"。 */
  keyId: string | null;
  /** CAS 内容缺失时为 false，界面据此提示需要重新导入。 */
  intact: boolean;
}

export interface LibraryState {
  rootDirectory: string;
  generationId: string | null;
  installed: LibraryEntry[];
  /** 派生视图（plugins/ 目录）写失败时不阻断安装，但要让人看到。 */
  viewFailures?: string[];
}

export interface PackageFiles {
  artifactBytes?: Buffer;
  releaseBytes?: Buffer;
  trustStoreBytes?: Buffer;
  revocationBytes?: readonly Buffer[];
}

export interface PreflightResult {
  id: string;
  version: string;
  displayName: string;
  description: string;
  publisher: string;
  kind: string;
  tools: string[];
  /**
   * 这个包在 Manifest 里声明的权限，导入前必须让用户看到。
   *
   * 为什么放在预检里而不是安装后再查：用户点"安装"就是在做一次信任决定，
   * 决定依据是"它能碰什么"。仓库页（repository.html）早就有权限表，
   * 本地导入这条路之前只有大小和工具数量，等于让用户盲签。
   * 形状与仓库页保持一致（action / resource / reason），两边可以直接对照。
   */
  permissions: PermissionRequest[];
  digest: string;
  sizeBytes: number;
  keyId: string;
  trustLevel: string;
  /** 该密钥是否已在库中；false 表示这次导入会新增一份信任。 */
  keyKnown: boolean;
  /** 库中已有的同 id 插件版本，导入会覆盖它。 */
  replaces: string | null;
  warnings: string[];
}

export interface ImportResult {
  status: string;
  generationId: string;
  id: string;
  version: string;
  replacedVersion: string | null;
  installed: LibraryEntry[];
  /** 派生视图写失败时的提示；安装本身已成功。 */
  viewFailures?: string[];
}

const CORE_API = "1.0";
const PROFILE_NAME = "local-library";

function paths(root: string): {
  trustStore: string;
  revocations: string;
  releases: string;
} {
  const base = join(root, ".mema", "trust");
  return {
    trustStore: join(base, "truststore.json"),
    revocations: join(base, "revocations"),
    releases: join(base, "releases")
  };
}

/** 安装与已安装宿主共用的本地授权状态文件。 */
export function permissionStatePath(rootDirectory: string): string {
  return join(resolve(rootDirectory), ".mema", "permissions.json");
}

function releasePathFor(directory: string, id: string, version: string): string {
  return join(directory, `${id}@${version}.json`);
}

function digestHex(digest: string): string {
  return digest.slice("sha256:".length);
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function readTextIfExists(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return undefined;
  }
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  const temporary = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(temporary, path);
}

/**
 * 合并两份 TrustStore。
 * 策略字段取更严格的一方：这是唯一不会因为"多导入一个插件"而降低既有安全性的方向。
 *
 * 撤销列表策略按 `(listId, issuerKeyId)` 合并，同名不同签发者互不争抢；
 * 同一主体的 maxAgeMs 与 offlineLeaseMs 都取更严格的一方。
 */
export function mergeTrustStores(
  existing: TrustStore,
  incoming: TrustStore
): { trustStore: TrustStore; droppedLists: string[] } {
  const keys = new Map(existing.keys.map((key) => [key.keyId, key]));
  for (const key of incoming.keys) {
    const current = keys.get(key.keyId);
    if (current && current.publicKey !== key.publicKey) {
      throw new CoreError("TRUST_KEY_CONFLICT", `Same keyId with different public key: ${key.keyId}`, {
        keyId: key.keyId
      });
    }
    if (!current) keys.set(key.keyId, key);
  }

  const minimumVersions: Record<string, string> = { ...existing.policy.minimumVersions };
  for (const [id, version] of Object.entries(incoming.policy.minimumVersions)) {
    const current = minimumVersions[id];
    if (!current) {
      minimumVersions[id] = version;
      continue;
    }
    if (current !== version) {
      // 取更高版本：更高的最低版本约束更严格，不会放宽任何一方的要求。
      minimumVersions[id] = compareVersions(version, current) > 0 ? version : current;
    }
  }

  const revocationLists = existing.policy.revocationLists.map((item) => ({ ...item }));
  const droppedLists: string[] = [];
  for (const item of incoming.policy.revocationLists) {
    const existingEntry = revocationLists.find(
      (candidate) =>
        candidate.listId === item.listId && candidate.issuerKeyId === item.issuerKeyId
    );
    if (!existingEntry) {
      revocationLists.push({ ...item });
      continue;
    }
    existingEntry.maxAgeMs = Math.min(existingEntry.maxAgeMs, item.maxAgeMs);
    existingEntry.offlineLeaseMs = Math.min(existingEntry.offlineLeaseMs, item.offlineLeaseMs);
  }

  const stricterTrust =
    trustLevelRank(incoming.policy.defaultMinimumTrust) >
    trustLevelRank(existing.policy.defaultMinimumTrust)
      ? incoming.policy.defaultMinimumTrust
      : existing.policy.defaultMinimumTrust;

  const trustStore = validateTrustStore({
    schemaVersion: 1,
    keys: [...keys.values()],
    policy: {
      defaultMinimumTrust: stricterTrust,
      hostPackages: [...new Set([...existing.policy.hostPackages, ...incoming.policy.hostPackages])].sort(),
      nativePackages: [
        ...new Set([...existing.policy.nativePackages, ...incoming.policy.nativePackages])
      ].sort(),
      minimumVersions,
      requireHardenedOsForThirdParty:
        existing.policy.requireHardenedOsForThirdParty ||
        incoming.policy.requireHardenedOsForThirdParty,
      allowLegacyLocal: existing.policy.allowLegacyLocal && incoming.policy.allowLegacyLocal,
      revocationLists
    }
  });
  return { trustStore, droppedLists };
}

export class PluginLibrary {
  private readonly rootDirectory: string;
  private readonly contractsDirectory: string;

  constructor(options: { rootDirectory: string; contractsDirectory?: string }) {
    this.rootDirectory = resolve(options.rootDirectory);
    this.contractsDirectory = findContractsDirectory(options.contractsDirectory);
  }

  get root(): string {
    return this.rootDirectory;
  }

  /** 已安装插件列表。数据来自 CURRENT Generation，不是界面自己维护的清单。 */
  async state(): Promise<LibraryState> {
    const generations = new GenerationStore(this.rootDirectory);
    const current = await generations.getCurrent().catch(() => null);
    if (!current) {
      return { rootDirectory: this.rootDirectory, generationId: null, installed: [] };
    }
    const lockfile = await generations.readLockfile(current.generationId);
    const contents = new ContentStore({ rootDirectory: join(this.rootDirectory, "packages") });
    const installed: LibraryEntry[] = [];
    for (const locked of lockfile.packages) {
      const signature = locked.signatures[0];
      let manifest: Manifest | undefined;
      let intact = true;
      try {
        const directory = await contents.getContentsPath(locked.artifact.digest);
        manifest = validateManifest(
          JSON.parse(await readFile(join(directory, "manifest.json"), "utf8")) as unknown
        );
      } catch {
        intact = false;
      }
      installed.push({
        id: locked.id,
        version: locked.version,
        displayName: manifest?.displayName ?? locked.id,
        description: manifest?.description ?? "",
        publisher: locked.publisher,
        tools: (manifest?.provides?.tools ?? []).map((tool) => tool.id),
        permissions: manifest?.permissions ?? [],
        digest: locked.artifact.digest,
        keyId: signature?.keyId ?? null,
        intact
      });
    }
    return {
      rootDirectory: this.rootDirectory,
      generationId: current.generationId,
      installed: installed.sort((left, right) => left.id.localeCompare(right.id))
    };
  }

  async verifiedCurrentGeneration(): Promise<InstalledGenerationView> {
    const generations = new GenerationStore(this.rootDirectory);
    const current = await generations.getCurrent();
    if (!current) {
      throw new CoreError("INSTALLATION_NOT_FOUND", "No installed generation is selected");
    }
    const generation = await generations.readGeneration(current.generationId);
    const lockfile = await generations.readLockfile(current.generationId);
    const lockfileDigest = sha256Json(lockfile);
    if (
      generation.generationId !== current.generationId ||
      current.snapshotHash !== generation.snapshotHash ||
      current.lockfileDigest !== generation.lockfileDigest ||
      generation.lockfileDigest !== lockfileDigest ||
      lockfile.snapshotHash !== generation.snapshotHash
    ) {
      throw new CoreError("GENERATION_CONFLICT", "CURRENT, generation and lockfile do not match", {
        generationId: current.generationId
      });
    }

    const expectedRefs = lockfile.packages
      .map((item) => ({
        id: item.id,
        version: item.version,
        artifactDigest: item.artifact.digest
      }))
      .sort((left, right) => left.id.localeCompare(right.id));
    const actualRefs = [...generation.packages].sort((left, right) =>
      left.id.localeCompare(right.id)
    );
    if (sha256Json(expectedRefs) !== sha256Json(actualRefs)) {
      throw new CoreError("GENERATION_CONFLICT", "Generation package references do not match lockfile");
    }

    const journals = await new TransactionJournalStore(this.rootDirectory).list();
    if (journals.some((journal) => !isTerminalState(journal.state))) {
      throw new CoreError(
        "INSTALL_RECOVERY_REQUIRED",
        "An unfinished installation transaction must be recovered before activation"
      );
    }
    const journal = journals
      .filter((item) => item.targetGeneration === current.generationId)
      .sort((left, right) => left.updatedAt.localeCompare(right.updatedAt))
      .at(-1);
    if (!journal || journal.state !== "active" || journal.lockfileDigest !== lockfileDigest) {
      throw new CoreError(
        "GENERATION_NOT_ACTIVE",
        `Generation ${current.generationId} has no matching active transaction`
      );
    }
    const activation = await generations.readActivation(current.generationId);
    if (
      activation.generationId !== current.generationId ||
      activation.lockfileDigest !== lockfileDigest ||
      activation.snapshotHash !== lockfile.snapshotHash ||
      activation.trustPolicyDigest !== lockfile.trustPolicyDigest ||
      activation.attemptId !== journal.activationAttemptId ||
      sha256Json(activation.revocationSnapshots) !== sha256Json(lockfile.revocationSnapshots)
    ) {
      throw new CoreError(
        "ACTIVATION_RECORD_MISMATCH",
        "Activation record does not match the active generation"
      );
    }

    const { trustStore, revocations } = await this.loadTrust();
    if (sha256Json(trustStore.policy) !== lockfile.trustPolicyDigest) {
      throw new CoreError("TRUST_POLICY_CHANGED", "Current trust policy differs from activation");
    }
    revocations.assertReadyForActivation(trustStore);

    const contents = new ContentStore({ rootDirectory: join(this.rootDirectory, "packages") });
    const verifiedRoot = join(this.rootDirectory, ".mema", "verified-current");
    await rm(verifiedRoot, { recursive: true, force: true });
    await mkdir(verifiedRoot, { recursive: true, mode: 0o700 });
    const packages = [];
    for (const locked of lockfile.packages) {
      const releaseText = await readTextIfExists(
        releasePathFor(paths(this.rootDirectory).releases, locked.id, locked.version)
      );
      if (!releaseText) {
        throw new CoreError(
          "LIBRARY_ENTRY_INCOMPLETE",
          `Installed package is missing its original release: ${locked.id}@${locked.version}`
        );
      }
      const release = validatePackageRelease(parseJsonStrict(releaseText));
      if (
        release.id !== locked.id ||
        release.version !== locked.version ||
        release.kind !== locked.kind ||
        release.publisher !== locked.publisher ||
        release.artifact.digest !== locked.artifact.digest ||
        release.manifestDigest !== locked.manifestDigest
      ) {
        throw new CoreError("PACKAGE_LOCK_MISMATCH", "Stored release does not match lockfile", {
          packageId: locked.id
        });
      }
      const artifactBytes = await readFile(await contents.getPackagePath(locked.artifact.digest));
      const destinationDirectory = join(verifiedRoot, digestHex(locked.artifact.digest));
      const verified = await verifyPackageArtifact({
        release,
        artifactBytes,
        trustStore,
        revocations,
        destinationDirectory
      });
      packages.push({
        id: locked.id,
        version: locked.version,
        artifactDigest: locked.artifact.digest,
        manifest: verified.manifest,
        contentsDirectory: destinationDirectory
      });
    }
    const byId = new Map(packages.map((item) => [item.id, item]));
    return {
      generationId: current.generationId,
      packages,
      getPackage: (id) => byId.get(id)
    };
  }

  /**
   * 只读预检：验签、读清单、判断密钥是否已知、是否覆盖已有版本。
   * 不写任何文件，界面可以安全地在用户点"安装"之前调用。
   */
  async inspect(files: PackageFiles): Promise<PreflightResult> {
    const prepared = await this.prepare(files);
    try {
      return prepared.preflight;
    } finally {
      await rm(prepared.stage, { recursive: true, force: true });
    }
  }

  /** 真正导入：验签 → 与库中已有包合并 → 提交新一代 Generation。 */
  async import(files: PackageFiles): Promise<ImportResult> {
    // 先建好用户可见的目录：即使这次安装失败，inbox/ 与说明也该在。
    await ensureWorkspaceLayout(this.rootDirectory);
    const prepared = await this.prepare(files);
    try {
      const { release, manifest, artifactBytes, trustStore, revocations, lists } = prepared;

      const existing = await this.currentEntries();
      const replaceIndex = existing.findIndex((item) => item.release.id === release.id);
      const previous = replaceIndex >= 0 ? existing[replaceIndex] : undefined;
      const replacedVersion = previous ? previous.release.version : null;

      // 内容字节完全相同就是空操作：不新建事务，也不重复扩大信任面。
      if (previous && previous.release.artifact.digest === release.artifact.digest) {
        const state = await this.state();
        const viewFailures = await this.rebuildViews();
        return {
          status: "active",
          generationId: state.generationId ?? "",
          id: release.id,
          version: release.version,
          replacedVersion,
          installed: state.installed,
          viewFailures
        };
      }

      if (replaceIndex >= 0) existing.splice(replaceIndex, 1);
      const incoming: LibraryInput = { release, manifest, artifactBytes };
      const all = [...existing, incoming];

      const result = await this.commit(all, trustStore, revocations, {
        grantPackage: { packageId: release.id, sourceDigest: release.artifact.digest }
      });

      // 只有事务成功后才扩大持久化的信任面与释放文件集合。
      await this.persistTrust(trustStore, lists);
      await mkdir(paths(this.rootDirectory).releases, { recursive: true });
      await writeJsonAtomic(
        releasePathFor(paths(this.rootDirectory).releases, release.id, release.version),
        release
      );
      if (previous && previous.release.version !== release.version) {
        await rm(
          releasePathFor(
            paths(this.rootDirectory).releases,
            previous.release.id,
            previous.release.version
          ),
          { force: true }
        ).catch(() => undefined);
      }

      const state = await this.state();
      const viewFailures = await this.rebuildViews();
      return {
        status: result.status,
        generationId: result.generationId,
        id: release.id,
        version: release.version,
        replacedVersion,
        installed: state.installed,
        viewFailures
      };
    } finally {
      await rm(prepared.stage, { recursive: true, force: true });
    }
  }

  /**
   * 读本机已保存的信任库与撤销列表。
   *
   * 用途：用户拿到的包可能只带 `.iapkg` + `.release.json`（发布者没附 truststore），
   * 但本机早就信任过这个发布者。这时应当复用本机信任面，而不是逼用户再要一份 truststore。
   * 返回 `null` 表示本机从未导入过任何包（没有信任面可用）。
   */
  async readStoredTrust(): Promise<{
    trustStoreBytes: Buffer;
    revocationBytes: Buffer[];
  } | null> {
    const locations = paths(this.rootDirectory);
    let trustStoreBytes: Buffer;
    try {
      trustStoreBytes = await readFile(locations.trustStore);
    } catch {
      return null;
    }

    const revocationBytes: Buffer[] = [];
    const names = await readdir(locations.revocations).catch(() => [] as string[]);
    for (const name of names.sort()) {
      if (!name.endsWith(".json")) continue;
      try {
        revocationBytes.push(await readFile(join(locations.revocations, name)));
      } catch {
        // 单个列表读失败不影响其余；缺列表只会让"是否已撤销"判断更保守。
      }
    }
    return { trustStoreBytes, revocationBytes };
  }

  /** 移除一个插件：重新提交少一个包的 Generation，并清理不再被引用的 CAS 内容。 */
  async remove(id: string): Promise<LibraryState> {
    const existing = await this.currentEntries();
    const remaining = existing.filter((item) => item.release.id !== id);
    if (remaining.length === existing.length) {
      throw new CoreError("LIBRARY_PLUGIN_NOT_FOUND", `Plugin not installed: ${id}`, { id });
    }
    // 删到 0 个是合法状态："装了 MEMA，没装插件"。
    // Lockfile schema 允许 packages 为空，装配器对空集合也是空操作；
    // 之前拦着不删只会逼用户去手改安装根。
    const { trustStore, revocations } = await this.loadTrust();
    await this.commit(remaining, trustStore, revocations, { revokePackageId: id });
    await this.pruneReleases(remaining);
    await this.pruneContent(remaining);

    const state = await this.state();
    const viewFailures = await this.rebuildViews();
    return { ...state, viewFailures };
  }

  // ---------------------------------------------------------------- 内部实现

  /**
   * 把一整套包提交成新 Generation。
   *
   * 幂等键必须包含基线代：只按"包集合"做键会撞上历史事务，ProfileInstaller 会认为
   * 请求已完成而直接返回旧代，CURRENT 却不会切换（删插件时表现为"删了还在"）。
   */
  private async commit(
    entries: readonly LibraryInput[],
    trustStore: TrustStore,
    revocations: RevocationStore,
    options: {
      grantPackage?: { packageId: string; sourceDigest: string };
      revokePackageId?: string;
    } = {}
  ): Promise<{ status: string; generationId: string }> {
    const generations = new GenerationStore(this.rootDirectory);
    const base = await generations.getCurrent().catch(() => null);
    const lockfile = this.buildLockfile(entries, trustStore, revocations, base?.generationId ?? null);

    const setSignature = sha256Json(
      entries
        .map((item) => `${item.release.id}@${item.release.version}#${item.release.artifact.digest}`)
        .sort((left, right) => left.localeCompare(right))
    ).slice("sha256:".length, 24);
    const idempotencyKey = `library-${(base?.generationId ?? "fresh").slice(0, 24)}-${setSignature}`;

    const permissions = new PermissionBroker({
      stateFile: permissionStatePath(this.rootDirectory)
    });
    const kernel = new PluginKernel({
      declarativeRuntime: createDeclarativeRuntimeAdapter(),
      permissions
    });
    const baseManifests = await installBasePackages(kernel, this.contractsDirectory);
    await activateBuiltinPlugins(kernel, baseManifests);

    const installer = new ProfileInstaller({
      rootDirectory: this.rootDirectory,
      trustStore,
      revocations,
      lockfile,
      packages: entries.map((item) => ({
        release: item.release,
        manifest: item.manifest,
        artifactBytes: item.artifactBytes
      })),
      expectedBaseGeneration: base?.generationId ?? null,
      canRollbackToGeneration: async (generationId) =>
        base !== null && generationId === base.generationId,
      stopGeneration: async () => {
        for (const item of [...kernel.listPackages()].reverse()) {
          if (item.state === "active") await kernel.deactivate(item.id);
        }
      },
      runtimeAssembler: createDeclarativeInstallAssembler({
        kernel,
        autoGrant: false,
        grantPackage: options.grantPackage
      })
    });

    const permissionSnapshot = permissions.createSnapshot();
    let result;
    try {
      result = await installer.apply(idempotencyKey);
      if (result.status !== "active") {
        throw new CoreError(
          "PLUGIN_ACTIVATION_FAILED",
          `Candidate generation did not become active: ${result.status}`,
          { generationId: result.generationId, status: result.status }
        );
      }
    } catch (error) {
      permissions.restoreSnapshot(permissionSnapshot);
      throw error;
    }

    // 卸载只有在新 Generation 已激活后才撤销旧包授权。
    if (options.revokePackageId) {
      permissions.revokeGrants({ subjectId: options.revokePackageId });
    }
    return { status: result.status, generationId: result.generationId };
  }

  private async prepare(files: PackageFiles): Promise<{
    preflight: PreflightResult;
    release: PackageRelease;
    manifest: Manifest;
    artifactBytes: Buffer;
    trustStore: TrustStore;
    revocations: RevocationStore;
    lists: RevocationList[];
    stage: string;
  }> {
    if (!files.artifactBytes || files.artifactBytes.length === 0) {
      throw new CoreError("MISSING_ARGUMENT", "缺少插件包文件（.iapkg）");
    }
    if (!files.releaseBytes) {
      throw new CoreError("MISSING_ARGUMENT", "缺少签名文件（.release.json）");
    }
    if (!files.trustStoreBytes) {
      throw new CoreError(
        "MISSING_ARGUMENT",
        "缺少信任库文件（truststore.json）。没有公钥就无法验签，本机不会安装未经校验的包。"
      );
    }

    const release = validatePackageRelease(parseJsonStrict(files.releaseBytes.toString("utf8")));
    const actualDigest = sha256Bytes(files.artifactBytes);
    if (actualDigest !== release.artifact.digest) {
      throw new CoreError("PACKAGE_DIGEST_MISMATCH", "插件包内容与签名中的摘要不一致", {
        expected: release.artifact.digest,
        actual: actualDigest
      });
    }
    if (files.artifactBytes.length !== release.artifact.sizeBytes) {
      throw new CoreError("PACKAGE_DIGEST_MISMATCH", "插件包大小与签名记录不一致", {
        expected: release.artifact.sizeBytes,
        actual: files.artifactBytes.length
      });
    }

    const incomingTrust = parseTrustStore(files.trustStoreBytes.toString("utf8"));
    const { trustStore, revocations, lists, droppedLists } = await this.mergeTrust(
      incomingTrust,
      files.revocationBytes ?? []
    );

    const signature = release.signatures[0];
    if (!signature) {
      throw new CoreError("SIGNATURE_MISSING", "发布文件没有任何签名", { packageId: release.id });
    }
    const keyKnown = (await this.loadTrust()).trustStore.keys.some(
      (key) => key.keyId === signature.keyId
    );
    if (!trustStore.keys.some((key) => key.keyId === signature.keyId)) {
      throw new CoreError(
        "TRUST_KEY_UNKNOWN",
        "签名密钥不在信任库中，无法校验该包",
        { keyId: signature.keyId, packageId: release.id }
      );
    }

    const stage = await mkdtemp(join(tmpdir(), "mema-library-"));
    try {
      const verified = await verifyPackageArtifact({
        release,
        artifactBytes: files.artifactBytes,
        trustStore,
        revocations,
        destinationDirectory: stage
      });

      const existing = await this.state();
      const replaces = existing.installed.find((item) => item.id === release.id)?.version ?? null;

      const warnings: string[] = [];
      if (manifestRequiresOtherPlugins(verified.manifest)) {
        warnings.push(
          "该插件声明依赖其他插件，若本机未安装对应插件，激活会因 DEPENDENCY_MISSING 失败。"
        );
      }
      if (!keyKnown) {
        warnings.push("这是本机第一次信任该发布者，导入后其签名密钥会加入本机信任库。");
      }
      if (droppedLists.length > 0) {
        warnings.push(
          `该发布者的撤销列表（${droppedLists.join("、")}）与本机已有的同名列表冲突，` +
            "本次不加载它。签名校验不受影响。"
        );
      }

      return {
        preflight: {
          id: release.id,
          version: release.version,
          displayName: verified.manifest.displayName ?? release.id,
          description: verified.manifest.description ?? "",
          publisher: release.publisher,
          kind: release.kind,
          tools: (verified.manifest.provides?.tools ?? []).map((tool) => tool.id),
          permissions: collectPermissions(verified.manifest),
          digest: release.artifact.digest,
          sizeBytes: release.artifact.sizeBytes,
          keyId: signature.keyId,
          trustLevel: incomingTrust.policy.defaultMinimumTrust,
          keyKnown,
          replaces,
          warnings
        },
        release,
        manifest: verified.manifest,
        artifactBytes: files.artifactBytes,
        trustStore,
        revocations,
        lists,
        stage
      };
    } catch (error) {
      // 预检失败时调用方拿不到 stage，只能在这里收尾，否则每次失败都留一个临时目录。
      await rm(stage, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }

  private async loadTrust(): Promise<{
    trustStore: TrustStore;
    revocations: RevocationStore;
    lists: RevocationList[];
  }> {
    const locations = paths(this.rootDirectory);
    const raw = await readTextIfExists(locations.trustStore);
    const trustStore = raw
      ? parseTrustStore(raw)
      : validateTrustStore({
          schemaVersion: 1,
          keys: [],
          policy: {
            defaultMinimumTrust: "publisher",
            hostPackages: [],
            nativePackages: [],
            minimumVersions: {},
            requireHardenedOsForThirdParty: false,
            allowLegacyLocal: true,
            revocationLists: []
          }
        });

    const lists: RevocationList[] = [];
    const byIdentity = new Map<string, RevocationList>();
    const names = await readdir(locations.revocations).catch(() => [] as string[]);
    for (const name of names.sort()) {
      if (!name.endsWith(".json")) continue;
      const text = await readTextIfExists(join(locations.revocations, name));
      if (!text) continue;
      const list = parseRevocationList(text);
      const identity = JSON.stringify([list.listId, list.issuerKeyId]);
      const previous = byIdentity.get(identity);
      if (!previous || list.sequence > previous.sequence) byIdentity.set(identity, list);
    }
    lists.push(...byIdentity.values());

    const revocations = new RevocationStore();
    for (const list of [...lists].sort(
      (left, right) =>
        left.sequence - right.sequence ||
        left.listId.localeCompare(right.listId) ||
        left.issuerKeyId.localeCompare(right.issuerKeyId)
    )) {
      revocations.applyList(list, trustStore);
    }
    return { trustStore, revocations, lists };
  }

  private async mergeTrust(
    incoming: TrustStore,
    revocationBytes: readonly Buffer[]
  ): Promise<{
    trustStore: TrustStore;
    revocations: RevocationStore;
    lists: RevocationList[];
    droppedLists: string[];
  }> {
    const current = await this.loadTrust();
    const merged = current.trustStore.keys.length
      ? mergeTrustStores(current.trustStore, incoming)
      : mergeTrustStores(incoming, current.trustStore);
    const trustStore = merged.trustStore;

    const incomingLists = revocationBytes.map((bytes) => parseRevocationList(bytes.toString("utf8")));
    const byId = new Map<string, RevocationList>();
    for (const list of [...current.lists, ...incomingLists]) {
      const identity = JSON.stringify([list.listId, list.issuerKeyId]);
      const previous = byId.get(identity);
      if (!previous || list.sequence > previous.sequence) byId.set(identity, list);
    }
    const lists = [...byId.values()].sort(
      (left, right) =>
        left.listId.localeCompare(right.listId) || left.issuerKeyId.localeCompare(right.issuerKeyId)
    );

    const permitted = new Set(
      trustStore.policy.revocationLists.map((item) => `${item.listId}|${item.issuerKeyId}`)
    );
    const revocations = new RevocationStore();
    for (const list of [...lists].sort((left, right) => left.sequence - right.sequence)) {
      if (!permitted.has(`${list.listId}|${list.issuerKeyId}`)) {
        throw new CoreError("REVOCATION_LIST_INVALID", "Revocation list is not permitted by policy", {
          listId: list.listId,
          issuerKeyId: list.issuerKeyId
        });
      }
      revocations.applyList(list, trustStore);
    }
    return { trustStore, revocations, lists, droppedLists: merged.droppedLists };
  }

  private async persistTrust(trustStore: TrustStore, lists: readonly RevocationList[]): Promise<void> {
    const locations = paths(this.rootDirectory);
    await writeJsonAtomic(locations.trustStore, trustStore);
    await mkdir(locations.revocations, { recursive: true });
    for (const list of lists) {
      const identityDigest = sha256Json([list.listId, list.issuerKeyId]).slice("sha256:".length);
      const name = `${encodeURIComponent(list.listId)}-${identityDigest}.json`;
      await writeJsonAtomic(join(locations.revocations, name), list);
    }
  }

  /** 从 CAS 里把已安装包还原成可再次提交的输入（原始字节 + 原始发布文件）。 */
  /**
   * 把当前代际重建成 `plugins/<id>/` 视图。
   *
   * 视图是派生的：读不到清单也不影响安装，只是这个插件的视图缺信息。
   * 这里重新读一遍 `manifest.json` 原文，是为了让用户看到的副本就是装进去的那份，
   * 而不是从 Lockfile 拼出来的摘要。
   */
  private async rebuildViews(): Promise<string[]> {
    let state: LibraryState;
    try {
      state = await this.state();
    } catch {
      return [];
    }
    const contents = new ContentStore({ rootDirectory: join(this.rootDirectory, "packages") });
    const views: PluginViewInput[] = [];
    for (const entry of state.installed) {
      let manifestSource: unknown;
      try {
        const directory = await contents.getContentsPath(entry.digest);
        manifestSource = JSON.parse(await readFile(join(directory, "manifest.json"), "utf8"));
      } catch {
        manifestSource = undefined;
      }
      views.push({ ...entry, manifestSource });
    }
    const result = await syncPluginViews(this.rootDirectory, views);
    return result.failed.map((item) => `${item.id}: ${item.message}`);
  }

  private async currentEntries(): Promise<LibraryInput[]> {
    const generations = new GenerationStore(this.rootDirectory);
    const current = await generations.getCurrent().catch(() => null);
    if (!current) return [];
    const lockfile = await generations.readLockfile(current.generationId);
    const contents = new ContentStore({ rootDirectory: join(this.rootDirectory, "packages") });
    const entries: LibraryInput[] = [];

    for (const locked of lockfile.packages) {
      const releaseText = await readTextIfExists(
        releasePathFor(paths(this.rootDirectory).releases, locked.id, locked.version)
      );
      if (!releaseText) {
        throw new CoreError(
          "LIBRARY_ENTRY_INCOMPLETE",
          `已安装插件缺少原始发布文件：${locked.id}@${locked.version}。` +
            "请重新导入该插件后再继续。",
          { packageId: locked.id, version: locked.version }
        );
      }
      const artifactBytes = await readFile(
        await contents.getPackagePath(locked.artifact.digest)
      );
      const directory = await contents.getContentsPath(locked.artifact.digest);
      const manifest = validateManifest(
        JSON.parse(await readFile(join(directory, "manifest.json"), "utf8")) as unknown
      );
      entries.push({
        release: validatePackageRelease(parseJsonStrict(releaseText)),
        manifest,
        artifactBytes
      });
    }
    return entries;
  }

  /**
   * 构造完整 Lockfile。
   *
   * snapshotHash 里带上基线代：代际身份由"从哪一代出发、装出哪一套包"共同决定。
   * 若只按包集合算，删掉一个插件后会撞上"曾经存在过的同集合代"，
   * GenerationStore 会因为 lockfile 内容不同而报 GENERATION_CONFLICT。
   */
  private buildLockfile(
    entries: readonly LibraryInput[],
    trustStore: TrustStore,
    revocations: RevocationStore,
    baseGeneration: string | null
  ): LockfileV2 {
    const profile = { name: PROFILE_NAME, coreApi: CORE_API };
    const profileDigest = sha256Json(profile);

    const locked: LockedPackageV2[] = entries.map((entry) => ({
      id: entry.release.id,
      version: entry.release.version,
      kind: entry.release.kind,
      publisher: entry.release.publisher,
      requestedBy: ["local:import"],
      artifact: {
        digest: entry.release.artifact.digest,
        sizeBytes: entry.release.artifact.sizeBytes
      },
      manifestDigest: entry.release.manifestDigest,
      signatures: structuredClone(entry.release.signatures),
      // acceptedBy 必须记录"谁以什么信任等级接受了这个包"；等级由当前策略重新评估，
      // 不能沿用旧 Lockfile 里的值，否则策略收紧后旧包会带着旧的宽松等级继续生效。
      acceptedBy: evaluatePackageTrust(entry.release, trustStore).acceptedBy,
      runtimeMode: runtimeModeFor(entry.manifest)
    }));

    const sorted = [...locked].sort((left, right) => left.id.localeCompare(right.id));
    const snapshotHash = sha256Json({
      lockfileVersion: 2,
      coreApi: CORE_API,
      profileDigest,
      baseGeneration,
      packages: sorted.map((item) => ({
        id: item.id,
        version: item.version,
        kind: item.kind,
        artifactDigest: item.artifact.digest,
        manifestDigest: item.manifestDigest,
        runtimeMode: item.runtimeMode
      }))
    });

    return {
      lockfileVersion: 2,
      coreApi: CORE_API,
      profile: PROFILE_NAME,
      profileDigest,
      packages: sorted,
      trustPolicyDigest: sha256Json(trustStore.policy),
      revocationSnapshots: revocations.getSnapshot().map((item) => ({
        listId: item.listId,
        issuerKeyId: item.issuerKeyId,
        sequence: item.sequence
      })),
      snapshotAlgorithm: "insertall-jcs-sha256-v1",
      snapshotHash
    };
  }

  private async pruneReleases(remaining: readonly LibraryInput[]): Promise<void> {
    const keep = new Set(remaining.map((item) => `${item.release.id}@${item.release.version}`));
    const directory = paths(this.rootDirectory).releases;
    const names = await readdir(directory).catch(() => [] as string[]);
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      if (keep.has(name.slice(0, -".json".length))) continue;
      await rm(join(directory, name), { force: true }).catch(() => undefined);
    }
  }

  /**
   * 清理不再被任何 Generation 引用的 CAS 内容。
   * 只删"没有任何 generation.json 引用"的摘要，因此任何仍可回滚的代际都保持完整。
   */
  private async pruneContent(remaining: readonly LibraryInput[]): Promise<void> {
    const referenced = new Set<string>();
    const generations = new GenerationStore(this.rootDirectory);
    for (const generationId of await generations.listGenerations()) {
      try {
        const record = await generations.readGeneration(generationId);
        for (const item of record.packages) referenced.add(digestHex(item.artifactDigest));
      } catch {
        // 读不出来的代际按"仍引用全部内容"处理：宁可少删，也不要破坏可回滚性。
        return;
      }
    }
    for (const entry of remaining) referenced.add(digestHex(entry.release.artifact.digest));

    const shaDirectory = join(this.rootDirectory, "packages", "sha256");
    const entries = await readdir(shaDirectory).catch(() => [] as string[]);
    for (const entry of entries) {
      if (referenced.has(entry)) continue;
      await rm(join(shaDirectory, entry), { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

interface LibraryInput {
  release: PackageRelease;
  manifest: Manifest;
  artifactBytes: Buffer;
}

/**
 * 把 Manifest 的权限声明整理成稳定的展示顺序。
 *
 * 同一对 (action, resource) 只留一条：多个工具声明同一条权限是常态，
 * 界面上重复出现会让用户以为权限更多。`reason` 取第一条非空的。
 */
function collectPermissions(manifest: Manifest): PermissionRequest[] {
  const byKey = new Map<string, PermissionRequest>();
  for (const permission of manifest.permissions ?? []) {
    const key = `${permission.action}\u0000${permission.resource}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, permission);
      continue;
    }
    if (!existing.reason && permission.reason) {
      byKey.set(key, { ...existing, reason: permission.reason });
    }
  }
  return [...byKey.values()].sort((left, right) => {
    const actionOrder = compareText(left.action, right.action);
    return actionOrder !== 0 ? actionOrder : compareText(left.resource, right.resource);
  });
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function manifestRequiresOtherPlugins(manifest: Manifest): boolean {
  const hostPrefixes = ["org.insertall.spec.", "org.insertall.runtime."];
  return (manifest.requires ?? []).some(
    (dependency) =>
      !hostPrefixes.some((prefix) => dependency.id.startsWith(prefix)) &&
      dependency.id !== manifest.id
  );
}
