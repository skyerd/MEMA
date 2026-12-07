import assert from "node:assert/strict";
import test from "node:test";
import { request as httpRequest } from "node:http";
import { resolve } from "node:path";
import {
  activateApplication,
  prepareApplication,
  type PreparedApplication
} from "../apps/cli/src/application.js";
import { startReferenceShell, type RunningShell } from "../apps/cli/src/shell-server.js";
import { root } from "./helpers.js";
import { postShellJson, shellCsrfToken } from "./shell-http.js";

async function fixture(): Promise<{ application: PreparedApplication; shell: RunningShell }> {
  const application = await prepareApplication({
    catalogPath: resolve(root, "examples/catalog.local.json"),
    profilePath: resolve(root, "examples/profiles/demo.profile.json"),
    autoGrant: true
  });
  await activateApplication(application);
  const shell = await startReferenceShell(application.kernel, { port: 0 });
  return { application, shell };
}

async function rawGet(
  baseUrl: string,
  host: string,
  path = "/api/bootstrap"
): Promise<{ status: number; body: { code?: string } }> {
  const target = new URL(baseUrl);
  return new Promise((resolveRequest, rejectRequest) => {
    const request = httpRequest(
      {
        hostname: target.hostname,
        port: target.port,
        path,
        method: "GET",
        headers: { host }
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolveRequest({
            status: response.statusCode ?? 0,
            body: text ? (JSON.parse(text) as { code?: string }) : {}
          });
        });
      }
    );
    request.on("error", rejectRequest);
    request.end();
  });
}

test("参考宿主拒绝伪造 Host，合法回环 Host 保持可用", async () => {
  const { shell } = await fixture();
  try {
    const rejected = await rawGet(shell.url, "evil.example");
    assert.equal(rejected.status, 403);
    assert.equal(rejected.body.code, "SHELL_HOST_INVALID");

    const absoluteUri = await rawGet(
      shell.url,
      new URL(shell.url).host,
      "http://evil.example/api/bootstrap"
    );
    assert.equal(absoluteUri.status, 403);
    assert.equal(absoluteUri.body.code, "SHELL_ORIGIN_INVALID");

    const accepted = await fetch(`${shell.url}/api/bootstrap`);
    assert.equal(accepted.status, 200);
  } finally {
    await shell.close();
  }
});

test("参考宿主写请求必须持有同源 Origin 与每启动 CSRF 能力令牌", async () => {
  const { shell } = await fixture();
  try {
    const input = { toolId: "org.insertall.plugins.notes.create", input: { title: "不应创建" } };
    const withoutToken = await fetch(`${shell.url}/api/tool`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: shell.url },
      body: JSON.stringify(input)
    });
    assert.equal(withoutToken.status, 403);

    const csrfToken = await shellCsrfToken(shell.url);
    const crossOrigin = await fetch(`${shell.url}/api/tool`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://evil.example",
        "x-mema-csrf": csrfToken
      },
      body: JSON.stringify(input)
    });
    assert.equal(crossOrigin.status, 403);

    const accepted = await postShellJson(shell.url, "/api/tool", input);
    assert.equal(accepted.status, 200);
  } finally {
    await shell.close();
  }
});

test("参考宿主严格校验 JSON MIME，不能通过参数夹带绕过", async () => {
  const { shell } = await fixture();
  try {
    const csrfToken = await shellCsrfToken(shell.url);
    const response = await fetch(`${shell.url}/api/tool`, {
      method: "POST",
      headers: {
        "content-type": "text/plain;foo=application/json",
        origin: shell.url,
        "x-mema-csrf": csrfToken
      },
      body: JSON.stringify({
        toolId: "org.insertall.plugins.notes.create",
        input: { title: "不应创建" }
      })
    });
    assert.equal(response.status, 415);
    const diagnostic = (await response.json()) as { code?: string };
    assert.equal(diagnostic.code, "UNSUPPORTED_MEDIA_TYPE");
  } finally {
    await shell.close();
  }
});
