import { describe, expect, it, vi } from "vitest";

import { shellBackgroundCallSql } from "../../../../../core";
import { createRealShellToolHandlers } from "../../../../../tools";
import { markManagedShellRunning, readTeammateBusyReasonsSync, startManagedShell } from "../../../../../storage";
import { stopExactTurnInTx } from "../../../../../storage/sessions/executionScopeStop";
import { addTeammate, addTurn, endShell, finishTool, finishTurn, openIdleWorld, shellExitNoticeId, startAsyncShell, startTool } from "../../../../support/fixtures/storage/teammateIdleFixture";
import { inputCarrier, insertRuntimeDelivery } from "../../../../support/fixtures/storage/noticeCarrierFixture";

// A background shell call is stored as the model wrote it: mode "background", with no other flag. The Teammate idle reader, the Stop
// scope, the notice reads and the notice delivery trigger all read that one value. (Clock: 2030-01-01.)

const START = "2030-01-01T00:00:00.000Z";
const noHost = { heldProcessRefs: new Set<string>() };

describe("a Teammate's background shell call", () => {
	it("is recorded as the model wrote it, with no notify_on_exit added", async () => {
		const world = await openIdleWorld(START);
		const turnId = addTurn(world, addTeammate(world, "tester"), "rec");
		const shell = startAsyncShell(world, turnId, "rec_shell");
		const row = world.db.sqlite.prepare(`SELECT item.json_body AS body
			FROM tool_invocations tool JOIN conversation_items item ON item.item_id=tool.source_tool_call_item_id WHERE tool.tool_invocation_id=?`)
			.get(shell.toolInvocationId) as { body: string };
		const args = (JSON.parse(row.body) as { arguments_json: Record<string, unknown> }).arguments_json;
		expect(args).toEqual({ command: "run-rec_shell", mode: "background" });
	});

	it("keeps the Teammate busy while it runs", async () => {
		const world = await openIdleWorld(START);
		const tester = addTeammate(world, "tester");
		const shell = startAsyncShell(world, addTurn(world, tester, "busy"), "busy_shell");
		expect(readTeammateBusyReasonsSync(world.db, ["tester"], noHost).get("tester")?.map((reason) => [reason.kind, reason.object_id]))
			.toContainEqual(["background_shell", shell.processRef]);
	});

	it("is not stopped by a stop of the Turn alone, while a foreground command of the same Turn is", async () => {
		const world = await openIdleWorld(START);
		const turnId = addTurn(world, addTeammate(world, "tester"), "stop");
		const background = startAsyncShell(world, turnId, "stop_bg");
		const foreground = startAsyncShell(world, turnId, "stop_fg", { mode: "foreground" });
		world.db.transaction((tx) => stopExactTurnInTx(tx, turnId, "cancelled", world.tick(), "this_turn_only"));
		const status = (ref: string) => (world.db.sqlite.prepare("SELECT operation_status AS s FROM operations WHERE operation_id=?").get(ref) as { s: string }).s;
		expect(status(foreground.processRef)).not.toBe("running");
		expect(status(background.processRef)).toBe("running");
	});

	it("is a background call to the shared SQL test, and a call written any other way is not", async () => {
		const world = await openIdleWorld(START);
		const turnId = addTurn(world, addTeammate(world, "tester"), "sql");
		const bg = startAsyncShell(world, turnId, "sql_bg");
		const old = startTool(world, turnId, "sql_old", "tool:shell.exec", { command: "x", mode: "async" });
		const isBackground = (call: string) => (world.db.sqlite.prepare(`SELECT ${shellBackgroundCallSql("call_item", "tool")} AS background
			FROM tool_invocations tool JOIN conversation_items call_item ON call_item.item_id=tool.source_tool_call_item_id WHERE tool.tool_invocation_id=?`).get(call) as { background: number }).background;
		expect(isBackground(bg.toolInvocationId)).toBe(1);
		expect(isBackground(old)).toBe(0);
	});
});

describe("the notice delivery trigger", () => {
	it.each([
		{ label: "background without the old flag", mode: "background", notifyOnExit: undefined, accepted: true },
		{ label: "background even with the old flag false", mode: "background", notifyOnExit: false, accepted: true },
		{ label: "foreground", mode: "foreground", notifyOnExit: undefined, accepted: false },
		{ label: "foreground even with the old flag true", mode: "foreground", notifyOnExit: true, accepted: false },
		{ label: "default foreground even with the old flag true", mode: undefined, notifyOnExit: true, accepted: false },
		{ label: "old async writing even with the old flag true", mode: "async", notifyOnExit: true, accepted: false },
	])("checks the actual delivery insert for $label", async ({ mode, notifyOnExit, accepted }) => {
		const world = await openIdleWorld(START);
		const tester = addTeammate(world, "tester");
		const turnId = addTurn(world, tester, "trigger_source");
		const toolId = startTool(world, turnId, "trigger_shell", "tool:shell.exec", {
			command: "run-trigger-shell",
			...(mode === undefined ? {} : { mode }),
			...(notifyOnExit === undefined ? {} : { notify_on_exit: notifyOnExit }),
		});
		const processRef = "process_trigger_shell";
		finishTool(world, toolId, { process_ref: processRef });
		startManagedShell(world.db, { process_ref: processRef, origin_tool_invocation_id: toolId, command: "run-trigger-shell", created_at: world.tick() });
		markManagedShellRunning(world.db, processRef, { started_at: world.tick() });
		endShell(world, processRef);
		finishTurn(world, turnId, tester.conversationId);
		const noticeId = shellExitNoticeId(toolId);
		const itemId = inputCarrier(world, tester.conversationId, "trigger_carrier");
		const writeDelivery = vi.fn(() => insertRuntimeDelivery(world.db, noticeId, itemId, world.tick()));
		if (accepted) writeDelivery();
		else expect(writeDelivery).toThrow(/requires an ended command or a fired reminder/u);
		expect(writeDelivery).toHaveBeenCalledTimes(1);
		expect(world.db.sqlite.prepare("SELECT item_id FROM captain_runtime_notice_deliveries WHERE notice_id=?").all(noticeId))
			.toEqual(accepted ? [{ item_id: itemId }] : []);
	});
});

describe("the tool the model sees", () => {
	it("shows foreground and background, never async", () => {
		const [exec] = createRealShellToolHandlers();
		const mode = (exec!.spec.input_schema as { properties: { mode: { enum: string[] } } }).properties.mode;
		expect(mode.enum).toEqual(["foreground", "background"]);
		expect(JSON.stringify(exec!.spec.input_schema)).not.toContain("notify_on_exit");
	});
});
