/**
 * State folds for "an object as of an Event coordinate". Each reader keeps its own
 * query, cardinality, order and payload checks, and errors; it hands the Events it has
 * already checked to the fold here, which only computes the state and reads nothing.
 */

export type LifecycleEventRow = {
	event_type: string;
	occurred_at: string;
	payload_json: string;
};

export type FoldedOperationLifecycle = {
	operation_status: "starting" | "running" | "finished" | "crashed";
	outcome?:
		| "success"
		| "failure"
		| "denied"
		| "invalid"
		| "cancelled"
		| "interrupted"
		| "unknown";
	created_at: string;
	started_at?: string;
	terminal_at?: string;
	updated_at: string;
};

/**
 * Folds operation.starting / running / terminal Events in order. The first Event is the
 * starting one; a later Event overrides an earlier status (as the wide history reader
 * has always computed it), the first running gives started_at, a terminal gives the
 * outcome and terminal_at, and the last Event gives updated_at.
 */
export function foldOperationLifecycle(
	events: readonly LifecycleEventRow[],
): FoldedOperationLifecycle {
	const starting = events[0];
	if (!starting) throw new Error("operation lifecycle fold needs its starting Event");
	let operationStatus: FoldedOperationLifecycle["operation_status"] = "starting";
	let outcome: FoldedOperationLifecycle["outcome"];
	let startedAt: string | undefined;
	let terminalAt: string | undefined;
	for (const event of events) {
		if (event.event_type === "operation.running") {
			operationStatus = "running";
			startedAt ??= event.occurred_at;
		} else if (event.event_type === "operation.terminal") {
			const payload = JSON.parse(event.payload_json) as {
				operation_status: "finished" | "crashed";
				outcome: NonNullable<FoldedOperationLifecycle["outcome"]>;
			};
			operationStatus = payload.operation_status;
			outcome = payload.outcome;
			terminalAt = event.occurred_at;
		}
	}
	return {
		operation_status: operationStatus,
		...(outcome ? { outcome } : {}),
		created_at: starting.occurred_at,
		...(startedAt ? { started_at: startedAt } : {}),
		...(terminalAt ? { terminal_at: terminalAt } : {}),
		updated_at: (events.at(-1) as LifecycleEventRow).occurred_at,
	};
}

export type FoldedInputRequestLifecycle =
	| { status: "pending"; created_at: string }
	| { status: "answered"; created_at: string; answered_at: string }
	| { status: "cancelled"; created_at: string; cancelled_at: string };

/**
 * Folds input_request.created / answered / cancelled Events in order. The first Event is
 * the created one; the caller has already checked that there is at most one terminal Event.
 */
export function foldInputRequestLifecycle(
	events: readonly LifecycleEventRow[],
): FoldedInputRequestLifecycle {
	const created = events[0];
	if (!created) throw new Error("input request lifecycle fold needs its created Event");
	const terminal = events.find((event) => event.event_type !== "input_request.created");
	if (!terminal) return { status: "pending", created_at: created.occurred_at };
	if (terminal.event_type === "input_request.answered") {
		return {
			status: "answered",
			created_at: created.occurred_at,
			answered_at: terminal.occurred_at,
		};
	}
	return {
		status: "cancelled",
		created_at: created.occurred_at,
		cancelled_at: terminal.occurred_at,
	};
}

export type FoldedCommandLifecycle = {
	status: "queued" | "applied" | "cancelled" | "failed";
	created_at: string;
	updated_at: string;
	terminal_at?: string;
	failure_code?: string;
};

/**
 * Folds command.accepted / applied / cancelled / failed Events in order, already checked
 * by the caller. A Command that starts with command.applied took effect immediately; one
 * that starts with command.accepted is queued until its single terminal Event.
 */
export function foldCommandLifecycle(
	events: readonly LifecycleEventRow[],
): FoldedCommandLifecycle {
	const first = events[0];
	if (!first) throw new Error("command lifecycle fold needs its first Event");
	if (first.event_type === "command.applied") {
		return {
			status: "applied",
			created_at: first.occurred_at,
			updated_at: first.occurred_at,
			terminal_at: first.occurred_at,
		};
	}
	const terminal = events
		.slice(1)
		.find((event) => event.event_type !== "command.accepted");
	if (!terminal) {
		return {
			status: "queued",
			created_at: first.occurred_at,
			updated_at: first.occurred_at,
		};
	}
	const status =
		terminal.event_type === "command.applied"
			? "applied"
			: terminal.event_type === "command.cancelled"
				? "cancelled"
				: "failed";
	return {
		status,
		created_at: first.occurred_at,
		updated_at: terminal.occurred_at,
		terminal_at: terminal.occurred_at,
		...(status === "failed"
			? { failure_code: (JSON.parse(terminal.payload_json) as { failure_code: string }).failure_code }
			: {}),
	};
}

export type FoldedActorLifecycle = {
	lifecycle: "active" | "closed" | "archived";
	updated_at: string;
	lifecycle_changed_at?: string;
};

/**
 * Folds actor.created / actor.lifecycle_changed Events, already checked by the caller.
 * An Actor is active until its first lifecycle change; the last change gives the
 * lifecycle, updated_at and lifecycle_changed_at.
 */
export function foldActorLifecycle(
	events: readonly LifecycleEventRow[],
): FoldedActorLifecycle {
	const created = events.find((event) => event.event_type === "actor.created");
	if (!created) throw new Error("actor lifecycle fold needs its created Event");
	let lifecycle: FoldedActorLifecycle["lifecycle"] = "active";
	let updatedAt = created.occurred_at;
	let changedAt: string | undefined;
	for (const event of events) {
		if (event.event_type !== "actor.lifecycle_changed") continue;
		lifecycle = (JSON.parse(event.payload_json) as { lifecycle: "closed" | "archived" }).lifecycle;
		updatedAt = event.occurred_at;
		changedAt = event.occurred_at;
	}
	return {
		lifecycle,
		updated_at: updatedAt,
		...(changedAt ? { lifecycle_changed_at: changedAt } : {}),
	};
}
