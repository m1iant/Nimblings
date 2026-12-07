import { describe, expect, it } from "vitest";
import {
	type AppServerContext,
	getConversationPageRoute,
} from "../../../../../server";
import type { JsonValue } from "../../../../../core";
import {
	completeModelCall,
	startModelCall,
	startToolInvocation,
} from "../../../../../storage";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { createRunningTestTurnOwner } from "../../../../support/harnesses/storageHarness";

describe("unlinked Conversation tool request", () => {
	it.each(["object", "string"])(
		"decodes the full %s arguments before protocol preview truncation",
		async (encoding) => {
			const args: JsonValue = {
				content: "request content ".repeat(5_000),
				path: "after-protocol-preview.txt",
				secret: "request-private-value",
				values: Array.from({ length: 205 }, (_, index) => index),
			};
			const fixture = await createCallFixture(
				encoding === "string" ? JSON.stringify(args) : args,
			);
			const item = await readCall(fixture.context);
			expect(item.body.kind).toBe("json");
			if (item.body.kind !== "json")
				throw new Error("Expected protocol preview");
			expect(item.body.truncated).toBe(true);
			expect(item.body.preview).not.toContain("after-protocol-preview.txt");
			expect(item.tool_request).toMatchObject({
				tool_id: "tool:file.write",
				input: { path: "after-protocol-preview.txt", secret: "request-private-value" },
				omitted: true,
			});
			expect(item.tool_request?.omitted_chars).toBeGreaterThan(0);
			expect(item.tool_request?.omitted_records).toBeGreaterThan(0);
			expect(JSON.stringify(item.tool_request)).not.toContain(
				"request content ".repeat(5_000),
			);
			expect(item.tool).toBeUndefined();
		},
	);

	it.each(["{not valid JSON", '{"value":1e400}', undefined])(
		"retains the actual tool identity when arguments are unavailable (%s)",
		async (args) => {
			const fixture = await createCallFixture(args);
			const item = await readCall(fixture.context);
			expect(item.tool_request).toEqual({
				tool_id: "tool:file.write",
				omitted: false,
				omitted_chars: 0,
				omitted_records: 0,
			});
			expect(item.tool).toBeUndefined();
		},
	);

	it("shows exact small arguments until an actual ToolInvocation is linked", async () => {
		const args = { path: "written.txt", content: "hello" };
		const fixture = await createCallFixture(args);
		const requested = await readCall(fixture.context);
		expect(requested.tool_request).toEqual({
			tool_id: "tool:file.write",
			input: args,
			omitted: false,
			omitted_chars: 0,
			omitted_records: 0,
		});
		startToolInvocation(fixture.db, {
			tool_invocation_id: "tool_invocation_request",
			tool_id: "tool:file.write",
			source: {
				model_call_id: "model_call_request",
				tool_call_item_id: "item_call_request",
			},
		});
		const linked = await readCall(fixture.context);
		expect(linked.tool_request).toBeUndefined();
		expect(linked.tool).toMatchObject({
			tool_invocation_id: "tool_invocation_request",
			tool_id: "tool:file.write",
			operation_status: "starting",
		});
		expect(linked.body).toEqual({ kind: "none" });
	});
});

async function createCallFixture(args: JsonValue | undefined) {
	const db = await openTempSessionDb();
	const owner = createRunningTestTurnOwner(db, "request");
	startModelCall(db, {
		model_call_id: "model_call_request",
		turn_id: owner.turn_id,
		provider_id: "fixture",
		model_id: "deterministic",
	});
	completeModelCall(db, {
		model_call_id: "model_call_request",
		responses: [
			{
				item_id: "item_call_request",
				item_kind: "tool_call",
				json_body: {
					model_tool_call_id: "call_request",
					tool_id: "tool:file.write",
					...(args !== undefined ? { arguments_json: args } : {}),
				},
			},
		],
	});
	const context = {
		db,
		sessionId: db.session.session_id,
		projectRoot: db.session.project_root,
	} as AppServerContext;
	return { db, context };
}

async function readCall(context: AppServerContext) {
	const response = await getConversationPageRoute(context, {
		sessionId: context.sessionId,
		conversationId: "conversation_request",
	});
	expect(response.http_status).toBe(200);
	if (response.body.status !== "ok")
		throw new Error("Expected conversation page");
	const item = response.body.recent_turns[0]?.items.find(
		(value) => value.item_id === "item_call_request",
	);
	if (!item) throw new Error("Missing stored tool call");
	return item;
}
