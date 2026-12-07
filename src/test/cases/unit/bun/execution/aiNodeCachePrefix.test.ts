import { describe, expect, it } from "vitest";
import type { ModelRequest } from "../../../../../model";
import type { JsonValue } from "../../../../../core";
import type { SessionDbHandle } from "../../../../../storage";
import { admitSteer } from "../../../../support/fixtures/steerRuntime.support";
import { createGraphFixtureBuilder } from "../../../../support";
import { teammateDefinition, teammateRegistryFor } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { redesignFixture } from "../../../../support/fixtures/execution/aiNodeRedesign.support";
import { createSkillLoadToolHandlers } from "../../../../../tools";
import { createFakeShellToolHandlers } from "../../../../support/fixtures/tools/fakeShell";

const shape = (request: ModelRequest | undefined) =>
	(request?.input ?? []).map((item) => `${item.layer}|${item.role_hint}|${item.title ?? ""}|${item.text ?? ""}`);
/** What the OpenAI adapter sends as `input`: system and developer items go to `instructions`; the reminder changes every call. */
const conversation = (request: ModelRequest | undefined) => shape({ ...(request as ModelRequest), input: (request?.input ?? [])
	.filter((item) => item.role_hint !== "system" && item.role_hint !== "developer" && item.provenance?.ref !== "runtime-tool-read-progress") });

const completionOnly = { id: "completion_only", profile: "custom", tools: { toolIds: { allow: ["tool:ai_node.complete", "tool:ai_node.fail"] } } } as const;

/** Two nodes run by the same Teammate, the second allowed only to complete; then an unbound node with the same limit. */
function teammateNodesGraph() {
	const draft = createGraphFixtureBuilder({ contract: { variables: [], teammate_refs: [{ teammateId: "reader" }] } }).start("start")
		.aiNode("read", { context_mode: "fresh", initial_prompt: "Read the note.", teammate_ref: { teammateId: "reader" } })
		.aiNode("recall", { context_mode: "fresh", initial_prompt: "Recall the note from memory.", teammate_ref: { teammateId: "reader" } })
		.aiNode("plain", { context_mode: "fresh", initial_prompt: "Say done." })
		.end("end")
		.edge("s", "start", "read").edge("r", "read", "recall").edge("c", "recall", "plain").edge("e", "plain", "end")
		.build();
	for (const node of draft.nodes)
		if (node.graph_node_id === "recall" || node.graph_node_id === "plain") Object.assign(node, { ability_request: completionOnly });
	return draft;
}

function loopGraph(visits: number) {
	return createGraphFixtureBuilder({ contract: { variables: [{ name: "n", type: "number", initial: 0 }], teammate_refs: [] } }).start("start")
		.typeScriptNode("build", { code: `const n = (ctx.variables.get("n") ?? 0) + 1; ctx.variables.set("n", n); return "VISIT_MESSAGE_" + n;`, reads_variables: ["n"], writes_variables: ["n"] })
		.aiNode("worker", { context_mode: "fresh", initial_prompt: "Echo the visit message." })
		.decisionNode("again", { code: `return (ctx.variables.get("n") ?? 0) < ${visits} ? "more" : "done";`, reads_variables: ["n"] } as never)
		.end("end")
		.edge("s", "start", "build").edge("msg", "build", "worker", { input_name: "message" })
		.edge("w", "worker", "again")
		.edge("more", "again", "build", { condition: { kind: "decision_case", value: "more" }, label: "more" })
		.edge("done", "again", "end", { condition: { kind: "decision_case", value: "done" }, label: "done" })
		.build();
}

describe("AINode request prefix across visits", () => {
	it("gives the node task once and one opening line per visit, so each request extends the previous one", async () => {
		const f = await redesignFixture(loopGraph(3), (ignoredRequest, ordinal) => `done ${ordinal}`);
		try {
			await f.run();
			expect(f.adapter.requests).toHaveLength(3);
			const visits = f.adapter.requests.map(conversation);
			visits.forEach((items, index) => {
				// The node task sits once near the start, ahead of every visit.
				const tasks = items.flatMap((item, at) => (item.startsWith("node_tasks|user|Your tasks|") ? [at] : []));
				expect(tasks).toHaveLength(1);
				expect(items[tasks[0]!]).toContain("Echo the visit message.");
				// One opening line per visit so far, each followed by that visit's message.
				const frames = items.flatMap((item, at) => (item === "owning_actor_history|user||Task handed to you: worker." || item === "graph_run_frame|user||Task handed to you: worker." ? [at] : []));
				expect(frames).toHaveLength(index + 1);
				expect(tasks[0]!).toBeLessThan(frames[0]!);
				frames.forEach((frame, visit) => {
					expect(items[frame + 1]).toBe(`owning_actor_history|user||VISIT_MESSAGE_${visit + 1}`);
				});
			});
			// Append-only: each request starts with the whole previous request.
			for (const [earlier, later] of [[visits[0], visits[1]], [visits[1], visits[2]]] as const)
				expect(later?.slice(0, earlier?.length)).toEqual(earlier);
			// The frame Item is stored once per visit and hidden from nothing but the transcript.
			expect(f.db.sqlite.prepare("SELECT count(*) AS n FROM conversation_items WHERE json_extract(json_body,'$.context_kind')='aiNodeVisitFrame'").get()).toEqual({ n: 3 });
		} finally {
			await f.services.agentRuntime.stop();
		}
	});

	it("shows every node its default tools and the same opening line whatever its ability_request allows", async () => {
		const f = await redesignFixture(teammateNodesGraph(), (ignoredRequest, ordinal) => `done ${ordinal}`, {
			extraHandlers: createFakeShellToolHandlers(), teammateRegistry: teammateRegistryFor(teammateDefinition("reader", "You read notes.")),
		});
		try {
			await f.run();
			const [read, recall, plain] = f.adapter.requests;
			const toolIds = (request: ModelRequest | undefined) => (request?.tools ?? []).map((tool) => tool.id);
			// The node's ability_request no longer changes what the Teammate's request lists, so its cached prefix survives.
			expect(toolIds(read)).toContain("tool:shell.exec");
			expect(JSON.stringify(recall?.tools)).toBe(JSON.stringify(read?.tools));
			// The instructions are the same in both nodes, and nothing says what the narrower node may call: its task does.
			const instructions = (request: ModelRequest | undefined) => (request?.input ?? []).filter((item) => item.role_hint === "system" || item.role_hint === "developer").map((item) => item.text);
			expect(instructions(recall)).toEqual(instructions(read));
			const visitLine = (request: ModelRequest | undefined) => request?.input.findLast((item) => item.text.startsWith("Task handed to you: "))?.text ?? "";
			expect(visitLine(recall)).toBe("Task handed to you: recall.");
			expect(visitLine(read)).toBe("Task handed to you: read.");
			// A node without a Teammate also lists its default tools, not only what its ability_request allows.
			expect(toolIds(plain)).toContain("tool:shell.exec");
			expect(visitLine(plain)).toBe("Task handed to you: plain.");
		} finally {
			await f.services.agentRuntime.stop();
		}
	});

	it("does not let different data schemas change a Teammate's instructions between nodes and shows each schema with its node task", async () => {
		const verdict = { type: "object", required: ["verdict"], properties: { verdict: { type: "string", enum: ["PASS", "REVISE"] } }, additionalProperties: false };
		const count = { type: "object", required: ["count"], properties: { count: { type: "number" } }, additionalProperties: false };
		const draft = createGraphFixtureBuilder({ contract: { variables: [], teammate_refs: [{ teammateId: "reader" }] } }).start("start")
			.aiNode("review", { context_mode: "fresh", initial_prompt: "Review the note.", teammate_ref: { teammateId: "reader" }, data_schema: verdict })
			.aiNode("tally", { context_mode: "fresh", initial_prompt: "Count the notes.", teammate_ref: { teammateId: "reader" }, data_schema: count })
			.end("end").edge("s", "start", "review").edge("t", "review", "tally").edge("e", "tally", "end").build();
		const answers: Record<string, JsonValue> = { review: { text: "PASS", data: { verdict: "PASS" } }, tally: { text: "3 notes", data: { count: 3 } } };
		const f = await redesignFixture(draft, (request) => ({
			tool_call_id: `${request.provenance.graph_node_id}_done`, tool_id: "tool:ai_node.complete", arguments_json: answers[request.provenance.graph_node_id ?? ""] ?? null,
		}), { teammateRegistry: teammateRegistryFor(teammateDefinition("reader", "You read notes.")) });
		try {
			await f.run();
			const [review, tally] = f.adapter.requests;
			const instructions = (request: ModelRequest | undefined) => (request?.input ?? []).filter((item) => item.role_hint === "system" || item.role_hint === "developer").map((item) => item.text);
			expect(instructions(tally)).toEqual(instructions(review));
			expect(JSON.stringify(instructions(review))).not.toContain('"enum":["PASS","REVISE"]');
			const task = (request: ModelRequest | undefined) => (request?.input ?? []).filter((item) => item.layer === "node_tasks").map((item) => item.text ?? "");
			// One block holds both of the Teammate's nodes, each with its schema (the compiler sorts the keys).
			expect(task(review)).toHaveLength(1);
			expect(task(tally)).toEqual(task(review));
			expect(task(review)[0]).toContain('## review\n\nReview the note.\n\nResult data schema\nComplete this task with data that satisfies this JSON schema:\n{"additionalProperties":false,"properties":{"verdict":{"enum":["PASS","REVISE"],"type":"string"}}');
			expect(task(review)[0]).toContain('## tally\n\nCount the notes.\n\nResult data schema\nComplete this task with data that satisfies this JSON schema:\n{"additionalProperties":false,"properties":{"count":{"type":"number"}}');
			// The second node's request still starts with the whole first one.
			expect(conversation(tally).slice(0, conversation(review).length)).toEqual(conversation(review));
		} finally {
			await f.services.agentRuntime.stop();
		}
	});

	it("refuses a listed Teammate tool the node does not allow without running it", async () => {
		const f = await redesignFixture(teammateNodesGraph(), (ignoredRequest, ordinal) => (ordinal === 2
			? { tool_call_id: "sneak", tool_id: "tool:shell.exec", arguments_json: { command: "echo should-not-run", mode: "foreground" } }
			: `done ${ordinal}`), {
			extraHandlers: createFakeShellToolHandlers(), teammateRegistry: teammateRegistryFor(teammateDefinition("reader", "You read notes.")),
		});
		try {
			await f.run();
			const refused = f.adapter.requests[2]?.input.find((item) => item.tool_result?.toolCallId === "sneak")?.tool_result;
			expect(refused?.ok).toBe(false);
			expect(refused?.modelText).toContain("This node does not allow tool:shell.exec; it may call only tool:ai_node.complete, tool:ai_node.fail.");
			expect(f.db.sqlite.prepare("SELECT count(*) AS n FROM shell_processes").get()).toEqual({ n: 0 });
		} finally {
			await f.services.agentRuntime.stop();
		}
	});

	it("refuses a listed tool a node without a Teammate may not call, without running it", async () => {
		const f = await redesignFixture(teammateNodesGraph(), (ignoredRequest, ordinal) => (ordinal === 3
			? { tool_call_id: "sneak", tool_id: "tool:shell.exec", arguments_json: { command: "echo should-not-run", mode: "foreground" } }
			: `done ${ordinal}`), {
			extraHandlers: createFakeShellToolHandlers(), teammateRegistry: teammateRegistryFor(teammateDefinition("reader", "You read notes.")),
		});
		try {
			await f.run();
			const refused = f.adapter.requests[3]?.input.find((item) => item.tool_result?.toolCallId === "sneak")?.tool_result;
			expect(refused?.ok).toBe(false);
			expect(refused?.modelText).toContain("This node does not allow tool:shell.exec");
			expect(f.db.sqlite.prepare("SELECT count(*) AS n FROM shell_processes").get()).toEqual({ n: 0 });
		} finally {
			await f.services.agentRuntime.stop();
		}
	});

	it("refuses loading a Skill the node may not load inside the visit, before the loader runs", async () => {
		const draft = createGraphFixtureBuilder().start("start")
			.aiNode("writer", { context_mode: "fresh", initial_prompt: "Write the note. Load only the writing Skill." })
			.end("end").edge("s", "start", "writer").edge("e", "writer", "end")
			.build();
		Object.assign(draft.nodes.find((node) => node.graph_node_id === "writer")!, { ability_request: { id: "writing_only", profile: "custom", skills: { skillNames: { allow: ["writing"] } } } });
		let loads = 0;
		const f = await redesignFixture(draft, (ignoredRequest, ordinal) => (ordinal === 1
			? { tool_call_id: "load_deploy", tool_id: "tool:skill.load", arguments_json: { name: " deploy " } }
			: "done"), {
			extraHandlers: createSkillLoadToolHandlers({ loadSkill: async () => { loads += 1; return { ok: false, code: "skill_not_found", message: "missing" } as never; } }),
			skillCandidateProvider: () => [{ name: "writing", summary: "Write notes." }],
		});
		try {
			await f.run();
			const refused = f.adapter.requests[1]?.input.find((item) => item.tool_result?.toolCallId === "load_deploy")?.tool_result;
			expect(refused?.ok).toBe(false);
			expect(refused?.modelText).toContain("Not run: this node does not allow you to use skill deploy. Allowed skills here: writing.");
			expect(loads).toBe(0);
		} finally {
			await f.services.agentRuntime.stop();
		}
	});

	it("sends a command result rebuilt from the database exactly as the command first returned it", async () => {
		const f = await redesignFixture(createGraphFixtureBuilder().start("start")
			.aiNode("worker", { context_mode: "fresh", initial_prompt: "Run the checks." }).end("end")
			.edge("s", "start", "worker").edge("e", "worker", "end").build(), (ignoredRequest, ordinal) => (ordinal === 1
			? { tool_call_id: "check", tool_id: "tool:shell.exec", arguments_json: { command: "echo hello", mode: "foreground" } }
			: "checked"), { extraHandlers: createFakeShellToolHandlers() });
		try {
			await f.run();
			const result = f.adapter.requests[1]?.input.find((item) => item.tool_result?.toolCallId === "check")?.tool_result;
			expect(result?.modelText).toBe("Exit code: 0\nWall time: 0.0 seconds\nOutput:\nhello\n");
		} finally {
			await f.services.agentRuntime.stop();
		}
	});

	it("orders a rebuilt request the same way when a Guide arrives during a later visit", async () => {
		let db!: SessionDbHandle;
		const f = await redesignFixture(loopGraph(2), (request, ordinal) => {
			if (ordinal !== 2) return `done ${ordinal}`;
			admitSteer(db, request.provenance.turn_id as string, "guide_visit_two", "GUIDE_DURING_VISIT_TWO");
			return { tool_call_id: "list_variables", tool_id: "tool:flow.variables.list", arguments_json: {} };
		});
		db = f.db;
		try {
			await f.run();
			const rebuilt = shape(f.adapter.requests[2]);
			const at = (prefix: string) => rebuilt.findIndex((item) => item.startsWith(prefix));
			const frames = rebuilt.flatMap((item, index) => (item.endsWith("||Task handed to you: worker.") ? [index] : []));
			expect(frames).toHaveLength(2);
			expect(at("owning_actor_history|user||VISIT_MESSAGE_1")).toBeGreaterThan(frames[0]!);
			expect(at("owning_actor_history|user||VISIT_MESSAGE_1")).toBeLessThan(frames[1]!);
			expect(at("owning_actor_history|user||VISIT_MESSAGE_2")).toBe(frames[1]! + 1);
			expect(at("owning_actor_history|user||GUIDE_DURING_VISIT_TWO")).toBeGreaterThan(at("owning_actor_history|user||VISIT_MESSAGE_2"));
			expect(at("policy_filtered_abilities|")).toBeGreaterThan(at("owning_actor_history|user||GUIDE_DURING_VISIT_TWO"));
			// The visit's own call before the Guide is a prefix of the call after it.
			const before = conversation(f.adapter.requests[1]);
			expect(conversation(f.adapter.requests[2]).slice(0, before.length)).toEqual(before);
		} finally {
			await f.services.agentRuntime.stop();
		}
	});
});
