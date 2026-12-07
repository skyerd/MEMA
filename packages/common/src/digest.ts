/**
 * 文件名: digest.ts
 * 描述: SHA-256 摘要生成、校验与常量时间比较。
 */

import { createHash, timingSafeEqual } from "node:crypto";
import { CoreError } from "./errors.js";
import { canonicalJsonBytes } from "./canonical-json.js";

export type Sha256Digest = `sha256:${string}`;

const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;

export function sha256Bytes(value: Uint8Array | string): Sha256Digest {
  const bytes = typeof value === "string" ? Buffer.from(value, "utf8") : value;
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

export function sha256Json(value: unknown): Sha256Digest {
  return sha256Bytes(canonicalJsonBytes(value));
}

export function isDigest(value: unknown): value is Sha256Digest {
  return typeof value === "string" && DIGEST_PATTERN.test(value);
}

export function assertDigest(value: unknown, field = "digest"): asserts value is Sha256Digest {
  if (!isDigest(value)) {
    throw new CoreError("INVALID_DIGEST", `Invalid SHA-256 digest in ${field}`, { field, value });
  }
}

export function digestEquals(left: unknown, right: unknown): boolean {
  if (!isDigest(left) || !isDigest(right)) return false;
  const leftBytes = Buffer.from(left.slice("sha256:".length), "hex");
  const rightBytes = Buffer.from(right.slice("sha256:".length), "hex");
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}