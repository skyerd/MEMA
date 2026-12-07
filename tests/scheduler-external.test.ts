import assert from "node:assert/strict";
import test from "node:test";
import { TaskScheduler } from "../packages/core/src/scheduler.js";
import { expectCode } from "./helpers.js";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(condition: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await delay(5);
  }
  assert.ok(condition(), "condition was not observed before timeout");
}

test("预分配 taskId 的 external 任务不会因 dispatch 完成自动终态", async () => {
  const scheduler = new TaskScheduler({
    lanes: { control: { concurrency: 1, maxQueue: 8 } }
  });
  let dispatched = 0;
  const handle = scheduler.submit({
    id: "task-preallocated-0001",
    settlement: "external",
    lane: "control",
    timeoutMs: 5_000,
    run: () => {
      dispatched += 1;
    }
  });

  assert.equal(handle.id, "task-preallocated-0001");
  await waitFor(() => dispatched === 1);
  await delay(10);
  assert.equal(handle.state, "running", "dispatch completion must not settle external tasks");
  assert.equal(scheduler.get(handle.id)?.settlement, "external");

  assert.equal(scheduler.settleExternal(handle.id, "succeeded", { value: 1 }), true);
  assert.deepEqual(await handle.promise, { value: 1 });
  assert.equal(handle.state, "succeeded");
  assert.equal(scheduler.get(handle.id)?.state, "succeeded");
});

test("external 运行态取消只进入 cancelling，必须由外部终态收敛", async () => {
  const scheduler = new TaskScheduler({
    lanes: { control: { concurrency: 1, maxQueue: 8 } }
  });
  let dispatched = 0;
  const handle = scheduler.submit({
    settlement: "external",
    lane: "control",
    run: () => {
      dispatched += 1;
    }
  });
  await waitFor(() => dispatched === 1);

  assert.equal(handle.cancel("user cancelled"), true);
  assert.equal(handle.state, "cancelling");
  assert.equal(scheduler.get(handle.id)?.state, "cancelling");
  await delay(10);
  assert.equal(handle.state, "cancelling", "external cancel must not fake a known terminal state");

  scheduler.settleExternal(handle.id, "cancelled", new Error("cancelled by test"));
  assert.equal(handle.state, "cancelled");
  await assert.rejects(handle.promise, (error) => expectCode(error, "TASK_CANCELLED"));
});

test("queued 的 external 任务取消立即 cancelled 且不会 dispatch", async () => {
  const scheduler = new TaskScheduler({
    lanes: { control: { concurrency: 1, maxQueue: 8 } }
  });
  let releaseFirst!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const dispatched: string[] = [];
  const first = scheduler.submit({
    settlement: "external",
    lane: "control",
    run: () => {
      dispatched.push("first");
    }
  });
  await waitFor(() => dispatched.includes("first"));

  const second = scheduler.submit({
    id: "task-queued-cancel-0001",
    settlement: "external",
    lane: "control",
    run: () => {
      dispatched.push("second");
    }
  });
  assert.equal(second.state, "queued");
  assert.equal(second.cancel("cancel queued"), true);
  assert.equal(second.state, "cancelled");
  await assert.rejects(second.promise, (error) => expectCode(error, "TASK_CANCELLED"));

  releaseFirst();
  scheduler.settleExternal(first.id, "succeeded", null);
  await first.promise;
  await delay(20);
  assert.deepEqual(dispatched, ["first"]);
});

test("local 缺省结算行为保持不变，且 external 接口拒绝 local 任务", async () => {
  const scheduler = new TaskScheduler({
    lanes: { normal: { concurrency: 2 } }
  });
  const handle = scheduler.submit({ run: async () => "local-result" });
  assert.equal(scheduler.get(handle.id)?.settlement, "local");
  assert.equal(await handle.promise, "local-result");
  assert.equal(handle.state, "succeeded");
  assert.throws(
    () => scheduler.settleExternal(handle.id, "failed", new Error("nope")),
    (error) => expectCode(error, "INVALID_ARGUMENT")
  );
});