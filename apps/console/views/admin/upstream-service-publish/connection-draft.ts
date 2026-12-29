import type { ServiceDraft } from "../../../components/desks/desk-models";
// One in-memory handoff. Do not put a URL or service configuration in the router.
let handoff: { id: string; data: ServiceDraft } | undefined;
export function startServiceDraft(data: ServiceDraft) {
  const id = crypto.randomUUID();
  handoff = { id, data };
  return id;
}
export function takeServiceDraft(id: string) {
  if (!handoff || handoff.id !== id) return;
  const { data } = handoff;
  handoff = undefined;
  return data;
}
