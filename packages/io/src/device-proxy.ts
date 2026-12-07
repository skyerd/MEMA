/**
 * 文件名: device-proxy.ts
 * 描述: 设备描述符注册、只读 list/get、命令参数 Schema 准入与秘密属性裁剪。
 */
import { readFileSync } from "node:fs";
import { Ajv2020, type ErrorObject, type ValidateFunction } from "ajv/dist/2020.js";
import { canonicalizeJson, type JsonValue } from "../../common/src/canonical-json.js";
import { sha256Json } from "../../common/src/digest.js";
import { CoreError } from "../../common/src/errors.js";

export type DeviceRisk = "low" | "medium" | "high" | "critical";
export type DeviceSideEffect = "none" | "read" | "write" | "external" | "physical";

export interface DeviceCommandTimeout {
  minMs: number;
  maxMs: number;
  defaultMs: number;
}

export interface DeviceCommandDescriptor {
  name: string;
  schemaVersion: 1;
  inputSchema: Record<string, JsonValue>;
  outputSchema?: Record<string, JsonValue>;
  risk: DeviceRisk;
  sideEffect: DeviceSideEffect;
  idempotent: boolean;
  confirmation: "not_required" | "allow_once";
  leaseRequired: boolean;
  timeout: DeviceCommandTimeout;
  supportsOutcomeQuery: boolean;
}

export interface DeviceLeaseDescriptor {
  supported: boolean;
  minTtlMs: number;
  maxTtlMs: number;
  defaultTtlMs: number;
  fencingEnforced: boolean;
}

export interface DeviceDescriptor {
  deviceId: string;
  providerId: string;
  kind: string;
  displayName: string;
  revision: string;
  observedAt: number;
  properties: Record<string, JsonValue>;
  commands: DeviceCommandDescriptor[];
  lease: DeviceLeaseDescriptor;
  secretProperties?: string[];
}

export interface DeviceProxyOptions {
  /**
   * 允许返回的秘密属性名。支持 `*`、`<property>` 或 `<deviceId>.<property>`。
   * 未批准的 secretProperties 在 list/get 结果中必须被移除。
   */
  approvedSecretProperties?: Iterable<string>;
}

export interface PreparedCommandArguments {
  args: JsonValue;
  argsDigest: string;
}

const MAX_SCHEMA_DEPTH = 32;

const descriptorAjv = new Ajv2020({
  allErrors: true,
  strict: false,
  allowUnionTypes: true,
  coerceTypes: false,
  useDefaults: false,
  validateSchema: true
});

const commandAjv = new Ajv2020({
  allErrors: true,
  strict: false,
  allowUnionTypes: true,
  coerceTypes: false,
  useDefaults: false,
  validateSchema: true
});

function loadSchema(name: string): object {
  const path = new URL(`../../spec/schemas/${name}`, import.meta.url);
  return JSON.parse(readFileSync(path, "utf8")) as object;
}

const validateDescriptorSchema = descriptorAjv.compile(
  loadSchema("device-proxy.schema.json")
) as ValidateFunction<unknown>;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function schemaDiagnostics(errors: ErrorObject[] | null | undefined): unknown[] {
  return (errors ?? []).map((item) => ({
    path: item.instancePath || "/",
    keyword: item.keyword,
    message: item.message ?? "invalid"
  }));
}

function normalizeJson(value: unknown, code: string, message: string): JsonValue {
  try {
    return JSON.parse(canonicalizeJson(value, MAX_SCHEMA_DEPTH)) as JsonValue;
  } catch (error) {
    throw new CoreError(code, message, {
      cause: error instanceof Error ? error.message : String(error)
    });
  }
}

function assertNoRemoteRef(value: unknown, path: string): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoRemoteRef(item, `${path}/${index}`));
    return;
  }
  if (!isPlainRecord(value)) return;
  const ref = value["$ref"];
  if (ref !== undefined) {
    if (typeof ref !== "string" || !ref.startsWith("#")) {
      throw new CoreError("DEVICE_SCHEMA_INVALID", "Remote or non-local $ref is not allowed", {
        path
      });
    }
  }
  for (const [key, child] of Object.entries(value)) {
    assertNoRemoteRef(child, `${path}/${key}`);
  }
}

function closeRootObjectSchema(schema: Record<string, JsonValue>): Record<string, JsonValue> {
  const copy = structuredClone(schema);
  if (copy["additionalProperties"] === undefined) {
    copy["additionalProperties"] = false;
  }
  return copy;
}

const FORBIDDEN_PROPERTY_KEY =
  /^(?:fd|handle|native_?handle|file_?descriptor|driver(?:Object)?|os_?path|device_?path|file_?path|absolute_?path|socket_?path)$/i;

function assertSafePropertyValue(
  value: unknown,
  path: string,
  secret: boolean
): void {
  if (typeof value === "string" && !secret) {
    if (value.includes("\0") || /^(?:\/|[A-Za-z]:[\\/]|\\\\|file:)/.test(value)) {
      throw new CoreError(
        "DEVICE_DESCRIPTOR_INVALID",
        "Device properties must not expose OS paths or descriptors",
        { path }
      );
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertSafePropertyValue(item, `${path}/${index}`, secret));
    return;
  }
  if (!isPlainRecord(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_PROPERTY_KEY.test(key)) {
      throw new CoreError(
        "DEVICE_DESCRIPTOR_INVALID",
        "Device properties must not expose native handles or OS paths",
        { path: `${path}/${key}` }
      );
    }
    assertSafePropertyValue(child, `${path}/${key}`, secret);
  }
}

function assertPropertiesSafe(
  properties: Record<string, JsonValue>,
  secretProperties: readonly string[]
): void {
  const secrets = new Set(secretProperties);
  for (const [key, value] of Object.entries(properties)) {
    if (FORBIDDEN_PROPERTY_KEY.test(key) && !secrets.has(key)) {
      throw new CoreError(
        "DEVICE_DESCRIPTOR_INVALID",
        "Device properties must not expose native handles or OS paths",
        { path: `/properties/${key}` }
      );
    }
    assertSafePropertyValue(value, `/properties/${key}`, secrets.has(key));
  }
}

function assertCommandDescriptor(command: DeviceCommandDescriptor): void {
  if (command.timeout.minMs > command.timeout.defaultMs) {
    throw new CoreError("DEVICE_DESCRIPTOR_INVALID", "Command timeout default is below minimum", {
      command: command.name
    });
  }
  if (command.timeout.defaultMs > command.timeout.maxMs) {
    throw new CoreError("DEVICE_DESCRIPTOR_INVALID", "Command timeout default exceeds maximum", {
      command: command.name
    });
  }
  if (
    (command.risk === "high" || command.risk === "critical") &&
    command.confirmation !== "allow_once"
  ) {
    throw new CoreError(
      "DEVICE_DESCRIPTOR_INVALID",
      "High-risk device commands require per-use confirmation",
      { command: command.name }
    );
  }
  if (
    (command.sideEffect === "write" ||
      command.sideEffect === "external" ||
      command.sideEffect === "physical") &&
    command.confirmation !== "allow_once"
  ) {
    throw new CoreError(
      "DEVICE_DESCRIPTOR_INVALID",
      "Commands with physical or write side effects require per-use confirmation",
      { command: command.name }
    );
  }
}

function assertDescriptorBusinessRules(descriptor: DeviceDescriptor): void {
  const lease = descriptor.lease;
  if (lease.minTtlMs > lease.defaultTtlMs) {
    throw new CoreError("DEVICE_DESCRIPTOR_INVALID", "Lease default TTL is below minimum");
  }
  if (lease.defaultTtlMs > lease.maxTtlMs) {
    throw new CoreError("DEVICE_DESCRIPTOR_INVALID", "Lease default TTL exceeds maximum");
  }
  if (lease.fencingEnforced && !lease.supported) {
    throw new CoreError(
      "DEVICE_DESCRIPTOR_INVALID",
      "Fencing cannot be enforced when lease is unsupported"
    );
  }

  const names = new Set<string>();
  for (const command of descriptor.commands) {
    if (names.has(command.name)) {
      throw new CoreError("DEVICE_DESCRIPTOR_INVALID", "Duplicate device command", {
        command: command.name
      });
    }
    names.add(command.name);
    assertCommandDescriptor(command);
    assertNoRemoteRef(command.inputSchema, `/commands/${command.name}/inputSchema`);
    if (command.outputSchema) {
      assertNoRemoteRef(command.outputSchema, `/commands/${command.name}/outputSchema`);
    }
  }

  assertPropertiesSafe(descriptor.properties, descriptor.secretProperties ?? []);
}

export class DeviceProxy {
  private readonly devices = new Map<string, DeviceDescriptor>();
  private readonly validators = new Map<string, ValidateFunction<JsonValue>>();
  private readonly approvedSecretProperties: Set<string>;

  constructor(options: DeviceProxyOptions = {}) {
    this.approvedSecretProperties = new Set(options.approvedSecretProperties ?? []);
  }

  /** 注册或更新设备描述符。返回值同样是裁剪后的深拷贝。 */
  registerDevice(input: unknown): DeviceDescriptor {
    const candidate = normalizeJson(
      input,
      "DEVICE_DESCRIPTOR_INVALID",
      "Device descriptor must be plain JSON"
    );
    if (!validateDescriptorSchema(candidate)) {
      throw new CoreError("DEVICE_DESCRIPTOR_INVALID", "Device descriptor does not match schema", {
        errors: schemaDiagnostics(validateDescriptorSchema.errors)
      });
    }
    const descriptor = candidate as unknown as DeviceDescriptor;
    assertDescriptorBusinessRules(descriptor);

    const existing = this.devices.get(descriptor.deviceId);
    if (existing && existing.providerId !== descriptor.providerId) {
      throw new CoreError(
        "DEVICE_DESCRIPTOR_INVALID",
        "Provider id cannot change for an existing device",
        { deviceId: descriptor.deviceId }
      );
    }

    this.devices.set(descriptor.deviceId, descriptor);
    this.validators.clear();
    return this.publicView(descriptor);
  }

  /** 只读列表。按 provider 隔离，不能枚举其他 Provider 的设备。 */
  list(request: { providerId: string }): DeviceDescriptor[] {
    if (!request.providerId) {
      throw new CoreError("DEVICE_PERMISSION_DENIED", "Provider id is required");
    }
    return [...this.devices.values()]
      .filter((device) => device.providerId === request.providerId)
      .sort((left, right) => left.deviceId.localeCompare(right.deviceId))
      .map((device) => this.publicView(device));
  }

  /** 只读单设备。设备不存在或属于其他 Provider 都返回同一错误，避免枚举。 */
  get(request: { providerId: string; deviceId: string }): DeviceDescriptor {
    const device = this.devices.get(request.deviceId);
    if (!device || device.providerId !== request.providerId) {
      throw new CoreError("DEVICE_NOT_FOUND", "Device not found", {
        deviceId: request.deviceId
      });
    }
    return this.publicView(device);
  }

  /** 供受控 Host/Provider 内部路径使用，不开放给普通 Worker。 */
  describeDevice(deviceId: string): DeviceDescriptor {
    const device = this.devices.get(deviceId);
    if (!device) {
      throw new CoreError("DEVICE_NOT_FOUND", "Device not found", { deviceId });
    }
    return this.publicView(device);
  }

  getCommand(deviceId: string, commandName: string): DeviceCommandDescriptor {
    const device = this.requireDevice(deviceId);
    const command = device.commands.find((item) => item.name === commandName);
    if (!command) {
      throw new CoreError("DEVICE_SCHEMA_INVALID", "Device command is not declared", {
        deviceId,
        command: commandName
      });
    }
    return structuredClone(command);
  }

  /**
   * 校验命令参数并计算 canonical args digest。
   * Schema 不注入默认值、不做类型强转，inputSchema 根对象默认 additionalProperties=false。
   */
  prepareCommandArgs(
    deviceId: string,
    commandName: string,
    args: unknown
  ): PreparedCommandArguments {
    const normalized = normalizeJson(
      args,
      "DEVICE_SCHEMA_INVALID",
      "Device command arguments must be plain JSON"
    );
    const validator = this.commandValidator(deviceId, commandName);
    if (!validator(normalized)) {
      throw new CoreError(
        "DEVICE_SCHEMA_INVALID",
        "Device command arguments do not match input schema",
        {
          deviceId,
          command: commandName,
          errors: schemaDiagnostics(validator.errors)
        }
      );
    }
    return { args: normalized, argsDigest: sha256Json(normalized) };
  }

  private requireDevice(deviceId: string): DeviceDescriptor {
    const device = this.devices.get(deviceId);
    if (!device) {
      throw new CoreError("DEVICE_NOT_FOUND", "Device not found", { deviceId });
    }
    return device;
  }

  private commandValidator(deviceId: string, commandName: string): ValidateFunction<JsonValue> {
    const key = `${deviceId}\u0000${commandName}`;
    const cached = this.validators.get(key);
    if (cached) return cached;

    const command = this.requireDevice(deviceId).commands.find(
      (item) => item.name === commandName
    );
    if (!command) {
      throw new CoreError("DEVICE_SCHEMA_INVALID", "Device command is not declared", {
        deviceId,
        command: commandName
      });
    }
    const hardened = closeRootObjectSchema(command.inputSchema);
    let validator: ValidateFunction<JsonValue>;
    try {
      validator = commandAjv.compile(hardened) as ValidateFunction<JsonValue>;
    } catch (error) {
      throw new CoreError("DEVICE_SCHEMA_INVALID", "Device command input schema is invalid", {
        deviceId,
        command: commandName,
        cause: error instanceof Error ? error.message : String(error)
      });
    }
    this.validators.set(key, validator);
    return validator;
  }

  private publicView(descriptor: DeviceDescriptor): DeviceDescriptor {
    const clone = structuredClone(descriptor);
    const secrets = descriptor.secretProperties ?? [];
    for (const name of secrets) {
      if (!this.isSecretApproved(descriptor.deviceId, name)) {
        delete clone.properties[name];
      }
    }
    return clone;
  }

  private isSecretApproved(deviceId: string, name: string): boolean {
    return (
      this.approvedSecretProperties.has("*") ||
      this.approvedSecretProperties.has(name) ||
      this.approvedSecretProperties.has(`${deviceId}.${name}`)
    );
  }
}