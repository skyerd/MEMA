/**
 * 文件名: declarative-expression.test.ts
 * 描述: M2-D02 白名单表达式求值、原型防护和静态预算负向测试。
 */

import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { CoreError } from "../packages/common/src/errors.js";
import {
  assertExpression,
  collectExpressionReferences,
  evaluateExpression,
  isPlainObjectValue
} from "../packages/declarative/src/expression.js";
import type { DeclarativeExpression, JsonValue } from "../packages/spec/src/types.js";
import { expectCode, root } from "./helpers.js";

function expr(value: unknown): DeclarativeExpression {
  return value as unknown as DeclarativeExpression;
}

function asJson(value: unknown): JsonValue {
  return value as unknown as JsonValue;
}

test("表达式可读取白名单变量与安全 get 路径", () => {
  const result = evaluateExpression(
    expr({
      object: {
        name: { var: "$input.user.name" },
        firstItem: { get: { var: "$input.items" }, path: ["0"] },
        eventId: { var: "$event.id" },
        missing: { var: "$input.user.unknown" }
      }
    }),
    {
      input: asJson({ user: { name: "Ada" }, items: ["alpha", "beta"] }),
      event: asJson({ id: "evt-1" })
    }
  );

  assert.deepEqual(result, {
    name: "Ada",
    firstItem: "alpha",
    eventId: "evt-1",
    missing: null
  });
});

test("表达式实现比较、逻辑、算术、字符串与数组白名单函数", () => {
  assert.equal(evaluateExpression(expr({ op: "add", args: [2, 3] })), 5);
  assert.equal(evaluateExpression(expr({ op: "subtract", args: [9, 4] })), 5);
  assert.equal(evaluateExpression(expr({ op: "multiply", args: [3, 4] })), 12);
  assert.equal(evaluateExpression(expr({ op: "divide", args: [8, 2] })), 4);
  assert.equal(evaluateExpression(expr({ op: "modulo", args: [9, 4] })), 1);
  assert.equal(evaluateExpression(expr({ op: "lt", args: [1, 2] })), true);
  assert.equal(evaluateExpression(expr({ op: "ge", args: ["b", "b"] })), true);
  assert.equal(evaluateExpression(expr({ op: "and", args: [true, true] })), true);
  assert.equal(evaluateExpression(expr({ op: "or", args: [false, true] })), true);
  assert.equal(evaluateExpression(expr({ op: "not", args: [false] })), true);
  assert.equal(evaluateExpression(expr({ op: "eq", args: [{ array: [1, 2] }, { array: [1, 2] }] })), true);
  assert.equal(evaluateExpression(expr({ op: "concat", args: ["a", "b", "c"] })), "abc");
  assert.deepEqual(evaluateExpression(expr({ op: "split", args: ["a,b", ","] })), ["a", "b"]);
  assert.equal(evaluateExpression(expr({ op: "trim", args: ["  x  "] })), "x");
  assert.equal(evaluateExpression(expr({ op: "lower", args: ["ABC"] })), "abc");
  assert.equal(evaluateExpression(expr({ op: "upper", args: ["abc"] })), "ABC");
  assert.equal(evaluateExpression(expr({ op: "length", args: [{ array: [1, 2, 3] }] })), 3);
  assert.equal(evaluateExpression(expr({ op: "first", args: [{ array: [7, 8] }] })), 7);
  assert.equal(evaluateExpression(expr({ op: "last", args: [{ array: [7, 8] }] })), 8);
  assert.equal(evaluateExpression(expr({ op: "first", args: [{ array: [] }] })), null);
  assert.equal(evaluateExpression(expr({ op: "coalesce", args: [null, "fallback"] })), "fallback");
});

test("object/array 构造和步骤引用保持严格 JSON 结构", () => {
  const result = evaluateExpression(
    expr({
      object: {
        pair: { array: [{ var: "$steps.seed" }, 2] },
        nested: { object: { ok: true } }
      }
    }),
    { steps: { seed: asJson("value") } }
  );
  assert.deepEqual(result, { pair: ["value", 2], nested: { ok: true } });
});

test("变量引用收集用于静态依赖检查", () => {
  const references = collectExpressionReferences(
    expr({
      object: {
        a: { var: "$input.name" },
        b: { get: { var: "$steps.load" }, path: ["items"] },
        c: { op: "concat", args: [{ var: "$event.id" }, { var: "$context.host" }] }
      }
    })
  );
  assert.deepEqual(
    references.map((item) => item.raw),
    ["$input.name", "$steps.load", "$event.id", "$context.host"]
  );
});

test("原型链与危险属性访问被拒绝", () => {
  assert.throws(() => assertExpression(expr({ var: "$input.__proto__" })), (error) =>
    expectCode(error, "DECLARATIVE_UNSAFE_PROPERTY")
  );
  assert.throws(
    () => assertExpression(expr({ get: { var: "$input" }, path: ["constructor"] })),
    (error) => expectCode(error, "DECLARATIVE_UNSAFE_PROPERTY")
  );
  const dangerousEntries = JSON.parse('{"__proto__":{"polluted":true}}') as Record<string, unknown>;
  assert.throws(
    () => assertExpression(expr({ object: dangerousEntries })),
    (error) => expectCode(error, "DECLARATIVE_UNSAFE_PROPERTY")
  );

  const pollutedInput = JSON.parse('{"__proto__":{"polluted":true},"safe":"ok"}') as JsonValue;
  assert.throws(
    () => evaluateExpression(expr({ var: "$input.safe" }), { input: pollutedInput }),
    (error) => expectCode(error, "DECLARATIVE_UNSAFE_PROPERTY")
  );
  assert.equal(({} as Record<string, unknown>)["polluted"], undefined);
});

test("任意函数、未知操作符和非构造对象表达式被拒绝", () => {
  assert.throws(
    () => assertExpression(expr({ op: "eval", args: ["1+1"] })),
    (error) => expectCode(error, "DECLARATIVE_UNKNOWN_OPERATOR")
  );
  assert.throws(
    () => assertExpression(expr({ fn: "toString", args: [] })),
    (error) => expectCode(error, "DECLARATIVE_INVALID_EXPRESSION")
  );
  assert.throws(
    () => assertExpression(expr([1, 2, 3])),
    (error) => expectCode(error, "DECLARATIVE_INVALID_EXPRESSION")
  );
  assert.throws(
    () => assertExpression(expr({ arbitrary: true })),
    (error) => expectCode(error, "DECLARATIVE_INVALID_EXPRESSION")
  );
});

test("非有限数和除零被拒绝", () => {
  assert.throws(
    () => evaluateExpression(expr(Number.POSITIVE_INFINITY)),
    (error) => expectCode(error, "DECLARATIVE_NON_FINITE_NUMBER")
  );
  assert.throws(
    () => evaluateExpression(expr({ op: "multiply", args: [1e308, 1e308] })),
    (error) => expectCode(error, "DECLARATIVE_NON_FINITE_NUMBER")
  );
  assert.throws(
    () => evaluateExpression(expr({ op: "divide", args: [1, 0] })),
    (error) => expectCode(error, "DECLARATIVE_DIVIDE_BY_ZERO")
  );
  assert.throws(
    () => evaluateExpression(expr({ var: "$input.value" }), { input: asJson({ value: Number.NaN }) }),
    (error) => expectCode(error, "DECLARATIVE_NON_FINITE_NUMBER")
  );
});

test("表达式嵌套、数组长度、字符串长度和结果大小预算生效", () => {
  let nested: unknown = 1;
  for (let index = 0; index < 17; index += 1) {
    nested = { array: [nested] };
  }
  assert.throws(() => assertExpression(expr(nested)), (error) =>
    expectCode(error, "DECLARATIVE_BUDGET_EXCEEDED")
  );

  assert.throws(
    () => assertExpression(expr({ array: Array.from({ length: 1025 }, () => 1) })),
    (error) => expectCode(error, "DECLARATIVE_BUDGET_EXCEEDED")
  );
  assert.throws(
    () => assertExpression(expr("a".repeat(64 * 1024 + 1))),
    (error) => expectCode(error, "DECLARATIVE_BUDGET_EXCEEDED")
  );
  assert.throws(
    () => evaluateExpression(expr("abcdef"), {}, { maxResultBytes: 4 }),
    (error) => expectCode(error, "DECLARATIVE_BUDGET_EXCEEDED")
  );
});

test("严格 plain JSON 拒绝类实例、undefined、循环和符号键", () => {
  assert.throws(
    () => evaluateExpression(expr({ var: "$input" }), { input: asJson(new Date()) }),
    (error) => expectCode(error, "DECLARATIVE_INVALID_JSON")
  );
  assert.throws(
    () => evaluateExpression(expr({ var: "$input.value" }), { input: asJson({ value: undefined }) }),
    (error) => expectCode(error, "DECLARATIVE_INVALID_JSON")
  );

  const cyclic: Record<string, unknown> = {};
  cyclic["self"] = cyclic;
  assert.throws(
    () => evaluateExpression(expr({ var: "$input" }), { input: asJson(cyclic) }),
    (error) => expectCode(error, "DECLARATIVE_INVALID_JSON")
  );

  const symbolKeyed = { ok: 1 };
  Object.defineProperty(symbolKeyed, Symbol("hidden"), { value: 2, enumerable: true });
  assert.throws(
    () => evaluateExpression(expr({ var: "$input" }), { input: asJson(symbolKeyed) }),
    (error) => expectCode(error, "DECLARATIVE_INVALID_JSON")
  );
});

test("get 读取原始值属性时给出结构化错误", () => {
  assert.throws(
    () => evaluateExpression(expr({ get: { var: "$input.name" }, path: ["length"] }), {
      input: asJson({ name: "Ada" })
    }),
    (error) => {
      assert.ok(error instanceof CoreError);
      assert.equal(error.code, "DECLARATIVE_INVALID_OPERAND");
      assert.equal(typeof error.details["path"], "string");
      return true;
    }
  );
});

test("isPlainObjectValue 只接受 plain object", () => {
  assert.equal(isPlainObjectValue({}), true);
  assert.equal(isPlainObjectValue(Object.create(null)), true);
  assert.equal(isPlainObjectValue([]), false);
  assert.equal(isPlainObjectValue(new Date()), false);
});

test("声明式源码不出现 eval/new Function/vm/动态 import", () => {
  const files = ["expression.ts", "compiler.ts", "plan.ts", "errors.ts", "index.ts"];
  const forbidden = [
    /\beval\s*\(/,
    /\bnew\s+Function\b/,
    /node:vm/,
    /\bvm\s*\./,
    /\bimport\s*\(/,
    /\brequire\s*\(/
  ];
  for (const file of files) {
    const source = readFileSync(resolve(root, "packages/declarative/src", file), "utf8");
    for (const pattern of forbidden) {
      assert.equal(pattern.test(source), false, `${file} must not match ${pattern}`);
    }
  }
});