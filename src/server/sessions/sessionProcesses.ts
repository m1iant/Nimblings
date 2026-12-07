import {
	type ShellProcessDetailFact,
	readShellProcess,
	shellStopFenceSql,
} from "../../storage";
import type { AppServerContext } from "../bootstrap/contextTypes";
import { operationLaunchedByDTO, operationOriginDTO } from "../operations/operationLaunchedBy";
import { readSessionBackgroundAgents } from "./sessionBackgroundAgents";
import type { ProcessOwnerDTO } from "../operations/processRouteContracts";
import type {
	SessionProcessDTO,
	SessionProcessesReadDTO,
	SessionProcessesRouteParams,
	SessionProcessesRouteResponse,
} from "../operations/processRouteContracts";
import {
	captureShellRuntimeFacts,
	describeShellProcessRuntime,
	type ShellRuntimeCapture,
} from "../operations/shellProcessRuntimeState";
import { materializeUserVisibleToolText } from "../operations/toolDetailMaterialization";

export const SESSION_PROCESSES_DEFAULT_LIMIT = 50;
export const SESSION_PROCESSES_MAX_LIMIT = 1000;

type CursorRow = { process_ref: string };

/**
 * The Session's background Shell processes, read for the left column. Running and
 * stopping processes always come whole; ended ones are paged newest first by
 * (started_at, process_ref). One read, so a page never mixes two moments.
 */
export async function getSessionProcessesRoute(
	context: AppServerContext,
	params: SessionProcessesRouteParams,
): Promise<SessionProcessesRouteResponse> {
	if (params.sessionId !== context.sessionId) {
		return {
			http_status: 404,
			body: { status: "not_found", session_id: params.sessionId },
		};
	}
	const limit = params.limit ?? SESSION_PROCESSES_DEFAULT_LIMIT;
	const cursor = decodeCursor(params.before);
	if (
		!Number.isSafeInteger(limit) ||
		limit < 1 ||
		limit > SESSION_PROCESSES_MAX_LIMIT ||
		(params.before !== undefined && !cursor)
	) {
		return {
			http_status: 400,
			body: {
				status: "invalid_request",
				session_id: context.sessionId,
				code: "session_processes_query_invalid",
				message: `limit must be 1..${SESSION_PROCESSES_MAX_LIMIT} and before must be a cursor from an earlier page.`,
			},
		};
	}
	return { http_status: 200, body: await readSessionProcesses(context, limit, cursor) };
}

export async function readSessionProcesses(
	context: AppServerContext,
	limit: number,
	cursor?: { started_at: string; process_ref: string },
): Promise<SessionProcessesReadDTO> {
	const sqlite = context.db.sqlite;
	const controller = context.shellProcessController;

	// One synchronous stretch: every stored fact, the counts, the page, this host's owner facts and the
	// event boundary are read with no await between them, so no write can fall in the middle and the
	// response describes one moment. Only the launcher's display name is read afterwards.
	const liveCandidates = sqlite
		.prepare(
			`SELECT sp.process_ref FROM shell_processes sp
			 JOIN operations o ON o.operation_id=sp.process_ref
			 WHERE o.operation_status IN ('starting', 'running')
			    OR ${shellStopFenceSql("sp")}`,
		)
		.all() as CursorRow[];
	const liveRefs: string[] = [];
	for (const candidate of liveCandidates) {
		const active = sqlite
			.prepare("SELECT operation_status FROM operations WHERE operation_id=?")
			.get(candidate.process_ref) as { operation_status: string } | undefined;
		const isActive =
			active?.operation_status === "starting" ||
			active?.operation_status === "running";
		if (isActive || controller?.snapshot?.(candidate.process_ref) !== undefined) {
			liveRefs.push(candidate.process_ref);
		}
	}
	const total = (
		sqlite
			.prepare(
				`SELECT COUNT(*) AS n FROM shell_processes sp
				 JOIN operations o ON o.operation_id=sp.process_ref
				 WHERE o.operation_status IN ('finished', 'crashed')
				   AND sp.process_ref NOT IN (SELECT value FROM json_each(@live))`,
			)
			.get({ live: JSON.stringify(liveRefs) }) as { n: number }
	).n;
	const pageRows = sqlite
		.prepare(
			`SELECT sp.process_ref AS process_ref,
			        COALESCE(o.started_at, o.created_at) AS started_at
			 FROM shell_processes sp
			 JOIN operations o ON o.operation_id=sp.process_ref
			 WHERE o.operation_status IN ('finished', 'crashed')
			   AND sp.process_ref NOT IN (SELECT value FROM json_each(@live))
			   AND (@cursor_started IS NULL
			        OR (COALESCE(o.started_at, o.created_at), sp.process_ref) < (@cursor_started, @cursor_ref))
			 ORDER BY COALESCE(o.started_at, o.created_at) DESC, sp.process_ref DESC
			 LIMIT @limit`,
		)
		.all({
			live: JSON.stringify(liveRefs),
			cursor_started: cursor?.started_at ?? null,
			cursor_ref: cursor?.process_ref ?? null,
			limit: limit + 1,
		}) as Array<{ process_ref: string; started_at: string }>;
	const page = pageRows.slice(0, limit);
	const last = page.at(-1);
	const wanted = [...liveRefs, ...page.map((row) => row.process_ref)];
	// readFreshShellProcess runs its reads before its first await, so these are all taken right here.
	const pending = wanted.map((ref) => readShellProcess(context.db, ref));
	const held = new Map(wanted.map((ref) => [ref, captureShellRuntimeFacts(context, ref)] as const));
	const latestEventSeq = Number(
		(
			sqlite
				.prepare("SELECT COALESCE(MAX(event_seq), 0) AS n FROM events")
				.get() as { n: number }
		).n,
	);
	const facts = (await Promise.all(pending)).filter(
		(fact): fact is ShellProcessDetailFact => fact !== null,
	);
	const byRef = new Map(facts.map((fact) => [fact.process_ref, fact]));
	const pick = (refs: readonly string[]) =>
		refs.flatMap((ref) => {
			const fact = byRef.get(ref);
			return fact ? [fact] : [];
		});
	const live = pick(liveRefs).sort(newestFirst);
	const ended = pick(page.map((row) => row.process_ref));

	const processes: SessionProcessDTO[] = [];
	for (const fact of [...live, ...ended]) {
		processes.push(await processDTO(context, fact, held.get(fact.process_ref) ?? {}));
	}
	return {
		status: "ok",
		session_id: context.sessionId,
		processes,
		agents: await readSessionBackgroundAgents(context),
		running_count: live.length,
		ended_total: total,
		...(pageRows.length > limit && last
			? { next_before: encodeCursor(last.started_at, last.process_ref) }
			: {}),
		latest_event_seq: latestEventSeq,
	};
}

function startedAt(fact: ShellProcessDetailFact): string {
	return fact.operation.started_at ?? fact.operation.created_at;
}

function newestFirst(
	a: ShellProcessDetailFact,
	b: ShellProcessDetailFact,
): number {
	const left = startedAt(a);
	const right = startedAt(b);
	if (left !== right) return left < right ? 1 : -1;
	return a.process_ref < b.process_ref ? 1 : -1;
}

async function processDTO(
	context: AppServerContext,
	fact: ShellProcessDetailFact,
	capture: ShellRuntimeCapture,
): Promise<SessionProcessDTO> {
	const command = materializeUserVisibleToolText(fact.command);
	const launchedBy = await operationLaunchedByDTO(
		context,
		fact.origin_tool_invocation_id,
		"tool",
	);
	const terminal = fact.terminal;
	const owner = ownerOf(launchedBy);
	return {
		...describeShellProcessRuntime(context, fact, capture),
		process_ref: fact.process_ref,
		operation_id: fact.origin_tool_invocation_id,
		command: command.text,
		...(command.omitted ? { command_omitted: true } : {}),
		...(terminal?.kind === "exit" ? { exit_code: terminal.exit_code } : {}),
		...(terminal?.kind === "signal" ? { signal: terminal.signal } : {}),
		started_at: startedAt(fact),
		...(fact.operation.terminal_at
			? { ended_at: fact.operation.terminal_at }
			: {}),
		...(launchedBy ? { launched_by: launchedBy } : {}),
		...(owner ? { owner } : {}),
		origin: operationOriginDTO(context, fact.origin_tool_invocation_id, "tool"),
	};
}

/** The owner is whoever's Turn (or node) started the process; the launcher's label only names it for a person. */
function ownerOf(launchedBy: Awaited<ReturnType<typeof operationLaunchedByDTO>>): ProcessOwnerDTO | undefined {
	const target = launchedBy?.target;
	if (!target) return undefined;
	switch (target.kind) {
		case "captain":
			return { kind: "captain", label: "Captain" };
		case "teammate":
			return { kind: "teammate", teammate_id: target.teammate_id, label: target.name };
		case "agent":
			return { kind: target.nimbling ? "nimbling" : "agent", label: target.title };
		case "flow_run":
			return { kind: "flow_node", label: launchedBy?.label ?? "Flow node" };
	}
}

function encodeCursor(startedAtValue: string, processRef: string): string {
	return Buffer.from(
		JSON.stringify([startedAtValue, processRef]),
		"utf8",
	).toString("base64url");
}

function decodeCursor(
	value: string | undefined,
): { started_at: string; process_ref: string } | undefined {
	if (value === undefined) return undefined;
	try {
		const parsed: unknown = JSON.parse(
			Buffer.from(value, "base64url").toString("utf8"),
		);
		if (
			Array.isArray(parsed) &&
			parsed.length === 2 &&
			typeof parsed[0] === "string" &&
			typeof parsed[1] === "string"
		) {
			return { started_at: parsed[0], process_ref: parsed[1] };
		}
	} catch {
		// fall through
	}
	return undefined;
}
