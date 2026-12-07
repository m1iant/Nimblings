import { expect, it } from "vitest";
import { resolveNodeAbilityPolicy } from "../../../../../abilityPolicy";
import type { RequestedAbilityPolicy } from "../../../../../core";
import type { AnyToolHandler } from "../../../../../tools";
import { withAsyncKeepWorld, type KeepReply } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";

const PROBE = "tool:nimbling_role_probe";
function probe(executed: () => void): AnyToolHandler {
	return { spec: { tool_id: PROBE, description: "Count a real invocation", input_schema: { type: "object", additionalProperties: false }, kind: "image", mutating: true, source: { component: "tools", ref: "nimbling-role-probe" } },
		execute() { executed(); return { ok: true, summary: "Probe executed" }; } };
}
const taskMessage = (source: string) => `Tool ${PROBE} is one of your tools, but this task was handed to you by ${source} with fewer abilities, and they do not include ${PROBE}. Do the task with what it allows, or say in your reply what you could not do.`;

for (const [restriction, tools] of [
	["id", { toolIds: { deny: [PROBE] } }],
	["tag", { toolTags: { deny: ["image"] } }],
	["mutating", { mutating: "deny" }],
] as const) it(`${restriction}: the same Nimbling keeps its full role tools across wide and narrowed tasks, but cannot run a denied call`, async () => {
	let narrow = false, nimblingId = "", executions = 0;
	const requested: RequestedAbilityPolicy = { id: `narrow-${restriction}`, tools };
	await withAsyncKeepWorld({ tag: `nimbling-fixed-${restriction}`, contextOptions: { extraCapabilities: [{ capability_id: "nimbling-role-probe", display_name: "Probe", phase: "phase2", handlers: [probe(() => executions++)] }] }, script: (call): KeepReply => {
		if (call.actorId === "actor_captain") return call.turnRequest === 1 ? { tools: [{ tool_call_id: "delegate", tool_id: "tool:agent.spawn", arguments_json: {
			prompt: "Try the probe then finish", mode: "foreground", target: nimblingId ? { kind: "agent", actor_id: nimblingId } : { kind: "new" },
			...(narrow ? { requested_ability_policy: JSON.parse(JSON.stringify(requested)) } : {}),
		} }] } : { text: "Captain finished" };
		nimblingId = call.actorId!;
		return call.turnRequest === 1 ? { tools: [{ tool_call_id: narrow ? "probe-narrow" : "probe-wide", tool_id: PROBE, arguments_json: {} }] } : { text: "Nimbling finished" };
	} }, async world => {
		await world.sendCaptain("Wide task"); await world.waitForCaptainIdle(); await world.waitForAgentsIdle();
		const first = world.model.requests.find(call => call.actorId === nimblingId)!;
		expect(executions).toBe(1); expect(first.request.tools?.map(tool => tool.id)).toContain(PROBE);
		narrow = true;
		await world.sendCaptain("Narrow task"); await world.waitForCaptainIdle(); await world.waitForAgentsIdle();
		const second = world.model.requests.find(call => call.actorId === nimblingId && call.turnRequest === 1 && call.turnId !== first.turnId)!;
		expect(second, "same Nimbling must start its second real task").toBeDefined();
		expect(second.actorId).toBe(first.actorId); expect(second.request.tools).toEqual(first.request.tools);
		expect(second.request.tools?.map(tool => tool.id)).not.toContain("tool:agent.spawn");
		expect(executions).toBe(1);
		const next = world.model.requests.find(call => call.turnId === second.turnId && call.turnRequest === 2)!;
		const result = next.request.input.find(item => item.tool_result?.toolCallId === "probe-narrow")!.tool_result!;
		expect(result.ok).toBe(false); expect(result.modelText).toContain("tool_not_allowed_in_task"); expect(result.modelText).toContain(taskMessage("Captain"));
		const stored = world.db.sqlite.prepare("SELECT error_json FROM tool_invocations WHERE source_model_call_id IN (SELECT model_call_id FROM model_calls WHERE turn_id=?)").get(second.turnId!) as { error_json: string };
		expect(JSON.parse(stored.error_json)).toEqual({ code: "tool_not_allowed_in_task", message: taskMessage("Captain"), retryable: false });
		world.assertSound();
	});
});

it("lists role tools even when the delegating Teammate's abilities are narrower", async () => {
	let parentId = "", nimblingId = "", executions = 0;
	await withAsyncKeepWorld({ tag: "nimbling-fixed-parent", teammates: [{ ...teammateDefinition("reviewer", "Delegate work"), defaultAbilityRequest: { tools: { deny: [PROBE] } } }], contextOptions: { extraCapabilities: [{ capability_id: "nimbling-role-probe", display_name: "Probe", phase: "phase2", handlers: [probe(() => executions++)] }] }, script: (call): KeepReply => {
		if (call.actorId === parentId) return call.turnRequest === 1 ? { tools: [{ tool_call_id: "delegate", tool_id: "tool:agent.spawn", arguments_json: { prompt: "Try the probe", mode: "foreground", target: { kind: "new" } } }] } : { text: "Parent finished" };
		if (call.actorId === "actor_captain") return { text: "Captain finished" };
		nimblingId = call.actorId!;
		return call.turnRequest === 1 ? { tools: [{ tool_call_id: "probe", tool_id: PROBE, arguments_json: {} }] } : { text: "Nimbling finished" };
	} }, async world => {
		parentId = world.teammates.get("reviewer")!.actorId;
		await world.sendTeammate("reviewer", "Delegate the narrow task"); await world.waitForAgentsIdle();
		const first = world.model.requests.find(call => call.actorId === nimblingId)!;
		expect(first.request.tools?.map(tool => tool.id)).toContain(PROBE); expect(executions).toBe(0);
		const result = world.model.requests.find(call => call.actorId === nimblingId && call.turnRequest === 2)!.request.input.find(item => item.tool_result?.toolCallId === "probe")!.tool_result!;
		expect(result.modelText).toContain("tool_not_allowed_in_task"); expect(result.modelText).toContain(taskMessage("Teammate reviewer")); world.assertSound();
	});
});

for (const [restriction, tools] of [
	["id", { toolIds: { deny: [PROBE] } }],
	["tag", { toolTags: { deny: ["image"] } }],
	["mutating", { mutating: "deny" }],
] as const) it(`${restriction}: host Session restrictions remove a Nimbling tool from the request and reject an unlisted call`, async () => {
	let nimblingId = "", executions = 0;
	const sessionPolicy: RequestedAbilityPolicy = { id: `session-${restriction}`, tools };
	await withAsyncKeepWorld({ tag: `nimbling-session-${restriction}`, contextOptions: {
		policyResolver: input => resolveNodeAbilityPolicy({ ...input, projectPolicy: sessionPolicy }),
		extraCapabilities: [{ capability_id: "nimbling-role-probe", display_name: "Probe", phase: "phase2", handlers: [probe(() => executions++)] }],
	}, script: (call): KeepReply => {
		if (call.actorId === "actor_captain") return call.turnRequest === 1 ? { tools: [{ tool_call_id: "delegate", tool_id: "tool:agent.spawn", arguments_json: {
			prompt: "Try the probe then finish", mode: "foreground", target: { kind: "new" },
		} }] } : { text: "Captain finished" };
		nimblingId = call.actorId!;
		return call.turnRequest === 1 ? { tools: [{ tool_call_id: "probe-session", tool_id: PROBE, arguments_json: {} }] } : { text: "Nimbling finished" };
	} }, async world => {
		await world.sendCaptain("Delegate under the host Session settings"); await world.waitForCaptainIdle(); await world.waitForAgentsIdle();
		const requests = world.model.requests.filter(call => call.actorId === nimblingId);
		expect(requests).toHaveLength(2);
		expect(requests[0]!.request.tools?.map(tool => tool.id)).not.toContain(PROBE);
		expect(executions).toBe(0);
		const stored = world.db.sqlite.prepare("SELECT error_json FROM tool_invocations WHERE source_model_call_id IN (SELECT model_call_id FROM model_calls WHERE turn_id=?)").get(requests[0]!.turnId!) as { error_json: string };
		const error = JSON.parse(stored.error_json) as { code: string; message: string; retryable: boolean };
		expect(error).toEqual({ code: "tool_not_visible", message: expect.stringMatching(/^Tool tool:nimbling_role_probe is not one of your tools(?: \(did you mean [^)]+\?\))?\. Call only the tools listed in this request\.$/), retryable: false });
		const result = requests[1]!.request.input.find(item => item.tool_result?.toolCallId === "probe-session")!.tool_result!;
		expect(result.ok).toBe(false); expect(result.modelText).toContain(error.code); expect(result.modelText).toContain(error.message);
		world.assertSound();
	});
});
