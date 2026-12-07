import { describe, expect, it } from "vitest";

import {
	GENERIC_NODE_FAILURE_MESSAGE,
	failureLabel,
	normalizeNodeFailure,
	shellExitCode,
} from "../../../../../server/flowRuns/nodeFailure";

describe("normalizeNodeFailure", () => {
	it("returns undefined for absent or null error_json", () => {
		expect(normalizeNodeFailure(undefined)).toBeUndefined();
		expect(normalizeNodeFailure(null)).toBeUndefined();
	});

	it("1. reads AINode diagnostics lists: provider overload, model giving up, limits and variable writes", () => {
		const overloaded = normalizeNodeFailure({
			diagnostics: [
				{
					code: "MODEL_CALL_FAILED",
					message: "Our servers are currently overloaded. Please try again later.",
				},
			],
		});
		expect(overloaded).toEqual({
			kind: "model_error",
			code: "MODEL_CALL_FAILED",
			message: "Our servers are currently overloaded. Please try again later.",
			diagnostics: [
				{
					code: "MODEL_CALL_FAILED",
					message: "Our servers are currently overloaded. Please try again later.",
				},
			],
		});
		const gaveUp = normalizeNodeFailure({
			diagnostics: [
				{ code: "AI_NODE_FAIL_CALLED", message: "Cannot produce a sentence matching ^(?=a)b$.", path: "reason" },
				{ code: "AI_NODE_RUNTIME_LIMIT_EXCEEDED", message: "AINode exceeded maxModelCallsPerTurn=12." },
			],
		});
		expect(gaveUp).toMatchObject({
			kind: "model_gave_up",
			code: "AI_NODE_FAIL_CALLED",
			message: "Cannot produce a sentence matching ^(?=a)b$.",
		});
		expect(gaveUp?.diagnostics).toHaveLength(2);
		expect(gaveUp?.diagnostics?.[1]).toEqual({
			code: "AI_NODE_RUNTIME_LIMIT_EXCEEDED",
			message: "AINode exceeded maxModelCallsPerTurn=12.",
		});
		expect(
			normalizeNodeFailure({
				diagnostics: [{ code: "AI_NODE_RUNTIME_LIMIT_EXCEEDED", message: "Limit." }],
			})?.kind,
		).toBe("model_error");
		expect(
			normalizeNodeFailure({
				diagnostics: [{ code: "FLOW_VARIABLE_WRITE_TYPE_MISMATCH", message: "Wrong type." }],
			})?.kind,
		).toBe("script_error");
	});

	it("2. reads guard rejections with structured expected/actual and guard evaluation errors", () => {
		const outputGuard = normalizeNodeFailure({
			guard_id: "output_guard",
			message: "The result must name the test command.",
		});
		expect(outputGuard).toEqual({
			kind: "output_guard",
			code: "guard_rejected",
			message: "The result must name the test command.",
			guard_id: "output_guard",
		});
		const contract = normalizeNodeFailure({
			message: "Expected input to match /^(?=a)b$/.",
			graph_node_id: "output",
			node_run_id: "node_2",
			guard_id: "incoming_contract",
			expected: { pattern: "^(?=a)b$" },
			actual: "A cat is resting in the sun.",
		});
		expect(contract).toEqual({
			kind: "input_guard",
			code: "guard_rejected",
			message: "Expected input to match /^(?=a)b$/.",
			guard_id: "incoming_contract",
			expected: '{"pattern":"^(?=a)b$"}',
			actual: "A cat is resting in the sun.",
		});
		expect(
			normalizeNodeFailure({
				guard_id: "input_guard",
				message: "Input guard rejected the value.",
			})?.kind,
		).toBe("input_guard");
		expect(
			normalizeNodeFailure({
				guard_id: "output_guard",
				code: "GUARD_EVALUATION_FAILED",
				message: "The guard script threw.",
			}),
		).toMatchObject({ kind: "guard_error", code: "GUARD_EVALUATION_FAILED" });
		expect(
			normalizeNodeFailure({
				guard_id: "incoming_contract",
				message: "GUARD_EVALUATION_FAILED: bad regex",
			})?.kind,
		).toBe("guard_error");
		const longExpected = normalizeNodeFailure({
			guard_id: "output_guard",
			message: "Too long.",
			expected: "x".repeat(1_000),
		});
		expect(longExpected?.expected?.length).toBe(401);
	});

	it("3. reads a Decision without a matching edge", () => {
		expect(
			normalizeNodeFailure({
				code: "decision_no_matching_edge",
				message: 'Decision returned "maybe", which matches no outgoing edge.',
				decision_value: "maybe",
				diagnostics: {
					code: "decision_no_matching_edge",
					message: 'Decision returned "maybe", which matches no outgoing edge.',
				},
			}),
		).toEqual({
			kind: "no_branch",
			code: "decision_no_matching_edge",
			message: 'Decision returned "maybe", which matches no outgoing edge.',
		});
	});

	it("4. reads ToolError shapes and recognises Shell exits", () => {
		expect(
			normalizeNodeFailure({
				code: "tool_node_missing_tool",
				message: "ToolNode fetch requires config.tool_name.",
				retryable: false,
			}),
		).toEqual({
			kind: "tool_error",
			code: "tool_node_missing_tool",
			message: "ToolNode fetch requires config.tool_name.",
		});
		const exit = normalizeNodeFailure({
			code: "shell_command_failed",
			message: "Command exited with exit code 3.",
		});
		expect(exit).toMatchObject({ kind: "shell_exit", code: "shell_command_failed" });
		expect(failureLabel(exit!)).toBe("exit 3");
		expect(shellExitCode({ code: "shell_exit_code_127", message: "Command failed." })).toBe(127);
		expect(
			failureLabel({ kind: "shell_exit", code: "shell_nonzero_exit", message: "Command failed." }),
		).toBe("shell error");
		expect(
			normalizeNodeFailure({
				error: { code: "CHECKER_TIMEOUT", message: "The checker timed out." },
			}),
		).toMatchObject({ kind: "tool_error", code: "CHECKER_TIMEOUT", message: "The checker timed out." });
	});

	it("5. reads an admission denied by the ability policy", () => {
		expect(
			normalizeNodeFailure({
				message: "Node admission was denied by its ability policy.",
				graph_node_id: "shell",
				node_run_id: "node_shell_1",
			}),
		).toEqual({
			kind: "policy_denied",
			code: "policy_denied",
			message: "Node admission was denied by its ability policy.",
		});
	});

	it("6. reads a runtime exception, including the flattened TypeScript shape", () => {
		expect(
			normalizeNodeFailure({
				message: "committed before notification",
				name: "Error",
				stack: "Error: committed before notification\n    at /workspace/project/src/x.ts:1:1",
				node_run_id: "node_ts",
				graph_node_id: "fails",
				diagnostics: {
					message: "committed before notification",
					name: "Error",
					stack: "Error: committed before notification",
				},
			}),
		).toEqual({
			kind: "runtime_exception",
			code: "Error",
			message: "committed before notification",
		});
	});

	it("7. keeps a recorded code and uses the generic sentence only for unknown shapes", () => {
		expect(
			normalizeNodeFailure({
				code: "recoverable_model_failure",
				internal_note: "must not be exposed directly",
			}),
		).toEqual({
			kind: "unknown",
			code: "recoverable_model_failure",
			message: GENERIC_NODE_FAILURE_MESSAGE,
		});
		expect(normalizeNodeFailure({ unrelated: true })).toEqual({
			kind: "unknown",
			code: "step_failed",
			message: GENERIC_NODE_FAILURE_MESSAGE,
		});
		expect(normalizeNodeFailure("plain failure text")).toEqual({
			kind: "unknown",
			code: "step_failed",
			message: "plain failure text",
		});
	});

	it("shows messages, diagnostics and guard values as recorded, bounded in length", () => {
		const failure = normalizeNodeFailure({
			diagnostics: [
				{
					code: "MODEL_CALL_FAILED",
					message:
						"Request failed for /workspace/project/src/util.py using api_key=\"MODEL_SECRET\" and Authorization: Bearer HEADER_SECRET",
				},
			],
			access_token: "TOP_LEVEL_SECRET",
		});
		expect(failure?.message).toBe(
			"Request failed for /workspace/project/src/util.py using api_key=\"MODEL_SECRET\" and Authorization: Bearer HEADER_SECRET",
		);
		const guard = normalizeNodeFailure({
			guard_id: "output_guard",
			message: "Wrote to /Users/private-person/out.txt",
			actual: { path: "/Users/private-person/out.txt", password: "GUARD_SECRET" },
		});
		expect(guard?.message).toBe("Wrote to /Users/private-person/out.txt");
		expect(JSON.parse(guard?.actual ?? "null")).toEqual({ path: "/Users/private-person/out.txt", password: "GUARD_SECRET" });
		const long = normalizeNodeFailure({ code: "x", message: "m".repeat(2_000) });
		expect(long?.message.length).toBe(1_201);
	});

	it("labels every kind with a short lowercase phrase", () => {
		const labels = (
			[
				"model_error",
				"model_gave_up",
				"tool_error",
				"script_error",
				"output_guard",
				"input_guard",
				"policy_denied",
				"no_branch",
				"guard_error",
				"runtime_exception",
				"unknown",
			] as const
		).map((kind) => failureLabel({ kind, code: "c", message: "m" }));
		expect(labels).toEqual([
			"model error",
			"gave up",
			"tool error",
			"script error",
			"output guard",
			"input guard",
			"policy denied",
			"no branch",
			"guard error",
			"runtime error",
			"failed",
		]);
	});
});
