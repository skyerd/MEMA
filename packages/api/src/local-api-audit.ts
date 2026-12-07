/**
 * 文件名: local-api-audit.ts
 * 描述: 本地物理 API 的哈希链审计。只记录 paramsDigest，不记录 ticket、密钥或敏感参数。
 */

import { createHash } from "node:crypto";
import { canonicalizeJson } from "../../common/src/canonical-json.js";
import { CoreError } from "../../common/src/errors.js";
import type { LocalApiChannelKind } from "./local-api-channels.js";

export type LocalApiAuditPhase = "session.open" | "begin" | "end" | "session.close" | "disconnect";

export interface LocalApiAuditPeer {
  pid?: number;
  uid?: number;
  gid?: number;
  platform?: string;
}

export interface LocalApiAuditInput {
  requestId?: string;
  connectionId?: string;
  sessionId?: string;
  channel?: LocalApiChannelKind;
  caller?: { kind: string; id: string };
  peer?: LocalApiAuditPeer;
  method: string;
  paramsDigest: string;
  phase: LocalApiAuditPhase;
  allowed: boolean;
  code?: string;
  outcome?: "known" | "unknown";
  revocationEpoch?: number;
}

export interface LocalApiAuditEntry extends LocalApiAuditInput {
  sequence: number;
  timestamp: number;
  previousHash: string;
  entryHash: string;
}

export type LocalApiAuditWriter = (
  entry: LocalApiAuditEntry
) => void | Promise<void>;

export interface LocalApiAuditOptions {
  writer?: LocalApiAuditWriter;
  now?: () => number;
  maxEntries?: number;
}

const GENESIS_HASH = "GENESIS";
const DEFAULT_MAX_ENTRIES = 4096;

function sanitizePeer(peer: LocalApiAuditPeer | undefined): LocalApiAuditPeer | undefined {
  if (!peer) return undefined;
  return {
    ...(typeof peer.pid === "number" ? { pid: peer.pid } : {}),
    ...(typeof peer.uid === "number" ? { uid: peer.uid } : {}),
    ...(typeof peer.gid === "number" ? { gid: peer.gid } : {}),
    ...(typeof peer.platform === "string" ? { platform: peer.platform } : {})
  };
}

function entryHashOf(entry: Omit<LocalApiAuditEntry, "entryHash">): string {
  const material = canonicalizeJson(entry);
  return `sha256:${createHash("sha256").update(material, "utf8").digest("hex")}`;
}

/**
 * 追加式哈希链审计。写入失败会抛出 AUDIT_UNAVAILABLE，且不推进链尾，
 * 由调用方决定特权写是否继续。
 */
export class LocalApiAuditLog {
  private readonly entries: LocalApiAuditEntry[] = [];
  private readonly writer?: LocalApiAuditWriter;
  private readonly now: () => number;
  private readonly maxEntries: number;
  private lastHash = GENESIS_HASH;
  private sequence = 0;

  constructor(options: LocalApiAuditOptions = {}) {
    this.writer = options.writer;
    this.now = options.now ?? (() => Date.now());
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  }

  async append(input: LocalApiAuditInput): Promise<LocalApiAuditEntry> {
    if (!this.writer) {
      throw new CoreError(
        "AUDIT_UNAVAILABLE",
        "Local API audit writer is not configured",
        { reason: "audit-writer-unavailable" }
      );
    }
    const base: Omit<LocalApiAuditEntry, "entryHash"> = {
      sequence: this.sequence + 1,
      timestamp: this.now(),
      previousHash: this.lastHash,
      method: input.method,
      paramsDigest: input.paramsDigest,
      phase: input.phase,
      allowed: input.allowed,
      ...(input.requestId ? { requestId: input.requestId } : {}),
      ...(input.connectionId ? { connectionId: input.connectionId } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.channel ? { channel: input.channel } : {}),
      ...(input.caller ? { caller: { kind: input.caller.kind, id: input.caller.id } } : {}),
      ...(input.peer ? { peer: sanitizePeer(input.peer) } : {}),
      ...(input.code ? { code: input.code } : {}),
      ...(input.outcome ? { outcome: input.outcome } : {}),
      ...(typeof input.revocationEpoch === "number"
        ? { revocationEpoch: input.revocationEpoch }
        : {})
    };
    const entry: LocalApiAuditEntry = { ...base, entryHash: entryHashOf(base) };
    try {
      await this.writer(entry);
    } catch (error) {
      throw new CoreError(
        "AUDIT_UNAVAILABLE",
        "Local API audit write failed",
        { cause: error instanceof CoreError ? error.code : "audit-write-failed" }
      );
    }
    this.sequence = entry.sequence;
    this.lastHash = entry.entryHash;
    this.entries.push(entry);
    while (this.entries.length > this.maxEntries) this.entries.shift();
    return entry;
  }

  entriesSnapshot(): LocalApiAuditEntry[] {
    return this.entries.map((entry) => ({
      ...entry,
      ...(entry.caller ? { caller: { ...entry.caller } } : {}),
      ...(entry.peer ? { peer: { ...entry.peer } } : {})
    }));
  }

  lastEntryHash(): string {
    return this.lastHash;
  }

  verifyChain(): boolean {
    let previous = GENESIS_HASH;
    for (const entry of this.entries) {
      if (entry.previousHash !== previous) return false;
      const { entryHash, ...rest } = entry;
      if (entryHashOf(rest) !== entryHash) return false;
      previous = entryHash;
    }
    return true;
  }

  containsSensitiveValue(value: string): boolean {
    if (!value) return false;
    return this.entries.some((entry) =>
      Object.values(entry).some((field) => typeof field === "string" && field.includes(value))
    );
  }
}

export function createMemoryAuditWriter(
  onWrite?: (entry: LocalApiAuditEntry) => void
): LocalApiAuditWriter {
  return (entry) => {
    onWrite?.(entry);
  };
}

export function isAuditUnavailable(error: unknown): boolean {
  return error instanceof CoreError && error.code === "AUDIT_UNAVAILABLE";
}