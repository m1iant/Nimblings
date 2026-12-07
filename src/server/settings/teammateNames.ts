import { listTeammates } from "./teammateCommands";
import type { AppServerContext } from "../bootstrap/contextTypes";

/** Teammate id → display name. No registry, or a registry that fails to list, gives an empty map. */
export async function readTeammateNames(
	context: AppServerContext,
): Promise<ReadonlyMap<string, string>> {
	if (!context.teammateRegistry) return new Map();
	try {
		const listed = await listTeammates(context);
		return new Map(
			listed.teammates.map((teammate) => [teammate.teammate_id, teammate.name]),
		);
	} catch {
		return new Map();
	}
}
