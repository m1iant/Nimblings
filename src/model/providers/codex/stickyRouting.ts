import { createHash } from "node:crypto";

/**
 * Sticky routing for the Codex ChatGPT backend, done the way Codex CLI does it
 * (codex-rs/core/src/client.rs, codex-api/src/requests/headers.rs):
 *
 * - `session-id` and `thread-id` name the conversation on every request.
 * - The first response of a Turn carries `x-codex-turn-state`. Every later request
 *   of the same Turn replays that value unchanged, so the backend keeps routing the
 *   Turn to the host that already holds its prompt-cache prefix. The token is never
 *   sent with a different Turn.
 *
 * Without these headers the backend spreads one Turn's requests over several hosts
 * and the prompt cache only matches by accident, which the measured 31% hit rate
 * reflected. `prompt_cache_key` in the body stays as it is.
 */
export const CODEX_SESSION_ID_HEADER = "session-id";
export const CODEX_THREAD_ID_HEADER = "thread-id";
export const CODEX_TURN_STATE_HEADER = "x-codex-turn-state";

const DEFAULT_REMEMBERED_TURNS = 512;

export type CodexRoutingProvenance = Readonly<{
	session_id?: string;
	conversation_id?: string;
	turn_id?: string;
}>;

export class CodexStickyRouting {
	/** Turn key → the turn-state token the backend issued for that Turn (first value wins). */
	private readonly turnState = new Map<string, string>();

	constructor(private readonly rememberedTurns = DEFAULT_REMEMBERED_TURNS) {}

	/** Headers to add to one Responses request; empty when the request names no conversation. */
	requestHeaders(provenance: CodexRoutingProvenance | undefined): Record<string, string> {
		const conversation = conversationIdentity(provenance);
		if (!conversation) return {};
		const headers: Record<string, string> = {
			[CODEX_SESSION_ID_HEADER]: conversation,
			[CODEX_THREAD_ID_HEADER]: conversation,
		};
		const turn = turnKey(provenance);
		const state = turn ? this.turnState.get(turn) : undefined;
		if (state) headers[CODEX_TURN_STATE_HEADER] = state;
		return headers;
	}

	/** Remember the turn-state token from a successful response; later tokens of the same Turn are ignored. */
	observeResponse(
		provenance: CodexRoutingProvenance | undefined,
		headers: Pick<Headers, "get">,
	): void {
		const turn = turnKey(provenance);
		if (!turn || this.turnState.has(turn)) return;
		const value = headers.get(CODEX_TURN_STATE_HEADER)?.trim();
		if (!value) return;
		this.turnState.set(turn, value);
		while (this.turnState.size > this.rememberedTurns) {
			const oldest = this.turnState.keys().next().value;
			if (oldest === undefined) break;
			this.turnState.delete(oldest);
		}
	}

	/** Test/inspection helper: the token currently remembered for a Turn. */
	turnStateFor(provenance: CodexRoutingProvenance | undefined): string | undefined {
		const turn = turnKey(provenance);
		return turn ? this.turnState.get(turn) : undefined;
	}
}

/**
 * The backend expects UUID-shaped session identifiers. Nimblings ids such as
 * `conversation_<32 hex>` already carry 32 hex digits, which become the UUID verbatim;
 * any other id is hashed first. The mapping is deterministic per conversation.
 */
export function codexConversationUuid(id: string): string {
	const trimmed = id.trim();
	const tail = /([0-9a-f]{32})$/i.exec(trimmed)?.[1]?.toLowerCase();
	const hex = tail ?? createHash("sha256").update(trimmed, "utf8").digest("hex").slice(0, 32);
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function conversationIdentity(provenance: CodexRoutingProvenance | undefined): string | undefined {
	const id = provenance?.conversation_id ?? provenance?.session_id;
	return id && id.trim().length > 0 ? codexConversationUuid(id) : undefined;
}

function turnKey(provenance: CodexRoutingProvenance | undefined): string | undefined {
	const conversation = provenance?.conversation_id ?? provenance?.session_id;
	const turn = provenance?.turn_id;
	if (!conversation || !turn) return undefined;
	return `${conversation}/${turn}`;
}
