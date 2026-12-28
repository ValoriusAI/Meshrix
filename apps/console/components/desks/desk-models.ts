import { consoleMessages } from "../../i18n/console-messages";

export function toolName(id: string, fallback: string, locale: Language): string {
  const copy = consoleMessages[locale].permissionDesk;
  switch (id) {
    case "meshrix.gateway.externalServices.publications.list":
      return copy.ownServices;
    case "meshrix.gateway.externalServices.publications.get":
      return copy.ownService;
    case "meshrix.gateway.artifacts.get":
      return copy.artifact;
    default:
      return fallback;
  }
}
export type Language = "en" | "zh-CN";
export type Item = { id: string; label: string };
export type Pair = { label: string; value: string };
export type Service = Item & {
  protocol: string;
  disabled: boolean;
  operations: { key: string; method: string; path: string; risk: string }[];
};
export type ServiceDraft = { label: string; url: string; protocol: "http" | "mcp" | "json-rpc" };
export type Space = Item & { description: string; accessible: string[] };
export type SpaceFile = { path: string; folder: boolean; size: number; text?: string };
export type Checkpoint = Item & { time: string; count: number };
export type Snapshot = { id: string; changes: { action: string; path: string }[] };
export type Station = Item & {
  state: string;
  seen: string;
  capabilities: (Item & {
    revision: number;
    allowed: boolean;
    field?: { key: string; label: string; options: string[] };
  })[];
  spaces: Item[];
};
export type Job = Item & {
  state: string;
  workspace?: string;
  created: number;
  updated: number;
  result: string;
  error: string;
  canCancel: boolean;
};
export type JobInput = { station: string; capability: string; workspace: string; json: string };
export type EventRow = { label: string; detail: string; time: string };
export type Activity = {
  key: string;
  name: string;
  tool: string;
  status: string;
  time: string;
  duration: number | null;
  origin: string;
  decision: string;
  error: string;
  facts: Pair[];
  events: EventRow[];
  kind: "review" | "call";
};
export function valueOf(event: Event) {
  const element = event.target;
  if (!(element instanceof HTMLSelectElement || element instanceof HTMLInputElement))
    throw Error("invalid_control");
  return element.value;
}
export function formatMoment(value: string | number | undefined, locale: Language) {
  if (!value) return "—";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "—";
  return date.toLocaleString(locale, {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}
export function displayResult(value: unknown) {
  if (value === undefined || value === null) return "";
  return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}
export function countLabels(keys: string[], names: Record<string, string>, states: string[]) {
  return keys.map((key) => ({
    key,
    label: names[key] || key,
    meta: String(key === "all" ? states.length : states.filter((s) => s === key).length),
  }));
}
export function statusKey(state: string) {
  switch (state) {
    case "success":
    case "succeeded":
    case "ok":
    case "completed":
    case "executed":
    case "executed_once":
      return "success";
    case "queued":
    case "retry_wait":
      return "queued";
    case "running":
    case "started":
    case "claimed":
    case "leased":
      return "running";
    case "pending":
    case "pending_approval":
    case "requires_approval":
    case "needsApproval":
    case "require_approval":
    case "waiting_permission":
      return "pending";
    case "expired":
    case "cancelled":
    case "canceled":
      return "cancelled";
    case "rejected":
      return "rejected";
    case "denied":
    case "deny":
    case "blocked":
      return "denied";
    case "approved":
      return "approved";
    case "failed":
    case "failure":
    case "execution_failed":
    case "error":
      return "failed";
    default:
      return "unknown";
  }
}
