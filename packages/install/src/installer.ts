import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { sha256Json, sha256Bytes } from "../../common/src/digest.js";
import { CoreError, toCoreError, type CoreDiagnostic } from "../../common/src/errors.js";
import type {
  ActivationRecord,
  LockfileV2,
  Manifest,
  PackageRelease,
  TransactionJournal
} from "../../spec/src/types.js";
import { validateLockfileV2 } from "../../security/src/schemas.js";
import type { RevocationStore } from "../../security/src/revocation-store.js";
import { verifyPackageArtifact } from "../../security/src/package-verifier.js";
import { validateTrustStore } from "../../security/src/trust-store.js";
import { ContentStore } from "./content-store.js";
import {
  GenerationStore,
  type GenerationRecord,
  type GenerationPackageRef
} from "./generation-store.js";
import { withInstallLock } from "./install-lock.js";
import {
  TransactionJournalStore,
  isTerminalState
} from "./transaction-journal.js";

export type FaultPoint =
  | "after-staged"
  | "after-verified"
  | "before-commit-journal"
  | "after-commit"
  | "after-activation-authorized"
  | "after-activating";

export interface InstallPackageInput {
  release: PackageRelease;
  manifest: Manifest;
  artifactBytes: Buffer;
}

/**
 * 已安装包的只读视图。
 * `contentsDirectory` 指向 CAS 解包目录；调用方只能读取其中的声明式文件，
 * 不得执行包内任意代码。声明式包的内容由归档验证器保证无 JS/WASM/原生文件。
 */
export interface InstalledPackageView {
  readonly id: string;
  readonly version: string;
  readonly artifactDigest: string;
  readonly manifest: Manifest;
  readonly contentsDirectory: string;
}

export interface InstalledGenerationView {
  readonly generationId: string;
  readonly packages: readonly InstalledPackageView[];
  getPackage(id: string): InstalledPackageView | undefined;
}

/**
 * 运行时装配端口（依赖倒置）。
 * 安装事务在写入激活记录后调用，用于把该 Generation 中的包装配到声明式 Runtime。
 * 实现方只允许读取 CAS 内容并调用受限解释器，不得执行声明式包内任意代码，
 * 也不改变 Native/Worker 的安全状态。
 */
export interface InstallationRuntimeAssembler {
  assemble(generation: InstalledGenerationView): Promise<void> | void;
}

export interface ProfileInstallerOptions {
  rootDirectory: string;
  trustStore: unknown;
  revocations: RevocationStore;
  lockfile: LockfileV2;
  packages: InstallPackageInput[];
  expectedBaseGeneration?: string | null;
  activationCallback?: (record: GenerationRecord) => void | Promise<void>;
  /** 在写入激活记录后装配该 Generation 的运行时；仅用于声明式 Runtime 等受限装配。 */
  runtimeAssembler?: InstallationRuntimeAssembler;
  canRollbackToGeneration?: (generationId: string) => Promise<boolean>;
  stopGeneration?: (generationId: string) => Promise<void>;
  faultInjector?: (point: FaultPoint, journal: TransactionJournal) => void | Promise<void>;
  idFactory?: () => string;
  now?: () => Date;
}

export interface InstallResult {
  status: "active" | "installed-inactive" | "rolled-back" | "quarantined";
  txId: string;
  generationId: string;
  state: string;
}

export interface RecoveryReport {
  status:
    | "clean"
    | "aborted"
    | "installed-inactive"
    | "rolled-back"
    | "quarantined"
    | "restart-current";
  txId?: string;
  generationId?: string;
}

function sameCurrent(
  current: Awaited<ReturnType<GenerationStore["getCurrent"]>>,
  baseGeneration: string | null
): boolean {
  return (current?.generationId ?? null) === baseGeneration;
}

function packageKey(id: string, version: string): string {
  return `${id}@${version}`;
}

export class ProfileInstaller {
  private readonly options: ProfileInstallerOptions;
  private readonly journals: TransactionJournalStore;
  private readonly generations: GenerationStore;
  private readonly content: ContentStore;
  private readonly idFactory: () => string;
  private readonly now: () => Date;

  constructor(options: ProfileInstallerOptions) {
    this.options = options;
    this.journals = new TransactionJournalStore(options.rootDirectory);
    this.generations = new GenerationStore(options.rootDirectory);
    this.content = new ContentStore({ rootDirectory: join(options.rootDirectory, "packages") });
    this.idFactory = options.idFactory ?? randomUUID;
    this.now = options.now ?? (() => new Date());
  }

  async apply(idempotencyKey: string): Promise<InstallResult> {
    return withInstallLock(this.options.rootDirectory, async () => {
      const lockfile = validateLockfileV2(this.options.lockfile);
      const lockfileDigest = sha256Json(lockfile);
      const trustStore = validateTrustStore(this.options.trustStore);
      this.options.revocations.assertReadyForActivation(trustStore);
      this.assertInputMatchesLockfile(lockfile);

      const requestDigest = sha256Json({
        profile: lockfile.profile,
        snapshotHash: lockfile.snapshotHash,
        packages: this.options.packages
          .map((item) => ({
            id: item.release.id,
            version: item.release.version,
            digest: item.release.artifact.digest,
            manifestDigest: item.release.manifestDigest
          }))
          .sort((left, right) => left.id.localeCompare(right.id))
      });
      const targetGeneration = `gen-${requestDigest.slice("sha256:".length, 15)}`;
      const base = await this.generations.getCurrent();
      const existing = await this.journals.findByIdempotencyKey(idempotencyKey);
      if (existing) {
        if (
          existing.requestDigest !== requestDigest ||
          existing.lockfileDigest !== lockfileDigest
        ) {
          throw new CoreError(
            "IDEMPOTENCY_KEY_REUSED",
            "Idempotency key was used for a different request or trust snapshot",
            { idempotencyKey }
          );
        }
        if (existing.state === "active") {
          if (base?.generationId !== existing.targetGeneration) {
            throw new CoreError(
              "INSTALL_TXN_STATE_INVALID",
              "The completed transaction is not the current generation",
              { txId: existing.txId, targetGeneration: existing.targetGeneration }
            );
          }
          return {
            status: "active",
            txId: existing.txId,
            generationId: existing.targetGeneration,
            state: existing.state
          };
        }
        if (isTerminalState(existing.state)) {
          throw new CoreError(
            "INSTALL_TXN_TERMINAL",
            `Transaction ${existing.txId} ended in ${existing.state}`,
            { txId: existing.txId, state: existing.state }
          );
        }
        throw new CoreError(
          "INSTALL_TXN_RESUME_REQUIRED",
          `Transaction ${existing.txId} requires recovery before retry`,
          { txId: existing.txId, state: existing.state }
        );
      }
      if (
        Object.hasOwn(this.options, "expectedBaseGeneration") &&
        (base?.generationId ?? null) !== this.options.expectedBaseGeneration
      ) {
        throw new CoreError(
          "INSTALL_BASE_GENERATION_CHANGED",
          "The package set was built from a stale base generation; rebuild and retry",
          {
            expected: this.options.expectedBaseGeneration,
            actual: base?.generationId ?? null
          }
        );
      }

      const txId = this.idFactory();
      let journal = await this.journals.create({
        txId,
        idempotencyKey,
        requestDigest,
        operation: base ? "upgrade" : "install",
        baseGeneration: base?.generationId ?? null,
        targetGeneration,
        expectedBaseSnapshotHash: base?.snapshotHash ?? null,
        lockfileDigest,
        artifactDigests: lockfile.packages.map((item) => item.artifact.digest),
        revocationEpoch: this.options.revocations.getRevocationEpoch(),
        now: this.now()
      });

      const transactionRoot = join(this.options.rootDirectory, "transactions", txId);
      const incomingDirectory = join(transactionRoot, "incoming");
      const extractedRoot = join(transactionRoot, "extracted");

      try {
        await mkdir(incomingDirectory, { recursive: true });
        for (const item of this.options.packages) {
          const digest = item.release.artifact.digest;
          if (sha256Bytes(item.artifactBytes) !== digest) {
            throw new CoreError(
              "PACKAGE_DIGEST_MISMATCH",
              "Staged artifact does not match release digest",
              { packageId: item.release.id }
            );
          }
          await import("./atomic-file.js").then(({ writeFileAtomic }) =>
            writeFileAtomic(
              join(incomingDirectory, `${digest.slice("sha256:".length)}.iapkg`),
              item.artifactBytes
            )
          );
        }
        journal = await this.journals.write(txId, "staged");
        await this.fault("after-staged", journal);

        const refs: GenerationPackageRef[] = [];
        const manifestById = new Map<string, Manifest>();
        for (const item of this.options.packages) {
          const extractionDirectory = join(
            extractedRoot,
            item.release.id.replace(/[^a-z0-9.-]/gi, "_")
          );
          const verified = await verifyPackageArtifact({
            release: item.release,
            artifactBytes: item.artifactBytes,
            trustStore,
            revocations: this.options.revocations,
            destinationDirectory: extractionDirectory
          });
          const locked = lockfile.packages.find(
            (candidate) => candidate.id === item.release.id
          );
          if (
            !locked ||
            locked.version !== item.release.version ||
            locked.artifact.digest !== verified.artifactDigest ||
            locked.manifestDigest !== verified.manifestDigest
          ) {
            throw new CoreError(
              "PACKAGE_LOCK_MISMATCH",
              "Verified package does not match lockfile",
              { packageId: item.release.id }
            );
          }
          await this.content.putPackage(item.artifactBytes, extractionDirectory);
          manifestById.set(item.release.id, verified.manifest);
          refs.push({
            id: item.release.id,
            version: item.release.version,
            artifactDigest: verified.artifactDigest
          });
        }

        journal = await this.journals.write(txId, "verified");
        await this.fault("after-verified", journal);

        const current = await this.generations.getCurrent();
        if (!sameCurrent(current, journal.baseGeneration)) {
          throw new CoreError(
            "INSTALL_BASE_GENERATION_CHANGED",
            "Current generation changed during installation",
            { expected: journal.baseGeneration, actual: current?.generationId ?? null }
          );
        }
        if (this.options.revocations.getRevocationEpoch() !== journal.revocationEpoch) {
          throw new CoreError(
            "TRUST_POLICY_CHANGED",
            "Revocation state changed during installation",
            { expected: journal.revocationEpoch, actual: this.options.revocations.getRevocationEpoch() }
          );
        }
        if (sha256Json(trustStore.policy) !== lockfile.trustPolicyDigest) {
          throw new CoreError(
            "TRUST_POLICY_CHANGED",
            "Trust policy changed during installation"
          );
        }

        await this.generations.writeGeneration({
          generationId: targetGeneration,
          lockfile,
          packages: refs
        });
        await this.generations.setCurrent(targetGeneration);
        await this.fault("before-commit-journal", journal);
        journal = await this.journals.write(txId, "committed");
        await this.fault("after-commit", journal);

        const activation = this.buildActivationRecord(journal, lockfile);
        await this.generations.writeActivation(activation);
        journal = await this.journals.write(txId, "activation-authorized", {
          activationAttemptId: activation.attemptId
        });
        await this.fault("after-activation-authorized", journal);
        journal = await this.journals.write(txId, "activating");
        await this.fault("after-activating", journal);
        if (this.options.runtimeAssembler) {
          await this.options.runtimeAssembler.assemble(
            await this.buildGenerationView(targetGeneration, refs, manifestById)
          );
        }
        await this.options.activationCallback?.(
          await this.generations.readGeneration(targetGeneration)
        );
        journal = await this.journals.write(txId, "active");
        return {
          status: "active",
          txId,
          generationId: targetGeneration,
          state: journal.state
        };
      } catch (error) {
        return this.handleApplyFailure(txId, error);
      }
    });
  }

  async recover(): Promise<RecoveryReport> {
    return withInstallLock(this.options.rootDirectory, async () => {
      const journal = await this.journals.latestNonTerminal();
      if (!journal) return { status: "clean" };
      const current = await this.generations.getCurrent();
      const currentId = current?.generationId ?? null;

      if (currentId === journal.baseGeneration) {
        if (["resolved", "staged", "verified"].includes(journal.state)) {
          await this.journals.write(journal.txId, "aborted", {
            error: {
              code: "INSTALL_RECOVERED_BEFORE_COMMIT",
              message: "Recovered an uncommitted installation",
              severity: "error",
              details: {},
              actions: []
            } satisfies CoreDiagnostic
          });
          return {
            status: "aborted",
            txId: journal.txId,
            generationId: journal.baseGeneration ?? undefined
          };
        }
        if (journal.state === "rolling-back") {
          await this.journals.write(journal.txId, "rolled-back");
          return {
            status: "rolled-back",
            txId: journal.txId,
            generationId: journal.baseGeneration ?? undefined
          };
        }
      }

      if (currentId === journal.targetGeneration) {
        if (journal.state === "rolling-back") {
          await this.options.stopGeneration?.(journal.targetGeneration);
          if (
            journal.baseGeneration &&
            (await this.options.canRollbackToGeneration?.(journal.baseGeneration))
          ) {
            await this.generations.setCurrent(journal.baseGeneration);
            await this.journals.write(journal.txId, "rolled-back");
            return {
              status: "rolled-back",
              txId: journal.txId,
              generationId: journal.baseGeneration
            };
          }
          await this.journals.write(journal.txId, "quarantined");
          return {
            status: "quarantined",
            txId: journal.txId,
            generationId: journal.targetGeneration
          };
        }
        if (["verified", "committed"].includes(journal.state)) {
          if (journal.state === "verified") {
            await this.journals.write(journal.txId, "committed");
          }
          return {
            status: "installed-inactive",
            txId: journal.txId,
            generationId: journal.targetGeneration
          };
        }
        if (journal.state === "activation-authorized" || journal.state === "activating") {
          await this.options.stopGeneration?.(journal.targetGeneration);
          if (
            journal.baseGeneration &&
            (await this.options.canRollbackToGeneration?.(journal.baseGeneration))
          ) {
            await this.journals.write(journal.txId, "rolling-back");
            await this.generations.setCurrent(journal.baseGeneration);
            await this.journals.write(journal.txId, "rolled-back");
            return {
              status: "rolled-back",
              txId: journal.txId,
              generationId: journal.baseGeneration
            };
          }
          await this.journals.write(journal.txId, "quarantined");
          return {
            status: "quarantined",
            txId: journal.txId,
            generationId: journal.targetGeneration
          };
        }
        if (journal.state === "active") {
          return {
            status: "restart-current",
            txId: journal.txId,
            generationId: journal.targetGeneration
          };
        }
      }

      await this.journals.write(journal.txId, "failed", {
        error: {
          code: "GENERATION_RECOVERY_REQUIRED",
          message: "CURRENT and journal do not describe a recoverable state",
          severity: "error",
          details: {
            currentGeneration: currentId,
            baseGeneration: journal.baseGeneration,
            targetGeneration: journal.targetGeneration
          },
          actions: []
        } satisfies CoreDiagnostic
      });
      throw new CoreError(
        "GENERATION_RECOVERY_REQUIRED",
        "Manual recovery is required",
        {
          txId: journal.txId,
          currentGeneration: currentId,
          baseGeneration: journal.baseGeneration,
          targetGeneration: journal.targetGeneration
        }
      );
    });
  }

  private assertInputMatchesLockfile(lockfile: LockfileV2): void {
    const inputById = new Map(this.options.packages.map((item) => [item.release.id, item]));
    for (const locked of lockfile.packages) {
      const input = inputById.get(locked.id);
      if (!input) {
        throw new CoreError("INSTALL_PACKAGE_MISSING", `Missing package input: ${locked.id}`, {
          packageId: locked.id
        });
      }
      if (
        input.release.version !== locked.version ||
        input.release.kind !== locked.kind ||
        input.release.artifact.digest !== locked.artifact.digest ||
        input.release.artifact.sizeBytes !== locked.artifact.sizeBytes ||
        input.release.manifestDigest !== locked.manifestDigest
      ) {
        throw new CoreError("PACKAGE_LOCK_MISMATCH", `Package does not match lockfile: ${locked.id}`, {
          packageId: locked.id
        });
      }
      if (packageKey(input.release.id, input.release.version) !== packageKey(locked.id, locked.version)) {
        throw new CoreError("PACKAGE_LOCK_MISMATCH", "Package identity mismatch");
      }
    }
    if (inputById.size !== lockfile.packages.length) {
      throw new CoreError(
        "PACKAGE_LOCK_MISMATCH",
        "Input package set does not equal lockfile package set"
      );
    }
  }

  private async buildGenerationView(
    generationId: string,
    refs: GenerationPackageRef[],
    manifestById: Map<string, Manifest>
  ): Promise<InstalledGenerationView> {
    const packages: InstalledPackageView[] = [];
    for (const ref of refs) {
      const manifest = manifestById.get(ref.id);
      if (!manifest) {
        throw new CoreError("GENERATION_MANIFEST_MISSING", `Manifest missing for ${ref.id}`, {
          packageId: ref.id
        });
      }
      packages.push({
        id: ref.id,
        version: ref.version,
        artifactDigest: ref.artifactDigest,
        manifest,
        contentsDirectory: await this.content.getContentsPath(ref.artifactDigest)
      });
    }
    const byId = new Map(packages.map((item) => [item.id, item]));
    return {
      generationId,
      packages,
      getPackage: (id: string) => byId.get(id)
    };
  }

  private buildActivationRecord(
    journal: TransactionJournal,
    lockfile: LockfileV2
  ): ActivationRecord {
    return {
      schemaVersion: 1,
      generationId: journal.targetGeneration,
      attemptId: this.idFactory(),
      lockfileDigest: journal.lockfileDigest,
      snapshotHash: lockfile.snapshotHash,
      trustPolicyDigest: lockfile.trustPolicyDigest,
      revocationSnapshots: lockfile.revocationSnapshots,
      authorizedAt: this.now().toISOString()
    };
  }

  private async handleApplyFailure(txId: string, error: unknown): Promise<InstallResult> {
    const coreError = toCoreError(error);
    let journal = await this.journals.read(txId);
    const current = await this.generations.getCurrent();
    if (current?.generationId === journal.targetGeneration && journal.state === "verified") {
      journal = await this.journals.write(txId, "committed", {
        error: coreError.toDiagnostic()
      });
    }
    const committed =
      current?.generationId === journal.targetGeneration &&
      !["resolved", "staged"].includes(journal.state);

    if (!committed) {
      if (!isTerminalState(journal.state)) {
        journal = await this.journals.write(txId, "aborted", {
          error: coreError.toDiagnostic()
        });
      }
      await this.cleanupTransaction(txId);
      throw coreError;
    }

    await this.options.stopGeneration?.(journal.targetGeneration);
    const baseGeneration = journal.baseGeneration;
    if (
      baseGeneration &&
      (await this.options.canRollbackToGeneration?.(baseGeneration))
    ) {
      if (journal.state !== "rolling-back") {
        journal = await this.journals.write(txId, "rolling-back", {
          error: coreError.toDiagnostic()
        });
      }
      await this.generations.setCurrent(baseGeneration);
      journal = await this.journals.write(txId, "rolled-back");
      return {
        status: "rolled-back",
        txId,
        generationId: baseGeneration,
        state: journal.state
      };
    }

    if (journal.state !== "quarantined") {
      journal = await this.journals.write(txId, "quarantined", {
        error: coreError.toDiagnostic()
      });
    }
    return {
      status: "quarantined",
      txId,
      generationId: journal.targetGeneration,
      state: journal.state
    };
  }

  private async cleanupTransaction(txId: string): Promise<void> {
    await rm(join(this.options.rootDirectory, "transactions", txId, "incoming"), {
      recursive: true,
      force: true
    });
    await rm(join(this.options.rootDirectory, "transactions", txId, "extracted"), {
      recursive: true,
      force: true
    });
  }

  private async fault(point: FaultPoint, journal: TransactionJournal): Promise<void> {
    await this.options.faultInjector?.(point, journal);
  }
}
