/**
 * How a Stop or Kill summary carries each result, read in order: the part of the async invariant check (async-invariant-check.ts)
 * that reads the summary Item as the product writes it today. Moved here as it is; it reads only through the narrow fact reader
 * below, which the check's own reader satisfies. Not exported from src/storage/index.ts.
 */

/** What reading a summary needs from the store: read-only queries and the event history. */
export type SummaryFacts = {
	all<T>(sql: string, ...params: unknown[]): T[];
	get<T>(sql: string, ...params: unknown[]): T | undefined;
	item(itemId: string): { producer_turn_id: string | null } | undefined;
	subjectEvents(kind: string, id: string): Array<{ event_type: string; payload_json: string | null }>;
	turnTerminal(turnId: string): { payload_json: string | null } | undefined;
	itemCountsAt(itemId: string, at: number): boolean | null;
};

/** What reading a summary needs from a Stop or Kill action. */
export type SummaryAction = {
	kind: "stop" | "kill";
	scope: { turn_ids: string[]; flow_run_ids: string[]; process_refs: string[] };
	stopped_turn_ids: string[];
	/** The Turns the action ended with their role and Conversation, as its scope lists them. */
	stopped_turns: Array<{ turn_id: string; role: string; conversation_id: string }>;
	folded: Array<{ command_id: string; kind: string; source_id: string; conversation_id: string }>;
	/** The queue scopes the action held, in its scope's order. */
	held_queue_scopes: string[];
};

export function parse(json: string | null): Record<string, unknown> {
	if (!json) return {};
	try {
		const value = JSON.parse(json) as unknown;
		return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
	} catch {
		return {};
	}
}

export function nested(value: Record<string, unknown>, key: string): Record<string, unknown> {
	const inner = value[key];
	return inner && typeof inner === "object" && !Array.isArray(inner) ? inner as Record<string, unknown> : {};
}

/** The Turns an Item reached the model through: the Turn that produced it, and the Turns it started as their input. */
export function carrierTurns(facts: SummaryFacts, itemId: string): string[] {
	const item = facts.item(itemId);
	if (!item) return [];
	const turns = facts.all<{ turn_id: string }>("SELECT turn_id FROM turns WHERE input_item_id=?", itemId).map((row) => row.turn_id);
	return item.producer_turn_id ? [item.producer_turn_id, ...turns] : turns;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Whether a Stop or Kill summary carries each result in full: read in order from the start of the summary Item, never by searching.
// ---------------------------------------------------------------------------------------------------------------------------------

/*
 * A notice or a result may hold any line, a heading of another entry or another result's text included, so the summary is never
 * searched. Everything the Item must hold is worked out from trusted facts first: the actions it reports (its own
 * `stop_action_ids`), each action's scope, the background rounds it must list for this Conversation (which ones, in which of the
 * two lists, in which order, the first 20 and how many more), each round's line and result, the folded commands and their texts,
 * and where each text is cut (one total per Item, used by each action's results, then its folded notices). A cursor then walks
 * the text and every next line must equal the expected one exactly. Where it does not, reading stops, and every result of that
 * action not yet placed is undecidable (summary_unreadable): a summary the product wrote differently from what the facts require
 * (a round in the wrong list, a wrong count or length) is never taken as carried.
 *
 * For whoever changes the Stop or Kill summary: this reads the summary as it is written today, line by line
 * (session-stop-fact-owner.ts, session-stop-background-turns.ts). A change to its wording, structure, order or limits must
 * change this in the same change, or legal summaries will read as summary_unreadable.
 */

const SUMMARY_END = "This is what happened after you were stopped. It is a report, not a new instruction.";
const STOPPED_HEADING = "Background agents you started that this ended (nothing more will come from them, and no notice for them will follow):";
const UNREAD_HEADING = "Background agents you started whose result you had not finished reading when this ended your Turn (the result will not be sent again; it follows):";
const FOLDED_HEADING = "Notices that were queued and had not started were cancelled and will not be sent again; what each one said follows, as it would have been delivered:";
const FOLDED_KIND_LABEL: Record<string, string> = {
	runtime_notice: "background command or reminder notice",
	agent_spawn_result: "background agent result",
	flow_terminal: "Flow end",
};
/**
 * The lines compared by their start only: what they say depends on when the summary was written (a later confirmation), or they carry
 * only numbers. The Turn, Flow and command lines are compared whole (`ExpectedHead`).
 */
const SIMPLE_LINES = [
	"Flows that could have been recovered", "Reminders removed: ", "Still running, because a Stop leaves them alone: ",
];
const CLEANUP_RUNNING = " (the cleanup was still running when this was written)";
const NOT_CONFIRMED = "Not confirmed stopped: ";
/** The line after the first: a receiver's section tells its own part of the action only. */
const SCOPE_LINE = "This report covers your conversation only.";

/** The ids an expected Turn, Flow or command line lists, in order. */
function expectedIds(line: IncompleteLine["line"], expected: string): string[] {
	const listed = line === "turns" ? (expected.includes("): ") ? expected.slice(expected.indexOf("): ") + 3, -1) : "")
		: line === "flows" ? expected.slice("Flows cancelled: ".length, -1)
			: expected.startsWith("Background commands stopped: ") ? expected.slice("Background commands stopped: ".length) : "";
	return listed === "" ? [] : listed.split(", ");
}

const QUEUES_HELD = "Queues held until the person releases them: ";
const SESSION_PAUSED = "The Session was paused and stays paused.";
const CUT = "… [cut]";
/** The summary's limits: one total of carried text per Item, the most of one folded notice, of one result, of listed rounds. */
const SUMMARY_TOTAL = 24_000;
const FOLDED_TEXT_MAX = 8_000;
const RESULT_TEXT_MAX = 2_000;
const LISTED_ROUNDS_MAX = 20;
const TASK_LINE_MAX = 300;

export type Carried = "full" | "cut" | "left_out";
export type ExpectedFold = { command_id: string; label: string; body: string };
/** One background round as the summary must list it: its exact line, and for an unread one its status line and result. */
export type ExpectedRound = { agent_spawn_id: string; line: string; status_line: string; child_turn_id: string; child_actor_id: string; result: { kind: "Result" | "Error"; text: string } | undefined };
/**
 * The whole lines a receiver's section must start with, fixed when the action was applied: its own ended Turns, the Flows (Captain only)
 * and, for a Kill, its own stopped commands (`processes` is the line without its ending: "." or the cleanup-still-running remark).
 */
export type ExpectedHead = {
	turns: string; flows: string | undefined; processes: string | undefined; own_processes: string[];
	/** The held-queues line: this receiver's own Conversation queue, and for Captain the Run queue; undefined when it holds none of them. */
	queues: string | undefined; own_queues: string[];
};
/** What of the same action belongs to other receivers: listing any of it in this receiver's section is a violation. */
export type ExpectedForeign = {
	turns: Set<string>; flows: Set<string>; processes: Set<string>; folds: ExpectedFold[]; queues: Set<string>;
	/** Whose a command is by the facts (the Conversation of the Turn that started it), for an id outside this action's own list. */
	processOwner: (processRef: string) => string | undefined;
	receiver: string;
};
export type ExpectedSection = { stopped: ExpectedRound[]; unread: ExpectedRound[]; folds: ExpectedFold[]; head: ExpectedHead; foreign: ExpectedForeign };
/** A receiver's own Turn, Flow or command line that does not hold exactly its own part (`actual` undefined: the line is missing). */
export type IncompleteLine = { line: "turns" | "flows" | "processes" | "not_confirmed" | "queues"; expected: string | undefined; actual: string | undefined };
/** Another receiver's object found where a structural line of this receiver's section names it. */
export type ForeignEntry = { kind: "turn" | "flow_run" | "shell_process" | "folded_notice" | "queue"; id: string };
export type SummaryReading = {
	rounds: Map<string, Map<string, Carried>>;
	folded: Map<string, Map<string, Carried>>;
	/** Per action: the other receivers' objects its section listed. */
	foreign: Map<string, ForeignEntry[]>;
	/** Per action: the receiver's own lines that read but do not hold exactly its own part. */
	incomplete: Map<string, IncompleteLine[]>;
	/** Actions whose section could not be read to its end: where reading stopped. */
	stoppedAt: Map<string, number>;
};

/** The first `max` UTF-16 code units, not ending in half of a surrogate pair (as the summary cuts a folded notice). */
export function headWithin(value: string, max: number): string {
	const end = max > 0 && value.charCodeAt(max - 1) >= 0xd800 && value.charCodeAt(max - 1) <= 0xdbff ? max - 1 : max;
	return value.slice(0, end);
}

/**
 * Reads one summary Item against what it must hold. Every line is known in advance from the facts (`section`), including where a
 * text is cut: the Item has one total that the results of each action, then its folded notices, use up in order. `at` is always the
 * end of what was read; each next line must follow a newline at `at` and equal the expected one exactly.
 */
export function readSummaryItem(text: string, actionIds: readonly string[], section: (actionId: string) => ExpectedSection): SummaryReading {
	const reading: SummaryReading = { rounds: new Map(), folded: new Map(), foreign: new Map(), incomplete: new Map(), stoppedAt: new Map() };
	let at = 0;
	let remaining = SUMMARY_TOTAL;
	const lineFrom = (start: number) => {
		const end = text.indexOf("\n", start);
		return { line: text.slice(start, end < 0 ? text.length : end), end: end < 0 ? text.length : end };
	};
	const peek = () => (text[at] === "\n" ? lineFrom(at + 1) : null);
	/** The exact text (one or more lines) next, after a newline. */
	const take = (expected: string) => {
		if (!text.startsWith(`\n${expected}`, at)) return false;
		const end = at + 1 + expected.length;
		if (end !== text.length && text[end] !== "\n") return false;
		at = end;
		return true;
	};
	const stop = (from: number) => {
		for (const id of actionIds.slice(from)) if (!reading.stoppedAt.has(id)) reading.stoppedAt.set(id, at);
		return reading;
	};
	for (const [index, actionId] of actionIds.entries()) {
		const rounds = new Map<string, Carried>();
		const folded = new Map<string, Carried>();
		const foreign: ForeignEntry[] = [];
		const incomplete: IncompleteLine[] = [];
		reading.rounds.set(actionId, rounds);
		reading.folded.set(actionId, folded);
		reading.foreign.set(actionId, foreign);
		reading.incomplete.set(actionId, incomplete);
		const expected = section(actionId);
		/** The ids a structural line lists after `from`, up to its ending; those of another receiver are recorded. None of them: not a foreign listing. */
		/**
		 * A structural line that is not the expected one: the ids of another receiver it lists are foreign; if what is left is not exactly
		 * the expected line (an own id or a count missing or wrong, or the line should not be there), the line is incomplete.
		 */
		const judgeLine = (line: IncompleteLine["line"], actual: string, listed: string, kind: ForeignEntry["kind"], others: Set<string>, expectedLine: string | undefined) => {
			const ids = listed === "" ? [] : listed.split(", ");
			const found = ids.filter((id) => others.has(id));
			foreign.push(...found.map((id) => ({ kind, id })));
			// Without the foreign ids the line must hold exactly its own ids; a line that differs and lists nothing foreign is incomplete.
			const rest = ids.filter((id) => !others.has(id)).join(", ");
			const own = (expectedLine === undefined ? [] : expectedIds(line, expectedLine)).join(", ");
			if (found.length === 0 || rest !== own) incomplete.push({ line, expected: expectedLine, actual });
		};
		/** Another receiver's folded notice listed here: recorded, and its block passed over as the summary would write it in full. */
		const passForeignFolds = () => {
			for (;;) {
				const next = peek();
				const other = next ? expected.foreign.folds.find((fold) => next.line === `--- ${fold.label}:` || next.line.startsWith(`--- ${fold.label}: `)) : undefined;
				if (!other) return true;
				foreign.push({ kind: "folded_notice", id: other.command_id });
				const heading = `--- ${other.label}:`;
				if (!(take(`${heading}\n${other.body}`) || take(`${heading} no text was stored for it.`)
					|| take(`${heading} text left out, the summary reached its size limit (${other.body.length} characters).`))) return false;
			}
		};
		if (index > 0) {
			if (!text.startsWith("\n\n", at)) return stop(index);
			at += 1;
		}
		const header = index === 0 ? lineFrom(0) : peek();
		if (!header || !/^Session (Stop|Kill) requested by /.test(header.line) || !header.line.endsWith(`(action ${actionId}).`)) return stop(index);
		at = header.end;
		// The scope line: every receiver's section says it covers that receiver's own part only.
		if (!take(SCOPE_LINE)) return stop(index);
		// The Turn line, whole: this receiver's own ended Turns. Another receiver's Turn in it is a foreign listing; a line that reads but
		// does not hold exactly its own (an id or a count missing or wrong) is incomplete. Both are judged, neither stops the reading.
		const turnLine = peek();
		if (!turnLine) return stop(index);
		if (turnLine.line !== expected.head.turns) {
			const listed = turnLine.line === "No Turn of yours was running." ? ""
				: turnLine.line.startsWith("Turns ended: ") && turnLine.line.includes("): ") && turnLine.line.endsWith(".") ? turnLine.line.slice(turnLine.line.indexOf("): ") + 3, -1) : undefined;
			if (listed === undefined) return stop(index);
			judgeLine("turns", turnLine.line, listed, "turn", expected.foreign.turns, expected.head.turns);
		}
		at = turnLine.end;
		let sawFlowRuns = false;
		let sawProcesses = false;
		for (let next = peek(); next; next = peek()) {
			if (next.line.startsWith("Flows cancelled: ")) {
				if (!next.line.endsWith(".")) return stop(index);
				if (next.line !== expected.head.flows) judgeLine("flows", next.line, next.line.slice("Flows cancelled: ".length, -1), "flow_run", expected.foreign.flows, expected.head.flows);
				sawFlowRuns = true;
			} else if (next.line.startsWith("Background commands stopped: ") || next.line === "No background command of yours was running.") {
				const own = expected.head.processes;
				const body = next.line.endsWith(`${CLEANUP_RUNNING}.`) ? next.line.slice(0, -(CLEANUP_RUNNING.length + 1)) : next.line.endsWith(".") ? next.line.slice(0, -1) : undefined;
				if (body === undefined) return stop(index);
				if (!(own !== undefined && (next.line === own || next.line === `${own}.` || next.line === `${own}${CLEANUP_RUNNING}.`)))
					judgeLine("processes", next.line, body.startsWith("Background commands stopped: ") ? body.slice("Background commands stopped: ".length) : "", "shell_process", expected.foreign.processes, own);
				sawProcesses = true;
			} else if (next.line.startsWith(NOT_CONFIRMED)) {
				// What it lists depends on later confirmations, so it is not compared whole; but each command in it must be this receiver's own.
				if (!next.line.endsWith(".")) return stop(index);
				// Each id must be one of this action's own commands; one that is not is another receiver's by the facts (from this or any
				// other action), or, when no receiver can be named, a line that does not hold only its own.
				const refs = next.line.slice(NOT_CONFIRMED.length, -1).split(", ").map((entry) => entry.replace(/ \([a-z_]+\)$/, ""));
				const own = new Set(expected.head.own_processes);
				let stray = false;
				for (const ref of refs.filter((candidate) => !own.has(candidate))) {
					const owner = expected.foreign.processOwner(ref);
					if (owner !== undefined && owner !== expected.foreign.receiver) foreign.push({ kind: "shell_process", id: ref });
					else stray = true;
				}
				if (stray) incomplete.push({ line: "not_confirmed", expected: undefined, actual: next.line });
			} else if (!SIMPLE_LINES.some((prefix) => next!.line.startsWith(prefix))) break;
			at = next.end;
		}
		// An own line that should be there and is not: incomplete, not unreadable.
		if (expected.head.flows !== undefined && !sawFlowRuns) incomplete.push({ line: "flows", expected: expected.head.flows, actual: undefined });
		if (expected.head.processes !== undefined && !sawProcesses) incomplete.push({ line: "processes", expected: expected.head.processes, actual: undefined });
		if (expected.stopped.length > 0) {
			if (!take(STOPPED_HEADING)) return stop(index);
			for (const round of expected.stopped.slice(0, LISTED_ROUNDS_MAX)) {
				if (!take(round.line)) return stop(index);
				rounds.set(round.agent_spawn_id, "full");
			}
			if (expected.stopped.length > LISTED_ROUNDS_MAX && !take(`- and ${expected.stopped.length - LISTED_ROUNDS_MAX} more.`)) return stop(index);
		}
		if (expected.unread.length > 0) {
			if (!take(UNREAD_HEADING)) return stop(index);
			for (const round of expected.unread.slice(0, LISTED_ROUNDS_MAX)) {
				if (!take(round.line) || !take(round.status_line)) return stop(index);
				const result = round.result;
				if (!result) { rounds.set(round.agent_spawn_id, "full"); continue; }
				if (remaining <= 0) {
					if (!take(`  ${result.kind} left out, the summary reached its size limit (${result.text.length} characters). It is stored: read Turn ${round.child_turn_id} of Agent ${round.child_actor_id} (agent.spawn ${round.agent_spawn_id}) with introspection.`)) return stop(index);
					rounds.set(round.agent_spawn_id, "left_out");
					continue;
				}
				const limit = Math.min(RESULT_TEXT_MAX, remaining);
				const shown = result.text.length > limit ? `${result.text.slice(0, limit)}${CUT}` : result.text;
				if (!take(`  ${result.kind}: ${shown}`)) return stop(index);
				remaining -= shown.length;
				rounds.set(round.agent_spawn_id, shown === result.text ? "full" : "cut");
			}
			if (expected.unread.length > LISTED_ROUNDS_MAX && !take(`- and ${expected.unread.length - LISTED_ROUNDS_MAX} more.`)) return stop(index);
		}
		if (expected.folds.length === 0 && peek()?.line === FOLDED_HEADING) {
			// No folded notice of its own, yet the section lists folded notices: another receiver's.
			take(FOLDED_HEADING);
			if (!passForeignFolds()) return stop(index);
		}
		if (expected.folds.length > 0) {
			if (!take(FOLDED_HEADING)) return stop(index);
			for (const fold of expected.folds) {
				if (!passForeignFolds()) return stop(index);
				const heading = `--- ${fold.label}:`;
				if (fold.body === "") {
					if (!take(`${heading} no text was stored for it.`)) return stop(index);
					folded.set(fold.command_id, "full");
					continue;
				}
				if (remaining <= 0) {
					if (!take(`${heading} text left out, the summary reached its size limit (${fold.body.length} characters).`)) return stop(index);
					folded.set(fold.command_id, "left_out");
					continue;
				}
				const shown = fold.body.length > Math.min(FOLDED_TEXT_MAX, remaining) ? headWithin(fold.body, Math.min(FOLDED_TEXT_MAX, remaining)) : fold.body;
				remaining -= shown.length;
				const cut = shown.length < fold.body.length;
				if (!take(cut ? `${heading}\n${shown}\n[truncated: ${fold.body.length - shown.length} more characters of this notice are not shown]` : `${heading}\n${shown}`)) return stop(index);
				folded.set(fold.command_id, cut ? "cut" : "full");
			}
			if (!passForeignFolds()) return stop(index);
		}
		// The held-queues line, whole: only this receiver's queues; another receiver's queue the action held is a foreign listing.
		let sawQueues = false;
		for (let next = peek(); next; next = peek()) {
			if (next.line.startsWith(QUEUES_HELD)) {
				if (!next.line.endsWith(".")) return stop(index);
				if (next.line !== expected.head.queues) {
					const listed = next.line.slice(QUEUES_HELD.length, -1).split(", ");
					const own = new Set(expected.head.own_queues);
					const others = listed.filter((scope) => !own.has(scope) && expected.foreign.queues.has(scope));
					foreign.push(...others.map((id) => ({ kind: "queue" as const, id })));
					const rest = listed.filter((scope) => !others.includes(scope)).join(", ");
					if (others.length === 0 || rest !== expected.head.own_queues.join(", ")) incomplete.push({ line: "queues", expected: expected.head.queues, actual: next.line });
				}
				sawQueues = true;
			} else if (next.line !== SESSION_PAUSED) break;
			at = next.end;
		}
		if (expected.head.queues !== undefined && !sawQueues) incomplete.push({ line: "queues", expected: expected.head.queues, actual: undefined });
	}
	if (text.slice(at) !== `\n\n${SUMMARY_END}`) stop(actionIds.length - 1);
	return reading;
}

/**
 * The background rounds an action must list for one receiving Conversation, from the facts alone: those it ended (named only, in the
 * order they were made) and those that had ended before it whose notice sat unread in a Turn it ended (named with their result, in
 * the order they ended). Each round's line, status line and result are what the summary writes for it.
 */
export function expectedRounds(facts: SummaryFacts, action: SummaryAction, receiver: string): { stopped: ExpectedRound[]; unread: ExpectedRound[] } {
	type Row = { agent_spawn_id: string; child_turn_id: string; child_status: string; child_actor_id: string; child_actor_kind: string; child_teammate_id: string | null; model_tool_call_id: string | null; task_text: string | null; caller_conversation_id: string; created_at: string; terminal_at: string | null };
	const rows = facts.all<Row>(`
		SELECT spawn.agent_spawn_id, child.turn_id AS child_turn_id, child.status AS child_status, child_actor.actor_id AS child_actor_id,
		  child_actor.actor_kind AS child_actor_kind, child_actor.teammate_id AS child_teammate_id,
		  json_extract(call_item.json_body, '$.model_tool_call_id') AS model_tool_call_id,
		  COALESCE(json_extract(task.json_body, '$.text'), task.text_body) AS task_text,
		  caller.conversation_id AS caller_conversation_id, child.created_at, child.terminal_at
		FROM agent_spawns spawn
		JOIN tool_invocations tool ON tool.tool_invocation_id=spawn.agent_spawn_id
		JOIN conversation_items call_item ON call_item.item_id=tool.source_tool_call_item_id
		JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
		JOIN turns caller ON caller.turn_id=call.turn_id
		JOIN turns child ON child.turn_id=spawn.child_turn_id
		JOIN actors child_actor ON child_actor.actor_id=child.actor_id
		LEFT JOIN conversation_items task ON task.item_id=child.input_item_id
		WHERE spawn.mode='background' AND caller.conversation_id=?`, receiver);
	const describe = (row: Row): ExpectedRound => {
		const who = row.child_actor_kind === "teammate" && row.child_teammate_id ? `Teammate ${row.child_teammate_id}` : row.child_actor_kind === "nimbling" ? "Nimbling" : "Agent";
		const call = row.model_tool_call_id ? `, your tool call ${row.model_tool_call_id}` : "";
		const first = (row.task_text ?? "").trim().split("\n")[0] ?? "";
		const task = row.task_text ? (first.length > TASK_LINE_MAX ? `${first.slice(0, TASK_LINE_MAX)}…` : first) : "(no task text stored)";
		return {
			agent_spawn_id: row.agent_spawn_id, child_turn_id: row.child_turn_id, child_actor_id: row.child_actor_id,
			line: `- ${who} (agent.spawn ${row.agent_spawn_id}${call}): ${task}`,
			status_line: `  It ${row.child_status === "completed" ? "finished its task" : `ended as ${row.child_status}`}.`,
			result: roundResult(facts, row.agent_spawn_id),
		};
	};
	const byOrder = (key: "created_at" | "terminal_at") => (a: Row, b: Row) =>
		(a[key] ?? "") < (b[key] ?? "") ? -1 : (a[key] ?? "") > (b[key] ?? "") ? 1 : a.agent_spawn_id < b.agent_spawn_id ? -1 : a.agent_spawn_id > b.agent_spawn_id ? 1 : 0;
	const stoppedTurns = new Set(action.stopped_turn_ids);
	const endedTurns = new Set(action.scope.turn_ids);
	const stopped = rows.filter((row) => stoppedTurns.has(row.child_turn_id)).sort(byOrder("created_at")).map(describe);
	const unread = rows.filter((row) => {
		if (endedTurns.has(row.child_turn_id)) return false;
		const deliveries = facts.all<{ item_id: string }>("SELECT item_id FROM agent_spawn_deliveries WHERE agent_spawn_id=?", row.agent_spawn_id);
		if (deliveries.some((delivery) => facts.itemCountsAt(delivery.item_id, Infinity) === true)) return false;
		return deliveries.some((delivery) => carrierTurns(facts, delivery.item_id).some((turnId) => endedTurns.has(turnId)));
	}).sort(byOrder("terminal_at")).map(describe);
	return { stopped, unread };
}

/**
 * The folded notice commands of an action, grouped as the summary writes them: one entry per command, in the scope's order. With a
 * filter, only those of the Conversations it accepts (a receiver's summary tells only the notices folded in its own queue).
 */
export function expectedFolds(facts: SummaryFacts, action: SummaryAction, conversation: (conversationId: string) => boolean = () => true): ExpectedFold[] {
	const groups = new Map<string, Array<{ kind: string; source_id: string }>>();
	for (const fold of action.folded) if (conversation(fold.conversation_id)) groups.set(fold.command_id, [...(groups.get(fold.command_id) ?? []), fold]);
	return [...groups].map(([commandId, entries]) => ({
		command_id: commandId,
		label: entries.map((entry) => `${FOLDED_KIND_LABEL[entry.kind] ?? entry.kind} ${entry.source_id}`).join("; "),
		body: facts.get<{ text_body: string | null }>(
			"SELECT item.text_body FROM commands command JOIN conversation_items item ON item.item_id=command.input_item_id WHERE command.command_id=?", commandId)?.text_body ?? "",
	}));
}

/**
 * What a background round's result is told with: the non-commentary answer Items of the round's latest model response, joined in
 * order and trimmed; without such text, the error its end recorded ("code: message"); without either, nothing.
 */
export function roundResult(facts: SummaryFacts, agentSpawnId: string): { kind: "Result" | "Error"; text: string } | undefined {
	const child = facts.get<{ child_turn_id: string }>("SELECT child_turn_id FROM agent_spawns WHERE agent_spawn_id=?", agentSpawnId);
	if (!child) return undefined;
	const latest = facts.get<{ first_ordinal: number; last_ordinal: number; conversation_id: string }>(`
		SELECT first_item.item_ordinal AS first_ordinal, last_item.item_ordinal AS last_ordinal, first_item.conversation_id
		FROM model_calls call
		JOIN conversation_items first_item ON first_item.item_id=call.response_first_item_id
		JOIN conversation_items last_item ON last_item.item_id=call.response_last_item_id
		WHERE call.turn_id=? AND call.response_first_item_id IS NOT NULL ORDER BY call.call_ordinal DESC LIMIT 1`, child.child_turn_id);
	if (latest) {
		const parts = facts.all<{ item_id: string; text_body: string | null }>(`
			SELECT item_id, text_body FROM conversation_items
			WHERE conversation_id=? AND item_ordinal BETWEEN ? AND ? AND item_kind='assistant_output' AND producer_turn_id=? ORDER BY item_ordinal`,
			latest.conversation_id, latest.first_ordinal, latest.last_ordinal, child.child_turn_id)
			.filter((item) => {
				const published = facts.subjectEvents("conversation_item", item.item_id).find((event) => event.event_type === "conversation_item.published");
				return parse(published?.payload_json ?? null).phase !== "commentary";
			});
		const answer = parts.map((item) => item.text_body ?? "").join("").trim();
		if (answer) return { kind: "Result", text: answer };
	}
	const diagnostics = nested(parse(facts.turnTerminal(child.child_turn_id)?.payload_json ?? null), "diagnostics");
	return typeof diagnostics.code === "string" && typeof diagnostics.message === "string"
		? { kind: "Error", text: `${diagnostics.code}: ${diagnostics.message}` } : undefined;
}

/** The Conversation of the Turn that started a command, as the summary attributes it. */
function processConversation(facts: SummaryFacts, processRef: string): string | undefined {
	return facts.get<{ conversation_id: string }>(`
		SELECT turn.conversation_id FROM shell_processes process
		JOIN tool_invocations tool ON tool.tool_invocation_id=process.origin_tool_invocation_id
		LEFT JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
		JOIN turns turn ON turn.turn_id=COALESCE(call.turn_id, tool.direct_turn_id)
		WHERE process.process_ref=?`, processRef)?.conversation_id;
}

/**
 * A receiver's whole Turn, Flow and command lines, and the same action's objects that belong to other receivers, from the action's
 * scope alone (what it ended, cancelled and stopped, each with its Conversation).
 */
export function expectedHeadAndForeign(facts: SummaryFacts, action: SummaryAction, receiver: string): { head: ExpectedHead; foreign: ExpectedForeign } {
	const isCaptainReceiver = facts.get<{ one: number }>(`SELECT 1 AS one FROM conversations conversation JOIN actors actor ON actor.actor_id=conversation.owner_actor_id
		WHERE conversation.conversation_id=? AND actor.actor_kind='captain'`, receiver) !== undefined;
	const conversationOf = new Map(action.stopped_turns.map((turn) => [turn.turn_id, turn.conversation_id]));
	const ownTurns = action.stopped_turns.filter((turn) => turn.conversation_id === receiver);
	const ownIds = action.scope.turn_ids.filter((turnId) => conversationOf.get(turnId) === receiver);
	const roles = (role: string) => ownTurns.filter((turn) => turn.role === role).length;
	const processOwner = new Map(action.scope.process_refs.map((ref) => [ref, processConversation(facts, ref)]));
	const ownProcesses = action.scope.process_refs.filter((ref) => processOwner.get(ref) === receiver);
	const ownQueues = action.held_queue_scopes.filter((scope) => scope === `conversation:${receiver}` || (isCaptainReceiver && scope === "session:flow"));
	return {
		head: {
			turns: ownIds.length === 0
				? "No Turn of yours was running."
				: `Turns ended: ${ownIds.length} (Captain ${roles("captain")}, Teammate ${roles("teammate")}, Nimbling ${roles("nimbling")}, graph node ${roles("node")}): ${ownIds.join(", ")}.`,
			flows: isCaptainReceiver && action.scope.flow_run_ids.length > 0 ? `Flows cancelled: ${action.scope.flow_run_ids.join(", ")}.` : undefined,
			processes: action.kind !== "kill" ? undefined
				: ownProcesses.length === 0 ? "No background command of yours was running." : `Background commands stopped: ${ownProcesses.join(", ")}`,
			own_processes: ownProcesses,
			queues: ownQueues.length > 0 ? `${QUEUES_HELD}${ownQueues.join(", ")}.` : undefined,
			own_queues: ownQueues,
		},
		foreign: {
			turns: new Set(action.stopped_turns.filter((turn) => turn.conversation_id !== receiver).map((turn) => turn.turn_id)),
			flows: new Set(isCaptainReceiver ? [] : action.scope.flow_run_ids),
			processes: new Set(action.scope.process_refs.filter((ref) => { const owner = processOwner.get(ref); return owner !== undefined && owner !== receiver; })),
			folds: expectedFolds(facts, action, (conversationId) => conversationId !== receiver),
			processOwner: (processRef) => processConversation(facts, processRef),
			queues: new Set(action.held_queue_scopes.filter((scope) => !ownQueues.includes(scope))),
			receiver,
		},
	};
}
