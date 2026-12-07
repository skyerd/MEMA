import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CoreError } from "../packages/common/src/errors.js";
import { TaskScheduler } from "../packages/core/src/scheduler.js";
import { WorkerProcess } from "../packages/runtime/src/process-supervisor.js";
import type {
  TaskCancelAck,
  TaskCancelParams,
  TaskRunAck,
  TaskRunParams,
  TaskSubmitParams
} from "../packages/runtime/src/ipc-protocol.js";
import {
  WorkerTaskBridge,
  type WorkerTaskBridgeLimits
} from "../packages/runtime/src/worker-task-bridge.js";
import type { WorkerPrincipal } from "../packages/runtime/src/worker-principal.js";
import type { Manifest } from "../packages/spec/src/types.js";
import { createPluginManifest, expectCode } from "./helpers.js";

const PACKAGE_ID = "org.test.plugins.taskworker";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await delay(5);
  }
  assert.ok(condition(), "condition was not observed before timeout");
}

function principalFor(): WorkerPrincipal {
  return {
    installationId: "installation-1",
    pluginInstanceId: "instance-1",
    packageId: PACKAGE_ID,
    subjectId: "user-1",
    generationId: "generation-1",
    workerId: "worker-1",
    sessionId: "session-1",
    revocationEpoch: 0
  };
}

interface HarnessOptions {
  deliverRun?: (params: TaskRunParams) => Promise<TaskRunAck>;
  deliverCancel?: (params: TaskCancelParams) => Promise<TaskCancelAck>;
  terminate?: (reason: string) => Promise<void> | void;
  assertActive?: () => void;
  limits?: Partial<WorkerTaskBridgeLimits>;
  epoch?: number;
}

interface Harness {
  bridge: WorkerTaskBridge;
  scheduler: TaskScheduler;
  principal: WorkerPrincipal;
  runCalls: TaskRunParams[];
  cancelCalls: TaskCancelParams[];
  counters: { terminated: number };
  setEpoch: (value: number) => void;
}

function createHarness(options: HarnessOptions = {}): Harness {
  const scheduler = new TaskScheduler({
    lanes: {
      control: { concurrency: 1, maxQueue: 16 },
      normal: { concurrency: 4, maxQueue: 16 }
    }
  });
  const runCalls: TaskRunParams[] = [];
  const cancelCalls: TaskCancelParams[] = [];
  const counters = { terminated: 0 };
  let epoch = options.epoch ?? 0;
  let taskSequence = 0;
  const bridge = new WorkerTaskBridge({
    principal: principalFor(),
    scheduler,
    assertActive: options.assertActive ?? (() => undefined),
    getRevocationEpoch: () => epoch,
    deliverRun:
      options.deliverRun ??
      (async (params) => {
        runCalls.push(params);
        return {
          taskId: params.taskId,
          executionId: params.executionId,
          accepted: true,
          duplicate: false
        };
      }),
    deliverCancel: async (params: TaskCancelParams): Promise<TaskCancelAck> => {
      cancelCalls.push(params);
      return options.deliverCancel
        ? options.deliverCancel(params)
        : { taskId: params.taskId, accepted: true };
    },
    terminateWorker: async (reason) => {
      counters.terminated += 1;
      await options.terminate?.(reason);
    },
    idFactory: () => `task-preallocated-${String(++taskSequence).padStart(4, "0")}`,
    limits: options.limits
  });
  return {
    bridge,
    scheduler,
    principal: principalFor(),
    runCalls,
    cancelCalls,
    counters,
    setEpoch: (value: number) => {
      epoch = value;
    }
  };
}

function submitParams(overrides: Partial<TaskSubmitParams> = {}): TaskSubmitParams {
  return {
    runKey: "run-0001",
    idempotencyKey: "idem-0001",
    lane: "control",
    timeoutMs: 5_000,
    ...overrides
  };
}

function settleParams(
  taskId: string,
  executionId: string,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    taskId,
    executionId,
    outcome: "succeeded",
    result: { value: 1 },
    terminalDigest: "terminal-digest-0001",
    lastProgressSequence: 0,
    ...overrides
  };
}

test("IPC 参数只出现 runKey 与 taskId，不含 run 函数；同幂等键同摘要只入队一次", async () => {
  const harness = createHarness();
  try {
    const first = await harness.bridge.submit(
      submitParams({ metadata: { purpose: "unit" } })
    );
    await waitFor(() => harness.runCalls.length === 1);
    const runParams = harness.runCalls[0]!;
    assert.deepEqual(Object.keys(runParams).sort(), [
      "executionId",
      "runKey",
      "taskId",
      "timeoutMs"
    ]);
    assert.equal(runParams.taskId, first.taskId);
    assert.equal(runParams.runKey, "run-0001");
    assert.equal(JSON.stringify(runParams).includes("function"), false);

    const again = await harness.bridge.submit(
      submitParams({ metadata: { purpose: "unit" } })
    );
    assert.equal(again.taskId, first.taskId, "same idempotency key must return the original record");
    assert.equal(harness.scheduler.stats().control.submitted, 1);

    await assert.rejects(
      () => harness.bridge.submit(submitParams({ priority: 9 })),
      (error) => expectCode(error, "IDEMPOTENCY_KEY_REUSED")
    );

    const settled = harness.bridge.settle(
      settleParams(first.taskId, first.executionId, {
        outcome: "succeeded",
        result: { value: 1 },
        terminalDigest: "digest-first"
      })
    );
    assert.equal(settled.state, "succeeded");
    assert.equal(harness.bridge.get({ taskId: first.taskId }).outcome, "known");
  } finally {
    harness.bridge.dispose();
  }
});

test("缺少 idempotencyKey 明确失败", async () => {
  const harness = createHarness();
  try {
    await assert.rejects(
      () => harness.bridge.submit({ runKey: "run-missing" }),
      (error) => expectCode(error, "TASK_IDEMPOTENCY_KEY_REQUIRED")
    );
  } finally {
    harness.bridge.dispose();
  }
});

test("queued 取消立即 cancelled 且绝不发送 task.run", async () => {
  const harness = createHarness();
  try {
    const first = await harness.bridge.submit(submitParams({ runKey: "run-a", idempotencyKey: "idem-a" }));
    await waitFor(() => harness.runCalls.length === 1);
    const second = await harness.bridge.submit(
      submitParams({ runKey: "run-b", idempotencyKey: "idem-b" })
    );
    assert.equal(harness.runCalls.length, 1);

    const ack = await harness.bridge.cancel({ taskId: second.taskId, reason: "never run" });
    assert.equal(ack.accepted, true);
    const record = harness.bridge.get({ taskId: second.taskId });
    assert.equal(record.state, "cancelled");
    assert.equal(record.outcome, "known");
    assert.equal(record.dispatchState, "not-dispatched");
    assert.equal(harness.runCalls.length, 1, "queued cancel must never dispatch task.run");

    harness.bridge.settle(
      settleParams(first.taskId, first.executionId, { terminalDigest: "digest-a" })
    );
  } finally {
    harness.bridge.dispose();
  }
});

test("running 取消进入 cancelling 并等待 Worker 终态，不提前宣称 known cancelled", async () => {
  const harness = createHarness();
  try {
    const task = await harness.bridge.submit(submitParams());
    await waitFor(() => {
      const record = harness.bridge.get({ taskId: task.taskId });
      return record.dispatchState === "accepted";
    });

    const ack = await harness.bridge.cancel({ taskId: task.taskId, reason: "user cancel" });
    assert.equal(ack.accepted, true);
    assert.equal(ack.state, "cancelling");
    assert.equal(harness.cancelCalls.length, 1);
    assert.equal(harness.counters.terminated, 0);

    let record = harness.bridge.get({ taskId: task.taskId });
    assert.equal(record.state, "cancelling");
    assert.equal(record.outcome, "known");
    await delay(20);
    assert.equal(harness.bridge.get({ taskId: task.taskId }).state, "cancelling");

    harness.bridge.settle(
      settleParams(task.taskId, task.executionId, {
        outcome: "cancelled",
        result: null,
        error: { code: "TASK_CANCELLED", message: "cancelled by worker" },
        terminalDigest: "digest-cancelled"
      })
    );
    record = harness.bridge.get({ taskId: task.taskId });
    assert.equal(record.state, "cancelled");
    assert.equal(record.outcome, "known");
    assert.equal(harness.counters.terminated, 0);
  } finally {
    harness.bridge.dispose();
  }
});

test("Worker 忽略 abort 时取消宽限后终止，并标记 cancelled + unknown", async () => {
  const harness = createHarness({ limits: { cancelGraceMs: 25, runAckTimeoutMs: 500, maxRecords: 64 } });
  try {
    const task = await harness.bridge.submit(submitParams({ timeoutMs: 10_000 }));
    await waitFor(() => harness.bridge.get({ taskId: task.taskId }).dispatchState === "accepted");

    await harness.bridge.cancel({ taskId: task.taskId, reason: "ignore abort" });
    await waitFor(() => harness.counters.terminated === 1);
    const record = harness.bridge.get({ taskId: task.taskId });
    assert.equal(record.state, "cancelled");
    assert.equal(record.outcome, "unknown");

    const late = harness.bridge.settle(
      settleParams(task.taskId, task.executionId, {
        terminalDigest: "digest-late-after-kill"
      })
    );
    assert.equal(late.late, true);
    assert.equal(harness.bridge.get({ taskId: task.taskId }).state, "cancelled");
  } finally {
    harness.bridge.dispose();
  }
});

test("send 后失联为 unknown，未发送为 known，accepted 后崩溃为 unknown", async () => {
  const lostAfterSend = createHarness({
    deliverRun: async () => {
      throw new CoreError("WORKER_TIMEOUT", "no task.run ack after send");
    }
  });
  try {
    const task = await lostAfterSend.bridge.submit(submitParams());
    await waitFor(() => lostAfterSend.bridge.get({ taskId: task.taskId }).state === "failed");
    const record = lostAfterSend.bridge.get({ taskId: task.taskId });
    assert.equal(record.outcome, "unknown");
    assert.equal(record.dispatchState, "send-attempted");
    assert.equal(record.error?.code, "OPERATION_OUTCOME_UNKNOWN");
  } finally {
    lostAfterSend.bridge.dispose();
  }

  const neverSent = createHarness({
    deliverRun: async () => {
      throw new CoreError("WORKER_NOT_CONNECTED", "worker is gone before send");
    }
  });
  try {
    const task = await neverSent.bridge.submit(submitParams());
    await waitFor(() => neverSent.bridge.get({ taskId: task.taskId }).state === "failed");
    const record = neverSent.bridge.get({ taskId: task.taskId });
    assert.equal(record.outcome, "known");
    assert.equal(record.dispatchState, "not-dispatched");
  } finally {
    neverSent.bridge.dispose();
  }

  const crashed = createHarness();
  try {
    const task = await crashed.bridge.submit(submitParams());
    await waitFor(() => crashed.bridge.get({ taskId: task.taskId }).dispatchState === "accepted");
    crashed.bridge.workerExited("worker crashed");
    const record = crashed.bridge.get({ taskId: task.taskId });
    assert.equal(record.state, "failed");
    assert.equal(record.outcome, "unknown");
    assert.equal(record.error?.code, "OPERATION_OUTCOME_UNKNOWN");
  } finally {
    crashed.bridge.dispose();
  }
});

test("settled 后 Worker 退出保持确定结果", async () => {
  const harness = createHarness();
  try {
    const task = await harness.bridge.submit(submitParams());
    await waitFor(() => harness.bridge.get({ taskId: task.taskId }).dispatchState === "accepted");
    harness.bridge.settle(
      settleParams(task.taskId, task.executionId, {
        result: { answer: 42 },
        terminalDigest: "digest-settled-then-exit"
      })
    );
    harness.bridge.workerExited("worker exited after settle");
    const record = harness.bridge.get({ taskId: task.taskId });
    assert.equal(record.state, "succeeded");
    assert.equal(record.outcome, "known");
    assert.deepEqual(record.result, { answer: 42 });
  } finally {
    harness.bridge.dispose();
  }
});

test("超时先进入 timed-out + unknown，迟到成功只写 lateOutcome", async () => {
  const harness = createHarness({ limits: { cancelGraceMs: 25, runAckTimeoutMs: 500, maxRecords: 64 } });
  try {
    const task = await harness.bridge.submit(submitParams({ timeoutMs: 25 }));
    await waitFor(() => harness.bridge.get({ taskId: task.taskId }).state === "timed-out");
    const timedOut = harness.bridge.get({ taskId: task.taskId });
    assert.equal(timedOut.outcome, "unknown");
    assert.equal(timedOut.error?.code, "TASK_TIMEOUT");

    const late = harness.bridge.settle(
      settleParams(task.taskId, task.executionId, {
        outcome: "succeeded",
        result: { value: "late" },
        terminalDigest: "digest-late-success"
      })
    );
    assert.equal(late.late, true);
    const record = harness.bridge.get({ taskId: task.taskId });
    assert.equal(record.state, "timed-out", "late success must not overwrite timeout");
    assert.equal(record.outcome, "unknown");
    assert.deepEqual(
      (record.lateOutcome as { result?: { value?: string } } | undefined)?.result,
      { value: "late" }
    );
  } finally {
    harness.bridge.dispose();
  }
});

test("重复 settled 幂等，Worker 已报终态后不同终态拒绝", async () => {
  const harness = createHarness();
  try {
    const task = await harness.bridge.submit(submitParams());
    await waitFor(() => harness.bridge.get({ taskId: task.taskId }).dispatchState === "accepted");

    const first = harness.bridge.settle(
      settleParams(task.taskId, task.executionId, { terminalDigest: "digest-idempotent" })
    );
    assert.equal(first.duplicate, false);
    assert.equal(first.state, "succeeded");
    const duplicate = harness.bridge.settle(
      settleParams(task.taskId, task.executionId, { terminalDigest: "digest-idempotent" })
    );
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.state, "succeeded");

    assert.throws(
      () =>
        harness.bridge.settle(
          settleParams(task.taskId, task.executionId, {
            outcome: "failed",
            error: { code: "PLUGIN_ERROR", message: "changed" },
            terminalDigest: "digest-conflict"
          })
        ),
      (error) => expectCode(error, "TASK_TERMINAL_CONFLICT")
    );
    assert.throws(
      () =>
        harness.bridge.settle(
          settleParams(task.taskId, "exec-foreign-attempt", { terminalDigest: "digest-foreign" })
        ),
      (error) => expectCode(error, "TASK_EXECUTION_MISMATCH")
    );
  } finally {
    harness.bridge.dispose();
  }
});

test("撤销纪元变化阻止新 task.run 下发", async () => {
  const harness = createHarness();
  try {
    const first = await harness.bridge.submit(submitParams({ runKey: "run-old", idempotencyKey: "idem-old" }));
    await waitFor(() => harness.runCalls.length === 1);
    const blocked = await harness.bridge.submit(
      submitParams({ runKey: "run-blocked", idempotencyKey: "idem-blocked" })
    );
    assert.equal(harness.runCalls.length, 1, "second task must still be queued");

    harness.setEpoch(1);
    harness.bridge.settle(
      settleParams(first.taskId, first.executionId, { terminalDigest: "digest-old" })
    );
    await waitFor(() => harness.bridge.get({ taskId: blocked.taskId }).state === "failed");
    const record = harness.bridge.get({ taskId: blocked.taskId });
    assert.equal(record.outcome, "known");
    assert.equal(record.dispatchState, "not-dispatched");
    assert.ok(!harness.runCalls.some((call) => call.taskId === blocked.taskId));
    assert.equal(harness.runCalls.length, 1);
  } finally {
    harness.bridge.dispose();
  }
});

test("进度只接受当前 executionId，sequence 单调且 percent 不倒退，终态后忽略", async () => {
  const harness = createHarness();
  try {
    const task = await harness.bridge.submit(submitParams());
    await waitFor(() => harness.bridge.get({ taskId: task.taskId }).dispatchState === "accepted");

    const progress = (overrides: Record<string, unknown>) =>
      harness.bridge.receiveProgress({
        taskId: task.taskId,
        executionId: task.executionId,
        progressSequence: 1,
        update: { percent: 10, message: "started" },
        ...overrides
      });

    assert.equal(progress({}), true);
    assert.equal(progress({ progressSequence: 2, update: { percent: 20 } }), true);
    assert.equal(progress({ progressSequence: 2, update: { percent: 30 } }), false);
    assert.throws(
      () => progress({ progressSequence: 3, update: { percent: 15 } }),
      (error) => expectCode(error, "TASK_PROGRESS_INVALID")
    );
    assert.throws(
      () => progress({ progressSequence: 4, executionId: "exec-wrong-attempt" }),
      (error) => expectCode(error, "TASK_PROGRESS_INVALID")
    );
    assert.equal(harness.bridge.get({ taskId: task.taskId }).lastProgressSequence, 2);

    harness.bridge.settle(
      settleParams(task.taskId, task.executionId, {
        terminalDigest: "digest-progress-done",
        lastProgressSequence: 2
      })
    );
    assert.equal(progress({ progressSequence: 5, update: { percent: 90 } }), false);
  } finally {
    harness.bridge.dispose();
  }
});

async function withPluginDirectory<T>(
  moduleSource: string,
  callback: (directory: string) => Promise<T>
): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "insertall-task-bridge-"));
  try {
    await writeFile(join(directory, "plugin.mjs"), moduleSource, "utf8");
    return await callback(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function integrationManifest(toolIds: string[]): Manifest {
  return createPluginManifest({
    id: PACKAGE_ID,
    runtime: { id: "org.insertall.runtime.worker", version: "^1.0.0" },
    provides: {
      tools: toolIds.map((id) => ({
        id,
        capabilityApi: "1.0",
        permission: "notes.write",
        interaction: "interactive",
        sideEffect: "read",
        idempotent: true
      })),
      resources: [],
      events: []
    }
  });
}

test("真实 Worker：submit 异步返回 handle，本地 run 经 task.run/settled 与 progress 闭环", async () => {
  const moduleSource = `
export function activate(context) {
  return {
    tools: {
      "${PACKAGE_ID}.submit": async () => {
        const handle = await context.tasks.submit({
          idempotencyKey: "integration-key-0001",
          timeoutMs: 5000,
          metadata: { purpose: "integration" },
          run: async ({ taskId, executionId, progress }) => {
            progress({ percent: 5, message: "started" });
            await new Promise((resolve) => setTimeout(resolve, 140));
            progress({ percent: 60, message: "half", data: { taskId, executionId } });
            await new Promise((resolve) => setTimeout(resolve, 140));
            return { value: 42, taskId };
          }
        });
        return { taskId: handle.taskId, runKey: handle.runKey };
      }
    },
    resources: {}
  };
}
`;
  const scheduler = new TaskScheduler({
    lanes: { normal: { concurrency: 2, maxQueue: 16 } }
  });
  await withPluginDirectory(moduleSource, async (directory) => {
    const worker = new WorkerProcess({
      manifest: integrationManifest([`${PACKAGE_ID}.submit`]),
      packageRoot: directory,
      entryModule: join(directory, "plugin.mjs"),
      taskHost: { scheduler, limits: { cancelGraceMs: 100 } }
    });
    try {
      await worker.start();
      await worker.activate();
      const bridge = worker.taskBridge;
      assert.ok(bridge);
      const submitted = (await worker.invokeTool(`${PACKAGE_ID}.submit`, {})) as {
        taskId: string;
        runKey: string;
      };
      assert.match(submitted.runKey, /^run-/);

      await waitFor(() => bridge.get({ taskId: submitted.taskId }).state === "succeeded");
      const record = bridge.get({ taskId: submitted.taskId });
      assert.equal(record.outcome, "known");
      assert.equal(record.dispatchState, "settled");
      assert.deepEqual(record.result, { value: 42, taskId: submitted.taskId });
      assert.ok(record.lastProgressSequence >= 2);

      await worker.terminate("test exit after settle");
      assert.equal(bridge.get({ taskId: submitted.taskId }).state, "succeeded");
    } finally {
      await worker.terminate("test cleanup");
    }
  });
});

test("真实 Worker：忽略 AbortSignal 的任务在取消宽限后终止 Worker", async () => {
  const moduleSource = `
export function activate(context) {
  return {
    tools: {
      "${PACKAGE_ID}.submit-ignore-abort": async () => {
        const handle = await context.tasks.submit({
          idempotencyKey: "integration-ignore-abort-0001",
          timeoutMs: 10000,
          run: async () => new Promise(() => {})
        });
        return { taskId: handle.taskId };
      }
    },
    resources: {}
  };
}
`;
  const scheduler = new TaskScheduler({
    lanes: { normal: { concurrency: 2, maxQueue: 16 } }
  });
  await withPluginDirectory(moduleSource, async (directory) => {
    const worker = new WorkerProcess({
      manifest: integrationManifest([`${PACKAGE_ID}.submit-ignore-abort`]),
      packageRoot: directory,
      entryModule: join(directory, "plugin.mjs"),
      taskHost: { scheduler, limits: { cancelGraceMs: 60 } }
    });
    try {
      await worker.start();
      await worker.activate();
      const bridge = worker.taskBridge;
      assert.ok(bridge);
      const submitted = (await worker.invokeTool(`${PACKAGE_ID}.submit-ignore-abort`, {})) as {
        taskId: string;
      };
      await waitFor(() => bridge.get({ taskId: submitted.taskId }).dispatchState === "accepted");

      const ack = await bridge.cancel({ taskId: submitted.taskId, reason: "ignored abort" });
      assert.equal(ack.accepted, true);
      await waitFor(() => {
        const record = bridge.get({ taskId: submitted.taskId });
        return record.state === "cancelled" && record.outcome === "unknown";
      });
      await waitFor(() => ["failed", "stopped"].includes(worker.state));
      assert.equal(bridge.get({ taskId: submitted.taskId }).state, "cancelled");
    } finally {
      await worker.terminate("test cleanup");
    }
  });
});