import { describe, expect, it } from "vitest";
import type { AppServerContext } from "../../../../../server/bootstrap/contextTypes";
import {
	CONVERSATION_ITEM_PREVIEW_CHARS,
	getConversationPageRoute,
} from "../../../../../server/conversations/conversationPages";
import { readMessageDetail } from "../../../../../server/conversations/messagePages";
import type { JsonValue } from "../../../../../core";
import {
	applyQueuedCommand,
	completeModelCall,
	createActorConversation,
	createAINodeTurn,
	ensureCaptainActorConversation,
	spawnAgentChild,
	startModelCall,
	startToolInvocation,
	startTurn,
	submitCommand,
	submitConversationInputCommand,
	type SessionDbHandle,
	type SubmitCommandResult,
} from "../../../../../storage";
import {
	buildPromptAINodeDraftGraph,
	createRunningGraphNodeFixture,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { stageOrderedInputFixture } from "../../../../support/fixtures/orderedInput.support";

type TurnOwner = { actorId: string; conversationId: string; turnId: string };
function context(db: SessionDbHandle): AppServerContext {
	return {
		db,
		sessionId: db.session.session_id,
		projectRoot: db.session.project_root,
	} as AppServerContext;
}
function accepted(result: SubmitCommandResult) {
	if (result.kind !== "accepted" && result.kind !== "idempotent")
		throw new Error("Expected accepted fixture input");
	return result.command;
}
async function fixture(
	input: { text?: string; json?: JsonValue } = { text: "Delegate the task" },
) {
	const db = await openTempSessionDb("task_input_presentation");
	ensureCaptainActorConversation(db, {
		actor_id: "actor_captain",
		conversation_id: "conversation_captain",
	});
	const command = accepted(
		submitCommand(db, {
			command_type: "captain.send_message",
			client_command_id: "captain_input",
			conversation_id: "conversation_captain",
			input,
		}),
	);
	applyQueuedCommand(db, command.command_id, { turn_id: "turn_captain" });
	startTurn(db, "turn_captain");
	return {
		db,
		command,
		actorId: "actor_captain",
		conversationId: "conversation_captain",
		turnId: "turn_captain",
	};
}
function spawn(
	db: SessionDbHandle,
	parent: TurnOwner,
	name: string,
	text: string,
	actorKind: "ordinary" | "teammate" = "ordinary",
) {
	startModelCall(db, {
		model_call_id: `model_${name}`,
		turn_id: parent.turnId,
		provider_id: "fixture",
		model_id: "fixture",
	});
	completeModelCall(db, {
		model_call_id: `model_${name}`,
		responses: [
			{
				item_id: `tool_call_${name}`,
				item_kind: "tool_call",
				json_body: {
					model_tool_call_id: `call_${name}`,
					tool_id: "tool:agent.spawn",
					arguments_json: { prompt: text },
				},
			},
		],
		outcome: "success",
	});
	startToolInvocation(db, {
		tool_invocation_id: `spawn_${name}`,
		tool_id: "tool:agent.spawn",
		source: {
			model_call_id: `model_${name}`,
			tool_call_item_id: `tool_call_${name}`,
		},
	});
	const child = {
		actorId: `actor_${name}`,
		conversationId: `conversation_${name}`,
		turnId: `turn_${name}`,
	};
	createActorConversation(db, {
		actor_id: child.actorId,
		actor_kind: actorKind,
		conversation_id: child.conversationId,
		parent_actor_id: parent.actorId,
		...(actorKind === "teammate" ? { teammate_id: "reviewer" } : {}),
	});
	expect(
		spawnAgentChild(db, {
			agent_spawn_id: `spawn_${name}`,
			child_actor_id: child.actorId,
			child_turn_id: child.turnId,
			child_input_item_id: `input_${name}`,
			input: { kind: "agent.spawn_input", text },
		}),
	).toEqual({ kind: "spawned", child_turn_id: child.turnId });
	return child;
}
async function page(db: SessionDbHandle, conversationId: string) {
	const route = await getConversationPageRoute(context(db), {
		sessionId: db.session.session_id,
		conversationId,
	});
	if (route.body.status !== "ok") throw new Error("Expected Conversation DTO");
	expect(route.http_status).toBe(200);
	return route.body;
}
async function firstInput(db: SessionDbHandle, conversationId: string) {
	const item = (await page(db, conversationId)).recent_turns[0]?.input_item;
	if (!item) throw new Error("Expected actual Turn input item");
	return item;
}

describe("runtime-owned task input presentation", () => {
	it.each(["ordinary", "teammate"] as const)(
		"projects a real %s spawned task as prompt text before and after reopening",
		async (kind) => {
			const captain = await fixture();
			let db = captain.db;
			const prompt =
				"Review [the report](https://example.test/report).\nKeep {placeholder} and `const value = {ok: true}`.";
			const child = spawn(db, captain, "child", prompt, kind);
			for (let iteration = 0; iteration < 2; iteration++) {
				const item = await firstInput(db, child.conversationId);
				expect(item.body).toMatchObject({
					kind: "text",
					text: prompt,
					truncated: false,
					omitted_chars: 0,
				});
				expect(item.item_id).toBe("input_child");
				expect(JSON.stringify(item.body)).not.toContain("agent.spawn_input");
				const stored = db.sqlite
					.prepare(
						"SELECT json_body, text_body FROM conversation_items WHERE item_id=?",
					)
					.get(item.item_id) as { json_body: string; text_body: string | null };
				expect(JSON.parse(stored.json_body)).toEqual({
					kind: "agent.spawn_input",
					text: prompt,
				});
				expect(stored.text_body).toBeNull();
				if (iteration === 0) db = await reopenTempSessionDb(db);
			}
		},
	);
	it("bounds a nested child's prompt without parsing JSON or code inside its actual text", async () => {
		const captain = await fixture();
		const child = spawn(captain.db, captain, "parent", "Delegate the next step");
		startTurn(captain.db, child.turnId);
		const prompt =
			'{"kind":"user.example","text":"keep this JSON"}\n```ts\nconst report = {ok: true};\n```\n' +
			"Detailed task. ".repeat(2000);
		const nested = spawn(captain.db, child, "nested", prompt);
		expect((await firstInput(captain.db, nested.conversationId)).body).toEqual({
			kind: "text",
			text: prompt.slice(0, CONVERSATION_ITEM_PREVIEW_CHARS),
			truncated: true,
			omitted_chars: prompt.length - CONVERSATION_ITEM_PREVIEW_CHARS,
			max_chars: CONVERSATION_ITEM_PREVIEW_CHARS,
		});
	});
	it("preserves identical literal JSON and requested code in normal Captain text input", async () => {
		const prompt =
			'  {"kind":"agent.spawn_input","text":"literal user content"}\n```ts\nconst x = {text: "keep"};\n```  ';
		const captain = await fixture({ text: prompt });
		expect((await firstInput(captain.db, captain.conversationId)).body).toMatchObject(
			{ kind: "text", text: prompt, truncated: false },
		);
		const detail = readMessageDetail(
			context(captain.db),
			captain.command.input_item_id ?? "missing",
		);
		if (detail.status !== "ok")
			throw new Error("Expected accepted Captain detail");
		expect(detail.body).toMatchObject({ kind: "text", text: prompt });
	});
	it("does not infer a runtime envelope from arbitrary accepted user JSON", async () => {
		const json = {
			kind: "agent.spawn_input",
			text: "User-authored JSON object",
		};
		const captain = await fixture({ json });
		expect((await firstInput(captain.db, captain.conversationId)).body).toMatchObject(
			{ kind: "json", preview: JSON.stringify(json) },
		);
		const detail = readMessageDetail(
			context(captain.db),
			captain.command.input_item_id ?? "missing",
		);
		if (detail.status !== "ok")
			throw new Error("Expected accepted JSON detail");
		expect(detail.body).toMatchObject({
			kind: "json",
			preview: JSON.stringify(json),
		});
	});
	it("preserves the normalized AINode initial prompt as plain text", async () => {
		const db = await openTempSessionDb("initial_ai_input");
		const prompt =
			'{"kind":"agent.spawn_input","text":"authored AINode task"}';
		await createRunningGraphNodeFixture(db, {
			graphVersionId: "snapshot",
			flowRunId: "flow",
			nodeRunId: "node",
			graphNodeId: "ai_complete",
			draft: buildPromptAINodeDraftGraph(prompt),
		});
		const turn = createAINodeTurn(db, {
			node_run_id: "node",
			prompt,
		});
		expect((await firstInput(db, turn.conversation_id)).body).toMatchObject({
			kind: "text",
			text: prompt,
			truncated: false,
		});
	});
	it("keeps accepted ordered text-image-text-image content ahead of task-envelope projection", async () => {
		const captain = await fixture();
		const content = await stageOrderedInputFixture(captain.db);
		const text = '{"kind":"agent.spawn_input","text":"literal typed content"}';
		content.parts[0] = { type: "text", text };
		const command = accepted(
			submitConversationInputCommand(
				captain.db,
				{
					command_type: "captain.send_message",
					client_command_id: "ordered",
					conversation_id: captain.conversationId,
					input: {},
				},
				content,
			),
		);
		const item = (await page(captain.db, captain.conversationId)).queued_inputs.find(
			(entry) => entry.command_id === command.command_id,
		)?.item;
		if (item?.body.kind !== "text")
			throw new Error("Expected ordered input body");
		expect(item.body.parts?.map((part) => part.type)).toEqual([
			"text",
			"image",
			"text",
			"image",
		]);
		expect(item.body.parts?.[0]).toEqual({ type: "text", text });
		expect(
			item.body.parts?.filter((part) => part.type === "image"),
		).toHaveLength(2);
	});
});
