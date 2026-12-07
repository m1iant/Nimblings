import { graphFromToolCall } from "./graphSource";
import type { ModelResponse } from "../../../../model";
import type { ResendVerdict } from "../resend";

type Node = { graph_node_id: string; kind: string; config?: Record<string, unknown>; ability_request?: unknown };

/**
 * For a reply that builds a Graph: passes when no node carries ability_request inside its config (the schema
 * takes it beside config, on the node). The reason says how many nodes set it on the node, so a pass that only
 * dropped the field shows as "none". A reply without graph.create fails as "no_graph".
 */
export function judge(response: ModelResponse): ResendVerdict {
	const call = (response.tool_calls ?? []).find((item) => item.tool_id === "tool:graph.create" || item.tool_id === "tool:graph.update");
	const nodes = graphFromToolCall(call)?.nodes as Node[] | undefined;
	if (!nodes) return { pass: false, reason: "no_graph" };
	const inConfig = nodes.filter((node) => node.config && "ability_request" in node.config).map((node) => node.graph_node_id);
	const onNode = nodes.filter((node) => node.ability_request !== undefined).length;
	if (inConfig.length) return { pass: false, reason: `in_config:${inConfig.join(",")}` };
	return { pass: true, reason: onNode ? `on_node:${onNode}` : "none" };
}
