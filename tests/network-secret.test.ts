import assert from "node:assert/strict";
import test from "node:test";
import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import {
  NetworkProxy,
  isBlockedAddress,
  normalizeOrigin
} from "../packages/io/src/network-proxy.js";
import { SecretProxy } from "../packages/io/src/secret-proxy.js";
import { expectCode } from "./helpers.js";

async function withHttpServer<T>(
  handler: Parameters<typeof createServer>[1],
  callback: (origin: string) => Promise<T>
): Promise<T> {
  const server: Server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No server address");
  try {
    return await callback(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  }
}

test("网络代理默认拒绝环回和私网地址", async () => {
  assert.equal(isBlockedAddress("127.0.0.1"), true);
  assert.equal(isBlockedAddress("10.0.0.1"), true);
  assert.equal(isBlockedAddress("169.254.169.254"), true);
  assert.equal(isBlockedAddress("::1"), true);
  assert.equal(isBlockedAddress("8.8.8.8"), false);
  assert.equal(
    normalizeOrigin("https://Example.com:443"),
    "https://example.com:443"
  );

  await withHttpServer(
    (_request, response) => {
      response.end("should not be reached");
    },
    async (origin) => {
      const proxy = new NetworkProxy({ policy: { allowedOrigins: [origin] } });
      await assert.rejects(
        () =>
          proxy.request({
            method: "GET",
            origin,
            pathAndQuery: "/"
          }),
        (error) => expectCode(error, "NETWORK_ADDRESS_DENIED")
      );
    }
  );
});

test("网络代理在测试专用环回开关下执行请求并限制响应大小", async () => {
  await withHttpServer(
    (request, response) => {
      if (request.url === "/large") {
        response.end("x".repeat(64));
        return;
      }
      if (request.url === "/redirect") {
        response.writeHead(302, { Location: "/" });
        response.end();
        return;
      }
      response.setHeader("content-type", "text/plain");
      response.end(`ok:${request.method}:${request.url}`);
    },
    async (origin) => {
      const proxy = new NetworkProxy({
        policy: {
          allowedOrigins: [origin],
          allowLoopbackForTests: true,
          maxResponseBytes: 20
        }
      });
      const ok = await proxy.request({
        method: "GET",
        origin,
        pathAndQuery: "/hello"
      });
      assert.equal(Buffer.from(ok.bodyBase64, "base64").toString(), "ok:GET:/hello");

      await assert.rejects(
        () =>
          proxy.request({
            method: "GET",
            origin,
            pathAndQuery: "/large"
          }),
        (error) => expectCode(error, "NETWORK_RESPONSE_TOO_LARGE")
      );
      await assert.rejects(
        () =>
          proxy.request({
            method: "GET",
            origin,
            pathAndQuery: "/large",
            maxResponseBytes: 1024
          }),
        (error) => expectCode(error, "NETWORK_RESPONSE_TOO_LARGE"),
        "请求方不得放大策略级响应上限"
      );
      await assert.rejects(
        () =>
          proxy.request({
            method: "GET",
            origin,
            pathAndQuery: "/redirect"
          }),
        (error) => expectCode(error, "NETWORK_REDIRECT_DENIED")
      );
    }
  );
});

test("网络代理拒绝危险头、非授权 Origin 和非 HTTPS", async () => {
  await withHttpServer(
    (_request, response) => response.end("ok"),
    async (origin) => {
      const proxy = new NetworkProxy({
        policy: { allowedOrigins: [origin], allowLoopbackForTests: true }
      });
      await assert.rejects(
        () =>
          proxy.request({
            method: "GET",
            origin,
            pathAndQuery: "/",
            headers: { Host: "evil.example" }
          }),
        (error) => expectCode(error, "NETWORK_PROTOCOL_DENIED")
      );
      await assert.rejects(
        () =>
          proxy.request({
            method: "GET",
            origin,
            pathAndQuery: "/",
            headers: { Authorization: "Bearer caller-supplied" }
          }),
        (error) => expectCode(error, "NETWORK_PROTOCOL_DENIED")
      );
      await assert.rejects(
        () =>
          proxy.request({
            method: "GET",
            origin: "http://127.0.0.1:1",
            pathAndQuery: "/"
          }),
        (error) => expectCode(error, "NETWORK_ORIGIN_DENIED")
      );
      const noLoopback = new NetworkProxy({ policy: { allowedOrigins: [origin] } });
      await assert.rejects(
        () =>
          noLoopback.request({
            method: "GET",
            origin,
            pathAndQuery: "/"
          }),
        (error) => expectCode(error, "NETWORK_ADDRESS_DENIED")
      );
    }
  );
});

test("网络代理注入受限 Bearer，密钥不能被跨 Origin 使用", async () => {
  await withHttpServer(
    (request, response) => {
      response.end(request.headers.authorization ?? "missing");
    },
    async (origin) => {
      const secrets = new SecretProxy();
      secrets.addSecret({
        secretRef: "api-token",
        value: "super-secret",
        allowedOrigins: [origin]
      });
      const proxy = new NetworkProxy({
        policy: { allowedOrigins: [origin], allowLoopbackForTests: true },
        secrets
      });
      const response = await proxy.request({
        method: "GET",
        origin,
        pathAndQuery: "/",
        auth: { secretRef: "api-token", scheme: "Bearer" }
      });
      assert.equal(
        Buffer.from(response.bodyBase64, "base64").toString(),
        "Bearer super-secret"
      );
      assert.throws(
        () => secrets.resolveForOrigin("api-token", "https://other.example:443"),
        (error) => expectCode(error, "SECRET_USE_DENIED")
      );
    }
  );
});

test("SecretProxy 提供 HMAC 和元数据但不存在明文导出 API", () => {
  const secrets = new SecretProxy();
  secrets.addSecret({
    secretRef: "api-token",
    value: "super-secret",
    allowedOrigins: ["https://api.example.com:443"]
  });
  const data = Buffer.from("hello");
  const expected = createHmac("sha256", "super-secret").update(data).digest("base64url");
  assert.equal(
    secrets.hmacSha256({
      secretRef: "api-token",
      dataBase64: data.toString("base64")
    }).signatureBase64Url,
    expected
  );
  assert.deepEqual(secrets.metadata("api-token"), {
    exists: true,
    allowedOrigins: ["https://api.example.com:443"]
  });
  assert.equal("getSecret" in secrets, false);
});
