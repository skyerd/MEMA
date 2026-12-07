import assert from "node:assert/strict";
import test from "node:test";
import {
  DeviceProxy,
  type DeviceCommandDescriptor,
  type DeviceDescriptor
} from "../packages/io/src/device-proxy.js";
import { expectCode } from "./helpers.js";

function command(overrides: Partial<DeviceCommandDescriptor> = {}): DeviceCommandDescriptor {
  return {
    name: "read",
    schemaVersion: 1,
    inputSchema: { type: "object", additionalProperties: false },
    risk: "low",
    sideEffect: "read",
    idempotent: true,
    confirmation: "not_required",
    leaseRequired: false,
    timeout: { minMs: 1, maxMs: 1000, defaultMs: 50 },
    supportsOutcomeQuery: true,
    ...overrides
  };
}

function descriptor(overrides: Partial<DeviceDescriptor> = {}): DeviceDescriptor {
  return {
    deviceId: "device-1",
    providerId: "org.test.provider.one",
    kind: "sensor",
    displayName: "Sensor One",
    revision: "rev-1",
    observedAt: 1,
    properties: { model: "sensor-x" },
    commands: [command()],
    lease: {
      supported: true,
      minTtlMs: 10,
      maxTtlMs: 60_000,
      defaultTtlMs: 30_000,
      fencingEnforced: true
    },
    ...overrides
  };
}

test("DeviceProxy 只读 list/get 返回深拷贝并按 Provider 隔离", () => {
  const proxy = new DeviceProxy();
  const registered = proxy.registerDevice(descriptor());
  assert.equal(registered.deviceId, "device-1");

  registered.commands[0]!.name = "mutated";
  registered.properties["model"] = "mutated";
  assert.equal(registered.properties["model"], "mutated");

  const fetched = proxy.get({ providerId: "org.test.provider.one", deviceId: "device-1" });
  assert.equal(fetched.commands[0]!.name, "read");
  assert.equal(fetched.properties["model"], "sensor-x");

  const list = proxy.list({ providerId: "org.test.provider.one" });
  assert.equal(list.length, 1);
  list[0]!.commands[0]!.name = "changed-again";
  assert.equal(
    proxy.get({ providerId: "org.test.provider.one", deviceId: "device-1" }).commands[0]!.name,
    "read"
  );

  assert.deepEqual(proxy.list({ providerId: "org.test.provider.other" }), []);
  assert.throws(
    () => proxy.get({ providerId: "org.test.provider.other", deviceId: "device-1" }),
    (error) => expectCode(error, "DEVICE_NOT_FOUND")
  );
});

test("DeviceProxy 拒绝额外字段、类型强转与远程 $ref", () => {
  const proxy = new DeviceProxy();
  assert.throws(
    () => proxy.registerDevice({ ...descriptor(), unexpected: true }),
    (error) => expectCode(error, "DEVICE_DESCRIPTOR_INVALID")
  );
  assert.throws(
    () => proxy.registerDevice({ ...descriptor(), observedAt: "1" }),
    (error) => expectCode(error, "DEVICE_DESCRIPTOR_INVALID")
  );
  assert.throws(
() =>
      proxy.registerDevice(
        descriptor({
          commands: [{ ...command(), unexpected: true } as unknown as DeviceCommandDescriptor]
        })
      ),
    (error) => expectCode(error, "DEVICE_DESCRIPTOR_INVALID")
  );
  assert.throws(
    () =>
      proxy.registerDevice(
        descriptor({
          commands: [
            command({
              inputSchema: { type: "object", $ref: "https://evil.example/schema.json" }
            })
          ]
        })
      ),
    (error) => expectCode(error, "DEVICE_SCHEMA_INVALID")
  );
});

test("DeviceProxy 命令参数不做默认值注入、类型强转或额外字段放行", () => {
  const proxy = new DeviceProxy();
  proxy.registerDevice(
    descriptor({
      commands: [
        command({
          inputSchema: {
            type: "object",
            properties: { level: { type: "integer", default: 3 } },
            required: ["level"]
          }
        })
      ]
    })
  );

  const input = {};
  assert.throws(
    () => proxy.prepareCommandArgs("device-1", "read", input),
    (error) => expectCode(error, "DEVICE_SCHEMA_INVALID")
  );
  assert.deepEqual(input, {});

  const prepared = proxy.prepareCommandArgs("device-1", "read", { level: 2 });
  assert.deepEqual(prepared.args, { level: 2 });
  assert.match(prepared.argsDigest, /^sha256:[0-9a-f]{64}$/);

  assert.throws(
    () => proxy.prepareCommandArgs("device-1", "read", { level: "2" }),
    (error) => expectCode(error, "DEVICE_SCHEMA_INVALID")
  );
});

test("DeviceProxy 默认关闭 inputSchema 根对象额外字段", () => {
  const proxy = new DeviceProxy();
  proxy.registerDevice(
    descriptor({
      commands: [
        command({
          inputSchema: { type: "object", properties: { level: { type: "integer" } } }
        })
      ]
    })
  );
  assert.deepEqual(proxy.prepareCommandArgs("device-1", "read", { level: 1 }).args, {
    level: 1
  });
  assert.throws(
    () => proxy.prepareCommandArgs("device-1", "read", { level: 1, extra: true }),
    (error) => expectCode(error, "DEVICE_SCHEMA_INVALID")
  );
});

test("DeviceProxy 裁剪未批准秘密属性并拒绝 OS 路径和原生句柄", () => {
  const unapproved = new DeviceProxy();
  unapproved.registerDevice(
    descriptor({
      properties: { model: "sensor-x", apiKey: "top-secret" },
      secretProperties: ["apiKey"]
    })
  );
  const hidden = unapproved.get({
    providerId: "org.test.provider.one",
    deviceId: "device-1"
  });
  assert.equal(hidden.properties["apiKey"], undefined);
  assert.equal(JSON.stringify(hidden).includes("top-secret"), false);

  const approved = new DeviceProxy({
    approvedSecretProperties: ["device-1.apiKey"]
  });
  approved.registerDevice(
    descriptor({
      properties: { model: "sensor-x", apiKey: "top-secret" },
      secretProperties: ["apiKey"]
    })
  );
  assert.equal(
    approved.get({ providerId: "org.test.provider.one", deviceId: "device-1" }).properties[
      "apiKey"
    ],
    "top-secret"
  );

  const rejectPath = new DeviceProxy();
  assert.throws(
    () => rejectPath.registerDevice(descriptor({ properties: { path: "/dev/ttyUSB0" } })),
    (error) => expectCode(error, "DEVICE_DESCRIPTOR_INVALID")
  );
  assert.throws(
    () => rejectPath.registerDevice(descriptor({ properties: { handle: "0x1" } })),
    (error) => expectCode(error, "DEVICE_DESCRIPTOR_INVALID")
  );
});

test("DeviceProxy 拒绝 session/profile 级确认和高风险无确认声明", () => {
  const proxy = new DeviceProxy();
  assert.throws(
    () =>
      proxy.registerDevice(
        descriptor({
          commands: [
            command({
              name: "move",
              risk: "critical",
              sideEffect: "physical",
              confirmation: "allow_session" as unknown as "allow_once",
              leaseRequired: true
            })
          ]
        })
      ),
    (error) => expectCode(error, "DEVICE_DESCRIPTOR_INVALID")
  );

  assert.throws(
    () =>
      proxy.registerDevice(
        descriptor({
          commands: [
            command({
              name: "write",
              risk: "medium",
              sideEffect: "write",
              confirmation: "not_required",
              leaseRequired: true
            })
          ]
        })
      ),
    (error) => expectCode(error, "DEVICE_DESCRIPTOR_INVALID")
  );

  assert.throws(
    () =>
      proxy.registerDevice(
        descriptor({
          lease: {
            supported: false,
            minTtlMs: 10,
            maxTtlMs: 60_000,
            defaultTtlMs: 30_000,
            fencingEnforced: true
          }
        })
      ),
    (error) => expectCode(error, "DEVICE_DESCRIPTOR_INVALID")
  );
});