import type { SessionDbHandle, StorageTransaction, StorageReader } from "../types";

export type ActorRow = {
	actor_id: string;
	actor_kind: "captain" | "ordinary" | "teammate" | "nimbling";
	parent_actor_id?: string;
	teammate_id?: string;
	lifecycle: "active" | "closed" | "archived";
	created_at: string;
	updated_at: string;
	terminal_at?: string;
};

export type ListActorsInput = {
	actor_kind?: ActorRow["actor_kind"];
	parent_actor_id?: string;
	teammate_id?: string;
	lifecycles?: ActorRow["lifecycle"][];
};

export async function readActor(
	db: SessionDbHandle,
	actorId: string,
): Promise<ActorRow | null> {
	return db.transaction((tx) => readActorSync(tx, actorId));
}

export function readActorSync(
	tx: StorageReader,
	actorId: string,
): ActorRow | null {
	const row = tx.sqlite
		.prepare(`${actorSelectSql()} WHERE actor.actor_id=?`)
		.get(actorId) as ActorSqlRow | undefined;
	return row ? actorFromRow(row) : null;
}

export async function listActors(
	db: SessionDbHandle,
	input: ListActorsInput = {},
): Promise<ActorRow[]> {
	return db.transaction((tx) => listActorsSync(tx, input));
}

export function listActorsSync(
	tx: StorageReader,
	input: ListActorsInput = {},
): ActorRow[] {
	const clauses: string[] = [];
	const params: string[] = [];
	if (input.actor_kind) {
		clauses.push("actor.actor_kind=?");
		params.push(input.actor_kind);
	}
	if (input.parent_actor_id) {
		clauses.push("actor.parent_actor_id=?");
		params.push(input.parent_actor_id);
	}
	if (input.teammate_id) {
		clauses.push("actor.teammate_id=?");
		params.push(input.teammate_id);
	}
	if (input.lifecycles?.length) {
		clauses.push(
			`actor.lifecycle IN (${input.lifecycles.map(() => "?").join(",")})`,
		);
		params.push(...input.lifecycles);
	}
	const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
	const rows = tx.sqlite
		.prepare(
			`${actorSelectSql()}${where} ORDER BY actor.created_at, actor.actor_id`,
		)
		.all(...params) as ActorSqlRow[];
	return rows.map(actorFromRow);
}

function actorSelectSql(): string {
	return `
		SELECT actor.actor_id, actor.actor_kind, actor.parent_actor_id,
		       actor.teammate_id, actor.lifecycle, actor.created_at,
		       actor.updated_at, actor.terminal_at
		FROM actors actor`;
}

type ActorSqlRow = {
	actor_id: string;
	actor_kind: ActorRow["actor_kind"];
	parent_actor_id: string | null;
	teammate_id: string | null;
	lifecycle: ActorRow["lifecycle"];
	created_at: string;
	updated_at: string;
	terminal_at: string | null;
};

function actorFromRow(row: ActorSqlRow): ActorRow {
	return {
		actor_id: row.actor_id,
		actor_kind: row.actor_kind,
		...(row.parent_actor_id ? { parent_actor_id: row.parent_actor_id } : {}),
		...(row.teammate_id ? { teammate_id: row.teammate_id } : {}),
		lifecycle: row.lifecycle,
		created_at: row.created_at,
		updated_at: row.updated_at,
		...(row.terminal_at ? { terminal_at: row.terminal_at } : {}),
	};
}
