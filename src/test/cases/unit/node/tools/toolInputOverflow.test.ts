import { describe, expect, it } from "vitest";

import { assertModelResponseToolInputAdmission } from "../../../../../model";
import {
	MAX_TOOL_INPUT_BYTES,
	sortedJsonByteLength,
} from "../../../../../storage/storagePolicy";
import {
	createToolInvocationService,
	createToolRegistry,
} from "../../../../../tools";
import { createInMemoryToolInvocationPersistence } from "../../../../support/fakes/toolInvocationPersistenceMemory";
import {
	createNoContentToolInvocationPersistence,
	echoHandler,
	structuredRecord,
} from "../../../../support/harnesses/toolsHarness";

describe("tools invocation service: input admission and single ownership", () => {
	it("admits exactly 1 MiB and rejects 1 MiB + 1 before model or direct persistence", async () => {
		const exact = exactNormalizedInput(MAX_TOOL_INPUT_BYTES);
		const oversized = exactNormalizedInput(MAX_TOOL_INPUT_BYTES + 1);
		expect(sortedJsonByteLength(exact)).toBe(MAX_TOOL_INPUT_BYTES);
		expect(sortedJsonByteLength(oversized)).toBe(MAX_TOOL_INPUT_BYTES + 1);

		expect(() =>
			assertModelResponseToolInputAdmission({
				status: "completed",
				tool_calls: [
					{
						tool_call_id: "model_tool_call_exact_limit",
						tool_id: "tool:fake.echo",
						arguments_json: exact,
					},
				],
			}),
		).not.toThrow();
		expect(() =>
			assertModelResponseToolInputAdmission({
				status: "completed",
				tool_calls: [
					{
						tool_call_id: "model_tool_call_over_limit",
						tool_id: "tool:fake.echo",
						arguments_json: oversized,
					},
				],
			}),
		).toThrow(expect.objectContaining({ code: "tool_input_too_large" }));

		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry([echoHandler()]),
			persistence,
		});
		await expect(
			service.execute({
				tool_id: "tool:fake.echo",
				input: oversized,
				surface: "test",
				tool_invocation_id: "tool_invocation_over_limit",
				operation_id: "operation_over_limit",
				provenance: {},
			}),
		).rejects.toMatchObject({ code: "tool_input_too_large" });
		expect(persistence.events).toEqual([]);
		expect(persistence.artifacts).toEqual([]);
	});

	it("keeps an admitted direct input only in the started request identity", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry([echoHandler()]),
			persistence,
		});
		const input = { text: "x".repeat(20 * 1024) };

		const result = await service.execute({
			tool_id: "tool:fake.echo",
			input,
			surface: "test",
			tool_invocation_id: "tool_invocation_large_input",
			operation_id: "operation_large_input",
			provenance: {},
		});

		expect(result.result.ok).toBe(true);
		expect(persistence.artifacts).toEqual([]);
		expect(persistence.events[0]?.artifact_links).toBeUndefined();
		expect(persistence.events[0]?.request_identity?.input).toEqual(input);
		expect(persistence.events[0]?.payload).toMatchObject({
			policy_evidence: {
				kind: "tool_argument_policy_evidence",
				tool_id: "tool:fake.echo",
			},
		});
		expect(structuredRecord(persistence.events[0]?.payload).input_json).toBe(
			undefined,
		);
		expect(structuredRecord(persistence.events[0]?.payload).input_ref).toBe(
			undefined,
		);
	});

	it("keeps denied and invalid direct input in the single request-identity owner", async () => {
		const largeInput = { text: "x".repeat(20 * 1024) };
		const deniedPersistence = createNoContentToolInvocationPersistence();
		const deniedService = createToolInvocationService({
			registry: createToolRegistry([echoHandler()]),
			persistence: deniedPersistence,
		});

		await deniedService.execute({
			tool_id: "tool:fake.echo",
			input: largeInput,
			surface: "test",
			tool_invocation_id: "tool_invocation_large_denied",
			operation_id: "operation_large_denied",
			provenance: {},
			deny: {
				code: "tool_denied",
				message: "Denied before handler execution.",
				retryable: false,
			},
		});

		expect(deniedPersistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.denied",
		]);
		expect(deniedPersistence.events[0]?.payload).toMatchObject({
			policy_evidence: {
				kind: "tool_argument_policy_evidence",
				tool_id: "tool:fake.echo",
			},
		});
		expect(deniedPersistence.events[0]?.request_identity?.input).toEqual(
			largeInput,
		);
		expect(structuredRecord(deniedPersistence.events[0]?.payload)).not.toHaveProperty(
			"input_json",
		);

		const invalidPersistence = createNoContentToolInvocationPersistence();
		const invalidService = createToolInvocationService({
			registry: createToolRegistry(),
			persistence: invalidPersistence,
		});

		await invalidService.execute({
			tool_id: "tool:missing",
			input: largeInput,
			surface: "test",
			tool_invocation_id: "tool_invocation_large_invalid",
			operation_id: "operation_large_invalid",
			provenance: {},
		});

		expect(invalidPersistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.invalid",
		]);
		expect(invalidPersistence.events[0]?.request_identity?.input).toEqual(
			largeInput,
		);
		expect(structuredRecord(invalidPersistence.events[0]?.payload)).not.toHaveProperty(
			"input_json",
		);
	});
});

function exactNormalizedInput(bytes: number): { text: string } {
	const emptyBytes = sortedJsonByteLength({ text: "" });
	if (bytes < emptyBytes) throw new Error("Requested JSON size is too small.");
	return { text: "x".repeat(bytes - emptyBytes) };
}
