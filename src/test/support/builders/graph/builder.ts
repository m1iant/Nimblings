import type {
	InputGuardConfig,
	JsonValue,
	OutputGuardConfig,
	RequestedAbilityPolicy,
} from "../../../../core";
import type {
	AINodeConfig,
	DecisionNodeConfig,
	DraftGraph,
	EdgeCondition,
	GraphContract,
	GraphEdge,
	GraphNode,
	GraphIncomingContract,
	InputNodeConfig,
	ShellNodeConfig,
	ToolNodeConfig,
	TypeScriptNodeConfig,
} from "../../../../graph";

export type GraphFixtureBuilderInput = {
	contract?: Partial<GraphContract>;
};

export type AINodeBuilderInput = {
	label?: string;
	initial_prompt: string;
	data_schema?: AINodeConfig["data_schema"];
	context_mode: "fresh" | "fork_captain";
	conversation_scope?: AINodeConfig["conversation_scope"];
	teammate_ref?: { teammateId: string };
	completion_fixture_id?: string;
	incoming_contract?: GraphIncomingContract;
	input_guard?: InputGuardConfig;
	output_guard?: OutputGuardConfig;
};

export type OutputNodeBuilderInput = {
	label?: string;
	format?: "plain_text" | "json";
	incoming_contract?: GraphIncomingContract;
};

export type InputNodeBuilderInput = {
	label?: string;
	prompt?: string;
	answer_label?: string;
	incoming_contract?: GraphIncomingContract;
};

export type DecisionNodeBuilderInput = {
	label?: string;
	code: string;
	incoming_contract?: GraphIncomingContract;
	input_guard?: InputGuardConfig;
	output_guard?: OutputGuardConfig;
};

export type TypeScriptNodeBuilderInput = {
	label?: string;
	code?: string;
	reads_variables?: string[];
	writes_variables?: string[];
	incoming_contract?: GraphIncomingContract;
	input_guard?: InputGuardConfig;
	output_guard?: OutputGuardConfig;
};

export type ToolNodeBuilderInput = {
	label?: string;
	tool_name: string;
	input_template?: string;
	input?: JsonValue;
	ability_request?: RequestedAbilityPolicy;
	incoming_contract?: GraphIncomingContract;
	input_guard?: InputGuardConfig;
	output_guard?: OutputGuardConfig;
};

export type ShellNodeBuilderInput = {
	label?: string;
	command?: string;
	shell?: string;
	cwd?: string;
	timeout_ms?: number;
	reads_variables?: string[];
	nonzero_exit?: "fail" | "result";
	ability_request?: RequestedAbilityPolicy;
	incoming_contract?: GraphIncomingContract;
	input_guard?: InputGuardConfig;
	output_guard?: OutputGuardConfig;
};

export class GraphFixtureBuilder {
	private readonly contract: GraphContract;
	private readonly nodes: GraphNode[] = [];
	private readonly edges: GraphEdge[] = [];

	constructor(input: GraphFixtureBuilderInput = {}) {
		this.contract = {
			variables: input.contract?.variables ?? [],
			teammate_refs: input.contract?.teammate_refs ?? [],
		};
	}

	start(graphNodeId = "start", label = "Start"): this {
		return this.node(graphNodeId, "StartNode", {}, label);
	}

	end(graphNodeId = "end", label = "End"): this {
		return this.node(graphNodeId, "EndNode", {}, label);
	}

	aiNode(graphNodeId: string, input: AINodeBuilderInput): this {
		const config: AINodeConfig = {
			initial_prompt: input.initial_prompt,
			context_mode: input.context_mode,
			...(input.data_schema ? { data_schema: input.data_schema } : {}),
			...(input.conversation_scope ? { conversation_scope: input.conversation_scope } : {}),
		};
		return this.node(graphNodeId, "AINode", config, input.label, input, {
			...(input.teammate_ref ? { teammate_ref: input.teammate_ref } : {}),
		});
	}

	outputNode(graphNodeId: string, input: OutputNodeBuilderInput = {}): this {
		return this.node(
			graphNodeId,
			"OutputNode",
			{
				format: input.format ?? "plain_text",
			},
			input.label ?? "Output",
			input,
		);
	}

	inputNode(graphNodeId: string, input: InputNodeBuilderInput = {}): this {
		const config: InputNodeConfig = {};
		if (input.prompt !== undefined) config.prompt = input.prompt;
		if (input.answer_label !== undefined)
			config.answer_label = input.answer_label;
		return this.node(
			graphNodeId,
			"InputNode",
			config,
			input.label ?? "Input",
			input,
		);
	}

	decisionNode(graphNodeId: string, input: DecisionNodeBuilderInput): this {
		const config: DecisionNodeConfig = { code: input.code };
		return this.node(
			graphNodeId,
			"DecisionNode",
			config,
			input.label ?? "Decision",
			input,
		);
	}

	typeScriptNode(
		graphNodeId: string,
		input: TypeScriptNodeBuilderInput = {},
	): this {
		const config: TypeScriptNodeConfig = {};
		if (input.code !== undefined) config.code = input.code;
		if (input.reads_variables !== undefined)
			config.reads_variables = input.reads_variables;
		if (input.writes_variables !== undefined)
			config.writes_variables = input.writes_variables;
		return this.node(
			graphNodeId,
			"TypeScriptNode",
			config,
			input.label ?? "TypeScript",
			input,
		);
	}

	toolNode(graphNodeId: string, input: ToolNodeBuilderInput): this {
		const config: ToolNodeConfig = { tool_name: input.tool_name };
		if (input.input_template !== undefined)
			config.input_template = input.input_template;
		if (input.input !== undefined) config.input = input.input;
		return this.node(
			graphNodeId,
			"ToolNode",
			config,
			input.label ?? "Tool",
			input,
		);
	}

	shellNode(graphNodeId: string, input: ShellNodeBuilderInput = {}): this {
		const config: ShellNodeConfig = {};
		if (input.command !== undefined) config.command = input.command;
		if (input.shell !== undefined) config.shell = input.shell;
		if (input.cwd !== undefined) config.cwd = input.cwd;
		if (input.timeout_ms !== undefined) config.timeout_ms = input.timeout_ms;
		if (input.reads_variables !== undefined) config.reads_variables = input.reads_variables;
		if (input.nonzero_exit !== undefined) config.nonzero_exit = input.nonzero_exit;
		return this.node(
			graphNodeId,
			"ShellNode",
			config,
			input.label ?? "Shell",
			input,
		);
	}

	edge(edgeId: string, fromGraphNodeId: string, toGraphNodeId: string,
		options: Pick<GraphEdge, "condition" | "label" | "input_name"> = {}): this {
		this.addEdge({ edge_id: edgeId, kind: "execution", from: { graph_node_id: fromGraphNodeId }, to: { graph_node_id: toGraphNodeId }, ...Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined)) });
		return this;
	}

	build(): DraftGraph {
		this.assertWellFormedFixture();
		return {
			contract: this.contract,
			nodes: this.nodes.map((node) => ({ ...node })),
			edges: this.edges.map((edge) => copyEdge(edge)),
		};
	}

	private node(
		graphNodeId: string,
		kind: GraphNode["kind"],
		config: GraphNode["config"],
		label?: string,
		guardFields: {
			ability_request?: RequestedAbilityPolicy;
			incoming_contract?: GraphIncomingContract;
			input_guard?: InputGuardConfig;
			output_guard?: OutputGuardConfig;
		} = {},
		nodeFields: { teammate_ref?: { teammateId: string } } = {},
	): this {
		if (this.nodes.some((node) => node.graph_node_id === graphNodeId)) {
			throw new Error(`Duplicate graph node id: ${graphNodeId}`);
		}

		const node = {
			graph_node_id: graphNodeId,
			kind,
			config,
		} as GraphNode;
		if (label !== undefined) {
			node.label = label;
		}
		if (guardFields.ability_request !== undefined)
			node.ability_request = guardFields.ability_request;
		if (guardFields.incoming_contract !== undefined)
			node.incoming_contract = guardFields.incoming_contract;
		if (guardFields.input_guard !== undefined)
			node.input_guard = guardFields.input_guard;
		if (guardFields.output_guard !== undefined)
			node.output_guard = guardFields.output_guard;
		if (kind === "AINode" && nodeFields.teammate_ref !== undefined) {
			(node as Extract<GraphNode, { kind: "AINode" }>).teammate_ref =
				nodeFields.teammate_ref;
		}
		this.nodes.push(node);
		return this;
	}

	private addEdge(edge: GraphEdge): void {
		if (this.edges.some((existing) => existing.edge_id === edge.edge_id)) {
			throw new Error(`Duplicate graph edge id: ${edge.edge_id}`);
		}
		this.edges.push(edge);
	}

	private assertWellFormedFixture(): void {
		const nodeIds = new Set(this.nodes.map((node) => node.graph_node_id));
		const startCount = this.nodes.filter(
			(node) => node.kind === "StartNode",
		).length;
		const endCount = this.nodes.filter(
			(node) => node.kind === "EndNode",
		).length;

		if (startCount !== 1) {
			throw new Error(`Expected exactly one StartNode, found ${startCount}`);
		}
		if (endCount === 0) {
			throw new Error("Expected at least one EndNode");
		}

		for (const edge of this.edges) {
			if (!nodeIds.has(edge.from.graph_node_id)) {
				throw new Error(
					`Edge ${edge.edge_id} references missing source node ${edge.from.graph_node_id}`,
				);
			}
			if (!nodeIds.has(edge.to.graph_node_id)) {
				throw new Error(
					`Edge ${edge.edge_id} references missing target node ${edge.to.graph_node_id}`,
				);
			}
			if (edge.from.graph_node_id === edge.to.graph_node_id) {
				throw new Error(`Edge ${edge.edge_id} is a self-loop`);
			}
		}
	}
}

export function createGraphFixtureBuilder(
	input: GraphFixtureBuilderInput = {},
): GraphFixtureBuilder {
	return new GraphFixtureBuilder(input);
}

function copyEdge(edge: GraphEdge): GraphEdge {
	return { ...edge, from: { ...edge.from }, to: { ...edge.to }, ...(edge.condition ? { condition: { ...edge.condition } } : {}) };
}
