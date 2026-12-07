import type { StorageReader } from "../types";

export function reopenReportActorLabel(source: StorageReader, actorId: string | null | undefined, names?: ReadonlyMap<string, string>): string {
	if (!actorId) return "the user";
	const actor = source.sqlite.prepare(`SELECT a.actor_kind,a.teammate_id,c.title FROM actors a
	 LEFT JOIN conversations c ON c.owner_actor_id=a.actor_id WHERE a.actor_id=?`).get(actorId) as {
		actor_kind: string; teammate_id: string | null; title: string | null;
	} | null;
	if (actor?.actor_kind === "captain") return "Captain";
	if (actor?.actor_kind === "teammate") {
		const name = names?.get(actor.teammate_id!) ?? (actor.title !== actor.teammate_id ? actor.title : undefined);
		return name || "Teammate";
	}
	return actor?.actor_kind === "nimbling" ? "Nimbling" : "the user";
}
