import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	readGraphPreview,
} from "../../../../../server";
import { createMemoryGraphPreviewStore } from "../../../../support/fakes/graphPreviewStoreMemory";
import {
	writeTestGraphPreview,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("server GraphPreview diagnostics", () => {
	it("summarizes diagnostic details without exposing raw stored payloads", async () => {
		const db = await openTempSessionDb("session_app_server");
		const graphPreviewStore = createMemoryGraphPreviewStore();
		const context: AppServerContext = {
			sessionId: "session_app_server",
			db,
			graphPreviewStore,
			flowRunService: {
				async startGraphVersionRun() {
					throw new Error(
						"GraphPreview diagnostics read must not start FlowRun",
					);
				},
			},
		};

		await writeTestGraphPreview(db, {
			graphPreviewId: "graph_preview_diagnostic_shape",
			graphId: "graph_diagnostic_shape",
			name: "Graph diagnostic shape",
			diagnostics: [
				{
					severity: "error",
					code: "GRAPH_GUARD_INVALID",
					path: "$.nodes[0].input_guard",
					message: "Guard selector is invalid.",
					details: {
						selector: {
							source_node_id: "SECRET_GRAPH_DIAGNOSTIC_SOURCE",
							input_name: "secret_input",
						},
						items: ["SECRET_GRAPH_DIAGNOSTIC_ITEM"],
						note: "SECRET_GRAPH_DIAGNOSTIC_NOTE",
						count: 1,
						enabled: true,
					},
				},
			],
			eligibleForConfirmation: false,
			createdByConversationId: "conversation_graph_diagnostic",
			createdByTurnId: "turn_graph_diagnostic",
			createdAt: "2026-05-23T09:00:00.000Z",
			graphPreviewStore,
		});

		const page = await readGraphPreview(
			context,
			"graph_preview_diagnostic_shape",
		);

		if (page.status === "not_found")
			throw new Error("Expected GraphPreviewDTO.");
		expect(page.status).toBe("invalid");
		expect(page.diagnostics[0]).toMatchObject({
			code: "GRAPH_GUARD_INVALID",
			message: "Guard selector is invalid.",
			details: {
				details_shape: {
					value_kind: "object",
					key_count: 5,
					keys: ["count", "enabled", "items", "note", "selector"],
					truncated_keys: false,
					primitive_value_count: 3,
					nested_value_count: 2,
					has_string_values: true,
					has_number_values: true,
					has_boolean_values: true,
					has_null_values: false,
					has_array_values: true,
					has_object_values: true,
				},
			},
		});
		const serialized = JSON.stringify(page);
		expect(page).toMatchObject({
			graph_id: "graph_diagnostic_shape",
			graph_preview_id: "graph_preview_diagnostic_shape",
			revision_ordinal: 1,
			name: "Graph diagnostic shape",
		});
		expect(serialized).not.toContain("SECRET_GRAPH_DIAGNOSTIC_SOURCE");
		expect(serialized).not.toContain("SECRET_GRAPH_DIAGNOSTIC_NOTE");
		expect(serialized).not.toContain("SECRET_GRAPH_DIAGNOSTIC_ITEM");
		expect(serialized).not.toContain("prompt_text");
		expect(serialized).not.toContain('"feedback":');
		expect(serialized).not.toContain("secret_input");
		expect(serialized).not.toContain("source_node_id");
		expect(JSON.stringify(page.diagnostics)).not.toContain("input_name");
		expect(serialized).not.toContain("diagnostics_json");
	});
});
