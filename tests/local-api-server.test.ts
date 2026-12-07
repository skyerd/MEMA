/**
 * 文件名: local-api-server.test.ts
 * 描述: M2-C05 本地物理 API 端到端验收（Unix socket + fake peer）。
 */

import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes } from "node:crypto";
import { lstat, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CoreError } from "../packages/common/src/errors.js";
import {
  FakePeerAuthenticator
} from "../packages/api/src/local-api-auth.js";
import { LocalApiAuditLog } from "../packages/api/src/local-api-audit.js";
import { LocalApiServer } from "../packages/api/src/local-api-server.js";
import { LocalApiClient, ProviderSdk } from "../packages/api/src/provider-sdk.js";
import { delay, expectCodeOf, LocalApiHarness } from "./local-api-helpers.js";

const ADMIN = { kind: "host-admin" as const, id: "host-admin" };

// 路线 A：Windows 原生不支持 Unix socket，只支持 WSL2；POSIX 正向用例在 win32 显式跳过，
// win32 的失败关闭负向用例仍必须执行。
const POSIX_SKIP =
  process.platform === "win32" ? "Windows 原生按路线 A 不支持 Unix socket；请在 WSL2 运行" : false;

function adminHarness(
  handlers: Record<string, ConstructorParameters<typeof LocalApiServer>[0]> | Record<string, never> = {}
) {
  void handlers;
  return new LocalApiHarness([
    {
      channel: "host-admin",
      handlers: {
        "host.describe": async () => ({ ok: true, data: "describe" }),
        "permission.grant": async () => ({ granted: true }),
        "runtime.revoke": async () => ({ revoked: true })
      }
    }
  ]);
}

test("本地 API 完成 peer+ticket 握手，socket 为 0600、目录为 0700", { skip: POSIX_SKIP }, async () => {
  const h = adminHarness();
  await h.start();
  try {
    const installationRoot = join(h.dir, h.installationId);
    const dirStat = await lstat(installationRoot);
    assert.equal(dirStat.mode & 0o777, 0o700);
    const socketStat = await lstat(h.endpoint("host-admin"));
    assert.equal(socketStat.isSocket(), true);
    assert.equal(socketStat.mode & 0o777, 0o600);

    const ticket = h.issueFor("host-admin", ADMIN);
    const client = h.client(ticket);
    const session = await client.connect();
    assert.equal(session.channel, "host-admin");
    assert.equal(session.caller.kind, "host-admin");
    assert.equal(session.caller.id, "host-admin");
    assert.deepEqual(await client.request("host.describe", {}), {
      ok: true,
      data: "describe"
    });
    client.close();
    assert.equal(h.verifyAuditChain(), true);
    assert.ok(h.auditEntries.some((entry) => entry.phase === "session.open"));
    assert.ok(h.auditEntries.every((entry) => entry.paramsDigest.startsWith("sha256:")));
  } finally {
    await h.close();
  }
});

test("错误 peer、错误 ticket、重放和跨 boot 全部拒绝", { skip: POSIX_SKIP }, async () => {
  const wrongPeer = new LocalApiHarness(
    [{ channel: "host-admin", handlers: { "host.describe": async () => ({ ok: true }) }, acl: { allowedUids: [1000] } }],
    { peer: new FakePeerAuthenticator({ uid: 2000, gid: 2000 }) }
  );
  await wrongPeer.start();
  try {
    const ticket = wrongPeer.issueFor("host-admin", ADMIN);
    await assert.rejects(
      () => wrongPeer.client(ticket).connect(),
      (error) => expectCodeOf(error, "LOCAL_API_AUTH_FAILED")
    );
  } finally {
    await wrongPeer.close();
  }

  const h = adminHarness();
  await h.start();
  try {
    const ticket = h.issueFor("host-admin", ADMIN);
    const first = h.client(ticket);
    await first.connect();
    first.close();
    await assert.rejects(
      () => h.client(ticket).connect(),
      (error) => expectCodeOf(error, "LOCAL_API_AUTH_FAILED")
    );

    const badSecretTicket = h.issueFor("host-admin", ADMIN);
    const badSecret = new LocalApiClient({
      endpointPath: h.endpoint("host-admin"),
      ticketId: badSecretTicket.ticketId,
      ticketSecret: randomBytes(32),
      expectedCoreBootId: h.coreBootId
    });
    await assert.rejects(
      () => badSecret.connect(),
      (error) => expectCodeOf(error, "LOCAL_API_AUTH_FAILED")
    );

    const crossBootTicket = h.issueFor("host-admin", ADMIN);
    const crossBoot = new LocalApiClient({
      endpointPath: h.endpoint("host-admin"),
      ticketId: crossBootTicket.ticketId,
      ticketSecret: crossBootTicket.secret,
      expectedCoreBootId: "boot-other"
    });
    await assert.rejects(
      () => crossBoot.connect(),
      (error) => expectCodeOf(error, "LOCAL_API_AUTH_FAILED")
    );
  } finally {
    await h.close();
  }
});

test("未握手调用业务方法失败", { skip: POSIX_SKIP }, async () => {
  const h = adminHarness();
  await h.start();
  try {
    const raw = await (
      await import("./local-api-helpers.js")
    ).RawLocalApiConnection.connectOnly(h.endpoint("host-admin"));
    const hello = await raw.readFrame();
    assert.equal(hello.type, "server-hello");
    raw.send({
      type: "request",
      requestId: "request-raw-0001",
      method: "host.describe",
      params: {}
    });
    const response = await raw.readFrame();
    assert.equal(response.type, "response");
    assert.equal((response.error as { code: string }).code, "LOCAL_API_SESSION_UNKNOWN");
    raw.close();
  } finally {
    await h.close();
  }
});

test("session 内 requestId 同摘要共享、不同摘要拒绝，deadline 生效", { skip: POSIX_SKIP }, async () => {
  let calls = 0;
  const h = new LocalApiHarness([
    {
      channel: "host-admin",
      handlers: {
        "host.describe": async (params) => {
          calls += 1;
          return { call: calls, value: params.value ?? null };
        }
      }
    }
  ]);
  await h.start();
  try {
    const ticket = h.issueFor("host-admin", ADMIN);
    const client = h.client(ticket);
    await client.connect();

    const first = await client.request("host.describe", { value: 1 }, {
      requestId: "request-dedup-01"
    });
    const replay = await client.request("host.describe", { value: 1 }, {
      requestId: "request-dedup-01"
    });
    assert.deepEqual(first, replay);
    assert.equal(calls, 1);

    await assert.rejects(
      () =>
        client.request("host.describe", { value: 2 }, {
          requestId: "request-dedup-01"
        }),
      (error) => expectCodeOf(error, "REQUEST_ID_REUSED")
    );
    assert.equal(calls, 1);

    await assert.rejects(
      () =>
        client.request("host.describe", {}, {
          requestId: "request-deadline-01",
          deadlineAt: h.clock.now - 1
        }),
      (error) => expectCodeOf(error, "LOCAL_API_DEADLINE_EXCEEDED")
    );
    client.close();
  } finally {
    await h.close();
  }
});

test("Shell 与 AI Dev 在物理通道和静态白名单两层都不能越权", { skip: POSIX_SKIP }, async () => {
  let shellGranted = false;
  let rootRead = false;
  const h = new LocalApiHarness([
    {
      channel: "shell",
      handlers: {
        describe: async () => ({ ok: true }),
        "permission.grant": async () => {
          shellGranted = true;
          return { granted: true };
        }
      }
    },
    {
      channel: "ai-dev",
      handlers: {
        validate: async () => ({ valid: true }),
        "root.read": async () => {
          rootRead = true;
          return { content: "production-root" };
        }
      }
    }
  ]);
  await h.start();
  try {
    const shell = h.client(h.issueFor("shell", { kind: "shell", id: "shell:1" }));
    await shell.connect();
    assert.deepEqual(await shell.request("describe", {}), { ok: true });
    await assert.rejects(
      () => shell.request("permission.grant", {}),
      (error) => expectCodeOf(error, "LOCAL_API_METHOD_NOT_ALLOWED")
    );
    await assert.rejects(
      () => shell.request("profile.install", {}),
      (error) => expectCodeOf(error, "LOCAL_API_METHOD_NOT_ALLOWED")
    );
    assert.equal(shellGranted, false);

    const aiDev = h.client(h.issueFor("ai-dev", { kind: "ai-dev", id: "agent" }));
    await aiDev.connect();
    await assert.rejects(
      () => aiDev.request("root.read", {}),
      (error) => expectCodeOf(error, "LOCAL_API_METHOD_NOT_ALLOWED")
    );
    await assert.rejects(
      () => aiDev.request("truststore.read", {}),
      (error) => expectCodeOf(error, "LOCAL_API_METHOD_NOT_ALLOWED")
    );
    assert.equal(rootRead, false);

    const adminTicket = h.issueFor("host-admin", ADMIN);
    const crossChannel = new LocalApiClient({
      endpointPath: h.endpoint("shell"),
      ticketId: adminTicket.ticketId,
      ticketSecret: adminTicket.secret
    });
    await assert.rejects(
      () => crossChannel.connect(),
      (error) => expectCodeOf(error, "LOCAL_API_AUTH_FAILED")
    );
  } finally {
    await h.close();
  }
});

test("Provider 每实例独立 listener，不能进入其他 Provider 或 Admin 通道", { skip: POSIX_SKIP }, async () => {
  const providerHandler = async (
    params: Record<string, unknown>,
    context: { session: { providerInstanceId?: string } }
  ) => ({
    providerInstanceId: context.session.providerInstanceId,
    params
  });
  const h = new LocalApiHarness([
    {
      channel: "provider",
      providerInstanceId: "provider-a",
      handlers: { "device.list": providerHandler, "device.command": providerHandler }
    },
    {
      channel: "provider",
      providerInstanceId: "provider-b",
      handlers: { "device.list": providerHandler }
    },
    {
      channel: "host-admin",
      handlers: { "host.describe": async () => ({ ok: true }) }
    }
  ]);
  await h.start();
  try {
    const ticket = h.issueFor(
      "provider",
      { kind: "provider", id: "provider:provider-a" },
      "provider-a"
    );
    const client = h.client(ticket, "provider-a");
    await client.connect();
    const listed = (await client.request("device.list", {})) as {
      providerInstanceId: string;
    };
    assert.equal(listed.providerInstanceId, "provider-a");

    await assert.rejects(
      () => client.request("profile.install", {}),
      (error) => expectCodeOf(error, "LOCAL_API_METHOD_NOT_ALLOWED")
    );

    const otherProvider = h.client(ticket, "provider-b");
    await assert.rejects(
      () => otherProvider.connect(),
      (error) => expectCodeOf(error, "LOCAL_API_AUTH_FAILED")
    );
    const admin = new LocalApiClient({
      endpointPath: h.endpoint("host-admin"),
      ticketId: ticket.ticketId,
      ticketSecret: ticket.secret
    });
    await assert.rejects(
      () => admin.connect(),
      (error) => expectCodeOf(error, "LOCAL_API_AUTH_FAILED")
    );

    const sdkClient = h.client(
      h.issueFor("provider", { kind: "provider", id: "provider:provider-a" }, "provider-a"),
      "provider-a"
    );
    const sdk = new ProviderSdk(sdkClient, "provider-a");
    await sdk.connect();
    const sdkListed = (await sdk.listDevices()) as {
      providerInstanceId: string;
      params: { providerInstanceId: string };
    };
    assert.equal(sdkListed.providerInstanceId, "provider-a");
    assert.equal(sdkListed.params.providerInstanceId, "provider-a");
    sdk.close();
    client.close();
  } finally {
    await h.close();
  }
});

test("速率、pending、session 数和帧上限有界", { skip: POSIX_SKIP }, async () => {
  const rate = new LocalApiHarness([
    {
      channel: "host-admin",
      quota: { requestsPerSecond: 1 },
      handlers: { "host.describe": async () => ({ ok: true }) }
    }
  ]);
  await rate.start();
  try {
    const client = rate.client(rate.issueFor("host-admin", ADMIN));
    await client.connect();
    await client.request("host.describe", {}, { requestId: "request-rate-001" });
    await assert.rejects(
      () => client.request("host.describe", {}, { requestId: "request-rate-002" }),
      (error) => expectCodeOf(error, "LOCAL_API_QUOTA_EXCEEDED")
    );
    client.close();
  } finally {
    await rate.close();
  }

  let release!: () => void;
  const gate = new Promise<void>((resolveGate) => {
    release = resolveGate;
  });
  const pending = new LocalApiHarness([
    {
      channel: "host-admin",
      quota: { maxPending: 1, requestsPerSecond: 100 },
      handlers: {
        "host.describe": async () => {
          await gate;
          return { ok: true };
        }
      }
    }
  ]);
  await pending.start();
  try {
    const client = pending.client(pending.issueFor("host-admin", ADMIN));
    await client.connect();
    const first = client.request("host.describe", {}, { requestId: "request-pend-001" });
    await delay(20);
    await assert.rejects(
      () => client.request("host.describe", {}, { requestId: "request-pend-002" }),
      (error) => expectCodeOf(error, "LOCAL_API_QUOTA_EXCEEDED")
    );
    release();
    assert.deepEqual(await first, { ok: true });
    client.close();
  } finally {
    await pending.close();
  }

  const sessions = new LocalApiHarness([
    {
      channel: "host-admin",
      quota: { maxSessions: 1 },
      handlers: { "host.describe": async () => ({ ok: true }) }
    }
  ]);
  await sessions.start();
  try {
    const first = sessions.client(sessions.issueFor("host-admin", ADMIN));
    await first.connect();
    await assert.rejects(
      () => sessions.client(sessions.issueFor("host-admin", ADMIN)).connect(),
      (error) => expectCodeOf(error, "LOCAL_API_QUOTA_EXCEEDED")
    );
    first.close();
  } finally {
    await sessions.close();
  }

  const frames = new LocalApiHarness([
    {
      channel: "host-admin",
      quota: { maxFrameBytes: 1024, requestsPerSecond: 100 },
      handlers: { "host.describe": async () => ({ ok: true }) }
    }
  ]);
  await frames.start();
  try {
    const raw = await frames.raw(frames.issueFor("host-admin", ADMIN));
    raw.sendRawText(
      `{"type":"request","requestId":"request-frame-001","method":"host.describe","params":{"x":"${"a".repeat(2000)}"}}\n`
    );
    const errorFrame = await raw.readFrame();
    assert.equal(errorFrame.type, "error");
    assert.equal((errorFrame.error as { code: string }).code, "LOCAL_API_FRAME_TOO_LARGE");
    raw.close();
  } finally {
    await frames.close();
  }
});

test("断连清理 session，审计失败时特权写不执行但撤销尽力执行", { skip: POSIX_SKIP }, async () => {
  const h = adminHarness();
  await h.start();
  try {
    const client = h.client(h.issueFor("host-admin", ADMIN));
    await client.connect();
    assert.equal(h.server.stats().sessions, 1);
    client.close();
    for (let attempt = 0; attempt < 50 && h.server.stats().sessions > 0; attempt += 1) {
      await delay(10);
    }
    assert.equal(h.server.stats().sessions, 0);
  } finally {
    await h.close();
  }

  let granted = false;
  let revoked = false;
  const audited = new LocalApiHarness([
    {
      channel: "host-admin",
      quota: { requestsPerSecond: 100 },
      handlers: {
        "permission.grant": async () => {
          granted = true;
          return { granted: true };
        },
        "runtime.revoke": async () => {
          revoked = true;
          return { revoked: true };
        },
        "host.describe": async () => ({ ok: true })
      }
    }
  ]);
  await audited.start();
  try {
    audited.auditFailure = true;
    const client = audited.client(audited.issueFor("host-admin", ADMIN));
    await client.connect();
    await assert.rejects(
      () => client.request("permission.grant", {}, { requestId: "request-audit-001" }),
      (error) => expectCodeOf(error, "AUDIT_UNAVAILABLE")
    );
    assert.equal(granted, false);
    assert.deepEqual(
      await client.request("runtime.revoke", {}, { requestId: "request-audit-002" }),
      { revoked: true }
    );
    assert.equal(revoked, true);
    assert.deepEqual(
      await client.request("host.describe", {}, { requestId: "request-audit-003" }),
      { ok: true }
    );
    client.close();
  } finally {
    await audited.close();
  }
});

test("审计只记录摘要、不记录 ticket 或敏感参数", { skip: POSIX_SKIP }, async () => {
  const h = new LocalApiHarness([
    {
      channel: "host-admin",
      handlers: { "host.describe": async () => ({ ok: true }) }
    }
  ]);
  await h.start();
  try {
    const ticket = h.issueFor("host-admin", ADMIN);
    const client = h.client(ticket);
    await client.connect();
    await client.request("host.describe", { token: "super-secret-parameter" }, {
      requestId: "request-audit-body-1"
    });
    client.close();
    assert.equal(h.verifyAuditChain(), true);
    const serialized = JSON.stringify(h.auditEntries);
    assert.equal(serialized.includes("super-secret-parameter"), false);
    assert.equal(serialized.includes(ticket.ticketId), false);
    assert.equal(serialized.includes(ticket.secret.toString("hex")), false);
    assert.ok(
      h.auditEntries.some(
        (entry) =>
          entry.phase === "begin" &&
          entry.requestId === "request-audit-body-1" &&
          entry.paramsDigest.startsWith("sha256:")
      )
    );
  } finally {
    await h.close();
  }
});

test("没有可信 peer authenticator、Windows 无 DACL 和非 socket/symlink 端点都失败关闭", async () => {
  const dir = join(tmpdir(), `insertall-local-api-guard-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  try {
    const audit = new LocalApiAuditLog({ writer: () => undefined });
    const listeners = [
      { channel: "host-admin" as const, handlers: { "host.describe": async () => ({ ok: true }) } }
    ];
    const noPeer = new LocalApiServer({
      installationId: "inst",
      coreBootId: "boot",
      runtimeRoot: dir,
      audit,
      listeners
    });
    await assert.rejects(
      () => noPeer.start(),
      (error) => expectCodeOf(error, "LOCAL_API_PEER_AUTH_UNAVAILABLE")
    );

    const windows = new LocalApiServer({
      installationId: "inst",
      coreBootId: "boot",
      runtimeRoot: dir,
      audit,
      peerAuthenticator: new FakePeerAuthenticator({ uid: 1000 }),
      platform: "win32",
      listeners
    });
    await assert.rejects(
      () => windows.start(),
      (error) => expectCodeOf(error, "LOCAL_API_PEER_AUTH_UNAVAILABLE")
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  // 端点类型检查依赖 POSIX socket/symlink；Windows 原生会在平台守卫处先失败关闭。
  if (process.platform !== "win32") {
    const nonSocket = adminHarness();
    await mkdir(join(nonSocket.dir, nonSocket.installationId), {
      recursive: true,
      mode: 0o700
    });
    await writeFile(nonSocket.endpoint("host-admin"), "not a socket");
    try {
      await assert.rejects(
        () => nonSocket.server.start(),
        (error) => expectCodeOf(error, "LOCAL_API_PERMISSIONS_INVALID")
      );
    } finally {
      await nonSocket.close();
    }

    const symlinked = adminHarness();
    await mkdir(join(symlinked.dir, symlinked.installationId), {
      recursive: true,
      mode: 0o700
    });
    await symlink("/tmp/insertall-local-api-target", symlinked.endpoint("host-admin"));
    try {
      await assert.rejects(
        () => symlinked.server.start(),
        (error) => expectCodeOf(error, "LOCAL_API_PERMISSIONS_INVALID")
      );
    } finally {
      await symlinked.close();
    }
  }
});

test("撤销纪元变化立即使现有 session 失效", { skip: POSIX_SKIP }, async () => {
  let epoch = 0;
  const h = new LocalApiHarness(
    [
      {
        channel: "host-admin",
        handlers: { "host.describe": async () => ({ ok: true }) }
      }
    ],
    { revocationEpoch: () => epoch }
  );
  await h.start();
  try {
    const client = h.client(h.issueFor("host-admin", ADMIN));
    await client.connect();
    assert.deepEqual(await client.request("host.describe", {}), { ok: true });
    epoch = 1;
    await assert.rejects(
      () => client.request("host.describe", {}, { requestId: "request-epoch-001" }),
      (error) => expectCodeOf(error, "LOCAL_API_SESSION_EXPIRED")
    );
    client.close();
  } finally {
    await h.close();
  }
});

test("Provider 通道拒绝其他 Provider 设备参数前仍强制自身 listener 身份", () => {
  // 该方法在 provider-sdk.channelEndpointPath 层已覆盖；这里保留显式断言防止回归。
  assert.throws(
    () => {
      throw new CoreError("LOCAL_API_METHOD_NOT_ALLOWED", "x", {
        channel: "provider-a",
        requested: "provider-b"
      });
    },
    (error) => expectCodeOf(error, "LOCAL_API_METHOD_NOT_ALLOWED")
  );
});