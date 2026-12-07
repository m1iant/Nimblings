import { ChevronDown } from "lucide-react";
import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ConversationItemDTO, ConversationPageDTO, ConversationTurnSummaryDTO } from "../../../server";
import { type ConversationReadScope, readClient } from "../../data/readClient";
import { PageActionsSlotContext, useEscapeLayer, usePanelWidth } from "../conversationHeader";
import { RelativeTime } from "../../components/relativeTime";

/** One input that opened a Turn or reached it on the way, as the Messages list shows it. */
export type ConversationInputEntry = {
	itemId: string;
	turnId: string;
	turnOrdinal: number;
	/** Who sent it: "You", the Graph node that ran the Turn, "Task from <who delegated>" or "Notice". */
	source: string;
	/** A message that started the Turn, guidance the person added while it ran, or the prompt a Guard sent back. */
	kind: "message" | "guidance" | "repair";
	preview: string;
	/** The whole text the filter searches; the preview is cut at 80 characters. */
	searchText?: string;
	createdAt: string;
	turnStatus: ConversationTurnSummaryDTO["status"];
};

/** Turns per read of the list: the read's maximum; each Turn brings only its inputs and one step. */
const INPUT_LIST_TURNS_PER_READ = 100;
/** Reads per batch: the list reads up to 10,000 Turns at once and offers the rest on request. */
const INPUT_LIST_MAX_READS = 100;
const PREVIEW_CHARS = 80;

/** The inputs of the Turns read, oldest first: each Turn's opening input, then guidance applied to it. */
export function conversationInputEntries(turns: readonly ConversationTurnSummaryDTO[], conversationId: string): ConversationInputEntry[] {
	const entries: ConversationInputEntry[] = [];
	for (const turn of [...turns].sort((a, b) => a.turn_ordinal - b.turn_ordinal)) {
		const base = { turnId: turn.turn_id, turnOrdinal: turn.turn_ordinal, turnStatus: turn.status };
		const input = turn.input_item;
		if (input && input.item_kind === "user_input") {
			// The person's own messages are accepted commands; a node's task and a delegated task are written by the runtime.
			const source = inputSource(turn, input).list;
			entries.push({ ...base, itemId: input.item_id, source, kind: "message", preview: inputPreview(input), searchText: inputSearchText(input), createdAt: input.created_at });
		} else if (input && input.item_kind === "system" && turn.repair_context) {
			// A Guard-repair Turn opens with the prompt the Guard sent back; the page shows it as a repair card.
			entries.push({ ...base, itemId: input.item_id, source: turn.repair_context.target_label, kind: "repair",
				preview: turn.repair_context.reason ? clip(turn.repair_context.reason) : inputPreview(input),
				searchText: `${turn.repair_context.reason ?? ""} ${inputSearchText(input)}`, createdAt: input.created_at });
		}
		const guidance = (turn.applied_inputs ?? [])
			.filter((item) => item.conversation_id === conversationId && item.steer?.status === "applied" && item.steer.target_turn_id === turn.turn_id)
			.sort((a, b) => a.item_ordinal - b.item_ordinal);
		for (const item of guidance) {
			entries.push({ ...base, itemId: item.item_id, source: "You", kind: "guidance", preview: inputPreview(item), searchText: inputSearchText(item), createdAt: item.created_at });
		}
	}
	return entries;
}

/**
 * Who wrote a Turn's opening input. Only an accepted command is the person; a node's task, a
 * delegated task and a runtime notice are written by the runtime even though the protocol role is
 * "user" (B1, B10). `list` names it in the Messages list, `margin` in the Notebook margin.
 */
export function inputSource(turn: Pick<ConversationTurnSummaryDTO, "node_ref" | "delegation">, input: Pick<ConversationItemDTO, "accepted_command_id" | "runtime_notice">): { list: string; margin: string } {
	if (input.accepted_command_id) return { list: "You", margin: "You" };
	if (input.runtime_notice) return { list: "Notice", margin: "Notice" };
	if (turn.node_ref) return { list: turn.node_ref.node_label, margin: "Task" };
	if (turn.delegation) return { list: `Task from ${turn.delegation.parent_label}`, margin: "Task" };
	return { list: "You", margin: "You" };
}

/** The whole text of an input, for the filter: the list shows 80 characters but finds words after them (B9). */
function inputSearchText(item: ConversationItemDTO): string {
	return item.body.kind === "text" ? item.body.text : item.body.kind === "json" ? item.body.preview : "";
}

function inputPreview(item: ConversationItemDTO): string {
	// Notice provenance comes from the DTO, never from text that a person can type.
	const notice = !item.accepted_command_id ? item.runtime_notice : undefined;
	if (notice) {
		switch (notice.kind) {
			case "flow_terminal": return clip(`FlowRun ${notice.status}`);
			case "session_stop_summary": return notice.title;
			case "agent_spawn_result": return "Agent result available";
			case "runtime_notice": {
				const count = notice.commands.length + notice.reminders.length + (notice.agents?.length ?? 0);
				if (count > 1) return `Background updates (${count})`;
				if (notice.commands.length) return "Command result available";
				if (notice.reminders.length) return clip(`Alarm: ${notice.reminders[0]!.note}`);
				if (notice.agents?.length) return "Agent result available";
				return "Notice";
			}
			default: return "Notice";
		}
	}
	const text = item.body.kind === "text" ? item.body.text : item.body.kind === "json" ? item.body.preview : "";
	const line = clip(text);
	if (line) return line;
	return item.artifact_refs.length ? "Image" : "(empty)";
}

function clip(text: string): string {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length > PREVIEW_CHARS ? `${line.slice(0, PREVIEW_CHARS)}…` : line;
}

/** Reads the Conversation's Turns newest first, a hundred at a time with one step each, from `before` back. */
async function readConversationInputTurns(sessionId: string, conversationId: string, scope: ConversationReadScope | undefined, from?: number): Promise<{ turns: ConversationTurnSummaryDTO[]; nextBefore?: number }> {
	const turns: ConversationTurnSummaryDTO[] = [];
	let before = from;
	for (let read = 0; read < INPUT_LIST_MAX_READS; read += 1) {
		const page = await readClient.conversation(sessionId, conversationId, scope, {
			turnLimit: INPUT_LIST_TURNS_PER_READ, itemLimit: 1, actualTurns: true, ...(before !== undefined ? { beforeTurnOrdinal: before } : {}),
		});
		if (page.status !== "ok") throw new Error("Could not read this conversation's messages.");
		turns.push(...(page as ConversationPageDTO).recent_turns);
		if (!page.has_older_turns || page.next_before_turn_ordinal === undefined) return { turns };
		before = page.next_before_turn_ordinal;
	}
	return { turns, nextBefore: before };
}


/**
 * The top bar's Messages button: every input of this Conversation, oldest first; choosing one
 * scrolls the conversation to it, reading earlier history first when it is not loaded yet.
 */
export function ConversationInputsNavigator(props: {
	sessionId: string;
	conversationId: string;
	scope?: ConversationReadScope;
	onJump: (entry: ConversationInputEntry) => void;
}) {
	const slot = useContext(PageActionsSlotContext);
	const [open, setOpen] = useState(false);
	const [filter, setFilter] = useState("");
	const [state, setState] = useState<{ status: "loading" } | { status: "error"; message: string } | { status: "ok"; turns: ConversationTurnSummaryDTO[]; nextBefore?: number }>({ status: "loading" });
	const [earlierLoading, setEarlierLoading] = useState(false);
	// Each opening reads the list afresh; a "Load earlier" read from an older opening is dropped.
	const generationRef = useRef(0);
	const [attempt, setAttempt] = useState(0);
	const toggleRef = useRef<HTMLButtonElement>(null);
	const listRef = useRef<HTMLOListElement>(null);
	const { sessionId, conversationId, scope } = props;
	// biome-ignore lint/correctness/useExhaustiveDependencies: attempt rereads on Retry.
	useEffect(() => {
		if (!open) return;
		let current = true;
		generationRef.current += 1;
		setState({ status: "loading" });
		readConversationInputTurns(sessionId, conversationId, scope).then(
			(result) => { if (current) setState({ status: "ok", ...result }); },
			(error: unknown) => { if (current) setState({ status: "error", message: error instanceof Error ? error.message : "Could not read this conversation's messages." }); },
		);
		return () => { current = false; };
	}, [open, sessionId, conversationId, scope, attempt]);
	useEscapeLayer(open, () => {
		setOpen(false);
		toggleRef.current?.focus();
	});
	const panelWidth = usePanelWidth(toggleRef, open, 520);
	// The newest input is what the reader most often wants; the list opens scrolled to it.
	useEffect(() => {
		if (open && state.status === "ok" && listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight;
	}, [open, state.status]);
	const entries = useMemo(() => state.status === "ok" ? conversationInputEntries(state.turns, conversationId) : [], [state, conversationId]);
	const shown = useMemo(() => {
		const needle = filter.trim().toLowerCase();
		return needle ? entries.filter((entry) => `${entry.searchText ?? entry.preview} ${entry.source}`.toLowerCase().includes(needle)) : entries;
	}, [entries, filter]);
	const loadEarlier = () => {
		if (state.status !== "ok" || state.nextBefore === undefined || earlierLoading) return;
		const generation = generationRef.current;
		const from = state.nextBefore;
		setEarlierLoading(true);
		readConversationInputTurns(sessionId, conversationId, scope, from).then(
			(result) => setState((current) => generation === generationRef.current && current.status === "ok" && current.nextBefore === from
				? { status: "ok", turns: [...current.turns, ...result.turns], nextBefore: result.nextBefore } : current),
			() => undefined,
		).finally(() => setEarlierLoading(false));
	};
	const control = <div className="conversation-inputs-navigator" data-open={open ? "true" : "false"}>
		<button ref={toggleRef} type="button" className="text-button conversation-inputs-toggle" aria-expanded={open} aria-haspopup="dialog" onClick={() => setOpen((value) => !value)}>
			Messages <ChevronDown size={13} />
		</button>
		{open ? <div className="conversation-inputs-panel" role="dialog" aria-label="Messages in this conversation" style={panelWidth ? { width: panelWidth } : undefined}>
			<input type="search" className="conversation-inputs-filter" placeholder="Filter messages" aria-label="Filter messages" value={filter} onChange={(event) => setFilter(event.target.value)} />
			{/* The list runs oldest first, so earlier Turns are added above it. */}
			{state.status === "ok" && state.nextBefore !== undefined ? <button type="button" className="text-button conversation-inputs-earlier" disabled={earlierLoading} onClick={loadEarlier}>
				{earlierLoading ? "Loading earlier messages…" : "Load earlier messages"}
			</button> : null}
			{state.status === "loading" ? <p className="muted" role="status">Loading messages…</p>
				: state.status === "error" ? <p role="alert">{state.message} <button type="button" className="text-button" onClick={() => setAttempt((value) => value + 1)}>Retry</button></p>
				: shown.length === 0 ? <p className="muted">{entries.length ? "No message matches." : "No messages yet."}</p>
				: <ol ref={listRef} className="conversation-inputs-list">
					{shown.map((entry) => <li key={entry.itemId}>
						<button type="button" className="conversation-input-entry" data-item-id={entry.itemId} onClick={() => { setOpen(false); toggleRef.current?.focus(); props.onJump(entry); }}>
							{/* One line: who sent it (left out for the person's own messages), the opening words, how long ago. */}
							{entry.kind === "message" && entry.source === "You" ? null
								: <span className="conversation-input-entry-source">{entry.kind === "guidance" ? "Guidance" : entry.kind === "repair" ? `${entry.source} · repair` : entry.source}</span>}
							<span className="conversation-input-entry-text">{entry.preview}</span>
							<RelativeTime className="conversation-input-entry-time" value={entry.createdAt} />
						</button>
					</li>)}
				</ol>}
		</div> : null}
	</div>;
	return slot ? createPortal(control, slot) : control;
}
