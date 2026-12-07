import { CoreError } from "../../common/src/errors.js";
import type {
  CompatDeclaration,
  Manifest,
  PackageRelease,
  RuntimeMode,
  TrustStore
} from "../../spec/src/types.js";
import {
  evaluatePackageTrust,
  validateTrustStore
} from "../../security/src/trust-store.js";

export interface CompatPolicyInput {
  declaration: CompatDeclaration;
  manifest: Manifest;
  release: PackageRelease;
  trustStore: TrustStore;
  adminApprovedNative: boolean;
}

export interface CompatPolicyResult {
  runtimeMode: RuntimeMode;
  mode: "managed" | "native";
}

export function evaluateCompatPolicy(input: CompatPolicyInput): CompatPolicyResult {
  const trustStore = validateTrustStore(input.trustStore);
  if (input.declaration.mode === "managed") {
    evaluatePackageTrust(input.release, trustStore);
    return { runtimeMode: "managed-worker", mode: "managed" };
  }

  if (!input.adminApprovedNative) {
    throw new CoreError(
      "NATIVE_MODE_NOT_ENABLED",
      "Native Compat requires explicit local administrator approval",
      { packageId: input.manifest.id }
    );
  }
  if (!trustStore.policy.nativePackages.includes(input.manifest.id)) {
    throw new CoreError(
      "NATIVE_TRUST_REQUIRED",
      "Package is not permitted for Native Compat",
      { packageId: input.manifest.id }
    );
  }
  try {
    evaluatePackageTrust(input.release, trustStore, "host");
  } catch (error) {
    if (error instanceof CoreError && error.code === "TRUST_LEVEL_INSUFFICIENT") {
      throw new CoreError(
        "NATIVE_TRUST_REQUIRED",
        "Native Compat requires host-level trust",
        { packageId: input.manifest.id }
      );
    }
    throw error;
  }
  return { runtimeMode: "native-full-trust", mode: "native" };
}

export function assertManagedApiSupported(
  declaration: CompatDeclaration,
  requestedApiProfile: string
): void {
  if (declaration.mode !== "managed") {
    throw new CoreError("COMPAT_API_UNSUPPORTED", "Native Compat bypasses managed API gating");
  }
  if (declaration.apiProfile.id !== requestedApiProfile) {
    throw new CoreError(
      "COMPAT_API_UNSUPPORTED",
      "Requested host API is not in the declared managed API profile",
      {
        declared: declaration.apiProfile.id,
        requested: requestedApiProfile
      }
    );
  }
}
