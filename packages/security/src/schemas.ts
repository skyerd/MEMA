import { readFileSync } from "node:fs";
import { Ajv2020, type ErrorObject, type ValidateFunction } from "ajv/dist/2020.js";
import { CoreError } from "../../common/src/errors.js";
import type {
  CatalogV2,
  LockfileV2,
  PackageRelease,
  RevocationList,
  TrustStore
} from "../../spec/src/types.js";

function loadSchema(name: string): object {
  return JSON.parse(
    readFileSync(new URL(`../../spec/schemas/${name}`, import.meta.url), "utf8")
  ) as object;
}

const ajv = new Ajv2020({
  allErrors: true,
  strict: false,
  allowUnionTypes: true
});

const packageReleaseSchema = loadSchema("package-release.schema.json");
ajv.addSchema(packageReleaseSchema, "https://insertall.dev/schemas/package-release-1.json");
const packageReleaseValidator = ajv.compile(packageReleaseSchema);
const trustStoreValidator = ajv.compile(loadSchema("trust-store.schema.json"));
const revocationListValidator = ajv.compile(loadSchema("revocation-list.schema.json"));
const catalogV2Validator = ajv.compile(loadSchema("catalog-v2.schema.json"));
const lockfileV2Validator = ajv.compile(loadSchema("lockfile-v2.schema.json"));

function schemaError(code: string, kind: string, errors: ErrorObject[] | null | undefined): CoreError {
  const errorsDetail = (errors ?? []).map((item) => ({
    path: item.instancePath || "/",
    keyword: item.keyword,
    message: item.message ?? "invalid"
  }));
  return new CoreError(code, `${kind} does not match its schema`, {
    errors: errorsDetail
  });
}

export function validatePackageRelease(input: unknown): PackageRelease {
  const validator = packageReleaseValidator as ValidateFunction<PackageRelease>;
  if (!validator(input)) {
    throw schemaError("INVALID_PACKAGE_RELEASE", "PackageRelease", validator.errors);
  }
  return input as PackageRelease;
}

export function validateTrustStore(input: unknown): TrustStore {
  const validator = trustStoreValidator as ValidateFunction<TrustStore>;
  if (!validator(input)) {
    throw schemaError("INVALID_TRUST_STORE", "TrustStore", validator.errors);
  }
  return input as TrustStore;
}

export function validateRevocationList(input: unknown): RevocationList {
  const validator = revocationListValidator as ValidateFunction<RevocationList>;
  if (!validator(input)) {
    throw schemaError("INVALID_REVOCATION_LIST", "RevocationList", validator.errors);
  }
  return input as RevocationList;
}

export function validateCatalogV2(input: unknown): CatalogV2 {
  if (
    input &&
    typeof input === "object" &&
    "schemaVersion" in input &&
    (input as { schemaVersion?: unknown }).schemaVersion === 1
  ) {
    throw new CoreError(
      "CATALOG_V2_REQUIRED",
      "Catalog v1 does not contain signed artifacts and cannot be used for Managed installation"
    );
  }
  const validator = catalogV2Validator as ValidateFunction<CatalogV2>;
  if (!validator(input)) {
    throw schemaError("INVALID_CATALOG", "Catalog v2", validator.errors);
  }
  const catalog = input as CatalogV2;
  const identities = new Set<string>();
  for (const release of catalog.packages) {
    const identity = `${release.id}@${release.version}`;
    if (identities.has(identity)) {
      throw new CoreError("DUPLICATE_CATALOG_ENTRY", `Duplicate catalog release: ${identity}`, {
        packageId: release.id,
        version: release.version
      });
    }
    identities.add(identity);
  }
  return catalog;
}

export function validateLockfileV2(input: unknown): LockfileV2 {
  const validator = lockfileV2Validator as ValidateFunction<LockfileV2>;
  if (!validator(input)) {
    throw schemaError("INVALID_LOCKFILE", "Lockfile v2", validator.errors);
  }
  return input as LockfileV2;
}
