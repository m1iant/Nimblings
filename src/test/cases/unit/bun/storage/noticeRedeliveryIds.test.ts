import { describe, expect, it } from "vitest";

import {
	agentSpawnNoticeCommandId,
	captainRuntimeNoticeBatchCommandId,
	captainRuntimeNoticeCommandId,
	runtimeNoticeCommandKind,
} from "../../../../../core";
import { captainRuntimeNoticeBatchClientCommandId } from "../../../../../storage";

// The client command id of a redelivered notice. The first delivery keeps the spelling
// stored rows already carry; delivery n >= 2 adds `redelivery_<n>_` after the prefix, so a second input never meets the unique
// `commands.client_command_id` of the first. A batch digest counts the delivery numbers of its members for the same reason.

describe("the command id of a notice delivery", () => {
	it("keeps the old spelling for the first delivery and numbers every later one", () => {
		expect(agentSpawnNoticeCommandId("tool_spawn_a")).toBe("agent_spawn_notice_tool_spawn_a");
		expect(agentSpawnNoticeCommandId("tool_spawn_a", 1)).toBe("agent_spawn_notice_tool_spawn_a");
		expect(agentSpawnNoticeCommandId("tool_spawn_a", 2)).toBe("agent_spawn_notice_redelivery_2_tool_spawn_a");
		expect(agentSpawnNoticeCommandId("tool_spawn_a", 3)).toBe("agent_spawn_notice_redelivery_3_tool_spawn_a");
		expect(captainRuntimeNoticeCommandId("shell_exit_tool_x")).toBe("captain_runtime_notice_shell_exit_tool_x");
		expect(captainRuntimeNoticeCommandId("shell_exit_tool_x", 1)).toBe("captain_runtime_notice_shell_exit_tool_x");
		expect(captainRuntimeNoticeCommandId("shell_exit_tool_x", 2)).toBe("captain_runtime_notice_redelivery_2_shell_exit_tool_x");
		expect(captainRuntimeNoticeCommandId("reminder_tool_w", 3)).toBe("captain_runtime_notice_redelivery_3_reminder_tool_w");
	});

	it("never repeats an id across delivery numbers or across notices", () => {
		const ids = new Set<string>();
		for (const notice of ["shell_exit_a", "shell_exit_b", "reminder_a"]) for (const n of [1, 2, 3]) ids.add(captainRuntimeNoticeCommandId(notice, n));
		for (const spawn of ["tool_spawn_a", "tool_spawn_b"]) for (const n of [1, 2, 3]) ids.add(agentSpawnNoticeCommandId(spawn, n));
		expect(ids.size).toBe(9 + 6);
	});

	it("is still told as a runtime notice command by its prefix", () => {
		for (const id of [captainRuntimeNoticeCommandId("shell_exit_a", 2), agentSpawnNoticeCommandId("tool_spawn_a", 3), captainRuntimeNoticeBatchCommandId("abc", true)])
			expect(runtimeNoticeCommandKind(id)).toBeDefined();
		expect(runtimeNoticeCommandKind(agentSpawnNoticeCommandId("tool_spawn_a", 2))).toBe("agent_spawn");
		expect(runtimeNoticeCommandKind(captainRuntimeNoticeCommandId("shell_exit_a", 2))).toBe("captain_runtime");
	});
});

describe("the command id of a batch of runtime notices", () => {
	it("keeps the old digest and spelling when every member is delivered for the first time", () => {
		const old = captainRuntimeNoticeBatchClientCommandId(["shell_exit_b", "shell_exit_a"]);
		expect(old).toMatch(/^captain_runtime_notice_batch_[0-9a-f]{32}$/u);
		expect(captainRuntimeNoticeBatchClientCommandId(["shell_exit_a", "shell_exit_b"])).toBe(old);
		expect(captainRuntimeNoticeBatchClientCommandId(["shell_exit_a", "shell_exit_b"], new Map([["shell_exit_a", 1], ["shell_exit_b", 1]]))).toBe(old);
		expect(captainRuntimeNoticeBatchCommandId("0123", false)).toBe("captain_runtime_notice_batch_0123");
	});

	it("takes the delivery numbers into the digest, whatever the order", () => {
		const first = captainRuntimeNoticeBatchClientCommandId(["shell_exit_a", "shell_exit_b"]);
		const redelivery = captainRuntimeNoticeBatchClientCommandId(["shell_exit_b", "shell_exit_a"], new Map([["shell_exit_a", 2]]));
		expect(redelivery).not.toBe(first);
		expect(redelivery).toMatch(/^captain_runtime_notice_batch_redelivery_[0-9a-f]{32}$/u);
		expect(captainRuntimeNoticeBatchClientCommandId(["shell_exit_a", "shell_exit_b"], new Map([["shell_exit_a", 2]]))).toBe(redelivery);
		// A different number for the same member is a different id.
		expect(captainRuntimeNoticeBatchClientCommandId(["shell_exit_a", "shell_exit_b"], new Map([["shell_exit_a", 3]]))).not.toBe(redelivery);
		// So is a different member sent again.
		expect(captainRuntimeNoticeBatchClientCommandId(["shell_exit_a", "shell_exit_b"], new Map([["shell_exit_b", 2]]))).not.toBe(redelivery);
		expect(runtimeNoticeCommandKind(redelivery)).toBeDefined();
	});
});
