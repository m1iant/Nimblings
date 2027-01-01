import { runSessionExecutionStart, waitForSessionExecution, sessionExecutionTargetStoppedSync, type StorageReader } from "../../storage";
import type { TeammateDefinition, TeammateRegistry } from "../../config";
import {
	acquireTeammateTurnLaneFact,
	type SessionDbHandle,
	type StorageTransaction,
} from "../../storage";

export type TeammateTurnLaneAcquisition =
	| {
			kind: "acquired";
			turnId: string;
			actorId?: string;
			teammateId?: string;
			teammate?: TeammateDefinition;
	  }
	| {
			kind: "queued";
			turnId: string;
			teammateId: string;
			aheadTurnId?: string;
	  };

export type TeammateTurnLane = {
	listProjectTeammates?(): Promise<TeammateDefinition[]>;
	acquire(turnId: string): Promise<TeammateTurnLaneAcquisition>;
	/** Reclaims the one durable running Turn after process loss. */
	recover(turnId: string): Promise<TeammateTurnLaneAcquisition>;
	release(turnId: string): void;
	forget(turnId: string): void;
};

export class TeammateTurnResolutionError extends Error {
	readonly code = "teammate_missing";

	constructor(
		message: string,
		readonly actorId: string | null,
		readonly nodeRunId: string | null,
		readonly teammateId: string,
	) {
		super(message);
		this.name = "TeammateTurnResolutionError";
	}
}

export function createTeammateTurnLane(input: {
	db: SessionDbHandle;
	teammateRegistry?: TeammateRegistry;
	projectRoot?: string;
	now?: () => string;
}): TeammateTurnLane {
	const cachedDefinitions = new Map<string, TeammateDefinition>();
	const activeByTeammate = new Map<string, string>();
	const resolving = new Map<string, Promise<TeammateDefinition>>();
	const now = () => input.now?.() ?? new Date().toISOString();

	async function resolveTurnTeammate(
		turn: TurnLaneRow,
	): Promise<TeammateDefinition | undefined> {
		if (!turn.execution_teammate_id) return undefined;
		const cached = cachedDefinitions.get(turn.turn_id);
		if (cached) return cached;
		let pending = resolving.get(turn.turn_id);
		if (!pending) {
			pending = (async () => {
				if (!input.teammateRegistry) {
					throw missingTeammateError(
						turn,
						"Teammate registry is unavailable",
					);
				}
				const definition = await input.teammateRegistry.get(
					input.projectRoot ?? input.db.session.project_root,
					turn.execution_teammate_id as string,
				);
				if (!definition) {
					throw missingTeammateError(turn, "Teammate is missing");
				}
				return definition;
			})();
			resolving.set(turn.turn_id, pending);
		}
		try {
			const definition = await pending;
			cachedDefinitions.set(turn.turn_id, definition);
			return definition;
		} finally {
			resolving.delete(turn.turn_id);
		}
	}

	return {
		async listProjectTeammates() {
			return input.teammateRegistry?.list?.(input.projectRoot ?? input.db.session.project_root) ?? [];
		},
		async acquire(turnId) {
			const acquired = await runSessionExecutionStart(input.db, () => immediate(input.db, (tx) => {
				const teammateId = readTurn(input.db, turnId)?.execution_teammate_id;
				const fact = acquireTeammateTurnLaneFact(tx, {
					turn_id: turnId,
					memory_occupant_turn_id: teammateId
						? activeByTeammate.get(teammateId)
						: undefined,
					started_at: now(),
				});
				return fact.kind === "queued"
					? {
							kind: "queued" as const,
							turnId: fact.turn_id,
							teammateId: fact.execution_teammate_id,
							aheadTurnId: fact.ahead_turn_id,
						}
					: {
							kind: "acquired" as const,
							turnId: fact.turn_id,
							actorId: fact.actor_id ?? undefined,
							teammateId: fact.execution_teammate_id ?? undefined,
						};
			}), { stopped: () => sessionExecutionTargetStoppedSync(input.db, { turn_id: turnId }) });
			if (acquired.kind === "queued") return acquired;
			if (acquired.teammateId)
				activeByTeammate.set(acquired.teammateId, turnId);
			const started = readTurn(input.db, turnId);
			if (!started) throw new Error(`teammate_lane_turn_missing: ${turnId}`);
			return {
				...acquired,
				teammate: await resolveTurnTeammate(started),
			};
		},
		async recover(turnId) {
			await waitForSessionExecution(input.db, { stopped: () => sessionExecutionTargetStoppedSync(input.db, { turn_id: turnId }), onPark: () => this.release(turnId) });
			const turn = readTurn(input.db, turnId);
			if (turn?.status !== "running") {
				throw new Error(`teammate_lane_turn_not_running: ${turnId}`);
			}
			const teammateId = turn.execution_teammate_id;
			if (teammateId) {
				const durableOccupant = input.db.sqlite
					.prepare(`
						SELECT turn_id FROM turns
						WHERE execution_teammate_id=? AND status IN ('running','pausing')
						ORDER BY ready_event_seq, turn_id LIMIT 1
					`)
					.get(teammateId) as { turn_id: string } | undefined;
				const memoryOccupant = activeByTeammate.get(teammateId);
				if (
					durableOccupant?.turn_id !== turnId ||
					(memoryOccupant && memoryOccupant !== turnId)
				) {
					return {
						kind: "queued" as const,
						turnId,
						teammateId: teammateId,
						aheadTurnId: durableOccupant?.turn_id ?? memoryOccupant,
					};
				}
				activeByTeammate.set(teammateId, turnId);
			}
			return {
				kind: "acquired" as const,
				turnId,
				actorId: turn.actor_id ?? undefined,
				teammateId: teammateId ?? undefined,
				teammate: await resolveTurnTeammate(turn),
			};
		},
		release(turnId) {
			for (const [teammateId, activeTurnId] of activeByTeammate) {
				if (activeTurnId === turnId) activeByTeammate.delete(teammateId);
			}
		},
		forget(turnId) {
			this.release(turnId);
			cachedDefinitions.delete(turnId);
			resolving.delete(turnId);
		},
	};
}

type TurnLaneRow = {
	turn_id: string;
	actor_id: string | null;
	node_run_id: string | null;
	execution_teammate_id: string | null;
	status: string;
};

function readTurn(
	db: StorageReader,
	turnId: string,
): TurnLaneRow | undefined {
	return db.sqlite
		.prepare(`
			SELECT turn_id, actor_id, node_run_id, execution_teammate_id, status
			FROM turns WHERE turn_id=?
		`)
		.get(turnId) as TurnLaneRow | undefined;
}

function missingTeammateError(
	turn: TurnLaneRow,
	reason: string,
): TeammateTurnResolutionError {
	const teammateId = turn.execution_teammate_id ?? "none";
	return new TeammateTurnResolutionError(
		`teammate_missing: ${reason}; actor_id=${turn.actor_id ?? "none"}; node_run_id=${turn.node_run_id ?? "none"}; teammate_id=${teammateId}`,
		turn.actor_id,
		turn.node_run_id,
		teammateId,
	);
}

function immediate<T>(
	db: SessionDbHandle,
	fn: (tx: StorageTransaction) => T,
): T {
	if (!db.transactionImmediate) {
		throw new Error("Teammate lane requires BEGIN IMMEDIATE authority.");
	}
	return db.transactionImmediate(fn);
}
