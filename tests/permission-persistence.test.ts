/**
 * 文件名: permission-persistence.test.ts
 * 描述: 验证本地授权持久化、制品绑定、快照回滚及跨重启次数耗尽语义。
 */

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createIdentity } from "../apps/cli/src/plugin-kit/identity.js";
import { packPlugin } from "../apps/cli/src/plugin-kit/pack.js";
import { scaffoldPlugin } from "../apps/cli/src/plugin-kit/scaffold.js";
import { signArtifact } from "../apps/cli/src/plugin-kit/sign.js";
import {
  PluginLibrary,
  permissionStatePath,
  type PackageFiles
} from "../apps/cli/src/plugin-library.js";
import { loadInstalledKernel } from "../apps/cli/src/installed-host.js";
import { PermissionBroker } from "../packages/core/src/permissions.js";
import type { DeclarativePlugin, Manifest } from "../packages/spec/src/types.js";
import { expectCode } from "./helpers.js";

const SOURCE_DIGEST = `sha256:${"a".repeat(64)}`;
const OTHER_DIGEST = `sha256:${"b".repeat(64)}`;
const SUBJECT = "org.example.plugins.single-use";
const RESOURCE = "capability/org.insertall.plugins.tasks.summary";
const TASKS_RESOURCE_ID = "org.insertall.plugins.tasks.summary";

async function withTemp<T>(callback: (directory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "mema-permission-persistence-"));
  try {
    return await callback(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function singleUseRequest(expiresAt: number) {
  return {
    action: "tasks.read",
    resource: "capability/**",
    reason: "测试次数授权",
    validity: { uses: 1, expiresAt, durationMs: 60_000 }
  };
}

interface BuiltPlugin {
  id: string;
  files: PackageFiles;
}

async function buildPlugin(
  directory: string,
  name: string,
  singleUse: boolean
): Promise<BuiltPlugin> {
  const pluginDirectory = join(directory, name);
  const scaffold = await scaffoldPlugin({ directory: pluginDirectory, publisher: "org.example" });
  if (singleUse) {
    const manifestPath = join(pluginDirectory, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as Manifest;
    manifest.requires = [
      ...(manifest.requires ?? []),
      { id: "org.insertall.plugins.tasks", version: "^1.0.0" },
      { id: "org.insertall.spec.tasks", version: "^1.0.0" }
    ];
    manifest.permissions = [singleUseRequest(Date.now() + 60_000)];
    const tool = manifest.provides?.tools?.[0];
    assert.ok(tool);
    tool.permission = "tasks.read";
    tool.sideEffect = "read";
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    const pluginPath = join(pluginDirectory, "plugin.json");
    const plugin = JSON.parse(await readFile(pluginPath, "utf8")) as DeclarativePlugin;
    const declarativeTool = plugin.tools[tool.id];
    assert.ok(declarativeTool);
    declarativeTool.outputSchema = { type: "object" };
    declarativeTool.steps = [
      {
        id: "summary",
        kind: "resource.read",
        resourceId: TASKS_RESOURCE_ID,
        resource: ""
      }
    ];
    declarativeTool.output = { var: "$steps.summary" };
    await writeFile(pluginPath, `${JSON.stringify(plugin, null, 2)}\n`);
  }

  const identity = await createIdentity({ directory: pluginDirectory, publisher: "org.example" });
  const artifactPath = join(directory, `${name}.iapkg`);
  await packPlugin({ directory: pluginDirectory, outPath: artifactPath });
  const releasePath = join(directory, `${name}.release.json`);
  await signArtifact({ artifactPath, identityPath: identity.identityPath, outPath: releasePath });
  return {
    id: scaffold.id,
    files: {
      artifactBytes: await readFile(artifactPath),
      releaseBytes: await readFile(releasePath),
      trustStoreBytes: await readFile(identity.trustStorePath),
      revocationBytes: [await readFile(identity.revocationPath)]
    }
  };
}

test("持久授权保存次数、期限、撤销纪元与制品摘要，Token 不落盘", async () => {
  await withTemp(async (directory) => {
    const stateFile = join(directory, "permissions.json");
    const now = 1_700_000_000_000;
    const broker = new PermissionBroker({ stateFile, clock: () => now });
    const granted = broker.grant(
      SUBJECT,
      singleUseRequest(now + 60_000),
      { sourceDigest: SOURCE_DIGEST }
    );
    assert.throws(
      () =>
        broker.issueToken(SUBJECT, {
          action: "tasks.read",
          resource: RESOURCE
        }, { sourceDigest: OTHER_DIGEST }),
      (error) => expectCode(error, "PERMISSION_DENIED")
    );

    const token = broker.issueToken(
      SUBJECT,
      { action: "tasks.read", resource: RESOURCE },
      { sourceDigest: SOURCE_DIGEST }
    );
    broker.authorize(token.tokenId, {
      subjectId: SUBJECT,
      action: "tasks.read",
      resource: RESOURCE,
      sourceDigest: SOURCE_DIGEST
    });
    assert.equal(broker.getGrant(granted.id)?.remainingUses, 0);
    // Windows 原生不提供 POSIX 权限位（路线 A）；POSIX 上仍必须为 0600。
    if (process.platform !== "win32") {
      assert.equal((await stat(stateFile)).mode & 0o777, 0o600);
    }
    const raw = await readFile(stateFile, "utf8");
    assert.equal(raw.includes(token.tokenId), false);
    assert.equal(Object.hasOwn(JSON.parse(raw) as object, "capabilities"), false);

    const restarted = new PermissionBroker({ stateFile, clock: () => now });
    const restored = restarted.getGrant(granted.id);
    assert.ok(restored);
    assert.equal(restored.remainingUses, 0);
    assert.equal(restored.expiresAt, now + 60_000);
    assert.equal(restored.revoked, false);
    assert.equal(restored.sourceDigest, SOURCE_DIGEST);
    assert.equal(restarted.getRevocationEpoch(), 1);
    assert.throws(
      () =>
        restarted.authorize(token.tokenId, {
          subjectId: SUBJECT,
          action: "tasks.read",
          resource: RESOURCE,
          sourceDigest: SOURCE_DIGEST
        }),
      (error) => expectCode(error, "PERMISSION_DENIED")
    );
    assert.throws(
      () =>
        restarted.issueToken(SUBJECT, {
          action: "tasks.read",
          resource: RESOURCE
        }, { sourceDigest: SOURCE_DIGEST }),
      (error) => expectCode(error, "PERMISSION_DENIED")
    );
  });
});

test("授权快照可恢复安装前状态，撤销与全局纪元随后继续持久化", async () => {
  await withTemp(async (directory) => {
    const stateFile = join(directory, "permissions.json");
    const now = 1_700_000_000_000;
    const broker = new PermissionBroker({ stateFile, clock: () => now });
    const original = broker.grant(SUBJECT, singleUseRequest(now + 60_000));
    const snapshot = broker.createSnapshot();
    const token = broker.issueToken(SUBJECT, {
      action: "tasks.read",
      resource: RESOURCE
    });
    broker.authorize(token.tokenId, {
      subjectId: SUBJECT,
      action: "tasks.read",
      resource: RESOURCE
    });
    broker.grant("org.example.plugins.failed-install", singleUseRequest(now + 60_000));
    broker.revokeGrants({ subjectId: SUBJECT });
    assert.equal(broker.getGrant(original.id)?.remainingUses, 0);

    broker.restoreSnapshot(snapshot);
    assert.equal(broker.getGrant(original.id)?.remainingUses, 1);
    assert.equal(broker.getGrant(original.id)?.revoked, false);
    assert.equal(broker.listGrants("org.example.plugins.failed-install").length, 0);
    assert.throws(
      () =>
        broker.authorize(token.tokenId, {
          subjectId: SUBJECT,
          action: "tasks.read",
          resource: RESOURCE
        }),
      (error) => expectCode(error, "PERMISSION_DENIED")
    );

    const restored = new PermissionBroker({ stateFile, clock: () => now });
    assert.equal(restored.getGrant(original.id)?.remainingUses, 1);
    restored.revokeAll();
    const afterRevokeAll = new PermissionBroker({ stateFile, clock: () => now });
    assert.equal(afterRevokeAll.getRevocationEpoch(), 2);
    assert.equal(afterRevokeAll.getGrant(original.id)?.revoked, true);
  });
});

test("损坏的持久授权状态失败关闭，不按空授权继续", async () => {
  await withTemp(async (directory) => {
    const stateFile = join(directory, "permissions.json");
    await writeFile(stateFile, "{not-json", "utf8");
    assert.throws(
      () => new PermissionBroker({ stateFile }),
      (error) => expectCode(error, "PERMISSION_STATE_CORRUPT")
    );
  });
});

test("次数授权跨两次重启不重置，安装其他包不重置且卸载后撤销", async () => {
  await withTemp(async (directory) => {
    const root = join(directory, "root");
    const singleUse = await buildPlugin(directory, "single-use", true);
    const other = await buildPlugin(directory, "other", false);
    const library = new PluginLibrary({ rootDirectory: root });
    await library.import(singleUse.files);
    const installed = (await library.state()).installed.find((item) => item.id === singleUse.id);
    assert.ok(installed);

    // 安装另一个包不能给已有包新增授权或重置次数。
    await library.import(other.files);
    const stateFile = permissionStatePath(root);
    const beforeRestart = new PermissionBroker({ stateFile });
    const initialGrants = beforeRestart.listGrants(singleUse.id);
    assert.equal(initialGrants.length, 1);
    assert.equal(initialGrants[0]?.remainingUses, 1);
    assert.equal(initialGrants[0]?.sourceDigest, installed.digest);

    const firstRestart = await loadInstalledKernel(root);
    const summary = await firstRestart.kernel.readResource({
      resourceId: TASKS_RESOURCE_ID,
      resource: RESOURCE,
      caller: { kind: "plugin", id: singleUse.id }
    });
    assert.equal(typeof summary, "object");
    const afterUse = new PermissionBroker({ stateFile });
    assert.equal(afterUse.listGrants(singleUse.id)[0]?.remainingUses, 0);

    const secondRestart = await loadInstalledKernel(root);
    await assert.rejects(
      secondRestart.kernel.readResource({
        resourceId: TASKS_RESOURCE_ID,
        resource: RESOURCE,
        caller: { kind: "plugin", id: singleUse.id }
      }),
      (error) => expectCode(error, "PERMISSION_DENIED")
    );
    const afterSecondRestart = new PermissionBroker({ stateFile });
    assert.equal(afterSecondRestart.listGrants(singleUse.id).length, 1);
    assert.equal(afterSecondRestart.listGrants(singleUse.id)[0]?.remainingUses, 0);

    await library.remove(singleUse.id);
    const afterRemove = new PermissionBroker({ stateFile });
    assert.equal(afterRemove.listGrants(singleUse.id)[0]?.revoked, true);
  });
});
