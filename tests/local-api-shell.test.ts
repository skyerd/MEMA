import assert from "node:assert/strict";
import test from "node:test";
import type { PluginKernel } from "../packages/core/src/kernel.js";
import {
  ShellGateway,
  type LocalApiAuthenticatedCaller
} from "../packages/api/src/local-api-channels.js";
import { startReferenceShell } from "../apps/cli/src/shell-server.js";
import { expectCodeOf } from "./local-api-helpers.js";
import { postShellJson } from "./shell-http.js";

function shellCaller(): LocalApiAuthenticatedCaller {
  return {
    kind: "shell",
    id: "shell:reference",
    channel: "shell",
    sessionId: "session-shell",
    authenticated: true
  };
}

test("Managed 参考宿主只通过 ShellGateway 访问能力", async () => {
  const calls: string[] = [];
  const gateway = new ShellGateway(
    {
      describe: async (): Promise<unknown> => {
        calls.push("describe");
        return {
          product: { name: "managed" },
          profileName: "managed-profile"
        };
      },
      invoke: async (params: Record<string, unknown>): Promise<unknown> => {
        calls.push("invoke");
        return { result: { toolId: params.toolId, input: params.input } };
      },
      read: async (params: Record<string, unknown>): Promise<unknown> => {
        calls.push("read");
        return { value: [{ resource: params.resource }] };
      }
    },
    { subscribeEvents: () => ({ dispose: () => undefined }) }
  );

  const shell = await startReferenceShell({} as PluginKernel, {
    mode: "managed",
    port: 0,
    shellGateway: gateway,
    shellCaller: shellCaller()
  });
  try {
    const bootstrap = (await (
      await fetch(`${shell.url}/api/bootstrap`)
    ).json()) as { profileName?: string };
    assert.equal(bootstrap.profileName, "managed-profile");

    const toolResponse = await postShellJson(shell.url, "/api/tool", {
      toolId: "org.test.tool",
      input: { value: 1 }
    });
    assert.equal(toolResponse.status, 200);
    const tool = (await toolResponse.json()) as {
      result: { toolId: string; input: { value: number } };
    };
    assert.deepEqual(tool.result, {
      toolId: "org.test.tool",
      input: { value: 1 }
    });

    const resourceUrl = new URL(`${shell.url}/api/resource`);
    resourceUrl.searchParams.set("resourceId", "org.test.resource");
    resourceUrl.searchParams.set("resource", "capability/org.test.resource");
    const resource = (await (await fetch(resourceUrl)).json()) as {
      value: Array<{ resource: string }>;
    };
    assert.equal(resource.value[0]?.resource, "capability/org.test.resource");
    assert.deepEqual(calls, ["describe", "invoke", "read"]);
  } finally {
    await shell.close();
  }
});

test("Managed 模式缺少 ShellGateway 时失败关闭", async () => {
  await assert.rejects(
    () => startReferenceShell({} as PluginKernel, { mode: "managed", port: 0 }),
    (error) => expectCodeOf(error, "SHELL_GATEWAY_REQUIRED")
  );
});

test("Managed 模式拒绝插件库直写配置", async () => {
  const gateway = new ShellGateway({ describe: async () => ({}) });
  await assert.rejects(
    () =>
      startReferenceShell({} as PluginKernel, {
        mode: "managed",
        port: 0,
        shellGateway: gateway,
        shellCaller: shellCaller(),
        pluginRoot: "/tmp/mema-managed-write-bypass"
      }),
    (error) => expectCodeOf(error, "SHELL_MANAGEMENT_FORBIDDEN")
  );
});
