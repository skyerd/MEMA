import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEVICE_PROXY_SAFETY_NOTICE,
  DeviceCommandCoordinator,
  FakeDeviceAdapter,
  type DeviceRequester
} from "../packages/io/src/device-command-coordinator.js";
import { DeviceLeaseManager, type DeviceLease } from "../packages/io/src/device-lease-manager.js";
import {
  type DeviceOperationRecord,
  DeviceOperationStore
} from "../packages/io/src/device-operation-store.js";
import {
  DeviceProxy,
  type DeviceCommandDescriptor,
  type DeviceDescriptor
} from "../packages/io/src/device-proxy.js";
import type { JsonValue } from "../packages/common/src/canonical-json.js";
import { expectCode } from "./helpers.js";

const PROVIDER_ID = "org.test.provider.one";
const DEVICE_ID = "device-1";
const REQUESTER: DeviceRequester = {
  instanceId: "instance-1",
  providerId: PROVIDER_ID,
  rootUserId: "root-user-1"
};

async function withTempDirectory<T>(callback: (path: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "insertall-device-"));
  try {
    return await callback(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function readCommand(): DeviceCommandDescriptor {
  return {
    name: "read",
    schemaVersion: 1,
    inputSchema: { type: "object", additionalProperties: false },
    risk: "low",
    sideEffect: "read",
    idempotent: true,
    confirmation: "not_required",
    leaseRequired: false,
    timeout: { minMs: 1, maxMs: 1_000, defaultMs: 50 },
    supportsOutcomeQuery: true
  };
}

function moveCommand(overrides: Partial<DeviceCommandDescriptor> = {}): DeviceCommandDescriptor {
  return {
    name: "move",
    schemaVersion: 1,
    inputSchema: {
      type: "object",
      properties: { position: { type: "integer" } },
      required: ["position"],
      additionalProperties: false
    },
    risk: "high",
    sideEffect: "write",
    idempotent: true,
    confirmation: "allow_once",
    leaseRequired: true,
    timeout: { minMs: 1, maxMs: 1_000, defaultMs: 50 },
    supportsOutcomeQuery: true,
    ...overrides
  };
}

function device(overrides: Partial<DeviceDescriptor> = {}): DeviceDescriptor {
  return {
    deviceId: DEVICE_ID,
    providerId: PROVIDER_ID,
    kind: "actuator",
    displayName: "Actuator One",
    revision: "rev-1",
    observedAt: 1,
    properties: { model: "actuator-x" },
    commands: [readCommand(), moveCommand()],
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

interface Harness {
  proxy: DeviceProxy;
  leases: DeviceLeaseManager;
  operations: DeviceOperationStore;
  adapter: FakeDeviceAdapter;
  coordinator: DeviceCommandCoordinator;
  descriptor: DeviceDescriptor;
  advance(ms: number): void;
  acquire(ownerInstanceId?: string, ttlMs?: number): Promise<DeviceLease>;
  grant(
    commandName: string,
    args: JsonValue,
    lease?: DeviceLease
  ): ReturnType<DeviceCommandCoordinator["grantConfirmation"]>;
}

async function withHarness<T>(
  callback: (harness: Harness) => Promise<T>,
  options: { descriptor?: DeviceDescriptor; fencingEnforced?: boolean } = {}
): Promise<T> {
  return withTempDirectory(async (directory) => {
    let now = 1_000_000;
    let sequence = 0;
    const clock = () => now;
    const descriptorValue = options.descriptor ?? device();
    const proxy = new DeviceProxy();
    proxy.registerDevice(descriptorValue);
    const leases = new DeviceLeaseManager({
      statePath: join(directory, "leases.json"),
      clock,
      idFactory: () => `lease-${++sequence}`
    });
    const operations = new DeviceOperationStore(join(directory, "operations.json"));
    const adapter = new FakeDeviceAdapter({ fencingEnforced: options.fencingEnforced ?? true });
    const coordinator = new DeviceCommandCoordinator({
      proxy,
      leases,
      operations,
      adapter,
      clock,
      idFactory: () => `op-${++sequence}`
    });
    const harness: Harness = {
      proxy,
      leases,
      operations,
      adapter,
      coordinator,
      descriptor: descriptorValue,
      advance: (ms) => {
        now += ms;
      },
      acquire: async (ownerInstanceId = REQUESTER.instanceId, ttlMs = 30_000) => {
        const lease = await leases.acquire({
          deviceId: DEVICE_ID,
          ownerInstanceId,
          ttlMs,
          minTtlMs: descriptorValue.lease.minTtlMs,
          maxTtlMs: descriptorValue.lease.maxTtlMs
        });
        adapter.setCurrentFencingToken(DEVICE_ID, lease.fencingToken);
        return lease;
      },
      grant: (commandName, args, lease) =>
        coordinator.grantConfirmation({
          requester: REQUESTER,
          deviceId: DEVICE_ID,
          command: commandName,
          args,
          leaseId: lease?.leaseId,
          fencingToken: lease?.fencingToken
        })
    };
    return callback(harness);
  });
}

function invokeRequest(
  overrides: {
    args?: JsonValue;
    idempotencyKey?: string;
    confirmation?: { confirmationId: string };
    lease?: DeviceLease;
    timeoutMs?: number;
    expectedDeviceRevision?: string;
  } = {}
): Parameters<DeviceCommandCoordinator["invoke"]>[0] {
  return {
    requester: REQUESTER,
    deviceId: DEVICE_ID,
    command: "move",
    args: overrides.args ?? { position: 1 },
    idempotencyKey: overrides.idempotencyKey ?? "key-1",
    confirmationId: overrides.confirmation?.confirmationId,
    leaseId: overrides.lease?.leaseId,
    fencingToken: overrides.lease?.fencingToken,
    timeoutMs: overrides.timeoutMs,
    expectedDeviceRevision: overrides.expectedDeviceRevision
  };
}

test("租约 fencing 序号持久化，重启后不倒退且旧 token 被拒绝", async () => {
  await withTempDirectory(async (directory) => {
    const statePath = join(directory, "leases.json");
    const clock = () => 1_000_000;
    const first = new DeviceLeaseManager({ statePath, clock, idFactory: () => "lease-1" });
    const lease1 = await first.acquire({
      deviceId: DEVICE_ID,
      ownerInstanceId: REQUESTER.instanceId,
      ttlMs: 30_000,
      minTtlMs: 1,
      maxTtlMs: 60_000
    });
    assert.equal(lease1.fencingToken, "1");
    await first.release({ leaseId: lease1.leaseId, ownerInstanceId: REQUESTER.instanceId });

    const second = new DeviceLeaseManager({ statePath, clock, idFactory: () => "lease-2" });
    const lease2 = await second.acquire({
      deviceId: DEVICE_ID,
      ownerInstanceId: REQUESTER.instanceId,
      ttlMs: 30_000,
      minTtlMs: 1,
      maxTtlMs: 60_000
    });
    assert.equal(lease2.fencingToken, "2");
    assert.equal(await second.highestFencingToken(DEVICE_ID), "2");
    assert.equal(
      BigInt(lease2.fencingToken) > BigInt(lease1.fencingToken),
      true,
      "fencing token must not go backwards across restart"
    );

    await assert.rejects(
      () =>
        second.assertLease({
          leaseId: lease1.leaseId,
          deviceId: DEVICE_ID,
          ownerInstanceId: REQUESTER.instanceId,
          fencingToken: lease1.fencingToken
        }),
      (error) => expectCode(error, "DEVICE_FENCING_STALE")
    );
  });
});

test("驱动端 fencing 拒绝旧 token，unsupported 模式失败关闭", async () => {
  await withHarness(async (harness) => {
    const lease1 = await harness.acquire();
    await harness.leases.release({
      leaseId: lease1.leaseId,
      ownerInstanceId: REQUESTER.instanceId
    });
    const lease2 = await harness.acquire();

    const stale = await harness.adapter.dispatch({
      operationId: "direct-stale",
      deviceId: DEVICE_ID,
      providerId: PROVIDER_ID,
      command: "move",
      args: { position: 1 },
      argsDigest: `sha256:${"a".repeat(64)}`,
      deviceRevision: "rev-1",
      leaseId: lease1.leaseId,
      fencingToken: lease1.fencingToken
    });
    assert.equal(stale.dispatchOutcome, "not-dispatched");
    assert.equal(stale.error?.code, "DEVICE_FENCING_STALE");

    const current = await harness.adapter.dispatch({
      operationId: "direct-current",
      deviceId: DEVICE_ID,
      providerId: PROVIDER_ID,
      command: "move",
      args: { position: 1 },
      argsDigest: `sha256:${"a".repeat(64)}`,
      deviceRevision: "rev-1",
      leaseId: lease2.leaseId,
      fencingToken: lease2.fencingToken
    });
    assert.equal(current.dispatchOutcome, "dispatched");
  });

  const unsupportedDescriptor = device({
    lease: {
      supported: true,
      minTtlMs: 10,
      maxTtlMs: 60_000,
      defaultTtlMs: 30_000,
      fencingEnforced: false
    }
  });
  await withHarness(
    async (harness) => {
      const lease = await harness.acquire();
      const confirmation = harness.grant("move", { position: 1 }, lease);
      await assert.rejects(
        () =>
          harness.coordinator.invoke(
            invokeRequest({ confirmation, lease, idempotencyKey: "unsupported" })
          ),
        (error) => expectCode(error, "DEVICE_FENCING_UNSUPPORTED")
      );
      assert.equal(harness.adapter.calls.length, 0);
    },
    { descriptor: unsupportedDescriptor, fencingEnforced: false }
  );
});

test("租约过期阻止新命令，续租延长有效期且不得超过上限", async () => {
  await withHarness(async (harness) => {
    const expired = await harness.acquire(REQUESTER.instanceId, 20);
    const expiredConfirmation = harness.grant("move", { position: 1 }, expired);
    harness.advance(30);
    await assert.rejects(
      () =>
        harness.coordinator.invoke(
          invokeRequest({
            confirmation: expiredConfirmation,
            lease: expired,
            idempotencyKey: "expired"
          })
        ),
      (error) => expectCode(error, "DEVICE_LEASE_EXPIRED")
    );
    assert.equal(harness.adapter.calls.length, 0);
  });

  await withHarness(async (harness) => {
    const lease = await harness.acquire(REQUESTER.instanceId, 10);
    harness.advance(5);
    const renewed = await harness.leases.renew({
      leaseId: lease.leaseId,
      ownerInstanceId: REQUESTER.instanceId,
      ttlMs: 20,
      minTtlMs: 10,
      maxTtlMs: harness.descriptor.lease.maxTtlMs
    });
    assert.equal(renewed.expiresAt, 1_000_005 + 20);

    await assert.rejects(
      () =>
        harness.leases.renew({
          leaseId: lease.leaseId,
          ownerInstanceId: REQUESTER.instanceId,
          ttlMs: 60_001,
          minTtlMs: 10,
          maxTtlMs: harness.descriptor.lease.maxTtlMs
        }),
      (error) => expectCode(error, "DEVICE_LEASE_INVALID")
    );

    harness.advance(15);
    const confirmation = harness.grant("move", { position: 2 }, renewed);
    const succeeded = await harness.coordinator.invoke(
      invokeRequest({
        args: { position: 2 },
        confirmation,
        lease: renewed,
        idempotencyKey: "renewed-ok"
      })
    );
    assert.equal(succeeded.state, "succeeded");

    harness.advance(10);
    const laterConfirmation = harness.grant("move", { position: 3 }, renewed);
    await assert.rejects(
      () =>
        harness.coordinator.invoke(
          invokeRequest({
            args: { position: 3 },
            confirmation: laterConfirmation,
            lease: renewed,
            idempotencyKey: "renewed-expired"
          })
        ),
      (error) => expectCode(error, "DEVICE_LEASE_EXPIRED")
    );
  });
});

test("逐次确认绑定参数、租约、revision，remainingUses=1", async () => {
  await withHarness(async (harness) => {
    const lease = await harness.acquire();
    const confirmation = harness.grant("move", { position: 1 }, lease);
    assert.equal(confirmation.remainingUses, 1);

    await assert.rejects(
      () =>
        harness.coordinator.invoke(
          invokeRequest({
            args: { position: 2 },
            confirmation,
            lease,
            idempotencyKey: "changed-args"
          })
        ),
      (error) => expectCode(error, "DEVICE_CONFIRMATION_MISMATCH")
    );

    await assert.rejects(
      () =>
        harness.coordinator.invoke({
          ...invokeRequest({ confirmation, idempotencyKey: "changed-lease" }),
          leaseId: "other-lease",
          fencingToken: "99"
        }),
      (error) => expectCode(error, "DEVICE_CONFIRMATION_MISMATCH")
    );
    assert.equal(harness.adapter.calls.length, 0);

    const succeeded = await harness.coordinator.invoke(
      invokeRequest({ confirmation, lease, idempotencyKey: "confirmed-ok" })
    );
    assert.equal(succeeded.state, "succeeded");
    assert.equal(harness.adapter.calls.length, 1);

    await assert.rejects(
      () =>
        harness.coordinator.invoke(
          invokeRequest({ confirmation, lease, idempotencyKey: "confirmation-consumed" })
        ),
      (error) => expectCode(error, "DEVICE_CONFIRMATION_MISMATCH")
    );
    assert.equal(harness.adapter.calls.length, 1);
  });

  await withHarness(async (harness) => {
    const lease = await harness.acquire();
    const confirmation = harness.grant("move", { position: 1 }, lease);
    harness.proxy.registerDevice({ ...harness.descriptor, revision: "rev-2" });
    await assert.rejects(
      () =>
        harness.coordinator.invoke(
          invokeRequest({ confirmation, lease, idempotencyKey: "revision-changed" })
        ),
      (error) => expectCode(error, "DEVICE_REVISION_CONFLICT")
    );
  });
});

test("高风险命令无确认不下发", async () => {
  await withHarness(async (harness) => {
    const lease = await harness.acquire();
    await assert.rejects(
      () => harness.coordinator.invoke(invokeRequest({ lease, idempotencyKey: "no-confirm" })),
      (error) => expectCode(error, "DEVICE_CONFIRMATION_REQUIRED")
    );
    assert.equal(harness.adapter.calls.length, 0);
  });
});

test("同 idempotencyKey 同摘要复用结果，不同摘要拒绝", async () => {
  await withHarness(async (harness) => {
    const lease = await harness.acquire();
    const confirmation = harness.grant("move", { position: 1 }, lease);
    const first = await harness.coordinator.invoke(
      invokeRequest({ confirmation, lease, idempotencyKey: "same-key" })
    );
    assert.equal(first.state, "succeeded");
    assert.equal(first.reused, false);

    const retry = await harness.coordinator.invoke(
      invokeRequest({ args: { position: 1 }, idempotencyKey: "same-key" })
    );
    assert.equal(retry.state, "succeeded");
    assert.equal(retry.reused, true);
    assert.equal(harness.adapter.calls.length, 1);

    await assert.rejects(
      () =>
        harness.coordinator.invoke(
          invokeRequest({ args: { position: 2 }, idempotencyKey: "same-key" })
        ),
      (error) => expectCode(error, "IDEMPOTENCY_KEY_REUSED")
    );
    assert.equal(harness.adapter.calls.length, 1);
  });
});

test("WAL 恢复：prepared 确定未下发，dispatching/dispatched 为 unknown", async () => {
  await withHarness(async (harness) => {
    const base: Omit<DeviceOperationRecord, "operationId" | "idempotencyKey" | "state"> = {
      requesterInstanceId: REQUESTER.instanceId,
      rootUserId: REQUESTER.rootUserId,
      providerId: PROVIDER_ID,
      deviceId: DEVICE_ID,
      command: "move",
      argsDigest: `sha256:${"b".repeat(64)}`,
      deviceRevision: "rev-1",
      confirmationId: "",
      outcome: "unknown",
      createdAt: 1,
      updatedAt: 1
    };
    const records: DeviceOperationRecord[] = [
      { ...base, operationId: "op-prepared", idempotencyKey: "prepared", state: "prepared" },
      {
        ...base,
        operationId: "op-dispatching",
        idempotencyKey: "dispatching",
        state: "dispatching"
      },
      { ...base, operationId: "op-dispatched", idempotencyKey: "dispatched", state: "dispatched" }
    ];
    for (const record of records) {
      await harness.operations.put(record);
    }

    const report = await harness.coordinator.recover();
    assert.deepEqual(report, { recovered: 3, preparedNotDispatched: 1, markedUnknown: 2 });

    const prepared = await harness.operations.get("op-prepared");
    assert.equal(prepared?.state, "failed");
    assert.equal(prepared?.outcome, "known");
    assert.equal(prepared?.dispatchOutcome, "not-dispatched");

    for (const operationId of ["op-dispatching", "op-dispatched"]) {
      const record = await harness.operations.get(operationId);
      assert.equal(record?.state, "unknown");
      assert.equal(record?.outcome, "unknown");
      assert.equal(record?.error?.code, "OPERATION_OUTCOME_UNKNOWN");
    }

    const again = await harness.coordinator.recover();
    assert.equal(again.recovered, 0);
  });
});

test("超时、驱动异常与显式 not-dispatched 的 unknown/known 语义", async () => {
  await withHarness(async (harness) => {
    const lease = await harness.acquire();

    const timeoutConfirmation = harness.grant("move", { position: 1 }, lease);
    harness.adapter.mode = "hang";
    const timedOut = await harness.coordinator.invoke(
      invokeRequest({
        confirmation: timeoutConfirmation,
        lease,
        idempotencyKey: "timeout",
        timeoutMs: 20
      })
    );
    assert.equal(timedOut.state, "unknown");
    assert.equal(timedOut.outcome, "unknown");
    assert.equal(timedOut.error?.code, "DEVICE_COMMAND_TIMEOUT");
    assert.equal(harness.adapter.calls.length, 1);

    const noReplay = await harness.coordinator.invoke(
      invokeRequest({ args: { position: 1 }, idempotencyKey: "timeout" })
    );
    assert.equal(noReplay.state, "unknown");
    assert.equal(noReplay.reused, true);
    assert.equal(harness.adapter.calls.length, 1);

    harness.adapter.mode = "throw";
    const throwConfirmation = harness.grant("move", { position: 2 }, lease);
    const lost = await harness.coordinator.invoke(
      invokeRequest({
        args: { position: 2 },
        confirmation: throwConfirmation,
        lease,
        idempotencyKey: "link-lost"
      })
    );
    assert.equal(lost.state, "unknown");
    assert.equal(lost.outcome, "unknown");
    assert.equal(lost.error?.code, "OPERATION_OUTCOME_UNKNOWN");

    harness.adapter.mode = "not-dispatched";
    const rejectConfirmation = harness.grant("move", { position: 3 }, lease);
    const rejected = await harness.coordinator.invoke(
      invokeRequest({
        args: { position: 3 },
        confirmation: rejectConfirmation,
        lease,
        idempotencyKey: "not-dispatched"
      })
    );
    assert.equal(rejected.state, "failed");
    assert.equal(rejected.outcome, "known");
    assert.equal(rejected.dispatchOutcome, "not-dispatched");
    assert.equal(harness.adapter.calls.length, 3);
  });
});

test("outcome query 可 reconcile，设备属性变化不能", async () => {
  await withHarness(async (harness) => {
    const lease = await harness.acquire();
    const confirmation = harness.grant("move", { position: 1 }, lease);
    harness.adapter.mode = "dispatched";
    const pending = await harness.coordinator.invoke(
      invokeRequest({ confirmation, lease, idempotencyKey: "pending" })
    );
    assert.equal(pending.state, "dispatched");
    assert.equal(pending.outcome, "unknown");

    harness.proxy.registerDevice({
      ...harness.descriptor,
      properties: { model: "actuator-x", reportedState: "succeeded" }
    });
    const afterPropertyChange = await harness.coordinator.reconcile({
      requester: REQUESTER,
      operationId: pending.operationId
    });
    assert.equal(afterPropertyChange.outcome, "unknown");
    assert.equal(afterPropertyChange.state, "unknown");

    harness.adapter.setQueryOutcome(pending.operationId, {
      state: "succeeded",
      result: { done: true }
    });
    const reconciled = await harness.coordinator.reconcile({
      requester: REQUESTER,
      operationId: pending.operationId
    });
    assert.equal(reconciled.state, "succeeded");
    assert.equal(reconciled.outcome, "known");
    assert.deepEqual(reconciled.result, { done: true });
  });
});

test("不暴露安全级急停承诺", async () => {
  await withHarness(async (harness) => {
    assert.equal(DEVICE_PROXY_SAFETY_NOTICE.safetyCertified, false);
    assert.equal(DEVICE_PROXY_SAFETY_NOTICE.emergencyStop, false);
    assert.equal("emergencyStop" in harness.coordinator, false);
    assert.equal("softStop" in harness.coordinator, false);
  });
});