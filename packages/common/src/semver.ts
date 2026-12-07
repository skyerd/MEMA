import { CoreError } from "./errors.js";

export interface SemVer {
  major: number;
  minor: number;
  patch: number;
  prerelease: Array<string | number>;
  raw: string;
}

export interface ApiVersion {
  major: number;
  minor: number;
  raw: string;
}

const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

const API_VERSION_PATTERN = /^(\d+)\.(\d+)$/;

const PARTIAL_VERSION_PATTERN = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?$/;

export function parseVersion(input: string): SemVer {
  const match = SEMVER_PATTERN.exec(input);
  if (!match) {
    throw new CoreError("INVALID_VERSION", `Invalid semantic version: ${input}`, {
      version: input
    });
  }

  const prerelease = match[4]
    ? match[4].split(".").map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : [];

  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
    raw: input
  };
}

export function parseApiVersion(input: string): ApiVersion {
  const match = API_VERSION_PATTERN.exec(input);
  if (!match) {
    throw new CoreError("INVALID_API_VERSION", `Invalid API version: ${input}`, {
      version: input
    });
  }

  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    raw: input
  };
}

function compareIdentifiers(left: string | number, right: string | number): number {
  if (typeof left === "number" && typeof right === "number") {
    return left - right;
  }
  if (typeof left === "number") {
    return -1;
  }
  if (typeof right === "number") {
    return 1;
  }
  return left.localeCompare(right);
}

export function compareVersions(left: string | SemVer, right: string | SemVer): number {
  const a = typeof left === "string" ? parseVersion(left) : left;
  const b = typeof right === "string" ? parseVersion(right) : right;

  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;

  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;

  const length = Math.max(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < length; index += 1) {
    const leftPart = a.prerelease[index];
    const rightPart = b.prerelease[index];
    if (leftPart === undefined) return -1;
    if (rightPart === undefined) return 1;
    const compared = compareIdentifiers(leftPart, rightPart);
    if (compared !== 0) return compared;
  }
  return 0;
}

interface Comparator {
  operator: "=" | ">" | ">=" | "<" | "<=";
  version: SemVer;
}

function parsePartial(input: string): { major: number; minor?: number; patch?: number } | null {
  const match = PARTIAL_VERSION_PATTERN.exec(input);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: match[2] === undefined ? undefined : Number(match[2]),
    patch: match[3] === undefined ? undefined : Number(match[3])
  };
}

function paddedVersion(parts: { major: number; minor?: number; patch?: number }): SemVer {
  return parseVersion(`${parts.major}.${parts.minor ?? 0}.${parts.patch ?? 0}`);
}

function wildcardComparators(parts: {
  major: number;
  minor?: number;
  patch?: number;
}): Comparator[] {
  if (parts.patch !== undefined) {
    return [{ operator: "=", version: paddedVersion(parts) }];
  }
  if (parts.minor !== undefined) {
    return [
      { operator: ">=", version: paddedVersion(parts) },
      { operator: "<", version: parseVersion(`${parts.major}.${parts.minor + 1}.0`) }
    ];
  }
  return [
    { operator: ">=", version: paddedVersion(parts) },
    { operator: "<", version: parseVersion(`${parts.major + 1}.0.0`) }
  ];
}

function comparatorForToken(token: string): Comparator[] {
  if (token === "*" || token === "x") return [];

  const operators = [">=", "<=", ">", "<", "="] as const;
  for (const operator of operators) {
    if (token.startsWith(operator)) {
      const raw = token.slice(operator.length);
      const parts = parsePartial(raw);
      if (!parts) {
        throw new CoreError("INVALID_VERSION_RANGE", `Invalid version range: ${token}`, { token });
      }
      return [{ operator, version: paddedVersion(parts) }];
    }
  }

  if (token.startsWith("^")) {
    const parts = parsePartial(token.slice(1));
    if (!parts) {
      throw new CoreError("INVALID_VERSION_RANGE", `Invalid version range: ${token}`, { token });
    }
    const lower = paddedVersion(parts);
    let upper: SemVer;
    if (parts.major > 0) {
      upper = parseVersion(`${parts.major + 1}.0.0`);
    } else if ((parts.minor ?? 0) > 0) {
      upper = parseVersion(`0.${(parts.minor ?? 0) + 1}.0`);
    } else {
      upper = parseVersion(`0.0.${(parts.patch ?? 0) + 1}`);
    }
    return [
      { operator: ">=", version: lower },
      { operator: "<", version: upper }
    ];
  }

  if (token.startsWith("~")) {
    const parts = parsePartial(token.slice(1));
    if (!parts) {
      throw new CoreError("INVALID_VERSION_RANGE", `Invalid version range: ${token}`, { token });
    }
    const lower = paddedVersion(parts);
    const upper =
      parts.minor === undefined
        ? parseVersion(`${parts.major + 1}.0.0`)
        : parseVersion(`${parts.major}.${parts.minor + 1}.0`);
    return [
      { operator: ">=", version: lower },
      { operator: "<", version: upper }
    ];
  }

  const parts = parsePartial(token);
  if (!parts) {
    throw new CoreError("INVALID_VERSION_RANGE", `Invalid version range: ${token}`, { token });
  }
  return wildcardComparators(parts);
}

function comparatorMatches(version: SemVer, comparator: Comparator): boolean {
  const compared = compareVersions(version, comparator.version);
  switch (comparator.operator) {
    case "=":
      return compared === 0;
    case ">":
      return compared > 0;
    case ">=":
      return compared >= 0;
    case "<":
      return compared < 0;
    case "<=":
      return compared <= 0;
  }
}

export function satisfies(versionInput: string | SemVer, range: string): boolean {
  const version = typeof versionInput === "string" ? parseVersion(versionInput) : versionInput;
  const normalizedRange = range.trim();
  if (normalizedRange === "" || normalizedRange === "*") return true;

  if (version.prerelease.length > 0 && !normalizedRange.includes("-")) {
    return false;
  }

  return normalizedRange.split("||").some((branch) => {
    const tokens = branch.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return true;
    const comparators = tokens.flatMap(comparatorForToken);
    return comparators.every((comparator) => comparatorMatches(version, comparator));
  });
}

export function maxSatisfying(versions: string[], range: string): string | null {
  const matching = versions.filter((version) => satisfies(version, range));
  matching.sort(compareVersions);
  return matching.at(-1) ?? null;
}

export function apiVersionSatisfies(hostVersion: string, requiredRange: string): boolean {
  const host = parseApiVersion(hostVersion);
  const padded = `${host.major}.${host.minor}.0`;
  const normalized = requiredRange
    .split("||")
    .map((branch) => {
      const token = branch.trim();
      if (/^\d+\.\d+$/.test(token)) return `>=${token}.0 <${Number(token.split(".")[0]) + 1}.0.0`;
      if (/^\d+$/.test(token)) return `>=${token}.0.0 <${Number(token) + 1}.0.0`;
      return branch;
    })
    .join(" || ");
  return satisfies(padded, normalized);
}

export function capabilityApiCompatible(providerVersion: string, requiredVersion: string): boolean {
  const provider = parseApiVersion(providerVersion);
  const required = parseApiVersion(requiredVersion);
  return provider.major === required.major && provider.minor >= required.minor;
}

export function isFeatureSubset(required: string[], available: string[]): boolean {
  const provided = new Set(available);
  return required.every((feature) => provided.has(feature));
}

export function sortVersionsDescending(versions: string[]): string[] {
  return [...versions].sort((left, right) => compareVersions(right, left));
}
