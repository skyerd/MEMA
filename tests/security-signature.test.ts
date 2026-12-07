import assert from "node:assert/strict";
import test from "node:test";
import {
  decodePublicKey,
  deriveKeyId,
  signPackageRelease,
  verifyPackageSignature
} from "../packages/security/src/signature.js";
import {
  evaluatePackageTrust,
  validateTrustStore
} from "../packages/security/src/trust-store.js";
import { validatePackageRelease } from "../packages/security/src/schemas.js";
import {
  corruptBase64Url,
  createRelease,
  createTestKeyPair,
  createTrustStore
} from "./security-helpers.js";
import { expectCode } from "./helpers.js";

test("Ed25519 签名可验证且任意关键字段被篡改后失败", () => {
  const publisher = createTestKeyPair();
  const release = createRelease();
  const signature = signPackageRelease(release, publisher.privateKey);
  release.signatures = [signature];

  assert.equal(validatePackageRelease(release).id, release.id);
  assert.equal(
    verifyPackageSignature(release, signature, publisher.publicKey),
    true
  );

  const tampered = structuredClone(release);
  tampered.version = "1.0.1";
  assert.equal(verifyPackageSignature(tampered, signature, publisher.publicKey), false);

  const tamperedArtifact = structuredClone(release);
  tamperedArtifact.artifact.sizeBytes += 1;
  assert.equal(
    verifyPackageSignature(tamperedArtifact, signature, publisher.publicKey),
    false
  );
});

test("签名绑定签名者 keyId，不能使用其他公钥验证", () => {
  const publisher = createTestKeyPair();
  const attacker = createTestKeyPair();
  const release = createRelease();
  release.signatures = [signPackageRelease(release, publisher.privateKey)];

  assert.throws(
    () => verifyPackageSignature(release, release.signatures[0]!, attacker.publicKey),
    (error) => expectCode(error, "SIGNATURE_KEY_MISMATCH")
  );
  assert.equal(deriveKeyId(publisher.publicKey), publisher.keyId);
  assert.equal(decodePublicKey(publisher.publicKeyBase64Url).asymmetricKeyType, "ed25519");
});

test("信任库校验 keyId、命名空间和证书角色", () => {
  const publisher = createTestKeyPair();
  const revoker = createTestKeyPair();
  const trustStore = createTrustStore(publisher, revoker);
  assert.equal(validateTrustStore(trustStore).keys.length, 2);

  const wrongKeyId = structuredClone(trustStore);
  wrongKeyId.keys[0]!.keyId = revoker.keyId;
  assert.throws(
    () => validateTrustStore(wrongKeyId),
    (error) => expectCode(error, "TRUST_KEY_ID_MISMATCH")
  );

  const missingNamespace = structuredClone(trustStore);
  delete missingNamespace.keys[0]!.publisherNamespaces;
  assert.throws(
    () => validateTrustStore(missingNamespace),
    (error) => expectCode(error, "INVALID_TRUST_STORE")
  );
});

test("发布者信任评估接受正确签名并拒绝越权命名空间与低信任", () => {
  const publisher = createTestKeyPair();
  const revoker = createTestKeyPair();
  const trustStore = createTrustStore(publisher, revoker);
  const release = createRelease();
  release.signatures = [signPackageRelease(release, publisher.privateKey)];

  const evaluation = evaluatePackageTrust(release, trustStore);
  assert.equal(evaluation.trustLevel, "publisher");
  assert.equal(evaluation.acceptedBy.length, 1);

  const foreignPublisher = createRelease({ publisher: "other.vendor" });
  foreignPublisher.signatures = [
    signPackageRelease(foreignPublisher, publisher.privateKey)
  ];
  assert.throws(
    () => evaluatePackageTrust(foreignPublisher, trustStore),
    (error) => expectCode(error, "PUBLISHER_NAMESPACE_NOT_TRUSTED")
  );

  assert.throws(
    () => evaluatePackageTrust(release, trustStore, "host"),
    (error) => expectCode(error, "TRUST_LEVEL_INSUFFICIENT")
  );
});

test("未知签名者、禁用密钥、最低版本与坏签名全部失败关闭", () => {
  const publisher = createTestKeyPair();
  const attacker = createTestKeyPair();
  const revoker = createTestKeyPair();
  const trustStore = createTrustStore(publisher, revoker);
  const release = createRelease();
  release.signatures = [signPackageRelease(release, publisher.privateKey)];

  const unknown = createRelease();
  unknown.signatures = [signPackageRelease(unknown, attacker.privateKey)];
  assert.throws(
    () => evaluatePackageTrust(unknown, trustStore),
    (error) => expectCode(error, "SIGNER_NOT_TRUSTED")
  );

  const disabled = structuredClone(trustStore);
  disabled.keys[0]!.enabled = false;
  assert.throws(
    () => evaluatePackageTrust(release, disabled),
    (error) => expectCode(error, "SIGNER_NOT_TRUSTED")
  );

  const downgraded = structuredClone(trustStore);
  downgraded.policy.minimumVersions[release.id] = "2.0.0";
  assert.throws(
    () => evaluatePackageTrust(release, downgraded),
    (error) => expectCode(error, "PACKAGE_DOWNGRADE_BLOCKED")
  );

  const corrupted = structuredClone(release);
  corrupted.signatures[0]!.signature = corruptBase64Url(
    corrupted.signatures[0]!.signature
  );
  assert.throws(
    () => evaluatePackageTrust(corrupted, trustStore),
    (error) => expectCode(error, "SIGNATURE_INVALID")
  );
});


