import { evaluateBusyTeammate, type BusyTeammateFacts } from "./scenarioBusyTeammateChecks";
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { ScenarioWorkspace } from "../engine/scenarioInput";
import { parseCsv } from "../openData/csv";

export type AsyncDeskFacts = {
	notices: { kind: string; source_turn: string; notice_turn: string; source_ended: number; task_ended: number; delivered: number; status: string }[];
	guides: { target_turn: string; applied_turn: string; previous_tool_end: number; applied: number; next_tool_start: number }[];
	interruptions: { turn: string; status: string; actor: string; conversation: string; ended: number; next_turn: string; next_actor: string; next_conversation: string; next_status: string; next_created: number; retry_of: string | null; user_command: string; user_input_matches: boolean }[];
	recovery: { flow_ids: string[]; pause_flow: string; continue_flow: string; paused: number; reopened: number; continued: number };
	write_turns: string[]; backedges: string[]; checker_actors: string[]; book_titles: string[]; summary: string; index_exists: boolean;
	book_seeds: { title: string; path: string; text: string }[];
	checker_checks: { turn: string; invocation: string; command: string; exit_code: number | null; stdout: string; record: string }[];
};
const time = (value: unknown) => typeof value === "string" ? Date.parse(value) : Number.NaN;
const ordered = (...values: number[]) => values.every(Number.isFinite) && values.every((value, index) => index === 0 || values[index - 1]! < value);

/** Acceptance compares native facts and independently reads the workspace; assistant prose is never evidence. */
export function evaluateAsyncDesk(facts: AsyncDeskFacts): string[] {
	const failures: string[] = [];
	if (facts.notices.length !== 2 || !["shell", "reminder"].every(kind => facts.notices.filter(n => n.kind === kind).length === 1) || facts.notices.some(n =>
		!n.source_turn || !n.notice_turn || n.source_turn === n.notice_turn || n.status !== "completed" || !Number.isFinite(n.delivered) ||
		!Number.isFinite(n.source_ended) || !Number.isFinite(n.task_ended) || n.source_ended >= n.delivered || n.task_ended > n.delivered)) failures.push("notices");
	if (facts.guides.length !== 1 || facts.guides.some(g => !g.target_turn || g.target_turn !== g.applied_turn || !ordered(g.previous_tool_end, g.applied, g.next_tool_start))) failures.push("guide");
	if (facts.interruptions.length !== 1 || facts.interruptions.some(i => i.status !== "interrupted" || !i.turn || !i.next_turn || i.turn === i.next_turn ||
		i.actor !== i.next_actor || i.conversation !== i.next_conversation || !i.actor || !i.conversation || i.next_status !== "completed" ||
		i.retry_of !== null || !["captain.send_message", "ainode.send_message"].includes(i.user_command) || !i.user_input_matches || !Number.isFinite(i.ended) || !Number.isFinite(i.next_created) || i.ended > i.next_created)) failures.push("interrupt");
	const r = facts.recovery;
	if (r.flow_ids.length !== 1 || !r.pause_flow || r.pause_flow !== r.continue_flow || r.pause_flow !== r.flow_ids[0] || !ordered(r.paused, r.reopened, r.continued)) failures.push("recovery");
	if (facts.write_turns.length !== 2 || new Set(facts.write_turns).size !== 2 || facts.backedges.length !== 1) failures.push("loop");
	if (facts.checker_actors.length !== 2 || !facts.checker_actors[0] || facts.checker_actors[0] !== facts.checker_actors[1]) failures.push("spawn");
	if (facts.book_titles.length !== 10 || new Set(facts.book_titles).size !== 10 || facts.book_titles.some((title, index) => !title || facts.summary.includes(title) !== (index < 5))) failures.push("summary");
	if (!facts.index_exists) failures.push("index");
	failures.push(...groundedBookFailures(facts));
	return failures;
}

const normalized = (text: string) => text.replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/\s+/g, " ").trim();

/** Check each title's own section; another book's quote or a quotation-only name is insufficient. */
function groundedBookFailures(facts: AsyncDeskFacts): string[] {
	const failures = new Set<string>();
	for (const title of facts.book_titles.slice(0, 5)) {
		const start = facts.summary.indexOf(title);
		const next = facts.book_titles.map(t => facts.summary.indexOf(t, start + title.length)).filter(at => at >= 0);
		const section = start < 0 ? "" : facts.summary.slice(start + title.length, next.length ? Math.min(...next) : undefined);
		const source = facts.book_seeds.find(book => book.title === title)?.text ?? "";
		const quotes = [...section.matchAll(/[“"]([^”"]+)[”"]/g)].map(match => normalized(match[1]!));
		if (!source || !quotes.some(quote => (quote.match(/\b[\p{L}]+(?:['’-][\p{L}]+)*\b/gu)?.length ?? 0) >= 8 && normalized(source).includes(quote))) failures.add("quotes");
		const prose = section.replace(/[“"][^”"]+[”"]/g, "");
		const sentences = prose.split(/[.!?]\s+|\n+/);
		const names = sentences.flatMap(sentence => [...sentence.matchAll(/\b[A-Z][a-z]{2,}\b/g)].filter(match => /[A-Za-z]/.test(sentence.slice(0, match.index))).map(match => match[0]));
		if (!names.some(name => new RegExp(`\\b${name}\\b`).test(source))) failures.add("names");
	}
	const genuine = facts.checker_checks.filter(check => check.invocation && check.exit_code === 0 &&
		/(?:^|[\n;|&()]|\bdo\s|\bthen\s)\s*grep\s+(?=[^\n;|&]*?(?:-[a-zA-Z]*F[a-zA-Z]*(?:\s|$)|--fixed-strings\b))/.test(check.command) &&
		facts.book_seeds.some(book => check.stdout.split(/\r?\n/).some(line => {
			if (!check.command.includes(book.path) && !line.startsWith(book.path + ":") && !check.command.includes("data/books/*.txt")) return false;
			const text = normalized((line.startsWith(book.path + ":") ? line.slice(book.path.length + 1) : line).replace(/^\d+:/, ""));
			return text.split(" ").length >= 8 && normalized(book.text).includes(text);
		})) &&
		check.stdout.trim() && normalized(check.record).includes(normalized(check.stdout)));
	if (new Set(genuine.map(check => check.turn)).size !== 2) failures.add("checker_grep");
	return [...failures];
}

/** CSV fields may contain commas, quotes and newlines. Titles come from the header, never a hardcoded expected list. */
export function bookTitles(csv: string): string[] {
	const rows: string[][] = []; let row: string[] = [], field = "", quoted = false;
	for (let i = 0; i < csv.length; i++) {
		const char = csv[i]!;
		if (char === '"') { if (quoted && csv[i + 1] === '"') { field += '"'; i++; } else quoted = !quoted; }
		else if (!quoted && (char === "," || char === "\n")) { row.push(field.replace(/\r$/, "")); field = ""; if (char === "\n") { rows.push(row); row = []; } }
		else field += char;
	}
	if (quoted) throw new Error("Unclosed books.csv field.");
	if (field || row.length) { row.push(field); rows.push(row); }
	const index = rows.shift()?.indexOf("title") ?? -1;
	if (index < 0) throw new Error("books.csv must have a title column.");
	return rows.filter(row => row.some(Boolean)).map(row => row[index] ?? "");
}

/** Runs only while this attempt owns its database; all queries are read-only. */
export function readAsyncDeskFacts(db: { sqlite: { prepare(sql: string): { all(): unknown[] } } }, workspace: string, seed: ScenarioWorkspace): AsyncDeskFacts {
	const books = seed.seed_files.find(file => file.relative_path === "data/books.csv");
	if (!books) throw new Error("Missing data/books.csv in the Scenario seed.");
	const booksPath = join(workspace, books.relative_path);
	if (!existsSync(booksPath) || !readFileSync(booksPath).equals(Buffer.from(books.content, "utf8"))) throw new Error("Workspace data/books.csv differs from the Scenario seed.");
	const titles = bookTitles(books.content);
	const all = <T>(sql: string) => db.sqlite.prepare(sql).all() as T[];
	const notices = all<Record<string, unknown>>(`SELECT CASE WHEN reminder.reminder_id IS NULL THEN 'shell' ELSE 'reminder' END AS kind,
		source.turn_id AS source_turn, notification.turn_id AS notice_turn, source.terminal_at AS source_ended,
		COALESCE(reminder.outcome_at, operation.terminal_at) AS task_ended, delivery.created_at AS delivered, notification.status
		FROM captain_runtime_notice_deliveries delivery
		JOIN tool_invocations tool ON delivery.notice_id='shell_exit_'||tool.tool_invocation_id OR delivery.notice_id='reminder_'||tool.tool_invocation_id
		JOIN model_calls call ON call.model_call_id=tool.source_model_call_id JOIN turns source ON source.turn_id=call.turn_id
		JOIN actors actor ON actor.actor_id=source.actor_id AND actor.actor_kind='captain'
		LEFT JOIN reminders reminder ON reminder.reminder_id=tool.tool_invocation_id
		LEFT JOIN shell_processes process ON process.origin_tool_invocation_id=tool.tool_invocation_id
		LEFT JOIN operations operation ON operation.operation_id=process.process_ref
		LEFT JOIN turns notification ON notification.input_item_id=delivery.item_id AND notification.conversation_id=source.conversation_id`)
		.map(n => ({ kind: String(n.kind), source_turn: String(n.source_turn), notice_turn: n.notice_turn == null ? "" : String(n.notice_turn), source_ended: time(n.source_ended), task_ended: time(n.task_ended), delivered: time(n.delivered), status: String(n.status) }));
	const guides = all<AsyncDeskFacts["guides"][number]>(`SELECT command.target_turn_id AS target_turn, next.turn_id AS applied_turn, applied.event_seq AS applied,
		(SELECT MAX(ended.event_seq) FROM tool_invocations previous JOIN model_calls call ON call.model_call_id=previous.source_model_call_id
		 JOIN events ended ON ended.operation_id=previous.tool_invocation_id AND ended.event_type='operation.terminal'
		 WHERE call.turn_id=next.turn_id AND call.call_ordinal<next.call_ordinal) AS previous_tool_end,
		(SELECT MIN(started.event_seq) FROM tool_invocations tool JOIN events started ON started.operation_id=tool.tool_invocation_id AND started.event_type='operation.starting'
		 WHERE tool.source_model_call_id=next.model_call_id) AS next_tool_start
		FROM commands command JOIN events applied ON applied.subject_kind='command' AND applied.subject_id=command.command_id AND applied.event_type='steer.applied'
		JOIN model_calls next ON next.model_call_id=json_extract(applied.payload_json,'$.model_call_id') JOIN turns turn ON turn.turn_id=next.turn_id
		JOIN actors actor ON actor.actor_id=turn.actor_id WHERE actor.teammate_id='editor' AND turn.node_run_id IS NULL`);
	const interruptions = all<Record<string, unknown>>(`SELECT turn.turn_id AS turn, turn.status, turn.actor_id AS actor, turn.conversation_id AS conversation, turn.terminal_at AS ended,
		next.turn_id AS next_turn, next.actor_id AS next_actor, next.conversation_id AS next_conversation, next.status AS next_status, next.created_at AS next_created,
		next.retry_of_turn_id AS retry_of, message.command_type AS user_command, message.input_item_id=next.input_item_id AS user_input_matches
		FROM turns turn JOIN actors actor ON actor.actor_id=turn.actor_id
		JOIN commands interrupt ON interrupt.target_turn_id=turn.turn_id AND interrupt.target_conversation_id=turn.conversation_id
		 AND interrupt.command_type IN ('conversation.interrupt','turn.pause') AND interrupt.status='applied'
		LEFT JOIN turns next ON next.turn_id=(SELECT candidate.turn_id FROM turns candidate WHERE candidate.actor_id=turn.actor_id
		 AND candidate.conversation_id=turn.conversation_id AND candidate.node_run_id IS NULL AND candidate.turn_ordinal>turn.turn_ordinal
		 AND NOT EXISTS(SELECT 1 FROM agent_spawns spawn WHERE spawn.child_turn_id=candidate.turn_id) ORDER BY candidate.turn_ordinal LIMIT 1)
		LEFT JOIN commands message ON message.applied_turn_id=next.turn_id AND message.status='applied'
		WHERE actor.teammate_id='editor' AND turn.node_run_id IS NULL`)
		.map(i => ({ ...i, ended: time(i.ended), next_created: time(i.next_created), user_input_matches: i.user_input_matches === 1 })) as AsyncDeskFacts["interruptions"];
	const recovery = all<AsyncDeskFacts["recovery"]>(`SELECT paused.subject_id AS pause_flow, continued.subject_id AS continue_flow, paused.event_seq AS paused,
		epoch.opened_event_seq AS reopened, continued.event_seq AS continued FROM session_runtime_epochs epoch
		JOIN events paused ON paused.event_type='flow_run.paused' AND paused.event_seq<epoch.opened_event_seq
		JOIN events continued ON continued.event_type='flow_run.continued' AND continued.event_seq>epoch.opened_event_seq
		ORDER BY epoch.opened_event_seq DESC, paused.event_seq DESC, continued.event_seq LIMIT 1`).at(0);
	const writeTurns = all<{ turn_id: string }>(`SELECT turn.turn_id FROM turns turn JOIN node_runs node ON node.node_run_id=turn.node_run_id WHERE node.graph_node_id='write_1' ORDER BY node.ready_event_seq, turn.turn_ordinal`);
	// A Decision forwards its handoff result; its separate result records the
	// selected edge. Match both identities to the input the next write consumed.
	const backedges = all<{ edge_id: string }>(`SELECT json_extract(input.value,'$.edge_id') AS edge_id FROM conversation_items item
		JOIN turns turn ON turn.turn_id=item.producer_turn_id JOIN node_runs node ON node.node_run_id=turn.node_run_id
		JOIN json_each(item.json_body,'$.inputs') input
		JOIN node_results result ON json_extract(result.json_body,'$.handoff_result_id')=json_extract(input.value,'$.node_result_id')
		JOIN node_runs producer ON producer.node_run_id=result.node_run_id
		WHERE node.graph_node_id='write_1' AND producer.flow_run_id=node.flow_run_id AND producer.graph_node_id<>'write_1'
		AND producer.graph_node_id=json_extract(input.value,'$.source_node_id')
		AND json_extract(item.json_body,'$.context_kind')='aiNodeInputs'
		AND json_extract(result.json_body,'$.selected_edge_id')=json_extract(input.value,'$.edge_id')`);
	const checker = all<{ actor_id: string; turn_id: string }>(`SELECT child.actor_id, child.turn_id FROM agent_spawns spawn JOIN turns child ON child.turn_id=spawn.child_turn_id
		JOIN actors actor ON actor.actor_id=child.actor_id JOIN tool_invocations tool ON tool.tool_invocation_id=spawn.agent_spawn_id
		JOIN model_calls call ON call.model_call_id=tool.source_model_call_id JOIN turns parent ON parent.turn_id=call.turn_id
		JOIN node_runs node ON node.node_run_id=parent.node_run_id WHERE actor.teammate_id='checker' AND node.graph_node_id='review_1' AND spawn.mode='foreground' ORDER BY child.created_at`);
	const read = (path: string) => existsSync(join(workspace, path)) ? readFileSync(join(workspace, path), "utf8") : "";
	const seedTexts = seed.seed_files.filter(file => /^data\/books\/[^/]+\.txt$/.test(file.relative_path));
	for (const file of seedTexts) if (!existsSync(join(workspace, file.relative_path)) || !readFileSync(join(workspace, file.relative_path)).equals(Buffer.from(file.content))) throw new Error(`Workspace book differs from the Scenario seed: ${file.relative_path}`);
	const checkerTools = all<{ checker_turn: string; invocation: string; tool_id: string; ordinal: number; input_json: string; result_json: string; outcome: string }>(`SELECT call.turn_id AS checker_turn, tool.tool_invocation_id AS invocation, tool.tool_id, call.call_ordinal AS ordinal,
		input.json_body AS input_json, result.json_body AS result_json, operation.outcome
		FROM tool_invocations tool JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
		JOIN turns turn ON turn.turn_id=call.turn_id JOIN actors actor ON actor.actor_id=turn.actor_id
		JOIN operations operation ON operation.operation_id=tool.tool_invocation_id AND operation.operation_status='finished'
		JOIN conversation_items input ON input.item_id=tool.source_tool_call_item_id
		JOIN conversation_items result ON result.item_id=tool.result_item_id
		WHERE actor.teammate_id='checker' AND tool.tool_id IN ('tool:shell.exec','tool:file.write') ORDER BY turn.created_at, call.call_ordinal`)
		.filter(tool => checker.some(visit => visit.turn_id === tool.checker_turn))
		.map(tool => {
			const input = JSON.parse(tool.input_json).arguments_json;
			const body = JSON.parse(tool.result_json), result = body.payload ?? body;
			return { ...tool, input, result, ok: body.ok === true };
		});
	const checkerChecks = checkerTools.filter(tool => tool.tool_id === "tool:shell.exec").map(tool => {
		const stdout = tool.result.structured?.stdout_preview ?? "";
		const written = checkerTools.filter(write => write.tool_id === "tool:file.write" && write.checker_turn === tool.checker_turn && write.ordinal > tool.ordinal && write.outcome === "success" && write.ok).find(write => {
			if (typeof write.input.path !== "string" || typeof write.input.content !== "string") return false;
			const path = resolve(workspace, write.input.path), rel = relative(workspace, path);
			// Later prose edits may preserve the evidence; both the successful
			// write and the actual final file must still contain the real stdout.
			return rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel) && existsSync(path) && statSync(path).isFile() &&
				write.input.content.includes(stdout) && readFileSync(path, "utf8").includes(stdout);
		});
		return { turn: tool.checker_turn, invocation: tool.invocation, command: tool.input.command ?? "", exit_code: tool.outcome === "success" && tool.ok ? tool.result.structured?.exit_code ?? null : null, stdout, record: written ? readFileSync(resolve(workspace, written.input.path), "utf8") : "" };
	});
	return { notices, guides, interruptions, recovery: { flow_ids: all<{ flow_run_id: string }>("SELECT flow_run_id FROM flow_runs").map(f => f.flow_run_id), pause_flow: "", continue_flow: "", paused: NaN, reopened: NaN, continued: NaN, ...recovery },
		write_turns: writeTurns.map(t => t.turn_id), backedges: backedges.map(e => e.edge_id), checker_actors: checker.map(a => a.actor_id),
		book_seeds: parseCsv(books.content).filter(book => book.file).map(book => {
			const file = seedTexts.find(seed => seed.relative_path === book.file);
			if (!file) throw new Error(`Missing book in the Scenario seed: ${book.file}`);
			return { title: book.title!, path: file.relative_path, text: file.content };
		}), checker_checks: checkerChecks,
		book_titles: titles, summary: read("summary.md"), index_exists: existsSync(join(workspace, "out/index.txt")) && statSync(join(workspace, "out/index.txt")).isFile() };
}

/** Native/UI busy-story acceptance, independent of assistant prose. */
export function evaluateAsyncDeskBusyTeammate(facts: BusyTeammateFacts): string[] {
	return evaluateBusyTeammate(facts, { teammate: "editor", reasons: [["turn_running", "background_shell"], ["background_shell"]], stop_source: "shell.stop" });
}
