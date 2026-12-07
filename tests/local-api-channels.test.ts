/**
 * 文件名: local-api-channels.test.ts
 * 描述: M2-C05 通道静态白名单与受认证 Gateway 验收。
 */

import assert from "node:assert/strict";
import test from "node:test";
import { join, resolve } from "node:path";
import { AiDevGateway } from "../packages/api/src/ai-dev-api.js";
import { HostAdminGateway } from "../packages/api/src/host-admin.js";
import {
  assertMethodAllowed,
  channelEndpointPath,
  ShellGateway,
  type LocalApiAuthenticatedCaller
} from "../packages/api/src/local-api-channels.js";
import { expectCodeOf } from "./local-api-helpers.js";

function shellCaller(id = "shell:1"): LocalApiAuthenticatedCaller {
  return { kind: "shell", id, channel: "shell", sessionId: "session-1", authenticated: true };
}

function adminCaller(): LocalApiAuthenticatedCaller {
  return {
    kind: "host-admin",
    id: "host-admin",
    channel: "host-admin",
    sessionId: "session-admin",
    authenticated: true
  };
}

function aiDevCaller(): LocalApiAuthenticatedCaller {
  return { kind: "ai-dev", id: "agent", channel: "ai-dev", sessionId: "session-ai", authenticated: true };
}

test("Shell 静态白名单禁止 install/grant/revoke/sign/publish", () => {
  for (const method of [
    "permission.grant",
    "permission.revoke",
    "profile.install",
    "profile.rollback",
    "sign.release",
    "publish.package",
    "runtime.revoke"
  ]) {
    assert.throws(
      () => assertMethodAllowed("shell", method),
      (error) => expectCodeOf(error, "LOCAL_API_METHOD_NOT_ALLOWED")
    );
  }
  assert.doesNotThrow(() => assertMethodAllowed("shell", "describe"));
  assert.doesNotThrow(() => assertMethodAllowed("shell", "invoke"));

  let called = false;
  const gateway = new ShellGateway({
    describe: async () => ({ ok: true }),
    "permission.grant": async () => {
      called = true;
      return { granted: true };
    }
  });
  assert.rejects(
    () => gateway.dispatch(shellCaller(), "permission.grant", {}),
    (error) => expectCodeOf(error, "LOCAL_API_METHOD_NOT_ALLOWED")
  ).then(() => assert.equal(called, false));
  assert.rejects(
    () =>
      gateway.dispatch(
        { kind: "shell", id: "legacy" } as LocalApiAuthenticatedCaller,
        "describe",
        {}
      ),
    (error) => expectCodeOf(error, "CALLER_IDENTITY_UNTRUSTED")
  );
});

test("AI Dev 静态白名单禁止生产 Root/TrustStore/签名/发布", () => {
  for (const method of [
    "root.read",
    "truststore.read",
    "trust.import",
    "sign.release",
    "publish.package",
    "secret.read",
    "key.export",
    "device.command"
  ]) {
    assert.throws(
      () => assertMethodAllowed("ai-dev", method),
      (error) => expectCodeOf(error, "LOCAL_API_METHOD_NOT_ALLOWED")
    );
  }
  assert.doesNotThrow(() => assertMethodAllowed("ai-dev", "validate"));
  assert.doesNotThrow(() => assertMethodAllowed("ai-dev", "test"));
});

test("Provider 只能访问自身通道最小方法", () => {
  for (const method of ["profile.install", "permission.grant", "sign.release", "audit.read"]) {
    assert.throws(
      () => assertMethodAllowed("provider", method),
      (error) => expectCodeOf(error, "LOCAL_API_METHOD_NOT_ALLOWED")
    );
  }
  assert.doesNotThrow(() => assertMethodAllowed("provider", "device.command"));
  assert.throws(
    () => channelEndpointPath("/tmp/root", "inst", "provider"),
    (error) => expectCodeOf(error, "INVALID_ARGUMENT")
  );
  assert.equal(
    channelEndpointPath("/tmp/root", "inst", "provider", "provider-a"),
    join(resolve("/tmp/root"), "inst", "provider-provider-a.sock")
  );
  assert.throws(
    () => channelEndpointPath("/tmp/root", "inst", "provider", "../escape"),
    (error) => expectCodeOf(error, "INVALID_ARGUMENT")
  );
});

test("Host Admin 与 AI Dev 受认证 Gateway 再校验通道和静态白名单", async () => {
  const admin = new HostAdminGateway({
    "permission.grant": async (params) => ({ granted: params.subject }),
    "host.describe": async () => ({ ok: true }),
    "not.whitelisted": async () => ({ leaked: true })
  });
  assert.deepEqual(await admin.dispatch(adminCaller(), "permission.grant", { subject: "x" }), {
    granted: "x"
  });
  await assert.rejects(
    () => admin.dispatch(shellCaller(), "permission.grant", {}),
    (error) => expectCodeOf(error, "CALLER_IDENTITY_UNTRUSTED")
  );
  await assert.rejects(
    () => admin.dispatch(adminCaller(), "not.whitelisted", {}),
    (error) => expectCodeOf(error, "LOCAL_API_METHOD_NOT_ALLOWED")
  );

  let rootRead = false;
  const aiDev = new AiDevGateway("/tmp/insertall-ai-workspace", {
    validate: async () => ({ valid: true }),
    "root.read": async () => {
      rootRead = true;
      return { content: "production" };
    }
  });
  assert.deepEqual(await aiDev.dispatch(aiDevCaller(), "validate", {}), { valid: true });
  await assert.rejects(
    () => aiDev.dispatch(aiDevCaller(), "root.read", {}),
    (error) => expectCodeOf(error, "LOCAL_API_METHOD_NOT_ALLOWED")
  );
  assert.equal(rootRead, false);
  await assert.rejects(
    () => aiDev.dispatch(shellCaller(), "validate", {}),
    (error) => expectCodeOf(error, "CALLER_IDENTITY_UNTRUSTED")
  );
});

test("ShellGateway 只允许 shell 通道 caller 订阅事件", () => {
  let disposed = false;
  const gateway = new ShellGateway(
    { describe: async () => ({ ok: true }) },
    {
      subscribeEvents: () => ({
        dispose: () => {
          disposed = true;
        }
      })
    }
  );
  const subscription = gateway.subscribe(shellCaller(), { topics: ["*"] }, () => undefined);
  subscription.dispose();
  assert.equal(disposed, true);
  assert.throws(
    () => gateway.subscribe(adminCaller(), { topics: ["*"] }, () => undefined),
    (error) => expectCodeOf(error, "CALLER_IDENTITY_UNTRUSTED")
  );
});