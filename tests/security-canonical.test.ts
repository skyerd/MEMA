import assert from "node:assert/strict";
import test from "node:test";
import {
  canonicalizeJson,
  parseJsonStrict
} from "../packages/common/src/canonical-json.js";
import { digestEquals, isDigest, sha256Bytes } from "../packages/common/src/digest.js";
import { expectCode } from "./helpers.js";

test("JCS 规范化排序键并拒绝非法 JSON 值", () => {
  assert.equal(
    canonicalizeJson({ z: 1, a: { b: 2, a: 1 }, list: [true, null] }),
    '{"a":{"a":1,"b":2},"list":[true,null],"z":1}'
  );
  assert.throws(
    () => canonicalizeJson({ value: Number.NaN }),
    (error) => expectCode(error, "INVALID_JSON_VALUE")
  );
  assert.throws(
    () => canonicalizeJson({ value: 1n }),
    (error) => expectCode(error, "INVALID_JSON_VALUE")
  );
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  assert.throws(
    () => canonicalizeJson(cyclic),
    (error) => expectCode(error, "JSON_CYCLE")
  );
});

test("严格 JSON 解析拒绝重复键、尾随内容和超深嵌套", () => {
  assert.deepEqual(parseJsonStrict('{"a":1,"b":[true,null]}'), {
    a: 1,
    b: [true, null]
  });
  assert.throws(
    () => parseJsonStrict('{"a":1,"a":2}'),
    (error) => expectCode(error, "INVALID_JSON")
  );
  assert.throws(
    () => parseJsonStrict('{"a":1} trailing'),
    (error) => expectCode(error, "INVALID_JSON")
  );
  assert.throws(
    () => parseJsonStrict("[[[0]]]", { maxDepth: 1 }),
    (error) => expectCode(error, "INVALID_JSON")
  );
});

test("SHA-256 摘要使用精确字节并支持常量时间比较", () => {
  const digest = sha256Bytes("abc");
  assert.equal(
    digest,
    "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
  );
  assert.equal(isDigest(digest), true);
  assert.equal(digestEquals(digest, sha256Bytes("abc")), true);
  assert.equal(digestEquals(digest, sha256Bytes("abd")), false);
  assert.equal(digestEquals(digest, "not-a-digest"), false);
});
