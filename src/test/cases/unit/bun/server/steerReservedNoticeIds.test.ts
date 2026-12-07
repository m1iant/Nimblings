import { describe, expect, it } from "vitest";

import { postCaptainUserMessageRoute, postSessionStopRoute } from "../../../../../server";
import { postTurnInterruptRoute } from "../../../../../server/conversations/interruptCommandHandlers";
import { getQueuePageRoute } from "../../../../../server/conversations/queuePages";
import {
	postQueueGuideRoute,
	postTurnSteerActionRoute,
	postTurnSteerRoute,
} from "../../../../../server/conversations/steerCommandHandlers";
import { RUNTIME_NOTICE_COMMAND_PREFIXES } from "../../../../../core";
import { readCommandByClientIdSync, readTurnSteerSync } from "../../../../../storage";
import { testTime } from "../../../../support/common/testTime";
import {
	type AsyncKeepWorld,
	withAsyncKeepWorld,
} from "../../../../support/fixtures/server/asyncKeepWorld.support";

const CONVERSATION = "conversation_captain";
const REQUESTER = { actor_id: "actor_captain", conversation_id: "conversation_captain" };
const REFUSAL_MESSAGE =
	"client_command_id may not start with agent_spawn_notice_, captain_runtime_notice_, captain_flow_terminal_: the runtime uses these for its own notices.";
const routes = ["guide", "interrupt", "queue-guide", "retarget"] as const;
type Route = (typeof routes)[number];
type PreparedRoute = {
	submit: (clientCommandId: string) => ReturnType<typeof postTurnSteerRoute> | ReturnType<typeof postTurnInterruptRoute>;
	conversationId: string;
	turnId: string;
	sourceSteerId?: string;
};

const commandCount = (world: AsyncKeepWorld) =>
	world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM commands").get();

async function withRoute(
	route: Route,
	run: (world: AsyncKeepWorld, prepared: PreparedRoute) => Promise<void>,
) {
	await withAsyncKeepWorld({
		tag: `reserved-notice-id-${route}`,
		script: () => ({ text: "Direct reply." }),
	}, async (world) => {
		const conversationId = CONVERSATION;
		const held = world.model.holdRequest((call) => call.actorId === "actor_captain");
		const initial = world.sendCaptain("Original task", "ordinary_initial_message");
		try {
			await expect.poll(() => world.model.requests.length, { timeout: testTime(10_000) }).toBe(1);
			const call = await held.entered;
			const turnId = call.turnId!;
			const params = { sessionId: world.context.sessionId, conversationId };
			const messageBody = (clientCommandId: string) => ({
				client_command_id: clientCommandId,
				payload: { expected_turn_id: turnId, message_text: "Follow this guidance.", requested_by: REQUESTER },
			});
			let submit: PreparedRoute["submit"];
			let sourceSteerId: string | undefined;
			if (route === "guide") {
				submit = (id) => postTurnSteerRoute(world.context, params, messageBody(id));
			} else if (route === "interrupt") {
				submit = (id) => postTurnInterruptRoute(world.context, params, messageBody(id));
			} else if (route === "queue-guide") {
				const queued = await postCaptainUserMessageRoute(world.context, { sessionId: params.sessionId }, {
					client_command_id: "ordinary_queued_message",
					payload: { conversation_id: conversationId, message_text: "Queued guidance.", requested_by: REQUESTER },
				}, { completion: "admitted" });
				expect(queued).toMatchObject({ http_status: 200, body: { status: "accepted" } });
				const source = readCommandByClientIdSync(world.db, "ordinary_queued_message")!;
				const queueScope = `conversation:${conversationId}`;
				const queue = getQueuePageRoute(world.context, { sessionId: params.sessionId, queueScope }).body;
				if (queue.status !== "ok") throw new Error(JSON.stringify(queue));
				submit = (id) => postQueueGuideRoute(world.context, { sessionId: params.sessionId }, {
					client_command_id: id,
					payload: {
						queue_scope: queueScope, target_command_id: source.command_id,
						expected_input_item_id: source.input_item_id, expected_turn_id: turnId,
						expected_snapshot_event_seq: queue.snapshot_event_seq, requested_by: REQUESTER,
					},
				});
			} else {
				const guide = postTurnSteerRoute(world.context, params, messageBody("ordinary_source_guide"));
				expect(guide.body).toMatchObject({ status: "accepted", command_type: "turn.steer" });
				sourceSteerId = readCommandByClientIdSync(world.db, "ordinary_source_guide")!.command_id;
				expect(readTurnSteerSync(world.db, sourceSteerId)?.status).toBe("pending");
				expect(await postSessionStopRoute(world.context, { sessionId: params.sessionId, action: "stop" }, {
					client_command_id: "ordinary_stop", payload: { requested_by: REQUESTER },
				})).toMatchObject({ http_status: 200, body: { status: "applied" } });
				held.release();
				await initial;
				await world.waitForCaptainIdle();
				expect(readTurnSteerSync(world.db, sourceSteerId)?.status).toBe("needs_retarget");
				submit = (id) => postTurnSteerActionRoute(world.context, {
					...params, commandId: sourceSteerId!, action: "retarget",
				}, { client_command_id: id, payload: { requested_by: REQUESTER } });
			}
			await run(world, { submit, conversationId, turnId, sourceSteerId });
		} finally {
			held.release();
			await initial;
			await world.context.interruptExecutionService?.waitForIdle();
			await world.waitForCaptainIdle();
			await world.waitForAgentsIdle();
		}
	});
}

describe.each(routes)("runtime notice ids at the %s route", (route) => {
	it.each(RUNTIME_NOTICE_COMMAND_PREFIXES)("rejects %s without writing a new command", async (prefix) => {
		await withRoute(route, async (world, prepared) => {
			const before = commandCount(world);
			const sourceBefore = prepared.sourceSteerId
				? readTurnSteerSync(world.db, prepared.sourceSteerId) : undefined;
			const response = prepared.submit(`${prefix}from_a_user`);
			expect.soft(response.http_status).toBe(400);
			expect.soft(response.body).toMatchObject({
				error: { code: "reserved_client_command_id", message: REFUSAL_MESSAGE },
			});
			expect.soft(commandCount(world)).toEqual(before);
			if (prepared.sourceSteerId) {
				expect.soft(readTurnSteerSync(world.db, prepared.sourceSteerId)).toEqual(sourceBefore);
			}
		});
	});

	it("accepts an ordinary client command id through the same Guide, send-now or retarget route", async () => {
		await withRoute(route, async (world, prepared) => {
			const clientCommandId = "ordinary_route_request";
			const response = prepared.submit(clientCommandId);
			const commandType = route === "interrupt" ? "turn.interrupt_and_run"
				: route === "retarget" ? "steer.retarget_as_queue" : "turn.steer";
			expect(response).toMatchObject({ http_status: 200, body: {
				status: expect.stringMatching(/^(accepted|completed)$/), command_type: commandType,
			} });
			const stored = readCommandByClientIdSync(world.db, clientCommandId)!;
			expect(stored).toMatchObject({ command_type: commandType, target_conversation_id: prepared.conversationId });
			if (route === "retarget") {
				const source = readTurnSteerSync(world.db, prepared.sourceSteerId!)!;
				expect(source).toMatchObject({ status: "retargeted", retarget_command_id: stored.command_id });
				expect(stored.input_item_id).toBe(source.input_item_id);
				expect(stored.status).toBe("queued");
			} else if (route !== "interrupt") {
				expect(stored.target_turn_id).toBe(prepared.turnId);
			}
		});
	});
});
