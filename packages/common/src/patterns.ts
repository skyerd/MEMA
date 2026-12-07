export const PACKAGE_ID_PATTERN =
  /^[a-z0-9][a-z0-9-]*(?:\.[a-z0-9][a-z0-9-]*)+$/;

export const CAPABILITY_ID_PATTERN =
  /^[a-z0-9][a-z0-9-]*(?:\.[a-z0-9][a-z0-9-]*)+$/;

export const ACTION_PATTERN =
  /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/;

export const API_VERSION_PATTERN = /^\d+\.\d+$/;

export function isPackageId(input: string): boolean {
  return PACKAGE_ID_PATTERN.test(input);
}

export function isCapabilityId(input: string): boolean {
  return CAPABILITY_ID_PATTERN.test(input);
}

export function isAction(input: string): boolean {
  return ACTION_PATTERN.test(input);
}

export function isApiVersion(input: string): boolean {
  return API_VERSION_PATTERN.test(input);
}
