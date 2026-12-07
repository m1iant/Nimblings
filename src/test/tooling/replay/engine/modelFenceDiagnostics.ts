import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Database } from "bun:sqlite";
import type {
	ModelCallPersistenceDecorator,
	ModelProviderAdapter,
} from "../../../../model";
import type { SessionDbHandle } from "../../../../storage";

type Verdict = boolean | "unknown";
type Attempt = {
	model_call_id: string;
	turn_id: string | null;
	event_type: string;
	attempted_at: string;
	ended_at?: string;
	result: "pending" | "returned" | "fenced" | "error";
};
type ResultObservation = {
	observed_at: string;
	turn_status: string | null;
	model_started_event_seq: number | null;
	turn_terminal_event_seq: number | null;
	early_termination: Verdict;
};
const terminalCalls = new Set(["finished", "crashed"]);
const terminalEvents = new Set([
	"model.model_call.completed",
	"model.model_call.failed",
	"model.model_call.cancelled",
	"model.model_call.interrupted",
]);

/** Replay-only observer. Every product read is SELECT; original errors are rethrown unchanged. */
export function createReplayModelFenceDiagnostics(input: {
	path: string;
	product_db: (sessionId?: string) => SessionDbHandle | undefined;
	now?: () => string;
}) {
	const now = input.now ?? (() => new Date().toISOString());
	const attempts: Attempt[] = [];
	const results = new Map<string, ResultObservation>();
	let firstFence = false;
	const read = <T>(
		sessionId: string | undefined,
		query: (db: SessionDbHandle) => T,
	): T | undefined => {
		try {
			const db = input.product_db(sessionId);
			return db ? query(db) : undefined;
		} catch {
			return undefined;
		}
	};
	const observeResult = (
		id: string | undefined,
		sessionId: string | undefined,
		turnId: string | undefined,
	) => {
		if (!id || results.has(id)) return;
		const state = read(
			sessionId,
			(db) =>
				db.sqlite
					.prepare(`SELECT t.status,
						(SELECT MIN(event_seq) FROM events WHERE event_type='operation.starting' AND operation_id=?) AS model_started_event_seq,
						(SELECT MAX(event_seq) FROM events WHERE event_type='turn.terminal' AND subject_kind='turn' AND subject_id=t.turn_id) AS turn_terminal_event_seq
						FROM turns t WHERE t.turn_id=?`)
					.get(id, turnId ?? "") as {
					status: string;
					model_started_event_seq: number | null;
					turn_terminal_event_seq: number | null;
				} | null,
		);
		results.set(id, {
			observed_at: now(),
			turn_status: state?.status ?? null,
			model_started_event_seq: state?.model_started_event_seq ?? null,
			turn_terminal_event_seq: state?.turn_terminal_event_seq ?? null,
			early_termination:
				state?.model_started_event_seq != null
					? (state.turn_terminal_event_seq ?? -1) >
						state.model_started_event_seq
					: "unknown",
		});
	};
	const decorate: ModelCallPersistenceDecorator = (delegate) => ({
		...delegate,
		...(delegate.resolveModelSelection
			? { resolveModelSelection: delegate.resolveModelSelection.bind(delegate) }
			: {}),
		allocateIds: (allocation) => delegate.allocateIds(allocation),
		writeArtifact: (artifact) => delegate.writeArtifact(artifact),
		async appendEvent(event) {
			if (!terminalEvents.has(event.event_type))
				return delegate.appendEvent(event);
			const prior = read(
				event.provenance.session_id,
				(db) =>
					db.sqlite
						.prepare(
							"SELECT operation_status FROM operations WHERE operation_id=?",
						)
						.get(event.operation_id) as { operation_status: string } | null,
			);
			const attempt: Attempt = {
				model_call_id: event.model_call_id,
				turn_id: event.provenance.turn_id ?? null,
				event_type: event.event_type,
				attempted_at: now(),
				result: "pending",
			};
			attempts.push(attempt);
			try {
				await delegate.appendEvent(event);
				// A delegate can intentionally skip persistence; only DB events below prove settlement.
				attempt.result = "returned";
				attempt.ended_at = now();
			} catch (error) {
				attempt.ended_at = now();
				const fenced =
					error instanceof Error &&
					error.message === `model_completion_fenced: ${event.model_call_id}`;
				attempt.result = fenced ? "fenced" : "error";
				if (fenced && !firstFence) {
					firstFence = true;
					// Capture now, inside the failing append, before runtime catch/host close can terminate Turns.
					try {
						const db = input.product_db(event.provenance.session_id);
						let snapshot: ReturnType<typeof readFenceSnapshot> | null = null;
						let snapshotError: string | null = null;
						try {
							snapshot = db
								? readFenceSnapshot(db.session.db_path, event.model_call_id)
								: null;
						} catch (readError) {
							snapshotError = String(readError);
						}
						const result = results.get(event.model_call_id) ?? null;
						const early: Verdict = result?.early_termination ?? "unknown";
						const duplicate: Verdict = prior?.operation_status
							? terminalCalls.has(prior.operation_status)
							: "unknown";
						const callAttempts = attempts.filter(
							(a) => a.model_call_id === event.model_call_id,
						);
						const turnAttempts = attempts.filter(
							(a) => a.turn_id === event.provenance.turn_id,
						);
						const diagnostic = {
							schema_version: 1,
							observed_at: attempt.ended_at,
							error: { name: error.name, message: error.message },
							model_call: snapshot?.model_call ?? {
								model_call_id: event.model_call_id,
								operation_id: event.operation_id,
								...event.provenance,
							},
							turn: snapshot?.turn ?? null,
							result_delivery: result,
							snapshot_error: snapshotError,
							classification: {
								early_termination: early,
								duplicate_settlement: duplicate,
							},
							classification_basis: {
								early_termination:
									"Before the first terminal provider event (or stream end), read whether turn.terminal followed this call's operation.starting by event_seq. Prior terminal events before this call started do not count; absent start/delivery evidence is unknown.",
								duplicate_settlement:
									"Operation status read before this terminal persistence attempt; finished/crashed means already settled.",
							},
							settlements: {
								complete: {
									observed_count: callAttempts.length,
									observed_attempts: callAttempts,
									turn_observed_count: turnAttempts.length,
									turn_observed_attempts: turnAttempts,
									unobserved_attempt_count: "unknown",
									scope:
										"Terminal ModelCall append attempts through this Replay observer; not low-level completeModelCall invocation totals.",
								},
								settle: {
									model_call: snapshot
										? {
												count: snapshot.operation_events.length,
												events: snapshot.operation_events,
											}
										: { count: "unknown", events: [] },
									turn: snapshot?.turn
										? {
												count: snapshot.turn?.terminal_events.length ?? 0,
												events: snapshot.turn?.terminal_events ?? [],
											}
										: { count: "unknown", events: [] },
									unpersisted_attempt_count: "unknown",
									scope:
										"Committed operation.terminal / turn.terminal facts, not failed settlement attempts.",
								},
								fence: {
									observed_count: callAttempts.filter(
										(a) => a.result === "fenced",
									).length,
									observed_at: callAttempts
										.filter((a) => a.result === "fenced")
										.map((a) => a.ended_at),
									turn_observed_count: turnAttempts.filter(
										(a) => a.result === "fenced",
									).length,
									unobserved_attempt_count: "unknown",
								},
							},
						};
						mkdirSync(dirname(input.path), { recursive: true });
						writeFileSync(
							input.path,
							`${JSON.stringify(diagnostic, null, 2)}\n`,
							{ flag: "wx" },
						);
					} catch (diagnosticError) {
						if ((diagnosticError as NodeJS.ErrnoException).code !== "EEXIST")
							console.warn(
								"Replay fence diagnostic unavailable",
								input.path,
								diagnosticError,
							);
					}
				}
				throw error;
			}
		},
	});
	return {
		decorate,
		observeAdapter<T extends ModelProviderAdapter>(adapter: T): T {
			return {
				...adapter,
				capabilities: (selection) => adapter.capabilities(selection),
				...(adapter.validateRequest
					? { validateRequest: adapter.validateRequest.bind(adapter) }
					: {}),
				async *stream(call) {
					for await (const event of adapter.stream(call)) {
						if (event.kind === "completed" || event.kind === "failed")
							observeResult(
								call.call_context?.model_call_id,
								call.request.provenance.session_id,
								call.request.provenance.turn_id,
							);
						yield event;
					}
					observeResult(
						call.call_context?.model_call_id,
						call.request.provenance.session_id,
						call.request.provenance.turn_id,
					);
				},
			};
		},
	};
}

/** Separate read-only connection and one read transaction freeze a consistent first-failure snapshot. */
function readFenceSnapshot(path: string, modelCallId: string) {
	const sqlite = new Database(path, { readonly: true });
	try {
		return sqlite.transaction(() => {
			const modelCall = sqlite
				.prepare(`SELECT m.model_call_id, o.operation_id, o.operation_kind, o.operation_status, o.outcome,
				o.created_at, o.started_at, o.terminal_at, m.turn_id, t.actor_id, t.conversation_id
				FROM model_calls m JOIN operations o ON o.operation_id=m.model_call_id JOIN turns t ON t.turn_id=m.turn_id WHERE m.model_call_id=?`)
				.get(modelCallId) as { turn_id: string } | null;
			const events = (
				kind: "operation.terminal" | "turn.terminal",
				id: string,
			) =>
				sqlite
					.prepare(
						`SELECT event_type, event_seq, occurred_at, payload_json FROM events WHERE event_type=? AND ${kind === "operation.terminal" ? "operation_id=?" : "subject_kind='turn' AND subject_id=?"} ORDER BY event_seq`,
					)
					.all(kind, id);
			const turn = modelCall
				? (sqlite
						.prepare(
							"SELECT turn_id, status, created_at, started_at, terminal_at, actor_id, conversation_id FROM turns WHERE turn_id=?",
						)
						.get(modelCall.turn_id) as Record<string, unknown> | null)
				: null;
			return {
				model_call: modelCall,
				turn: turn
					? {
							...turn,
							terminal_events: events("turn.terminal", modelCall!.turn_id),
						}
					: null,
				operation_events: events("operation.terminal", modelCallId),
			};
		})();
	} finally {
		sqlite.close();
	}
}
