import type { ConversationPageDTO, QueuePageDTO } from "../../../../server";
import type { SessionReopenReport } from "../../../../storage";
import type { AppServerRequest } from "./runtime";
import type { ReportPendingState, QueuedGuide } from "./batch3ActionRequest";
import { PUBLIC_READ_POLL_INTERVAL_MS, runWithinActionDeadline, type ActionDeadline } from "./waitObserver";

/** The enqueue receipt identifies the row; the public queue supplies its current Guide boundary. */
export async function resolveQueuedGuide(input: {
	session_id: string; conversation_id: string; turn_id: string; isCaptain: boolean;
	receipt: unknown; deadline: ActionDeadline;
	read(request: AppServerRequest & { method: "GET" }): Promise<unknown>;
}): Promise<QueuedGuide> {
	const receipt = input.receipt as { status?: string; command_id?: string; item_id?: string } | null;
	const identity = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
	if (!receipt || !["accepted", "completed", ...(input.isCaptain ? [] : ["queued"])].includes(receipt.status ?? "") ||
		(receipt.command_id !== undefined && !identity(receipt.command_id)) ||
		(receipt.item_id !== undefined && !identity(receipt.item_id)) ||
		(input.isCaptain ? !identity(receipt.command_id) : !identity(receipt.command_id) && !identity(receipt.item_id)))
		throw new Error("Guide requires a successful enqueue receipt with its real Command or Teammate InputItem identity.");

	const scope = `conversation:${input.conversation_id}`;
	const base = `/sessions/${encodeURIComponent(input.session_id)}/queue?queue_scope=${encodeURIComponent(scope)}&limit=30`;
	for (;;) {
		let cursor: string | undefined, snapshot: number | undefined;
		const cursors = new Set<string>(), matches: QueuePageDTO["items"] = [];
		do {
			const page = await runWithinActionDeadline(input.deadline, signal => input.read({
				method: "GET", path: base + (cursor === undefined ? "" : `&cursor=${encodeURIComponent(cursor)}`), signal,
			})) as QueuePageDTO;
			if (page?.status !== "ok" || page.kind !== "queue" || page.session_id !== input.session_id || page.queue_scope !== scope ||
				!Number.isSafeInteger(page.snapshot_event_seq) || page.snapshot_event_seq < 0 || !Array.isArray(page.items) ||
				typeof page.page?.has_more !== "boolean") throw new Error("Guide queue read does not match its resolved owner and snapshot.");
			if (snapshot !== undefined && snapshot !== page.snapshot_event_seq) throw new Error("Guide queue snapshot changed during pagination.");
			snapshot = page.snapshot_event_seq;
			const target = page.guide_target;
			if (!target?.available || target.kind !== (input.isCaptain ? "captain" : "agent") ||
				target.conversation_id !== input.conversation_id || target.expected_turn_id !== input.turn_id)
				throw new Error("Guide queue no longer targets its original active Conversation Turn.");
			for (const row of page.items.filter(row => row.command_id === receipt.command_id || !input.isCaptain && row.kind === "input" && row.input_item_id === receipt.item_id)) {
				if (row.kind !== "input" || row.conversation_id !== input.conversation_id || !identity(row.input_item_id) || !identity(row.command_id) ||
					receipt.command_id !== undefined && receipt.command_id !== row.command_id ||
					receipt.item_id !== undefined && receipt.item_id !== row.input_item_id)
					throw new Error("Guide enqueue receipt and public queue InputItem disagree.");
				const capabilities = row.capabilities ?? page.capabilities;
				if (capabilities && !capabilities.actions.guide.available) throw new Error("Guide is unavailable for the exact queued input.");
				matches.push(row);
			}
			if (matches.length > 1) throw new Error("Guide enqueue Command has ambiguous queue rows.");
			cursor = page.page.has_more ? page.page.next_cursor : undefined;
			if (page.page.has_more && (!cursor || cursors.has(cursor))) throw new Error("Guide queue pagination has no unique next cursor.");
			if (cursor) cursors.add(cursor);
		} while (cursor !== undefined);
		const row = matches[0];
		if (row?.kind === "input") return { queue_scope: scope, target_command_id: row.command_id,
			expected_input_item_id: row.input_item_id, expected_snapshot_event_seq: snapshot!, expected_turn_id: input.turn_id };
		await runWithinActionDeadline(input.deadline, () => new Promise(resolve => setTimeout(resolve, PUBLIC_READ_POLL_INTERVAL_MS)));
	}
}

/** Report history selects the authored source; only the current Conversation supplies pending. */
export async function resolveReportSendState(input: {
	session_id: string; conversation_id: string; source_turn_id: string;
	reports: readonly SessionReopenReport[]; pending_captain?: ReportPendingState["choice"];
	read(request: AppServerRequest & { method: "GET" }): Promise<unknown>;
}): Promise<{ report_id: number; pending?: ReportPendingState }> {
	const reports = input.reports.filter(report => report.sections.some(section => section.items.some(item =>
		item.object_ids.turn_id === input.source_turn_id || item.initiator.source_ref.turn_id === input.source_turn_id)));
	if (reports.length !== 1) throw new Error("Turn source must identify exactly one reopen report; ambiguous history is not selected implicitly.");
	const page = await input.read({ method: "GET", path: `/sessions/${encodeURIComponent(input.session_id)}/conversations/${encodeURIComponent(input.conversation_id)}` }) as ConversationPageDTO;
	if (page.status !== "ok" || page.kind !== "conversation" || page.session_id !== input.session_id || page.conversation_id !== input.conversation_id) throw new Error("Pending Captain Conversation read does not match its resolved owner.");
	const pending = page.pending_resume;
	if (!pending) {
		if (input.pending_captain !== undefined) throw new Error("Pending Captain choice has no current Conversation boundary.");
		return { report_id: reports[0]!.report_id };
	}
	if (input.pending_captain === undefined) throw new Error("Pending Captain needs an explicit current Resume choice.");
	const boundaries = input.reports.flatMap(report => report.sections.filter(section =>
		section.actor.actor_kind === "captain" && section.conversation_id === input.conversation_id).flatMap(section => section.items))
		.filter(item => item.kind === "interrupted_turn" && item.current.state === "open" &&
			item.object_ids.turn_id === pending.source_turn_id && item.boundary_ref.event_seq === pending.retryable_event_seq &&
			(pending.epoch_id === undefined || item.boundary_ref.epoch_id === pending.epoch_id));
	if (boundaries.length !== 1) throw new Error("Pending Captain boundary is missing, ambiguous or stale in report history.");
	return { report_id: reports[0]!.report_id, pending: {
		turn_id: pending.source_turn_id, retryable_event_seq: pending.retryable_event_seq, choice: input.pending_captain,
	} };
}
