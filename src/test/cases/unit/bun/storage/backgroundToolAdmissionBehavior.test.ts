import { describe, expect, it } from "vitest";
import { backgroundShellDenial } from "../../../../../execution/agents/backgroundCallDenial";
import { shellCallerIsNamedAgent } from "../../../../../server/operations/shellNotifyCaller";
import type { ToolExecutionContext } from "../../../../../tools";
import { addAdmissionFlow, admissionScene } from "../../../../support/fixtures/storage/admissionRuleMatrix";

describe("background and named-tool entry gates while a Flow runs", () => {
	for (const active of [false, true]) it(`Teammate background shell/handback with active Flow=${active}`, async () => {
		const scene = await admissionScene("teammate", active);
		const caller = { turnId: scene.turnId, actorId: scene.actorId, surface: "agent_tool_call" as const };
		for (const option of [
			{ what: "background_command", label: 'A background command (mode "background")', alternative: 'Run the command in the foreground: omit mode, or use mode "foreground" (give timeout_ms for a long one).' },
			{ what: "handback", label: "handback_seconds (handing a running foreground command back as a background command)", alternative: "Run the command in the foreground without handback_seconds (give timeout_ms for a long one)." },
		] as const) expect(backgroundShellDenial(scene.world.db, caller, option.what)).toEqual(active ? {
			code: "background_not_allowed_during_flow",
			message: `${option.label} is not available while a Flow is running: a direct chat then works in the foreground only. ${option.alternative} Captain can start long-running work, or you can start it after the Flow has ended.`,
		} : undefined);
	});
	for (const who of ["captain", "teammate"] as const) for (const active of [false, true])
		it(`${who}/Flow=${active}: reminder_set caller qualification remains allowed, including a bound Teammate`, async () => {
			const scene = await admissionScene(who, false);
			if (active) addAdmissionFlow(scene.world, who === "teammate" ? [scene.owner!.teammateId] : []);
			const context = { tool_invocation_id: "probe_reminder_set", surface: "agent_tool_call",
				provenance: { turn_id: scene.turnId, actor_id: scene.actorId } } as ToolExecutionContext;
			expect(shellCallerIsNamedAgent(scene.world.db, context)).toBe(true);
		});
});
