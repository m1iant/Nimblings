import { describe, expect, it } from "vitest";
import type { AppServerContext, OperationDTO } from "../../../../../server";
import {
	type OperationDetailSource,
	type TypeScriptExecutionDetailSource,
	typeScriptOperationDetailDTO,
} from "../../../../../server/readModel/detailDtos";
import { TOOL_DETAIL_VALUE_MAX_CHARS } from "../../../../../server/operations/toolDetailMaterialization";
import type { JsonValue } from "../../../../../core";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("AppServer TypeScript OperationDetail materialization", () => {
	it("retains near-limit bodies and non-empty prefixes over 64K", async () => {
		const db = await openTempSessionDb();
		const context: AppServerContext = {
			sessionId: "session_app_server",
			db,
			projectRoot: "/Users/test-user/private/project",
			flowRunService: {
				async startGraphVersionRun() {
					throw new Error("unused");
				},
			},
		};
		const near = execution({
			result_json: {
				rows: Array.from({ length: 5 }, (_, index) => ({
					index,
					body: `result-${index}-${"n".repeat(500)}`,
				})),
			},
			diagnostics_json: Array.from({ length: 5 }, (_, index) => ({
				code: `near_${index}`,
				message: "n".repeat(500),
			})),
		});
		const nearDetail = typeScriptOperationDetailDTO(
			context,
			operationRow(),
			operationDTO(),
			near,
			{ code: "return 42;" },
		);
		if (nearDetail.view.kind !== "typescript")
			throw new Error("Expected TypeScript detail.");
		expect(nearDetail.view.result_value_omitted).toBeUndefined();
		expect(nearDetail.view.diagnostics_value_omitted).toBeUndefined();
		expect(JSON.stringify(nearDetail.view.result_value)).toContain("result-4-");
		expect(JSON.stringify(nearDetail.view.diagnostics_value)).toContain(
			"near_4",
		);

		const over = execution({
			result_json: {
				rows: Array.from({ length: 240 }, (_, index) => ({
					index,
					body: `result-${index}-${"r".repeat(600)}`,
				})),
			},
			diagnostics_json: Array.from({ length: 240 }, (_, index) => ({
				code: `over_${index}`,
				message: "d".repeat(600),
			})),
		});
		const overDetail = typeScriptOperationDetailDTO(
			context,
			operationRow(),
			operationDTO(),
			over,
			{ code: "return 42;" },
		);
		if (overDetail.view.kind !== "typescript")
			throw new Error("Expected TypeScript detail.");
		expect(overDetail.view.result_value).toMatchObject({
			rows: expect.arrayContaining([expect.objectContaining({ index: 0 })]),
		});
		expect(overDetail.view.result_value_omitted).toBe(true);
		expect(overDetail.view.result_value_omitted_chars).toBeGreaterThan(0);
		expect(overDetail.view.result_value_omitted_records).toBeGreaterThan(0);
		expect(overDetail.view.diagnostics_value).toEqual(
			expect.arrayContaining([expect.objectContaining({ code: "over_0" })]),
		);
		expect(overDetail.view.diagnostics_value_omitted).toBe(true);
		expect(overDetail.view.diagnostics_value_omitted_chars).toBeGreaterThan(0);
		expect(overDetail.view.diagnostics_value_omitted_records).toBeGreaterThan(
			0,
		);
		expect(
			JSON.stringify(overDetail.view.result_value).length,
		).toBeLessThanOrEqual(64_000);
		expect(
			JSON.stringify(overDetail.view.diagnostics_value).length,
		).toBeLessThanOrEqual(64_000);
	});

	it("bounds TypeScript input immediately below, at, and above 64,000 serialized characters", async () => {
		const db = await openTempSessionDb();
		const context = appServerContext(db);
		const below = boundaryInput(TOOL_DETAIL_VALUE_MAX_CHARS - 1);
		const at = boundaryInput(TOOL_DETAIL_VALUE_MAX_CHARS);
		const above = boundaryInput(TOOL_DETAIL_VALUE_MAX_CHARS + 1);

		expect(JSON.stringify(below)).toHaveLength(TOOL_DETAIL_VALUE_MAX_CHARS - 1);
		expect(JSON.stringify(at)).toHaveLength(TOOL_DETAIL_VALUE_MAX_CHARS);
		expect(JSON.stringify(above)).toHaveLength(TOOL_DETAIL_VALUE_MAX_CHARS + 1);

		const belowView = typeScriptView(context, below);
		const atView = typeScriptView(context, at);
		const aboveView = typeScriptView(context, above);
		expect(belowView.input_value).toEqual(below);
		expect(belowView.input_value_omitted).toBeUndefined();
		expect(atView.input_value).toEqual(at);
		expect(atView.input_value_omitted).toBeUndefined();
		expect(JSON.stringify(aboveView.input_value)).toHaveLength(
			TOOL_DETAIL_VALUE_MAX_CHARS,
		);
		expect(aboveView.input_value_omitted).toBe(true);
		expect(aboveView.input_value_omitted_chars).toBe(1);
		expect(aboveView.input_value_omitted_records).toBeUndefined();
	});

	it("shows TypeScript input values as written while bounding nested records", async () => {
		const db = await openTempSessionDb();
		const context = appServerContext(db);
		let nested: JsonValue = "visible-deep-tail";
		for (let depth = 0; depth < 8; depth += 1) nested = { next: nested };
		const view = typeScriptView(context, {
			api_key: "PRIVATE_API_KEY",
			local_path: "/Users/test-user/private/project/src/private-input.ts",
			endpoint:
				"https://private-user:private-password@example.test/data?token=PRIVATE_URL_TOKEN&mode=safe",
			headers:
				"Authorization: Bearer PRIVATE_BEARER\nCookie: session=PRIVATE_COOKIE",
			nested,
			rows: Array.from({ length: 205 }, (_, index) => ({ index })),
		});
		const serialized = JSON.stringify(view.input_value);

		// Values are shown as written; only the depth and item budget cut the input.
		expect(view.input_value).toMatchObject({
			api_key: "PRIVATE_API_KEY",
			local_path: "/Users/test-user/private/project/src/private-input.ts",
			endpoint:
				"https://private-user:private-password@example.test/data?token=PRIVATE_URL_TOKEN&mode=safe",
			headers:
				"Authorization: Bearer PRIVATE_BEARER\nCookie: session=PRIVATE_COOKIE",
		});
		expect(serialized).toContain("nested value omitted");
		expect(serialized).not.toContain("[redacted]");
		expect(view.input_value_omitted).toBe(true);
		expect(view.input_value_omitted_records).toBeGreaterThan(0);
		expect(serialized.length).toBeLessThanOrEqual(
			TOOL_DETAIL_VALUE_MAX_CHARS,
		);
	});
});

function appServerContext(
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
): AppServerContext {
	return {
		sessionId: "session_app_server",
		db,
		projectRoot: "/Users/test-user/private/project",
		flowRunService: {
			async startGraphVersionRun() {
				throw new Error("unused");
			},
		},
	};
}

function typeScriptView(context: AppServerContext, input: JsonValue) {
	const detail = typeScriptOperationDetailDTO(
		context,
		operationRow(),
		operationDTO(),
		execution({ input_json: input }),
		{ code: "return 42;" },
	);
	if (detail.view.kind !== "typescript")
		throw new Error("Expected TypeScript detail.");
	return detail.view;
}

function boundaryInput(serializedChars: number): JsonValue {
	const valueChars = serializedChars - 29;
	if (valueChars < 48_000 || valueChars > 64_000) {
		throw new Error("Boundary fixture length is outside its four-string range.");
	}
	return {
		a: "a".repeat(16_000),
		b: "b".repeat(16_000),
		c: "c".repeat(16_000),
		d: "d".repeat(valueChars - 48_000),
	};
}

function execution(
	overrides: Partial<TypeScriptExecutionDetailSource>,
): TypeScriptExecutionDetailSource {
	return {
		typescript_execution_id: "typescript_materialization",
		operation_id: "operation_typescript_materialization",
		operation_status: "finished",
		outcome: "success",
		input_json: {},
		flow_run_id: "flow_run_typescript_materialization",
		node_run_id: "node_run_typescript_materialization",
		graph_snapshot_id: "graph_snapshot_typescript_materialization",
		graph_node_id: "node_typescript_materialization",
		attempt: 1,
		created_at: "2026-08-27T00:00:00.000Z",
		updated_at: "2026-08-27T00:00:01.000Z",
		terminal_at: "2026-08-27T00:00:01.000Z",
		...overrides,
	};
}

function operationRow(): OperationDetailSource {
	return {
		operation_id: "operation_typescript_materialization",
		operation_kind: "typescript",
		operation_status: "finished",
		outcome: "success",
		created_at: "2026-08-27T00:00:00.000Z",
		started_at: "2026-08-27T00:00:00.000Z",
		updated_at: "2026-08-27T00:00:01.000Z",
		terminal_at: "2026-08-27T00:00:01.000Z",
	};
}

function operationDTO(): OperationDTO {
	return {
		view_boundary: { kind: "current_latest" },
		operation_id: "operation_typescript_materialization",
		operation_kind: "typescript",
		operation_status: "finished",
		outcome: "success",
		title: "TypeScript",
		summary: "TypeScript completed.",
		target_ref: {
			kind: "operation",
			session_id: "session_app_server",
			operation_id: "operation_typescript_materialization",
		},
		provenance_refs: [],
		created_at: "2026-08-27T00:00:00.000Z",
		started_at: "2026-08-27T00:00:00.000Z",
		updated_at: "2026-08-27T00:00:01.000Z",
		terminal_at: "2026-08-27T00:00:01.000Z",
	};
}
