/**
 * 文件名: types.ts
 * 描述: InsertAll 公共协议类型，含 M2-D 声明式插件包类型增量。
 */

export type PackageKind = "spec" | "runtime" | "adapter" | "plugin" | "shell" | "workload";

export type RiskLevel = "none" | "low" | "medium" | "high" | "critical";

export type ConfirmationLevel = "allow_once" | "allow_session" | "allow_profile";

export interface Dependency {
  id: string;
  version: string;
}

export interface Validity {
  durationMs?: number;
  expiresAt?: number;
  uses?: number;
}

export interface PermissionConstraints {
  [key: string]: unknown;
}

export interface PermissionRequest {
  action: string;
  resource: string;
  reason: string;
  constraints?: PermissionConstraints;
  validity?: Validity;
}

export interface PermissionDefinition {
  action: string;
  description: string;
  risk: RiskLevel;
  defaultConfirmation?: ConfirmationLevel;
}

export interface ToolDefinition {
  id: string;
  capabilityApi: string;
  permission: string;
  interaction: "interactive" | "deferred" | "background" | "long-running";
  sideEffect: "none" | "read" | "write" | "external";
  idempotent: boolean;
  delegationMode?: "forbidden" | "optional" | "required";
  description?: string;
  inputSchema?: string;
  outputSchema?: string;
}

export interface ResourceDefinition {
  id: string;
  capabilityApi: string;
  permission: string;
  description?: string;
}

export interface EventDefinition {
  id: string;
  capabilityApi: string;
  description?: string;
}

export interface ExtensionPointDefinition {
  id: string;
  capabilityApi: string;
  cardinality: "single" | "multiple";
  conflictPolicy: "single" | "first" | "merge" | "all";
}

export interface Contribution {
  id: string;
  value: unknown;
  priority?: number;
  before?: string[];
  after?: string[];
}

export interface Provides {
  tools?: ToolDefinition[];
  resources?: ResourceDefinition[];
  events?: EventDefinition[];
}

export interface Defines {
  permissions?: PermissionDefinition[];
  events?: EventDefinition[];
  extensionPoints?: ExtensionPointDefinition[];
}

export interface RuntimeReference {
  id: string;
  version: string;
}

export interface CompatDeclaration {
  mode: "managed" | "native";
  hostApi: string;
  hostVersion: string;
  adapter: {
    id: string;
    version: string;
  };
  apiProfile: {
    id: string;
    version: string;
    digest: string;
  };
}

/** 声明式入口格式标识，仅与 `org.insertall.runtime.declarative` 搭配。 */
export type DeclarativeEntryFormat = "insertall-declarative-v1";

export interface EntryDefinition {
  module: string;
  format?: DeclarativeEntryFormat;
}

export interface Manifest {
  schemaVersion: 1;
  id: string;
  version: string;
  kind: PackageKind;
  publisher: string;
  coreApi: string;
  displayName?: string;
  description?: string;
  requires?: Dependency[];
  optional?: Dependency[];
  conflicts?: Dependency[];
  permissions?: PermissionRequest[];
  provides?: Provides;
  defines?: Defines;
  runtime?: RuntimeReference;
  compat?: CompatDeclaration;
  entry?: EntryDefinition;
  contributes?: Record<string, Contribution[]>;
  acceptsDelegations?: PermissionRequest[];
  metadata?: Record<string, unknown>;
}

/* -------------------------------------------------------------------------- */
/* M2-D declarative plugin (plugin.json) types                                */
/* -------------------------------------------------------------------------- */

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

/** JSON Schema 的基本形态；完整语义由 M2-D02 静态编译器负责。 */
export type DeclarativeJsonSchema = boolean | Record<string, unknown>;

export const DECLARATIVE_OPERATORS = [
  "eq",
  "ne",
  "lt",
  "le",
  "gt",
  "ge",
  "and",
  "or",
  "not",
  "add",
  "subtract",
  "multiply",
  "divide",
  "modulo",
  "concat",
  "split",
  "trim",
  "lower",
  "upper",
  "length",
  "first",
  "last",
  "coalesce"
] as const;

export type DeclarativeOperator = (typeof DECLARATIVE_OPERATORS)[number];

export interface DeclarativeVariableExpression {
  var: string;
}

export interface DeclarativeGetExpression {
  get: DeclarativeExpression;
  path: string[];
}

export interface DeclarativeOperationExpression {
  op: DeclarativeOperator;
  args: DeclarativeExpression[];
}

export interface DeclarativeObjectExpression {
  object: Record<string, DeclarativeExpression>;
}

export interface DeclarativeArrayExpression {
  array: DeclarativeExpression[];
}

/**
 * 受限表达式 AST。
 * 标量字面量直接使用 JSON 标量；数组/对象必须使用显式 `array` / `object` 构造，
 * 以便静态编译器区分“数据结构”和“表达式节点”。
 */
export type DeclarativeExpression =
  | JsonPrimitive
  | DeclarativeVariableExpression
  | DeclarativeGetExpression
  | DeclarativeOperationExpression
  | DeclarativeObjectExpression
  | DeclarativeArrayExpression;

export interface DeclarativeStepBase {
  id: string;
}

export interface DeclarativeConstStep extends DeclarativeStepBase {
  kind: "const";
  value: JsonValue;
}

export interface DeclarativeToolInvokeStep extends DeclarativeStepBase {
  kind: "tool.invoke";
  toolId: string;
  input: DeclarativeExpression;
}

export interface DeclarativeResourceReadStep extends DeclarativeStepBase {
  kind: "resource.read";
  resourceId: string;
  resource: DeclarativeExpression;
}

export type DeclarativeHttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD";

export interface DeclarativeHttpRequestStep extends DeclarativeStepBase {
  kind: "http.request";
  origin: string;
  pathAndQuery: DeclarativeExpression;
  method: DeclarativeHttpMethod;
}

export interface DeclarativeTransformStep extends DeclarativeStepBase {
  kind: "transform";
  expression: DeclarativeExpression;
}

export interface DeclarativePromptRenderStep extends DeclarativeStepBase {
  kind: "prompt.render";
  template: string;
  vars: Record<string, DeclarativeExpression>;
}

export interface DeclarativeIfStep extends DeclarativeStepBase {
  kind: "if";
  when: DeclarativeExpression;
  then: DeclarativeStep[];
  else?: DeclarativeStep[];
}

export interface DeclarativeMapStep extends DeclarativeStepBase {
  kind: "map";
  over: DeclarativeExpression;
  as: string;
  steps: DeclarativeStep[];
}

export type DeclarativeStep =
  | DeclarativeConstStep
  | DeclarativeToolInvokeStep
  | DeclarativeResourceReadStep
  | DeclarativeHttpRequestStep
  | DeclarativeTransformStep
  | DeclarativePromptRenderStep
  | DeclarativeIfStep
  | DeclarativeMapStep;

export interface DeclarativeTool {
  inputSchema: DeclarativeJsonSchema;
  outputSchema: DeclarativeJsonSchema;
  steps: DeclarativeStep[];
  output: DeclarativeExpression;
  timeoutMs?: number;
  idempotency?: "required" | "forbidden";
}

export interface DeclarativeResourceRead {
  steps: DeclarativeStep[];
  output: DeclarativeExpression;
  timeoutMs?: number;
}

export interface DeclarativeResource {
  description?: string;
  permission?: string;
  schema?: DeclarativeJsonSchema;
  value?: JsonValue;
  read?: DeclarativeResourceRead;
}

export interface DeclarativeTrigger {
  id: string;
  kind: "event" | "schedule";
  event?: string;
  schedule?: string;
  filter?: DeclarativeExpression;
  tool: string;
  input: DeclarativeExpression;
  idempotencyKey: DeclarativeExpression;
  concurrency: "serial" | "latest" | "parallel";
  queueLimit: number;
}

export interface DeclarativePlugin {
  schemaVersion: 1;
  tools: Record<string, DeclarativeTool>;
  resources?: Record<string, DeclarativeResource>;
  triggers?: DeclarativeTrigger[];
}

export interface ProfilePackageSelection {
  id: string;
  version: string;
}

export interface Profile {
  schemaVersion: 1;
  name: string;
  description?: string;
  coreApi: string;
  packages: ProfilePackageSelection[];
  settings?: Record<string, unknown>;
}

export interface CatalogPackage {
  id: string;
  version: string;
  kind: PackageKind;
  manifest: string;
  module?: string;
}

export interface Catalog {
  schemaVersion: 1;
  name?: string;
  packages: CatalogPackage[];
}

export interface LockedPackage {
  id: string;
  version: string;
  kind: PackageKind;
  manifest: string;
  module?: string;
  requestedBy: string[];
}

export interface Lockfile {
  lockfileVersion: 1;
  coreApi: string;
  profile: string;
  packages: LockedPackage[];
  snapshotHash: string;
}

export type TrustLevel = "host" | "curated" | "publisher";

export interface PackageArtifact {
  uri: string;
  digest: string;
  sizeBytes: number;
}

export interface PackageSignature {
  algorithm: "ed25519";
  keyId: string;
  signature: string;
  signedAt?: string;
}

export interface PackageRelease {
  schemaVersion: 1;
  trustDomain: "insertall";
  id: string;
  version: string;
  kind: PackageKind;
  publisher: string;
  artifact: PackageArtifact;
  manifestDigest: string;
  signatures: PackageSignature[];
}

export type TrustedKeyRole = "host" | "curator" | "publisher" | "revoker";

export interface TrustedKey {
  keyId: string;
  algorithm: "ed25519";
  publicKey: string;
  roles: TrustedKeyRole[];
  enabled: boolean;
  publisherNamespaces?: string[];
}

export interface RevocationListPolicy {
  listId: string;
  issuerKeyId: string;
  maxAgeMs: number;
  offlineLeaseMs: number;
}

export interface TrustPolicy {
  defaultMinimumTrust: TrustLevel;
  hostPackages: string[];
  nativePackages: string[];
  minimumVersions: Record<string, string>;
  requireHardenedOsForThirdParty: boolean;
  allowLegacyLocal: boolean;
  revocationLists: RevocationListPolicy[];
}

export interface TrustStore {
  schemaVersion: 1;
  keys: TrustedKey[];
  policy: TrustPolicy;
}

export type RevocationReason =
  | "key-compromise"
  | "malicious"
  | "vulnerable"
  | "publisher-request"
  | "policy-violation"
  | "other";

interface RevocationEntryBase {
  id: string;
  reason: RevocationReason;
  revokedAt: string;
  note?: string;
}

export interface ArtifactRevocationEntry extends RevocationEntryBase {
  scope: "artifact";
  digest: string;
}

export interface ReleaseRevocationEntry extends RevocationEntryBase {
  scope: "release";
  packageId: string;
  version: string;
}

export interface PackageRevocationEntry extends RevocationEntryBase {
  scope: "package";
  packageId: string;
}

export interface KeyRevocationEntry extends RevocationEntryBase {
  scope: "key";
  keyId: string;
}

export type RevocationEntry =
  | ArtifactRevocationEntry
  | ReleaseRevocationEntry
  | PackageRevocationEntry
  | KeyRevocationEntry;

export interface RevocationList {
  schemaVersion: 1;
  listId: string;
  issuerKeyId: string;
  sequence: number;
  issuedAt: string;
  expiresAt: string;
  entries: RevocationEntry[];
  algorithm: "ed25519";
  signature: string;
}

export interface RevocationListSnapshot {
  listId: string;
  issuerKeyId: string;
  sequence: number;
  issuedAt: string;
  expiresAt: string;
  entries: RevocationEntry[];
}

export interface CatalogV2 {
  schemaVersion: 2;
  name?: string;
  packages: PackageRelease[];
}

export type RuntimeMode = "managed-worker" | "host-in-process" | "native-full-trust";

export interface LockedPackageV2 {
  id: string;
  version: string;
  kind: PackageKind;
  publisher: string;
  requestedBy: string[];
  artifact: {
    digest: string;
    sizeBytes: number;
  };
  manifestDigest: string;
  signatures: PackageSignature[];
  acceptedBy: Array<{
    keyId: string;
    trustLevel: TrustLevel;
  }>;
  runtimeMode: RuntimeMode;
}

export interface LockfileV2 {
  lockfileVersion: 2;
  coreApi: string;
  profile: string;
  profileDigest: string;
  packages: LockedPackageV2[];
  trustPolicyDigest: string;
  revocationSnapshots: Array<{
    listId: string;
    issuerKeyId?: string;
    sequence: number;
  }>;
  snapshotAlgorithm: "insertall-jcs-sha256-v1";
  snapshotHash: string;
}

export type InstallState =
  | "resolved"
  | "staged"
  | "verified"
  | "committed"
  | "activation-authorized"
  | "activating"
  | "active"
  | "rolling-back"
  | "rolled-back"
  | "quarantined"
  | "aborted"
  | "failed";

export interface TransactionJournal {
  schemaVersion: 1;
  txId: string;
  idempotencyKey: string;
  requestDigest: string;
  operation: "install" | "upgrade" | "rollback" | "uninstall";
  baseGeneration: string | null;
  targetGeneration: string;
  expectedBaseSnapshotHash: string | null;
  state: InstallState;
  lockfileDigest: string;
  artifactDigests: string[];
  revocationEpoch: number;
  activationAttemptId?: string;
  error?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface DelegationGrant {
  schemaVersion: 1;
  grantId: string;
  rootUserId: string;
  issuer: {
    kind: "user" | "plugin";
    id: string;
  };
  subject: {
    kind: "plugin" | "provider";
    packageId: string;
    instanceId?: string;
  };
  audiencePackageId: string;
  action: string;
  resource: string;
  constraints: PermissionConstraints;
  validity: {
    createdAt: number;
    expiresAt: number;
    remainingUses: number | null;
  };
  delegation: {
    delegable: boolean;
    maxChainHops: 1 | 2;
    chainDepth: number;
  };
  parentGrantId?: string;
  revocationEpoch: number;
  revoked: boolean;
}

export interface ActivationRecord {
  schemaVersion: 1;
  generationId: string;
  attemptId: string;
  lockfileDigest: string;
  snapshotHash: string;
  trustPolicyDigest: string;
  revocationSnapshots: Array<{
    listId: string;
    issuerKeyId?: string;
    sequence: number;
  }>;
  authorizedAt: string;
}