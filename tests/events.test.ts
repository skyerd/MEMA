import assert from "node:assert/strict";
import test from "node:test";
import { EventBus } from "../packages/core/src/events.js";
import { expectCode } from "./helpers.js";

test("事件按发布顺序投递并支持主题通配", async () => {
  const bus = new EventBus({ idFactory: (() => {
    let sequence = 0;
    return () => `event-${++sequence}`;
  })() });
  const received: string[] = [];
  bus.subscribe(["notes.*"], (event) => {
    received.push(`${event.topic}:${event.sequence}`);
  });

  await bus.publish({ publisherId: "plugin:a", topic: "notes.created", payload: { id: 1 } });
  await bus.publish({ publisherId: "plugin:a", topic: "notes.created", payload: { id: 2 } });
  await bus.publish({ publisherId: "plugin:a", topic: "notes.deleted", payload: { id: 1 } });

  assert.deepEqual(received, [
    "notes.created:1",
    "notes.created:2",
    "notes.deleted:1"
  ]);
});

test("订阅者异常被隔离，其他订阅者仍收到事件", async () => {
  const bus = new EventBus();
  bus.subscribe(["system.ready"], () => {
    throw new Error("boom");
  });
  const received: string[] = [];
  bus.subscribe(["system.ready"], (event) => {
    received.push(event.id);
  });

  const result = await bus.publish({
    publisherId: "core",
    topic: "system.ready",
    payload: {}
  });
  assert.equal(result.failed, 1);
  assert.equal(result.delivered, 1);
  assert.equal(received.length, 1);
});

test("超过载荷上限的事件被拒绝", async () => {
  const bus = new EventBus({ maxPayloadBytes: 8 });
  await assert.rejects(
    bus.publish({
      publisherId: "plugin:a",
      topic: "notes.created",
      payload: { message: "too long" }
    }),
    (error) => expectCode(error, "EVENT_PAYLOAD_TOO_LARGE")
  );
});

test("取消订阅后不再接收事件", async () => {
  const bus = new EventBus();
  let count = 0;
  const subscription = bus.subscribe(["notes.created"], () => {
    count += 1;
  });
  await bus.publish({ publisherId: "plugin:a", topic: "notes.created", payload: {} });
  subscription.dispose();
  await bus.publish({ publisherId: "plugin:a", topic: "notes.created", payload: {} });
  assert.equal(count, 1);
});
