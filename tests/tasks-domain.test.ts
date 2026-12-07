/**
 * 任务领域能力验收：宿主自带能力必须"持久、可授权、可被第三方组合"。
 *
 * 这些用例覆盖三类东西：
 * 1. 领域插件语义（增删改查、统计、事件）；
 * 2. 数据真的落盘（换一个内核实例仍读得回来）；
 * 3. 契约与实现不漂移（host-catalog 里写的，内核里必须真有）。
 */

import assert from "node:assert/strict";
import test from "node:test";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  activateApplication,
  prepareApplication,
  type PreparedApplication
} from "../apps/cli/src/application.js";
import {
  FilePluginStorage,
  MAX_STORAGE_BYTES,
  MemoryPluginStorage
} from "../packages/core/src/plugin-storage.js";
import { createIdentity } from "../apps/cli/src/plugin-kit/identity.js";
import { packPlugin } from "../apps/cli/src/plugin-kit/pack.js";
import { signArtifact } from "../apps/cli/src/plugin-kit/sign.js";
import { installPackage } from "../apps/cli/src/plugin-kit/install-package.js";
import { loadInstalledKernel } from "../apps/cli/src/installed-host.js";
import { expectCode, root } from "./helpers.js";

const CATALOG = resolve(root, "examples/catalog.local.json");
const STARTER = resolve(root, "examples/profiles/starter.profile.json");

async function withDirectory(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "mema-tasks-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function boot(dataDirectory: string): Promise<PreparedApplication> {
  const application = await prepareApplication({
    catalogPath: CATALOG,
    profilePath: STARTER,
    autoGrant: true,
    dataDirectory
  });
  await activateApplication(application);
  return application;
}

const host = { kind: "host" as const, id: "host:test" };

async function invoke(application: PreparedApplication, toolId: string, input: unknown) {
  return application.kernel.invokeTool({ toolId, input, caller: host });
}

async function readResource(application: PreparedApplication, resourceId: string) {
  return application.kernel.readResource({
    resourceId,
    resource: `capability/${resourceId}`,
    caller: host
  });
}

test("任务领域：创建、完成、统计、事件按声明语义工作", async () => {
  await withDirectory(async (directory) => {
    const application = await boot(join(directory, "data"));
    const events: unknown[] = [];
    application.kernel.events.subscribe(
      ["org.insertall.plugins.tasks.task-created", "org.insertall.plugins.tasks.task-completed"],
      (event) => {
        events.push({ topic: event.topic, payload: event.payload });
      }
    );

    const first = (await invoke(application, "org.insertall.plugins.tasks.create", {
      title: "写验收记录",
      dueDate: "2020-01-01"
    })) as { id: string; status: string };
    assert.equal(first.status, "open");

    const second = (await invoke(application, "org.insertall.plugins.tasks.create", {
      title: "复盘契约"
    })) as { id: string };

    await invoke(application, "org.insertall.plugins.tasks.complete", { id: first.id });

    const list = (await readResource(application, "org.insertall.plugins.tasks.list")) as Array<{
      id: string;
      status: string;
    }>;
    assert.equal(list.length, 2);
    // 未完成在前
    assert.equal(list[0]?.id, second.id);
    assert.equal(list[1]?.status, "done");

    const summary = (await readResource(
      application,
      "org.insertall.plugins.tasks.summary"
    )) as Record<string, number>;
    assert.equal(summary.total, 2);
    assert.equal(summary.open, 1);
    assert.equal(summary.done, 1);
    // first 已完成，即使日期已过也不算逾期
    assert.equal(summary.overdue, 0);

    await invoke(application, "org.insertall.plugins.tasks.reopen", { id: first.id });
    const reopened = (await readResource(
      application,
      "org.insertall.plugins.tasks.summary"
    )) as Record<string, number>;
    assert.equal(reopened.open, 2);
    assert.equal(reopened.overdue, 1);

    await invoke(application, "org.insertall.plugins.tasks.remove", { id: second.id });
    const remaining = (await readResource(
      application,
      "org.insertall.plugins.tasks.list"
    )) as unknown[];
    assert.equal(remaining.length, 1);

    assert.deepEqual(
      events.map((item) => (item as { topic: string }).topic),
      [
        "org.insertall.plugins.tasks.task-created",
        "org.insertall.plugins.tasks.task-created",
        "org.insertall.plugins.tasks.task-completed"
      ]
    );
  });
});

test("任务领域：日期格式非法时拒绝写入，不产生半条记录", async () => {
  await withDirectory(async (directory) => {
    const application = await boot(join(directory, "data"));
    await assert.rejects(
      () =>
        invoke(application, "org.insertall.plugins.tasks.create", {
          title: "坏日期",
          dueDate: "2020/01/01"
        }),
      /dueDate must be YYYY-MM-DD/
    );
    const list = (await readResource(
      application,
      "org.insertall.plugins.tasks.list"
    )) as unknown[];
    assert.equal(list.length, 0);
  });
});

test("任务领域：换一个内核实例仍读得回数据（真落盘，不是内存态）", async () => {
  await withDirectory(async (directory) => {
    const dataDirectory = join(directory, "data");
    const first = await boot(dataDirectory);
    await invoke(first, "org.insertall.plugins.tasks.create", { title: "跨进程保留" });

    const second = await boot(dataDirectory);
    const list = (await readResource(second, "org.insertall.plugins.tasks.list")) as Array<{
      title: string;
    }>;
    assert.equal(list.length, 1);
    assert.equal(list[0]?.title, "跨进程保留");

    const raw = JSON.parse(
      await readFile(join(dataDirectory, "plugins", "org.insertall.plugins.tasks", "tasks.json"), "utf8")
    ) as { revision: number; tasks: unknown[] };
    assert.equal(raw.revision, 1, "落盘结构带版本号，供未来升级识别");
    assert.equal(raw.tasks.length, 1);
  });
});

test("任务领域：未授权时写操作被拒绝，读操作不受影响", async () => {
  await withDirectory(async (directory) => {
    const application = await prepareApplication({
      catalogPath: CATALOG,
      profilePath: STARTER,
      autoGrant: false,
      dataDirectory: join(directory, "data")
    });
    await activateApplication(application);
    application.kernel.grantPermission("org.insertall.plugins.tasks", {
      action: "tasks.read",
      resource: "capability/**",
      reason: "只给读"
    });

    // 宿主自身豁免授权，这里用一个没有被授予 tasks.write 的调用方模拟第三方插件
    const outsider = { kind: "plugin" as const, id: "org.example.plugins.untrusted" };

    await assert.rejects(
      () =>
        application.kernel.invokeTool({
          toolId: "org.insertall.plugins.tasks.create",
          input: { title: "越权写入" },
          caller: outsider
        }),
      (error: unknown) => expectCode(error, "PERMISSION_DENIED")
    );

    const list = (await readResource(
      application,
      "org.insertall.plugins.tasks.list"
    )) as unknown[];
    assert.deepEqual(list, []);
  });
});

test("第三方声明式插件只靠契约就能组合任务能力", async () => {
  await withDirectory(async (directory) => {
    const application = await boot(join(directory, "data"));
    await invoke(application, "org.insertall.plugins.tasks.create", {
      title: "今天要做的",
      dueDate: new Date().toISOString().slice(0, 10)
    });

    const result = (await invoke(application, "org.example.plugins.declarative-brief.render", {})) as {
      text: string;
    };
    assert.match(result.text, /任务简报/);
    assert.match(result.text, /未完成 1 条/);
    assert.match(result.text, /今日到期 1 条/);
  });
});

test("host-catalog 声明的能力与内核实际注册的能力完全一致", async () => {
  await withDirectory(async (directory) => {
    const application = await boot(join(directory, "data"));
    const catalog = JSON.parse(
      await readFile(resolve(root, "contracts/v1/host-catalog.json"), "utf8")
    ) as {
      tools: Array<{ id: string; permission: string; sideEffect: string }>;
      resources: Array<{ id: string; permission: string }>;
      events: Array<{ id: string }>;
    };

    const actual = application.kernel.listCapabilities() as Array<{ kind: string; id: string }>;
    const idsOf = (kind: string) =>
      actual
        .filter((item) => item.kind === kind)
        .map((item) => item.id)
        .sort();

    assert.deepEqual(idsOf("tool"), catalog.tools.map((item) => item.id).sort());
    assert.deepEqual(idsOf("resource"), catalog.resources.map((item) => item.id).sort());
    assert.deepEqual(idsOf("event"), catalog.events.map((item) => item.id).sort());

    // 契约里的权限字段必须与真实注册一致，否则第三方按契约写会跑不通
    for (const tool of catalog.tools) {
      const binding = application.kernel.registry.getTool(tool.id);
      assert.ok(binding, `host-catalog 列了未被注册的工具 ${tool.id}`);
      assert.equal(binding.definition.permission, tool.permission, `${tool.id} 权限漂移`);
      assert.equal(binding.definition.sideEffect, tool.sideEffect, `${tool.id} 副作用漂移`);
    }
    for (const resource of catalog.resources) {
      const binding = application.kernel.registry.getResource(resource.id);
      assert.ok(binding, `host-catalog 列了未被注册的资源 ${resource.id}`);
      assert.equal(binding.definition.permission, resource.permission, `${resource.id} 权限漂移`);
    }
  });
});

test("插件存储拒绝路径穿越与超大值", async () => {
  const memory = new MemoryPluginStorage();
  await assert.rejects(
    () => memory.set("../escape", 1),
    (error: unknown) => expectCode(error, "STORAGE_KEY_INVALID")
  );
  await assert.rejects(
    () => memory.set("Bad-Key", 1),
    (error: unknown) => expectCode(error, "STORAGE_KEY_INVALID")
  );

  await withDirectory(async (directory) => {
    const storage = new FilePluginStorage(directory);
    await storage.set("ok-key", { value: 1 });
    assert.deepEqual(await storage.get("ok-key"), { value: 1 });
    assert.deepEqual(await storage.keys(), ["ok-key"]);
    await storage.delete("ok-key");
    assert.equal(await storage.get("ok-key"), undefined);
    assert.deepEqual(await storage.keys(), []);

    const oversized = "x".repeat(MAX_STORAGE_BYTES + 1);
    await assert.rejects(
      () => storage.set("big", oversized),
      (error: unknown) => expectCode(error, "STORAGE_VALUE_TOO_LARGE")
    );
  });
});

test("存储按插件隔离：一个插件读不到另一个插件的数据", async () => {
  await withDirectory(async (directory) => {
    const dataDirectory = join(directory, "data");
    const { createStorageProvider } = await import("../packages/core/src/plugin-storage.js");
    const provider = createStorageProvider(dataDirectory);
    await provider("org.example.plugins.a").set("shared", "a-data");
    await provider("org.example.plugins.b").set("shared", "b-data");

    assert.equal(await provider("org.example.plugins.a").get("shared"), "a-data");
    assert.equal(await provider("org.example.plugins.b").get("shared"), "b-data");
  });
});

test("第三方插件装进安装根后，仍能用宿主任务能力（声明式，不含代码）", async () => {
  await withDirectory(async (directory) => {
    const source = join(directory, "brief");
    await cp(resolve(root, "examples/plugins/declarative-brief"), source, { recursive: true });

    const identity = await createIdentity({ directory: source, publisher: "org.example" });
    const artifactPath = join(directory, "brief.iapkg");
    await packPlugin({ directory: source, outPath: artifactPath });
    await signArtifact({
      artifactPath,
      identityPath: identity.identityPath,
      outPath: join(directory, "brief.release.json")
    });

    const installedRoot = join(directory, "root");
    const result = await installPackage({
      artifactPath,
      releasePath: join(directory, "brief.release.json"),
      trustStorePath: identity.trustStorePath,
      revocationListPath: identity.revocationPath,
      rootDirectory: installedRoot
    });
    assert.equal(result.status, "active");
    assert.equal(result.activated, true);

    // 换一个新进程视角恢复：靠 CURRENT generation + 宿主内置领域包
    const host = await loadInstalledKernel(installedRoot);
    const call = (toolId: string, input: unknown) =>
      host.kernel.invokeTool({ toolId, input, caller: { kind: "host", id: "host:test" } });

    await call("org.insertall.plugins.tasks.create", { title: "已安装模式下的任务" });
    const brief = (await call("org.example.plugins.declarative-brief.render", {})) as {
      text: string;
    };
    assert.match(brief.text, /未完成 1 条/);

    // 数据落在安装根内，随目录一起可清理
    const stored = JSON.parse(
      await readFile(
        join(installedRoot, "data", "plugins", "org.insertall.plugins.tasks", "tasks.json"),
        "utf8"
      )
    ) as { revision: number; tasks: unknown[] };
    assert.equal(stored.revision, 1);
    assert.equal(stored.tasks.length, 1);
  });
});

test("任务领域：旧版裸数组数据照常读入，首次写入升级为带版本布局", async () => {
  await withDirectory(async (directory) => {
    const dataDirectory = join(directory, "data");
    const storeDirectory = join(dataDirectory, "plugins", "org.insertall.plugins.tasks");
    await mkdir(storeDirectory, { recursive: true });
    const legacy = [
      {
        id: "task-1",
        title: "旧版本留下的任务",
        status: "open",
        dueDate: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        completedAt: null
      }
    ];
    await writeFile(join(storeDirectory, "tasks.json"), JSON.stringify(legacy), "utf8");

    // 不迁移、不猜测：裸数组直接按当前布局读，用户看到的数据不变。
    const application = await boot(dataDirectory);
    const list = (await readResource(application, "org.insertall.plugins.tasks.list")) as Array<{
      title: string;
    }>;
    assert.equal(list.length, 1);
    assert.equal(list[0]?.title, "旧版本留下的任务");

    // 下一次写入才落成新布局，并且原数据一条不少。
    await invoke(application, "org.insertall.plugins.tasks.create", { title: "新任务" });
    const upgraded = JSON.parse(await readFile(join(storeDirectory, "tasks.json"), "utf8")) as {
      revision: number;
      tasks: Array<{ title: string }>;
    };
    assert.equal(upgraded.revision, 1);
    assert.deepEqual(
      upgraded.tasks.map((task) => task.title),
      ["旧版本留下的任务", "新任务"]
    );
  });
});

test("任务领域：不认识的存储版本失败关闭，且一个字节都不改写", async () => {
  await withDirectory(async (directory) => {
    const dataDirectory = join(directory, "data");
    const storeDirectory = join(dataDirectory, "plugins", "org.insertall.plugins.tasks");
    await mkdir(storeDirectory, { recursive: true });
    const future = `${JSON.stringify({ revision: 99, tasks: [], extra: "future-field" })}\n`;
    const storePath = join(storeDirectory, "tasks.json");
    await writeFile(storePath, future, "utf8");

    // 没有迁移器时，新版数据结构必须报错而不是被当前实现按旧语义读写。
    await assert.rejects(
      () => boot(dataDirectory),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /DOMAIN_STORE_REVISION_UNSUPPORTED/);
        assert.match(error.message, /revision: 99/);
        return true;
      }
    );

    assert.equal(await readFile(storePath, "utf8"), future, "失败路径不得触碰用户数据");
  });
});
