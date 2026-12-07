import assert from "node:assert/strict";
import test from "node:test";
import { resolve } from "node:path";
import {
  activateApplication,
  prepareApplication,
  runDemo
} from "../apps/cli/src/application.js";
import { expectCode, root } from "./helpers.js";

const catalogPath = resolve(root, "examples/catalog.local.json");
const profilePath = resolve(root, "examples/profiles/demo.profile.json");

test("插件生命周期、事件与资源链路可以完整运行", async () => {
  const application = await prepareApplication({
    catalogPath,
    profilePath,
    autoGrant: true
  });
  await activateApplication(application);

  assert.equal(application.kernel.getState("org.insertall.plugins.notes"), "active");
  assert.equal(application.kernel.getState("org.insertall.plugins.notifier"), "active");
  assert.equal(application.kernel.events.listSubscriptions().length, 1);

  const note = (await application.kernel.invokeTool({
    toolId: "org.insertall.plugins.notes.create",
    input: { title: "测试笔记" },
    caller: { kind: "plugin", id: "org.insertall.plugins.notes" }
  })) as { id: string; title: string };

  assert.equal(note.title, "测试笔记");
  const notifications = (await application.kernel.readResource({
    resourceId: "org.insertall.plugins.notifier.log",
    resource: "capability/org.insertall.plugins.notifier.log",
    caller: { kind: "plugin", id: "org.insertall.plugins.notifier" }
  })) as Array<{ title: string }>;
  assert.equal(notifications.length, 1);
  assert.match(notifications[0]?.title ?? "", /测试笔记/);

  const audit = application.kernel.permissions.getAuditTrail();
  assert.ok(audit.some((entry) => entry.allowed));
  assert.ok(audit.some((entry) => entry.subjectId === "org.insertall.plugins.notes"));
});

test("未授权插件调用默认拒绝", async () => {
  const application = await prepareApplication({
    catalogPath,
    profilePath,
    autoGrant: false
  });
  await activateApplication(application);

  await assert.rejects(
    application.kernel.invokeTool({
      toolId: "org.insertall.plugins.notes.create",
      input: { title: "不应创建" },
      caller: { kind: "plugin", id: "org.insertall.plugins.notes" }
    }),
    (error) => expectCode(error, "PERMISSION_DENIED")
  );
});

test("依赖未解除时不能卸载，停用后释放事件订阅", async () => {
  const application = await prepareApplication({
    catalogPath,
    profilePath,
    autoGrant: true
  });
  await activateApplication(application);

  await assert.rejects(
    application.kernel.uninstall("org.insertall.plugins.notes"),
    (error) => expectCode(error, "UNINSTALL_BLOCKED")
  );

  await application.kernel.deactivate("org.insertall.plugins.notifier");
  assert.equal(application.kernel.events.listSubscriptions().length, 0);

  await application.kernel.uninstall("org.insertall.plugins.notifier");
  await application.kernel.uninstall("org.insertall.plugins.notes");
  assert.equal(application.kernel.registry.getTool("org.insertall.plugins.notes.create"), undefined);
  const remainingGrants = application.kernel.permissions.listGrants(
    "org.insertall.plugins.notes"
  );
  assert.ok(remainingGrants.every((grant) => grant.revoked));
});

test("端到端 demo 产生笔记与通知", async () => {
  const result = await runDemo({ catalogPath, profilePath });
  assert.equal((result.note as { title: string }).title, "来自 MEMA 的第一条笔记");
  assert.equal((result.notifications as unknown[]).length, 1);
  assert.ok((result.capabilities as unknown[]).length >= 10);
  assert.ok((result.sidebar as unknown[]).length >= 1);
});
