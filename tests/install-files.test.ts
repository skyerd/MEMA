import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFileAtomic } from "../packages/install/src/atomic-file.js";
import { withInstallLock } from "../packages/install/src/install-lock.js";
import { TransactionJournalStore } from "../packages/install/src/transaction-journal.js";
import { sha256Json } from "../packages/common/src/digest.js";
import { expectCode } from "./helpers.js";

async function withTempDirectory<T>(callback: (path: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "insertall-install-files-"));
  try {
    return await callback(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("原子文件替换不暴露部分内容", async () => {
  await withTempDirectory(async (directory) => {
    const path = join(directory, "state", "file.json");
    await writeFileAtomic(path, '{"version":1}\n');
    assert.equal(await readFile(path, "utf8"), '{"version":1}\n');
    await writeFileAtomic(path, '{"version":2}\n');
    assert.equal(await readFile(path, "utf8"), '{"version":2}\n');
  });
});

test("安装锁阻止并发写入者", async () => {
  await withTempDirectory(async (directory) => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = withInstallLock(directory, async () => {
      await held;
      return "first";
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    await assert.rejects(
      () => withInstallLock(directory, async () => "second"),
      (error) => expectCode(error, "INSTALL_LOCK_BUSY")
    );
    release();
    assert.equal(await first, "first");
  });
});

test("Journal 只允许合法状态迁移并保证幂等键不可复用", async () => {
  await withTempDirectory(async (directory) => {
    const store = new TransactionJournalStore(directory);
    const journal = await store.create({
      txId: "tx-1",
      idempotencyKey: "key-1",
      requestDigest: sha256Json({ request: 1 }),
      operation: "install",
      baseGeneration: null,
      targetGeneration: "gen-1",
      expectedBaseSnapshotHash: null,
      lockfileDigest: sha256Json({ lockfile: 1 }),
      artifactDigests: [sha256Json({ artifact: 1 })],
      revocationEpoch: 1
    });
    assert.equal(journal.state, "resolved");
    assert.equal(
      (await store.create({
        txId: "tx-ignored",
        idempotencyKey: "key-1",
        requestDigest: sha256Json({ request: 1 }),
        operation: "install",
        baseGeneration: null,
        targetGeneration: "gen-1",
        expectedBaseSnapshotHash: null,
        lockfileDigest: sha256Json({ lockfile: 1 }),
        artifactDigests: [],
        revocationEpoch: 1
      })).txId,
      "tx-1"
    );

    await assert.rejects(
      () =>
        store.create({
          txId: "tx-2",
          idempotencyKey: "key-1",
          requestDigest: sha256Json({ request: 2 }),
          operation: "install",
          baseGeneration: null,
          targetGeneration: "gen-2",
          expectedBaseSnapshotHash: null,
          lockfileDigest: sha256Json({ lockfile: 2 }),
          artifactDigests: [],
          revocationEpoch: 1
        }),
      (error) => expectCode(error, "IDEMPOTENCY_KEY_REUSED")
    );

    await store.write("tx-1", "staged");
    await store.write("tx-1", "verified");
    await assert.rejects(
      () => store.write("tx-1", "active"),
      (error) => expectCode(error, "INSTALL_TXN_STATE_INVALID")
    );
  });
});
