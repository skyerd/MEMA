import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { installBasePackages } from "../apps/cli/src/base-packages.js";
import { PluginKernel } from "../packages/core/src/kernel.js";
import {
  FilePluginStorage,
  MemoryPluginStorage,
  type PluginStorage
} from "../packages/core/src/plugin-storage.js";
import { CoreError } from "../packages/common/src/errors.js";
import { expectCode, root } from "./helpers.js";

async function withDirectory(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "mema-storage-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("损坏的存储 JSON 失败关闭，不会被解释为空值后覆盖", async () => {
  await withDirectory(async (directory) => {
    const storage = new FilePluginStorage(directory);
    await storage.set("tasks", [{ id: "task-1" }]);
    const target = join(directory, "tasks.json");
    await writeFile(target, '{"truncated":', "utf8");
    const before = await readFile(target, "utf8");
    await assert.rejects(
      () => storage.get("tasks"),
      (error) => expectCode(error, "STORAGE_VALUE_CORRUPT")
    );
    assert.equal(await readFile(target, "utf8"), before);
  });
});

test("内存与文件存储都按逻辑字节和键数拒写，旧值保持不变", async () => {
  await withDirectory(async (directory) => {
    const stores = [
      new MemoryPluginStorage({ maxTotalBytes: 40, maxKeys: 2 }),
      new FilePluginStorage(directory, { maxTotalBytes: 40, maxKeys: 2 })
    ];
    for (const storage of stores) {
      await storage.set("a", "1234");
      await storage.set("b", "5678");
      assert.deepEqual(await storage.usage(), {
        bytes: 12,
        keyCount: 2,
        maxBytes: 40,
        maxKeys: 2
      });
      await assert.rejects(
        () => storage.set("c", "x"),
        (error) => expectCode(error, "STORAGE_QUOTA_EXCEEDED")
      );
      await assert.rejects(
        () => storage.set("a", "x".repeat(40)),
        (error) => expectCode(error, "STORAGE_QUOTA_EXCEEDED")
      );
      assert.equal(await storage.get("a"), "1234");
      assert.equal(await storage.get("c"), undefined);
      await storage.delete("b");
      assert.equal((await storage.usage()).keyCount, 1);
    }
  });
});

test("文件存储串行化并发写入，重启后每个成功键都完整可读", async () => {
  await withDirectory(async (directory) => {
    const storage = new FilePluginStorage(directory, { maxTotalBytes: 4096, maxKeys: 32 });
    await Promise.all([
      ...Array.from({ length: 12 }, (_, index) => storage.set(`key-${index}`, { index })),
      ...Array.from({ length: 8 }, (_, index) => storage.set("shared", { index }))
    ]);
    assert.equal((await storage.keys()).length, 13);
    for (const key of await storage.keys()) {
      const value = await storage.get(key);
      assert.ok(value && typeof value === "object");
      assert.equal(typeof (value as { index?: unknown }).index, "number");
    }
    const reopened = new FilePluginStorage(directory, { maxTotalBytes: 4096, maxKeys: 32 });
    assert.deepEqual(await reopened.keys(), await storage.keys());
  });
});

test("任务写盘失败不改变内存或事件，后续成功写不携带失败操作", async () => {
  const durable = new MemoryPluginStorage();
  let failWrites = true;
  const storage: PluginStorage = {
    get: (key) => durable.get(key),
    set: async (key, value) => {
      if (failWrites) throw new CoreError("TEST_STORAGE_FAILURE", "injected");
      await durable.set(key, value);
    },
    delete: (key) => durable.delete(key),
    keys: () => durable.keys(),
    usage: () => durable.usage()
  };
  const kernel = new PluginKernel({ storage: () => storage });
  await installBasePackages(kernel, resolve(root, "contracts/v1"));
  await kernel.activate("org.insertall.plugins.tasks");
  const events: unknown[] = [];
  kernel.events.subscribe(["org.insertall.plugins.tasks.task-created"], (event) => {
    events.push(event);
  });
  const create = (title: string) =>
    kernel.invokeTool({
      toolId: "org.insertall.plugins.tasks.create",
      input: { title },
      caller: { kind: "host", id: "host:test" }
    });
  const list = () =>
    kernel.readResource({
      resourceId: "org.insertall.plugins.tasks.list",
      resource: "capability/org.insertall.plugins.tasks.list",
      caller: { kind: "host", id: "host:test" }
    }) as Promise<Array<{ title: string }>>;

  await assert.rejects(
    () => create("失败任务"),
    (error) => expectCode(error, "TEST_STORAGE_FAILURE")
  );
  assert.deepEqual(await list(), []);
  assert.equal(events.length, 0);
  failWrites = false;
  await create("成功任务");
  assert.deepEqual((await list()).map((task) => task.title), ["成功任务"]);
  assert.equal(events.length, 1);
  assert.equal((await durable.get("tasks") as { tasks: unknown[] }).tasks.length, 1);
});

test("任务事件订阅者可以重入任务 Tool，不会与写队列互相死锁", async () => {
  const kernel = new PluginKernel({ storage: () => new MemoryPluginStorage() });
  await installBasePackages(kernel, resolve(root, "contracts/v1"));
  await kernel.activate("org.insertall.plugins.tasks");
  let finishReentrant: () => void = () => undefined;
  const completed = new Promise<void>((resolveCompleted) => {
    finishReentrant = resolveCompleted;
  });
  kernel.events.subscribe(["org.insertall.plugins.tasks.task-created"], async (event) => {
    const task = (event.payload as { task: { id: string } }).task;
    await kernel.invokeTool({
      toolId: "org.insertall.plugins.tasks.complete",
      input: { id: task.id },
      caller: { kind: "host", id: "host:reentrant-subscriber" }
    });
    finishReentrant();
  });
  const created = (await kernel.invokeTool({
    toolId: "org.insertall.plugins.tasks.create",
    input: { title: "可重入事件" },
    caller: { kind: "host", id: "host:test" }
  })) as { id: string };
  await completed;
  const list = (await kernel.readResource({
    resourceId: "org.insertall.plugins.tasks.list",
    resource: "capability/org.insertall.plugins.tasks.list",
    caller: { kind: "host", id: "host:test" }
  })) as Array<{ id: string; status: string }>;
  assert.equal(list.find((task) => task.id === created.id)?.status, "done");
});
