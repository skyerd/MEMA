import assert from "node:assert/strict";
import test from "node:test";
import { SnapshotHub, TaskScheduler } from "../packages/core/src/scheduler.js";
import { expectCode } from "./helpers.js";

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((innerResolve) => {
    resolve = innerResolve;
  });
  return { promise, resolve };
}

test("同一队列内按优先级和截止期调度", async () => {
  const scheduler = new TaskScheduler({
    lanes: { control: { concurrency: 1, maxQueue: 10 } }
  });
  const gate = deferred();
  const order: string[] = [];
  const first = scheduler.submit({
    lane: "control",
    run: async () => {
      order.push("first:start");
      await gate.promise;
      order.push("first:end");
    }
  });
  while (first.state !== "running") {
    await new Promise((resolve) => setImmediate(resolve));
  }

  const low = scheduler.submit({
    lane: "control",
    priority: 1,
    run: () => {
      order.push("low");
    }
  });
  const high = scheduler.submit({
    lane: "control",
    priority: 10,
    run: () => {
      order.push("high");
    }
  });
  gate.resolve();
  await Promise.all([first.promise, low.promise, high.promise]);
  assert.deepEqual(order, ["first:start", "first:end", "high", "low"]);
});

test("超时和协作取消分别进入 timed-out 与 cancelled", async () => {
  const scheduler = new TaskScheduler({ lanes: { normal: { concurrency: 1 } } });
  const timeout = scheduler.submit({
    lane: "normal",
    timeoutMs: 10,
    run: (context) =>
      new Promise((resolve) => {
        context.signal.addEventListener("abort", () => resolve("aborted"));
      })
  });
  await assert.rejects(timeout.promise, (error) => expectCode(error, "TASK_TIMEOUT"));
  assert.equal(timeout.state, "timed-out");

  const cancellable = scheduler.submit({
    lane: "normal",
    run: (context) =>
      new Promise((resolve) => {
        context.signal.addEventListener("abort", () => resolve("aborted"));
      })
  });
  while (cancellable.state !== "running") {
    await new Promise((resolve) => setImmediate(resolve));
  }
  cancellable.cancel("user cancelled");
  await assert.rejects(cancellable.promise, (error) => expectCode(error, "TASK_CANCELLED"));
  assert.equal(cancellable.state, "cancelled");
});

test("队列有界，满载时拒绝新任务", async () => {
  const scheduler = new TaskScheduler({
    lanes: { control: { concurrency: 1, maxQueue: 1 } }
  });
  const gate = deferred();
  const first = scheduler.submit({
    lane: "control",
    run: () => gate.promise
  });
  while (first.state !== "running") {
    await new Promise((resolve) => setImmediate(resolve));
  }
  const second = scheduler.submit({
    lane: "control",
    run: () => undefined
  });
  assert.throws(
    () =>
      scheduler.submit({
        lane: "control",
        run: () => undefined
      }),
    (error) => expectCode(error, "QUEUE_FULL")
  );
  gate.resolve();
  await Promise.all([first.promise, second.promise]);
});

test("UI 快照按 key 合并，旧值不会覆盖新值", async () => {
  const hub = new SnapshotHub({ scheduleFlush: () => undefined });
  const snapshots: Array<Record<string, unknown>> = [];
  hub.subscribe((snapshot) => snapshots.push(snapshot.values));
  hub.publish("status", { value: "loading" });
  hub.publish("status", { value: "ready" });
  hub.publish("other", 1);
  await hub.flush();
  assert.deepEqual(snapshots, [{ status: { value: "ready" }, other: 1 }]);
  assert.deepEqual(hub.read("status"), { value: "ready" });
});
