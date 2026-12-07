import { describe, expect, it } from "vitest";
import { AINodeEditRejectedError, buildAINodeEdit } from "../../../../../server/graphs/graphAINodeEdit";
import type { GraphPreviewRecord } from "../../../../../server/bootstrap/contextTypes";
import { parseGraphSource } from "../../../../../graph";

const plainSource = `name: Write and review
execution_profile: {rerun: safe, recovery: restart, reason: Each step rewrites its own file.}
teammates: [editor]
nodes:
  start_1: {kind: StartNode, label: Begin}
  # The writer drafts the text.
  write_1:
    kind: AINode
    label: Write the draft
    teammate: writer
    initial_prompt: |
      Write the draft into draft.md. Complete with text: the path.
  review_1:
    kind: AINode
    label: Review the draft
    initial_prompt: |
      Review draft.md. Complete with text: what to change.
  end_1: {kind: EndNode, label: Done}
edges:
  start_1 > write_1:
  write_1 > review_1:
  review_1 > end_1:
`;

const templateSource = `name: One lane
execution_profile: {rerun: safe, recovery: restart, reason: The lane rewrites its own file.}
templates:
  lane:
    nodes:
      work_<%_n_%>:
        kind: AINode
        label: Lane <%_n_%> does its part
        initial_prompt: |
          Do part <%_n_%>. Complete with text: what you did.
    edges:
      start_1 > work_<%_n_%>:
      work_<%_n_%> > end_1:
uses:
  lane: [{}]
nodes:
  start_1: {kind: StartNode, label: Begin}
  end_1: {kind: EndNode, label: Done}
edges: {}
`;

/** A saved Preview as the store reads it back, from source text (or, with withoutSource, as an older Graph saved without). */
function preview(source: string, options: { withoutSource?: boolean } = {}): GraphPreviewRecord {
	const parsed = parseGraphSource(source);
	if (!parsed.ok) throw new Error(JSON.stringify(parsed.diagnostics));
	return {
		name: parsed.revision.name,
		execution_profile: parsed.revision.execution_profile,
		draft_graph: parsed.revision.draft_graph,
		...(options.withoutSource ? {} : { source_text: source }),
	} as unknown as GraphPreviewRecord;
}

const node = (revision: { draft_graph: { nodes: readonly { graph_node_id: string }[] } }, id: string) =>
	revision.draft_graph.nodes.find((each) => each.graph_node_id === id) as Record<string, any> | undefined;

describe("a person's AINode change on the Graph page", () => {
	it("writes the task and Teammate into the node's own entry and leaves the rest of the source as written", () => {
		const built = buildAINodeEdit(preview(plainSource), "write_1", { initial_prompt: "Write a short draft.\n\nKeep it under 200 words.", teammate_id: "author" });
		expect(built.changed).toEqual(["initial_prompt", "teammate"]);
		expect(built.source_text).toBe(plainSource
			.replace("    teammate: writer\n", "    teammate: author\n")
			.replace("      Write the draft into draft.md. Complete with text: the path.\n", "      Write a short draft.\n\n      Keep it under 200 words.\n")
			.replace("    initial_prompt: |\n      Write a short", "    initial_prompt: |-\n      Write a short"));
		expect(node(built.revision, "write_1")).toMatchObject({ teammate_ref: { teammateId: "author" }, config: { initial_prompt: "Write a short draft.\n\nKeep it under 200 words." } });
		expect(built.revision.draft_graph.contract.teammate_refs.map((ref) => ref.teammateId).sort()).toEqual(["author", "editor"]);
		const reread = parseGraphSource(built.source_text!);
		expect(reread.ok && reread.revision).toEqual(built.revision);
	});

	it("binds a Teammate next to the node's name and unbinds it again, keeping a Teammate the source lists on its own", () => {
		const bound = buildAINodeEdit(preview(plainSource), "review_1", { teammate_id: "editor" });
		expect(bound.source_text).toContain("    label: Review the draft\n    teammate: editor\n    initial_prompt: |");
		expect(bound.changed).toEqual(["teammate"]);
		const unbound = buildAINodeEdit(preview(plainSource), "write_1", { teammate_id: null });
		expect(unbound.source_text).not.toContain("teammate: writer");
		expect(node(unbound.revision, "write_1")?.teammate_ref).toBeUndefined();
		// writer was only bound by this node and goes; editor is listed under teammates and stays.
		expect(unbound.revision.draft_graph.contract.teammate_refs.map((ref) => ref.teammateId)).toEqual(["editor"]);
		expect(unbound.source_text).toContain("# The writer drafts the text.");
	});

	it("writes the whole Graph out with its templates expanded when the node comes from a template", () => {
		const built = buildAINodeEdit(preview(templateSource), "work_1", { initial_prompt: "Do part 1 only." });
		expect(built.templates_expanded).toBe(true);
		expect(built.source_text).not.toContain("templates:");
		expect(built.source_text).toContain("  work_1:");
		const reread = parseGraphSource(built.source_text!);
		expect(reread.ok && node(reread.revision, "work_1")?.config.initial_prompt).toBe("Do part 1 only.");
		expect(reread.ok && reread.revision.draft_graph.edges.map((edge) => edge.edge_id).sort())
			.toEqual(preview(templateSource).draft_graph.edges.map((edge) => edge.edge_id).sort());
	});

	it("keeps a Teammate the source lists under teammates when its last template node is unbound", () => {
		const declared = templateSource
			.replace("execution_profile:", "teammates: [writer]\nexecution_profile:")
			.replace("        label: Lane <%_n_%> does its part\n", "        label: Lane <%_n_%> does its part\n        teammate: writer\n");
		const built = buildAINodeEdit(preview(declared), "work_1", { teammate_id: null });
		expect(built.templates_expanded).toBe(true);
		expect(built.revision.draft_graph.contract.teammate_refs.map((ref) => ref.teammateId)).toEqual(["writer"]);
		expect(built.source_text).toMatch(/^teammates:(?: \[writer\]|\n  - writer)$/m);
	});

	it("keeps that list through a task edit that expands the templates, so a later unbind still keeps writer", () => {
		const declared = templateSource
			.replace("execution_profile:", "teammates: [writer]\nexecution_profile:")
			.replace("        label: Lane <%_n_%> does its part\n", "        label: Lane <%_n_%> does its part\n        teammate: writer\n");
		const first = buildAINodeEdit(preview(declared), "work_1", { initial_prompt: "Do part 1 only." });
		expect(first.source_text).toContain("teammates: [writer]");
		const next = { ...preview(declared), draft_graph: first.revision.draft_graph, source_text: first.source_text } as GraphPreviewRecord;
		const unbound = buildAINodeEdit(next, "work_1", { teammate_id: null });
		expect(unbound.revision.draft_graph.contract.teammate_refs.map((ref) => ref.teammateId)).toEqual(["writer"]);
		expect(unbound.source_text).toMatch(/^teammates:(?: \[writer\]|\n  - writer)$/m);
	});

	it("leaves a Graph saved without source text without it, and keeps a Teammate it declared without a node", () => {
		const base = preview(plainSource, { withoutSource: true });
		const built = buildAINodeEdit(base, "write_1", { teammate_id: "author" });
		expect(built.source_text).toBeUndefined();
		expect(built.revision.draft_graph.contract.teammate_refs.map((ref) => ref.teammateId).sort()).toEqual(["author", "editor"]);
	});

	it("refuses a Teammate for a node that starts a new Conversation at each visit, and a change that changes nothing", () => {
		const visit = preview(plainSource.replace("      Review draft.md. Complete with text: what to change.\n", "      Review draft.md. Complete with text: what to change.\n    conversation_scope: visit\n"));
		expect(() => buildAINodeEdit(visit, "review_1", { teammate_id: "editor" })).toThrow(AINodeEditRejectedError);
		expect(buildAINodeEdit(visit, "review_1", { initial_prompt: "Review it again." }).changed).toEqual(["initial_prompt"]);
		expect(() => buildAINodeEdit(preview(plainSource), "write_1", { teammate_id: "writer", initial_prompt: "Write the draft into draft.md. Complete with text: the path.\n" }))
			.toThrow("Nothing changed");
		expect(() => buildAINodeEdit(preview(plainSource), "missing_1", { teammate_id: null })).toThrow(AINodeEditRejectedError);
	});
});
