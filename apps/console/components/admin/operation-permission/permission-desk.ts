import type {
  OperationPermissionGrant,
  OperationPermissionProfile,
  OperationPermissionTool,
  OperationPermissionToolset,
} from "../../../lib/operation-permission-client";

export type Rule = "inherit" | "ask" | "deny";
export type Mode = "allow" | "ask" | "deny";
export type Decision = { mode: Mode | "confirm"; code: string; effect: string };
export type Row = {
  id: string;
  name: string;
  service: string;
  scopes: string[];
  set: string;
  fixed: boolean;
  lock?: "unavailable" | "notListed" | "profile" | "outOfScope" | "delegated";
  rule: Rule;
};
export type Subject = {
  id: string;
  name: string;
  subtitle: string;
  grantName: string;
  revision: string;
  scopes: string[];
  sets: string[];
  items: Row[];
};
export type Review = {
  id: string;
  title: string;
  description: string;
  status: string;
  pending: boolean;
  layered: boolean;
  facts: { label: string; value: string; protected?: boolean }[];
  subjectId?: string;
  toolId?: string;
};
export type Edit = { id: string; rule: Rule };
export type DeskAdapter = {
  verify: (agent: Subject, tool: Row, rule: Rule) => Promise<Decision>;
  save: (agent: Subject, edits: Edit[]) => Promise<void>;
  resolve: (review: Review, approve: boolean) => Promise<boolean>;
  request?: (agent: Subject, tool: Row) => void;
};
export function modeOf(t: Row, rule: Rule): Mode {
  if (t.lock || rule === "deny") return "deny";
  return t.fixed || rule === "ask" ? "ask" : "allow";
}
export function sourceOf(t: Row, rule: Rule) {
  return t.lock ?? (rule !== "inherit" ? "custom" : t.fixed ? "mandatory" : "inherited");
}
export function explain(d: Decision) {
  switch (d.code) {
    case "tool_review_required":
      return "reasonAsk";
    case "approval_receipt_required":
      return "reasonRequired";
    case "tool_denied":
      return "reasonDeny";
    case "missing_toolsets":
    case "missing_scopes":
      return "reasonScope";
    default:
      return d.mode === "allow" ? "reasonAllow" : d.mode === "ask" ? "reasonReview" : "reasonPolicy";
  }
}
export function readDecision(value: unknown): Decision {
  if (!value || typeof value !== "object" || !("decision" in value)) throw Error("invalid_decision");
  const data = value.decision;
  if (!data || typeof data !== "object" || !("effect" in data)) throw Error("invalid_decision");
  const code = "reasonCode" in data && typeof data.reasonCode === "string" ? data.reasonCode : "";
  const effect = data.effect;
  switch (effect) {
    case "allow":
    case "dry_run_only":
      return { mode: "allow", effect, code };
    case "require_approval":
    case "needsApproval":
      return { mode: "ask", effect, code };
    case "require_confirmation":
      return { mode: "confirm", effect, code };
    case "deny":
      return { mode: "deny", effect, code };
    default:
      throw Error("unknown_decision");
  }
}
function stringField(value: unknown) {
  return typeof value === "string" ? value : "";
}
function approvals(grant: OperationPermissionGrant) {
  const ids = grant.metadata?.approvalToolIds;
  if (ids === undefined) return [];
  if (
    !Array.isArray(ids) ||
    !ids.every((id: unknown): id is string => typeof id === "string" && !!id.trim())
  ) {
    throw Error("invalid_approval_rules");
  }
  return ids;
}
export function profileOf(grant: OperationPermissionGrant, profiles: OperationPermissionProfile[]) {
  const id = stringField(grant.metadata?.agentProfileId) || stringField(grant.metadata?.profileId);
  return profiles.find((profile) => profile.id === id);
}
export function projectSubject(
  grant: OperationPermissionGrant,
  tools: OperationPermissionTool[],
  sets: OperationPermissionToolset[],
  profiles: OperationPermissionProfile[]
): Subject {
  const profile = profileOf(grant, profiles);
  const reviewIds = new Set(approvals(grant));
  const denied = new Set(grant.toolDeny);
  const granted = new Set(grant.toolsets);
  const scopes = new Set(grant.scopes);
  const setLabels = new Map(sets.map((s) => [s.id, s.label || s.id]));
  const items: Row[] = [];
  for (const tool of tools) {
    const membership = tool.toolsets.find((id) => granted.has(id));
    const allowed = grant.toolAllow?.includes(tool.id);
    const explicit = allowed || denied.has(tool.id) || reviewIds.has(tool.id);
    if (tool.status !== "active" && !explicit) continue;
    const matchingScope = tool.requiredScopes.every((scope) => scopes.has(scope));
    if (!membership && !explicit && (granted.size || !matchingScope)) continue;
    let lock: Row["lock"];
    if (grant.type === "delegated-mcp-child") lock = "delegated";
    else if (tool.status !== "active") lock = "unavailable";
    else if (grant.toolAllow?.length && !allowed) lock = "notListed";
    else if (
      profile?.toolDeny?.includes(tool.id) ||
      (profile?.toolAllow?.length && !profile.toolAllow.includes(tool.id))
    )
      lock = "profile";
    else if (!matchingScope || (granted.size && !membership)) lock = "outOfScope";
    items.push({
      id: tool.id,
      name: tool.label || tool.id,
      service: tool.serviceId || tool.source || tool.owner,
      scopes: tool.requiredScopes,
      set: setLabels.get(membership || "") || membership || "",
      fixed: tool.requiresApproval || tool.destructive || tool.risk === "destructive",
      lock,
      rule: denied.has(tool.id) ? "deny" : reviewIds.has(tool.id) ? "ask" : "inherit",
    });
  }
  items.sort((a, b) => Number(!!a.lock) - Number(!!b.lock));
  return {
    id: grant.id,
    name: profile?.label || stringField(grant.metadata?.agentId) || grant.label,
    subtitle: profile?.agentType || "",
    grantName: grant.label,
    revision: grant.updatedAt,
    scopes: grant.scopes,
    sets: [...granted].map((id) => setLabels.get(id) || id),
    items,
  };
}
// Persist only the two restriction lists. Never synthesize an allowlist,
// reissue a grant or copy redacted credential data back into the store.
export function patchFor(grant: OperationPermissionGrant, subject: Subject, edits: Edit[]) {
  if (grant.id !== subject.id || grant.updatedAt !== subject.revision || !grant.enabled || grant.revokedAt)
    throw Error("grant_changed");
  const deny = new Set(grant.toolDeny),
    ask = new Set(approvals(grant));
  for (const { id, rule } of edits) {
    const row = subject.items.find((item) => item.id === id);
    if (!row || row.lock) throw Error("invalid_edit");
    if (rule === "deny") deny.add(id);
    else deny.delete(id);
    if (rule === "ask") ask.add(id);
    else ask.delete(id);
  }
  return {
    toolDeny: [...deny],
    metadata: { approvalToolIds: [...ask], permissionBaseVersion: subject.revision },
  };
}
