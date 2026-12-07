import { sign, verify, type KeyObject } from "node:crypto";
import {
  canonicalizeJson,
  domainSeparatedBytes,
  parseJsonStrict
} from "../../common/src/canonical-json.js";
import { CoreError } from "../../common/src/errors.js";
import type {
  PackageRelease,
  RevocationEntry,
  RevocationList,
  RevocationListSnapshot,
  TrustStore
} from "../../spec/src/types.js";
import { encodeBase64Url, decodePublicKey, deriveKeyId } from "./signature.js";
import {
  validateRevocationList,
  validateTrustStore
} from "./schemas.js";

const REVOCATION_SIGNATURE_DOMAIN = "insertall/revocation-list/v1";
const DEFAULT_CLOCK_SKEW_MS = 5 * 60 * 1000;

export interface RevocationCheckResult {
  revoked: boolean;
  matches: RevocationEntry[];
}

export interface RevocationStoreOptions {
  clock?: () => number;
  clockSkewMs?: number;
}

interface StoredList {
  listId: string;
  issuerKeyId: string;
  sequence: number;
  issuedAt: string;
  expiresAt: string;
  entries: RevocationEntry[];
  acceptedAt: number;
}

function timestamp(value: string, field: string): number {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    throw new CoreError("INVALID_REVOCATION_LIST", `Invalid timestamp: ${field}`, {
      field,
      value
    });
  }
  return parsed;
}

function entryIdentity(entry: RevocationEntry): string {
  return `${entry.scope}:${entry.id}`;
}

function entryContent(entry: RevocationEntry): string {
  return canonicalizeJson(entry);
}

function revocationListKey(listId: string, issuerKeyId: string): string {
  return JSON.stringify([listId, issuerKeyId]);
}

function revocationSigningBody(list: Omit<RevocationList, "signature">): unknown {
  return {
    schemaVersion: list.schemaVersion,
    listId: list.listId,
    issuerKeyId: list.issuerKeyId,
    sequence: list.sequence,
    issuedAt: list.issuedAt,
    expiresAt: list.expiresAt,
    entries: list.entries,
    algorithm: list.algorithm
  };
}

export function signRevocationList(
  input: Omit<RevocationList, "signature" | "algorithm"> & { algorithm?: "ed25519" },
  privateKey: KeyObject | string
): RevocationList {
  const unsigned: Omit<RevocationList, "signature"> = {
    ...input,
    algorithm: "ed25519"
  };
  const signature = sign(
    null,
    domainSeparatedBytes(REVOCATION_SIGNATURE_DOMAIN, revocationSigningBody(unsigned)),
    privateKey
  );
  return {
    ...unsigned,
    signature: encodeBase64Url(signature)
  };
}

export function parseRevocationList(text: string): RevocationList {
  return validateRevocationList(parseJsonStrict(text));
}

export class RevocationStore {
  private readonly clock: () => number;
  private readonly clockSkewMs: number;
  private readonly lists = new Map<string, StoredList>();
  private epoch = 0;

  constructor(options: RevocationStoreOptions = {}) {
    this.clock = options.clock ?? (() => Date.now());
    this.clockSkewMs = options.clockSkewMs ?? DEFAULT_CLOCK_SKEW_MS;
  }

  applyList(input: unknown, trustStoreInput: unknown): RevocationList {
    const list = validateRevocationList(input);
    const trustStore = validateTrustStore(trustStoreInput);
    const policy = trustStore.policy.revocationLists.find(
      (item) => item.listId === list.listId && item.issuerKeyId === list.issuerKeyId
    );
    if (!policy) {
      throw new CoreError(
        "REVOCATION_LIST_INVALID",
        `Revocation list ${list.listId} is not configured`,
        { listId: list.listId, issuerKeyId: list.issuerKeyId }
      );
    }

    const key = trustStore.keys.find(
      (candidate) =>
        candidate.keyId === list.issuerKeyId &&
        candidate.enabled &&
        candidate.roles.includes("revoker")
    );
    if (!key) {
      throw new CoreError("SIGNER_NOT_TRUSTED", "Revocation list issuer is not trusted", {
        listId: list.listId,
        issuerKeyId: list.issuerKeyId
      });
    }

    const publicKey = decodePublicKey(key.publicKey);
    if (deriveKeyId(publicKey) !== list.issuerKeyId) {
      throw new CoreError("REVOCATION_LIST_INVALID", "Revocation issuer key mismatch");
    }
    const signatureValid = (() => {
      try {
        return verify(
          null,
          domainSeparatedBytes(REVOCATION_SIGNATURE_DOMAIN, revocationSigningBody(list)),
          publicKey,
          Buffer.from(list.signature, "base64url")
        );
      } catch {
        return false;
      }
    })();
    if (!signatureValid) {
      throw new CoreError("REVOCATION_LIST_INVALID", "Revocation list signature is invalid", {
        listId: list.listId
      });
    }

    const now = this.clock();
    const issuedAt = timestamp(list.issuedAt, "issuedAt");
    const expiresAt = timestamp(list.expiresAt, "expiresAt");
    if (issuedAt > now + this.clockSkewMs) {
      throw new CoreError("REVOCATION_LIST_INVALID", "Revocation list is issued in the future", {
        listId: list.listId
      });
    }
    if (expiresAt < issuedAt) {
      throw new CoreError("INVALID_REVOCATION_LIST", "Revocation list expiry precedes issue");
    }
    if (expiresAt + this.clockSkewMs < now || issuedAt + policy.maxAgeMs + this.clockSkewMs < now) {
      throw new CoreError("REVOCATION_LIST_STALE", "Revocation list is stale", {
        listId: list.listId,
        expiresAt: list.expiresAt,
        maxAgeMs: policy.maxAgeMs
      });
    }

    const previous = this.lists.get(revocationListKey(list.listId, list.issuerKeyId));
    if (previous && list.sequence <= previous.sequence) {
      throw new CoreError("REVOCATION_LIST_ROLLBACK", "Revocation list sequence did not increase", {
        listId: list.listId,
        current: previous.sequence,
        received: list.sequence
      });
    }

    const merged = new Map<string, RevocationEntry>();
    for (const entry of previous?.entries ?? []) {
      merged.set(entryIdentity(entry), entry);
    }
    for (const entry of list.entries) {
      timestamp(entry.revokedAt, "entry.revokedAt");
      const identity = entryIdentity(entry);
      const existing = merged.get(identity);
      if (existing && entryContent(existing) !== entryContent(entry)) {
        throw new CoreError(
          "REVOCATION_LIST_INVALID",
          `Conflicting revocation entry id: ${entry.id}`,
          { listId: list.listId, entryId: entry.id }
        );
      }
      merged.set(identity, structuredClone(entry));
    }

    this.lists.set(revocationListKey(list.listId, list.issuerKeyId), {
      listId: list.listId,
      issuerKeyId: list.issuerKeyId,
      sequence: list.sequence,
      issuedAt: list.issuedAt,
      expiresAt: list.expiresAt,
      entries: [...merged.values()],
      acceptedAt: now
    });
    this.epoch += 1;
    return structuredClone(list);
  }

  assertReadyForActivation(trustStoreInput: unknown): void {
    const trustStore = validateTrustStore(trustStoreInput);
    const now = this.clock();
    for (const policy of trustStore.policy.revocationLists) {
      const stored = this.lists.get(revocationListKey(policy.listId, policy.issuerKeyId));
      if (!stored) {
        throw new CoreError("REVOCATION_LIST_MISSING", `Missing revocation list ${policy.listId}`, {
          listId: policy.listId
        });
      }
      const issuedAt = timestamp(stored.issuedAt, "issuedAt");
      const expiresAt = timestamp(stored.expiresAt, "expiresAt");
      if (expiresAt + this.clockSkewMs < now || issuedAt + policy.maxAgeMs + this.clockSkewMs < now) {
        throw new CoreError("REVOCATION_LIST_STALE", `Revocation list ${policy.listId} is stale`, {
          listId: policy.listId
        });
      }
    }
  }

  checkRelease(release: PackageRelease): RevocationCheckResult {
    const signatureKeyIds = new Set(release.signatures.map((signature) => signature.keyId));
    const matches: RevocationEntry[] = [];
    for (const list of this.lists.values()) {
      for (const entry of list.entries) {
        if (entry.scope === "artifact" && entry.digest === release.artifact.digest) {
          matches.push(entry);
        } else if (
          entry.scope === "release" &&
          entry.packageId === release.id &&
          entry.version === release.version
        ) {
          matches.push(entry);
        } else if (entry.scope === "package" && entry.packageId === release.id) {
          matches.push(entry);
        } else if (entry.scope === "key" && signatureKeyIds.has(entry.keyId)) {
          matches.push(entry);
        }
      }
    }
    return { revoked: matches.length > 0, matches: structuredClone(matches) };
  }

  assertReleaseAllowed(release: PackageRelease): void {
    const result = this.checkRelease(release);
    if (!result.revoked) return;
    const keyMatch = result.matches.some((entry) => entry.scope === "key");
    throw new CoreError(
      keyMatch ? "SIGNING_KEY_REVOKED" : "PACKAGE_REVOKED",
      keyMatch ? "Package signing key is revoked" : "Package release is revoked",
      {
        packageId: release.id,
        version: release.version,
        matches: result.matches
      }
    );
  }

  isKeyRevoked(keyId: string): boolean {
    for (const list of this.lists.values()) {
      if (
        list.entries.some(
          (entry) => entry.scope === "key" && entry.keyId === keyId
        )
      ) {
        return true;
      }
    }
    return false;
  }

  getSnapshot(): RevocationListSnapshot[] {
    return [...this.lists.values()]
      .sort(
        (left, right) =>
          left.listId.localeCompare(right.listId) ||
          left.issuerKeyId.localeCompare(right.issuerKeyId)
      )
      .map((item) => ({
        listId: item.listId,
        issuerKeyId: item.issuerKeyId,
        sequence: item.sequence,
        issuedAt: item.issuedAt,
        expiresAt: item.expiresAt,
        entries: structuredClone(item.entries)
      }));
  }

  restoreSnapshot(snapshot: RevocationListSnapshot[]): void {
    this.lists.clear();
    for (const item of snapshot) {
      const entries = structuredClone(item.entries);
      const identities = new Set<string>();
      for (const entry of entries) {
        const identity = entryIdentity(entry);
        if (identities.has(identity)) {
          throw new CoreError("INVALID_REVOCATION_SNAPSHOT", `Duplicate entry ${identity}`);
        }
        identities.add(identity);
      }
      const key = revocationListKey(item.listId, item.issuerKeyId);
      if (this.lists.has(key)) {
        throw new CoreError("INVALID_REVOCATION_SNAPSHOT", "Duplicate revocation list identity", {
          listId: item.listId,
          issuerKeyId: item.issuerKeyId
        });
      }
      this.lists.set(key, {
        ...item,
        entries,
        acceptedAt: this.clock()
      });
    }
    this.epoch += 1;
  }

  getRevocationEpoch(): number {
    return this.epoch;
  }

  listSnapshots(): RevocationListSnapshot[] {
    return this.getSnapshot();
  }
}
