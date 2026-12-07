import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkerProcess } from "../packages/runtime/src/process-supervisor.js";
import { validateIpcMessage } from "../packages/runtime/src/ipc-protocol.js";
import { HardenedOsIsolation } from "../packages/runtime/src/os-isolation-adapter.js";
import type { Manifest } from "../packages/spec/src/types.js";
import { createPluginManifest, expectCode } from "./helpers.js";

function workerManifest(toolIds: string[], resourceIds: string[] = []): Manifest {
  return createPluginManifest({
    id: "org.test.plugins.worker",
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
      resources: resourceIds.map((id) => ({
        id,
        capabilityApi: "1.0",
        permission: "notes.read"
      })),
      events: []
    }
  });
}

async function withPluginDirectory<T>(
  moduleSource: string,
  callback: (directory: string) => Promise<T>
): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "insertall-worker-"));
  try {
    await writeFile(join(directory, "plugin.mjs"), moduleSource, "utf8");
    return await callback(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("Worker 子进程完成初始化、激活、Tool 和 Resource 调用", async () => {
  const moduleSource = `
export function activate(context) {
  return {
    tools: {
      "org.test.plugins.worker.echo": async (input) => ({ echo: input?.message ?? null }),
      "org.test.plugins.worker.env": async () => ({
        nodeOptions: process.env.NODE_OPTIONS ?? null,
        home: process.env.HOME ?? null,
        leakedSecret: process.env.TEST_SECRET ?? null
      })
    },
    resources: {
      "org.test.plugins.worker.status": async (uri) => ({ uri, ready: true })
    }
  };
}
`;
  await withPluginDirectory(moduleSource, async (directory) => {
    const previousOptions = process.env.NODE_OPTIONS;
    const previousSecret = process.env.TEST_SECRET;
    process.env.NODE_OPTIONS = "--require /definitely/not/loaded.js";
    process.env.TEST_SECRET = "host-secret";
    const worker = new WorkerProcess({
      manifest: workerManifest(
        ["org.test.plugins.worker.echo", "org.test.plugins.worker.env"],
        ["org.test.plugins.worker.status"]
      ),
      packageRoot: directory,
      entryModule: join(directory, "plugin.mjs")
    });
    try {
      await worker.start();
      const active = await worker.activate();
      assert.deepEqual(active.tools, [
        "org.test.plugins.worker.echo",
        "org.test.plugins.worker.env"
      ]);
      assert.deepEqual(await worker.invokeTool("org.test.plugins.worker.echo", { message: "hello" }), {
        echo: "hello"
      });
      const env = (await worker.invokeTool("org.test.plugins.worker.env", {})) as {
        nodeOptions: string | null;
        home: string | null;
        leakedSecret: string | null;
      };
      assert.equal(env.nodeOptions, null);
      assert.equal(env.leakedSecret, null);
      assert.match(env.home ?? "", /insertall-worker-/);
      const resource = await worker.readResource(
        "org.test.plugins.worker.status",
        "capability/org.test.plugins.worker.status"
      );
      assert.deepEqual(resource, {
        uri: "capability/org.test.plugins.worker.status",
        ready: true
      });
    } finally {
      await worker.shutdown();
      if (previousOptions === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = previousOptions;
      if (previousSecret === undefined) delete process.env.TEST_SECRET;
      else process.env.TEST_SECRET = previousSecret;
    }
  });
});

test("Worker 返回的 handler 必须与 Manifest 完全一致", async () => {
  const moduleSource = `
export function activate() {
  return {
    tools: {
      "org.test.plugins.worker.other": async () => "wrong"
    },
    resources: {}
  };
}
`;
  await withPluginDirectory(moduleSource, async (directory) => {
    const worker = new WorkerProcess({
      manifest: workerManifest(["org.test.plugins.worker.echo"]),
      packageRoot: directory,
      entryModule: join(directory, "plugin.mjs")
    });
    try {
      await worker.start();
      await assert.rejects(
        () => worker.activate(),
        (error) => expectCode(error, "WORKER_HANDLER_MISMATCH")
      );
    } finally {
      await worker.terminate("handler mismatch");
    }
  });
});

test("Worker Tool 超时返回 WORKER_TIMEOUT 并终止实例", async () => {
  const moduleSource = `
export function activate() {
  return {
    tools: {
      "org.test.plugins.worker.blocked": async () => new Promise(() => {})
    },
    resources: {}
  };
}
`;
  await withPluginDirectory(moduleSource, async (directory) => {
    const worker = new WorkerProcess({
      manifest: workerManifest(["org.test.plugins.worker.blocked"]),
      packageRoot: directory,
      entryModule: join(directory, "plugin.mjs")
    });
    try {
      await worker.start();
      await worker.activate();
      await assert.rejects(
        () => worker.invokeTool("org.test.plugins.worker.blocked", {}, 30),
        (error) => expectCode(error, "WORKER_TIMEOUT")
      );
      await new Promise((resolve) => setTimeout(resolve, 80));
      assert.ok(["failed", "stopped"].includes(worker.state));
    } finally {
      await worker.terminate("test cleanup");
    }
  });
});

test("IPC 协议限制消息方向、大小和可序列化值", () => {
  assert.throws(
    () =>
      validateIpcMessage(
        {
          protocol: "insertall-ipc",
          version: 1,
          type: "request",
          id: "1",
          method: "plugin.activate",
          sessionId: "s",
          deadlineAt: Date.now() + 1000,
          revocationEpoch: 0
        },
        "worker-to-host"
      ),
    (error) => expectCode(error, "WORKER_PROTOCOL_VIOLATION")
  );
  assert.throws(
    () =>
      validateIpcMessage(
        {
          protocol: "insertall-ipc",
          version: 1,
          type: "event",
          event: "runtime.ready",
          sessionId: "s",
          payload: "x".repeat(2000)
        },
        "worker-to-host",
        100
      ),
    (error) => expectCode(error, "IPC_PAYLOAD_TOO_LARGE")
  );
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  assert.throws(
    () => validateIpcMessage(cyclic, "worker-to-host"),
    (error) => expectCode(error, "IPC_PAYLOAD_NOT_SERIALIZABLE")
  );
});

test("Hardened OS 适配器不可用时失败关闭", async () => {
  await assert.rejects(
    () => new HardenedOsIsolation().assertAvailable(),
    (error) => expectCode(error, "SANDBOX_PROFILE_UNAVAILABLE")
  );
});
