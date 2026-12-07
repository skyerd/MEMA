import assert from "node:assert/strict";
import test from "node:test";
import {
  RevocationStore,
  signRevocationList
} from "../packages/security/src/revocation-store.js";
import type { RevocationList } from "../packages/spec/src/types.js";
import {
  corruptBase64Url,
  createRelease,
  createTestKeyPair,
  createTrustStore
} from "./security-helpers.js";
import { expectCode } from "./helpers.js";

const NOW = 1_700_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

type UnsignedRevocationList = Omit<RevocationList, "signature" | "algorithm"> & {
  algorithm?: "ed25519";
};

function baseList(
  issuerKeyId: string,
  overrides: Partial<UnsignedRevocationList> = {}
): UnsignedRevocationList {
  return {
    schemaVersion: 1,
    listId: "main",
    issuerKeyId,
    sequence: 1,
    issuedAt: new Date(NOW - 1000).toISOString(),
    expiresAt: new Date(NOW + DAY).toISOString(),
    entries: [],
    ...overrides
  };
}

test("撤销列表签名验证、合并保留旧条目并拒绝序号回退", () => {
  const publisher = createTestKeyPair();
  const revoker = createTestKeyPair();
  const trustStore = createTrustStore(publisher, revoker);
  const store = new RevocationStore({ clock: () => NOW });
  const release = createRelease();

  const first = signRevocationList(
    baseList(revoker.keyId, {
      entries: [
        {
          id: "rev-1",
          scope: "artifact",
          digest: release.artifact.digest,
          reason: "malicious",
          revokedAt: new Date(NOW - 500).toISOString()
        }
      ]
    }),
    revoker.privateKey
  );
  store.applyList(first, trustStore);
  assert.throws(
    () => store.assertReleaseAllowed(release),
    (error) => expectCode(error, "PACKAGE_REVOKED")
  );

  const second = signRevocationList(
    baseList(revoker.keyId, {
      sequence: 2,
      issuedAt: new Date(NOW + 1).toISOString(),
      expiresAt: new Date(NOW + DAY + 1).toISOString(),
      entries: [
        {
          id: "rev-2",
          scope: "package",
          packageId: "org.test.plugins.other",
          reason: "policy-violation",
          revokedAt: new Date(NOW).toISOString()
        }
      ]
    }),
    revoker.privateKey
  );
  store.applyList(second, trustStore);
  const snapshots = store.getSnapshot();
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0]?.sequence, 2);
  assert.equal(snapshots[0]?.entries.length, 2);

  assert.throws(
    () => store.applyList(first, trustStore),
    (error) => expectCode(error, "REVOCATION_LIST_ROLLBACK")
  );
  store.assertReadyForActivation(trustStore);
});

test("撤销列表拒绝坏签名、过期、未来时间和错误 issuer", () => {
  const publisher = createTestKeyPair();
  const revoker = createTestKeyPair();
  const trustStore = createTrustStore(publisher, revoker);
  const store = new RevocationStore({ clock: () => NOW });
  const valid = signRevocationList(baseList(revoker.keyId), revoker.privateKey);

  const badSignature = structuredClone(valid);
  badSignature.signature = corruptBase64Url(badSignature.signature);
  assert.throws(
    () => store.applyList(badSignature, trustStore),
    (error) => expectCode(error, "REVOCATION_LIST_INVALID")
  );

  const expired = signRevocationList(
    baseList(revoker.keyId, {
      issuedAt: new Date(NOW - 2 * DAY).toISOString(),
      expiresAt: new Date(NOW - DAY).toISOString()
    }),
    revoker.privateKey
  );
  assert.throws(
    () => store.applyList(expired, trustStore),
    (error) => expectCode(error, "REVOCATION_LIST_STALE")
  );

  const future = signRevocationList(
    baseList(revoker.keyId, {
      issuedAt: new Date(NOW + 10 * 60 * 1000).toISOString(),
      expiresAt: new Date(NOW + DAY).toISOString()
    }),
    revoker.privateKey
  );
  assert.throws(
    () => store.applyList(future, trustStore),
    (error) => expectCode(error, "REVOCATION_LIST_INVALID")
  );

  const wrongIssuer = signRevocationList(
    baseList(publisher.keyId),
    publisher.privateKey
  );
  assert.throws(
    () => store.applyList(wrongIssuer, trustStore),
    (error) => expectCode(error, "REVOCATION_LIST_INVALID")
  );
});

test("密钥、包、版本和制品撤销范围精确匹配", () => {
  const publisher = createTestKeyPair();
  const revoker = createTestKeyPair();
  const trustStore = createTrustStore(publisher, revoker);
  const store = new RevocationStore({ clock: () => NOW });
  const release = createRelease();
  release.signatures = [
    {
      algorithm: "ed25519",
      keyId: publisher.keyId,
      signature: "a".repeat(86)
    }
  ];

  const list = signRevocationList(
    baseList(revoker.keyId, {
      entries: [
        {
          id: "release",
          scope: "release",
          packageId: release.id,
          version: release.version,
          reason: "vulnerable",
          revokedAt: new Date(NOW).toISOString()
        },
        {
          id: "other",
          scope: "package",
          packageId: "org.test.plugins.other",
          reason: "malicious",
          revokedAt: new Date(NOW).toISOString()
        }
      ]
    }),
    revoker.privateKey
  );
  store.applyList(list, trustStore);
  assert.equal(store.checkRelease(release).revoked, true);
  assert.equal(
    store.checkRelease(
      createRelease({
        id: "org.test.plugins.unrelated",
        version: "1.0.0"
      })
    ).revoked,
    false
  );

  const keyStore = new RevocationStore({ clock: () => NOW });
  keyStore.applyList(
    signRevocationList(
      baseList(revoker.keyId, {
        entries: [
          {
            id: "key",
            scope: "key",
            keyId: publisher.keyId,
            reason: "key-compromise",
            revokedAt: new Date(NOW).toISOString()
          }
        ]
      }),
      revoker.privateKey
    ),
    trustStore
  );
  assert.throws(
    () => keyStore.assertReleaseAllowed(release),
    (error) => expectCode(error, "SIGNING_KEY_REVOKED")
  );
});

test("缺少已配置撤销列表时禁止激活", () => {
  const publisher = createTestKeyPair();
  const revoker = createTestKeyPair();
  const trustStore = createTrustStore(publisher, revoker);
  const store = new RevocationStore({ clock: () => NOW });
  assert.throws(
    () => store.assertReadyForActivation(trustStore),
    (error) => expectCode(error, "REVOCATION_LIST_MISSING")
  );
});
