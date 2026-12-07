import { createHash } from "node:crypto";

export type DigestValue = `sha256:${string}`;

export function deriveSha256Digest(bytes: Uint8Array): DigestValue {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}
