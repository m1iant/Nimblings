import { handleAppServerHttpMutationRequest } from "../../../../../server/http/mutationRouter";
import { describe, expect, it } from "vitest";
import { RUNTIME_NOTICE_COMMAND_PREFIXES } from "../../../../../core";
import { readConversationRoomSync } from "../../../../../storage";
import { createGraphFixtureBuilder } from "../../../../support";
import { testTime } from "../../../../support/common/testTime";
import { type AsyncKeepWorld, withAsyncKeepWorld } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { drainAppServerRuntime } from "../../../../support/harnesses/appServerHarness";

const TEAMMATE = "notice-id-teammate";
const REFUSAL_MESSAGE =
	"client_command_id may not start with agent_spawn_notice_, captain_runtime_notice_, captain_flow_terminal_: the runtime uses these for its own notices.";
const MESSAGE = "A user message, not a runtime notice.";
const targets = ["idle-teammate", "working-teammate", "ai-node"] as const;
type Target = (typeof targets)[number];
type Destination = { conversationId: string; nodeRunId?: string };

function storedCounts(world: AsyncKeepWorld) {
	return {
		commands: world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM commands").get(),
		items: world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM conversation_items").get(),
	};
}

async function send(
	world: AsyncKeepWorld,
	target: Target,
	destination: Destination,
	clientCommandId: string,
) {
	const response = target === "ai-node"
		? await handleAppServerHttpMutationRequest(world.context, {
			method: "POST",
			path: `/sessions/${world.context.sessionId}/ai-nodes/${destination.nodeRunId}/messages`,
			body: JSON.stringify({
				client_command_id: clientCommandId,
				payload: { message_text: MESSAGE, requested_by: { actor_id: "actor_captain" } },
			}),
		})
		: await handleAppServerHttpMutationRequest(world.context, {
			method: "POST",
			path: `/sessions/${world.context.sessionId}/conversations/${destination.conversationId}/agent-messages`,
			body: JSON.stringify({ client_command_id: clientCommandId, payload: { message: MESSAGE } }),
		});
	return { statusCode: response.statusCode, body: JSON.parse(response.body) as Record<string, unknown> };
}

async function withTarget(
	target: Target,
	run: (world: AsyncKeepWorld, destination: Destination) => Promise<void>,
) {
	await withAsyncKeepWorld({
		tag: `reserved-notice-id-${target}`,
		teammates: [teammateDefinition(TEAMMATE, "Answer the person.")],
		script: (call) => call.request.provenance.node_run_id
			? { tools: [{ tool_call_id: `finish_${call.index}`, tool_id: "tool:ai_node.complete", arguments_json: { text: "Done." } }] }
			: { text: "Direct reply." },
	}, async (world) => {
		const { conversationId } = world.teammates.get(TEAMMATE)!;
		if (target === "idle-teammate") {
			expect(readConversationRoomSync(world.db, conversationId).kind).toBe("none");
			await run(world, { conversationId });
			await world.waitForAgentsIdle();
			return;
		}

		const graph = createGraphFixtureBuilder({ contract: { teammate_refs: [{ teammateId: TEAMMATE }] } })
			.start("start")
			.aiNode("work", { context_mode: "fresh", initial_prompt: "Do the node task.", teammate_ref: { teammateId: TEAMMATE } })
			.end("end").edge("in", "start", "work").edge("out", "work", "end").build();
		graph.nodes.find((node) => node.graph_node_id === "work")!.ability_request = {
			id: "notice-id-node", profile: "custom", tools: { toolIds: { allow: ["tool:ai_node.complete"] } },
		};
		const held = world.model.holdRequest((call) => Boolean(call.request.provenance.node_run_id));
		const saved = await world.saveGraph(graph, "notice-id-node");
		const started = await world.context.flowRunService!.startGraphVersionRun({
			...saved, clientCommandId: "start-notice-id-node", requestedBy: { actorId: "actor_captain" },
		});
		expect(started.status).toBe("accepted");
		const work = drainAppServerRuntime(world.context, started.flowRunId);
		void work.catch(() => undefined);
		try {
			await expect.poll(() => world.model.requests.some((call) => Boolean(call.request.provenance.node_run_id)), {
				timeout: testTime(10_000),
			}).toBe(true);
			const call = await held.entered;
			const nodeRunId = call.request.provenance.node_run_id!;
			expect(readConversationRoomSync(world.db, conversationId)).toMatchObject({ kind: "working", node_run_id: nodeRunId });
			await run(world, { conversationId, nodeRunId });
		} finally {
			held.release();
			await work;
		}
	});
}

describe.each(targets)("runtime notice ids at the %s message route", (target) => {
	it.each(RUNTIME_NOTICE_COMMAND_PREFIXES)("rejects %s without writing a command or item", async (prefix) => {
		await withTarget(target, async (world, destination) => {
			const before = storedCounts(world);
			const response = await send(world, target, destination, `${prefix}from_a_user`);
			// Check both the wire refusal and its lack of durable effects even on the failing baseline.
			expect.soft(response.statusCode).toBe(400);
			expect.soft(response.body).toMatchObject({ code: "reserved_client_command_id", message: REFUSAL_MESSAGE });
			expect.soft(storedCounts(world)).toEqual(before);
		});
	});

	it("accepts an ordinary client command id through the same route", async () => {
		await withTarget(target, async (world, destination) => {
			const clientCommandId = "client_ordinary_message";
			const response = await send(world, target, destination, clientCommandId);
			expect(response.statusCode).toBe(200);
			expect(response.body).toMatchObject({
				status: target === "idle-teammate" ? "accepted" : target === "working-teammate" ? "guided" : "accepted",
			});
			expect(world.db.sqlite.prepare("SELECT command_type, target_conversation_id FROM commands WHERE client_command_id=?").get(clientCommandId)).toEqual({
				command_type: target === "idle-teammate" ? "ainode.send_message" : "turn.steer",
				target_conversation_id: destination.conversationId,
			});
		});
	});
});
