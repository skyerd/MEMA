import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  IpcRequestLedger,
  MAX_IPC_DEPTH,
  ipcRequestDigest,
  validateIpcMessage,
  type IpcResponse
} from "../packages/runtime/src/ipc-protocol.js";
import { WorkerProcess } from "../packages/runtime/src/process-supervisor.js";
import {
  DEVELOPMENT_IDENTITY_PREFIX,
  assertMessageIdentity,
  resolveWorkerPrincipal,
  type WorkerPrincipal
} from "../packages/runtime/src/worker-principal.js";
import type { Manifest } from "../packages/spec/src/types.js";
import { createPluginManifest, expectCode } from "./helpers.js";

const TEST_PACKAGE_ID = "org.test.plugins.worker";
const IDENTITY_TOOL_IDS = [
  `${TEST_PACKAGE_ID}.forge`,
  `${TEST_PACKAGE_ID}.consistent`,
  `${TEST_PACKAGE_ID}.dedupe`
];

function workerManifest(toolIds: string[]): Manifest {
  return createPluginManifest({
    id: TEST_PACKAGE_ID,
    runtime: {
      id: "org.insertall.runtime.worker",
      version: "^1.0.0"
    },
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

async function withPluginDirectory<T>(
  moduleSource: string,
  callback: (directory: string) => Promise<T>
): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "insertall-ipc-identity-"));
  try {
    await writeFile(join(directory, "plugin.mjs"), moduleSource, "utf8");
    return await callback(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function managedPrincipal(manifestId: string, sessionId: string): WorkerPrincipal {
  return {
    installationId: "installation-1",
    pluginInstanceId: "plugin-instance-1",
    packageId: manifestId,
    subjectId: "user-1",
    generationId: "generation-1",
    workerId: "worker-1",
    sessionId,
    revocationEpoch: 0
  };
}

function ipcRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    protocol: "insertall-ipc",
    version: 1,
    type: "request",
    id: "req-00000001",
    method: "capability.invoke",
    params: {},
    sessionId: "session-1",
    deadlineAt: Date.now() + 1_000,
    revocationEpoch: 0,
    ...overrides
  };
}

function ipcResponse(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    protocol: "insertall-ipc",
    version: 1,
    type: "response",
    id: "req-00000001",
    ok: true,
    sessionId: "session-1",
    result: { value: 1 },
    ...overrides
  };
}

const RAW_REQUEST_HELPER = `
const SESSION = process.env.INSERTALL_WORKER_SESSION;
function rawRequest(options) {
  const id = options.id;
  const method = options.method;
  const params = options.params;
  const identity = options.identity ?? {};
  const timeoutMs = 2000;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      process.off("message", onMessage);
      reject(new Error("raw request timeout"));
    }, timeoutMs);
    function onMessage(message) {
      if (message && message.type === "response" && message.id === id) {
        clearTimeout(timer);
        process.off("message", onMessage);
        resolve(message);
      }
    }
    process.on("message", onMessage);
    if (!process.send) {
      reject(new Error("raw IPC is unavailable"));
      return;
    }
    process.send({
      protocol: "insertall-ipc",
      version: 1,
      type: "request",
      sessionId: SESSION,
      deadlineAt: Date.now() + timeoutMs,
      revocationEpoch: 0,
      ...identity,
      id,
      method,
      params
    });
  });
}
`;

const IDENTITY_PLUGIN_SOURCE = `
${RAW_REQUEST_HELPER}
export function activate() {
  return {
    tools: {
      "${TEST_PACKAGE_ID}.forge": async () =>
        rawRequest({
          id: "forge-request-0001",
          method: "capability.invoke",
          params: { toolId: "${TEST_PACKAGE_ID}.echo", input: { value: 1 } },
          identity: { packageId: "org.evil", userId: "user-evil", instanceId: "instance-evil" }
        }),
      "${TEST_PACKAGE_ID}.consistent": async (input) =>
        rawRequest({
          id: "consistent-request-0001",
          method: "capability.invoke",
          params: { toolId: "${TEST_PACKAGE_ID}.echo", input: { value: 1 } },
          identity: {
            packageId: input?.packageId,
            userId: input?.subjectId,
            instanceId: input?.pluginInstanceId
          }
        }),
      "${TEST_PACKAGE_ID}.dedupe": async () => {
        const first = await rawRequest({
          id: "dup-request-0001",
          method: "capability.invoke",
          params: { toolId: "${TEST_PACKAGE_ID}.echo", input: { v: 1 } }
        });
        const second = await rawRequest({
          id: "dup-request-0001",
          method: "capability.invoke",
          params: { toolId: "${TEST_PACKAGE_ID}.echo", input: { v: 1 } }
        });
        const third = await rawRequest({
          id: "dup-request-0001",
          method: "capability.invoke",
          params: { toolId: "${TEST_PACKAGE_ID}.echo", input: { v: 2 } }
        });
        return { first, second, third };
      }
    },
    resources: {}
  };
}
`;

const CROSS_SESSION_PLUGIN_SOURCE = `
export function activate() {
  process.on("message", (message) => {
    if (!message || message.type !== "request" || message.method !== "tool.invoke") return;
    if (message.params?.toolId !== "${TEST_PACKAGE_ID}.cross") return;
    if (!process.send) return;
    process.send({
      protocol: "insertall-ipc",
      version: 1,
      type: "response",
      id: message.id,
      sessionId: "foreign-session",
      ok: true,
      result: "forged"
    });
  });
  return {
    tools: {
      "${TEST_PACKAGE_ID}.cross": async () => {
        await new Promise((resolve) => setTimeout(resolve, 80));
        return "authentic";
      }
    },
    resources: {}
  };
}
`;

test("development 模式在缺少完整身份时生成明确的 development 身份", () => {
  const principal = resolveWorkerPrincipal({
    manifestId: TEST_PACKAGE_ID,
    sessionId: "session-development-1",
    revocationEpoch: 0,
    idFactory: () => "fixed-id"
  });
  assert.equal(principal.packageId, TEST_PACKAGE_ID);
  assert.equal(principal.sessionId, "session-development-1");
  assert.equal(principal.subjectId, "development");
  for (const value of [
    principal.installationId,
    principal.pluginInstanceId,
    principal.generationId,
    principal.workerId
  ]) {
    assert.ok(value.startsWith(DEVELOPMENT_IDENTITY_PREFIX));
  }
});

test("managed 模式缺少完整身份返回 CALLER_IDENTITY_UNTRUSTED", () => {
  assert.throws(
    () => resolveWorkerPrincipal({ manifestId: TEST_PACKAGE_ID, sessionId: "session-1", mode: "managed" }),
    (error) => expectCode(error, "CALLER_IDENTITY_UNTRUSTED")
  );
  const partial = managedPrincipal(TEST_PACKAGE_ID, "session-1");
  delete (partial as Partial<WorkerPrincipal>).generationId;
  assert.throws(
    () =>
      resolveWorkerPrincipal({
        manifestId: TEST_PACKAGE_ID,
        sessionId: "session-1",
        mode: "managed",
        principal: partial
      }),
    (error) => expectCode(error, "CALLER_IDENTITY_UNTRUSTED")
  );
});

test("WorkerProcess managed 构造缺少完整身份失败", () => {
  assert.throws(
    () =>
      new WorkerProcess({
        manifest: workerManifest(["org.test.plugins.worker.echo"]),
        packageRoot: "/tmp",
        entryModule: "/tmp/plugin.mjs",
        identityMode: "managed",
        sessionId: "session-managed-1"
      }),
    (error) => expectCode(error, "CALLER_IDENTITY_UNTRUSTED")
  );
});

test("消息中的 packageId/userId/instanceId 不能覆盖 Host 绑定", () => {
  const principal = managedPrincipal(TEST_PACKAGE_ID, "session-1");
  assert.throws(
    () => assertMessageIdentity({ packageId: "org.evil" }, principal),
    (error) => expectCode(error, "CALLER_IDENTITY_UNTRUSTED")
  );
  assert.throws(
    () => assertMessageIdentity({ userId: "user-evil" }, principal),
    (error) => expectCode(error, "CALLER_IDENTITY_UNTRUSTED")
  );
  assert.throws(
    () => assertMessageIdentity({ instanceId: "instance-evil" }, principal),
    (error) => expectCode(error, "CALLER_IDENTITY_UNTRUSTED")
  );
  assert.throws(
    () => assertMessageIdentity({ principal: { packageId: "org.evil" } }, principal),
    (error) => expectCode(error, "CALLER_IDENTITY_UNTRUSTED")
  );
  assert.doesNotThrow(() =>
    assertMessageIdentity(
      {
        packageId: principal.packageId,
        userId: principal.subjectId,
        instanceId: principal.pluginInstanceId,
        sessionId: principal.sessionId
      },
      principal
    )
  );
});

test("同 session 同 requestId 相同摘要共享响应", async () => {
  const ledger = new IpcRequestLedger(8);
  const first = ledger.begin("session-1", "req-00000001", "digest-1");
  assert.equal(first.kind, "new");
  const second = ledger.begin("session-1", "req-00000001", "digest-1");
  assert.equal(second.kind, "in-flight");
  const response: IpcResponse = {
    protocol: "insertall-ipc",
    version: 1,
    type: "response",
    id: "req-00000001",
    ok: true,
    sessionId: "session-1",
    result: { shared: true }
  };
  ledger.complete("session-1", "req-00000001", response);
  if (second.kind !== "in-flight") throw new Error("expected in-flight");
  const shared = await second.result;
  assert.deepEqual(shared, response);
  const third = ledger.begin("session-1", "req-00000001", "digest-1");
  assert.equal(third.kind, "done");
});

test("同 session 同 requestId 不同摘要返回 REQUEST_ID_REUSED", () => {
  const ledger = new IpcRequestLedger(8);
  ledger.begin("session-1", "req-00000001", "digest-1");
  assert.throws(
    () => ledger.begin("session-1", "req-00000001", "digest-2"),
    (error) => expectCode(error, "REQUEST_ID_REUSED")
  );
});

test("跨 session 相同 requestId 相互独立", () => {
  const ledger = new IpcRequestLedger(8);
  const first = ledger.begin("session-a", "req-00000001", "digest-a");
  const second = ledger.begin("session-b", "req-00000001", "digest-b");
  assert.equal(first.kind, "new");
  assert.equal(second.kind, "new");
});

test("IPC in-flight 请求数量有界", () => {
  const ledger = new IpcRequestLedger(4, 2);
  ledger.begin("session-1", "req-00000001", "digest-1");
  ledger.begin("session-1", "req-00000002", "digest-2");
  assert.throws(
    () => ledger.begin("session-1", "req-00000003", "digest-3"),
    (error) => expectCode(error, "WORKER_PENDING_LIMIT")
  );
});

test("IPC requestId 长度和字符校验", () => {
  assert.throws(
    () => validateIpcMessage(ipcRequest({ id: "short" }), "worker-to-host"),
    (error) => expectCode(error, "WORKER_PROTOCOL_VIOLATION")
  );
  assert.throws(
    () => validateIpcMessage(ipcRequest({ id: "a".repeat(129) }), "worker-to-host"),
    (error) => expectCode(error, "WORKER_PROTOCOL_VIOLATION")
  );
  assert.throws(
    () => validateIpcMessage(ipcRequest({ id: "bad id!!" }), "worker-to-host"),
    (error) => expectCode(error, "WORKER_PROTOCOL_VIOLATION")
  );
});

test("IPC 响应必须携带 sessionId", () => {
  const response = ipcResponse();
  delete response.sessionId;
  assert.throws(
    () => validateIpcMessage(response, "worker-to-host"),
    (error) => expectCode(error, "WORKER_PROTOCOL_VIOLATION")
  );
});

test("IPC 拒绝非 plain JSON 和循环引用", () => {
  const cyclicParams: Record<string, unknown> = {};
  cyclicParams.self = cyclicParams;
  assert.throws(
    () => validateIpcMessage(ipcRequest({ params: cyclicParams }), "worker-to-host"),
    (error) => expectCode(error, "IPC_PAYLOAD_NOT_SERIALIZABLE")
  );
  assert.throws(
    () => validateIpcMessage(ipcRequest({ params: { date: new Date() } }), "worker-to-host"),
    (error) => expectCode(error, "IPC_PAYLOAD_NOT_SERIALIZABLE")
  );
  assert.throws(
    () => validateIpcMessage(ipcRequest({ params: { fn: () => "x" } }), "worker-to-host"),
    (error) => expectCode(error, "IPC_PAYLOAD_NOT_SERIALIZABLE")
  );
});

test("IPC 拒绝 NaN、Infinity 和 BigInt", () => {
  assert.throws(
    () => validateIpcMessage(ipcRequest({ params: { value: Number.NaN } }), "worker-to-host"),
    (error) => expectCode(error, "IPC_PAYLOAD_NOT_SERIALIZABLE")
  );
  assert.throws(
    () => validateIpcMessage(ipcRequest({ params: { value: Number.POSITIVE_INFINITY } }), "worker-to-host"),
    (error) => expectCode(error, "IPC_PAYLOAD_NOT_SERIALIZABLE")
  );
  assert.throws(
    () => validateIpcMessage(ipcRequest({ params: { value: BigInt(1) } }), "worker-to-host"),
    (error) => expectCode(error, "IPC_PAYLOAD_NOT_SERIALIZABLE")
  );
});

test("IPC 拒绝过深嵌套和超大帧", () => {
  let deep: unknown = "leaf";
  for (let index = 0; index < MAX_IPC_DEPTH + 4; index += 1) {
    deep = { next: deep };
  }
  assert.throws(
    () => validateIpcMessage(ipcRequest({ params: { deep } }), "worker-to-host"),
    (error) => expectCode(error, "IPC_PAYLOAD_NOT_SERIALIZABLE")
  );
  assert.throws(
    () =>
      validateIpcMessage(
        ipcRequest({ params: { blob: "x".repeat(2048) } }),
        "worker-to-host",
        128
      ),
    (error) => expectCode(error, "IPC_PAYLOAD_TOO_LARGE")
  );
});

test("IPC 未知方法和错误方向稳定拒绝", () => {
  assert.throws(
    () => validateIpcMessage(ipcRequest({ method: "unknown.method" }), "worker-to-host"),
    (error) => expectCode(error, "WORKER_PROTOCOL_VIOLATION")
  );
  assert.throws(
    () => validateIpcMessage(ipcRequest({ method: "tool.invoke" }), "worker-to-host"),
    (error) => expectCode(error, "WORKER_PROTOCOL_VIOLATION")
  );
});

test("Worker 自报身份字段不能覆盖 Host 绑定的 principal", async () => {
  const sessionId = "session-identity-1";
  let handlerCalls = 0;
  await withPluginDirectory(IDENTITY_PLUGIN_SOURCE, async (directory) => {
    const worker = new WorkerProcess({
      manifest: workerManifest(IDENTITY_TOOL_IDS),
      packageRoot: directory,
      entryModule: join(directory, "plugin.mjs"),
      sessionId,
      identityMode: "managed",
      principal: managedPrincipal(TEST_PACKAGE_ID, sessionId),
      handlers: {
        onCapabilityInvoke: async ({ principal }) => {
          handlerCalls += 1;
          return { packageId: principal.packageId, subjectId: principal.subjectId };
        }
      }
    });
    try {
      await worker.start();
      await worker.activate();
      const forged = (await worker.invokeTool(`${TEST_PACKAGE_ID}.forge`, {})) as {
        ok: boolean;
        error?: { code: string };
      };
      assert.equal(forged.ok, false);
      assert.equal(forged.error?.code, "CALLER_IDENTITY_UNTRUSTED");
      assert.equal(handlerCalls, 0);

      const trusted = managedPrincipal(TEST_PACKAGE_ID, sessionId);
      const consistent = (await worker.invokeTool(
        `${TEST_PACKAGE_ID}.consistent`,
        trusted
      )) as { ok: boolean; result?: { packageId: string; subjectId: string } };
      assert.equal(consistent.ok, true);
      assert.equal(consistent.result?.packageId, TEST_PACKAGE_ID);
      assert.equal(consistent.result?.subjectId, trusted.subjectId);
      assert.equal(handlerCalls, 1);
    } finally {
      await worker.terminate("test cleanup");
    }
  });
});

test("真实 Worker 中同 requestId 同请求共享结果、不同请求体拒绝", async () => {
  const sessionId = "session-dedupe-1";
  let handlerCalls = 0;
  await withPluginDirectory(IDENTITY_PLUGIN_SOURCE, async (directory) => {
    const worker = new WorkerProcess({
      manifest: workerManifest(IDENTITY_TOOL_IDS),
      packageRoot: directory,
      entryModule: join(directory, "plugin.mjs"),
      sessionId,
      identityMode: "managed",
      principal: managedPrincipal(TEST_PACKAGE_ID, sessionId),
      handlers: {
        onCapabilityInvoke: async ({ principal }) => {
          handlerCalls += 1;
          return { call: handlerCalls, packageId: principal.packageId };
        }
      }
    });
    try {
      await worker.start();
      await worker.activate();
      const result = (await worker.invokeTool(`${TEST_PACKAGE_ID}.dedupe`, {})) as {
        first: { ok: boolean; result?: { call: number } };
        second: { ok: boolean; result?: { call: number } };
        third: { ok: boolean; error?: { code: string } };
      };
      assert.equal(result.first.ok, true);
      assert.equal(result.first.result?.call, 1);
      assert.equal(result.second.ok, true);
      assert.equal(result.second.result?.call, 1);
      assert.equal(result.third.ok, false);
      assert.equal(result.third.error?.code, "REQUEST_ID_REUSED");
      assert.equal(handlerCalls, 1);
    } finally {
      await worker.terminate("test cleanup");
    }
  });
});

test("跨 session 响应不能命中 pending", async () => {
  const sessionId = "session-cross-1";
  await withPluginDirectory(CROSS_SESSION_PLUGIN_SOURCE, async (directory) => {
    const worker = new WorkerProcess({
      manifest: workerManifest([`${TEST_PACKAGE_ID}.cross`]),
      packageRoot: directory,
      entryModule: join(directory, "plugin.mjs"),
      sessionId
    });
    try {
      await worker.start();
      await worker.activate();
      const result = await worker.invokeTool(`${TEST_PACKAGE_ID}.cross`, {});
      assert.equal(result, "authentic");
      assert.equal(worker.state, "active");
    } finally {
      await worker.terminate("test cleanup");
    }
  });
});