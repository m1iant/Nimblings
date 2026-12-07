import { REMINDER_NOTICE_ID_PREFIX, SHELL_EXIT_NOTICE_ID_PREFIX } from "../../../../core";
import type { SessionDbHandle } from "../../../../storage";
import { resolveScenarioChannelTurn, resolveScenarioToolInvocation, ModelCallChannelResolverError } from "./modelCallChannelResolver";
import type { LoadedScenarioInput } from "./scenarioInput";
import type { ReplayAsyncWait } from "./scenarioAsyncContracts";
import type { WaitObservation } from "./waitObserver";

/** Observations are reads of native facts only. No scheduler, clock or delivery is changed here. */
export function readAsyncObservation(db: SessionDbHandle, scenario: LoadedScenarioInput, wait: ReplayAsyncWait): WaitObservation {
	const missing: WaitObservation = { available: false, request_path: null, fingerprint: null, event_seq: null, flow_status: null, business_identity: null };
	const present = (identity: string, status?: string): WaitObservation => ({ ...missing, available: true, fingerprint: identity, business_identity: identity, flow_status: status ?? null });
	try {
		if (wait.kind === "conversation.turn.status") {
			const turn = resolveScenarioChannelTurn(db, scenario, wait.channel_id, wait.turn_ordinal);
			return turn.status === wait.status || wait.status === "running" && ["waiting_tool", "waiting_agent"].includes(turn.status) ? present(turn.turn_id, turn.status) : missing;
		}
		const tool = resolveScenarioToolInvocation(db, scenario, wait.source);
		if (wait.kind === "tool.result") {
			if (!["finished", "crashed"].includes(tool.operation_status)) return missing;
			const result = tool.result_json as { ok?: boolean; error?: { code?: string } } | undefined;
			if (result?.ok !== wait.ok || wait.code !== undefined && result.error?.code !== wait.code) throw new Error(`Tool result differs from expected rejection: ${JSON.stringify(result)}`);
			return present(tool.tool_invocation_id, wait.ok ? "success" : `rejected:${wait.code ?? "unknown"}`);
		}
		if (wait.kind === "agent.returned") {
			if (tool.tool_id !== "tool:agent.spawn") throw new Error("Agent return requires an exact agent.spawn source.");
			const child = db.sqlite.prepare("SELECT turn.turn_id,turn.status FROM agent_spawns spawn JOIN turns turn ON turn.turn_id=spawn.child_turn_id WHERE spawn.agent_spawn_id=?").get(tool.tool_invocation_id) as { turn_id: string; status: string } | null;
			return child && ["completed", "failed", "cancelled", "interrupted"].includes(child.status) ? present(child.turn_id, child.status) : missing;
		}
		if (wait.kind === "tool.status") {
			let operation = tool;
			if (tool.tool_id === "tool:shell.exec") {
				const shell = db.sqlite.prepare(`SELECT operation.operation_status FROM shell_processes process JOIN operations operation ON operation.operation_id=process.process_ref WHERE process.origin_tool_invocation_id=?`).get(tool.tool_invocation_id) as { operation_status: string } | undefined;
				if (shell) operation = { ...tool, operation_status: shell.operation_status };
			}
			const satisfied = wait.status === "running" ? operation.operation_status === "running" : ["finished", "crashed"].includes(operation.operation_status);
			return satisfied ? present(tool.tool_invocation_id, operation.operation_status) : missing;
		}
		const prefix = tool.tool_id === "tool:shell.exec" ? SHELL_EXIT_NOTICE_ID_PREFIX : tool.tool_id === "tool:captain.reminder_set" ? REMINDER_NOTICE_ID_PREFIX : undefined;
		if (tool.tool_id === "tool:agent.spawn") {
			const deliveries = db.sqlite.prepare(`SELECT delivery.item_id,turn.turn_id,turn.status FROM agent_spawn_deliveries delivery
				JOIN conversation_items item ON item.item_id=delivery.item_id
				LEFT JOIN turns turn ON turn.input_item_id=item.item_id AND turn.conversation_id=item.conversation_id
				WHERE delivery.agent_spawn_id=? AND item.conversation_id=? ORDER BY delivery.delivery_id`).all(tool.tool_invocation_id, tool.conversation_id) as { item_id: string; turn_id: string | null; status: string | null }[];
			if (wait.kind === "notice.delivered") return deliveries.length ? present(deliveries[0]!.item_id) : missing;
			const completed = deliveries.find(delivery => delivery.turn_id && delivery.turn_id !== tool.turn_id && delivery.status === "completed");
			return completed ? present(completed.turn_id!, "completed") : missing;
		}
		if (!prefix) throw new Error("Notification waits require shell.exec, agent.spawn or captain.reminder_set.");
		const noticeId = `${prefix}${tool.tool_invocation_id}`;
		const deliveries = db.sqlite.prepare(`SELECT delivery.delivery_id, item.producer_turn_id, turn.turn_id, turn.status FROM captain_runtime_notice_deliveries delivery
			JOIN conversation_items item ON item.item_id=delivery.item_id
			LEFT JOIN turns turn ON turn.input_item_id=item.item_id AND turn.conversation_id=item.conversation_id
			WHERE delivery.notice_id=? AND item.conversation_id=? ORDER BY delivery.delivery_id`)
			.all(noticeId, tool.conversation_id) as { delivery_id: number; producer_turn_id: string | null; turn_id: string | null; status: string | null }[];
		if (!deliveries.length) return missing;
		if (wait.kind === "notice.delivered") return present(noticeId);
		const ownTurn = deliveries.find(delivery => delivery.turn_id !== null && delivery.turn_id !== tool.turn_id);
		return ownTurn?.status === "completed" ? present(ownTurn.turn_id!, "completed") : missing;
	} catch (error) {
		if (error instanceof ModelCallChannelResolverError && ["LINEAGE_MISSING", "PARENT_RESPONSE_COORDINATE_MISMATCH"].includes(error.code)) return missing;
		throw error;
	}
}
