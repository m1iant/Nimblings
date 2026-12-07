import { afterEach, describe, expect, it, vi } from "vitest";

import type { AppServerContext } from "../../../../../server";
import { createAppServerHttpReadRouter } from "../../../../../server/http/readRouter";
import type { OperationDetailFacts } from "../../../../../storage";
import {
	completeToolInvocation,
	ensureCaptainActorConversation,
	startToolInvocation,
	startTurn,
} from "../../../../../storage";
import { admitConversationTurn } from "../../../../support/fixtures/server/conversationFreshFixture.support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const directed = vi.hoisted(() => ({
	facts: undefined as OperationDetailFacts | undefined,
	diagnostics: [] as Array<[string, string]>,
}));

// The storage reader normally rejects these missing children before the
// presentation dispatcher sees them. Inject only its facts, keeping the real
// dispatcher, error mapping and HTTP response assembly under observation.
vi.mock("../../../../../storage", async (original) => {
	const storage = await original<typeof import("../../../../../storage")>();
	return {
		...storage,
		readOperationDetailFacts: (...args: Parameters<typeof storage.readOperationDetailFacts>) =>
			directed.facts ?? storage.readOperationDetailFacts(...args),
		OperationDetailFactError: class extends storage.OperationDetailFactError {
			constructor(code: ConstructorParameters<typeof storage.OperationDetailFactError>[0], diagnostic: string) {
				super(code, diagnostic);
				directed.diagnostics.push([code, diagnostic]);
			}
		},
	};
});

function expectedUnknownResponse(toolId: string) {
	const input = {
		value_kind: "object", has_string_values: true, has_number_values: false,
		has_boolean_values: false, has_null_values: false, has_array_values: false,
		has_object_values: false, key_count: 1, keys: ["query"], keys_truncated: false, key_limit: 8,
	};
	const structured = {
		...input, has_boolean_values: true, key_count: 2, keys: ["ok", "summary"],
	};
	const common = {
		tool_invocation_id: "operation_unknown", tool_id: toolId,
		operation_status: "finished", outcome: "success", has_input: true, input,
		ui_text_omitted: false, structured_keys: ["ok", "summary"], has_structured: true,
		structured, structured_value: { ok: true, summary: "Saved result." },
		has_detail: false, content_ref_count: 0,
	};
	const introspection = toolId === "tool:introspection.unknown";
	return {
		statusCode: 200,
		body: {
			status: "ok", session_id: "session_test", view_boundary: { kind: "current_latest" },
			operation: {
				view_boundary: { kind: "current_latest" }, operation_id: "operation_unknown",
				operation_kind: "tool", tool_id: toolId, operation_status: "finished", outcome: "success",
				title: "Tool invocation", summary: "Tool invocation completed successfully.",
				target_ref: { kind: "operation", session_id: "session_test", operation_id: "operation_unknown" },
				provenance_refs: [], created_at: "2030-01-01T00:00:03.000Z",
				updated_at: "2030-01-01T00:00:04.000Z", terminal_at: "2030-01-01T00:00:04.000Z",
			},
			title: "Tool invocation", summary: "Tool invocation completed successfully.", detail_kind: "tool",
			view: {
				kind: "tool", ...common, renderer_hint: introspection ? "generic" : "mcp",
				...(introspection ? {
					generic: { tool_detail_kind: "generic", renderer_hint: "generic", ...common },
					introspection: {
						dataset_label: "Runtime evidence", scope: "session", scope_label: "Session",
					},
				} : {
					input_value: { query: "saved" },
					mcp: {
						...(toolId === "mcp:a.b.c" ? { server_id: "a", tool_name: "b.c" } : {}),
						structured_keys: ["ok", "summary"],
					},
				}),
			},
			evidence_refs: [], content_refs: [],
			related_refs: [
				{ kind: "conversation", session_id: "session_test", conversation_id: "conversation_captain" },
				{ kind: "conversation_turn", session_id: "session_test", conversation_id: "conversation_captain", turn_id: "turn_unknown" },
			],
			actions: [], launched_by: { label: "Captain · Turn 1", target: { kind: "captain" } },
			...(introspection ? { parameters: [{ name: "query", value: "saved" }] } : {}),
		},
	};
}

afterEach(() => {
	directed.facts = undefined;
	directed.diagnostics.length = 0;
});

describe("Operation detail dispatch boundary", () => {
	it.each([
		["model", "ModelCall"],
		["typescript", "TypeScriptExecution"],
		["shell", "ShellProcess"],
		["tool", "ToolInvocation"],
	] as const)("preserves the complete missing %s subtype response and diagnostic", async (kind, subtype) => {
		directed.facts = {
			view_boundary: { kind: "current_latest" },
			operation: {
				operation_id: "operation_missing",
				operation_kind: kind,
				operation_status: "running",
				created_at: "2030-01-01T00:00:00.000Z",
				updated_at: "2030-01-01T00:00:00.000Z",
			},
		};
		const response = await createAppServerHttpReadRouter({ sessionId: "session_test" } as AppServerContext)
			.handle({ method: "GET", path: "/sessions/session_test/operations/operation_missing" });
		expect({ statusCode: response.statusCode, body: JSON.parse(response.body) }).toEqual({
			statusCode: 500,
			body: {
				status: "stored_fact_error",
				session_id: "session_test",
				operation_id: "operation_missing",
				error: {
					code: "operation_stored_fact_invalid",
					message: "Stored operation facts could not be materialized.",
				},
			},
		});
		expect(directed.diagnostics).toEqual([
			["operation_subtype_invalid", `Normalized ${subtype} detail is unavailable.`],
		]);
	});

	it.each(["mcp:x", "mcp:a.b.c", "mcp:", "tool:introspection.unknown"])(
		"preserves the complete response for an unregistered %s tool",
		async (toolId) => {
			const db = await openTempSessionDb();
			ensureCaptainActorConversation(db, { actor_id: "actor_captain", conversation_id: "conversation_captain", created_at: "2030-01-01T00:00:00.000Z" });
			admitConversationTurn(db, { commandId: "command_unknown", itemId: "item_unknown", turnId: "turn_unknown", text: "Read an unknown tool.", at: "2030-01-01T00:00:01.000Z" });
			startTurn(db, "turn_unknown", "2030-01-01T00:00:02.000Z");
			startToolInvocation(db, { tool_invocation_id: "operation_unknown", tool_id: toolId, direct: { turn_id: "turn_unknown", input: { query: "saved" } }, created_at: "2030-01-01T00:00:03.000Z" });
			completeToolInvocation(db, { tool_invocation_id: "operation_unknown", outcome: "success", result: { ok: true, summary: "Saved result." }, terminal_at: "2030-01-01T00:00:04.000Z" });
			const context = { sessionId: db.session.session_id, projectRoot: db.session.project_root, db } as AppServerContext;
			const response = await createAppServerHttpReadRouter(context).handle({ method: "GET", path: "/sessions/session_test/operations/operation_unknown" });
			expect({ statusCode: response.statusCode, body: JSON.parse(response.body) }).toEqual(expectedUnknownResponse(toolId));
		},
	);
});
