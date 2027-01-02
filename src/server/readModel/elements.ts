import {
	listActors,
	listConversations,
	listConversationTurns,
	listFlowRuns,
	listGraphs,
	listSidebarNimblingActorIds,
	readConversation,
	readGraphSync,
	readGraphVersion,
} from "../../storage";
import { readTeammate } from "../settings/teammateCommands";
import { readCommandDetail } from "../runtime/commandPages";
import type { AppServerContext } from "../bootstrap/contextTypes";
import { readConversationTurnPage } from "../conversations/conversationTurnPages";
import {
	teammateElementPage,
	conversationElementPage,
	conversationTurnElementPage,
	readActorElementPage,
	readCaptainPage,
} from "./elementAgentPages";
import type {
	ElementPageDTO,
	ElementPageRouteParams,
	ElementPageRouteResponse,
	ElementTreeDTO,
	ElementTreeNodeDTO,
	ElementTreeRouteParams,
	ElementTreeRouteResponse,
} from "./elementContracts";
import { flowRunElementPage, graphVersionElementPage, operationElementPage } from "./elementGraphPages";
import { type ParsedElementId, parseElementId, ROOT_ELEMENT_ID } from "./elementIds";
import { parseMcpRuntimeElementId, readMcpRuntimeElementPage, readMcpRuntimeElementTreeNodes } from "./elementMcpRuntime";
import {
	commandElementPage,
	messageElementPage,
	readInputRequestElementPage,
	readOutputNodeEmissionElementPage,
} from "./elementRecordPages";
import { parseSkillCatalogElementId, readSkillCatalogElementPage, readSkillCatalogElementTreeNodes } from "./elementSkillCatalog";
import {
	buildActorTreeNodes,
	conversationTreeNode,
	conversationTurnTreeNode,
	flowRunTreeNode,
	graphTreeNode,
	readTeammateElementTreeNodes,
	readTurnMarkerStatus,
	captainTreeNode,
	selectCaptainConversation,
} from "./elementTreeNodes";
import { readMessageDetail } from "../conversations/messagePages";
import { readActorModelSelection } from "../settings/modelSelection";
import { readOperationDetail } from "../operations/operationShell";
import { readFlowRunPage, readGraphVersionPage } from "../flowRuns/graphAndRunPages";
import { latestTimestamp } from "./readTimestamps";

export async function readElementTree(
	context: AppServerContext,
	options: Readonly<{ navigationOnly?: boolean }> = {},
): Promise<ElementTreeDTO> {
	const [conversations, conversationTurns, graphs, flowRuns, actors] =
		await Promise.all([
			listConversations(context.db),
			listConversationTurns(context.db),
			listGraphs(context.db),
			listFlowRuns(context.db),
			listActors(context.db),
		]);
	const skillCatalogTree = await readSkillCatalogElementTreeNodes(context);
	const mcpRuntimeTree = await readMcpRuntimeElementTreeNodes(context);
	const teammateTreeNodes = await readTeammateElementTreeNodes(context);

	const captainConversation = selectCaptainConversation(conversations);
	const root = captainTreeNode(context, captainConversation, conversationTurns);
	const actorSelections = new Map(await Promise.all(actors.map(async (actor) => [actor.actor_id,
		await readActorModelSelection(context, actor),
	] as const)));
	if (captainConversation?.owner_actor_id) root.model_selection = actorSelections.get(captainConversation.owner_actor_id);
	const { actorRoots, byActorId } = buildActorTreeNodes({
		sessionId: context.sessionId,
		root,
		captainConversation: captainConversation,
		actors,
		conversations,
		turns: conversationTurns,
		teammates: teammateTreeNodes,
		modelSelections: actorSelections,
		sidebarNimblingActorIds: new Set(listSidebarNimblingActorIds(context.db)),
		readTurnMarkerStatus: (turn) => readTurnMarkerStatus(context, turn),
	});
	const conversationNodes = new Map<string, ElementTreeNodeDTO>();
	const graphNodes = new Map<string, ElementTreeNodeDTO>();
	const selectedSnapshots = await Promise.all(
		graphs.map(async (graph) => {
			const snapshot = await readGraphVersion(
				context.db,
				graph.selected_snapshot_id,
			);
			if (!snapshot || snapshot.graph_id !== graph.graph_id) {
				throw new Error(
					`Graph ${graph.graph_id} lacks its selected GraphSnapshot.`,
				);
			}
			return snapshot;
		}),
	);
	if (captainConversation) {
		conversationNodes.set(captainConversation.conversation_id, root);
	}

	for (const conversation of conversations) {
		if (conversation.conversation_id === captainConversation?.conversation_id)
			continue;
		const node = conversationTreeNode(context, conversation);
		conversationNodes.set(conversation.conversation_id, node);
		const owner = conversation.owner;
		const parent =
			owner.kind === "actor" ? byActorId.get(owner.actor_id) : undefined;
		node.parent_element_id = parent?.element_id ?? ROOT_ELEMENT_ID;
		(parent ?? root).children?.push(node);
	}

	for (const turn of conversationTurns) {
		const parent = conversationNodes.get(turn.conversation_id) ?? root;
		const node = conversationTurnTreeNode(context, turn, parent.element_id);
		parent.children?.push(node);
	}

	for (const graph of graphs) {
		const selected = selectedSnapshots.find(
			(snapshot) => snapshot.graph_id === graph.graph_id,
		);
		if (!selected) continue;
		const node = graphTreeNode(context, graph, selected);
		graphNodes.set(graph.graph_id, node);
		root.children?.push(node);
	}

	for (const flowRun of flowRuns) {
		const node = flowRunTreeNode(context, flowRun);
		const parent = graphNodes.get(flowRun.graph_id)?.children ?? root.children;
		parent?.push(node);
	}

	root.children?.push(...skillCatalogTree.nodes);
	root.children?.push(...mcpRuntimeTree.nodes);

	const tree: ElementTreeDTO = {
		status: "ok",
		session_id: context.sessionId,
		root_element_id: ROOT_ELEMENT_ID,
		nodes: [root, ...actorRoots, ...teammateTreeNodes],
		updated_at: latestTimestamp([
			...conversations.map((row) => row.closed_at ?? row.created_at),
			...conversationTurns.map(
				(row) => row.terminal_at ?? row.started_at ?? row.created_at,
			),
			...graphs.map((row) => row.updated_at),
			...flowRuns.map((row) => row.updated_at),
			...actors.map((row) => row.updated_at),
			...(skillCatalogTree.updated_at ? [skillCatalogTree.updated_at] : []),
			...(mcpRuntimeTree.updated_at ? [mcpRuntimeTree.updated_at] : []),
		]),
	};
	if (!options.navigationOnly) return tree;
	const active = new Set(conversationTurns.filter(turn => !turn.terminal_at).map(turn => turn.conversation_id));
	const queued = context.db.sqlite.prepare(`
		SELECT DISTINCT target_conversation_id FROM commands
		WHERE status = 'queued' AND target_conversation_id IS NOT NULL
	`).all() as { target_conversation_id: string }[];
	for (const row of queued) active.add(row.target_conversation_id);
	if (active.size) tree.active_conversation_ids = [...active];
	return pruneToNavigationTree(tree);
}

export async function getElementTreeRoute(
	context: AppServerContext,
	params: ElementTreeRouteParams,
): Promise<ElementTreeRouteResponse> {
	if (params.sessionId !== context.sessionId) {
		return {
			http_status: 404,
			body: {
				status: "not_found",
				session_id: params.sessionId,
			},
		};
	}

	const body = await readElementTree(context, params.options);
	return { http_status: 200, body };
}

function pruneToNavigationTree(tree: ElementTreeDTO): ElementTreeDTO {
	const prune = (node: ElementTreeNodeDTO): ElementTreeNodeDTO | undefined => {
		if (!isNavigationTreeNode(node)) return undefined;
		return {
			...node,
			children: (node.children ?? [])
				.map(prune)
				.filter((child): child is ElementTreeNodeDTO => child !== undefined),
		};
	};
	return {
		...tree,
		nodes: tree.nodes
			.map(prune)
			.filter((node): node is ElementTreeNodeDTO => node !== undefined),
	};
}

function isNavigationTreeNode(node: ElementTreeNodeDTO): boolean {
	return (
		node.kind === "captain_agent" ||
		node.kind === "graph" ||
		node.kind === "flow_run" ||
		node.kind === "graph_node" ||
		node.kind === "actor" ||
		node.kind === "teammate" ||
		node.kind === "nimbling"
	);
}

export async function readElementPage(
	context: AppServerContext,
	elementId: string,
): Promise<ElementPageDTO | null> {
	const skillCatalogTarget = parseSkillCatalogElementId(elementId);
	if (skillCatalogTarget) {
		return readSkillCatalogElementPage(context, elementId, skillCatalogTarget);
	}
	if (parseMcpRuntimeElementId(elementId)) {
		return readMcpRuntimeElementPage(context, elementId);
	}
	const target = parseElementId(elementId);
	if (!target) return null;
	const readPage = ELEMENT_PAGE_READERS[target.kind] as ElementPageReader<
		typeof target.kind
	>;
	return readPage(context, elementId, target);
}

type ElementPageReader<K extends ParsedElementId["kind"]> = (
	context: AppServerContext,
	elementId: string,
	target: Extract<ParsedElementId, { kind: K }>,
) => Promise<ElementPageDTO | null>;

/** One reader per element ID kind (element-ids.ts decides the kind). */
const ELEMENT_PAGE_READERS: {
	[K in ParsedElementId["kind"]]: ElementPageReader<K>;
} = {
	captain_agent: async (context) => readCaptainPage(context),

	actor: async (context, elementId, target) =>
		readActorElementPage(context, elementId, target.actorId),

	teammate: async (context, elementId, target) => {
		if (!context.teammateRegistry) return null;
		const body = await readTeammate(context, {
			teammateId: target.teammateId,
		});
		if (body.status === "not_found") return null;
		return teammateElementPage(context, elementId, body);
	},

	conversation: async (context, elementId, target) => {
		const conversation = await readConversation(context.db, target.conversationId);
		if (!conversation) return null;
		return conversationElementPage(context, elementId, conversation);
	},

	conversation_turn: async (context, elementId, target) => {
		const body = await readConversationTurnPage(
			context,
			target.conversationId,
			target.turnId,
		);
		if (body?.status !== "ok") return null;
		return conversationTurnElementPage(context, elementId, body);
	},

	message: async (context, elementId, target) => {
		const body = readMessageDetail(context, target.messageId);
		if (body.status !== "ok") return null;
		return messageElementPage(context, elementId, body);
	},

	command: async (context, elementId, target) => {
		const body = readCommandDetail(context, target.commandId);
		if (body.status !== "ok") return null;
		return commandElementPage(context, elementId, body);
	},

	input_request: async (context, elementId, target) =>
		readInputRequestElementPage(context, elementId, target.inputRequestId),

	output_node_emission: async (context, elementId, target) =>
		readOutputNodeEmissionElementPage(context, elementId, target.outputEmissionId),

	graph: async (context, elementId, target) => {
		const graph = await readGraphSync(context.db, target.graphId);
		if (!graph || graph.session_id !== context.sessionId) return null;
		const body = await readGraphVersionPage(
			context,
			graph.selected_snapshot_id,
		);
		if (!body) return null;
		return graphVersionElementPage(context, elementId, "graph", body);
	},

	graph_version: async (context, elementId, target) => {
		const body = await readGraphVersionPage(context, target.graphVersionId);
		if (!body) return null;
		return graphVersionElementPage(context, elementId, "graph_version", body);
	},

	flow_run: async (context, elementId, target) => {
		const body = await readFlowRunPage(context, target.flowRunId);
		if (!body) return null;
		return flowRunElementPage(context, elementId, body);
	},

	operation: async (context, elementId, target) => {
		const body = await readOperationDetail(context, target.operationId);
		if (body.status !== "ok") return null;
		return operationElementPage(context, elementId, body);
	},
};

export async function getElementPageRoute(
	context: AppServerContext,
	params: ElementPageRouteParams,
): Promise<ElementPageRouteResponse> {
	if (params.sessionId !== context.sessionId) {
		return {
			http_status: 404,
			body: {
				status: "not_found",
				session_id: params.sessionId,
				element_id: params.elementId,
			},
		};
	}

	const body = await readElementPage(context, params.elementId);
	if (!body) {
		return {
			http_status: 404,
			body: {
				status: "not_found",
				session_id: context.sessionId,
				element_id: params.elementId,
			},
		};
	}
	return { http_status: 200, body };
}
