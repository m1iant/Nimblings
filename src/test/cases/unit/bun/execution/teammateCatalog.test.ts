import { expect, it } from "vitest";
import { formatTeammateCatalog } from "../../../../../execution/context/teammateCatalog";
import { getModelInputRecordingNormalizationAuthority } from "../../../../../modelContext";
import { createGraphFixtureBuilder } from "../../../../support";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { type KeepReply, withAsyncKeepWorld } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { completeVisit } from "../../../../support/fixtures/server/turnRequestEntry.support";

it("lists only active peers in id order and projects only single-line routing fields", () => {
	const self = teammateDefinition("self", "hidden");
	const a = { ...teammateDefinition("a", "secret"), name: " Alice\n A ", tags: [" x ", "", " y"], description: " hello\n world ", status: "active", busy: true, ui: { color: "red" } };
	const b = { id: "b", name: "Bob", description: " ", tags: [" "] };
	const inactive = { ...a, id: "gone", status: "deleted" };
	expect(formatTeammateCatalog([])).toBeUndefined();
	expect(formatTeammateCatalog([self, inactive], "self")).toBeUndefined();
	expect(formatTeammateCatalog([b, self, a, inactive], "self")).toBe('- a ("Alice A") [tags: x, y]: hello world\n- b ("Bob")');
	expect(formatTeammateCatalog([{ ...b, description: "€".repeat(161) }])).toBe('- b ("Bob"): ' + "€".repeat(159) + "…");
});

it("fits whole lines and the exact omitted count in 6000 UTF-8 bytes", () => {
	const entries = Array.from({ length: 100 }, (_, i) => ({ id: "id" + (100 + i), name: "Review", description: "€".repeat(160) }));
	const text = formatTeammateCatalog(entries)!;
	expect(Buffer.byteLength(text)).toBeLessThanOrEqual(6000);
	const lines = text.split("\n");
	const notice = lines.pop();
	expect(lines.length).toBeGreaterThan(0);
	expect(lines.join("\n")).toBe(formatTeammateCatalog(entries.slice(0, lines.length)));
	expect(notice).toContain(`${entries.length - lines.length} more Teammates omitted`);
});

it("shares the catalog prefix across visits, chats and delegations and skips agents without peer access", async () => {
	let delegated = false;
	const reader = teammateDefinition("reader", "Read.");
	const locked = { ...teammateDefinition("locked", "Read only."), defaultAbilityRequest: { tools: { deny: ["tool:agent.spawn"] } } };
	await withAsyncKeepWorld({ tag: "catalog-prefix", teammates: [reader, locked], script: (call): KeepReply => {
		if (call.request.provenance.node_run_id) return { tools: [completeVisit("complete")] };
		if (call.actorId === "actor_captain" && !delegated) {
			delegated = true;
			return { tools: [
				{ tool_call_id: "delegate", tool_id: "tool:agent.spawn", arguments_json: { prompt: "Review.", target: { kind: "teammate", teammate_id: "reader" } } },
				{ tool_call_id: "helper", tool_id: "tool:agent.spawn", arguments_json: { prompt: "Assist." } },
			] };
		}
		return { text: "Done." };
	} }, async world => {
		const graph = createGraphFixtureBuilder({ contract: { teammate_refs: [{ teammateId: "reader" }] } }).start("start")
			.aiNode("worker", { context_mode: "fresh", initial_prompt: "Prepare." })
			.aiNode("read", { context_mode: "fresh", initial_prompt: "Read.", teammate_ref: { teammateId: "reader" } })
			.end("end").edge("in", "start", "worker").edge("next", "worker", "read").edge("out", "read", "end").build();
		// Narrow only this visit. The listed tools (and catalog) must still match direct chat.
		const read = graph.nodes.find(node => node.graph_node_id === "read")!;
		Object.assign(read, { ability_request: { id: "complete_only", profile: "custom", tools: { toolIds: { allow: ["tool:ai_node.complete", "tool:ai_node.fail"] } } } });
		const saved = await world.saveGraph(graph, "catalog-source");
		const started = await world.context.flowRunService.startGraphVersionRun({ ...saved, clientCommandId: "run-catalog", requestedBy: { actorId: "actor_captain" } });
		expect((await world.context.flowRuntimeService!.kick({ flowRunId: started.flowRunId! })).result).toMatchObject({ kind: "terminal", status: "succeeded" });
		for (const id of ["reader", "locked"]) {
			await world.sendTeammate(id, "Read again.");
			await world.waitForAgentsIdle();
		}
		await world.sendCaptain("Delegate.");
		await world.waitForCaptainIdle();
		await world.waitForAgentsIdle();
		const calls = world.model.requests;
		const readerId = world.teammates.get("reader")!.actorId;
		const inputs = calls.filter(call => call.actorId === readerId).map(call => call.request.input);
		expect(inputs).toHaveLength(3);
		const end = inputs[0]!.findIndex(item => item.layer === "node_tasks");
		expect(end).toBeGreaterThan(1);
		const prefix = inputs[0]!.slice(0, end + 1);
		expect(prefix.at(-3)?.layer).toBe("session_project_context");
		expect(prefix.at(-2)).toEqual({ kind: "context", role_hint: "user", layer: "session_project_context", title: "Project Teammate catalog",
			text: formatTeammateCatalog([locked]), priority: 3.5, provenance: { component: "config" } });
		expect(getModelInputRecordingNormalizationAuthority(prefix.at(-2)!)).toBeUndefined();
		// The node tasks come from storage on later Turns. Their internal provenance isn't sent to the provider.
		const wirePrefix = (input: typeof prefix) => JSON.stringify(input.slice(0, end + 1).map(
			({ kind, layer, role_hint, title, text }) => ({ kind, layer, role_hint, title, text }),
		));
		for (const input of inputs.slice(1)) expect(wirePrefix(input)).toBe(wirePrefix(prefix));
		const others = calls.filter(call => call.actorId !== readerId && call.actorId !== "actor_captain");
		expect(new Set(others.map(call => call.actorId)).size).toBe(3);
		for (const call of others) expect(call.request.input.some(item => item.title === "Project Teammate catalog")).toBe(false);
	});
});

it("retains the latest peer update across failed catalog reads in visits and chat", async () => {
	const reader = teammateDefinition("reader", "Read.");
	const reviewer = teammateDefinition("reviewer", "Review.");
	await withAsyncKeepWorld({ tag: "catalog-read-error", teammates: [reader, reviewer],
		script: call => call.request.provenance.node_run_id ? { tools: [completeVisit("done")] } : { text: "Done." },
	}, async world => {
		const registry = world.context.teammateRegistry!;
		await world.sendTeammate("reader", "Start.");
		await world.waitForAgentsIdle();
		registry.list = async () => [reader, { ...reviewer, description: "Updated specialty" }];
		await world.sendTeammate("reader", "Continue.");
		await world.waitForAgentsIdle();
		const graph = createGraphFixtureBuilder({ contract: { teammate_refs: [{ teammateId: "reader" }] } }).start("start")
			.aiNode("read", { context_mode: "fresh", initial_prompt: "Read.", teammate_ref: { teammateId: "reader" } })
			.end("end").edge("in", "start", "read").edge("out", "read", "end").build();
		const saved = await world.saveGraph(graph, "catalog-read-error");
		const started = await world.context.flowRunService.startGraphVersionRun({ ...saved, clientCommandId: "run-read", requestedBy: { actorId: "actor_captain" } });
		let errors = 0;
		registry.list = async () => { errors++; throw Object.assign(new Error("unreadable"), { code: "EACCES" }); };
		expect((await world.context.flowRuntimeService!.kick({ flowRunId: started.flowRunId! })).result).toMatchObject({ kind: "terminal", status: "succeeded" });
		await world.sendTeammate("reader", "Finish.");
		await world.waitForAgentsIdle();
		expect(errors).toBeGreaterThanOrEqual(2);
		const calls = world.model.requests.filter(call => call.actorId === world.teammates.get("reader")!.actorId);
		expect(calls).toHaveLength(4);
		for (const call of calls.slice(2)) {
			const updates = call.request.input.filter(item => item.text?.includes("The project Teammate catalog"));
			expect(updates).toHaveLength(1);
			expect(updates[0]!.text).toContain("Updated specialty");
		}
	});
});
