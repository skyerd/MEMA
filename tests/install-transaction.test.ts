import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CoreError } from "../packages/common/src/errors.js";
import { ProfileInstaller } from "../packages/install/src/installer.js";
import { GenerationStore } from "../packages/install/src/generation-store.js";
import { TransactionJournalStore } from "../packages/install/src/transaction-journal.js";
import { makeInstallFixture } from "./install-helpers.js";
import { expectCode } from "./helpers.js";

async function withTempDirectory<T>(callback: (path: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "insertall-transaction-"));
  try {
    return await callback(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function installer(rootDirectory: string, fixture: ReturnType<typeof makeInstallFixture>, options: {
  activationCallback?: () => Promise<void>;
  canRollbackToGeneration?: (generationId: string) => Promise<boolean>;
} = {}): ProfileInstaller {
  return new ProfileInstaller({
    rootDirectory,
    trustStore: fixture.trustStore,
    revocations: fixture.revocations,
    lockfile: fixture.lockfile,
    packages: fixture.packages,
    activationCallback: options.activationCallback,
    canRollbackToGeneration: options.canRollbackToGeneration
  });
}

test("Profile 安装进入 active 并写入不可变 Generation 与激活记录", async () => {
  await withTempDirectory(async (directory) => {
    const fixture = makeInstallFixture("install-base", "org.test.spec.base");
    let activated: string | null = null;
    const app = installer(directory, fixture, {
      activationCallback: async () => {
        activated = "yes";
      }
    });
    const result = await app.apply("idem-base");
    assert.equal(result.status, "active");
    assert.equal(activated, "yes");

    const generations = new GenerationStore(directory);
    const current = await generations.getCurrent();
    assert.equal(current?.generationId, result.generationId);
    const activation = await generations.readActivation(result.generationId);
    assert.equal(activation.generationId, result.generationId);
    const journal = await new TransactionJournalStore(directory).read(result.txId);
    assert.equal(journal.state, "active");
    const lockfileOnDisk = JSON.parse(
      await readFile(join(directory, "generations", result.generationId, "profile.lock.json"), "utf8")
    ) as { snapshotHash: string };
    assert.equal(lockfileOnDisk.snapshotHash, fixture.lockfile.snapshotHash);
  });
});

test("激活失败时在首次 active 前回滚到合格 base", async () => {
  await withTempDirectory(async (directory) => {
    const baseFixture = makeInstallFixture("base", "org.test.spec.base");
    const baseResult = await installer(directory, baseFixture).apply("idem-base");
    const nextFixture = makeInstallFixture("next", "org.test.spec.next");
    const failing = installer(directory, nextFixture, {
      activationCallback: async () => {
        throw new TypeError("activation failed");
      },
      canRollbackToGeneration: async (generationId) => generationId === baseResult.generationId
    });
    const result = await failing.apply("idem-next");
    assert.equal(result.status, "rolled-back");
    const current = await new GenerationStore(directory).getCurrent();
    assert.equal(current?.generationId, baseResult.generationId);
    const journal = await new TransactionJournalStore(directory).read(result.txId);
    assert.equal(journal.state, "rolled-back");
  });
});

test("提交前验证失败不改变 CURRENT，并记录 aborted", async () => {
  await withTempDirectory(async (directory) => {
    const baseFixture = makeInstallFixture("base", "org.test.spec.base");
    const baseResult = await installer(directory, baseFixture).apply("idem-base");
    const brokenFixture = makeInstallFixture("broken", "org.test.spec.broken");
    brokenFixture.packages[0]!.artifactBytes = Buffer.concat([
      brokenFixture.packages[0]!.artifactBytes,
      Buffer.from("tampered")
    ]);
    await assert.rejects(
      () => installer(directory, brokenFixture).apply("idem-broken"),
      (error) => expectCode(error, "PACKAGE_DIGEST_MISMATCH")
    );
    const current = await new GenerationStore(directory).getCurrent();
    assert.equal(current?.generationId, baseResult.generationId);
    const journals = await new TransactionJournalStore(directory).list();
    assert.equal(journals.at(-1)?.state, "aborted");
  });
});

test("恢复未提交事务不会执行 staging 或 target", async () => {
  await withTempDirectory(async (directory) => {
    const fixture = makeInstallFixture("recover", "org.test.spec.recover");
    const generations = new GenerationStore(directory);
    await generations.writeGeneration({
      generationId: "gen-target",
      lockfile: fixture.lockfile,
      packages: fixture.packages.map((item) => ({
        id: item.release.id,
        version: item.release.version,
        artifactDigest: item.release.artifact.digest
      }))
    });
    const journals = new TransactionJournalStore(directory);
    const journal = await journals.create({
      txId: "tx-recover",
      idempotencyKey: "recover",
      requestDigest: fixture.lockfile.snapshotHash,
      operation: "install",
      baseGeneration: null,
      targetGeneration: "gen-target",
      expectedBaseSnapshotHash: null,
      lockfileDigest: fixture.lockfile.profileDigest,
      artifactDigests: [fixture.packages[0]!.release.artifact.digest],
      revocationEpoch: fixture.revocations.getRevocationEpoch()
    });
    await journals.write(journal.txId, "staged");
    await journals.write(journal.txId, "verified");

    const app = installer(directory, fixture);
    const recovery = await app.recover();
    assert.equal(recovery.status, "aborted");
    assert.equal((await journals.read(journal.txId)).state, "aborted");
    assert.equal(await generations.getCurrent(), null);
  });
});

test("恢复已提交未激活事务保留为 installed-inactive", async () => {
  await withTempDirectory(async (directory) => {
    const fixture = makeInstallFixture("recover-committed", "org.test.spec.committed");
    const generations = new GenerationStore(directory);
    await generations.writeGeneration({
      generationId: "gen-committed",
      lockfile: fixture.lockfile,
      packages: fixture.packages.map((item) => ({
        id: item.release.id,
        version: item.release.version,
        artifactDigest: item.release.artifact.digest
      }))
    });
    await generations.setCurrent("gen-committed");
    const journals = new TransactionJournalStore(directory);
    const journal = await journals.create({
      txId: "tx-committed",
      idempotencyKey: "committed",
      requestDigest: fixture.lockfile.snapshotHash,
      operation: "install",
      baseGeneration: null,
      targetGeneration: "gen-committed",
      expectedBaseSnapshotHash: null,
      lockfileDigest: fixture.lockfile.profileDigest,
      artifactDigests: [fixture.packages[0]!.release.artifact.digest],
      revocationEpoch: fixture.revocations.getRevocationEpoch()
    });
    await journals.write(journal.txId, "staged");
    await journals.write(journal.txId, "verified");

    const recovery = await installer(directory, fixture).recover();
    assert.equal(recovery.status, "installed-inactive");
    assert.equal((await journals.read(journal.txId)).state, "committed");
  });
});

test("激活中恢复在没有合格 base 时隔离 target", async () => {
  await withTempDirectory(async (directory) => {
    const fixture = makeInstallFixture("recover-activating", "org.test.spec.activating");
    const generations = new GenerationStore(directory);
    await generations.writeGeneration({
      generationId: "gen-activating",
      lockfile: fixture.lockfile,
      packages: fixture.packages.map((item) => ({
        id: item.release.id,
        version: item.release.version,
        artifactDigest: item.release.artifact.digest
      }))
    });
    await generations.setCurrent("gen-activating");
    const journals = new TransactionJournalStore(directory);
    const journal = await journals.create({
      txId: "tx-activating",
      idempotencyKey: "activating",
      requestDigest: fixture.lockfile.snapshotHash,
      operation: "install",
      baseGeneration: null,
      targetGeneration: "gen-activating",
      expectedBaseSnapshotHash: null,
      lockfileDigest: fixture.lockfile.profileDigest,
      artifactDigests: [fixture.packages[0]!.release.artifact.digest],
      revocationEpoch: fixture.revocations.getRevocationEpoch()
    });
    await journals.write(journal.txId, "staged");
    await journals.write(journal.txId, "verified");
    await journals.write(journal.txId, "committed");
    await journals.write(journal.txId, "activation-authorized");
    await journals.write(journal.txId, "activating");

    const recovery = await installer(directory, fixture, {
      canRollbackToGeneration: async () => false
    }).recover();
    assert.equal(recovery.status, "quarantined");
    assert.equal((await journals.read(journal.txId)).state, "quarantined");
  });
});

test("事务异常类型保持 CoreError", async () => {
  const error = new CoreError("TEST", "test");
  assert.equal(error.code, "TEST");
});

test("过期基线代在锁内被拒绝，不能覆盖较新的安装集合", async () => {
  await withTempDirectory(async (directory) => {
    const baseFixture = makeInstallFixture("base", "org.test.spec.base");
    const baseResult = await installer(directory, baseFixture).apply("idem-base");
    const nextFixture = makeInstallFixture("next", "org.test.spec.next");
    const stale = new ProfileInstaller({
      rootDirectory: directory,
      trustStore: nextFixture.trustStore,
      revocations: nextFixture.revocations,
      lockfile: nextFixture.lockfile,
      packages: nextFixture.packages,
      expectedBaseGeneration: "gen-stale"
    });
    await assert.rejects(
      () => stale.apply("idem-stale"),
      (error) => expectCode(error, "INSTALL_BASE_GENERATION_CHANGED")
    );
    assert.equal(
      (await new GenerationStore(directory).getCurrent())?.generationId,
      baseResult.generationId
    );
  });
});

test("CURRENT 已切换但 committed Journal 写失败时进入回滚而不是 aborted", async () => {
  await withTempDirectory(async (directory) => {
    const baseFixture = makeInstallFixture("base", "org.test.spec.base");
    const baseResult = await installer(directory, baseFixture).apply("idem-base");
    const nextFixture = makeInstallFixture("next", "org.test.spec.next");
    const failing = new ProfileInstaller({
      rootDirectory: directory,
      trustStore: nextFixture.trustStore,
      revocations: nextFixture.revocations,
      lockfile: nextFixture.lockfile,
      packages: nextFixture.packages,
      canRollbackToGeneration: async (generationId) => generationId === baseResult.generationId,
      faultInjector: (point) => {
        if (point === "before-commit-journal") throw new Error("injected journal failure");
      }
    });
    const result = await failing.apply("idem-journal-failure");
    assert.equal(result.status, "rolled-back");
    const journal = await new TransactionJournalStore(directory).read(result.txId);
    assert.equal(journal.state, "rolled-back");
    assert.notEqual(journal.state, "aborted");
    assert.equal(
      (await new GenerationStore(directory).getCurrent())?.generationId,
      baseResult.generationId
    );
  });
});

test("相同完整请求的 active 重试直接复用结果，信任快照变化则拒绝同键", async () => {
  await withTempDirectory(async (directory) => {
    const fixture = makeInstallFixture("idem", "org.test.spec.idem");
    const options = {
      rootDirectory: directory,
      trustStore: fixture.trustStore,
      revocations: fixture.revocations,
      lockfile: fixture.lockfile,
      packages: fixture.packages,
      expectedBaseGeneration: null
    };
    const first = await new ProfileInstaller(options).apply("idem-replay");
    const replay = await new ProfileInstaller(options).apply("idem-replay");
    assert.equal(replay.status, "active");
    assert.equal(replay.txId, first.txId);
    assert.equal(replay.generationId, first.generationId);

    const changedLockfile = {
      ...fixture.lockfile,
      trustPolicyDigest: `sha256:${"0".repeat(64)}`
    };
    await assert.rejects(
      () =>
        new ProfileInstaller({ ...options, lockfile: changedLockfile }).apply("idem-replay"),
      (error) => expectCode(error, "IDEMPOTENCY_KEY_REUSED")
    );
  });
});
