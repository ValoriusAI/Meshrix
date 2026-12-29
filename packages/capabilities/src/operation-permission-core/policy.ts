import { issuedToolCapabilities } from "./store-utils.ts";

function nowIso() : any {
  return new Date().toISOString();
}

function uniqueStrings(values: any = []) : any {
  return [...new Set<any>(values.map((value?: any) : any => String(value || "").trim()).filter(Boolean))];
}

function revisionNumber(value?: any) : any {
  const parsed: any = Number(value || 0);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function grantPolicyRevision(grant: any = null) : any {
  const metadata: any = grant?.metadata && typeof grant.metadata === "object" && !Array.isArray(grant.metadata)
    ? grant.metadata
    : {};
  return revisionNumber(grant?.policyRevision || grant?.policy_revision || metadata.policyRevision || metadata.policy_revision);
}

function grantPolicyState(currentRevision: Record<string, any> = {}, grant: any = null) : any {
  const current: any = revisionNumber(currentRevision?.revision);
  const grantRevision: any = grantPolicyRevision(grant);
  if (!current) {
    return "unversioned";
  }
  if (!grant) {
    return "no-grant";
  }
  if (!grantRevision) {
    return "stale";
  }
  return grantRevision >= current ? "fresh" : "stale";
}

type ApprovalSource = {
  metadata?: { approvalToolIds?: unknown };
  parentGrantId?: string;
  type?: string;
  enabled?: boolean;
  revokedAt?: string;
};

function requiresGrantApproval(grant: ApprovalSource | null, toolId: string): boolean {
  const ids = grant?.metadata?.approvalToolIds;
  return ids !== undefined && (!Array.isArray(ids) || ids.includes(toolId));
}

export function createToolPolicyEngine({
  registry,
  store,
  securityPermissions = null
}: Record<string, any>) : any {
  async function evaluateLocal({
    tool,
    grant = null,
    restriction = null,
    subject = null,
    credentialKind = "",
    profile = null,
    input = {},
    request = null,
    context = {},
    dryRun = false,
    traceId = "",
    toolExecutionId = ""
  }: Record<string, any> = {}, previewOnly = false) : Promise<any> {
    const evaluatedLayers: any = [
      "platform_default",
      "server_policy",
      grant ? "grant_policy" : restriction ? "credential_policy" : "",
      profile ? "agent_profile_policy" : "",
      "session_task_policy",
      "runtime_safety_policy"
    ].filter(Boolean);
    const baseDecision: any = (typeof securityPermissions?.evaluatePolicy === "function"
      ? await securityPermissions.evaluatePolicy({
          tool,
          grant,
          restriction,
          subject,
          credentialKind,
          profile,
          input,
          request,
          context: {
            ...context,
            requiredCapabilities: context.requiredCapabilities || [],
            toolExpected: true
          },
          dryRun,
          traceId,
          toolExecutionId,
          grantRequired: true
        })
      : null) || {
          effect: "deny",
          allowed: false,
          reasonCode: "authorization_provider_unavailable",
          redactedReason: "Security permissions provider is unavailable.",
          missingScopes: [],
          missingToolsets: [],
          evaluatedLayers: [],
          createdAt: nowIso()
        };
    // Additional grant restrictions cannot replace a denial or a stronger
    // multi-layer review. Delegated calls also carry their parent's review.
    let authorizationDecision = baseDecision;
    if (grant && tool && ["allow", "require_confirmation", "dry_run_only"].includes(baseDecision.effect)) {
      const delegated = grant.type === "delegated-mcp-child";
      const parent: ApprovalSource | null = delegated && grant.parentGrantId
        ? await store?.getRawGrant?.(grant.parentGrantId) : null;
      if (delegated && (!parent || parent.enabled === false || parent.revokedAt)) {
        authorizationDecision = { ...baseDecision, effect: "deny", allowed: false,
          reasonCode: "delegated_parent_unavailable", redactedReason: "The parent grant is unavailable." };
      } else if (requiresGrantApproval(grant, tool.id) || requiresGrantApproval(parent, tool.id)) {
        authorizationDecision = {
          ...baseDecision, effect: "require_approval", allowed: false,
          reasonCode: "tool_review_required", redactedReason: "This grant requires approval for the tool.",
          requiredApproval: baseDecision.requiredApproval || { reasonCode: "tool_review_required" }
        };
      }
    }
    const governancePolicyRevision: any = securityPermissions?.getGovernancePolicyRevision?.() ||
      authorizationDecision.effectivePolicySnapshot?.policyRevision ||
      null;
    const decision: Record<string, any> = {
      ...authorizationDecision,
      decisionId: `policy_${cryptoRandomSuffix()}`,
      toolExecutionId,
      traceId,
      toolId: tool?.id || "",
      grantId: grant?.id || "",
      credentialId: restriction?.credentialId || "",
      credentialKind: credentialKind || restriction?.credentialKind || "",
      credentialPolicyFingerprint: restriction?.policyFingerprint || "",
      missingScopes: uniqueStrings(authorizationDecision.missingScopes || []),
      missingToolsets: authorizationDecision.effect === "deny"
        ? uniqueStrings(authorizationDecision.missingToolsets || [])
        : [],
      governancePolicyRevision,
      grantPolicyRevision: grantPolicyRevision(grant),
      grantPolicyState: grantPolicyState(governancePolicyRevision, grant),
      evaluatedLayers: uniqueStrings([...(authorizationDecision.evaluatedLayers || []), ...evaluatedLayers]),
      createdAt: authorizationDecision.createdAt || nowIso()
    };

    if (store && !previewOnly) {
      if (typeof store.appendPolicyDecisionAnchored === "function") {
        await store.appendPolicyDecisionAnchored(decision);
      } else {
        await store.appendPolicyDecision(decision);
      }
    }
    return decision;
  }

  async function evaluate(input: Record<string, any> = {}) : Promise<any> {
    return evaluateLocal(input);
  }

  async function preview(input: Record<string, any> = {}) : Promise<any> {
    const tool: any = registry.getTool(input.toolId);
    const grant: any = input.grantId ? await store.getRawGrant(input.grantId) : input.grant || null;
    const profile: any = input.profileId
      ? registry.listProfiles().find((item?: any) : any => item.id === input.profileId)
      : input.profile || null;
    // A draft is scoped to the requested tool and only to this preview.
    // Resolve the real grant first so its capabilities and other constraints
    // never come from the console's (redacted) view of the grant.
    const draft = input.grantId && input.dryRun === true ? input.grant?.toolRule : undefined;
    const amend = (ids: unknown, enabled: boolean) => [
      ...(Array.isArray(ids) ? ids.filter((id: unknown) => id !== input.toolId) : []),
      ...(enabled ? [input.toolId] : [])
    ];
    const projected = grant && ["inherit", "deny", "ask"].includes(draft) ? {
      ...grant, toolDeny: amend(grant.toolDeny, draft === "deny"),
      metadata: { ...grant.metadata, approvalToolIds: amend(grant.metadata?.approvalToolIds, draft === "ask") }
    } : grant;
    const previewGrant = input.grantId && projected?.metadata?.capabilitySetHash
      ? { ...projected, capabilities: issuedToolCapabilities(grant, registry) }
      : projected;
    return evaluateLocal({
      tool,
      grant: previewGrant,
      profile,
      input: input.input || {},
      context: input.context || {},
      dryRun: input.dryRun === true
    }, true);
  }

  return {
    evaluate,
    preview
  };
}

function cryptoRandomSuffix() : any {
  return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}
