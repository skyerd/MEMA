import { randomUUID } from "node:crypto";
import { CoreError } from "../../common/src/errors.js";
import type {
  DelegationGrant,
  Manifest,
  PermissionConstraints,
  ToolDefinition
} from "../../spec/src/types.js";
import {
  isConstraintSubset,
  isResourceSubset,
  normalizeResource
} from "./permissions.js";
import type { RevocationCoordinator } from "./revocation-coordinator.js";

export interface CreateDelegationInput {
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
  constraints?: PermissionConstraints;
  expiresAt: number;
  remainingUses?: number | null;
  delegable?: boolean;
  maxChainHops?: 1 | 2;
  parentGrantId?: string;
}

export interface DelegationAuthorizationRequest {
  audiencePackageId: string;
  instanceId?: string;
  action: string;
  resource: string;
  constraints?: PermissionConstraints;
}

export interface DelegationAuthorizationResult {
  grantId: string;
  rootUserId: string;
  issuerId: string;
  chainDepth: number;
}

export interface DelegationBrokerOptions {
  revocations: RevocationCoordinator;
  clock?: () => number;
  idFactory?: () => string;
}

export class DelegationBroker {
  private readonly revocations: RevocationCoordinator;
  private readonly clock: () => number;
  private readonly idFactory: () => string;
  private readonly grants = new Map<string, DelegationGrant>();

  constructor(options: DelegationBrokerOptions) {
    this.revocations = options.revocations;
    this.clock = options.clock ?? (() => Date.now());
    this.idFactory = options.idFactory ?? randomUUID;
  }

  createGrant(input: CreateDelegationInput): DelegationGrant {
    if (!input.issuer.id || !input.subject.packageId || !input.audiencePackageId) {
      throw new CoreError("INVALID_DELEGATION", "Delegation identities are required");
    }
    if (!Number.isFinite(input.expiresAt) || input.expiresAt <= this.clock()) {
      throw new CoreError("INVALID_DELEGATION", "Delegation expiry must be in the future");
    }
    if (!input.action || !input.resource) {
      throw new CoreError("INVALID_DELEGATION", "Delegation action and resource are required");
    }
    const resource = normalizeResource(input.resource);
    const constraints = structuredClone(input.constraints ?? {});
    const maxChainHops = input.maxChainHops ?? 1;
    if (maxChainHops !== 1 && maxChainHops !== 2) {
      throw new CoreError("DELEGATION_CHAIN_TOO_DEEP", "Maximum delegation chain is two hops");
    }

    let rootUserId: string;
    let chainDepth = 1;
    let parentGrantId: string | undefined;

    if (input.issuer.kind === "user") {
      if (input.parentGrantId) {
        throw new CoreError("INVALID_DELEGATION", "User grant cannot have a parent grant");
      }
      rootUserId = input.issuer.id;
      if (input.subject.kind !== "provider" && input.subject.kind !== "plugin") {
        throw new CoreError("INVALID_DELEGATION", "Invalid delegation subject");
      }
    } else {
      parentGrantId = input.parentGrantId;
      if (!parentGrantId) {
        throw new CoreError("INVALID_DELEGATION", "Plugin delegation requires a parent grant");
      }
      const parent = this.grants.get(parentGrantId);
      if (!parent || parent.revoked) {
        throw new CoreError("DELEGATION_REVOKED", "Parent delegation is not active", {
          parentGrantId
        });
      }
      if (parent.validity.expiresAt <= this.clock()) {
        throw new CoreError("DELEGATION_EXPIRED", "Parent delegation has expired");
      }
      if (!parent.delegation.delegable) {
        throw new CoreError("DELEGATION_CHAIN_TOO_DEEP", "Parent delegation is not delegable");
      }
      if (parent.subject.packageId !== input.issuer.id) {
        throw new CoreError("DELEGATION_AUDIENCE_MISMATCH", "Parent subject does not match issuer", {
          expected: parent.subject.packageId,
          actual: input.issuer.id
        });
      }
      if (parent.audiencePackageId !== input.issuer.id) {
        throw new CoreError("DELEGATION_AUDIENCE_MISMATCH", "Parent audience does not match issuer");
      }
      chainDepth = parent.delegation.chainDepth + 1;
      if (chainDepth > 2 || chainDepth > parent.delegation.maxChainHops) {
        throw new CoreError("DELEGATION_CHAIN_TOO_DEEP", "Delegation chain is too deep", {
          chainDepth
        });
      }
      if (parent.action !== input.action) {
        throw new CoreError("DELEGATION_ESCALATION", "Delegated action cannot change");
      }
      if (!isResourceSubset(resource, parent.resource)) {
        throw new CoreError("DELEGATION_ESCALATION", "Delegated resource exceeds parent");
      }
      if (!isConstraintSubset(constraints, parent.constraints)) {
        throw new CoreError("DELEGATION_ESCALATION", "Delegated constraints exceed parent");
      }
      if (input.expiresAt > parent.validity.expiresAt) {
        throw new CoreError("DELEGATION_ESCALATION", "Delegated expiry exceeds parent");
      }
      const requestedUses = input.remainingUses ?? null;
      const parentUses = parent.validity.remainingUses;
      if (parentUses !== null && (requestedUses === null || requestedUses > parentUses)) {
        throw new CoreError("DELEGATION_ESCALATION", "Delegated uses exceed parent");
      }
      rootUserId = parent.rootUserId;
    }

    const grant: DelegationGrant = {
      schemaVersion: 1,
      grantId: `delegation-${this.idFactory()}`,
      rootUserId,
      issuer: { ...input.issuer },
      subject: { ...input.subject },
      audiencePackageId: input.audiencePackageId,
      action: input.action,
      resource,
      constraints,
      validity: {
        createdAt: this.clock(),
        expiresAt: input.expiresAt,
        remainingUses: input.remainingUses ?? null
      },
      delegation: {
        delegable: input.delegable ?? false,
        maxChainHops,
        chainDepth
      },
      ...(parentGrantId ? { parentGrantId } : {}),
      revocationEpoch: this.revocations.getEpoch(),
      revoked: false
    };
    this.grants.set(grant.grantId, grant);
    return structuredClone(grant);
  }

  authorize(
    grantId: string,
    request: DelegationAuthorizationRequest
  ): DelegationAuthorizationResult {
    const grant = this.grants.get(grantId);
    if (!grant || grant.revoked) {
      throw new CoreError("DELEGATION_REVOKED", "Delegation grant is revoked", { grantId });
    }
    if (grant.revocationEpoch !== this.revocations.getEpoch()) {
      grant.revoked = true;
      throw new CoreError("DELEGATION_REVOKED", "Delegation epoch is stale", { grantId });
    }
    if (grant.validity.expiresAt <= this.clock()) {
      throw new CoreError("DELEGATION_EXPIRED", "Delegation grant has expired", { grantId });
    }
    if (
      grant.validity.remainingUses !== null &&
      grant.validity.remainingUses <= 0
    ) {
      throw new CoreError("DELEGATION_EXPIRED", "Delegation grant is exhausted", { grantId });
    }
    if (request.audiencePackageId !== grant.audiencePackageId) {
      throw new CoreError("DELEGATION_AUDIENCE_MISMATCH", "Delegation audience mismatch", {
        expected: grant.audiencePackageId,
        actual: request.audiencePackageId
      });
    }
    if (
      grant.subject.instanceId &&
      request.instanceId !== grant.subject.instanceId
    ) {
      throw new CoreError("DELEGATION_AUDIENCE_MISMATCH", "Delegation instance mismatch", {
        expected: grant.subject.instanceId,
        actual: request.instanceId
      });
    }
    if (request.action !== grant.action) {
      throw new CoreError("PROVIDER_PERMISSION_DENIED", "Delegated action mismatch");
    }
    if (!isResourceSubset(request.resource, grant.resource)) {
      throw new CoreError("DELEGATION_ESCALATION", "Requested resource exceeds delegation");
    }
    if (!isConstraintSubset(request.constraints ?? {}, grant.constraints)) {
      throw new CoreError("DELEGATION_ESCALATION", "Requested constraints exceed delegation");
    }
    // 父委托的 remainingUses 是总预算：任何子链的消耗都必须占用它，
    // 否则同一笔授权可以被切成任意多笔子授权，收窄不变量失效。
    this.consumeChain(grant);
    return {
      grantId: grant.grantId,
      rootUserId: grant.rootUserId,
      issuerId: grant.issuer.id,
      chainDepth: grant.delegation.chainDepth
    };
  }

  /** 先校验整条链都有余额，再统一扣减，避免部分扣减导致状态不一致。 */
  private consumeChain(grant: DelegationGrant): void {
    const chain: DelegationGrant[] = [];
    const seen = new Set<string>();
    let current: DelegationGrant | undefined = grant;
    while (current && !seen.has(current.grantId)) {
      seen.add(current.grantId);
      chain.push(current);
      current = current.parentGrantId ? this.grants.get(current.parentGrantId) : undefined;
    }
    for (const item of chain) {
      if (item.validity.remainingUses !== null && item.validity.remainingUses <= 0) {
        throw new CoreError("DELEGATION_EXPIRED", "Delegation grant is exhausted", {
          grantId: item.grantId
        });
      }
    }
    for (const item of chain) {
      if (item.validity.remainingUses !== null) item.validity.remainingUses -= 1;
    }
  }

  revokeGrant(grantId: string): number {
    let count = 0;
    const visit = (id: string): void => {
      const grant = this.grants.get(id);
      if (!grant || grant.revoked) return;
      grant.revoked = true;
      count += 1;
      for (const child of this.grants.values()) {
        if (child.parentGrantId === id && !child.revoked) visit(child.grantId);
      }
    };
    visit(grantId);
    return count;
  }

  getGrant(grantId: string): DelegationGrant | undefined {
    const grant = this.grants.get(grantId);
    return grant ? structuredClone(grant) : undefined;
  }

  assertProviderDelegationMode(
    manifest: Manifest,
    tool: ToolDefinition,
    hasDelegationHandle: boolean
  ): void {
    const mode = tool.delegationMode ?? "forbidden";
    if (mode === "forbidden" && hasDelegationHandle) {
      throw new CoreError("DELEGATION_NOT_DECLARED", "Tool does not accept user delegation", {
        toolId: tool.id
      });
    }
    if (mode === "required" && !hasDelegationHandle) {
      throw new CoreError("DELEGATION_REQUIRED", "Tool requires user delegation", {
        toolId: tool.id
      });
    }
    if (mode !== "forbidden") {
      const accepted = (manifest.acceptsDelegations ?? []).some(
        (request) => request.action === tool.permission
      );
      if (!accepted) {
        throw new CoreError(
          "DELEGATION_NOT_DECLARED",
          "Provider manifest does not accept the tool permission as delegation",
          { toolId: tool.id, permission: tool.permission }
        );
      }
    }
  }
}
