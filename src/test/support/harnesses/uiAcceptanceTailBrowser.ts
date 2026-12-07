import { graphSourceArgs } from "../builders/graphSource";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AdapterStreamInput, ModelStreamEvent } from "../../../model";
import {
	graphDraft,
	StabilizationAdapter,
	StabilizationBrowserHarness,
} from "./uiStabilizationBrowser";

export const TAIL_PROMPTS = {
	search:
		"Find every TAIL_MARKER match in tail-search.txt, then search for NO_SUCH_TAIL_MARKER.",
	agent: "Delegate inspection of task-note.txt to one ordinary Agent.",
	graph: "Create the Long output acceptance Graph.",
	other: "Create the Other acceptance Graph.",
};
export const LONG_OUTPUT = `# Long output acceptance\n\n${"Long report with readable words. ".repeat(100)}\n\n\`\`\`json\n${JSON.stringify({ description: "long-output-segment-".repeat(120), final: "TAIL_OUTPUT_END" }, null, 2)}\n\`\`\``;

/** Only model responses are supplied. Tools, Graphs and output facts use the real runtime. */
class TailAdapter extends StabilizationAdapter {
	private tailCounts = new Map<string, number>();
	override async *stream(
		input: AdapterStreamInput,
	): AsyncIterable<ModelStreamEvent> {
		this.requests.push({
			at: new Date().toISOString(),
			call: input.call_context,
			request: structuredClone(input.request),
		});
		const p = input.request.provenance;
		const key = p.turn_id ?? p.node_run_id ?? p.actor_id ?? "captain";
		const count = this.tailCounts.get(key) ?? 0;
		this.tailCounts.set(key, count + 1);
		const prompt =
			input.request.input.filter((item) => item.role_hint === "user").at(-1)
				?.text ?? "";
		const tool = (id: string, args: unknown): ModelStreamEvent => ({
			kind: "tool_call_completed",
			tool_call: {
				tool_call_id: `tail_${this.requests.length}_${count}`,
				tool_id: id,
				arguments_json: JSON.parse(JSON.stringify(args)),
			},
		});
		const text = (value: string): ModelStreamEvent => ({
			kind: "text_delta",
			text: value,
		});
		let event: ModelStreamEvent;
		if (p.graph_node_id)
			event = tool("tool:ai_node.complete", { text: LONG_OUTPUT });
		else if (p.actor_id && p.actor_id !== "actor_captain")
			event = count
				? text("Tail Agent inspected the real note.")
				: tool("tool:file.read", { path: "task-note.txt" });
		else if (prompt.includes(TAIL_PROMPTS.search))
			event =
				count < 2
					? tool("tool:search.grep", {
							query: count ? "NO_SUCH_TAIL_MARKER" : "TAIL_MARKER",
							include: ["tail-search.txt"],
						})
					: text("Tail matching and empty searches completed.");
		else if (prompt.includes(TAIL_PROMPTS.agent))
			event = count
				? text("Tail delegation completed.")
				: tool("tool:agent.spawn", {
						prompt: "Inspect task-note.txt and report its real content.",
						target: { kind: "new" },
					});
		else if (
			prompt.includes(TAIL_PROMPTS.graph) ||
			prompt.includes(TAIL_PROMPTS.other)
		) {
			const name = prompt.includes(TAIL_PROMPTS.other)
				? "Other acceptance Graph"
				: "Long output acceptance Graph";
			event = count
				? text(`${name} is ready.`)
				: tool("tool:graph.create", graphSourceArgs({
							name,
							execution_profile: {
								rerun: "safe",
								recovery: "restart",
								reason: "Read-only local acceptance.",
							},
							draft_graph: graphDraft(),
					}));
		} else throw new Error(`Unexpected tail ModelRequest: ${prompt}`);
		for (const item of [
			event,
			{
				kind: "completed",
				response: { status: "completed", stop_reason: "stop" },
			} as const,
		]) {
			this.outputs.push({ call: input.call_context, event: item });
			yield item;
		}
	}
}

export class TailBrowserHarness extends StabilizationBrowserHarness {
	override readonly adapter = new TailAdapter();
	override async start() {
		await super.start();
		await writeFile(
			join(this.workspace, "tail-search.txt"),
			Array.from(
				{ length: 30 },
				(_, index) => `line ${index + 1}: before TAIL_MARKER after`,
			).join("\n"),
		);
	}
}
