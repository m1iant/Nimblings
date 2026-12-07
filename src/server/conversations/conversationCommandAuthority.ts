import { Buffer } from "node:buffer";
import { isProxy } from "node:util/types";
import type { AppServerContext } from "../bootstrap/contextTypes";
import { isConversationCommandOwnerSync } from "../../storage";
import type { CommandRouteRequestedByDTO } from "../http/routeSharedContracts";

export function authorizedConversationCommandRequester(
	context: AppServerContext,
	requester: CommandRouteRequestedByDTO,
	queueScope: string,
): boolean {
	// Identity remains verifiable after the queue closes, so exact retries can still
	// recover their original result. The writer checks current owner availability.
	const actor = context.db.sqlite
		.prepare(`
		SELECT actor.actor_kind, actor.parent_actor_id FROM actors actor WHERE actor.actor_id=?
		AND (? IS NULL OR EXISTS (SELECT 1 FROM conversations c WHERE c.conversation_id=? AND c.owner_actor_id=actor.actor_id))
		AND (? IS NULL OR EXISTS (SELECT 1 FROM turns t WHERE t.turn_id=? AND t.actor_id=actor.actor_id AND (? IS NULL OR t.conversation_id=?)))
	`)
		.get(
			requester.actor_id,
			requester.conversation_id ?? null,
			requester.conversation_id ?? null,
			requester.turn_id ?? null,
			requester.turn_id ?? null,
			requester.conversation_id ?? null,
			requester.conversation_id ?? null,
		) as { actor_kind: string; parent_actor_id: string | null } | null;
	if (!actor) return false;
	if (actor.actor_kind === "captain") return true;
	if (!queueScope.startsWith("conversation:")) return false;
	const conversationId = queueScope.slice("conversation:".length);
	return requester.conversation_id === conversationId &&
		isConversationCommandOwnerSync(context.db, conversationId, requester.actor_id);
}

/** Content has its own bounded snapshot; unrelated command limits stay intact. */
export function snapshotConversationCommandBody(value: unknown): unknown {
	let nodes = 0;
	let bytes = 0;
	const ancestors = new Set<object>();
	const visit = (current: unknown, depth: number): unknown => {
		if (++nodes > 2_048 || depth > 8) throw new Error();
		if (typeof current === "string") {
			bytes += Buffer.byteLength(current, "utf8");
			if (bytes > 512 * 1_024) throw new Error();
			return current;
		}
		if (
			current === null ||
			typeof current === "boolean" ||
			(typeof current === "number" && Number.isFinite(current))
		)
			return current;
		if (
			typeof current !== "object" ||
			isProxy(current) ||
			ancestors.has(current)
		)
			throw new Error();
		const array = Array.isArray(current);
		if (
			!array &&
			Object.getPrototypeOf(current) !== Object.prototype &&
			Object.getPrototypeOf(current) !== null
		)
			throw new Error();
		if (array && current.length > 128) throw new Error();
		ancestors.add(current);
		const entries = Object.getOwnPropertyDescriptors(current);
		const keys = Reflect.ownKeys(entries);
		const expectedKeys = array ? current.length + 1 : keys.length;
		if (keys.length !== expectedKeys || keys.length > 129) throw new Error();
		const output: unknown[] | Record<string, unknown> = array
			? []
			: Object.create(null);
		for (const key of keys) {
			if (typeof key !== "string") throw new Error();
			if (array && key === "length") continue;
			if (
				array &&
				(!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= current.length)
			)
				throw new Error();
			const descriptor = entries[key];
			if (!descriptor?.enumerable || !("value" in descriptor))
				throw new Error();
			Object.defineProperty(output, key, {
				value: visit(descriptor.value, depth + 1),
				enumerable: true,
				configurable: true,
				writable: true,
			});
		}
		ancestors.delete(current);
		return output;
	};
	return visit(value, 0);
}
