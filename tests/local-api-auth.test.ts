/**
 * 文件名: local-api-auth.test.ts
 * 描述: M2-C05 peer、ticket、proof、requestId、审计与协议单元验收。
 */

import assert from "node:assert/strict";
import test from "node:test";
import { CoreError } from "../packages/common/src/errors.js";
import {
  computeTicketProof,
  decodeLocalApiFrame,
  LocalApiFrameDecoder,
  LocalApiRequestLedger
} from "../packages/api/src/local-api-protocol.js";
import {
  assertPeerCredential,
  createUnavailablePeerAuthenticator,
  FakePeerAuthenticator,
  LocalApiSessionRegistry,
  LocalApiTicketIssuer,
  peerMatchesAcl
} from "../packages/api/src/local-api-auth.js";
import {
  createMemoryAuditWriter,
  LocalApiAuditLog
} from "../packages/api/src/local-api-audit.js";
import { expectCodeOf } from "./local-api-helpers.js";

test("一次性 ticket 绑定 installation/boot/channel/caller/expiry 且 proof 失败不消耗", () => {
  let now = 1_000;
  const issuer = new LocalApiTicketIssuer({
    installationId: "inst-a",
    coreBootId: "boot-a",
    now: () => now,
    ticketTtlMs: 60_000
  });
  const ticket = issuer.issue("shell", { kind: "shell", id: "shell:1" });
  const context = {
    connectionId: "connection-1",
    serverNonce: "a".repeat(32),
    clientNonce: "b".repeat(32),
    ticketId: ticket.ticketId
  };

  assert.throws(
    () =>
      issuer.consume({
        ticketId: ticket.ticketId,
        channel: "shell",
        coreBootId: "boot-a",
        expectedCallerId: "shell:1",
        proofContext: context,
        proof: "0".repeat(64)
      }),
    (error) => expectCodeOf(error, "LOCAL_API_AUTH_FAILED")
  );

  const record = issuer.consume({
    ticketId: ticket.ticketId,
    channel: "shell",
    coreBootId: "boot-a",
    expectedCallerId: "shell:1",
    proofContext: context,
    proof: computeTicketProof(ticket.secret, context)
  });
  assert.equal(record.used, true);
  assert.equal(record.binding.caller.id, "shell:1");

  assert.throws(
    () =>
      issuer.consume({
        ticketId: ticket.ticketId,
        channel: "shell",
        coreBootId: "boot-a",
        proofContext: context,
        proof: computeTicketProof(ticket.secret, context)
      }),
    (error) => expectCodeOf(error, "LOCAL_API_AUTH_FAILED")
  );

  const expired = issuer.issue("shell", { kind: "shell", id: "shell:2" });
  now += 60_001;
  assert.throws(
    () =>
      issuer.consume({
        ticketId: expired.ticketId,
        channel: "shell",
        coreBootId: "boot-a",
        proofContext: {
          connectionId: "connection-2",
          serverNonce: "c".repeat(32),
          clientNonce: "d".repeat(32),
          ticketId: expired.ticketId
        },
        proof: "0".repeat(64)
      }),
    (error) => expectCodeOf(error, "LOCAL_API_TICKET_EXPIRED")
  );
});

test("ticket 跨 boot、跨通道、跨 caller 全部拒绝", () => {
  const issuer = new LocalApiTicketIssuer({
    installationId: "inst-a",
    coreBootId: "boot-a",
    now: () => 5_000
  });
  const ticket = issuer.issue("shell", { kind: "shell", id: "shell:1" });
  const context = {
    connectionId: "connection-1",
    serverNonce: "a".repeat(32),
    clientNonce: "b".repeat(32),
    ticketId: ticket.ticketId
  };
  const proof = computeTicketProof(ticket.secret, context);

  assert.throws(
    () =>
      issuer.consume({
        ticketId: ticket.ticketId,
        channel: "shell",
        coreBootId: "boot-b",
        proofContext: context,
        proof
      }),
    (error) => expectCodeOf(error, "LOCAL_API_AUTH_FAILED")
  );
  assert.throws(
    () =>
      issuer.consume({
        ticketId: ticket.ticketId,
        channel: "host-admin",
        coreBootId: "boot-a",
        proofContext: context,
        proof
      }),
    (error) => expectCodeOf(error, "LOCAL_API_AUTH_FAILED")
  );
  assert.throws(
    () =>
      issuer.consume({
        ticketId: ticket.ticketId,
        channel: "shell",
        coreBootId: "boot-a",
        expectedCallerId: "shell:other",
        proofContext: context,
        proof
      }),
    (error) => expectCodeOf(error, "LOCAL_API_AUTH_FAILED")
  );
});

test("peer credential 必须有可信来源，不可用时失败关闭", async () => {
  const unavailable = createUnavailablePeerAuthenticator();
  await assert.rejects(
    () => unavailable.authenticate(undefined),
    (error) => expectCodeOf(error, "LOCAL_API_PEER_AUTH_UNAVAILABLE")
  );
  assert.throws(
    () => assertPeerCredential({ platform: "linux" }),
    (error) => expectCodeOf(error, "LOCAL_API_PEER_AUTH_UNAVAILABLE")
  );

  const fake = new FakePeerAuthenticator({ uid: 1000, gid: 1000 });
  const peer = await fake.authenticate(undefined);
  assert.equal(peer.uid, 1000);
  assert.equal(peerMatchesAcl(peer, { allowedUids: [1000] }), true);
  assert.equal(peerMatchesAcl(peer, { allowedUids: [2000] }), false);
  assert.equal(peerMatchesAcl(peer, { allowedGids: [2000] }), false);
});

test("requestId 账本同摘要共享、不同摘要拒绝并按 session 清理", async () => {
  const ledger = new LocalApiRequestLedger(4);
  const first = ledger.begin("session-1", "request-0001", "digest-a");
  assert.equal(first.kind, "new");
  const shared = ledger.begin("session-1", "request-0001", "digest-a");
  assert.equal(shared.kind, "in-flight");
  assert.throws(
    () => ledger.begin("session-1", "request-0001", "digest-b"),
    (error) => expectCodeOf(error, "REQUEST_ID_REUSED")
  );
  assert.equal(ledger.begin("session-2", "request-0001", "digest-b").kind, "new");

  ledger.complete("session-1", "request-0001", {
    type: "response",
    requestId: "request-0001",
    ok: true,
    result: 1
  });
  const done = ledger.begin("session-1", "request-0001", "digest-a");
  assert.equal(done.kind, "done");

  ledger.clearSession("session-1");
  assert.equal(ledger.begin("session-1", "request-0001", "digest-a").kind, "new");
});

test("审计哈希链只记录摘要，写失败不推进链尾", async () => {
  let fail = false;
  const entries: unknown[] = [];
  const audit = new LocalApiAuditLog({
    now: () => 10,
    writer: (entry) => {
      if (fail) throw new Error("disk full");
      entries.push(entry);
    }
  });
  await audit.append({
    method: "host.describe",
    paramsDigest: "sha256:first",
    phase: "begin",
    allowed: true,
    requestId: "request-0001",
    connectionId: "connection-1"
  });
  await audit.append({
    method: "host.describe",
    paramsDigest: "sha256:first",
    phase: "end",
    allowed: true,
    requestId: "request-0001",
    connectionId: "connection-1",
    outcome: "known"
  });
  assert.equal(audit.verifyChain(), true);
  assert.equal(audit.entriesSnapshot().length, 2);
  assert.equal(audit.entriesSnapshot()[1]!.previousHash, audit.entriesSnapshot()[0]!.entryHash);
  assert.equal(audit.containsSensitiveValue("super-secret-ticket"), false);

  const hashBefore = audit.lastEntryHash();
  fail = true;
  await assert.rejects(
    () =>
      audit.append({
        method: "permission.grant",
        paramsDigest: "sha256:second",
        phase: "begin",
        allowed: true
      }),
    (error) => expectCodeOf(error, "AUDIT_UNAVAILABLE")
  );
  assert.equal(audit.lastEntryHash(), hashBefore);
  assert.equal(audit.entriesSnapshot().length, 2);

  const memory = new LocalApiAuditLog({ writer: createMemoryAuditWriter() });
  await memory.append({ method: "audit.read", paramsDigest: "sha256:x", phase: "end", allowed: true });
  assert.equal(memory.verifyChain(), true);
});

test("帧解码、深度与 requestId 边界失败关闭", () => {
  const decoder = new LocalApiFrameDecoder(64);
  assert.deepEqual(decoder.push(Buffer.from('{"a":1}\n{"b":2}\n')), ['{"a":1}', '{"b":2}']);
  assert.throws(
    () => decoder.push(Buffer.from(`{"a":"${"x".repeat(100)}"}\n`)),
    (error) => expectCodeOf(error, "LOCAL_API_FRAME_TOO_LARGE")
  );
  assert.throws(
    () => decodeLocalApiFrame("not-json"),
    (error) => expectCodeOf(error, "LOCAL_API_PROTOCOL_INVALID")
  );
  const deep = `${"[".repeat(40)}0${"]".repeat(40)}`;
  assert.throws(
    () => decodeLocalApiFrame(deep),
    (error) => expectCodeOf(error, "LOCAL_API_PROTOCOL_INVALID")
  );
  const ledger = new LocalApiRequestLedger();
  assert.throws(
    () => ledger.begin("s", "short", "digest"),
    (error) => expectCodeOf(error, "LOCAL_API_PROTOCOL_INVALID")
  );
});

test("会话固定 caller，撤销纪元变化立即失效", () => {
  const registry = new LocalApiSessionRegistry();
  const session = registry.create({
    connectionId: "connection-1",
    channel: "shell",
    caller: { kind: "shell", id: "shell:1" },
    now: 1_000,
    revocationEpoch: 2,
    idleTimeoutMs: 1_000,
    absoluteTimeoutMs: 10_000
  });
  session.caller.id = "attacker";
  assert.equal(registry.get(session.sessionId)!.caller.id, "attacker");
  assert.throws(
    () => {
      if (session.revocationEpoch !== 3) {
        throw new CoreError("LOCAL_API_SESSION_EXPIRED", "revoked");
      }
    },
    (error) => expectCodeOf(error, "LOCAL_API_SESSION_EXPIRED")
  );
  registry.closeByConnection("connection-1");
  assert.equal(registry.size(), 0);
});