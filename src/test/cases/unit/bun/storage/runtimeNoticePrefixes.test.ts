import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import * as ids from "../../../../../core/contracts/runtimeNoticeIds";
import { SESSION_SCHEMA_SQL } from "../../../../../storage/sqlite/schema/schema";
import { CAPTAIN_RUNTIME_NOTICE_TRIGGER_SQL, CAPTAIN_RUNTIME_NOTICE_TABLE_SQL } from "../../../../../storage/sqlite/schema/schemaCaptainRuntimeNotices";
import { CAPTAIN_FLOW_TERMINAL_NOTICE_INDEX_SQL, CAPTAIN_FLOW_TERMINAL_NOTICE_TABLE_SQL, CAPTAIN_FLOW_TERMINAL_NOTICE_TRIGGER_SQL } from "../../../../../storage/sqlite/schema/schemaCaptainFlowTerminalNotices";
import { REMINDER_TABLE_SQL, REMINDER_TRIGGER_SQL } from "../../../../../storage/sqlite/schema/schemaReminders";

// The runtime-notice id prefixes live in one module. Rows already stored carry these
// exact values, so they are pinned here; and no other production file may spell one.

const srcRoot = join(import.meta.dirname, "../../../../..");
const sourceModule = join(srcRoot, "core/contracts/runtimeNoticeIds.ts");

const PINNED = {
	AGENT_SPAWN_NOTICE_COMMAND_PREFIX: "agent_spawn_notice_",
	CAPTAIN_RUNTIME_NOTICE_COMMAND_PREFIX: "captain_runtime_notice_",
	CAPTAIN_FLOW_TERMINAL_COMMAND_PREFIX: "captain_flow_terminal_",
	CAPTAIN_RUNTIME_NOTICE_BATCH_COMMAND_PREFIX: "captain_runtime_notice_batch_",
	SHELL_EXIT_NOTICE_ID_PREFIX: "shell_exit_",
	REMINDER_NOTICE_ID_PREFIX: "reminder_",
} as const;

function productionFiles(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return entry.name === "test" || entry.name === "node_modules" ? [] : productionFiles(path);
		return /\.(ts|tsx)$/u.test(entry.name) ? [path] : [];
	});
}

describe("runtime notice id prefixes", () => {
	it("keeps the stored values unchanged", () => {
		for (const [name, value] of Object.entries(PINNED)) expect((ids as Record<string, unknown>)[name]).toBe(value);
		expect([...ids.RUNTIME_NOTICE_COMMAND_PREFIXES]).toEqual([
			"agent_spawn_notice_", "captain_runtime_notice_", "captain_flow_terminal_",
		]);
		expect(ids.agentSpawnNoticeCommandId("s1")).toBe("agent_spawn_notice_s1");
		expect(ids.captainRuntimeNoticeCommandId("reminder_w1")).toBe("captain_runtime_notice_reminder_w1");
		expect(ids.captainRuntimeNoticeBatchCommandId("abc")).toBe("captain_runtime_notice_batch_abc");
		expect(ids.captainFlowRunTerminalCommandId("flow_1", 2)).toBe("captain_flow_terminal_flow_1_2");
		expect(ids.captainShellExitNoticeId("tool_1")).toBe("shell_exit_tool_1");
		expect(ids.captainScheduledReminderNoticeId("w1")).toBe("reminder_w1");
		expect(ids.REMINDER_NOTICE_ID_SQL("reminder.reminder_id")).toBe("'reminder_' || reminder.reminder_id");
	});

	it("classifies and parses ids", () => {
		expect(ids.runtimeNoticeCommandKind("agent_spawn_notice_x")).toBe("agent_spawn");
		expect(ids.runtimeNoticeCommandKind("captain_runtime_notice_batch_x")).toBe("captain_runtime");
		// The ids of the earlier Flow attention and failure notices are ordinary ids now.
		expect(ids.runtimeNoticeCommandKind("captain_flow_attention_f_1")).toBeUndefined();
		expect(ids.runtimeNoticeCommandKind("captain_flow_failure_9")).toBeUndefined();
		expect(ids.runtimeNoticeCommandKind("user_message_1")).toBeUndefined();
		expect(ids.runtimeNoticeCommandKind("captain_flow_terminal_flow_1_1")).toBe("flow_terminal");
		for (const prefix of ids.RUNTIME_NOTICE_COMMAND_PREFIXES) expect(ids.runtimeNoticeCommandKind(`${prefix}z`)).toBeDefined();
	});

	it("no longer has the retired notice ids, the parsers of their ids, or the ids that only tests used", () => {
		for (const name of ["CAPTAIN_FLOW_ATTENTION_COMMAND_PREFIX", "CAPTAIN_FLOW_FAILURE_COMMAND_PREFIX", "RETIRED_NOTICE_COMMAND_PREFIXES", "captainFlowFailureCommandId", "captainFlowAttentionCommandId",
			"parseCaptainFlowFailureCommandId", "parseCaptainFlowAttentionCommandId", "captainFlowAttentionCommandPrefix", "CAPTAIN_FLOW_FAILURE_COMMAND_ID_SQL", "isRuntimeNoticeCommandId", "parseCaptainFlowTerminalCommandId"])
			expect(ids, name).not.toHaveProperty(name);
	});

	it("is the only production file that spells a prefix", () => {
		// A prefix counts when a quote or backtick sits right before it and no letter right after it: that skips table names
		// (captain_runtime_notice_deliveries), error codes (shell_exit_code, reminder_named_agent_only) and the like.
		const patterns = Object.values(PINNED).map((prefix) => ({ prefix, regex: new RegExp(`["'\`]${prefix}(?![A-Za-z])`, "u") }));
		const offenders: string[] = [];
		for (const file of productionFiles(srcRoot)) {
			if (file === sourceModule) continue;
			const text = readFileSync(file, "utf8");
			for (const { prefix, regex } of patterns) {
				if (regex.test(text)) offenders.push(`${relative(srcRoot, file)}: ${prefix}`);
			}
		}
		expect(offenders).toEqual([]);
	});

	it("is not written into the schema by hand: the one place the notice delivery trigger names a notice id, its literals are the constants", () => {
		// Triggers cannot import TS constants, so the schema file interpolates them. Only the two notice id prefixes appear, and each
		// as exactly the constant (the delivery trigger compares them with the id of the call it names).
		const schemaText = [SESSION_SCHEMA_SQL, CAPTAIN_RUNTIME_NOTICE_TABLE_SQL, CAPTAIN_RUNTIME_NOTICE_TRIGGER_SQL, REMINDER_TABLE_SQL, REMINDER_TRIGGER_SQL,
			CAPTAIN_FLOW_TERMINAL_NOTICE_TABLE_SQL, CAPTAIN_FLOW_TERMINAL_NOTICE_INDEX_SQL, CAPTAIN_FLOW_TERMINAL_NOTICE_TRIGGER_SQL].join("\n");
		const found = Object.values(PINNED).filter((prefix) => new RegExp(`'${prefix}`, "u").test(schemaText));
		expect(found).toEqual([ids.SHELL_EXIT_NOTICE_ID_PREFIX, ids.REMINDER_NOTICE_ID_PREFIX]);
		expect(CAPTAIN_RUNTIME_NOTICE_TRIGGER_SQL).toContain(`'${ids.SHELL_EXIT_NOTICE_ID_PREFIX}' || tool.tool_invocation_id = NEW.notice_id`);
		expect(CAPTAIN_RUNTIME_NOTICE_TRIGGER_SQL).toContain(`'${ids.REMINDER_NOTICE_ID_PREFIX}' || reminder.reminder_id = NEW.notice_id`);
	});
});
