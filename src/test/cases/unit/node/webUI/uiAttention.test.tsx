import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { SessionPageDTO, SessionReopenReportsDTO } from "../../../../../server";
import { qk } from "../../../../../webUI/data/queryKeys";
import { SessionExecutionControl } from "../../../../../webUI/sessions/sessionExecutionControl";
import { heldQueue, killAction, sessionPage, sessionPageWithStopActions, step, stopAction } from "../../../../support/fixtures/webUI/sessionStopFixtures";

// The report package owns the entry's copy and compact rendering. Keep this
// shell test focused on where an entry with a given open count is placed.
vi.mock("../../../../../webUI/sessions/reopenReport", async importOriginal => {
 const actual = await importOriginal<typeof import("../../../../../webUI/sessions/reopenReport")>();
 return { ...actual, ReopenReportEntryView: ({ reports }: Parameters<typeof actual.ReopenReportEntryView>[0]) => reports.length
  ? <button type="button" data-reopen-entry={actual.openReopenItemCount(reports)} /> : null };
});

const report: SessionReopenReportsDTO["reports"][number] = {
 report_id: 1, ended_epoch_id: "ended", opened_epoch_id: "opened", reopened_at: "2030-01-01T00:00:00Z", generated_at: "2030-01-01T00:00:00Z", exit_kind: "lost", resolved: false, copy_text: "Frozen text",
 sections: [{ conversation_id: "conversation_captain", actor: { actor_id: "actor_captain", actor_kind: "captain", teammate_id: null, owner_discriminator: null }, items: [{ kind: "interrupted_turn", object_id: "turn_1", object_ids: { turn_id: "turn_1" }, boundary_ref: { epoch_id: "ended", event_seq: 3 }, initiator: { actor_id: "actor_captain", source_ref: { turn_id: "turn_1", tool_invocation_id: null, input_item_id: null, command_id: null }, first_line: "Continue the task", truncated: false }, boundary_kind: "model", at_generation: { boundary_kind: "model", runtime_fact: "interrupted", external_outcome: "unknown", unknown_reason: "host_lost_process" }, current: { state: "open", code: "resume_pending", evidence_refs: [] }, actions: [] }] }],
};
function shell(session: SessionPageDTO | undefined, reports: typeof report[] = []) {
 const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
 client.setQueryData(qk.reopenReports("session_x"), { status: "ok", session_id: "session_x", reports });
 if (session) client.setQueryData(qk.session("session_x"), session);
 try { return renderToStaticMarkup(<QueryClientProvider client={client}><SessionExecutionControl sessionId="session_x" session={session} onOpenReopenReport={() => undefined} /></QueryClientProvider>); }
 finally { client.clear(); }
}

describe("Session needs attention: distinct counts, zero rows absent", () => {
 it.each(Array.from({ length: 8 }, (_, flags) => flags))("renders only the nonzero rows (flags %i)", flags => {
  const reopen = Boolean(flags & 1), held = Boolean(flags & 2), notices = Boolean(flags & 4);
  const page = sessionPageWithStopActions([stopAction({ held_queues: held ? [heldQueue("conversation:a"), heldQueue("session:flow")] : [] })]);
  page.notices_awaiting_next_message = { total: notices ? 3 : 0, conversations: notices ? { conversation_a: 3 } : {} };
  const html = shell(page, reopen ? [report] : []);
  expect(html.includes('aria-label="Needs attention"')).toBe(flags !== 0);
  const entry = '<button type="button" data-reopen-entry="1"></button>';
  expect(html.includes(entry)).toBe(reopen);
  if (reopen) {
   expect(html).toContain(`<h3>Needs attention</h3>${entry}`);
   if (held) expect(html.indexOf(entry)).toBeLessThan(html.indexOf('aria-label="Held queues"'));
   if (notices) expect(html.indexOf(entry)).toBeLessThan(html.indexOf("3 results waiting"));
  }
  if (held && notices) expect(html.indexOf('aria-label="Held queues"')).toBeLessThan(html.indexOf("3 results waiting"));
  expect(html.includes("2 queues on hold")).toBe(held);
  expect(html.includes("3 results waiting")).toBe(notices);
  expect(html).not.toContain("6 items");
 });
 it("keeps resolved/informational reports accessible without a zero attention card", () => {
  const informational = structuredClone(report);informational.sections[0]!.items[0]!.current.state = "informational";
  const html = shell(sessionPage(), [informational]);expect(html).not.toContain('aria-label="Needs attention"');expect(html).toContain('data-reopen-entry="0"');
 });
 it("keeps an informational report entry outside attention for other pending work", () => {
  const informational = structuredClone(report);informational.sections[0]!.items[0]!.current.state = "informational";
  const page = sessionPageWithStopActions([stopAction({ held_queues: [heldQueue("conversation:a")] })]);
  const html = shell(page, [informational]);
  const entry = '<button type="button" data-reopen-entry="0"></button>';
  expect(html).toContain(`</section></div>${entry}</section>`);
 });
 it("keeps unknown Session state visible", () => {expect(shell(undefined)).toContain("Session state unavailable");});
 it("keeps failed or unknown Kill cleanup separate from the compact counts", () => {
  const page = sessionPageWithStopActions([killAction({ phase: "completed_with_failures", resolution: { unresolved: 2, retryable: 1, needs_confirmation: 1 }, steps: [step("process:unknown", "unknown_after_restart"), step("process:failed", "failed")] })]);
  const html = shell(page);expect(html).toContain('data-kill-phase="failed"');expect(html).toContain("not known whether this command still runs");expect(html).toContain("Retry");expect(html).not.toContain('aria-label="Needs attention"');
  const mixed = shell({ ...page, notices_awaiting_next_message: { total: 2, conversations: { conversation_a: 2 } } });
  expect(mixed.indexOf('data-kill-phase="failed"')).toBeLessThan(mixed.indexOf('aria-label="Needs attention"'));
 });
});
