import assert from "node:assert/strict";
import test from "node:test";
import {
  apiVersionSatisfies,
  capabilityApiCompatible,
  compareVersions,
  maxSatisfying,
  parseVersion,
  satisfies
} from "../packages/common/src/semver.js";
import { CoreError } from "../packages/common/src/errors.js";
import { expectCode } from "./helpers.js";

test("semver 比较与范围解析", () => {
  assert.equal(compareVersions("1.2.3", "1.2.4"), -1);
  assert.equal(compareVersions("1.2.3-beta.1", "1.2.3"), -1);
  assert.equal(compareVersions("2.0.0", "1.9.9"), 1);

  assert.equal(satisfies("1.2.3", "^1.0.0"), true);
  assert.equal(satisfies("2.0.0", "^1.0.0"), false);
  assert.equal(satisfies("0.2.5", "^0.2.0"), true);
  assert.equal(satisfies("0.3.0", "^0.2.0"), false);
  assert.equal(satisfies("1.2.9", "~1.2.0"), true);
  assert.equal(satisfies("1.3.0", "~1.2.0"), false);
  assert.equal(satisfies("1.2.3", ">=1.0.0 <2.0.0"), true);
  assert.equal(satisfies("1.2.3", "1.2"), true);
  assert.equal(satisfies("1.2.3", "1"), true);
  assert.equal(satisfies("2.0.0", "1"), false);
});

test("apiVersion 语义区分 coreApi 与 capabilityApi", () => {
  assert.equal(apiVersionSatisfies("1.3", "^1.0"), true);
  assert.equal(apiVersionSatisfies("2.0", "^1.0"), false);
  assert.equal(capabilityApiCompatible("1.3", "1.1"), true);
  assert.equal(capabilityApiCompatible("1.0", "1.1"), false);
  assert.equal(capabilityApiCompatible("2.0", "1.1"), false);
});

test("maxSatisfying 选择最高兼容版本且忽略不合法版本", () => {
  assert.equal(maxSatisfying(["1.0.0", "1.2.0", "2.0.0"], "^1.0.0"), "1.2.0");
  assert.equal(maxSatisfying(["1.0.0"], "^2.0.0"), null);
});

test("非法版本返回结构化错误", () => {
  assert.throws(
    () => parseVersion("v1.0"),
    (error) => expectCode(error, "INVALID_VERSION")
  );
  assert.throws(
    () => satisfies("1.0.0", "~bad"),
    (error) => error instanceof CoreError
  );
});
