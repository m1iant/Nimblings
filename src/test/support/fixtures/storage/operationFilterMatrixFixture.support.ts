import {
	completeNodeWithoutResult,
	completeModelCall,
	completeToolInvocation,
	completeTypeScriptExecution,
	createActorConversation,
	createFlowRun,
	createGraphWithSnapshot,
	createNodeRun,
	markFlowRunRunning,
	startModelCall,
	startNodeRun,
	startToolInvocation,
	startTurn,
	startTypeScriptExecution,
	terminalizeTurn,
	type SessionDbHandle,
} from "../../../../storage";
import { terminalizeFlowRun } from "./flowRunTerminalFixture";
import { completeTestModelToolInvocation } from "../../harnesses/storageHarness";
import {
	appendAcceptedItemInTx,
} from "../../../../storage/conversations/conversationItemWriter";
import {
	createTurnInTx,
} from "../../../../storage/conversations/turnWriter";
import {
	createGraphFixtureBuilder,
	graphSnapshotDocument,
} from "../..";

export type OperationFilterFixture = {
	actorId: string;
	conversationId: string;
	turnId: string;
	graphSnapshotId: string;
	flowRunId: string;
	aiGraphNodeId: string;
	aiNodeRunId: string;
	typeScriptGraphNodeId: string;
	typeScriptNodeRunId: string;
	modelCallId: string;
	modelToolId: string;
	directToolId: string;
	typeScriptId: string;
	typeScriptPeerId: string;
	providerId: string;
	modelId: string;
	toolId: string;
};

export function createOperationFilterFixture(
	db: SessionDbHandle,
	suffix: string,
	baseSecond: number,
	successful: boolean,
): OperationFilterFixture {
	const graphSnapshotId = `snapshot_${suffix}`;
	const flowRunId = `flow_${suffix}`;
	const actorId = `actor_${suffix}`;
	const conversationId = `conversation_${suffix}`;
	const turnId = `turn_${suffix}`;
	const aiGraphNodeId = `ai_${suffix}`;
	const toolGraphNodeId = `tool_${suffix}`;
	const typeScriptGraphNodeId = `typescript_${suffix}`;
	const typeScriptPeerGraphNodeId = `typescript_peer_${suffix}`;
	const aiNodeRunId = `node_ai_${suffix}`;
	const toolNodeRunId = `node_tool_${suffix}`;
	const typeScriptNodeRunId = `node_typescript_${suffix}`;
	const typeScriptPeerNodeRunId = `node_typescript_peer_${suffix}`;
	const modelCallId = `model_${suffix}`;
	const modelToolId = `tool_model_${suffix}`;
	const directToolId = `tool_direct_${suffix}`;
	const typeScriptId = `typescript_${suffix}`;
	const typeScriptPeerId = `typescript_peer_${suffix}`;
	const providerId = `provider_${suffix}`;
	const modelId = `model_name_${suffix}`;
	const toolId = `tool:test.${suffix}`;
	const graph = createGraphFixtureBuilder()
		.start("start")
		.aiNode(aiGraphNodeId, {
			context_mode: "fresh",
			initial_prompt: `Run ${suffix}.`,
		})
		.toolNode(toolGraphNodeId, { tool_name: toolId, input: {} })
		.typeScriptNode(typeScriptGraphNodeId, { code: "return 1" })
		.typeScriptNode(typeScriptPeerGraphNodeId, { code: "return 2" })
		.end("end")
		.edge(`edge_start_${suffix}`, "start", aiGraphNodeId)
		.edge(`edge_ai_tool_${suffix}`, aiGraphNodeId, toolGraphNodeId)
		.edge(
			`edge_tool_typescript_${suffix}`, toolGraphNodeId, typeScriptGraphNodeId,
		)
		.edge(
			`edge_typescript_peer_${suffix}`, typeScriptGraphNodeId, typeScriptPeerGraphNodeId,
		)
		.edge(`edge_peer_end_${suffix}`, typeScriptPeerGraphNodeId, "end")
		.build();
	createGraphWithSnapshot(db, {
		graph_id: `graph_${suffix}`,
		graph_snapshot_id: graphSnapshotId,
		graph_json: graphSnapshotDocument(graph),
		created_at: operationFilterAt(baseSecond),
	});
	createFlowRun(db, {
		flow_run_id: flowRunId,
		graph_snapshot_id: graphSnapshotId,
		created_at: operationFilterAt(baseSecond + 1),
	});
	markFlowRunRunning(db, flowRunId, operationFilterAt(baseSecond + 2));
	for (const [nodeRunId, graphNodeId] of [
		[aiNodeRunId, aiGraphNodeId],
		[toolNodeRunId, toolGraphNodeId],
		[typeScriptNodeRunId, typeScriptGraphNodeId],
		[typeScriptPeerNodeRunId, typeScriptPeerGraphNodeId],
	] as const) {
		createNodeRun(db, {
			node_run_id: nodeRunId,
			flow_run_id: flowRunId,
			graph_node_id: graphNodeId,
			status: "ready",
			created_at: operationFilterAt(baseSecond + 3),
		});
		startNodeRun(db, nodeRunId, operationFilterAt(baseSecond + 4));
	}
	createActorConversation(db, {
		actor_id: actorId,
		actor_kind: successful ? "captain" : "ordinary",
		parent_actor_id: successful ? undefined : "actor_matrix_a",
		conversation_id: conversationId,
		created_at: operationFilterAt(baseSecond + 5),
	});
	db.transaction((tx) => {
		const input = appendAcceptedItemInTx(tx, {
			item_id: `item_input_${suffix}`,
			conversation_id: conversationId,
			item_kind: "user_input",
			text_body: `Run ${suffix}.`,
			created_at: operationFilterAt(baseSecond + 6),
		});
		createTurnInTx(tx, {
			turn_id: turnId,
			conversation_id: conversationId,
			input_item_id: input.item_id,
			actor_id: actorId,
			node_run_id: aiNodeRunId,
			created_at: operationFilterAt(baseSecond + 7),
		});
	});
	startTurn(db, turnId, operationFilterAt(baseSecond + 8));
	startModelCall(db, {
		model_call_id: modelCallId,
		turn_id: turnId,
		provider_id: providerId,
		model_id: modelId,
		created_at: operationFilterAt(baseSecond + 9),
	});
	const modelResponse = completeModelCall(
		db,
		successful
			? {
					model_call_id: modelCallId,
					responses: [
						{
							item_id: `item_tool_call_${suffix}`,
							item_kind: "tool_call",
							json_body: {
								model_tool_call_id: `call_${suffix}`,
								tool_id: toolId,
								arguments_json: { suffix },
							},
						},
					],
					terminal_at: operationFilterAt(baseSecond + 10),
				}
			: {
					model_call_id: modelCallId,
					outcome: "failure",
					operation_status: "crashed",
					error: { code: "matrix_failure" },
					terminal_at: operationFilterAt(baseSecond + 10),
				},
	);
	if (successful) {
		startToolInvocation(db, {
			tool_invocation_id: modelToolId,
			tool_id: toolId,
			source: {
				model_call_id: modelCallId,
				tool_call_item_id: modelResponse.item_ids[0] as string,
			},
			created_at: operationFilterAt(baseSecond + 11),
		});
		completeTestModelToolInvocation(db, {
			tool_invocation_id: modelToolId,
			outcome: "denied",
			tool_result: {
				ok: false,
				summary: "Matrix tool invocation was denied.",
				modelText: "Matrix tool invocation was denied.",
				error: {
					code: "matrix_failure",
					message: "Matrix tool invocation was denied.",
					retryable: false,
				},
			},
			terminal_at: operationFilterAt(baseSecond + 12),
		});
		startNodeRun(db, aiNodeRunId, operationFilterAt(baseSecond + 13));
		startTurn(db, turnId, operationFilterAt(baseSecond + 14));
	} else {
		startToolInvocation(db, {
			tool_invocation_id: directToolId,
			tool_id: toolId,
			direct: { node_run_id: toolNodeRunId, input: { suffix } },
			created_at: operationFilterAt(baseSecond + 11),
		});
		completeToolInvocation(db, {
			tool_invocation_id: directToolId,
			outcome: "failure",
			operation_status: "crashed",
			error: { code: "matrix_failure" },
			terminal_at: operationFilterAt(baseSecond + 12),
		});
	}
	startTypeScriptExecution(db, {
		typescript_execution_id: typeScriptId,
		node_run_id: typeScriptNodeRunId,
		input: { suffix, primary: true },
		created_at: operationFilterAt(baseSecond + 15),
	});
	completeTypeScriptExecution(db, {
		typescript_execution_id: typeScriptId,
		outcome: successful ? "success" : "failure",
		result: successful ? { value: 1 } : undefined,
		terminal_at: operationFilterAt(baseSecond + 16),
	});
	startTypeScriptExecution(db, {
		typescript_execution_id: typeScriptPeerId,
		node_run_id: typeScriptPeerNodeRunId,
		input: { suffix, primary: false },
		created_at: operationFilterAt(baseSecond + 17),
	});
	if (successful) {
		completeTypeScriptExecution(db, {
			typescript_execution_id: typeScriptPeerId,
			outcome: "failure",
			diagnostics: [{ code: "matrix_peer_failure" }],
			terminal_at: operationFilterAt(baseSecond + 18),
		});
		terminalizeTurn(db, {
			turn_id: turnId,
			status: "completed",
			terminal_at: operationFilterAt(baseSecond + 19),
		});
		for (const nodeRunId of [
			aiNodeRunId,
			toolNodeRunId,
			typeScriptNodeRunId,
			typeScriptPeerNodeRunId,
		]) {
			completeNodeWithoutResult(
				db,
				nodeRunId,
				operationFilterAt(baseSecond + 20),
			);
		}
		terminalizeFlowRun(db, {
			flow_run_id: flowRunId,
			status: "succeeded",
			terminal_at: operationFilterAt(baseSecond + 21),
		});
	}
	return {
		actorId,
		conversationId,
		turnId,
		graphSnapshotId,
		flowRunId: flowRunId,
		aiGraphNodeId,
		aiNodeRunId,
		typeScriptGraphNodeId,
		typeScriptNodeRunId,
		modelCallId,
		modelToolId,
		directToolId,
		typeScriptId,
		typeScriptPeerId,
		providerId,
		modelId,
		toolId,
	};
}

function operationFilterAt(second: number): string {
	return new Date(Date.UTC(2026, 8, 4, 13, 0, second)).toISOString();
}
