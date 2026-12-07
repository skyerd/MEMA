import canonicalize from "canonicalize";
import { CoreError } from "./errors.js";

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

export interface StrictJsonOptions {
  maxDepth?: number;
  maxBytes?: number;
}

class StrictJsonParser {
  private index = 0;
  private readonly text: string;
  private readonly maxDepth: number;

  constructor(text: string, options: StrictJsonOptions) {
    this.text = text;
    this.maxDepth = options.maxDepth ?? 128;
  }

  parse(): JsonValue {
    this.skipWhitespace();
    const value = this.parseValue(0);
    this.skipWhitespace();
    if (this.index !== this.text.length) this.fail("Unexpected trailing content");
    return value;
  }

  private parseValue(depth: number): JsonValue {
    if (depth > this.maxDepth) this.fail("JSON nesting exceeds limit");
    const char = this.text[this.index];
    if (char === "{") return this.parseObject(depth);
    if (char === "[") return this.parseArray(depth);
    if (char === '"') return this.parseString();
    if (char === "t") return this.parseLiteral("true", true);
    if (char === "f") return this.parseLiteral("false", false);
    if (char === "n") return this.parseLiteral("null", null);
    if (char === "-" || (char !== undefined && char >= "0" && char <= "9")) {
      return this.parseNumber();
    }
    this.fail("Unexpected token");
  }

  private parseObject(depth: number): JsonValue {
    this.index += 1;
    const result: Record<string, JsonValue> = {};
    const keys = new Set<string>();
    this.skipWhitespace();
    if (this.text[this.index] === "}") {
      this.index += 1;
      return result;
    }

    while (true) {
      this.skipWhitespace();
      if (this.text[this.index] !== '"') this.fail("Object key must be a string");
      const key = this.parseString();
      if (keys.has(key)) this.fail(`Duplicate object key: ${key}`);
      keys.add(key);
      this.skipWhitespace();
      if (this.text[this.index] !== ":") this.fail("Expected colon");
      this.index += 1;
      this.skipWhitespace();
      const value = this.parseValue(depth + 1);
      Object.defineProperty(result, key, {
        value,
        enumerable: true,
        configurable: true,
        writable: true
      });
      this.skipWhitespace();
      const separator = this.text[this.index];
      if (separator === "}") {
        this.index += 1;
        return result;
      }
      if (separator !== ",") this.fail("Expected comma or closing brace");
      this.index += 1;
    }
  }

  private parseArray(depth: number): JsonValue {
    this.index += 1;
    const result: JsonValue[] = [];
    this.skipWhitespace();
    if (this.text[this.index] === "]") {
      this.index += 1;
      return result;
    }

    while (true) {
      this.skipWhitespace();
      result.push(this.parseValue(depth + 1));
      this.skipWhitespace();
      const separator = this.text[this.index];
      if (separator === "]") {
        this.index += 1;
        return result;
      }
      if (separator !== ",") this.fail("Expected comma or closing bracket");
      this.index += 1;
    }
  }

  private parseString(): string {
    const start = this.index;
    this.index += 1;
    while (this.index < this.text.length) {
      const char = this.text[this.index];
      if (char === '"') {
        this.index += 1;
        try {
          return JSON.parse(this.text.slice(start, this.index)) as string;
        } catch {
          this.fail("Invalid JSON string");
        }
      }
      if (char === "\\") {
        this.index += 1;
        const escape = this.text[this.index];
        if (escape === "u") {
          const hex = this.text.slice(this.index + 1, this.index + 5);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) this.fail("Invalid unicode escape");
          this.index += 5;
          continue;
        }
        if (!escape || !'"\\/bfnrt'.includes(escape)) this.fail("Invalid escape");
        this.index += 1;
        continue;
      }
      if (char === undefined || char.charCodeAt(0) < 0x20) {
        this.fail("Control character in string");
      }
      this.index += 1;
    }
    this.fail("Unterminated string");
  }

  private parseNumber(): number {
    const match = this.text
      .slice(this.index)
      .match(/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/);
    if (!match?.[0]) this.fail("Invalid number");
    this.index += match[0].length;
    const number = Number(match[0]);
    if (!Number.isFinite(number)) this.fail("Number is not finite");
    this.assertDelimiter();
    return number;
  }

  private parseLiteral<T extends JsonPrimitive>(literal: string, value: T): T {
    if (!this.text.startsWith(literal, this.index)) this.fail(`Expected ${literal}`);
    this.index += literal.length;
    this.assertDelimiter();
    return value;
  }

  private assertDelimiter(): void {
    const next = this.text[this.index];
    if (next === undefined || /[\s,\]}]/.test(next)) return;
    this.fail("Invalid number or literal delimiter");
  }

  private skipWhitespace(): void {
    while (this.index < this.text.length && /[\s]/.test(this.text[this.index] ?? "")) {
      this.index += 1;
    }
  }

  private fail(message: string): never {
    throw new CoreError("INVALID_JSON", message, {
      position: this.index
    });
  }
}

export function parseJsonStrict(text: string, options: StrictJsonOptions = {}): JsonValue {
  const maxBytes = options.maxBytes ?? 16 * 1024 * 1024;
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new CoreError("JSON_SIZE_LIMIT_EXCEEDED", "JSON exceeds configured size limit", {
      maxBytes
    });
  }
  return new StrictJsonParser(text, options).parse();
}

function assertJsonValue(value: unknown, seen: Set<object>, depth: number, maxDepth: number): void {
  if (depth > maxDepth) {
    throw new CoreError("JSON_DEPTH_EXCEEDED", "JSON value nesting exceeds limit", { maxDepth });
  }
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new CoreError("INVALID_JSON_VALUE", "JSON number must be finite");
    }
    return;
  }
  if (typeof value !== "object") {
    throw new CoreError("INVALID_JSON_VALUE", "Value is not valid JSON", {
      valueType: typeof value
    });
  }
  if (seen.has(value)) {
    throw new CoreError("JSON_CYCLE", "JSON value contains a cycle");
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      for (const item of value) assertJsonValue(item, seen, depth + 1, maxDepth);
      return;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new CoreError("INVALID_JSON_VALUE", "Only plain objects are valid JSON", {
        prototype: prototype?.constructor?.name ?? "unknown"
      });
    }
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== "string") {
        throw new CoreError("INVALID_JSON_VALUE", "Symbol keys are not valid JSON");
      }
      assertJsonValue((value as Record<string, unknown>)[key], seen, depth + 1, maxDepth);
    }
  } finally {
    seen.delete(value);
  }
}

export function canonicalizeJson(value: unknown, maxDepth = 128): string {
  assertJsonValue(value, new Set(), 0, maxDepth);
  const result = canonicalize(value);
  if (result === undefined) {
    throw new CoreError("INVALID_JSON_VALUE", "Value cannot be canonicalized");
  }
  return result;
}

export function canonicalJsonBytes(value: unknown): Buffer {
  return Buffer.from(canonicalizeJson(value), "utf8");
}

export function domainSeparatedBytes(domain: string, value: unknown): Buffer {
  return Buffer.concat([Buffer.from(`${domain}\0`, "utf8"), canonicalJsonBytes(value)]);
}
