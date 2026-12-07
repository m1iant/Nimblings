import { describe, expect, it } from "vitest";
import { type JsonValue } from "../../../../core";
import { resolveNodeAbilityPolicy } from "../../../../abilityPolicy";
import { buildStaticAINodeModelRequest } from "../../../../modelContext";
import {
	createAuthoringWaitingResponse,
	DEFAULT_SCENARIO_INPUT_POLICY,
	isAuthenticAuthoringWaitingResponse,
} from "../../../tooling/replay/engine/scenarioInput";
import {
	actualModelRequest,
	authoringCaller,
	authoringScenario,
	baseScenario,
	conversationMessageAction,
	expectDiagnostic,
	expectRecursivelyFrozen,
	expectExportedToolProjection,
	graphChannel,
	graphResponse,
	inputError,
	type JsonRecord,
	modelInputItem,
	modelOutputContract,
	modelToolSpec,
	parse,
	realTeammateModelToolSpecs,
	realStaticAINodeRequest,
	realFileMutationFollowups,
	fileMutationRequest,
	runtimeHistoryItems,
	runtimeHistoryRequest,
	captainMessage,
	captainPromptAction,
	captainResponse,
	sessionCreateAction,
	withExportedRuntimeIds,
} from "../../../support/replay/engine/scenarioInputHarness.support";
import { markModelInputItemForRecordingNormalization, prepareModelRequestForDispatch } from "../../../../modelContext/recordingNormalization";
import { type ModelInputItem, type ModelRequest, type ModelToolSpec } from "../../../../model";
import { startToolInvocation } from "../../../../storage";
import {
	materializeToolResult,
	normalizeToolResult,
} from "../../../../storage/operations/toolResultCodec";
import {
	createRunningTestTurnOwner,
} from "../../../support/harnesses/storageHarness";
import { openTempSessionDb } from "../../../support/storage/tempSessionDbHooks";
import { testTime } from "../../../support/common/testTime";

describe("authoring_waiting_response public handoff", () => {
	it("preserves complete authenticated Teammate and Actor runtime histories under the handoff cap", () => {
		const teammateText = "Earlier Teammate work with unique facts.\n".repeat(2_100);
		const actorText = "Accepted Actor result and unresolved verification.\n".repeat(2_300);
		const loaded = parse(authoringScenario(), [captainMessage(), captainResponse()]);
		const histories = runtimeHistoryItems(teammateText, actorText);
		for (const items of [[histories[0]!], [histories[1]!], histories]) {
			const request = runtimeHistoryRequest(items);
			const before = JSON.stringify(request);
			const waiting = createAuthoringWaitingResponse(loaded, authoringCaller(prepareModelRequestForDispatch(request), { channel_id: "flow-1.implement-cli" }));
			const published = waiting.actual_request as unknown as ModelRequest;
			for (const original of items) {
				const actual = published.input.find((item) => item.title === original.title && item.text.length > DEFAULT_SCENARIO_INPUT_POLICY.max_text_bytes)!;
				expect(actual.text).toBe(original.text.replace("Turn history-turn [", "Turn [REDACTED] ["));
				expect(actual.provenance).toEqual(original.provenance?.component === "storage"
					? { component: "storage", ref: "[REDACTED]" } : original.provenance);
				expect(actual.kind).toBe(original.kind);
				expect(actual.role_hint).toBe(original.role_hint);
			}
			expect(JSON.stringify(published)).toContain("Current queued user message: finish verification.");
			expect(JSON.stringify(request)).toBe(before);
			expect(isAuthenticAuthoringWaitingResponse(waiting)).toBe(true);
			expectRecursivelyFrozen(waiting);
			expect(Buffer.byteLength(JSON.stringify(waiting))).toBeLessThanOrEqual(DEFAULT_SCENARIO_INPUT_POLICY.max_handoff_bytes);
		}
	});

	it("keeps runtime-history authority, closed representation, authored limits and the total cap enforced", () => {
		const largeText = "Unique historical facts.\n".repeat(3_000);
		const [teammate, actor] = runtimeHistoryItems(largeText, largeText) as [ModelInputItem, ModelInputItem];
		const loaded = parse(authoringScenario(), [captainMessage(), captainResponse()]);
		const caller = (request: ModelRequest) => authoringCaller(request, { channel_id: "flow-1.implement-cli" });
		const detached = runtimeHistoryRequest([teammate, actor]);
		detached.input[detached.input.length - 2] = structuredClone(teammate);
		const modified = runtimeHistoryRequest([structuredClone(teammate)]);
		modified.input.at(-1)!.text += "changed history";
		const unqualified = [
			{ ...teammate, kind: "instruction" as const },
			{ ...teammate, layer: "node_tasks" as const },
			{ ...teammate, title: "Different history" },
			{ ...teammate, role_hint: "assistant" as const },
			{ ...teammate, provenance: { component: "llm-context" as const } },
			{ ...teammate, text: largeText },
			{ ...teammate, text: teammate.text.replace('"assistant"', '"unsupported"') },
			{ ...teammate, text: teammate.text.replace('"role":', '"extra":true,"role":') },
			{ ...teammate, text: teammate.text.slice(0, -1) },
			{ ...teammate, provenance: { component: "storage" as const, ref: largeText } },
			structuredClone(actor),
		];
		for (const request of [
			...unqualified.map((item) => runtimeHistoryRequest([item])),
			detached, modified, structuredClone(runtimeHistoryRequest([teammate, actor])),
			realStaticAINodeRequest({ ordinaryPrompt: largeText }).request,
		]) expectDiagnostic(() => createAuthoringWaitingResponse(loaded, caller(request)), "AUTHORING_CALLER_SHAPE");
		const overTotal = runtimeHistoryRequest(runtimeHistoryItems("Earlier facts.\n".repeat(80_000), "Prior results.\n".repeat(80_000)));
		expectDiagnostic(() => createAuthoringWaitingResponse(loaded, caller(overTotal)), "AUTHORING_CALLER_SHAPE");
		expect(inputError(() => parse(authoringScenario(), [captainMessage({ content: largeText }), captainResponse()])).diagnostics.length).toBeGreaterThan(0);
	});

	it("exports bounded real File-write/update evidence from the dispatched request", async () => {
		const source = '// "gallery"\n'.repeat(4_000);
		const loaded = parse(authoringScenario(), [captainMessage(), captainResponse()]);
		for (const followup of await realFileMutationFollowups(source)) {
			expect(followup.ok).toBe(true);
			const request = fileMutationRequest(followup);
			const input = request.input.at(-1)!;
			const before = JSON.stringify(request);
			expect(Buffer.byteLength(input.text)).toBeLessThanOrEqual(DEFAULT_SCENARIO_INPUT_POLICY.max_text_bytes);
			const result = createAuthoringWaitingResponse(loaded, authoringCaller(request, { channel_id: "flow-1.implement-cli" }));
			expectExportedToolProjection(request, result);
			expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(DEFAULT_SCENARIO_INPUT_POLICY.max_handoff_bytes);
			expect(JSON.stringify(request)).toBe(before);
			expect(isAuthenticAuthoringWaitingResponse(result)).toBe(true);
			expectRecursivelyFrozen(result);
		}
	});

	it("rejects detached or changed File-write/update request evidence", async () => {
		const loaded = parse(authoringScenario(), [captainMessage(), captainResponse()]);
		for (const followup of await realFileMutationFollowups('// "gallery"\n'.repeat(4_000))) {
			const changedRendering = fileMutationRequest(followup);
			changedRendering.input.at(-1)!.text += "\nUnique appended evidence";
			for (const candidate of [structuredClone(fileMutationRequest(followup)), changedRendering]) {
				expectDiagnostic(() => createAuthoringWaitingResponse(loaded, authoringCaller(candidate, { channel_id: "flow-1.implement-cli" })), "AUTHORING_CALLER_SHAPE");
			}
		}
	});

	it("exports materialized Shell results as their actual bounded model projection", async () => {
		const db = await openTempSessionDb();
		const owner = createRunningTestTurnOwner(db, "authoring_shell");
		startToolInvocation(db, {
			tool_invocation_id: "tool_authoring_shell",
			tool_id: "tool:shell.exec",
			direct: { turn_id: owner.turn_id, input: { command: "prestart inspection" } },
		});
		// Actual096 persisted a foreground shell_preview with 27,224 stdout bytes,
		// a 27,223-byte summary, and an 84,864-byte builder input (64 KiB limit).
		const stdout = `${"HTTP backlog and full source evidence\n".padEnd(27_223, "x")}\n`;
		const structured = {
			command_display: "prestart inspection".padEnd(836, " "),
			cwd: "/workspace/http-example", duration_ms: 127, exit_code: 0,
			mode: "foreground", shell: "/bin/sh", signal: null,
			stderr_bytes: 0, stderr_preview: "", stderr_truncated: false,
			stdout_bytes: 27_224, stdout_preview: stdout,
			stdout_truncated: false, timed_out: false,
		};
		const loaded = parse(authoringScenario(), [captainMessage(), captainResponse()]);
		for (const failed of [false, true]) {
			const evidence = failed ? {
				...structured, exit_code: 2,
				stderr_preview: `${"unique stderr evidence".padEnd(17_000, "e")}\n`,
				stderr_bytes: 17_001, stderr_truncated: true, stdout_truncated: true,
				timed_out: true, signal: "SIGTERM",
			} : structured;
			const normalized = normalizeToolResult(db, "tool_authoring_shell", {
				ok: !failed,
				summary: failed ? "Shell command timed out after 1000ms." : stdout.trim(),
				modelText: [stdout.trim(), evidence.stderr_preview.trim()].filter(Boolean).join("\n"),
				structured: evidence,
			});
			if (!failed) {
				expect(normalized.payload.codec).toBe("boundedStructured");
				expect(normalized.payload.model_render).toBe("shell_output");
				expect(normalized.payload.model_text).toBe(stdout.trim());
			}
			const result = materializeToolResult(db, normalized);
			const makeRequest = (facts: JsonValue = evidence, modelText = result.modelText) =>
				prepareModelRequestForDispatch(realStaticAINodeRequest({
					structured: facts,
					toolResult: { ...result, toolId: "tool:shell.exec", modelText, contentRefs: [] },
				}).request);
			const request = makeRequest();
			const sourceItem = request.input.find((item) => item.kind === "tool_result");
			if (!sourceItem) throw new Error("Missing native Shell followup.");
			expect(Buffer.byteLength(sourceItem.text)).toBeLessThanOrEqual(DEFAULT_SCENARIO_INPUT_POLICY.max_text_bytes);
			expect(Buffer.byteLength(sourceItem.tool_result?.modelText ?? "")).toBeLessThan(DEFAULT_SCENARIO_INPUT_POLICY.max_text_bytes);
			const before = JSON.stringify(request);
			const waiting = createAuthoringWaitingResponse(loaded, authoringCaller(
				request, { channel_id: "flow-1.implement-cli" },
			));
			expect(isAuthenticAuthoringWaitingResponse(waiting)).toBe(true);
			const published = waiting.actual_request as unknown as ModelRequest;
			const item = published.input.find((entry) => entry.kind === "tool_result");
			if (!item) throw new Error("Missing exported Shell followup.");
			expectExportedToolProjection(request, waiting);
			expect(Buffer.byteLength(item.text)).toBeLessThan(DEFAULT_SCENARIO_INPUT_POLICY.max_text_bytes);
			expect(item.tool_result?.structured).toEqual(withExportedRuntimeIds(sourceItem.tool_result?.structured));
			expect(item.tool_result?.ok).toBe(!failed);
			expect(item.tool_result?.summary).toBe(sourceItem.tool_result?.summary);
			expect(item.tool_result?.modelText).toBe(sourceItem.tool_result?.modelText);
			expect(item.text).toContain(`Model text:\n${sourceItem.tool_result?.modelText}`);
			expect(waiting.verified_prior_runtime_facts).toContainEqual(item);
			expect(JSON.stringify(request)).toBe(before);
			if (failed) continue;
			// Unique model-facing prose is retained; only the correlated Structured copy goes.
			const uniqueRequest = makeRequest(evidence, `${result.modelText}\nunique model-only fact`);
			const uniqueWaiting = createAuthoringWaitingResponse(loaded, authoringCaller(
				uniqueRequest, { channel_id: "flow-1.implement-cli" },
			));
			expect(JSON.stringify(uniqueWaiting.actual_request)).toContain("unique model-only fact");
			const drifted = makeRequest();
			const driftedItem = drifted.input.find((entry) => entry.kind === "tool_result");
			if (!driftedItem) throw new Error("Missing Shell drift check input.");
			driftedItem.text = sourceItem.text.replace("HTTP backlog", "Changed backlog");
			for (const invalid of [
				drifted,
			]) {
				expectDiagnostic(() => createAuthoringWaitingResponse(loaded, authoringCaller(
					invalid, { channel_id: "flow-1.implement-cli" },
				)), "AUTHORING_CALLER_SHAPE");
			}
		}
	}, testTime(30_000));

	for (const ok of [true, false]) {
		it(`exports a real ${ok ? "successful" : "failed"} Shell follow-up with matching execution status`, () => {
			const { request } = realStaticAINodeRequest({
				structured: { exit_code: ok ? 0 : 2, stdout_truncated: false },
				toolResult: {
					toolId: "tool:shell.exec", ok,
					summary: ok ? "Shell command completed." : "Shell command exited with code 2.",
					modelText: ok ? "26 passed" : "unknown source vertex",
				},
			});
			const loaded = parse(authoringScenario(), [captainMessage(), captainResponse()]);
			const waiting = createAuthoringWaitingResponse(loaded, authoringCaller(
				prepareModelRequestForDispatch(request),
				{ channel_id: "flow-1.implement-cli" },
			));
			const published = waiting.actual_request as unknown as ModelRequest;
			const toolItem = published.input.find((item) => item.kind === "tool_result")!;
			expect(waiting.status).toBe("authoring_waiting_response");
			expect(toolItem.tool_result?.ok).toBe(ok);
			expect(toolItem.tool_result?.structured).toMatchObject({ exit_code: ok ? 0 : 2 });
			expect(toolItem.tool_result?.modelText).toContain(ok ? "26 passed" : "unknown source vertex");
			if (!ok) expect(toolItem.tool_result?.modelText).toContain("Shell command exited with code 2.");
			expect(toolItem.text).toContain(`Model text:\n${toolItem.tool_result?.modelText}`);
		});
	}

	it("normalizes a real static AINode request and preserves real Teammate tool schemas", () => {
		const runtimeIds = {
			actor: "actor-remediation-sensitive",
			conversation: "conversation-remediation-sensitive",
			turn: "turn-remediation-sensitive",
			flowRun: "flow-run-remediation-sensitive",
			nodeRun: "node-run-remediation-sensitive",
			graphVersion: "graph-version-remediation-sensitive",
			graphNode: "graph-node-remediation-sensitive",
		};
		const ordinaryTask =
			"Create or update the requested Teammate, then report only real tool outcomes.";
		const effectivePolicy = resolveNodeAbilityPolicy({
			nodeKind: "AINode",
			graphNodeId: runtimeIds.graphNode,
			now: () => "2026-07-13T00:00:00.000Z",
		}).effectivePolicy;
		const request = buildStaticAINodeModelRequest({
			model: {
				provider_id: "ai-node-provider-sensitive",
				model_id: "ai-node-model-sensitive",
			},
			requestProvenance: {
				session_id: "session-ai-node-remediation-sensitive",
				actor_id: runtimeIds.actor,
				conversation_id: runtimeIds.conversation,
				turn_id: runtimeIds.turn,
				flow_run_id: runtimeIds.flowRun,
				node_run_id: runtimeIds.nodeRun,
				graph_version_id: runtimeIds.graphVersion,
				graph_node_id: runtimeIds.graphNode,
			},
			recording: { request_match_key: "ai-node-recording-shape" },
			inference: { temperature: 0.25, max_tokens: 2_048 },
			baseInstructions: "Follow the real Nimblings runtime contract.",
			actorDefinition: {
				actorKind: "captain_agent",
				displayName: "Runtime worker",
				text: "Use only visible tools.",
			},
			sessionProjectContext: ordinaryTask,
			visit: { graphNodeId: runtimeIds.graphNode },
			nodeTasks: { title: "Node tasks", text: ordinaryTask },
			owningActorHistory: [
				{
					turnId: runtimeIds.turn,
					role: "assistant",
					text: "Continue the ordinary task.",
					flowRunId: runtimeIds.flowRun,
					nodeRunId: runtimeIds.nodeRun,
				},
			],
			toolResultFollowups: [
				{ resultItemId: "message-remediation-sensitive", toolCallId: "spawn-remediation-sensitive",
				  toolId: "tool:agent.spawn", ok: true, modelText: "Use the verified parent result." },
				{
					toolCallId: "tool-call-remediation-sensitive",
					toolId: "tool:teammate.list",
					ok: true,
					summary: "The real list operation completed.",
					modelText: "Use the returned Teammate list.",
					structured: { count: 1 },
					contentRefs: ["content-ref-remediation-sensitive"],
					toolArguments: { project_root: "." },
					providerMetadata: {
						client_secret: "teammate-secret-sensitive",
					},
				},
			],
			abilities: {
				effectivePolicy,
				nodeKind: "AINode",
				actorKind: "captain_agent",
				toolCatalog: { specs: realTeammateModelToolSpecs() },
			},
			output: {
				requiresStructuredUserInput: true,
				structuredResultHint: {
					type: "object",
					properties: {
						model: { type: "string" },
						provider: { type: "string" },
						token: { type: "string" },
						hash: { type: "string" },
						id: { type: "string" },
					},
				},
			},
		}).request;
		const loaded = parse(authoringScenario(), [captainMessage(), captainResponse()]);
		const result = createAuthoringWaitingResponse(
			loaded,
			authoringCaller(request, {
				channel_id: "flow-1.implement-cli",
			}),
		);
		const originalCreate = request.tools?.find(
			(tool) => tool.id === "tool:teammate.create",
		);
		const originalUpdate = request.tools?.find(
			(tool) => tool.id === "tool:teammate.update",
		);
		const publicCreate = result.visible_tools.find(
			(tool) => tool.id === "tool:teammate.create",
		);
		const publicUpdate = result.visible_tools.find(
			(tool) => tool.id === "tool:teammate.update",
		);

		expect(result.visible_tools.map((tool) => tool.id)).toEqual(
			expect.arrayContaining([
				"tool:ai_node.complete",
				"tool:ai_node.fail",
				"tool:user.input_request",
				"tool:teammate.create",
				"tool:teammate.update",
			]),
		);
		expect(publicCreate?.input_schema).toEqual(originalCreate?.input_schema);
		expect(publicUpdate?.input_schema).toEqual(originalUpdate?.input_schema);
		if (!publicCreate)
			throw new Error("Expected the public Teammate create tool.");
		expect(
			((publicCreate.input_schema as JsonRecord).properties as JsonRecord)
				.model,
		).toEqual({ type: "string" });
		expect(result.output_contract).toEqual(request.output_contract);
		expect(result.actual_request).toMatchObject({
			inference: { temperature: 0.25, max_tokens: 2_048 },
			recording: { request_match_key: "ai-node-recording-shape" },
		});
		expect(result.actual_request.input).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ kind: "tool_result" }),
			]),
		);
		const serialized = JSON.stringify(result);
		expect(serialized).toContain(ordinaryTask);
		for (const runtimeId of [
			...Object.values(runtimeIds),
			"session-ai-node-remediation-sensitive",
			"message-remediation-sensitive",
			"tool-call-remediation-sensitive",
			"content-ref-remediation-sensitive",
			"teammate-secret-sensitive",
		]) {
			expect(serialized).not.toContain(runtimeId);
		}
		expect(Object.isFrozen(result.visible_tools)).toBe(true);
		expect(Object.isFrozen(publicCreate?.input_schema)).toBe(true);
	});

	it("redacts nested typed tool-result metadata from the builder-rendered copy without losing safe authoring context", () => {
		const sensitiveValues = {
			camel: `actor_${"4".repeat(32)}`,
			snake: `operation_${"5".repeat(32)}`,
			compound: `content_${"6".repeat(32)}`,
		};
		const structured = {
			status: "ready_for_truthful_followup",
			safe: { count: 2, label: "preserve-this-structured-result" },
			runtime: {
				actorId: sensitiveValues.camel,
				operation_id: sensitiveValues.snake,
				sourceContentRef: sensitiveValues.compound,
			},
		};
		const { request } = realStaticAINodeRequest({ structured });
		const originalSnapshot = JSON.stringify(request);
		const originalCreate = request.tools?.find(
			(tool) => tool.id === "tool:teammate.create",
		);
		const originalUpdate = request.tools?.find(
			(tool) => tool.id === "tool:teammate.update",
		);
		const loaded = parse(authoringScenario(), [captainMessage(), captainResponse()]);

		const result = createAuthoringWaitingResponse(
			loaded,
			authoringCaller(request, { channel_id: "flow-1.implement-cli" }),
		);
		const publicInput = result.actual_request.input as readonly JsonRecord[];
		const publicToolItem = publicInput.find(
			(item) => item.kind === "tool_result",
		)!;
		const publicToolResult = publicToolItem.tool_result as JsonRecord;
		const publicStructured = publicToolResult.structured as JsonRecord;
		const publicRuntime = publicStructured.runtime as JsonRecord;
		const publicCreate = result.visible_tools.find(
			(tool) => tool.id === "tool:teammate.create",
		);
		const publicUpdate = result.visible_tools.find(
			(tool) => tool.id === "tool:teammate.update",
		);

		expect(publicRuntime).toEqual({
			actorId: "[REDACTED]",
			operation_id: "[REDACTED]",
			sourceContentRef: "[REDACTED]",
		});
		expect(publicStructured.safe).toEqual({
			count: 2,
			label: "preserve-this-structured-result",
		});
		expect(publicToolResult).toMatchObject({
			summary: "The real Teammate lookup completed.",
			modelText: "Use the safe Teammate result for the next response.",
		});
		expect(publicToolItem.text).toContain(
			"Summary: The real Teammate lookup completed.",
		);
		expect(publicToolItem.text).toContain(
			"Model text:\nUse the safe Teammate result for the next response.",
		);
		expect(publicToolItem.text).toContain(
			'"label":"preserve-this-structured-result"',
		);
		expect(publicToolItem.text).toContain('"actorId":"[REDACTED]"');
		for (const sensitive of Object.values(sensitiveValues)) {
			expect(JSON.stringify(result)).not.toContain(sensitive);
			expect(publicToolItem.text).not.toContain(sensitive);
		}
		expect(publicCreate?.input_schema).toEqual(originalCreate?.input_schema);
		expect(publicUpdate?.input_schema).toEqual(originalUpdate?.input_schema);
		expect(result.output_contract).toEqual(request.output_contract);
		expect(JSON.stringify(request)).toBe(originalSnapshot);
		expect(structured.runtime).toEqual({
			actorId: sensitiveValues.camel,
			operation_id: sensitiveValues.snake,
			sourceContentRef: sensitiveValues.compound,
		});
		expect(Object.isFrozen(result)).toBe(true);
		expect(Object.isFrozen(publicStructured)).toBe(true);
		expect(Object.isFrozen(publicStructured.safe)).toBe(true);
	});
});

describe("authoring_waiting_response public handoff", () => {
	it("redacts generated runtime identities by value throughout structured results while preserving safe business data", () => {
		const runtimeValues = {
			ordinary: `actor_${"1".repeat(32)}`,
			nested: `operation_${"2".repeat(32)}`,
			array: `content_${"3".repeat(32)}`,
			arrayObject: `node_run_${"4".repeat(32)}`,
		};
		const structured = {
			owner: runtimeValues.ordinary,
			nested: { selected: runtimeValues.nested },
			items: [runtimeValues.array, { runtime: runtimeValues.arrayObject }],
			model: "business model v2",
			provider: "warehouse team",
			token: "arcade score token",
			hash: "catalog hash label",
			id: "business-item-17",
			primitives: {
				nil: null,
				disabled: false,
				count: 0,
				unicode: 'Snow and stars — "quoted"\nnext line',
				emptyObject: {},
				emptyArray: [],
				array: [null, false, 0, "Keep unchanged"],
			},
		};
		const expectedStructured = {
			...structured,
			owner: "[REDACTED]",
			nested: { selected: "[REDACTED]" },
			items: ["[REDACTED]", { runtime: "[REDACTED]" }],
		};
		const { request } = realStaticAINodeRequest({ structured });
		const originalSnapshot = JSON.stringify(request);
		const originalCreate = request.tools?.find(
			(tool) => tool.id === "tool:teammate.create",
		);
		const originalUpdate = request.tools?.find(
			(tool) => tool.id === "tool:teammate.update",
		);
		const loaded = parse(authoringScenario(), [captainMessage(), captainResponse()]);

		const result = createAuthoringWaitingResponse(
			loaded,
			authoringCaller(request, { channel_id: "flow-1.implement-cli" }),
		);
		const publicInput = result.actual_request.input as readonly JsonRecord[];
		const publicToolItem = publicInput.find(
			(item) => item.kind === "tool_result",
		)!;
		const publicToolResult = publicToolItem.tool_result as JsonRecord;
		const publicStructured = publicToolResult.structured as JsonRecord;
		const publicCreate = result.visible_tools.find(
			(tool) => tool.id === "tool:teammate.create",
		);
		const publicUpdate = result.visible_tools.find(
			(tool) => tool.id === "tool:teammate.update",
		);

		expect(publicStructured).toEqual(expectedStructured);
		expect(publicToolItem.text).toContain(
			`Structured: ${JSON.stringify(expectedStructured)}`,
		);
		expect(publicToolResult).toMatchObject({
			summary: "The real Teammate lookup completed.",
			modelText: "Use the safe Teammate result for the next response.",
		});
		for (const runtimeValue of Object.values(runtimeValues)) {
			expect(JSON.stringify(result)).not.toContain(runtimeValue);
		}
		expect(publicCreate?.input_schema).toEqual(originalCreate?.input_schema);
		expect(publicUpdate?.input_schema).toEqual(originalUpdate?.input_schema);
		expect(result.output_contract).toEqual(request.output_contract);
		expect(JSON.stringify(request)).toBe(originalSnapshot);
		expect(structured.owner).toBe(runtimeValues.ordinary);
		expect(structured.items).toEqual([
			runtimeValues.array,
			{ runtime: runtimeValues.arrayObject },
		]);
		expect(Object.isFrozen(publicStructured)).toBe(true);
		expect(Object.isFrozen(publicStructured.primitives)).toBe(true);
		expect(
			Object.isFrozen((publicStructured.primitives as JsonRecord).array),
		).toBe(true);
	});
});

describe("authoring_waiting_response public handoff", () => {
	const sourceGraphHash = "0123456789abcdef".repeat(4);

	const sourceGraphVersionId = `graph_version_${sourceGraphHash.slice(0, 24)}`;

	const sourceWebClientCommandId = (
		timestamp: number,
		randomValue: number,
	): string =>
		`client_command_web_${timestamp}_${randomValue.toString(36).slice(2)}`;

	const shortSourceWebClientCommandId = sourceWebClientCommandId(7, 0.5);

	const longSourceWebClientCommandId = sourceWebClientCommandId(
		Date.now(),
		0.123456789,
	);

	const zeroSuffixSourceWebClientCommandId = sourceWebClientCommandId(
		Date.now(),
		0,
	);

	const sourceGraphPreviewId = `graph_preview_${longSourceWebClientCommandId}`;

	const zeroSuffixSourceGraphPreviewId = `graph_preview_${zeroSuffixSourceWebClientCommandId}`;

	const sourceCaptainGraphPreviewId = `${sourceGraphPreviewId}.graph_preview`;

	const zeroSuffixSourceCaptainGraphPreviewId = `${zeroSuffixSourceGraphPreviewId}.graph_preview`;

	const currentProductionStructuredIdentityCases = [
		["GraphVersion graph-hash identity", sourceGraphVersionId],
		["Web client-command identity", shortSourceWebClientCommandId],
		[
			"zero-suffix Web client-command identity",
			zeroSuffixSourceWebClientCommandId,
		],
		["GraphPreview Web-command identity", sourceGraphPreviewId],
		[
			"zero-suffix GraphPreview Web-command identity",
			zeroSuffixSourceGraphPreviewId,
		],
		["Captain-derived GraphPreview identity", sourceCaptainGraphPreviewId],
		[
			"zero-suffix Captain-derived GraphPreview identity",
			zeroSuffixSourceCaptainGraphPreviewId,
		],
	] as const;

	it.each(currentProductionStructuredIdentityCases)(
		"redacts the current production-generated %s in typed and exactly correlated rendered structured data",
		(ignoredLabel, runtimeIdentity) => {
			const structured = {
				neutral: {
					value: runtimeIdentity,
				},
			};
			const expectedStructured = {
				neutral: {
					value: "[REDACTED]",
				},
			};
			const { request } = realStaticAINodeRequest({ structured });
			const sourceRequest = request;
			const sourceBytes = JSON.stringify(request);
			const loaded = parse(authoringScenario(), [
				captainMessage(),
				captainResponse(),
			]);

			for (let publication = 0; publication < 2; publication += 1) {
				const result = createAuthoringWaitingResponse(
					loaded,
					authoringCaller(request, {
						channel_id: "flow-1.implement-cli",
					}),
				);
				const publicToolItem = (
					result.actual_request.input as readonly JsonRecord[]
				).find((item) => item.kind === "tool_result")!;
				const publicStructured = (publicToolItem.tool_result as JsonRecord)
					.structured;
				const structuredLines = String(publicToolItem.text)
					.split(/\r\n?|\n/u)
					.filter((line) => line.startsWith("Structured: "));

				expect(publicStructured).toEqual(expectedStructured);
				expect(structuredLines).toEqual([
					`Structured: ${JSON.stringify(expectedStructured)}`,
				]);
				expect(JSON.stringify(result)).not.toContain(runtimeIdentity);
				expect(request).toBe(sourceRequest);
				expect(JSON.stringify(request)).toBe(sourceBytes);
				expectRecursivelyFrozen(result);
			}
		},
	);

	it("redacts all current forms at string edges and beside punctuation or Unicode boundaries", () => {
		const identities = [
			sourceGraphVersionId,
			shortSourceWebClientCommandId,
			zeroSuffixSourceWebClientCommandId,
			sourceGraphPreviewId,
			zeroSuffixSourceGraphPreviewId,
			sourceCaptainGraphPreviewId,
			zeroSuffixSourceCaptainGraphPreviewId,
		] as const;
		const structured = {
			boundary_cases: identities.flatMap((identity) => [
				`${identity} tail`,
				`head ${identity}`,
				`(${identity}),`,
				`ウ${identity}エ`,
			]),
		};
		const expectedStructured = {
			boundary_cases: identities.flatMap(() => [
				"[REDACTED] tail",
				"head [REDACTED]",
				"([REDACTED]),",
				"ウ[REDACTED]エ",
			]),
		};
		const { request } = realStaticAINodeRequest({ structured });
		const sourceBytes = JSON.stringify(request);
		const loaded = parse(authoringScenario(), [captainMessage(), captainResponse()]);

		const result = createAuthoringWaitingResponse(
			loaded,
			authoringCaller(request, { channel_id: "flow-1.implement-cli" }),
		);
		const publicToolItem = (
			result.actual_request.input as readonly JsonRecord[]
		).find((item) => item.kind === "tool_result")!;
		const publicStructured = (publicToolItem.tool_result as JsonRecord)
			.structured;

		expect(publicStructured).toEqual(expectedStructured);
		expect(String(publicToolItem.text)).toContain(
			`Structured: ${JSON.stringify(expectedStructured)}`,
		);
		for (const identity of identities) {
			expect(JSON.stringify(result)).not.toContain(identity);
		}
		expect(JSON.stringify(request)).toBe(sourceBytes);
	});

	it("preserves Captain-derived GraphPreview near-miss boundaries while retaining direct-form fallback redaction", () => {
		const captainDerivedNearMisses = {
			missingLiteralSuffix: sourceGraphPreviewId,
			wrongLiteralSuffix: `${sourceGraphPreviewId}.graph-preview`,
			wrongLiteralSuffixCase: `${sourceGraphPreviewId}.Graph_preview`,
			wrongPrefixCase: `Graph_preview_${longSourceWebClientCommandId}.graph_preview`,
			embeddedLeadingAscii: `x${sourceCaptainGraphPreviewId}`,
			embeddedTrailingAscii: `${sourceCaptainGraphPreviewId}x`,
			nonnumericTimestamp:
				"graph_preview_client_command_web_now_abc.graph_preview",
			missingSeparator:
				"graph_preview_client_command_web_1700000000000abc.graph_preview",
		};
		const expectedStructured = {
			captainDerivedNearMisses: {
				missingLiteralSuffix: "[REDACTED]",
				wrongLiteralSuffix: "[REDACTED].graph-preview",
				wrongLiteralSuffixCase: "[REDACTED].Graph_preview",
				wrongPrefixCase: captainDerivedNearMisses.wrongPrefixCase,
				embeddedLeadingAscii: captainDerivedNearMisses.embeddedLeadingAscii,
				embeddedTrailingAscii: "[REDACTED].graph_previewx",
				nonnumericTimestamp: captainDerivedNearMisses.nonnumericTimestamp,
				missingSeparator: captainDerivedNearMisses.missingSeparator,
			},
		};
		const { request } = realStaticAINodeRequest({
			structured: { captainDerivedNearMisses },
		});
		const sourceBytes = JSON.stringify(request);
		const loaded = parse(authoringScenario(), [captainMessage(), captainResponse()]);

		const result = createAuthoringWaitingResponse(
			loaded,
			authoringCaller(request, { channel_id: "flow-1.implement-cli" }),
		);
		const publicToolItem = (
			result.actual_request.input as readonly JsonRecord[]
		).find((item) => item.kind === "tool_result")!;
		const publicStructured = (publicToolItem.tool_result as JsonRecord)
			.structured;
		const structuredLines = String(publicToolItem.text)
			.split(/\r\n?|\n/u)
			.filter((line) => line.startsWith("Structured: "));

		expect(publicStructured).toEqual(expectedStructured);
		expect(structuredLines).toEqual([
			`Structured: ${JSON.stringify(expectedStructured)}`,
		]);
		expect(JSON.stringify(request)).toBe(sourceBytes);
	});

	it("preserves current-form near misses and ordinary business-name prose byte-exact", () => {
		const graphVersionNearMisses = [
			`graph_version_${"a".repeat(23)}`,
			`graph_version_${"a".repeat(25)}`,
			`graph_version_${"A".repeat(24)}`,
			`graph_version_${"a".repeat(23)}g`,
			`xgraph_version_${"a".repeat(24)}`,
			`graph_version_${"a".repeat(24)}tail`,
		];
		const webCommandNearMisses = [
			"Client_command_web_1700000000000_abc",
			"client_command_web_1700000000000_Abc",
			"client_command_web_now_abc",
			"client_command_web_1700000000000abc",
			"xclient_command_web_1700000000000_abc",
			"client_command_web_1700000000000_abc_tail",
			`${zeroSuffixSourceWebClientCommandId}A`,
			`${zeroSuffixSourceWebClientCommandId}7_`,
			`${zeroSuffixSourceWebClientCommandId}_tail`,
		];
		const graphPreviewNearMisses = [
			"Graph_preview_client_command_web_1700000000000_abc",
			"graph_preview_client_command_web_1700000000000_Abc",
			"graph_preview_client_command_web_now_abc",
			"graph_preview_client_command_web_1700000000000abc",
			"xgraph_preview_client_command_web_1700000000000_abc",
			"graph_preview_client_command_web_1700000000000_abc_tail",
			`${zeroSuffixSourceGraphPreviewId}A`,
			`${zeroSuffixSourceGraphPreviewId}7_`,
			`${zeroSuffixSourceGraphPreviewId}_tail`,
		];
		const ordinaryBusinessProse =
			"graph_version, client_command_web, and graph_preview are ordinary business field names here.";
		const structured = {
			graphVersionNearMisses,
			webCommandNearMisses,
			graphPreviewNearMisses,
			ordinaryBusinessProse,
		};
		const { request } = realStaticAINodeRequest({ structured });
		const sourceBytes = JSON.stringify(request);
		const loaded = parse(authoringScenario(), [captainMessage(), captainResponse()]);

		const result = createAuthoringWaitingResponse(
			loaded,
			authoringCaller(request, { channel_id: "flow-1.implement-cli" }),
		);
		const publicToolItem = (
			result.actual_request.input as readonly JsonRecord[]
		).find((item) => item.kind === "tool_result")!;
		const publicStructured = (publicToolItem.tool_result as JsonRecord)
			.structured;

		expect(publicStructured).toEqual(structured);
		expect(String(publicToolItem.text)).toContain(
			`Structured: ${JSON.stringify(structured)}`,
		);
		expect(JSON.stringify(request)).toBe(sourceBytes);
	});

	it("does not globally replace current identity forms outside typed structured tool results", () => {
		const ordinaryPrompt = [
			`Keep this ordinary value byte-exact: ${sourceGraphVersionId}.`,
			`Keep this ordinary value byte-exact: ${shortSourceWebClientCommandId}.`,
			`Keep this ordinary value byte-exact: ${zeroSuffixSourceWebClientCommandId}.`,
			`Keep this ordinary value byte-exact: ${sourceGraphPreviewId}.`,
			`Keep this ordinary value byte-exact: ${zeroSuffixSourceGraphPreviewId}.`,
			`Keep this ordinary value byte-exact: ${sourceCaptainGraphPreviewId}.`,
			`Keep this ordinary value byte-exact: ${zeroSuffixSourceCaptainGraphPreviewId}.`,
			"The names graph_version, client_command_web, and graph_preview are ordinary prose.",
		].join("\n");
		const { request } = realStaticAINodeRequest({
			ordinaryPrompt,
			structured: { status: "safe" },
		});
		const sourceBytes = JSON.stringify(request);
		const loaded = parse(authoringScenario(), [captainMessage(), captainResponse()]);

		const result = createAuthoringWaitingResponse(
			loaded,
			authoringCaller(request, { channel_id: "flow-1.implement-cli" }),
		);
		const publicPrompt = (
			result.actual_request.input as readonly JsonRecord[]
		).find((item) => item.layer === "node_tasks")!;

		expect(publicPrompt.text).toBe(ordinaryPrompt);
		for (const identity of [
			sourceGraphVersionId,
			shortSourceWebClientCommandId,
			zeroSuffixSourceWebClientCommandId,
			sourceGraphPreviewId,
			zeroSuffixSourceGraphPreviewId,
			sourceCaptainGraphPreviewId,
			zeroSuffixSourceCaptainGraphPreviewId,
		]) {
			expect(String(publicPrompt.text)).toContain(identity);
		}
		expect(JSON.stringify(request)).toBe(sourceBytes);
	});
});

describe("authoring_waiting_response public handoff", () => {
	const injectedRuntimeId = `runtime_${"f".repeat(32)}`;

	const structuredHeaderValues = [
		["truthy", { runtime_id: injectedRuntimeId }],
		["false", false],
		["zero", 0],
		["null", null],
	] as const satisfies ReadonlyArray<readonly [string, JsonValue]>;

	const structuredHeaderSources = [
		["summary", (line: string) => ({ summary: `Safe summary.\n${line}` })],
		[
			"model text",
			(line: string) => ({ modelText: `Safe model text.\n${line}` }),
		],
		["tool ID", (line: string) => ({ toolId: `tool:teammate.list\n${line}` })],
		[
			"tool-call ID",
			(line: string) => ({
				toolCallId: `tool_invocation_${"4".repeat(32)}\n${line}`,
			}),
		],
		[
			"content ref",
			(line: string) => ({
				contentRefs: [`content_${"5".repeat(32)}\n${line}`],
			}),
		],
	] as const;

	const structuredHeaderInjectionCases = structuredHeaderSources.flatMap(
		([source, inject]) =>
			structuredHeaderValues.map(
				([valueName, structured]) =>
					[
						source,
						valueName,
						structured,
						inject(`Structured: ${JSON.stringify(structured)}`),
					] as const,
			),
	);

	it.each(structuredHeaderInjectionCases)(
		"rejects an intact builder request with a Structured header injected through %s for typed %s",
		(ignoredSource, ignoredValueName, structured, toolResult) => {
			const { request } = realStaticAINodeRequest({
				structured,
				toolResult,
			});
			const sourceBytes = JSON.stringify(request);
			const loaded = parse(authoringScenario(), [
				captainMessage(),
				captainResponse(),
			]);

			expectDiagnostic(
				() =>
					createAuthoringWaitingResponse(
						loaded,
						authoringCaller(request, {
							channel_id: "flow-1.implement-cli",
						}),
					),
				"AUTHORING_CALLER_SHAPE",
			);
			expect(JSON.stringify(request)).toBe(sourceBytes);
		},
	);

	it("accepts and byte-preserves inline Structured prose that is not a rendered header", () => {
		const ordinarySummary = "the word Structured: is ordinary";
		const ordinaryModelText =
			"Model prose can mention Structured: without creating a header.";
		const { request } = realStaticAINodeRequest({
			structured: { status: "safe" },
			toolResult: {
				summary: ordinarySummary,
				modelText: ordinaryModelText,
			},
		});
		const sourceBytes = JSON.stringify(request);
		const loaded = parse(authoringScenario(), [captainMessage(), captainResponse()]);

		const result = createAuthoringWaitingResponse(
			loaded,
			authoringCaller(request, { channel_id: "flow-1.implement-cli" }),
		);
		const publicToolItem = (
			result.actual_request.input as readonly JsonRecord[]
		).find((item) => item.kind === "tool_result")!;
		const publicToolResult = publicToolItem.tool_result as JsonRecord;

		expect(publicToolResult.summary).toBe(ordinarySummary);
		expect(publicToolResult.modelText).toBe(ordinaryModelText);
		expect(publicToolItem.text).toContain(`Summary: ${ordinarySummary}`);
		expect(publicToolItem.text).toContain(`Model text:\n${ordinaryModelText}`);
		expect(JSON.stringify(request)).toBe(sourceBytes);
	});
});

describe("authoring_waiting_response public handoff", () => {
	it.each([
		"actor",
		"actor_lease",
		"agent_child_turn_queue",
		"cmd",
		"command",
		"content",
		"conversation",
		"event",
		"evt",
		"flow_run",
		"flow_work_item",
		"graph_preview",
		"graph_version",
		"guard_check",
		"input_request",
		"lease",
		"message",
		"model_call",
		"node_result",
		"node_run",
		"op",
		"operation",
		"output_emission",
		"policy_decision",
		"queue_claim",
		"recovery",
		"repair_attempt",
		"runner_lease",
		"runtime",
		"runtime_instance",
		"session",
		"tool_invocation",
		"turn",
		"turn_wait",
		"typescript_execution",
		"work_item",
	] as const)(
		"redacts current and grammar-compatible 32-hex storage identity prefix %s in typed and rendered structured data",
		(prefix) => {
			const runtimeId = `${prefix}_${"a".repeat(32)}`;
			const { request } = realStaticAINodeRequest({
				structured: { direct: runtimeId, nested: [{ runtimeId }] },
			});
			const loaded = parse(authoringScenario(), [
				captainMessage(),
				captainResponse(),
			]);

			const result = createAuthoringWaitingResponse(
				loaded,
				authoringCaller(request, { channel_id: "flow-1.implement-cli" }),
			);
			const publicToolItem = (
				result.actual_request.input as readonly JsonRecord[]
			).find((item) => item.kind === "tool_result")!;
			const publicStructured = (publicToolItem.tool_result as JsonRecord)
				.structured as JsonRecord;

			expect(publicStructured.direct).toBe("[REDACTED]");
			expect(
				((publicStructured.nested as JsonRecord[])[0] as JsonRecord).runtimeId,
			).toBe("[REDACTED]");
			expect(publicToolItem.text).not.toContain(runtimeId);
			expect(JSON.stringify(request)).toContain(runtimeId);
		},
	);

	it.each(["message", "model_call", "operation", "tool_invocation"] as const)(
		"redacts current 16-hex in-memory fallback identity prefix %s",
		(prefix) => {
			const runtimeId = `${prefix}_${"b".repeat(16)}`;
			const { request } = realStaticAINodeRequest({
				structured: { runtimeId },
			});
			const loaded = parse(authoringScenario(), [
				captainMessage(),
				captainResponse(),
			]);

			const result = createAuthoringWaitingResponse(
				loaded,
				authoringCaller(request, { channel_id: "flow-1.implement-cli" }),
			);
			expect(JSON.stringify(result)).not.toContain(runtimeId);
			expect(JSON.stringify(request)).toContain(runtimeId);
		},
	);

	it.each([
		"policy_effective_agent_node_abc123",
		"policy_effective_Agent-Node_abc123",
	] as const)(
		"redacts effective-policy identity using the complete GraphLocalId alphabet: %s",
		(policyId) => {
			const { request } = realStaticAINodeRequest({
				structured: { policyId, nested: [policyId] },
			});
			const loaded = parse(authoringScenario(), [
				captainMessage(),
				captainResponse(),
			]);

			const result = createAuthoringWaitingResponse(
				loaded,
				authoringCaller(request, { channel_id: "flow-1.implement-cli" }),
			);
			expect(JSON.stringify(result)).not.toContain(policyId);
			expect(JSON.stringify(request)).toContain(policyId);
		},
	);

	it("conservatively redacts a future valid storage-prefix identity and honors punctuation boundaries", () => {
		const runtimeId = `future_runtime_record_${"c".repeat(32)}`;
		const { request } = realStaticAINodeRequest({
			structured: { text: `before(${runtimeId})after` },
		});
		const loaded = parse(authoringScenario(), [captainMessage(), captainResponse()]);

		const result = createAuthoringWaitingResponse(
			loaded,
			authoringCaller(request, { channel_id: "flow-1.implement-cli" }),
		);
		const publicToolItem = (
			result.actual_request.input as readonly JsonRecord[]
		).find((item) => item.kind === "tool_result")!;
		const publicStructured = (publicToolItem.tool_result as JsonRecord)
			.structured as JsonRecord;
		expect(publicStructured.text).toBe("before([REDACTED])after");
		expect(publicToolItem.text).not.toContain(runtimeId);
	});

	it.each([
		`actor_${"d".repeat(31)}`,
		`actor_${"d".repeat(33)}`,
		`actor_${"d".repeat(31)}g`,
		`actor_${"D".repeat(32)}`,
		`actor_${"d".repeat(32)}_suffix`,
		`actor__${"d".repeat(32)}`,
		`1actor_${"d".repeat(32)}`,
		`Actor_${"d".repeat(32)}`,
	] as const)(
		"preserves nonmatching generated-ID boundary control %s",
		(value) => {
			const { request } = realStaticAINodeRequest({
				structured: { value },
			});
			const loaded = parse(authoringScenario(), [
				captainMessage(),
				captainResponse(),
			]);

			const result = createAuthoringWaitingResponse(
				loaded,
				authoringCaller(request, { channel_id: "flow-1.implement-cli" }),
			);
			const publicToolItem = (
				result.actual_request.input as readonly JsonRecord[]
			).find((item) => item.kind === "tool_result")!;
			const publicStructured = (publicToolItem.tool_result as JsonRecord)
				.structured as JsonRecord;
			expect(publicStructured.value).toBe(value);
			expect(publicToolItem.text).toContain(value);
		},
	);
});

describe("authoring_waiting_response public handoff", () => {
	it.each([
		["false", false],
		["zero", 0],
		["null", null],
	] as const)(
		"accepts builder-owned present structured %s and rejects a detached rendered copy",
		(ignoredLabel, structured) => {
			const { request } = realStaticAINodeRequest({ structured });
			const originalSnapshot = JSON.stringify(request);
			const loaded = parse(authoringScenario(), [
				captainMessage(),
				captainResponse(),
			]);
			const result = createAuthoringWaitingResponse(
				loaded,
				authoringCaller(request, { channel_id: "flow-1.implement-cli" }),
			);
			const publicToolItem = (
				result.actual_request.input as readonly JsonRecord[]
			).find((item) => item.kind === "tool_result")!;
			const publicToolResult = publicToolItem.tool_result as JsonRecord;

			expect(publicToolResult).toHaveProperty("structured", structured);
			expect(publicToolItem.text).not.toContain("\nStructured:");
			expect(JSON.stringify(request)).toBe(originalSnapshot);

			const detached = JSON.parse(JSON.stringify(request)) as JsonRecord;
			const detachedToolItem = (detached.input as JsonRecord[]).find(
				(item) => item.kind === "tool_result",
			)!;
			detachedToolItem.text = `${detachedToolItem.text as string}\nStructured: ${JSON.stringify(
				{ owner: `actor_${"5".repeat(32)}` },
			)}`;
			expectDiagnostic(
				() =>
					createAuthoringWaitingResponse(
						loaded,
						authoringCaller(detached, {
							channel_id: "flow-1.implement-cli",
						}),
					),
				"AUTHORING_CALLER_SHAPE",
			);
		},
	);

	it.each([
		["empty object", {}],
		["empty array", []],
	] as const)(
		"accepts truthy structured %s with one exact rendered copy",
		(ignoredLabel, structured) => {
			const { request } = realStaticAINodeRequest({
				structured: structured as JsonValue,
			});
			const loaded = parse(authoringScenario(), [
				captainMessage(),
				captainResponse(),
			]);

			const result = createAuthoringWaitingResponse(
				loaded,
				authoringCaller(request, { channel_id: "flow-1.implement-cli" }),
			);
			const publicToolItem = (
				result.actual_request.input as readonly JsonRecord[]
			).find((item) => item.kind === "tool_result")!;
			const publicToolResult = publicToolItem.tool_result as JsonRecord;

			expect(publicToolResult.structured).toEqual(structured);
			expect(publicToolItem.text).toContain(
				`Structured: ${JSON.stringify(structured)}`,
			);
		},
	);

	it("rejects a rendered truthy structured copy after its typed member is removed", () => {
		const { request } = realStaticAINodeRequest({
			structured: { result: "safe" },
		});
		const detached = JSON.parse(JSON.stringify(request)) as JsonRecord;
		const toolItem = (detached.input as JsonRecord[]).find(
			(item) => item.kind === "tool_result",
		)!;
		delete (toolItem.tool_result as JsonRecord).structured;
		const loaded = parse(authoringScenario(), [captainMessage(), captainResponse()]);

		expectDiagnostic(
			() =>
				createAuthoringWaitingResponse(
					loaded,
					authoringCaller(detached, {
						channel_id: "flow-1.implement-cli",
					}),
				),
			"AUTHORING_CALLER_SHAPE",
		);
	});

	it("rejects a retitled detached tool-result item that keeps Structured text after its typed member is removed", () => {
		const { request } = realStaticAINodeRequest({
			structured: {
				result: "safe",
				actorId: `actor_${"6".repeat(32)}`,
			},
			includeHistoryAndHandoff: true,
		});
		const toolIndex = request.input.findIndex(
			(item) => item.kind === "tool_result",
		);
		const detachedToolItem = JSON.parse(
			JSON.stringify(request.input[toolIndex]),
		) as JsonRecord;
		detachedToolItem.title = "Retitled detached tool result";
		delete (detachedToolItem.tool_result as JsonRecord).structured;
		request.input[toolIndex] = detachedToolItem as ModelInputItem;
		const loaded = parse(authoringScenario(), [captainMessage(), captainResponse()]);

		expectDiagnostic(
			() =>
				createAuthoringWaitingResponse(
					loaded,
					authoringCaller(request, {
						channel_id: "flow-1.implement-cli",
					}),
				),
			"AUTHORING_CALLER_SHAPE",
		);
	});

	it("fails closed when a typed structured tool result no longer has one exact builder-rendered text correlation", () => {
		const { request } = realStaticAINodeRequest({
			structured: {
				result: "safe",
				actorId: `actor_${"7".repeat(32)}`,
			},
		});
		const detached = JSON.parse(JSON.stringify(request)) as JsonRecord;
		const input = detached.input as JsonRecord[];
		const toolItem = input.find((item) => item.kind === "tool_result")!;
		const toolResult = toolItem.tool_result as JsonRecord;
		toolItem.text = `${toolItem.text as string}\nStructured: ${JSON.stringify(
			toolResult.structured,
		)}`;
		const loaded = parse(authoringScenario(), [captainMessage(), captainResponse()]);

		expectDiagnostic(
			() =>
				createAuthoringWaitingResponse(
					loaded,
					authoringCaller(detached, {
						channel_id: "flow-1.implement-cli",
					}),
				),
			"AUTHORING_CALLER_SHAPE",
		);
	});

	it("rejects missing, reordered, and altered truthy builder-rendered structured copies", () => {
		const structured = { result: "safe", nested: { count: 1 } };
		const { request } = realStaticAINodeRequest({ structured });
		const structuredLine = `Structured: ${JSON.stringify(structured)}`;
		const variants = [
			(text: string) =>
				text
					.split("\n")
					.filter((line) => line !== structuredLine)
					.join("\n"),
			(text: string) => {
				const lines = text.split("\n");
				const structuredIndex = lines.indexOf(structuredLine);
				const summaryIndex = lines.findIndex((line) =>
					line.startsWith("Summary: "),
				);
				const [line] = lines.splice(structuredIndex, 1);
				lines.splice(summaryIndex, 0, line!);
				return lines.join("\n");
			},
			(text: string) =>
				text.replace(
					structuredLine,
					'Structured: {"result":"altered","nested":{"count":1}}',
				),
		];
		const loaded = parse(authoringScenario(), [captainMessage(), captainResponse()]);

		for (const mutate of variants) {
			const detached = JSON.parse(JSON.stringify(request)) as JsonRecord;
			const toolItem = (detached.input as JsonRecord[]).find(
				(item) => item.kind === "tool_result",
			)!;
			toolItem.text = mutate(toolItem.text as string);
			expectDiagnostic(
				() =>
					createAuthoringWaitingResponse(
						loaded,
						authoringCaller(detached, {
							channel_id: "flow-1.implement-cli",
						}),
					),
				"AUTHORING_CALLER_SHAPE",
			);
		}
	});
});

describe("authoring_waiting_response public handoff", () => {
	it("redacts only authorized structural positions when generated IDs and ordinary model prose collide", () => {
		const ordinaryPrompt = "Build a model for the domain.";
		const { request, generatedIds } = realStaticAINodeRequest({
			graphNodeId: "model",
			ordinaryPrompt,
		});
		const originalSnapshot = JSON.stringify(request);
		const originalFrame = request.input.find(
			(item) => item.layer === "graph_run_frame",
		)!.text;
		const loaded = parse(authoringScenario(), [captainMessage(), captainResponse()]);

		const result = createAuthoringWaitingResponse(
			loaded,
			authoringCaller(request, { channel_id: "flow-1.implement-cli" }),
		);
		const publicInput = result.actual_request.input as readonly JsonRecord[];
		const publicFrame = publicInput.find(
			(item) => item.layer === "graph_run_frame",
		)!;
		const publicPrompt = publicInput.find(
			(item) => item.layer === "node_tasks",
		)!;

		expect(publicPrompt.text).toBe(ordinaryPrompt);
		// The visit line names the node; the name is a structural position and is redacted.
		expect(publicFrame.text).toBe("Task handed to you: [REDACTED].");
		expect(publicFrame.text).not.toContain("<generated>");
		expect(publicFrame.text).not.toContain(generatedIds.flowRun);
		expect(publicFrame.text).not.toContain(generatedIds.nodeRun);
		expect(originalFrame).toBe("Task handed to you: model.");
		expect(JSON.stringify(request)).toBe(originalSnapshot);
	});

	it("redacts loaded-skill revision headers without changing colliding skill prose", () => {
		const contentRef = `content_${"8".repeat(32)}`;
		const ordinarySkillText = `The string ${contentRef} is ordinary skill prose and must remain byte-for-byte.`;
		const { request } = realStaticAINodeRequest({
			loadedSkill: { contentRef, text: ordinarySkillText },
		});
		const originalSnapshot = JSON.stringify(request);
		const loaded = parse(authoringScenario(), [captainMessage(), captainResponse()]);

		const result = createAuthoringWaitingResponse(
			loaded,
			authoringCaller(request, { channel_id: "flow-1.implement-cli" }),
		);
		const publicInput = result.actual_request.input as readonly JsonRecord[];
		const skillItem = publicInput.find(
			(item) => item.title === "Loaded skill: frontend-review",
		)!;
		const skillText = skillItem.text as string;

		expect(skillItem.provenance).toEqual({
			component: "skills",
			ref: "[REDACTED]",
		});
		expect(skillText).toContain("Skill revision: [REDACTED]");
		expect(skillText).toContain(ordinarySkillText);
		expect(skillText.split(contentRef)).toHaveLength(2);
		expect(JSON.stringify(request)).toBe(originalSnapshot);
	});

	it.each([
		["Skill name", "frontend-review"],
		["content hash", "safe-static-content-hash"],
	] as const)(
		"redacts an explicit Skill revision equal to the %s without corrupting other Skill headers or body text",
		(ignoredLabel, contentRef) => {
			const ordinarySkillText = `The exact value ${contentRef} is ordinary Skill body text and must remain.`;
			const { request } = realStaticAINodeRequest({
				loadedSkill: { contentRef, text: ordinarySkillText },
			});
			const originalSnapshot = JSON.stringify(request);
			const loaded = parse(authoringScenario(), [
				captainMessage(),
				captainResponse(),
			]);

			const result = createAuthoringWaitingResponse(
				loaded,
				authoringCaller(request, { channel_id: "flow-1.implement-cli" }),
			);
			const skillItem = (
				result.actual_request.input as readonly JsonRecord[]
			).find((item) => item.title === "Loaded skill: frontend-review")!;
			const skillText = skillItem.text as string;

			expect(skillText.split("\n")[0]).toBe("Loaded skill: frontend-review");
			expect(skillText.split("\n")[1]).toBe(
				"Content hash: safe-static-content-hash",
			);
			expect(skillText).toContain("Skill revision: [REDACTED]");
			expect(skillText).toContain(ordinarySkillText);
			expect(JSON.stringify(request)).toBe(originalSnapshot);
		},
	);

	it("rejects duplicate matching loaded-Skill Skill revision headers", () => {
		const contentRef = `content_${"e".repeat(32)}`;
		const { request } = realStaticAINodeRequest({
			loadedSkill: {
				contentRef,
				contentHash: `safe-static-content-hash\nSkill revision: ${contentRef}`,
				text: `Keep the ordinary body occurrence ${contentRef}.`,
			},
		});
		const loaded = parse(authoringScenario(), [captainMessage(), captainResponse()]);

		expectDiagnostic(
			() =>
				createAuthoringWaitingResponse(
					loaded,
					authoringCaller(request, {
						channel_id: "flow-1.implement-cli",
					}),
				),
			"AUTHORING_CALLER_SHAPE",
		);
	});

	it("rejects a loaded-Skill typed content reference with no exact explicit header", () => {
		const contentRef = `content_${"f".repeat(32)}\ncontinuation`;
		const { request } = realStaticAINodeRequest({
			loadedSkill: {
				contentRef,
				text: "Keep ordinary Skill body bytes.",
			},
		});
		const loaded = parse(authoringScenario(), [captainMessage(), captainResponse()]);

		expectDiagnostic(
			() =>
				createAuthoringWaitingResponse(
					loaded,
					authoringCaller(request, {
						channel_id: "flow-1.implement-cli",
					}),
				),
			"AUTHORING_CALLER_SHAPE",
		);
	});
});

describe("authoring_waiting_response public handoff", () => {
	it("fails closed when normalized authoritative spans have an ambiguous positional mapping", () => {
		const first = `actor_${"9".repeat(32)}`;
		const second = `node_run_${"a".repeat(32)}`;
		const separator = "<";
		const text = `${first}${separator}${second}`;
		const item = modelInputItem({
			kind: "context",
			role_hint: "developer",
			layer: "graph_run_frame",
			title: "FlowRun frame",
			text,
			provenance: { component: "llm-context" },
		}) as ModelInputItem;
		markModelInputItemForRecordingNormalization(item, {
			source: "llm_context_builder",
			text_spans: [
				{
					rule_id: "rendered_runtime_reference",
					start: 0,
					end: first.length,
				},
				{
					rule_id: "rendered_runtime_reference",
					start: first.length + separator.length,
					end: text.length,
				},
			],
		});
		const request = actualModelRequest({ input: [item] });
		const loaded = parse(baseScenario(), [captainMessage()]);

		expectDiagnostic(
			() => createAuthoringWaitingResponse(loaded, authoringCaller(request)),
			"AUTHORING_CALLER_SHAPE",
		);
	});

	it("validates current ModelRequest, ModelInputItem, ModelToolSpec, and output-contract shapes", () => {
		const loaded = parse(baseScenario(), [captainMessage()]);
		const optionalUndefined = actualModelRequest();
		const accepted = createAuthoringWaitingResponse(
			loaded,
			authoringCaller(optionalUndefined),
		);
		expect(accepted.visible_tools.map((tool) => tool.id)).toEqual(
			(optionalUndefined.tools as ModelToolSpec[]).map((tool) => tool.id).sort(),
		);
		expect(accepted.actual_request).toHaveProperty("tools");
		expect(accepted.actual_request).not.toHaveProperty("recording");

		for (const caller of [
			{
				...authoringCaller(),
				visible_tools: [modelToolSpec({ id: "outside-tool" })],
			},
			authoringCaller(actualModelRequest({ input: [null] })),
			authoringCaller(
				actualModelRequest({
					tools: [{ id: "missing-required-tool-fields" }],
				}),
			),
			authoringCaller(
				actualModelRequest({
					output_contract: {
						result_text_required: true,
					input_request_tool: "tool:user.input_request",
					},
				}),
			),
			authoringCaller(actualModelRequest({ output_contract: undefined })),
		]) {
			expectDiagnostic(
				() => createAuthoringWaitingResponse(loaded, caller),
				"AUTHORING_CALLER_SHAPE",
			);
		}
	});
});

describe("authoring_waiting_response public handoff", () => {
	it("fails closed for undeclared, filled, skipped, or insertion-before-future coordinates", () => {
		const designSeed = parse(baseScenario(), [captainMessage()]);
		const validCaller = authoringCaller();

		expectDiagnostic(
			() =>
				createAuthoringWaitingResponse(designSeed, {
					...validCaller,
					channel_id: "missing",
				}),
			"AUTHORING_CALLER_CHANNEL",
		);
		expectDiagnostic(
			() =>
				createAuthoringWaitingResponse(designSeed, {
					...validCaller,
					call_ordinal: 2,
				}),
			"AUTHORING_CALLER_COORDINATE",
		);
		const alreadyFilled = parse(authoringScenario(), [
			captainMessage(),
			captainResponse(),
		]);
		expectDiagnostic(
			() => createAuthoringWaitingResponse(alreadyFilled, validCaller),
			"AUTHORING_CALLER_COORDINATE",
		);
		expectDiagnostic(
			() =>
				createAuthoringWaitingResponse(designSeed, {
					...validCaller,
					turn_ordinal: 2,
				}),
			"AUTHORING_CALLER_COORDINATE",
		);

		const secondMessage = captainMessage({
			entry_id: "msg-captain-user-02",
			turn_ordinal: 2,
		});
		const authoredFuture = parse(
			baseScenario({
				input_state: "authoring",
				actions: [
					sessionCreateAction(),
					captainPromptAction(),
					{
						...captainPromptAction("msg-captain-user-02"),
						action_id: "captain-turn-02",
					},
				],
			}),
			[captainMessage(), secondMessage, captainResponse({ turn_ordinal: 2 })],
		);
		expectDiagnostic(
			() =>
				createAuthoringWaitingResponse(
					authoredFuture,
					authoringCaller(actualModelRequest(), { turn_ordinal: 1 }),
				),
			"AUTHORING_CALLER_COORDINATE",
		);
	});

	it("accepts the first actual request from a repeated Graph AINode runtime turn", () => {
		const loaded = parse(authoringScenario(), [
			captainMessage(),
			captainResponse(),
			graphResponse(),
		]);

		const result = createAuthoringWaitingResponse(
			loaded,
			authoringCaller(actualModelRequest(), {
				channel_id: "flow-1.implement-cli",
				turn_ordinal: 2,
				call_ordinal: 1,
			}),
		);

		expect(result.coordinate).toEqual({
			channel_id: "flow-1.implement-cli",
			turn_ordinal: 2,
			call_ordinal: 1,
		});
		expectDiagnostic(
			() =>
				createAuthoringWaitingResponse(
					loaded,
					authoringCaller(actualModelRequest(), {
						channel_id: "flow-1.implement-cli",
						turn_ordinal: 3,
						call_ordinal: 1,
					}),
				),
			"AUTHORING_CALLER_COORDINATE",
		);
		expectDiagnostic(
			() =>
				createAuthoringWaitingResponse(
					parse(authoringScenario(), [captainMessage(), captainResponse()]),
					authoringCaller(actualModelRequest(), { turn_ordinal: 2 }),
				),
			"AUTHORING_CALLER_COORDINATE",
		);
	});

	it("exports the current Captain request before a declared future user message", () => {
		const secondMessage = captainMessage({
			entry_id: "msg-captain-user-02",
			turn_ordinal: 2,
			content: "This later turn must not precede the first missing response.",
		});
		const loaded = parse(
			baseScenario({
				input_state: "authoring",
				actions: [
					sessionCreateAction(),
					captainPromptAction(),
					{
						...captainPromptAction("msg-captain-user-02"),
						action_id: "captain-turn-02",
					},
				],
			}),
			[captainMessage(), secondMessage],
		);

		const waiting = createAuthoringWaitingResponse(loaded, authoringCaller(actualModelRequest(), { turn_ordinal: 1, call_ordinal: 1 }));
		expect(waiting.coordinate).toEqual({ channel_id: "captain", turn_ordinal: 1, call_ordinal: 1 });

	});
});

describe("authoring_waiting_response public handoff", () => {
	function ordinaryQueuedGraphFixture() {
		const queuedMessage = {
			entry_id: "ordinary-queued-guidance", channel_id: "flow-1.implement-cli",
			turn_ordinal: 2, kind: "message", role: "user", content: "Use this guidance in the next turn.",
		};
		const action = conversationMessageAction("ordinary-queue", queuedMessage.entry_id, "implement_cli_1");
		const scenario = authoringScenario({
			actions: [sessionCreateAction(), captainPromptAction(), { ...action, wait_for: { kind: "command.result", status: "accepted" } }],
		});
		return { scenario, queuedMessage, entries: [captainMessage(), captainResponse(), graphResponse(), queuedMessage] };
	}

	it("exports the current Graph followup before ordinary queued next-turn guidance", () => {
		const { scenario, entries } = ordinaryQueuedGraphFixture();
		const loaded = parse(scenario, entries);
		const { request } = realStaticAINodeRequest({ includeHistoryAndHandoff: true });
		const before = JSON.stringify(request);
		const waiting = createAuthoringWaitingResponse(loaded, authoringCaller(request, {
			channel_id: "flow-1.implement-cli", turn_ordinal: 1, call_ordinal: 2,
		}));
		expect(waiting.coordinate).toEqual({ channel_id: "flow-1.implement-cli", turn_ordinal: 1, call_ordinal: 2 });
		expect(isAuthenticAuthoringWaitingResponse(waiting)).toBe(true);
		expectRecursivelyFrozen(waiting);
		expect(JSON.stringify(request)).toBe(before);
		expect(JSON.stringify(waiting.actual_request)).not.toContain("Use this guidance in the next turn.");
	});

	it("keeps ordinary queued-guidance coordinates, targets, and request authority closed", () => {
		const { scenario, entries, queuedMessage } = ordinaryQueuedGraphFixture();
		const loaded = parse(scenario, entries);
		const request = () => realStaticAINodeRequest().request;
		const caller = (actualRequest: unknown = request(), overrides: JsonRecord = {}) => authoringCaller(actualRequest, {
			channel_id: "flow-1.implement-cli", turn_ordinal: 1, call_ordinal: 2, ...overrides,
		});
		for (const [candidate, code] of [
			[caller(request(), { call_ordinal: 1 }), "AUTHORING_CALLER_COORDINATE"],
			[caller(request(), { call_ordinal: 3 }), "AUTHORING_CALLER_COORDINATE"],
			[caller(request(), { turn_ordinal: 0 }), "AUTHORING_CALLER_SHAPE"],
			[caller(request(), { channel_id: "missing" }), "AUTHORING_CALLER_CHANNEL"],
			[caller(request(), { channel_kind: "captain" }), "AUTHORING_CALLER_CHANNEL"],
			[caller(realStaticAINodeRequest({ graphNodeId: "different_node" }).request), "AUTHORING_CALLER_COORDINATE"],
			[caller(actualModelRequest()), "AUTHORING_CALLER_COORDINATE"],
			[caller(structuredClone(request())), "AUTHORING_CALLER_SHAPE"],
		] as const) expectDiagnostic(() => createAuthoringWaitingResponse(loaded, candidate), code);
		const queuedAction = (scenario.actions as JsonRecord[])[2]!;
		const target = structuredClone(queuedAction.target) as { ref: { actor: { node: { graph_binding_id: string } } } };
		target.ref.actor.node.graph_binding_id = "different-graph";
		const mutations: { scenario: JsonRecord; entries: JsonRecord[] }[] = [
			{ scenario: { ...scenario, actions: (scenario.actions as JsonRecord[]).slice(0, 2) }, entries },
			{ scenario: { ...scenario, actions: [sessionCreateAction(), captainPromptAction(), { ...queuedAction, payload: { mode: "guide" } }] }, entries },
			{ scenario: { ...scenario, actions: [sessionCreateAction(), captainPromptAction(), { ...queuedAction, target }] }, entries },
			{ scenario: { ...scenario, actions: [sessionCreateAction(), captainPromptAction(), { ...queuedAction, kind: "captain.prompt.submit", payload: {} }] }, entries },
			{ scenario, entries: [...entries.slice(0, -1), { ...queuedMessage, channel_id: "captain" }] },
			{ scenario, entries: [...entries.slice(0, -1), { ...queuedMessage, turn_ordinal: 3 }] },
			{ scenario, entries: [...entries, graphResponse({ entry_id: "future-response", turn_ordinal: 2 })] },
			{ scenario: { ...scenario, input_state: "strict_ready" }, entries },
		];
		for (const mutation of mutations) {
			expect(inputError(() => createAuthoringWaitingResponse(parse(mutation.scenario, mutation.entries), caller())).diagnostics.length).toBeGreaterThan(0);
		}
		// Queue guidance cannot make a still-unstarted Graph call an earlier follow-up.
		const firstMessage = { ...queuedMessage, entry_id: "graph-initial-guidance", turn_ordinal: 1 };
		const beforeFirstResponse = parse({ ...scenario, actions: [
			sessionCreateAction(), captainPromptAction(),
			conversationMessageAction("initial-guidance", firstMessage.entry_id, "implement_cli_1"), queuedAction,
		] }, [captainMessage(), captainResponse(), firstMessage, queuedMessage]);
		expectDiagnostic(() => createAuthoringWaitingResponse(beforeFirstResponse, caller(request(), { call_ordinal: 1 })), "AUTHORING_CALLER_COORDINATE");
	});

	it("admits only the exact current parent followup before its queued lifecycle-release message", () => {
		const flowRun = {
			action_id: "graph-run-queued-authoring",
			kind: "graph.run.start",
			target: {
				ref: {
					type: "preview",
					scope: "latest",
					graph_binding_id: "graph-primary",
				},
			},
			payload: {},
			wait_for: { kind: "none" },
			timeout_ms: 30_000,
		};
		const releaseAction = conversationMessageAction(
			"release-queued-authoring",
			"msg-queued-authoring",
			"implement_cli_1",
		);
		const lifecycle = {
			control_id: "restart-queued-authoring",
			kind: "server.restart",
			after_action_id: flowRun.action_id,
			interrupt_at: {
				kind: "spawned_agent.before_queue_claim",
				channel_id: "flow-1.queued-child",
			},
			release_after_action_id: releaseAction.action_id,
			timeout_ms: 30_000,
			wait_for: {
				kind: "flow.status",
				flow_run: {
					type: "flow_run",
					scope: "last_started",
					graph_binding_id: "graph-primary",
				},
				status: "paused",
			},
		};
		const scenario = authoringScenario({
			actors: [
				{ actor_key: "captain", expected_kind: "captain" },
				{ actor_key: "worker", expected_kind: "ordinary" },
			],
			channels: [
				{ channel_id: "captain", kind: "captain", actor_key: "captain" },
				graphChannel(),
				{
					channel_id: "flow-1.queued-child",
					kind: "spawned_agent",
					actor_key: "worker",
					parent_channel_id: "flow-1.implement-cli",
					parent_turn_ordinal: 1,
					parent_call_ordinal: 1,
					spawn_tool_call_id: "spawn-queued-worker",
				},
			],
			actions: [
				sessionCreateAction(),
				captainPromptAction(),
				{
					action_id: "graph-confirm-queued-authoring",
					kind: "graph.preview.confirm",
					target: {
						ref: {
							type: "preview",
							scope: "latest",
							graph_binding_id: "graph-primary",
						},
					},
					payload: {},
					wait_for: { kind: "none" },
					timeout_ms: 30_000,
				},
				flowRun,
				releaseAction,
			],
			lifecycle_controls: [lifecycle],
		});
		const firstGraphResponse = graphResponse({
			tool_calls: [
				{
					tool_call_id: "spawn-queued-worker",
					tool_id: "tool:agent.spawn",
					arguments_json: { target: { kind: "ordinary" } },
				},
			],
		});
		const queuedMessage = {
			entry_id: "msg-queued-authoring",
			channel_id: "flow-1.implement-cli",
			turn_ordinal: 2,
			kind: "message",
			role: "user",
			content: "Proceed after the exact child handoff.",
		};
		const loaded = parse(scenario, [
			captainMessage(),
			captainResponse(),
			firstGraphResponse,
			queuedMessage,
		]);

		const waiting = createAuthoringWaitingResponse(
			loaded,
			authoringCaller(actualModelRequest(), {
				channel_id: "flow-1.implement-cli",
				turn_ordinal: 1,
				call_ordinal: 2,
			}),
		);
		expect(waiting.coordinate).toEqual({
			channel_id: "flow-1.implement-cli",
			turn_ordinal: 1,
			call_ordinal: 2,
		});

		const loadedWithoutLifecycleAuthority = parse(
			{ ...scenario, lifecycle_controls: [] },
			[captainMessage(), captainResponse(), firstGraphResponse, queuedMessage],
		);
		expectDiagnostic(
			() =>
				createAuthoringWaitingResponse(
					loadedWithoutLifecycleAuthority,
					authoringCaller(actualModelRequest(), {
						channel_id: "flow-1.implement-cli",
						turn_ordinal: 1,
						call_ordinal: 2,
					}),
				),
			"AUTHORING_CALLER_COORDINATE",
		);

		const laterResponse = graphResponse({
			entry_id: "response-graph-later-02-01",
			turn_ordinal: 2,
			call_ordinal: 1,
		});
		const loadedWithLaterResponse = parse(scenario, [
			captainMessage(),
			captainResponse(),
			firstGraphResponse,
			queuedMessage,
			laterResponse,
		]);
		expectDiagnostic(
			() =>
				createAuthoringWaitingResponse(
					loadedWithLaterResponse,
					authoringCaller(actualModelRequest(), {
						channel_id: "flow-1.implement-cli",
						turn_ordinal: 1,
						call_ordinal: 2,
					}),
				),
			"AUTHORING_CALLER_COORDINATE",
		);
	});

	it("rejects accessors, Proxies, sparse arrays, symbols, functions, and non-plain data without executing user code", () => {
		const loaded = parse(baseScenario(), [captainMessage()]);
		let getterCalls = 0;
		const accessorRequest: JsonRecord = {};
		Object.defineProperty(accessorRequest, "input", {
			enumerable: true,
			get() {
				getterCalls += 1;
				return [];
			},
		});
		expectDiagnostic(
			() =>
				createAuthoringWaitingResponse(
					loaded,
					authoringCaller(accessorRequest),
				),
			"UNSAFE_DIRECT_INPUT",
		);
		expect(getterCalls).toBe(0);

		let proxyTraps = 0;
		const proxyCaller = new Proxy(authoringCaller(), {
			get() {
				proxyTraps += 1;
				return undefined;
			},
			ownKeys() {
				proxyTraps += 1;
				return [];
			},
		});
		expectDiagnostic(
			() => createAuthoringWaitingResponse(loaded, proxyCaller),
			"UNSAFE_DIRECT_INPUT",
		);
		expect(proxyTraps).toBe(0);

		const sparseInput = new Array(1);
		const symbolRequest = actualModelRequest();
		Object.defineProperty(symbolRequest, Symbol("hidden"), {
			enumerable: true,
			value: "forbidden",
		});
		for (const unsafeRequest of [
			new Date(),
			actualModelRequest({ input: sparseInput }),
			actualModelRequest({ input: [undefined] }),
			actualModelRequest({ input: [modelInputItem({ text: () => "no" })] }),
			symbolRequest,
		]) {
			expectDiagnostic(
				() =>
					createAuthoringWaitingResponse(
						loaded,
						authoringCaller(unsafeRequest),
					),
				"UNSAFE_DIRECT_INPUT",
			);
		}

		const deeplyNested: JsonRecord = { value: "leaf" };
		let cursor = deeplyNested;
		for (
			let depth = 0;
			depth <= DEFAULT_SCENARIO_INPUT_POLICY.max_json_depth;
			depth += 1
		) {
			const child: JsonRecord = { child: cursor };
			cursor = child;
		}
		expectDiagnostic(
			() =>
				createAuthoringWaitingResponse(
					loaded,
					authoringCaller(
						actualModelRequest({
							output_contract: modelOutputContract({
								structured_result_hint: cursor,
							}),
						}),
					),
				),
			"UNSAFE_DIRECT_INPUT",
		);
	});

	it("uses import-time intrinsic captures throughout a valid public handoff", () => {
		const loaded = parse(authoringScenario(), [captainMessage(), captainResponse()]);
		const { request } = realStaticAINodeRequest({
			structured: { status: "safe" },
		});
		const caller = authoringCaller(request, {
			channel_id: "flow-1.implement-cli",
		});
		const defineProperty = Object.defineProperty;
		const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
		const reflectApply = Reflect.apply;
		const replacements = [
			[Array, "isArray"],
			[Object, "getPrototypeOf"],
			[Object, "getOwnPropertyDescriptors"],
			[Object, "getOwnPropertyDescriptor"],
			[Object, "entries"],
			[Object, "keys"],
			[Reflect, "ownKeys"],
		] as const;
		const originals = replacements.map(([target, key]) =>
			getOwnPropertyDescriptor(target, key),
		);
		let hookCalls = 0;
		const hookNames: string[] = [];
		let result: ReturnType<typeof createAuthoringWaitingResponse> | undefined;
		let thrown: unknown;

		try {
			for (let index = 0; index < replacements.length; index += 1) {
				const [target, key] = replacements[index]!;
				const original = originals[index]!;
				defineProperty(target, key, {
					...original,
					value(...args: unknown[]) {
						hookCalls += 1;
						hookNames.push(key);
						return reflectApply(
							original.value as (...values: unknown[]) => unknown,
							target,
							args,
						);
					},
				});
			}
			try {
				result = createAuthoringWaitingResponse(loaded, caller);
			} catch (error) {
				thrown = error;
			}
		} finally {
			for (let index = 0; index < replacements.length; index += 1) {
				const [target, key] = replacements[index]!;
				defineProperty(target, key, originals[index]!);
			}
		}

		expect(hookNames, JSON.stringify(hookNames)).toEqual([]);
		expect(hookCalls).toBe(0);
		expect(thrown).toBeUndefined();
		expect(result?.status).toBe("authoring_waiting_response");
	});
});
