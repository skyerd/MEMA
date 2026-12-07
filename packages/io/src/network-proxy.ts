import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { CoreError } from "../../common/src/errors.js";
import { SecretProxy } from "./secret-proxy.js";

export interface NetworkPolicy {
  allowedOrigins: string[];
  allowedMethods?: string[];
  allowLoopbackForTests?: boolean;
  maxRequestBytes?: number;
  maxResponseBytes?: number;
  timeoutMs?: number;
  maxRedirects?: number;
}

export type NetworkLookup = (
  host: string
) => Promise<Array<{ address: string; family: number }>>;

export interface NetworkProxyOptions {
  policy: NetworkPolicy;
  secrets?: SecretProxy;
  lookup?: NetworkLookup;
}

export interface NetworkRequest {
  method: "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";
  origin: string;
  pathAndQuery: string;
  headers?: Record<string, string>;
  bodyBase64?: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
  auth?: {
    secretRef: string;
    scheme: "Bearer";
  };
}

export interface NetworkResponse {
  status: number;
  headers: Record<string, string>;
  bodyBase64: string;
  truncated: boolean;
}

const DEFAULT_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"];
const HOP_BY_HOP_HEADERS = new Set([
  "host",
  "content-length",
  "connection",
  "transfer-encoding",
  "upgrade",
  "proxy-authorization",
  "proxy-authenticate",
  "authorization",
  "cookie",
  "set-cookie"
]);

function blockedAddressList(): BlockList {
  const blockList = new BlockList();
  for (const [network, prefix] of [
    ["0.0.0.0", 8],
    ["10.0.0.0", 8],
    ["100.64.0.0", 10],
    ["127.0.0.0", 8],
    ["169.254.0.0", 16],
    ["172.16.0.0", 12],
    ["192.0.0.0", 24],
    ["192.168.0.0", 16],
    ["198.18.0.0", 15],
    ["224.0.0.0", 4],
    ["240.0.0.0", 4]
  ] as const) {
    blockList.addSubnet(network, prefix, "ipv4");
  }
  for (const [network, prefix] of [
    ["::", 128],
    ["::1", 128],
    ["fc00::", 7],
    ["fe80::", 10],
    ["ff00::", 8],
    // 以下两类内嵌 IPv4 地址，不处理会绕过上面的 IPv4 段封禁。
    ["64:ff9b::", 96], // NAT64 映射
    ["2002::", 16] // 6to4
  ] as const) {
    blockList.addSubnet(network, prefix, "ipv6");
  }
  return blockList;
}

const BLOCKED = blockedAddressList();

export function normalizeOrigin(origin: string): string {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    throw new CoreError("NETWORK_ORIGIN_DENIED", `Invalid origin: ${origin}`, { origin });
  }
  if (
    !["https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new CoreError("NETWORK_ORIGIN_DENIED", `Invalid origin: ${origin}`, { origin });
  }
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  return `${url.protocol}//${url.hostname.toLowerCase()}:${port}`;
}

export function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return true;
  return BLOCKED.check(address, family === 6 ? "ipv6" : "ipv4");
}

function isLoopbackAddress(address: string): boolean {
  return address === "127.0.0.1" || address === "::1";
}

function pathAndQuery(value: string): string {
  if (!value.startsWith("/") || /[\r\n]/.test(value) || value.includes("#")) {
    throw new CoreError("NETWORK_PROTOCOL_DENIED", "Invalid pathAndQuery", { value });
  }
  return value;
}

function sanitizedHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    const lower = name.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower)) {
      throw new CoreError("NETWORK_PROTOCOL_DENIED", `Header is not allowed: ${name}`, {
        header: name
      });
    }
    if (/[\r\n]/.test(value)) {
      throw new CoreError("NETWORK_PROTOCOL_DENIED", `Header value contains CRLF: ${name}`);
    }
    result[lower] = value;
  }
  return result;
}

function boundedPositiveInteger(
  requested: number | undefined,
  configured: number | undefined,
  fallback: number,
  field: string
): number {
  for (const value of [requested, configured]) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) {
      throw new CoreError("NETWORK_PROTOCOL_DENIED", `${field} must be a positive safe integer`);
    }
  }
  const cap = configured ?? fallback;
  return requested === undefined ? cap : Math.min(requested, cap);
}

export class NetworkProxy {
  private readonly policy: NetworkPolicy;
  private readonly secrets?: SecretProxy;
  private readonly lookupHost: NetworkLookup;

  constructor(options: NetworkProxyOptions) {
    this.policy = options.policy;
    this.secrets = options.secrets;
    this.lookupHost =
      options.lookup ?? ((host) => lookup(host, { all: true, verbatim: true }));
    for (const origin of this.policy.allowedOrigins) normalizeOrigin(origin);
  }

  private async lookupWithDeadline(host: string, deadline: number) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new CoreError("NETWORK_REQUEST_FAILED", "Network lookup exceeded its deadline", {
        outcome: "not-applied",
        retryable: true
      });
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        this.lookupHost(host),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(
              new CoreError("NETWORK_REQUEST_FAILED", "Network lookup exceeded its deadline", {
                outcome: "not-applied",
                retryable: true
              })
            );
          }, remaining);
        })
      ]);
    } catch (error) {
      if (error instanceof CoreError) throw error;
      throw new CoreError("NETWORK_REQUEST_FAILED", "Network lookup failed", {
        outcome: "not-applied",
        retryable: true
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async request(request: NetworkRequest): Promise<NetworkResponse> {
    const method = request.method;
    const allowedMethods = this.policy.allowedMethods ?? DEFAULT_METHODS;
    if (!allowedMethods.includes(method)) {
      throw new CoreError("NETWORK_PROTOCOL_DENIED", `Method is not allowed: ${method}`);
    }
    const origin = normalizeOrigin(request.origin);
    if (!this.policy.allowedOrigins.map(normalizeOrigin).includes(origin)) {
      throw new CoreError("NETWORK_ORIGIN_DENIED", `Origin is not allowed: ${origin}`, { origin });
    }
    const url = new URL(origin);
    const protocol = url.protocol;
    const host = url.hostname;

    const headers = sanitizedHeaders(request.headers);
    const body = request.bodyBase64 ? Buffer.from(request.bodyBase64, "base64") : undefined;
    const maxRequestBytes = this.policy.maxRequestBytes ?? 8 * 1024 * 1024;
    if (body && body.length > maxRequestBytes) {
      throw new CoreError("NETWORK_RESPONSE_TOO_LARGE", "Request body exceeds limit", {
        maxRequestBytes
      });
    }
    if (request.auth) {
      if (!this.secrets) {
        throw new CoreError("SECRET_NOT_FOUND", "Secret resolver is unavailable");
      }
      const secret = this.secrets.resolveForOrigin(request.auth.secretRef, origin);
      headers.authorization = `${request.auth.scheme} ${secret}`;
    }

    const timeoutMs = boundedPositiveInteger(
      request.timeoutMs,
      this.policy.timeoutMs,
      10_000,
      "timeoutMs"
    );
    const maxResponseBytes = boundedPositiveInteger(
      request.maxResponseBytes,
      this.policy.maxResponseBytes,
      8 * 1024 * 1024,
      "maxResponseBytes"
    );
    const deadline = Date.now() + timeoutMs;
    const addresses = await this.lookupWithDeadline(host, deadline);
    if (addresses.length === 0) {
      throw new CoreError("NETWORK_ADDRESS_DENIED", "Host did not resolve");
    }
    const selected = addresses.find((entry) => {
      if (isBlockedAddress(entry.address)) {
        return this.policy.allowLoopbackForTests && isLoopbackAddress(entry.address);
      }
      return true;
    });
    if (!selected) {
      throw new CoreError("NETWORK_ADDRESS_DENIED", "Address is blocked", {
        host,
        addresses: addresses.map((entry) => entry.address)
      });
    }
    if (protocol === "http:" && !this.policy.allowLoopbackForTests) {
      throw new CoreError("NETWORK_PROTOCOL_DENIED", "HTTPS is required");
    }

    const remainingTimeoutMs = deadline - Date.now();
    if (remainingTimeoutMs <= 0) {
      throw new CoreError("NETWORK_REQUEST_FAILED", "Network request exceeded its deadline before dispatch", {
        outcome: "not-applied",
        retryable: true
      });
    }
    const port = url.port ? Number(url.port) : protocol === "https:" ? 443 : 80;

    return new Promise<NetworkResponse>((resolve, reject) => {
      let settled = false;
      let totalTimer: NodeJS.Timeout | undefined;
      const finish = (error: unknown, response?: NetworkResponse): void => {
        if (settled) return;
        settled = true;
        if (totalTimer) clearTimeout(totalTimer);
        if (error) reject(error);
        else if (response) resolve(response);
      };

      const requestFactory = protocol === "https:" ? httpsRequest : httpRequest;
      const client = requestFactory(
        {
          protocol,
          hostname: host,
          port,
          path: pathAndQuery(request.pathAndQuery),
          method,
          headers,
          agent: false,
          servername: protocol === "https:" ? host : undefined,
          lookup: ((hostname: string, options: unknown, callback: unknown) => {
            const cb = (typeof options === "function" ? options : callback) as (
              error: NodeJS.ErrnoException | null,
              address: string | Array<{ address: string; family: number }>,
              family?: number
            ) => void;
            if (typeof options === "object" && options && "all" in options) {
              cb(null, [{ address: selected.address, family: selected.family }]);
            } else {
              cb(null, selected.address, selected.family);
            }
          }) as never
        },
        (response) => {
          if (
            response.statusCode &&
            response.statusCode >= 300 &&
            response.statusCode < 400
          ) {
            response.resume();
            finish(
              new CoreError("NETWORK_REDIRECT_DENIED", "Redirects are not allowed by default", {
                status: response.statusCode
              })
            );
            return;
          }
          const chunks: Buffer[] = [];
          let total = 0;
          response.on("data", (chunk: Buffer) => {
            total += chunk.length;
            if (total > maxResponseBytes) {
              response.destroy();
              finish(
                new CoreError("NETWORK_RESPONSE_TOO_LARGE", "Response exceeds limit", {
                  maxResponseBytes
                })
              );
              return;
            }
            chunks.push(chunk);
          });
          response.on("end", () => {
            const headersOut: Record<string, string> = {};
            for (const [name, value] of Object.entries(response.headers)) {
              if (value !== undefined) headersOut[name] = Array.isArray(value) ? value.join(", ") : value;
            }
            finish(null, {
              status: response.statusCode ?? 0,
              headers: headersOut,
              bodyBase64: Buffer.concat(chunks).toString("base64"),
              truncated: false
            });
          });
          response.on("error", (error) => finish(error));
        }
      );

      client.on("error", (error) => {
        finish(
          new CoreError("NETWORK_REQUEST_FAILED", "Network request failed", {
            message: error.message,
            outcome: "unknown",
            retryable: false
          })
        );
      });
      // setTimeout 只覆盖 socket 空闲，持续低速滴流可以绕过它；这里再加一道总时长兜底。
      totalTimer = setTimeout(() => {
        client.destroy();
        finish(
          new CoreError("OPERATION_OUTCOME_UNKNOWN", "Network request exceeded total timeout", {
            timeoutMs,
            outcome: "unknown",
            retryable: false
          })
        );
      }, remainingTimeoutMs);
      totalTimer.unref?.();
      client.setTimeout(remainingTimeoutMs, () => {
        client.destroy();
        finish(
          new CoreError("OPERATION_OUTCOME_UNKNOWN", "Network request timed out", {
            timeoutMs,
            outcome: "unknown",
            retryable: false
          })
        );
      });
      if (body) client.write(body);
      client.end();
    });
  }
}
