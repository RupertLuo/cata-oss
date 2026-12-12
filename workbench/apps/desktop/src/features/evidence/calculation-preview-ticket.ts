import type { EvidenceReference } from "./evidence-reference";

export interface CalculationPreviewTicket {
  id: string;
  threadId: string;
  reference: EvidenceReference;
}
const tickets = new Map<
  string,
  { path: string; ticket: CalculationPreviewTicket }
>();
const marker = "#cata-calculation=";

/** Session-local bridge for the existing file-preview callback. Model links cannot mint a ticket. */
export function createCalculationPreviewTicket(
  reference: EvidenceReference,
  threadId: string,
  path: string,
): string {
  const identity = JSON.stringify(reference);
  for (const [id, entry] of tickets) {
    if (
      entry.path === path &&
      entry.ticket.threadId === threadId &&
      JSON.stringify(entry.ticket.reference) === identity
    ) {
      tickets.delete(id);
      tickets.set(id, entry);
      return `${path}${marker}${id}`;
    }
  }
  const id = crypto.randomUUID();
  tickets.set(id, { path, ticket: { id, reference, threadId } });
  while (tickets.size > 32) tickets.delete(tickets.keys().next().value!);
  return `${path}${marker}${id}`;
}
export function calculationPreviewTicketFromLink(link: string) {
  const offset = link.lastIndexOf(marker);
  if (offset < 0) return null;
  const entry = tickets.get(link.slice(offset + marker.length));
  return entry && entry.path === link.slice(0, offset) ? entry : null;
}
