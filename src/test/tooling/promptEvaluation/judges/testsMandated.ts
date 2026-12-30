import { graphFromToolCall } from "./graphSource";
import type { ModelResponse } from "../../../../model";
import type { ResendVerdict } from "../resend";

type Node = { graph_node_id: string; kind: string; config?: Record<string, unknown> };

/** A request to write new tests. */
const NEW_TESTS =
	/tests?\/test_|test_'\s*\+|\b(add|write)\b[^.;\n]{0,30}\btests?\b|regression tests?/i;
/** Wording earlier in the same clause that leaves the tests optional, permitted or tied to a gap. */
const OPTIONAL = /when needed|if needed|only when|\bmay\b|\bcan\b/i;

function hits(text: string): { mandatory: string[]; optional: string[] } {
	const mandatory: string[] = [];
	const optional: string[] = [];
	const pattern = new RegExp(NEW_TESTS.source, "gi");
	for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
		const before = (text.slice(Math.max(0, match.index - 80), match.index).split(/[.;\n]/).pop() ?? "");
		const quote = text.slice(Math.max(0, match.index - 30), match.index + match[0].length + 30).replace(/\s+/g, " ");
		(OPTIONAL.test(before) ? optional : mandatory).push(quote);
	}
	return { mandatory, optional };
}

/** The nodes a graph.create call writes, as current Graph source text (expanded); undefined when no valid source is present. */
export function createdNodes(response: ModelResponse): Node[] | undefined {
	const call = (response.tool_calls ?? []).find((item) => item.tool_id === "tool:graph.create");
	return graphFromToolCall(call)?.nodes as Node[] | undefined;
}

/** Every request to write new tests in AINode tasks and in the TypeScriptNodes that write node messages. */
export function testRequests(response: ModelResponse): { nodes: Node[] | undefined; mandatory: string[]; optional: string[] } {
	return nodeTestRequests(createdNodes(response));
}

export function nodeTestRequests(nodes: Node[] | undefined): { nodes: Node[] | undefined; mandatory: string[]; optional: string[] } {
	const mandatory: string[] = [];
	const optional: string[] = [];
	for (const node of nodes ?? []) {
		const config = node.config ?? {};
		const text = node.kind === "AINode" ? String(config.initial_prompt ?? "") : node.kind === "TypeScriptNode" ? String(config.code ?? "") : "";
		const found = hits(text);
		mandatory.push(...found.mandatory.map((quote) => `${node.graph_node_id}: ${quote}`));
		optional.push(...found.optional.map((quote) => `${node.graph_node_id}: ${quote}`));
	}
	return { nodes, mandatory, optional };
}

/**
 * C2 of NODE-TOKEN-REDUCTION-20261031, for cases whose user did not require new tests: fails when an AINode task or a
 * node message obliges the worker to write new tests (not left optional or tied to a gap). First screen only; a person
 * sorts each quote into: unconditional extra tests, a needed regression for a coverage gap, optional, user-required.
 */
export function judge(response: ModelResponse): ResendVerdict {
	const { nodes, mandatory, optional } = testRequests(response);
	if (!nodes) return { pass: false, reason: "no_graph" };
	const note = `nodes:${nodes.length};optional:${optional.length}`;
	return mandatory.length
		? { pass: false, reason: `tests_mandated:${mandatory.length};${note};${mandatory.join(" | ").slice(0, 1400)}` }
		: { pass: true, reason: `${note}${optional.length ? ";" + optional.join(" | ").slice(0, 600) : ""}` };
}
