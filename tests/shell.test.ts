import assert from "node:assert/strict";
import test from "node:test";
import { resolve } from "node:path";
import {
  activateApplication,
  prepareApplication
} from "../apps/cli/src/application.js";
import { startReferenceShell } from "../apps/cli/src/shell-server.js";
import { root } from "./helpers.js";
import { postShellJson } from "./shell-http.js";

test("参考宿主提供 bootstrap、资源和工具调用接口", async () => {
  const application = await prepareApplication({
    catalogPath: resolve(root, "examples/catalog.local.json"),
    profilePath: resolve(root, "examples/profiles/demo.profile.json"),
    autoGrant: true
  });
  await activateApplication(application);
  const shell = await startReferenceShell(application.kernel, {
    port: 0,
    profileName: application.lockfile.profile,
    snapshotHash: application.lockfile.snapshotHash
  });

  try {
    const bootstrapResponse = await fetch(`${shell.url}/api/bootstrap`);
    assert.equal(bootstrapResponse.status, 200);
    const bootstrap = (await bootstrapResponse.json()) as {
      profileName: string;
      slots: { sidebar: unknown[]; feed: unknown[] };
    };
    assert.equal(bootstrap.profileName, "demo-notes");
    assert.equal(bootstrap.slots.sidebar.length, 1);
    assert.equal(bootstrap.slots.feed.length, 1);

    const toolResponse = await postShellJson(shell.url, "/api/tool", {
      toolId: "org.insertall.plugins.notes.create",
      input: { title: "HTTP 测试笔记" }
    });
    assert.equal(toolResponse.status, 200);
    const toolResult = (await toolResponse.json()) as { result: { title: string } };
    assert.equal(toolResult.result.title, "HTTP 测试笔记");

    const resourceUrl = new URL(`${shell.url}/api/resource`);
    resourceUrl.searchParams.set("resourceId", "org.insertall.plugins.notifier.log");
    resourceUrl.searchParams.set(
      "resource",
      "capability/org.insertall.plugins.notifier.log"
    );
    const resourceResponse = await fetch(resourceUrl);
    assert.equal(resourceResponse.status, 200);
    const resource = (await resourceResponse.json()) as { value: unknown[] };
    assert.equal(resource.value.length, 1);
  } finally {
    await shell.close();
  }
});

test("参考宿主拒绝非法资源路径和非回环监听", async () => {
  const application = await prepareApplication({
    catalogPath: resolve(root, "examples/catalog.local.json"),
    profilePath: resolve(root, "examples/profiles/demo.profile.json"),
    autoGrant: true
  });
  await activateApplication(application);
  const shell = await startReferenceShell(application.kernel, { port: 0 });
  try {
    const invalid = await fetch(
      `${shell.url}/api/resource?resourceId=org.insertall.plugins.notes.list&resource=../secrets`
    );
    assert.equal(invalid.status, 400);
  } finally {
    await shell.close();
  }

  await assert.rejects(
    () => startReferenceShell(application.kernel, { host: "0.0.0.0", port: 0 }),
    (error) =>
      error instanceof Error &&
      "code" in error &&
      (error as { code: string }).code === "UNSAFE_SHELL_HOST"
  );
});
