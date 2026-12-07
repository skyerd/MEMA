/**
 * 文件名: expression.ts
 * 描述: 声明式白名单表达式校验、引用收集与纯函数求值器。
 */

import {
  DECLARATIVE_OPERATORS,
  type DeclarativeExpression,
  type DeclarativeOperator,
  type JsonValue
} from "../../spec/src/types.js";
import { DECLARATIVE_ERROR_CODES as CODES, declarativeError } from "./errors.js";

export const DEFAULT_MAX_EXPRESSION_DEPTH = 16;
export const DEFAULT_MAX_EXPRESSION_NODES = 4096;
export const DEFAULT_MAX_ARRAY_LENGTH = 1024;
export const DEFAULT_MAX_OBJECT_KEYS = 256;
export const DEFAULT_MAX_STRING_LENGTH = 64 * 1024;
export const DEFAULT_MAX_RESULT_BYTES = 64 * 1024;

const CONTEXT_MAX_DEPTH = 128;
const CONTEXT_MAX_NODES = 16_384;
const CONTEXT_MAX_ARRAY_LENGTH = 4096;
const CONTEXT_MAX_OBJECT_KEYS = 1024;
const CONTEXT_MAX_STRING_LENGTH = 8 * 1024 * 1024;

const DANGEROUS_PROPERTY_NAMES = new Set(["__proto__", "prototype", "constructor"]);
const OPERATORS: ReadonlySet<string> = new Set(DECLARATIVE_OPERATORS);
const VARIABLE_PATTERN = /^\$[A-Za-z_][A-Za-z0-9_-]*(?:\.[A-Za-z_][A-Za-z0-9_-]*)*$/;
const OBJECT_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const PATH_SEGMENT_PATTERN = /^(?:[A-Za-z_][A-Za-z0-9_]*|0|[1-9]\d*)$/;
const ARRAY_INDEX_PATTERN = /^(?:0|[1-9]\d*)$/;

export interface ExpressionBudget {
  maxDepth?: number;
  maxNodes?: number;
  maxArrayLength?: number;
  maxObjectKeys?: number;
  maxStringLength?: number;
  maxResultBytes?: number;
}

export interface ExpressionEvaluationContext {
  input?: JsonValue;
  steps?: Readonly<Record<string, JsonValue>>;
  context?: Readonly<Record<string, JsonValue>>;
  event?: JsonValue;
  variables?: Readonly<Record<string, JsonValue>>;
}

export interface ExpressionVariableReference {
  raw: string;
  root: string;
  segments: readonly string[];
}

interface ResolvedBudget {
  maxDepth: number;
  maxNodes: number;
  maxArrayLength: number;
  maxObjectKeys: number;
  maxStringLength: number;
  maxResultBytes: number;
}

interface NodeCounter {
  nodes: number;
}

interface EvaluationRoots {
  input: JsonValue;
  steps: Record<string, JsonValue>;
  context: Record<string, JsonValue>;
  event: JsonValue;
  variables: Record<string, JsonValue>;
}

function resolveBudget(options: ExpressionBudget = {}): ResolvedBudget {
  return {
    maxDepth: options.maxDepth ?? DEFAULT_MAX_EXPRESSION_DEPTH,
    maxNodes: options.maxNodes ?? DEFAULT_MAX_EXPRESSION_NODES,
    maxArrayLength: options.maxArrayLength ?? DEFAULT_MAX_ARRAY_LENGTH,
    maxObjectKeys: options.maxObjectKeys ?? DEFAULT_MAX_OBJECT_KEYS,
    maxStringLength: options.maxStringLength ?? DEFAULT_MAX_STRING_LENGTH,
    maxResultBytes: options.maxResultBytes ?? DEFAULT_MAX_RESULT_BYTES
  };
}

function contextBudget(): ResolvedBudget {
  return {
    maxDepth: CONTEXT_MAX_DEPTH,
    maxNodes: CONTEXT_MAX_NODES,
    maxArrayLength: CONTEXT_MAX_ARRAY_LENGTH,
    maxObjectKeys: CONTEXT_MAX_OBJECT_KEYS,
    maxStringLength: CONTEXT_MAX_STRING_LENGTH,
    maxResultBytes: CONTEXT_MAX_STRING_LENGTH
  };
}

export function isPlainObjectValue(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isDangerousProperty(name: string): boolean {
  return DANGEROUS_PROPERTY_NAMES.has(name);
}

function assertSafeProperty(name: string, path: string, field: string): void {
  if (isDangerousProperty(name)) {
    throw declarativeError(
      CODES.UNSAFE_PROPERTY,
      `Dangerous property name ${name} is forbidden`,
      path,
      { field, property: name }
    );
  }
}

function assertStringBudget(value: string, path: string, budget: ResolvedBudget): void {
  if (value.length > budget.maxStringLength) {
    throw declarativeError(
      CODES.BUDGET_EXCEEDED,
      `String length exceeds ${budget.maxStringLength}`,
      path,
      { length: value.length, limit: budget.maxStringLength }
    );
  }
}

function assertFiniteNumber(value: number, path: string): void {
  if (!Number.isFinite(value)) {
    throw declarativeError(CODES.NON_FINITE_NUMBER, "Number must be finite", path, { value: String(value) });
  }
}

function ownStringKeys(value: Record<string, unknown>, path: string, code: string): string[] {
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw declarativeError(code, "Symbol keys are not valid in declarative data", path);
  }
  const keys = Object.getOwnPropertyNames(value);
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
      throw declarativeError(code, "Only enumerable data properties are allowed", path, { key });
    }
  }
  return keys;
}

function readDataProperty(
  value: Record<string, unknown>,
  key: string,
  path: string,
  code: string
): { present: boolean; value: unknown } {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor) return { present: false, value: undefined };
  if (!("value" in descriptor) || !descriptor.enumerable) {
    throw declarativeError(code, "Only enumerable data properties are allowed", path, { key });
  }
  return { present: true, value: descriptor.value };
}

function assertExactKeys(
  keys: readonly string[],
  allowed: readonly string[],
  path: string
): void {
  const allowedSet = new Set(allowed);
  for (const key of keys) {
    if (!allowedSet.has(key)) {
      throw declarativeError(
        CODES.INVALID_EXPRESSION,
        `Unexpected expression field ${key}`,
        path,
        { field: key, allowed }
      );
    }
  }
  for (const key of allowed) {
    if (!keys.includes(key)) {
      throw declarativeError(
        CODES.INVALID_EXPRESSION,
        `Missing expression field ${key}`,
        path,
        { field: key, allowed }
      );
    }
  }
}

function pathJoin(path: string, segment: string | number): string {
  return `${path}/${String(segment)}`;
}

function visitExpressionShape(
  value: unknown,
  path: string,
  depth: number,
  budget: ResolvedBudget,
  counter: NodeCounter
): void {
  counter.nodes += 1;
  if (counter.nodes > budget.maxNodes) {
    throw declarativeError(
      CODES.BUDGET_EXCEEDED,
      `Expression node count exceeds ${budget.maxNodes}`,
      path,
      { nodes: counter.nodes, limit: budget.maxNodes }
    );
  }
  if (depth > budget.maxDepth) {
    throw declarativeError(
      CODES.BUDGET_EXCEEDED,
      `Expression nesting exceeds ${budget.maxDepth}`,
      path,
      { depth, limit: budget.maxDepth }
    );
  }

  if (value === null || typeof value === "boolean") return;
  if (typeof value === "string") {
    assertStringBudget(value, path, budget);
    return;
  }
  if (typeof value === "number") {
    assertFiniteNumber(value, path);
    return;
  }
  if (Array.isArray(value)) {
    throw declarativeError(
      CODES.INVALID_EXPRESSION,
      "Array literals must use the array constructor",
      path
    );
  }
  if (!isPlainObjectValue(value)) {
    throw declarativeError(CODES.INVALID_EXPRESSION, "Expression node must be a plain object", path);
  }

  const keys = ownStringKeys(value, path, CODES.INVALID_EXPRESSION);
  const isNode = (key: string): boolean => keys.includes(key);

  if (isNode("var")) {
    assertExactKeys(keys, ["var"], path);
    const raw = readDataProperty(value, "var", path, CODES.INVALID_EXPRESSION).value;
    if (typeof raw !== "string" || !VARIABLE_PATTERN.test(raw)) {
      throw declarativeError(CODES.INVALID_EXPRESSION, "Invalid variable expression", path, { var: raw });
    }
    for (const segment of raw.slice(1).split(".")) {
      assertSafeProperty(segment, path, "var");
    }
    return;
  }

  if (isNode("get")) {
    assertExactKeys(keys, ["get", "path"], path);
    const base = readDataProperty(value, "get", path, CODES.INVALID_EXPRESSION).value;
    const segments = readDataProperty(value, "path", path, CODES.INVALID_EXPRESSION).value;
    if (!Array.isArray(segments) || segments.length === 0 || segments.length > budget.maxDepth) {
      throw declarativeError(CODES.INVALID_EXPRESSION, "get.path must be a non-empty string array", path);
    }
    segments.forEach((segment, index) => {
      if (typeof segment !== "string" || !PATH_SEGMENT_PATTERN.test(segment)) {
        throw declarativeError(
          CODES.INVALID_EXPRESSION,
          "Invalid get.path segment",
          pathJoin(pathJoin(path, "path"), index),
          { segment }
        );
      }
      assertSafeProperty(segment, pathJoin(pathJoin(path, "path"), index), "path");
    });
    visitExpressionShape(base, pathJoin(path, "get"), depth + 1, budget, counter);
    return;
  }

  if (isNode("op")) {
    assertExactKeys(keys, ["op", "args"], path);
    const operator = readDataProperty(value, "op", path, CODES.INVALID_EXPRESSION).value;
    if (typeof operator !== "string" || !OPERATORS.has(operator)) {
      throw declarativeError(
        CODES.UNKNOWN_OPERATOR,
        `Unknown or forbidden operator: ${String(operator)}`,
        pathJoin(path, "op"),
        { operator }
      );
    }
    const args = readDataProperty(value, "args", path, CODES.INVALID_EXPRESSION).value;
    if (!Array.isArray(args) || args.length === 0 || args.length > 8) {
      throw declarativeError(
        CODES.INVALID_EXPRESSION,
        "Operator args must contain 1 to 8 expressions",
        pathJoin(path, "args"),
        { count: Array.isArray(args) ? args.length : 0 }
      );
    }
    args.forEach((arg, index) => {
      visitExpressionShape(arg, pathJoin(pathJoin(path, "args"), index), depth + 1, budget, counter);
    });
    return;
  }

  if (isNode("object")) {
    assertExactKeys(keys, ["object"], path);
    const entries = readDataProperty(value, "object", path, CODES.INVALID_EXPRESSION).value;
    if (!isPlainObjectValue(entries)) {
      throw declarativeError(CODES.INVALID_EXPRESSION, "object must be a plain object", path);
    }
    const entryKeys = ownStringKeys(entries, pathJoin(path, "object"), CODES.INVALID_EXPRESSION);
    if (entryKeys.length > budget.maxObjectKeys) {
      throw declarativeError(
        CODES.BUDGET_EXCEEDED,
        `Object keys exceed ${budget.maxObjectKeys}`,
        pathJoin(path, "object"),
        { count: entryKeys.length, limit: budget.maxObjectKeys }
      );
    }
    for (const key of entryKeys) {
      if (!OBJECT_KEY_PATTERN.test(key)) {
        throw declarativeError(
          CODES.INVALID_EXPRESSION,
          "Invalid object constructor key",
          pathJoin(pathJoin(path, "object"), key),
          { key }
        );
      }
      assertSafeProperty(key, pathJoin(pathJoin(path, "object"), key), "object");
      const entry = readDataProperty(entries, key, pathJoin(path, "object"), CODES.INVALID_EXPRESSION);
      visitExpressionShape(
        entry.value,
        pathJoin(pathJoin(path, "object"), key),
        depth + 1,
        budget,
        counter
      );
    }
    return;
  }

  if (isNode("array")) {
    assertExactKeys(keys, ["array"], path);
    const items = readDataProperty(value, "array", path, CODES.INVALID_EXPRESSION).value;
    if (!Array.isArray(items)) {
      throw declarativeError(CODES.INVALID_EXPRESSION, "array must be an array", path);
    }
    if (items.length > budget.maxArrayLength) {
      throw declarativeError(
        CODES.BUDGET_EXCEEDED,
        `Array length exceeds ${budget.maxArrayLength}`,
        pathJoin(path, "array"),
        { length: items.length, limit: budget.maxArrayLength }
      );
    }
    items.forEach((item, index) => {
      visitExpressionShape(item, pathJoin(pathJoin(path, "array"), index), depth + 1, budget, counter);
    });
    return;
  }

  throw declarativeError(
    CODES.INVALID_EXPRESSION,
    "Expression must use var/get/op/object/array or a JSON scalar",
    path,
    { fields: keys }
  );
}

export function assertExpression(
  expression: unknown,
  path = "/",
  options: ExpressionBudget = {}
): void {
  visitExpressionShape(expression, path, 0, resolveBudget(options), { nodes: 0 });
}

function parseVariable(raw: string): ExpressionVariableReference | null {
  if (!raw.startsWith("$")) return null;
  const parts = raw.slice(1).split(".");
  const root = parts[0];
  if (!root) return null;
  return { raw, root, segments: parts.slice(1) };
}

function visitExpressionReferences(
  value: unknown,
  references: ExpressionVariableReference[]
): void {
  if (!isPlainObjectValue(value)) return;
  const variable = readDataProperty(value, "var", "#", CODES.INVALID_EXPRESSION);
  if (variable.present && typeof variable.value === "string") {
    const reference = parseVariable(variable.value);
    if (reference) references.push(reference);
    return;
  }
  const get = readDataProperty(value, "get", "#", CODES.INVALID_EXPRESSION);
  if (get.present) {
    visitExpressionReferences(get.value, references);
    return;
  }
  const args = readDataProperty(value, "args", "#", CODES.INVALID_EXPRESSION);
  if (args.present && Array.isArray(args.value)) {
    for (const arg of args.value) visitExpressionReferences(arg, references);
    return;
  }
  const entries = readDataProperty(value, "object", "#", CODES.INVALID_EXPRESSION);
  if (entries.present && isPlainObjectValue(entries.value)) {
    for (const key of Object.getOwnPropertyNames(entries.value)) {
      visitExpressionReferences(
        readDataProperty(entries.value, key, "#", CODES.INVALID_EXPRESSION).value,
        references
      );
    }
    return;
  }
  const items = readDataProperty(value, "array", "#", CODES.INVALID_EXPRESSION);
  if (items.present && Array.isArray(items.value)) {
    for (const item of items.value) visitExpressionReferences(item, references);
  }
}

export function collectExpressionReferences(
  expression: DeclarativeExpression | unknown
): ExpressionVariableReference[] {
  const references: ExpressionVariableReference[] = [];
  visitExpressionReferences(expression, references);
  return references;
}

function clonePlainJson(
  value: unknown,
  path: string,
  depth: number,
  budget: ResolvedBudget,
  counter: NodeCounter,
  seen: Set<object>
): JsonValue {
  counter.nodes += 1;
  if (counter.nodes > budget.maxNodes) {
    throw declarativeError(
      CODES.BUDGET_EXCEEDED,
      `JSON node count exceeds ${budget.maxNodes}`,
      path,
      { nodes: counter.nodes, limit: budget.maxNodes }
    );
  }
  if (depth > budget.maxDepth) {
    throw declarativeError(
      CODES.BUDGET_EXCEEDED,
      `JSON nesting exceeds ${budget.maxDepth}`,
      path,
      { depth, limit: budget.maxDepth }
    );
  }
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "string") {
    assertStringBudget(value, path, budget);
    return value;
  }
  if (typeof value === "number") {
    assertFiniteNumber(value, path);
    return value;
  }
  if (typeof value !== "object") {
    throw declarativeError(CODES.INVALID_JSON, "Value is not valid plain JSON", path, {
      valueType: typeof value
    });
  }
  if (seen.has(value)) {
    throw declarativeError(CODES.INVALID_JSON, "JSON value contains a cycle", path);
  }

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      if (value.length > budget.maxArrayLength) {
        throw declarativeError(
          CODES.BUDGET_EXCEEDED,
          `Array length exceeds ${budget.maxArrayLength}`,
          path,
          { length: value.length, limit: budget.maxArrayLength }
        );
      }
      return value.map((item, index) =>
        clonePlainJson(item, pathJoin(path, index), depth + 1, budget, counter, seen)
      );
    }
    if (!isPlainObjectValue(value)) {
      throw declarativeError(CODES.INVALID_JSON, "Only plain objects are valid JSON", path);
    }
    const keys = ownStringKeys(value, path, CODES.INVALID_JSON);
    if (keys.length > budget.maxObjectKeys) {
      throw declarativeError(
        CODES.BUDGET_EXCEEDED,
        `Object keys exceed ${budget.maxObjectKeys}`,
        path,
        { count: keys.length, limit: budget.maxObjectKeys }
      );
    }
    const result: Record<string, JsonValue> = {};
    for (const key of keys) {
      assertSafeProperty(key, pathJoin(path, key), "object");
      const child = readDataProperty(value, key, path, CODES.INVALID_JSON).value;
      Object.defineProperty(result, key, {
        value: clonePlainJson(child, pathJoin(path, key), depth + 1, budget, counter, seen),
        enumerable: true,
        configurable: true,
        writable: true
      });
    }
    return result;
  } finally {
    seen.delete(value);
  }
}

export function assertPlainJsonValue(
  value: unknown,
  path = "/",
  options: ExpressionBudget = {}
): JsonValue {
  return clonePlainJson(value, path, 0, resolveBudget(options), { nodes: 0 }, new Set());
}

function cloneRootRecord(
  value: Readonly<Record<string, JsonValue>> | undefined,
  path: string
): Record<string, JsonValue> {
  if (value === undefined) return {};
  const cloned = clonePlainJson(value, path, 0, contextBudget(), { nodes: 0 }, new Set());
  if (!isPlainObjectValue(cloned)) {
    throw declarativeError(CODES.INVALID_JSON, "Evaluation root must be a plain object", path);
  }
  return cloned as Record<string, JsonValue>;
}

function cloneRootValue(value: JsonValue | undefined, path: string): JsonValue {
  if (value === undefined) return null;
  return clonePlainJson(value, path, 0, contextBudget(), { nodes: 0 }, new Set());
}

function valueType(value: JsonValue): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "object") return "object";
  return typeof value;
}

function invalidOperand(
  operator: string,
  index: number,
  expected: string,
  actual: JsonValue,
  path: string
): never {
  throw declarativeError(
    CODES.INVALID_OPERAND,
    `Operator ${operator} argument ${index} must be ${expected}`,
    path,
    { operator, index, expected, actualType: valueType(actual) }
  );
}

function asNumber(value: JsonValue, operator: string, index: number, path: string): number {
  if (typeof value !== "number") return invalidOperand(operator, index, "a number", value, path);
  assertFiniteNumber(value, path);
  return value;
}

function asString(value: JsonValue, operator: string, index: number, path: string): string {
  if (typeof value !== "string") return invalidOperand(operator, index, "a string", value, path);
  return value;
}

function asBoolean(value: JsonValue, operator: string, index: number, path: string): boolean {
  if (typeof value !== "boolean") return invalidOperand(operator, index, "a boolean", value, path);
  return value;
}

function asArray(value: JsonValue, operator: string, index: number, path: string): JsonValue[] {
  if (!Array.isArray(value)) return invalidOperand(operator, index, "an array", value, path);
  return value;
}

function deepJsonEqual(left: JsonValue, right: JsonValue): boolean {
  if (left === right) return true;
  if (left === null || right === null) return false;
  if (typeof left !== typeof right) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((item, index) => deepJsonEqual(item, right[index] ?? null));
  }
  if (typeof left === "object" && typeof right === "object") {
    const leftKeys = Object.keys(left).sort();
    const rightKeys = Object.keys(right).sort();
    if (leftKeys.length !== rightKeys.length) return false;
    for (let index = 0; index < leftKeys.length; index += 1) {
      const key = leftKeys[index];
      if (key === undefined || key !== rightKeys[index]) return false;
      if (!deepJsonEqual(left[key] ?? null, right[key] ?? null)) return false;
    }
    return true;
  }
  return false;
}

function readPath(base: JsonValue, segments: readonly string[], path: string): JsonValue {
  let current = base;
  for (const segment of segments) {
    assertSafeProperty(segment, path, "path");
    if (current === null) return null;
    if (Array.isArray(current)) {
      if (!ARRAY_INDEX_PATTERN.test(segment)) {
        throw declarativeError(
          CODES.INVALID_OPERAND,
          `Array index ${segment} is invalid`,
          path,
          { segment }
        );
      }
      const index = Number(segment);
      current = index < current.length ? current[index] ?? null : null;
      continue;
    }
    if (isPlainObjectValue(current)) {
      if (!Object.prototype.hasOwnProperty.call(current, segment)) return null;
      current = (current as Record<string, JsonValue>)[segment] ?? null;
      continue;
    }
    throw declarativeError(
      CODES.INVALID_OPERAND,
      `Cannot read property ${segment} from ${valueType(current)}`,
      path,
      { segment, actualType: valueType(current) }
    );
  }
  return current;
}

function resolveVariable(
  raw: string,
  roots: EvaluationRoots,
  path: string
): JsonValue {
  const reference = parseVariable(raw);
  if (!reference) {
    throw declarativeError(CODES.INVALID_EXPRESSION, "Invalid variable expression", path, { var: raw });
  }
  assertSafeProperty(reference.root, path, "var");
  switch (reference.root) {
    case "input":
      return readPath(roots.input, reference.segments, path);
    case "event":
      return readPath(roots.event, reference.segments, path);
    case "context":
      return readPath(roots.context, reference.segments, path);
    case "steps": {
      const stepId = reference.segments[0];
      if (!stepId) {
        throw declarativeError(CODES.INVALID_EXPRESSION, "$steps requires a step id", path, { var: raw });
      }
      assertSafeProperty(stepId, path, "var");
      if (!Object.prototype.hasOwnProperty.call(roots.steps, stepId)) {
        throw declarativeError(
          CODES.UNKNOWN_STEP_REFERENCE,
          `Unknown step reference $steps.${stepId}`,
          path,
          { var: raw, stepId }
        );
      }
      return readPath(roots.steps[stepId] ?? null, reference.segments.slice(1), path);
    }
    default: {
      if (Object.prototype.hasOwnProperty.call(roots.variables, reference.root)) {
        return readPath(roots.variables[reference.root] ?? null, reference.segments, path);
      }
      throw declarativeError(
        CODES.INVALID_EXPRESSION,
        `Unknown variable root $${reference.root}`,
        path,
        { var: raw }
      );
    }
  }
}

function evaluateOperator(
  operator: DeclarativeOperator,
  args: readonly DeclarativeExpression[],
  roots: EvaluationRoots,
  path: string,
  budget: ResolvedBudget,
  counter: NodeCounter
): JsonValue {
  const argsPath = pathJoin(path, "args");
  const evalArg = (index: number): JsonValue =>
    evaluateNode(args[index] ?? null, roots, pathJoin(argsPath, index), budget, counter);

  switch (operator) {
    case "and": {
      for (let index = 0; index < args.length; index += 1) {
        const value = asBoolean(evalArg(index), operator, index, pathJoin(argsPath, index));
        if (!value) return false;
      }
      return true;
    }
    case "or": {
      for (let index = 0; index < args.length; index += 1) {
        const value = asBoolean(evalArg(index), operator, index, pathJoin(argsPath, index));
        if (value) return true;
      }
      return false;
    }
    case "coalesce": {
      for (let index = 0; index < args.length; index += 1) {
        const value = evalArg(index);
        if (value !== null) return value;
      }
      return null;
    }
    case "not": {
      if (args.length !== 1) {
        throw declarativeError(CODES.INVALID_EXPRESSION, "not requires exactly one argument", path);
      }
      return !asBoolean(evalArg(0), operator, 0, pathJoin(argsPath, 0));
    }
    case "eq":
    case "ne": {
      if (args.length !== 2) {
        throw declarativeError(CODES.INVALID_EXPRESSION, `${operator} requires two arguments`, path);
      }
      const equal = deepJsonEqual(evalArg(0), evalArg(1));
      return operator === "eq" ? equal : !equal;
    }
    case "lt":
    case "le":
    case "gt":
    case "ge": {
      if (args.length !== 2) {
        throw declarativeError(CODES.INVALID_EXPRESSION, `${operator} requires two arguments`, path);
      }
      const left = evalArg(0);
      const right = evalArg(1);
      let compared: number;
      if (typeof left === "number" && typeof right === "number") {
        compared = left - right;
      } else if (typeof left === "string" && typeof right === "string") {
        compared = left < right ? -1 : left > right ? 1 : 0;
      } else {
        throw declarativeError(
          CODES.INVALID_OPERAND,
          `${operator} requires two numbers or two strings`,
          path,
          { operator, leftType: valueType(left), rightType: valueType(right) }
        );
      }
      if (operator === "lt") return compared < 0;
      if (operator === "le") return compared <= 0;
      if (operator === "gt") return compared > 0;
      return compared >= 0;
    }
    case "add":
    case "subtract":
    case "multiply":
    case "divide":
    case "modulo": {
      if (args.length !== 2) {
        throw declarativeError(CODES.INVALID_EXPRESSION, `${operator} requires two arguments`, path);
      }
      const left = asNumber(evalArg(0), operator, 0, pathJoin(argsPath, 0));
      const right = asNumber(evalArg(1), operator, 1, pathJoin(argsPath, 1));
      let result: number;
      if (operator === "add") result = left + right;
      else if (operator === "subtract") result = left - right;
      else if (operator === "multiply") result = left * right;
      else if (operator === "divide") {
        if (right === 0) {
          throw declarativeError(CODES.DIVIDE_BY_ZERO, "Division by zero is forbidden", path);
        }
        result = left / right;
      } else {
        if (right === 0) {
          throw declarativeError(CODES.DIVIDE_BY_ZERO, "Modulo by zero is forbidden", path);
        }
        result = left % right;
      }
      assertFiniteNumber(result, path);
      return result;
    }
    case "concat": {
      let result = "";
      for (let index = 0; index < args.length; index += 1) {
        result += asString(evalArg(index), operator, index, pathJoin(argsPath, index));
      }
      assertStringBudget(result, path, budget);
      return result;
    }
    case "split": {
      if (args.length !== 2) {
        throw declarativeError(CODES.INVALID_EXPRESSION, "split requires two arguments", path);
      }
      const source = asString(evalArg(0), operator, 0, pathJoin(argsPath, 0));
      const separator = asString(evalArg(1), operator, 1, pathJoin(argsPath, 1));
      const parts = source.split(separator);
      if (parts.length > budget.maxArrayLength) {
        throw declarativeError(
          CODES.BUDGET_EXCEEDED,
          `split result exceeds ${budget.maxArrayLength} items`,
          path,
          { length: parts.length, limit: budget.maxArrayLength }
        );
      }
      return parts;
    }
    case "trim":
    case "lower":
    case "upper": {
      if (args.length !== 1) {
        throw declarativeError(CODES.INVALID_EXPRESSION, `${operator} requires one argument`, path);
      }
      const source = asString(evalArg(0), operator, 0, pathJoin(argsPath, 0));
      const result =
        operator === "trim" ? source.trim() : operator === "lower" ? source.toLowerCase() : source.toUpperCase();
      assertStringBudget(result, path, budget);
      return result;
    }
    case "length": {
      if (args.length !== 1) {
        throw declarativeError(CODES.INVALID_EXPRESSION, "length requires one argument", path);
      }
      const value = evalArg(0);
      if (typeof value === "string" || Array.isArray(value)) return value.length;
      throw declarativeError(
        CODES.INVALID_OPERAND,
        "length requires a string or array",
        path,
        { operator, actualType: valueType(value) }
      );
    }
    case "first":
    case "last": {
      if (args.length !== 1) {
        throw declarativeError(CODES.INVALID_EXPRESSION, `${operator} requires one argument`, path);
      }
      const values = asArray(evalArg(0), operator, 0, pathJoin(argsPath, 0));
      if (values.length === 0) return null;
      return operator === "first" ? values[0] ?? null : values[values.length - 1] ?? null;
    }
    default:
      throw declarativeError(
        CODES.UNKNOWN_OPERATOR,
        `Unknown or forbidden operator: ${String(operator)}`,
        path
      );
  }
}

function evaluateNode(
  expression: unknown,
  roots: EvaluationRoots,
  path: string,
  budget: ResolvedBudget,
  counter: NodeCounter
): JsonValue {
  counter.nodes += 1;
  if (counter.nodes > budget.maxNodes) {
    throw declarativeError(
      CODES.BUDGET_EXCEEDED,
      `Expression evaluation node count exceeds ${budget.maxNodes}`,
      path,
      { nodes: counter.nodes, limit: budget.maxNodes }
    );
  }

  if (expression === null || typeof expression === "boolean") return expression;
  if (typeof expression === "string") {
    assertStringBudget(expression, path, budget);
    return expression;
  }
  if (typeof expression === "number") {
    assertFiniteNumber(expression, path);
    return expression;
  }
  if (!isPlainObjectValue(expression)) {
    throw declarativeError(CODES.INVALID_EXPRESSION, "Expression node must be a plain object", path);
  }

  const variable = readDataProperty(expression, "var", path, CODES.INVALID_EXPRESSION);
  if (variable.present) {
    if (typeof variable.value !== "string") {
      throw declarativeError(CODES.INVALID_EXPRESSION, "var must be a string", path);
    }
    return resolveVariable(variable.value, roots, path);
  }
  const get = readDataProperty(expression, "get", path, CODES.INVALID_EXPRESSION);
  if (get.present) {
    const segments = readDataProperty(expression, "path", path, CODES.INVALID_EXPRESSION).value;
    if (!Array.isArray(segments) || segments.length === 0) {
      throw declarativeError(CODES.INVALID_EXPRESSION, "get.path must be a non-empty string array", path);
    }
    const base = evaluateNode(get.value, roots, pathJoin(path, "get"), budget, counter);
    return readPath(
      base,
      segments.map((segment) => {
        if (typeof segment !== "string") {
          throw declarativeError(CODES.INVALID_EXPRESSION, "get.path must contain strings", path);
        }
        return segment;
      }),
      path
    );
  }
  const operator = readDataProperty(expression, "op", path, CODES.INVALID_EXPRESSION);
  if (operator.present) {
    if (typeof operator.value !== "string" || !OPERATORS.has(operator.value)) {
      throw declarativeError(CODES.UNKNOWN_OPERATOR, "Unknown or forbidden operator", path, {
        operator: operator.value
      });
    }
    const args = readDataProperty(expression, "args", path, CODES.INVALID_EXPRESSION).value;
    if (!Array.isArray(args)) {
      throw declarativeError(CODES.INVALID_EXPRESSION, "Operator args must be an array", path);
    }
    return evaluateOperator(
      operator.value as DeclarativeOperator,
      args as DeclarativeExpression[],
      roots,
      path,
      budget,
      counter
    );
  }
  const objectEntries = readDataProperty(expression, "object", path, CODES.INVALID_EXPRESSION);
  if (objectEntries.present) {
    if (!isPlainObjectValue(objectEntries.value)) {
      throw declarativeError(CODES.INVALID_EXPRESSION, "object must be a plain object", path);
    }
    const keys = Object.getOwnPropertyNames(objectEntries.value);
    if (keys.length > budget.maxObjectKeys) {
      throw declarativeError(
        CODES.BUDGET_EXCEEDED,
        `Object keys exceed ${budget.maxObjectKeys}`,
        path,
        { count: keys.length, limit: budget.maxObjectKeys }
      );
    }
    const result: Record<string, JsonValue> = {};
    for (const key of keys) {
      assertSafeProperty(key, pathJoin(path, key), "object");
      const entry = readDataProperty(objectEntries.value, key, path, CODES.INVALID_EXPRESSION);
      Object.defineProperty(result, key, {
        value: evaluateNode(entry.value, roots, pathJoin(pathJoin(path, "object"), key), budget, counter),
        enumerable: true,
        configurable: true,
        writable: true
      });
    }
    return result;
  }
  const arrayItems = readDataProperty(expression, "array", path, CODES.INVALID_EXPRESSION);
  if (arrayItems.present) {
    if (!Array.isArray(arrayItems.value)) {
      throw declarativeError(CODES.INVALID_EXPRESSION, "array must be an array", path);
    }
    if (arrayItems.value.length > budget.maxArrayLength) {
      throw declarativeError(
        CODES.BUDGET_EXCEEDED,
        `Array length exceeds ${budget.maxArrayLength}`,
        path,
        { length: arrayItems.value.length, limit: budget.maxArrayLength }
      );
    }
    return arrayItems.value.map((item, index) =>
      evaluateNode(item, roots, pathJoin(pathJoin(path, "array"), index), budget, counter)
    );
  }

  throw declarativeError(
    CODES.INVALID_EXPRESSION,
    "Expression must use var/get/op/object/array or a JSON scalar",
    path
  );
}

export function evaluateExpression(
  expression: DeclarativeExpression,
  context: ExpressionEvaluationContext = {},
  options: ExpressionBudget = {}
): JsonValue {
  const budget = resolveBudget(options);
  assertExpression(expression, "/", options);

  const roots: EvaluationRoots = {
    input: cloneRootValue(context.input, "context/input"),
    steps: cloneRootRecord(context.steps, "context/steps"),
    context: cloneRootRecord(context.context, "context/context"),
    event: cloneRootValue(context.event, "context/event"),
    variables: cloneRootRecord(context.variables, "context/variables")
  };

  const result = evaluateNode(expression, roots, "/", budget, { nodes: 0 });
  const serialized = JSON.stringify(result);
  const bytes = Buffer.byteLength(serialized ?? "", "utf8");
  if (bytes > budget.maxResultBytes) {
    throw declarativeError(
      CODES.BUDGET_EXCEEDED,
      `Expression result exceeds ${budget.maxResultBytes} bytes`,
      "/",
      { bytes, limit: budget.maxResultBytes }
    );
  }
  return result;
}