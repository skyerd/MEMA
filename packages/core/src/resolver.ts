import { createHash } from "node:crypto";
import { CoreError } from "../../common/src/errors.js";
import { apiVersionSatisfies, maxSatisfying, satisfies, sortVersionsDescending } from "../../common/src/semver.js";
import {
  validateCatalog,
  validateManifest,
  validateProfile
} from "../../spec/src/validate.js";
import type {
  Catalog,
  CatalogPackage,
  Lockfile,
  Manifest,
  Profile
} from "../../spec/src/types.js";

export interface ResolutionOptions {
  coreApi: string;
  manifests: ReadonlyMap<string, Manifest>;
}

export interface ResolutionResult {
  lockfile: Lockfile;
  manifests: Map<string, Manifest>;
}

interface Requirement {
  id: string;
  range: string;
  requestedBy: string;
}

function manifestKey(id: string, version: string): string {
  return `${id}@${version}`;
}

function stableSnapshotHash(profile: Profile, coreApi: string, packages: Lockfile["packages"]): string {
  const content = JSON.stringify({
    profile: profile.name,
    coreApi,
    packages: packages.map((item) => ({
      id: item.id,
      version: item.version,
      kind: item.kind
    }))
  });
  return `sha256-${createHash("sha256").update(content).digest("hex")}`;
}

export function resolveProfile(
  profileInput: unknown,
  catalogInput: unknown,
  options: ResolutionOptions
): ResolutionResult {
  const profile = validateProfile(profileInput, { coreApi: options.coreApi });
  const catalog = validateCatalog(catalogInput);

  const catalogById = new Map<string, CatalogPackage[]>();
  for (const catalogPackage of catalog.packages) {
    const list = catalogById.get(catalogPackage.id) ?? [];
    list.push(catalogPackage);
    catalogById.set(catalogPackage.id, list);
  }

  const chosen = new Map<string, CatalogPackage>();
  const requirements = new Map<string, Requirement[]>();

  const addRequirement = (requirement: Requirement): void => {
    const list = requirements.get(requirement.id) ?? [];
    list.push(requirement);
    requirements.set(requirement.id, list);
  };

  for (const selection of profile.packages) {
    addRequirement({
      id: selection.id,
      range: selection.version,
      requestedBy: `profile:${profile.name}`
    });
  }

  const chooseVersion = (id: string): CatalogPackage => {
    const available = catalogById.get(id);
    const ranges = requirements.get(id) ?? [];
    if (!available || available.length === 0) {
      throw new CoreError("DEPENDENCY_MISSING", `Package is not available in catalog: ${id}`, {
        packageId: id,
        requestedBy: ranges.map((item) => item.requestedBy)
      }, [
        {
          action: "add_package_to_catalog",
          packageId: id,
          ranges: ranges.map((item) => item.range)
        }
      ]);
    }

    const version = maxSatisfying(
      sortVersionsDescending(available.map((item) => item.version)),
      ranges.map((item) => item.range).join(" ")
    );
    if (!version) {
      throw new CoreError("VERSION_CONFLICT", `No version of ${id} satisfies all requirements`, {
        packageId: id,
        requirements: ranges,
        available: available.map((item) => item.version)
      });
    }

    const selected = available.find((item) => item.version === version);
    if (!selected) {
      throw new CoreError("VERSION_CONFLICT", `Catalog selection failed for ${id}@${version}`, {
        packageId: id
      });
    }
    return selected;
  };

  const queue = [...new Set(profile.packages.map((item) => item.id))];
  while (queue.length > 0) {
    const packageId = queue.shift();
    if (!packageId) break;
    const selected = chosen.get(packageId) ?? chooseVersion(packageId);
    chosen.set(packageId, selected);

    const manifest = options.manifests.get(manifestKey(selected.id, selected.version));
    if (!manifest) {
      throw new CoreError("MANIFEST_MISSING", `Manifest not loaded for ${selected.id}@${selected.version}`, {
        packageId: selected.id,
        version: selected.version
      });
    }
    if (manifest.id !== selected.id || manifest.version !== selected.version) {
      throw new CoreError("MANIFEST_CATALOG_MISMATCH", "Catalog entry does not match manifest", {
        catalog: selected,
        manifestId: manifest.id,
        manifestVersion: manifest.version
      });
    }
    if (manifest.kind !== selected.kind) {
      throw new CoreError("MANIFEST_CATALOG_MISMATCH", "Catalog kind does not match manifest", {
        packageId: selected.id,
        catalogKind: selected.kind,
        manifestKind: manifest.kind
      });
    }
    if (!apiVersionSatisfies(options.coreApi, manifest.coreApi)) {
      throw new CoreError(
        "CORE_API_INCOMPATIBLE",
        `Package ${manifest.id} requires coreApi ${manifest.coreApi}, host provides ${options.coreApi}`,
        { packageId: manifest.id, required: manifest.coreApi, host: options.coreApi }
      );
    }

    for (const dependency of manifest.requires ?? []) {
      addRequirement({
        id: dependency.id,
        range: dependency.version,
        requestedBy: selected.id
      });
      const existing = chosen.get(dependency.id);
      if (existing && !satisfies(existing.version, dependency.version)) {
        throw new CoreError("VERSION_CONFLICT", `Selected version violates dependency`, {
          packageId: dependency.id,
          selected: existing.version,
          required: dependency.version,
          requestedBy: selected.id
        });
      }
      if (!existing) queue.push(dependency.id);
    }
  }

  for (const selected of chosen.values()) {
    const manifest = options.manifests.get(manifestKey(selected.id, selected.version));
    if (!manifest) continue;
    for (const conflict of manifest.conflicts ?? []) {
      const other = chosen.get(conflict.id);
      if (other && satisfies(other.version, conflict.version)) {
        throw new CoreError("PACKAGE_CONFLICT", `Package conflict detected`, {
          packageId: selected.id,
          conflictsWith: conflict.id,
          conflictingVersion: other.version,
          range: conflict.version
        });
      }
    }
  }

  const packages = [...chosen.values()]
    .sort((left, right) => left.id.localeCompare(right.id))
    .map((item) => {
      const requestedBy = [...new Set((requirements.get(item.id) ?? []).map((req) => req.requestedBy))].sort();
      const locked: Lockfile["packages"][number] = {
        id: item.id,
        version: item.version,
        kind: item.kind,
        manifest: item.manifest,
        requestedBy
      };
      if (item.module) locked.module = item.module;
      return locked;
    });

  const resolvedManifests = new Map<string, Manifest>();
  for (const item of packages) {
    const manifest = options.manifests.get(manifestKey(item.id, item.version));
    if (manifest) resolvedManifests.set(item.id, manifest);
  }

  return {
    lockfile: {
      lockfileVersion: 1,
      coreApi: options.coreApi,
      profile: profile.name,
      packages,
      snapshotHash: stableSnapshotHash(profile, options.coreApi, packages)
    },
    manifests: resolvedManifests
  };
}

export function verifyLockfileAgainstManifests(lockfile: Lockfile, manifests: ReadonlyMap<string, Manifest>): void {
  for (const locked of lockfile.packages) {
    const manifest = manifests.get(manifestKey(locked.id, locked.version));
    if (!manifest) {
      throw new CoreError("MANIFEST_MISSING", `Manifest not loaded for locked package`, {
        packageId: locked.id,
        version: locked.version
      });
    }
    validateManifest(manifest);
  }
}
