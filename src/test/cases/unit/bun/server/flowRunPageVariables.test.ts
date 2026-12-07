import { describe, expect, it } from "vitest";

import { createGraphFixtureBuilder } from "../../../../support";
import type { AppServerContext } from "../../../../../server";
import type { JsonValue } from "../../../../../core";
import { readFlowRunPage } from "../../../../../server";
import { publicFlowRunVariableText } from "../../../../../server/flowRuns/flowRunPageDtos";
import { writeFlowRunVariable } from "../../../../../storage";
import {
	createRunningGraphNodeFixture,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("server command boundary: FlowRun page variables", () => {
	it("summarizes the current JSON value without inventing writer or history facts", async () => {
		const db = await openTempSessionDb();
		const draft = createGraphFixtureBuilder({
			contract: { variables: [{ name: "state", type: "json" }] },
		})
			.start("start")
			.typeScriptNode("writer", {
				code:
					'ctx.variables.set("state", { status: "ready" }); return "done"',
				writes_variables: ["state"],
			})
			.end("end")
			.edge("e_start_writer", "start", "writer")
			.edge("e_writer_end", "writer", "end")
			.build();
		await createRunningGraphNodeFixture(db, {
			graphVersionId: "graph_snapshot_json_variable_summary",
			flowRunId: "flow_run_json_variable_summary",
			nodeRunId: "node_run_json_variable_summary",
			graphNodeId: "writer",
			draft,
		});
		writeFlowRunVariable(db, {
			flow_run_id: "flow_run_json_variable_summary",
			node_run_id: "node_run_json_variable_summary",
			variable_name: "state",
			is_set: true,
			value: {
				status: "ready",
				secret_nested: { token: "SECRET_FLOW_VARIABLE_TOKEN" },
			},
		});
		const context = {
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
		} as AppServerContext;

		const page = await readFlowRunPage(
			context,
			"flow_run_json_variable_summary",
		);

		expect(page).toMatchObject({
			status: "ok",
			variables: [
				{
					flow_run_id: "flow_run_json_variable_summary",
					graph_version_id: "graph_snapshot_json_variable_summary",
					variable_name: "state",
					variable_type: "json",
					is_set: true,
					has_value: true,
					value_kind: "object",
					value_shape: {
						value_kind: "object",
						key_count: 2,
						keys: ["secret_nested", "status"],
						primitive_value_count: 1,
						nested_value_count: 1,
					},
				},
			],
		});
		if (page?.status !== "ok") throw new Error("expected FlowRun page");
		expect(page.variables[0]).not.toHaveProperty("value_json");
		expect(page.variables[0]).not.toHaveProperty("writer");
		expect(page.variables[0]).not.toHaveProperty("event_seq");
		expect(page.variables[0]?.value_preview?.text).toContain('"status": "ready"');
		// The preview shows the stored value, nested fields included.
		expect(page.variables[0]?.value_preview?.text).toContain('"token": "SECRET_FLOW_VARIABLE_TOKEN"');
	});
	it("shows a variable's complete value as JSON even when it looks like a node result", () => {
		const values: JsonValue[] = [
			{ text: "hello" },
			{ text: "ORIGINAL_TEXT", data: { token: "VALUE" } },
			{ status: "ready", nested: { path: "/Users/someone/a.txt" } },
			[1, "two", null],
			42,
			null,
		];
		for (const value of values) {
			expect(JSON.parse(publicFlowRunVariableText(value))).toEqual(value);
		}
		expect(publicFlowRunVariableText("plain text")).toBe('"plain text"');
	});
});
