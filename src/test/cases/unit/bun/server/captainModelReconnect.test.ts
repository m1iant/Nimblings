import { interruptConversationCommand } from "../../../../../server";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { wakeModelRetries } from "../../../../../model";
import { createFileSystemToolHandlers } from "../../../../../tools";
import { readTurnModelRetryStateSync } from "../../../../../storage/operations/modelRetryState";
import { readTurnSteersSync } from "../../../../../storage/conversations/turnSteerState";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import {
	admitSteer,
	steerCaptainContext,
	steerSend,
	SteerAdapter,
	steerText,
} from "../../../../support/fixtures/steerRuntime.support";
import { testTime } from "../../../../support/common/testTime";

it("Captain host retries the same accepted Turn with fresh Guide after a real completed read", async () => {
	const db = await openTempSessionDb("captain-model-reconnect");
	const path = join(db.session.project_root, "reconnect.txt");
	writeFileSync(path, "CAPTAIN_READ_ALREADY_DONE");
	const adapter = new SteerAdapter(async function* (ignoredInput, ordinal) {
		if (ordinal === 1) {
			yield {
				kind: "tool_call_completed",
				tool_call: {
					tool_call_id: "read_once",
					tool_id: "tool:file.read",
					arguments_json: { path },
				},
			};
			yield {
				kind: "completed",
				response: { status: "completed", stop_reason: "tool_calls" },
			};
			return;
		}
		if (ordinal <= 3) {
			yield {
				kind: "failed",
				error: {
					code: "provider_unavailable",
					message: "Connection interrupted",
					retryable: true,
				},
			};
			return;
		}
		yield* steerText("Recovered using the existing read and corrected Guide.");
	});
	const context = await steerCaptainContext(db, adapter, {
		extraCapabilities: [
			{
				capability_id: "runtime.reconnect.files",
				phase: "phase2",
				handlers: createFileSystemToolHandlers({
					defaultCwd: db.session.project_root,
				}),
			},
		],
	});
	const send = steerSend(
		context,
		"reconnect_captain",
		"Read reconnect.txt then answer.",
	);
	try {
		await expect.poll(() => adapter.requests.length).toBe(2);
		const turnId = adapter.requests[0]?.provenance.turn_id;
		if (!turnId) throw new Error("Missing actual Turn");
		await expect
			.poll(() => readTurnModelRetryStateSync(db, turnId)?.phase)
			.toBe("waiting");
		const tools = db.sqlite
			.prepare(
				"SELECT tool_invocation_id,result_item_id FROM tool_invocations WHERE tool_id='tool:file.read'",
			)
			.all();
		expect(tools).toHaveLength(1);
		const guide = admitSteer(
			db,
			turnId,
			"captain_network_guide",
			"Answer the corrected question using the existing file read.",
		);
		wakeModelRetries({ turn_id: turnId }, "manual");
		await expect
			.poll(() => readTurnModelRetryStateSync(db, turnId))
			.toMatchObject({ phase: "waiting", attempts_started: 2 });
		wakeModelRetries({ turn_id: turnId }, "online");
		await send;
		await context.captainInteractionService?.waitForIdle?.();
		expect(adapter.requests).toHaveLength(4);
		for (const request of adapter.requests.slice(2)) {
			expect(request.provenance.turn_id).toBe(turnId);
			expect(
				request.input.filter(
					(item) => item.provenance?.ref === guide.input_item_id,
				),
			).toHaveLength(1);
			expect(request.input.map((item) => item.text).join("\n")).toContain(
				"CAPTAIN_READ_ALREADY_DONE",
			);
		}
		expect(
			db.sqlite
				.prepare(
					"SELECT tool_invocation_id,result_item_id FROM tool_invocations WHERE tool_id='tool:file.read'",
				)
				.all(),
		).toEqual(tools);
		expect(readTurnSteersSync(db, turnId)).toMatchObject([
			{ status: "applied" },
		]);
		expect(
			db.sqlite
				.prepare(
					"SELECT COUNT(*) AS count FROM events WHERE event_type='steer.applied'",
				)
				.get(),
		).toEqual({ count: 1 });
		expect(
			db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(turnId),
		).toEqual({ status: "completed" });
		expect(readTurnModelRetryStateSync(db, turnId)).toMatchObject({
			phase: "closed",
			close_reason: "succeeded",
			attempts_started: 3,
		});
	} finally {
		const turnId = adapter.requests[0]?.provenance.turn_id;
		if (turnId)
			await interruptConversationCommand(context, {
				clientCommandId: "cleanup_stop",
				conversationId: "conversation_captain",
				expectedTurnId: turnId,
				requestedBy: {
					actorId: "actor_captain",
					conversationId: "conversation_captain",
				}
			});
		context.captainInteractionService?.dispose?.();
		await Promise.allSettled([send]);
		await context.captainInteractionService?.waitForIdle?.();
	}
}, testTime(15000));
