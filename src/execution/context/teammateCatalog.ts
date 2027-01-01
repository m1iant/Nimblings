import type { StorageReader } from "../../storage";
import { effectiveContextVersions } from "./conversationContext";
import { checkAgentSpawnAllowed, checkToolAllowed } from "../../abilityPolicy";
import type { EffectiveAbilityPolicy } from "../../core";
import { AGENT_SPAWN_TOOL_ID } from "../../tools";

const MAX_BYTES = 6000;
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

type CatalogEntry = { id: string; name: string; description?: string; tags?: readonly string[]; status?: string };

/** Registry.list already returns active definitions. Project only fields useful for routing. */
export function formatTeammateCatalog(entries: readonly CatalogEntry[], excludeTeammateId?: string): string | undefined {
	const sorted = entries.filter(entry => entry.id !== excludeTeammateId && (entry.status === undefined || entry.status === "active"))
		.sort((a, b) => a.id.localeCompare(b.id));
	if (!sorted.length) return undefined;
	const lines: string[] = [];
	let bytes = 0;
	for (const entry of sorted) {
		const tags = entry.tags?.map(oneLine).filter(Boolean).join(", ");
		const chars = Array.from(oneLine(entry.description ?? ""));
		const description = chars.length > 160 ? chars.slice(0, 159).join("") + "…" : chars.join("");
		const line = `- ${entry.id} (${JSON.stringify(oneLine(entry.name))})${tags ? ` [tags: ${tags}]` : ""}${description ? `: ${description}` : ""}`;
		const size = Buffer.byteLength(line) + (lines.length ? 1 : 0);
		if (bytes + size > MAX_BYTES) break;
		lines.push(line);
		bytes += size;
	}
	if (lines.length < sorted.length) {
		// Reclaim whole lines until the notice (including the updated count) fits.
		for (;;) {
			const notice = `(... ${sorted.length - lines.length} more Teammates omitted; inspect with teammate.list if available)`;
			if (bytes + 1 + Buffer.byteLength(notice) <= MAX_BYTES) {
				lines.push(notice);
				break;
			}
			bytes -= Buffer.byteLength(lines.pop()!) + (lines.length ? 1 : 0);
		}
	}
	return lines.join("\n");
}

/** Use the conversation's listed policy, never the narrower task or visit policy. */
export function canListTeammatePeers(effectivePolicy: EffectiveAbilityPolicy): boolean {
	return checkToolAllowed(AGENT_SPAWN_TOOL_ID, { effectivePolicy, surface: "model_tool_call" },
		{ toolTags: ["agent"], mutating: true }).allowed &&
		checkAgentSpawnAllowed({ agentKind: "ordinary", requestedDepth: 1 }, { effectivePolicy, surface: "agent_spawn" }).allowed;
}

/** A failed read must not block work or report all previously known peers as deleted. */
export async function readTurnTeammateCatalog(
	db: StorageReader,
	conversationId: string,
	turnId: string,
	list: () => Promise<readonly CatalogEntry[]> | undefined,
	excludeTeammateId?: string,
): Promise<string | undefined> {
	let entries: readonly CatalogEntry[] | undefined;
	try {
		entries = await list();
	} catch (error) {
		if (!(error as NodeJS.ErrnoException)?.code) throw error;
		return effectiveContextVersions(db, conversationId, turnId)?.teammates;
	}
	return formatTeammateCatalog(entries ?? [], excludeTeammateId);
}
