import { requiredInterruptValue as required } from "../../../../support/fixtures/interruptRuntime.support";
import { appendFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	ShellProcessSupervisor,
	type ProcessSupervisorObservedChild,
} from "../../../../../tools/shell/processSupervisor";
import { readTurnInterruptSummarySync } from "../../../../../storage/conversations/turnInterruptState";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import {
	steerGate,
	steerText,
	SteerAdapter,
	steerCaptainContext,
	steerSend,
} from "../../../../support/fixtures/steerRuntime.support";

describe("Interruption physical process cleanup", () => {
	it.each(["foreground", "background"] as const)(
		"waits for its exact %s shell before dispatching replacement",
		async (mode) => {
			const db = await openTempSessionDb(`interrupt-${mode}-shell`);
			const spawned = steerGate();
			const modelHeld = steerGate();
			const children: ProcessSupervisorObservedChild[] = [];
			const supervisor = new ShellProcessSupervisor({
				spawnObserver: {
					prepareSpawn: () => ({
						environment: {},
						spawned: (child) => {
							children.push(child);
							if (process.env.INTERRUPT_RESOURCE_LEDGER)
								appendFileSync(
									process.env.INTERRUPT_RESOURCE_LEDGER,
									`${JSON.stringify({
										phase: "start",
										pid: child.pid,
										process_group_id: child.process_group_id,
										process_ref: child.process_ref,
									})}\n`,
								);
							console.info("Interrupt owned shell started", {
								pid: child.pid,
								process_group_id: child.process_group_id,
								process_ref: child.process_ref,
							});
							spawned.release();
						},
					}),
				},
			});
			const adapter = new SteerAdapter(async function* (ignoredInput, ordinal) {
				if (ordinal === 1) {
					yield {
						kind: "tool_call_completed",
						tool_call: {
							tool_call_id: "shell",
							tool_id: "tool:shell.exec",
							arguments_json: { command: "sleep 30", mode, timeout_ms: 30000 },
						},
					};
					yield {
						kind: "completed",
						response: { status: "completed", stop_reason: "tool_calls" },
					};
					return;
				}
				if (mode === "background" && ordinal === 2) await modelHeld.promise;
				yield* steerText("Replacement reply");
			});
			const ctx = await steerCaptainContext(db, adapter, {
				shellSupervisor: supervisor,
			});
			const old = steerSend(ctx, "old", "Run shell");
			try {
				await spawned.promise;
				if (mode === "background")
					await expect.poll(() => adapter.requests.length).toBe(2);
				const result = required(ctx.interruptExecutionService).submit({
					client_command_id: "replace",
					conversation_id: "conversation_captain",
					expected_turn_id: adapter.requests[0].provenance.turn_id as string,
					input_content: { parts: [{ type: "text", text: "Replacement" }] },
				});
				expect(result.kind).toBe("accepted");
				if (result.kind !== "accepted") throw new Error(JSON.stringify(result));
				await required(ctx.interruptExecutionService).waitForIdle();
				expect(
					readTurnInterruptSummarySync(db, result.command.command_id)?.cleanup
						.status,
				).toBe("prepared");
				await expect
					.poll(() => adapter.requests.length)
					.toBe(mode === "background" ? 3 : 2);
				expect(children).toHaveLength(1);
				expect(children[0].isTreeAlive()).toBe(false);
				if (mode === "background") {
					expect(
						supervisor.snapshot(required(children[0].process_ref)),
					).toBeUndefined();
					expect(
						readTurnInterruptSummarySync(db, result.command.command_id)?.cleanup
							.completed_keys,
					).toContain(`shell:${children[0].process_ref}`);
				}
			} finally {
				modelHeld.release();
				for (const child of children) {
					await child.stop();
					expect(child.isTreeAlive()).toBe(false);
					if (process.env.INTERRUPT_RESOURCE_LEDGER)
						appendFileSync(
							process.env.INTERRUPT_RESOURCE_LEDGER,
							`${JSON.stringify({
								phase: "cleaned",
								pid: child.pid,
								alive: child.isTreeAlive(),
							})}\n`,
						);
					console.info("Interrupt owned shell cleaned", {
						pid: child.pid,
						alive: child.isTreeAlive(),
					});
				}
				await old;
				await ctx.interruptExecutionService?.waitForIdle();
				await ctx.captainInteractionService?.waitForIdle?.();
				ctx.captainInteractionService?.dispose?.();
			}
		},
	);
});
