import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { executeReplayAttempt } from "../engine/runtime";
import { executeHttpReplayAttempt } from "./scenarioHttpReplay";
import { evaluateGallery, readGalleryFacts, type GalleryReleaseFacts } from "./scenarioGalleryFacts";

type Attempt = Parameters<typeof executeReplayAttempt>[0];
type VisualState = "ready" | "pending" | "failed";

/** A fact barrier for this demonstration: never manufacture or order product events. */
export async function waitForGalleryVisual(
	observe: () => VisualState | Promise<VisualState>,
	options: { timeoutMs?: number; now?: () => number; poll?: () => Promise<void> } = {},
) {
	const now = options.now ?? Date.now;
	const deadline = now() + (options.timeoutMs ?? 60_000);
	while (true) {
		const state = await observe();
		if (state === "ready") return;
		if (state === "failed") throw new Error("Gallery visual branch failed before QA failure delivery.");
		if (now() >= deadline) throw new Error("Gallery visual branch did not actually succeed before QA failure delivery.");
		await (options.poll?.() ?? new Promise<void>(resolve => setTimeout(resolve, 25)));
	}
}

/** Only the known QA fail reply is paced; commands, results and state remain native. */
export async function executeGalleryReplayAttempt(input: Attempt) {
	if (input.scenario_input.scenario.scenario_id === "example-1-http-server") return executeHttpReplayAttempt(input);
	if (input.scenario_input.scenario.scenario_id !== "example-2-art-gallery") return executeReplayAttempt(input);
	const failEntries = new Set(input.scenario_input.model_responses.filter(row => row.channel_id === "graph-review-qa" && row.response.tool_calls?.some(call => call.tool_id === "tool:ai_node.fail")).map(row => row.entry_id));
	const previous = input.test_hooks?.before_replay_response_delivery;
	const denials: GalleryReleaseFacts["denied"] = [];
	return executeReplayAttempt({ ...input,
		author_checkpoint_wrapper: {
			capture: () => ({ gallery_denials: denials, upstream: input.author_checkpoint_wrapper?.capture() ?? {} }),
			restore: state => { denials.push(...state.gallery_denials as GalleryReleaseFacts["denied"]); input.author_checkpoint_wrapper?.restore(state.upstream as Record<string, unknown>); },
		}, test_hooks: { ...input.test_hooks,
		execute_action_command: async command => {
			const response = input.test_hooks?.execute_action_command ? await input.test_hooks.execute_action_command(command) : await command.execute(command.request);
			if (command.action.action_id === "gallery-curator-run-denied-03") {
				const result = response as { status?: string; error?: { code?: string } };
				if (result.status !== "failed" || result.error?.code !== "flow_teammates_busy") throw new Error("Gallery Run did not return its actual Teammate-busy rejection.");
				// Admission can reject before a Command is stored. Observe the native response and current event cut.
				const { Database } = await import("bun:sqlite");
				const directory = join(input.binding.owned_paths.session, "sessions");
				for (const name of readdirSync(directory).filter(name => name.endsWith(".sqlite"))) {
					const db = new Database(join(directory,name),{readonly:true});
					try {
						if (!db.query("SELECT 1 FROM node_runs WHERE graph_node_id='verify_build_1'").get()) continue;
						const cut = db.query("SELECT MAX(event_seq) AS seq FROM events").get() as { seq: number };
						denials.push({ code: result.error.code!, reason: JSON.stringify(result.error), observed: cut.seq });
					} finally { db.close(); }
				}
			}
			return response;
		},
		before_product_close: async () => {
			try {
			if (input.mode === "strict") {
				const { Database } = await import("bun:sqlite");
				const directory = join(input.binding.owned_paths.session, "sessions");
				const files = readdirSync(directory).filter(name => name.endsWith(".sqlite")).filter(name => {
					const candidate = new Database(join(directory, name), { readonly: true });
					try { return Boolean(candidate.query("SELECT 1 FROM node_runs WHERE graph_node_id='verify_build_1' LIMIT 1").get()); }
					finally { candidate.close(); }
				});
				if (files.length !== 1) throw new Error("Gallery acceptance requires one actual Gallery Session database.");
				const db = new Database(join(directory, files[0]!), { readonly: true });
				try {
					const facts = readGalleryFacts({ sqlite: db }, input.binding.owned_paths.workspace, denials);
					const failures = evaluateGallery(facts);
					writeFileSync(join(input.artifact_directory, "gallery-facts.json"), JSON.stringify({ facts, failures }, null, 2));
					if (failures.length) throw new Error(`Gallery native acceptance failed: ${failures.join(", ")}`);
				} catch (error) { console.error("Gallery native fact read failed:", error); throw error; } finally { db.close(); }
			}
			} finally { await input.test_hooks?.before_product_close?.(); }
		},
		before_replay_response_delivery: async call => {
			const { Database } = await import("bun:sqlite");
			const ledger = new Database(join(input.artifact_directory, "replay-ledger.sqlite"), { readonly: true });
			let entryId: string | undefined;
			try { entryId = (ledger.query("SELECT response_entry_id FROM replay_model_call_routes WHERE model_call_id=?").get(call.model_call_id) as { response_entry_id?: string } | null)?.response_entry_id; }
			finally { ledger.close(); }
			if (entryId && failEntries.has(entryId)) {
				await waitForGalleryVisual(() => {
					const directory = join(input.binding.owned_paths.session, "sessions");
					for (const name of readdirSync(directory).filter(name => name.endsWith(".sqlite"))) {
						const db = new Database(join(directory, name), { readonly: true });
						try {
							const qa = db.query("SELECT node.flow_run_id FROM model_calls call JOIN turns turn ON turn.turn_id=call.turn_id JOIN node_runs node ON node.node_run_id=turn.node_run_id WHERE call.model_call_id=? AND node.graph_node_id='review_qa_1'").get(call.model_call_id) as { flow_run_id: string } | null;
							if (!qa) continue;
							const visual = db.query("SELECT status FROM node_runs WHERE flow_run_id=? AND graph_node_id='review_visual_1' ORDER BY ready_event_seq DESC LIMIT 1").get(qa.flow_run_id) as { status: string } | null;
							return visual?.status === "succeeded" ? "ready" : visual && ["failed", "cancelled", "interrupted"].includes(visual.status) ? "failed" : "pending";
						} finally { db.close(); }
					}
					throw new Error("Gallery QA call is absent from the attempt-owned product databases.");
				});
			}
			await previous?.(call);
		},
	} });
}
