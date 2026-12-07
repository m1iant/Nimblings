import { describe, expect, it } from "vitest";

import type { OperationDetailView, OperationDTO } from "../../../../../server";
import { inlineOperationSummary } from "../../../../../webUI/operations/operationDetailContent";
import { omitRepeatedErrorText } from "../../../../../webUI/operations/genericToolPresentation";

describe("Tool error presentation", () => {
	it("removes only exact repeated error strings from structured diagnostics", () => {
		const error =
			"Graph revision failed compilation: variable count must be a number.";
		expect(
			omitRepeatedErrorText(
				{
					kind: "graph_input_failed",
					diagnostics: [
						{
							code: "graph_revision_rejected",
							message: error,
							path: "$.draft_graph.contract.variables[0].initial",
						},
					],
					note: "A different useful diagnostic remains visible.",
				},
				error,
			),
		).toEqual({
			kind: "graph_input_failed",
			diagnostics: [
				{
					code: "graph_revision_rejected",
					path: "$.draft_graph.contract.variables[0].initial",
				},
			],
			note: "A different useful diagnostic remains visible.",
		});
	});

	it("uses a short collapsed failure summary instead of repeating the full error", () => {
		const error = "Graph revision failed compilation: exact diagnostic text.";
		const operation = {
			view_boundary: { kind: "current_latest" },
			operation_id: "operation_graph_update",
			operation_kind: "tool",
			tool_id: "tool:graph.update",
			operation_status: "finished",
			outcome: "failure",
			title: "Graph Update",
			summary: error,
			target_ref: {
				kind: "operation",
				session_id: "session_test",
				operation_id: "operation_graph_update",
			},
			provenance_refs: [],
			created_at: "2026-08-24T23:59:59.000Z",
			updated_at: "2026-08-25T00:00:00.000Z",
			terminal_at: "2026-08-25T00:00:00.000Z",
		} satisfies OperationDTO;
		const view = {
			kind: "tool",
			tool_id: "tool:graph.update",
			result_summary: error,
			error: { message: error },
		} as Extract<OperationDetailView, { kind: "tool" }>;

		expect(inlineOperationSummary(operation, view)).toBe("Tool failed");
	});

	it("preserves the readable summary of a successful generic tool", () => {
		const operation = {
			view_boundary: { kind: "current_latest" },
			operation_id: "operation_graph_update_success",
			operation_kind: "tool",
			tool_id: "tool:graph.update",
			operation_status: "finished",
			outcome: "success",
			title: "Graph Update",
			summary: "Updated Typed workflow.",
			target_ref: {
				kind: "operation",
				session_id: "session_test",
				operation_id: "operation_graph_update_success",
			},
			provenance_refs: [],
			created_at: "2026-08-24T23:59:59.000Z",
			updated_at: "2026-08-25T00:00:00.000Z",
			terminal_at: "2026-08-25T00:00:00.000Z",
		} satisfies OperationDTO;
		const view = {
			kind: "tool",
			tool_id: "tool:graph.update",
			result_summary: "Updated Typed workflow.",
		} as Extract<OperationDetailView, { kind: "tool" }>;

		expect(inlineOperationSummary(operation, view)).toBe(
			"Updated Typed workflow.",
		);
	});
});
