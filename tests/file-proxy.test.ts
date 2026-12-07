import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileProxy } from "../packages/io/src/file-proxy.js";
import { IdempotencyStore } from "../packages/io/src/idempotency-store.js";
import { expectCode } from "./helpers.js";

async function withTempDirectory<T>(callback: (path: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "insertall-file-proxy-"));
  try {
    return await callback(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function proxyFor(root: string, access: "read" | "readwrite" = "readwrite"): FileProxy {
  return new FileProxy({
    mounts: [{ mountId: "workspace", rootDirectory: root, access, maxTotalBytes: 1024 }]
  });
}

test("FileProxy 支持读写、etag、列表和删除", async () => {
  await withTempDirectory(async (dir) => {
    const workspace = join(dir, "workspace");
    await mkdir(join(workspace, "notes"), { recursive: true });
    const proxy = proxyFor(workspace);
    const written = await proxy.write({
      mountId: "workspace",
      path: "notes/a.txt",
      dataBase64: Buffer.from("hello").toString("base64"),
      idempotencyKey: "write-a"
    });
    assert.equal(written.sizeBytes, 5);
    const read = await proxy.read({
      mountId: "workspace",
      path: "notes/a.txt",
      maxBytes: 10
    });
    assert.equal(Buffer.from(read.dataBase64, "base64").toString(), "hello");
    assert.equal(read.etag, written.etag);

    const list = await proxy.list({ mountId: "workspace", prefix: "notes", limit: 10 });
    assert.deepEqual(list.entries.map((item) => item.path), ["notes/a.txt"]);

    await proxy.delete({
      mountId: "workspace",
      path: "notes/a.txt",
      expectedEtag: written.etag,
      idempotencyKey: "delete-a"
    });
    assert.equal((await proxy.list({ mountId: "workspace", prefix: "", limit: 10 })).entries.length, 0);
  });
});

test("FileProxy 拒绝路径穿越、符号链接和越过配额", async () => {
  await withTempDirectory(async (dir) => {
    const workspace = join(dir, "workspace");
    const outside = join(dir, "outside");
    await mkdir(workspace, { recursive: true });
    await mkdir(outside, { recursive: true });
    // 创建 symlink 在 Windows 需要额外权限（路线 A 不支持原生 Windows）；POSIX 上保留完整断言。
    if (process.platform !== "win32") {
      await symlink(outside, join(workspace, "link"));
    }
    const proxy = proxyFor(workspace);

    await assert.rejects(
      () => proxy.read({ mountId: "workspace", path: "../outside/secret", maxBytes: 10 }),
      (error) => expectCode(error, "FILE_PATH_INVALID")
    );
    if (process.platform !== "win32") {
      await assert.rejects(
        () => proxy.read({ mountId: "workspace", path: "link/secret", maxBytes: 10 }),
        (error) => expectCode(error, "FILE_SYMLINK_DENIED")
      );
    }
    await assert.rejects(
      () =>
        proxy.write({
          mountId: "workspace",
          path: "big.txt",
          dataBase64: Buffer.alloc(2000).toString("base64"),
          idempotencyKey: "write-big"
        }),
      (error) => expectCode(error, "FILE_QUOTA_EXCEEDED")
    );
  });
});

test("FileProxy 使用 etag 冲突和幂等键防重复副作用", async () => {
  await withTempDirectory(async (dir) => {
    const workspace = join(dir, "workspace");
    await mkdir(workspace, { recursive: true });
    const proxy = proxyFor(workspace);
    const first = await proxy.write({
      mountId: "workspace",
      path: "a.txt",
      dataBase64: Buffer.from("one").toString("base64"),
      idempotencyKey: "same-key"
    });
    const retry = await proxy.write({
      mountId: "workspace",
      path: "a.txt",
      dataBase64: Buffer.from("one").toString("base64"),
      idempotencyKey: "same-key"
    });
    assert.deepEqual(retry, first);

    await assert.rejects(
      () =>
        proxy.write({
          mountId: "workspace",
          path: "a.txt",
          dataBase64: Buffer.from("two").toString("base64"),
          expectedEtag: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
          idempotencyKey: "different-key"
        }),
      (error) => expectCode(error, "FILE_ETAG_MISMATCH")
    );
    await assert.rejects(
      () =>
        proxy.write({
          mountId: "workspace",
          path: "a.txt",
          dataBase64: Buffer.from("other").toString("base64"),
          idempotencyKey: "same-key"
        }),
      (error) => expectCode(error, "IDEMPOTENCY_KEY_REUSED")
    );

    const store = new IdempotencyStore();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolveGate) => {
      release = resolveGate;
    });
    const pending = store.execute("flight", "digest-a", async () => {
      await gate;
      return "done";
    });
    await assert.rejects(
      () => store.execute("flight", "digest-b", async () => "wrong"),
      (error) => expectCode(error, "IDEMPOTENCY_KEY_REUSED")
    );
    release();
    assert.equal(await pending, "done");

    const initial = await proxy.write({
      mountId: "workspace",
      path: "race.txt",
      dataBase64: Buffer.from("initial").toString("base64"),
      idempotencyKey: "race-initial"
    });
    const outcomes = await Promise.allSettled([
      proxy.write({
        mountId: "workspace",
        path: "race.txt",
        dataBase64: Buffer.from("left").toString("base64"),
        expectedEtag: initial.etag,
        idempotencyKey: "race-left"
      }),
      proxy.write({
        mountId: "workspace",
        path: "race.txt",
        dataBase64: Buffer.from("right").toString("base64"),
        expectedEtag: initial.etag,
        idempotencyKey: "race-right"
      })
    ]);
    assert.equal(outcomes.filter((item) => item.status === "fulfilled").length, 1);
    const rejected = outcomes.find((item) => item.status === "rejected");
    assert.ok(rejected);
    assert.equal(expectCode(rejected.reason, "FILE_ETAG_MISMATCH"), true);
  });
});

test("只读 Mount 拒绝写操作", async () => {
  await withTempDirectory(async (dir) => {
    const workspace = join(dir, "workspace");
    await mkdir(workspace, { recursive: true });
    const proxy = proxyFor(workspace, "read");
    await assert.rejects(
      () =>
        proxy.write({
          mountId: "workspace",
          path: "a.txt",
          dataBase64: Buffer.from("x").toString("base64"),
          idempotencyKey: "write-readonly"
        }),
      (error) => expectCode(error, "FILE_ACCESS_DENIED")
    );
  });
});
