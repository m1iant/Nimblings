import { testTime } from "../../common/testTime";
import { questionnaireArgs } from "../questionnaire.support";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect } from "vitest";

import { createCaptainEffectivePolicy } from "../../../../server/captain/captainToolSet";
import type { TeammateDefinition, TeammateRegistry } from "../../../../config";
import type { JsonValue, RequestedAbilityPolicy } from "../../../../core";
import type { createAINodeExecutionServices } from "../../../../execution";
import {
	type AdapterStreamInput,
	generateDurableModel,
	type ModelCapabilities,
	type ModelProviderAdapter,
	type ModelProviderRef,
	type ModelRequest,
	type ModelStreamEvent,
} from "../../../../model";
import type { SessionDbHandle, SqliteParams } from "../../../../storage";
import {
	closeSessionDb,
	createStorageModelCallPersistence,
	openSessionDb,
} from "../../../../storage";
import type {
	ShellProcessSupervisor,
	ToolHandler,
	ToolInvocationExecution,
} from "../../../../tools";

const handles: SessionDbHandle[] = [];
const roots: string[] = [];

export async function cleanupFlowRuntimeFixtures(): Promise<void> {
	for (const handle of handles.splice(0)) await closeSessionDb(handle);
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}

export async function freshDb(name: string): Promise<SessionDbHandle> {
	const root = mkdtempSync(join(tmpdir(), "nimblings-phase2d-"));
	roots.push(root);
	const opened = await openSessionDb({
		session_id: name,
		project_root: root,
		state_dir: root,
	});
	handles.push(opened.db);
	return opened.db;
}

export function one<T>(
	db: SessionDbHandle,
	sql: string,
	...params: SqliteParams[]
): T {
	const row = db.sqlite.prepare(sql).get(...params) as T | undefined;
	if (!row) throw new Error(`Expected one row for ${sql}`);
	return row;
}

export function count(db: SessionDbHandle, table: string): number {
	return one<{ total: number }>(db, `SELECT COUNT(*) AS total FROM ${table}`)
		.total;
}

export type ManagedShellFact = {
	process_ref: string;
	origin_tool_invocation_id: string;
	operation_status: string;
	outcome: string | null;
	exit_code: number | null;
	signal: string | null;
	timed_out: number | null;
	stdout_bytes: number;
	stderr_bytes: number;
	stdout_truncated: number;
	stderr_truncated: number;
	stdout_tail: string | null;
	stderr_tail: string | null;
	diagnostics_json: string;
};

export function operationEvents(
	db: SessionDbHandle,
	operationId: string,
): string[] {
	return (
		db.sqlite
			.prepare(
				"SELECT event_type FROM events WHERE operation_id=? ORDER BY event_seq",
			)
			.all(operationId) as Array<{ event_type: string }>
	).map((row) => row.event_type);
}

export async function waitForExitedShellSnapshot(
	supervisor: ShellProcessSupervisor,
	processRef: string,
): Promise<ReturnType<ShellProcessSupervisor["listExitedProcesses"]>[number]> {
	const limit = testTime(500);
	for (let attempt = 0; attempt < limit; attempt += 1) {
		const snapshot = supervisor
			.listExitedProcesses()
			.find((candidate) => candidate.process_ref === processRef);
		if (snapshot) return snapshot;
		await new Promise((resolve) => setTimeout(resolve, 2));
	}
	throw new Error(`Managed Shell ${processRef} did not naturally exit.`);
}

export function assertIntegrity(db: SessionDbHandle): void {
	expect(
		one<{ integrity_check: string }>(db, "PRAGMA integrity_check"),
	).toEqual({ integrity_check: "ok" });
	expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
}

export async function drainParentUntilTerminal(
	db: SessionDbHandle,
	services: ReturnType<typeof createAINodeExecutionServices>,
	parentTurnId: string,
): Promise<{ turnId: string; status: string }> {
	const limit = testTime(100);
	for (let attempt = 0; attempt < limit; attempt += 1) {
		const results =
			await services.agentRuntime.drainParentDependencies(
				parentTurnId,
			);
		const terminal = results.find((result) =>
			["completed", "failed"].includes(result.status),
		);
		if (terminal) return terminal;
		if (results.length === 0) {
			const children = db.sqlite.prepare(`
				SELECT child.turn_id AS turnId, child.status
				FROM agent_spawns spawn
				JOIN tool_invocations tool ON tool.tool_invocation_id=spawn.agent_spawn_id
				JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
				JOIN turns child ON child.turn_id=spawn.child_turn_id
				WHERE call.turn_id=? ORDER BY child.turn_ordinal
			`).all(parentTurnId);
			if (children.length === 1) {
				const child = children[0];
				if (child && typeof child === "object" && "turnId" in child && "status" in child && typeof child.turnId === "string" &&
					typeof child.status === "string" && ["completed", "failed"].includes(child.status)) {
					return { turnId: child.turnId, status: child.status };
				}
			}
		}
		await new Promise((resolve) => setTimeout(resolve, 1));
	}
	throw new Error(
		`Parent ${parentTurnId} child did not reach terminal status.`,
	);
}

export function at(offset: number): string {
	return new Date(
		Date.parse("2026-08-31T10:00:00.000Z") + offset,
	).toISOString();
}

export function parentRequest(input: {
	turnId: string;
	text: string;
	tools?: ModelRequest["tools"];
	toolResult?: NonNullable<ModelRequest["input"][number]["tool_result"]>;
}): ModelRequest {
	return {
		model: { provider_id: "fake", model_id: "agent-chain" },
		input: [
			{
				kind: "history",
				role_hint: "user",
				layer: "owning_actor_history",
				text: input.text,
				priority: 7,
			},
			...(input.toolResult
				? [
						{
							kind: "tool_result" as const,
							role_hint: "tool" as const,
							layer: "owning_actor_history" as const,
							text: input.toolResult.modelText ?? "Agent result",
							priority: 8,
							tool_result: input.toolResult,
						},
					]
				: []),
		],
		tools: input.tools,
		provenance: {
			session_id: "phase2d_agent_chain",
			actor_id: "actor_captain",
			conversation_id: "conversation_captain",
			turn_id: input.turnId,
		},
	};
}

export class AgentChainAdapter implements ModelProviderAdapter {
	readonly id = "agent-chain";
	readonly requests: ModelRequest[] = [];

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return {};
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.requests.push(input.request);
		const text = input.request.input.map((item) => item.text).join("\n");
		if (
			input.request.input.some(
				(item) => item.tool_result?.toolId === "tool:agent.spawn",
			)
		) {
			yield { kind: "text_delta", text: "parent-final" };
			yield {
				kind: "completed",
				response: { status: "completed", stop_reason: "stop" },
			};
			return;
		}
		if (text.includes("PARENT-SPAWN")) {
			yield {
				kind: "tool_call_completed",
				tool_call: {
					tool_call_id: "call_agent_spawn",
					tool_id: "tool:agent.spawn",
					arguments_json: {
						prompt: "CHILD-DELEGATION",
						target: { kind: "new" },
					},
				},
			};
			yield {
				kind: "completed",
				response: { status: "completed", stop_reason: "tool_calls" },
			};
			return;
		}
		if (text.includes("CHILD-DELEGATION")) {
			yield { kind: "text_delta", text: "child-result" };
			yield {
				kind: "completed",
				response: { status: "completed", stop_reason: "stop" },
			};
			return;
		}
		if (text.includes("PARENT-CONTINUE")) {
			yield { kind: "text_delta", text: "parent-final" };
			yield {
				kind: "completed",
				response: { status: "completed", stop_reason: "stop" },
			};
			return;
		}
		throw new Error("Unexpected Agent chain ModelRequest.");
	}
}

export class LaterBusyAgentAdapter implements ModelProviderAdapter {
	readonly id = "later-busy-agent";
	readonly requests: ModelRequest[] = [];

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return {};
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.requests.push(input.request);
		const text = input.request.input.map((item) => item.text).join("\n");
		if (text.includes("ROUND-ONE")) {
			yield { kind: "text_delta", text: "round-one-result" };
			yield completedModelEvent();
			return;
		}
		if (text.includes("ROUND-TWO")) {
			yield { kind: "text_delta", text: "round-two-result" };
			yield completedModelEvent();
			return;
		}
		const agentResults = input.request.input.filter(
			(item) => item.tool_result?.toolId === "tool:agent.spawn",
		);
		if (agentResults.length === 0 && text.includes("LATER-BUSY")) {
			yield agentSpawnCall("call_round_one", {
				prompt: "ROUND-ONE",
				target: { kind: "new" },
			});
			yield toolCallsCompletedModelEvent();
			return;
		}
		if (agentResults.length === 1) {
			const childActorId = resultChildActorId(agentResults[0]?.tool_result);
			yield agentSpawnCall("call_round_two", {
				prompt: "ROUND-TWO",
				target: { kind: "agent", actor_id: childActorId },
			});
			yield toolCallsCompletedModelEvent();
			return;
		}
		if (agentResults.length === 2) {
			yield { kind: "text_delta", text: "later-busy-parent-final" };
			yield completedModelEvent();
			return;
		}
		throw new Error(
			`Unexpected later/busy ModelRequest with ${agentResults.length} Agent results.`,
		);
	}
}

export class CrossParentAdapter implements ModelProviderAdapter {
	readonly id = "cross-parent-agent";

	constructor(private readonly childActorId: string) {}

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return {};
	}

	async *stream(ignoredInput: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		yield agentSpawnCall("call_cross_parent", {
			prompt: "CROSS-PARENT",
			target: { kind: "agent", actor_id: this.childActorId },
		});
		yield toolCallsCompletedModelEvent();
	}
}

export class TeammateGraphAdapter implements ModelProviderAdapter {
	readonly id = "teammate-graph";
	readonly requests: ModelRequest[] = [];

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return {};
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.requests.push(input.request);
		if (
			!input.request.input.some((item) =>
				item.text.includes("REVIEWER-LIVE-PROMPT"),
			)
		) {
			throw new Error(
				"Teammate prompt was not present in the real ModelRequest.",
			);
		}
		yield {
			kind: "tool_call_completed",
			tool_call: {
				tool_call_id: "call_teammate_complete",
				tool_id: "tool:ai_node.complete",
				arguments_json: { text: "teammate-complete" },
			},
		};
		yield toolCallsCompletedModelEvent();
	}
}

export class TeammateLaneAdapter implements ModelProviderAdapter {
	readonly id = "teammate-lane";
	readonly requests: ModelRequest[] = [];
	readonly order: string[] = [];

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return {};
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.requests.push(input.request);
		const text = input.request.input.map((item) => item.text).join("\n");
		const isV1 = text.includes("TEAMMATE-V1");
		const isV2 = text.includes("TEAMMATE-V2");
		if (input.request.provenance.flow_run_id) {
			const answered = input.request.input.some(
				(item) => item.tool_result?.toolId === "tool:user.input_request",
			);
			if (!isV1 || isV2) {
				throw new Error("The live Graph Teammate hot-reloaded unexpectedly.");
			}
			if (!answered) {
				this.order.push("graph_wait_v1");
				yield {
					kind: "tool_call_completed",
					tool_call: {
						tool_call_id: "call_graph_teammate_input",
						tool_id: "tool:user.input_request",
						arguments_json: questionnaireArgs("Release the Teammate lane?"),
					},
				};
				yield toolCallsCompletedModelEvent();
				return;
			}
			this.order.push("graph_resume_v1");
			yield {
				kind: "tool_call_completed",
				tool_call: {
					tool_call_id: "call_graph_teammate_complete",
					tool_id: "tool:ai_node.complete",
					arguments_json: { text: "A-complete" },
				},
			};
			yield toolCallsCompletedModelEvent();
			return;
		}
		if (text.includes("LANE-B2")) {
			if (!isV2)
				throw new Error("B2 did not resolve the current Teammate V2.");
			this.order.push("child_b2_v2");
			yield { kind: "text_delta", text: "B2-complete" };
			yield completedModelEvent();
			return;
		}
		if (text.includes("LANE-B1")) {
			if (!isV1 || isV2) throw new Error("B1 did not resolve Teammate V1.");
			this.order.push("child_b1_v1");
			yield { kind: "text_delta", text: "B1-complete" };
			yield completedModelEvent();
			return;
		}
		throw new Error("Unexpected Teammate lane ModelRequest.");
	}
}

export class MutableTeammateRegistry {
	constructor(public current: TeammateDefinition) {}

	async get(
		ignoredProjectRoot: string,
		id: string,
	): Promise<TeammateDefinition | null> {
		return this.current.id === id ? this.current : null;
	}
}

export class AdmissionThenMissingTeammateRegistry {
	getCalls = 0;

	constructor(private readonly admittedDefinition: TeammateDefinition) {}

	async get(
		ignoredProjectRoot: string,
		id: string,
	): Promise<TeammateDefinition | null> {
		this.getCalls += 1;
		return this.getCalls === 1 && this.admittedDefinition.id === id
			? this.admittedDefinition
			: null;
	}
}

class TeammateSpawnAdapter implements ModelProviderAdapter {
	readonly id = "teammate-spawn-source";

	constructor(
		private readonly prompt: string,
		private readonly requestedAbilityPolicy?: RequestedAbilityPolicy,
	) {}

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return {};
	}

	async *stream(ignoredInput: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		const requestedAbilityPolicy = this.requestedAbilityPolicy
			? (JSON.parse(JSON.stringify(this.requestedAbilityPolicy)) as JsonValue)
			: undefined;
		yield agentSpawnCall(`call_${this.prompt.toLowerCase()}`, {
			prompt: this.prompt,
			target: { kind: "teammate", teammate_id: "reviewer" },
			...(requestedAbilityPolicy
				? { requested_ability_policy: requestedAbilityPolicy }
				: {}),
		});
		yield toolCallsCompletedModelEvent();
	}
}

export class TeammatePolicyAdapter implements ModelProviderAdapter {
	readonly id = "teammate-policy-runtime";
	readonly requests: ModelRequest[] = [];

	constructor(private readonly firstToolId: string) {}

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return {};
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.requests.push(input.request);
		if (this.requests.length === 1) {
			yield {
				kind: "tool_call_completed",
				tool_call: {
					tool_call_id: "call_teammate_policy_allowed",
					tool_id: this.firstToolId,
					arguments_json: {},
				},
			};
			yield toolCallsCompletedModelEvent();
			return;
		}
		yield { kind: "text_delta", text: "must-not-run-after-max-turn" };
		yield completedModelEvent();
	}
}

export async function dispatchTeammateSpawn(input: {
	db: SessionDbHandle;
	services: ReturnType<typeof createAINodeExecutionServices>;
	clock: () => string;
	modelCallId: string;
	prompt: string;
	parentTurnId?: string;
	requestedAbilityPolicy?: RequestedAbilityPolicy;
	/** The spawn is expected to be refused with this error code (nothing is admitted) instead of being admitted. */
	expectRefusal?: string;
}): Promise<ToolInvocationExecution> {
	const parentTurnId = input.parentTurnId ?? "turn_teammate_lane_parent";
	const adapter = new TeammateSpawnAdapter(
		input.prompt,
		input.requestedAbilityPolicy,
	);
	const response = await generateDurableModel({
		request: {
			model: { provider_id: adapter.id, model_id: "spawn-source" },
			input: [
				{
					kind: "history",
					role_hint: "user",
					layer: "owning_actor_history",
					text: input.prompt,
					priority: 7,
				},
			],
			tools: [
				{
					id: "tool:agent.spawn",
					description: "Spawn a Teammate Agent.",
					input_schema: input.services.toolInvocationService.getSpec(
						"tool:agent.spawn",
					)?.input_schema ?? { type: "object" },
					kind: "agent",
				},
			],
			provenance: {
				session_id: input.db.session.session_id,
				actor_id: "actor_captain",
				conversation_id: "conversation_captain",
				turn_id: parentTurnId,
			},
		},
		adapter,
		persistence: createStorageModelCallPersistence({
			db: input.db,
			now: input.clock,
		}),
		execution: {
			model_call_id: input.modelCallId,
			operation_id: input.modelCallId,
			owner_actor_id: "actor_captain",
		},
	});
	const toolCall = response.tool_calls?.[0];
	if (!toolCall)
		throw new Error("Teammate spawn source Tool call is missing.");
	const execution =
		await input.services.toolInvocationService.invokeModelToolCall({
			tool_call: toolCall,
			surface: "captain_agent_tool_call",
			effectivePolicy: createCaptainEffectivePolicy(),
			provenance: {
				session_id: input.db.session.session_id,
				actor_id: "actor_captain",
				conversation_id: "conversation_captain",
				turn_id: parentTurnId,
				model_call_id: input.modelCallId,
			},
		});
	if (input.expectRefusal) {
		expect(execution.result, JSON.stringify(execution.result)).toMatchObject({ ok: false, error: { code: input.expectRefusal } });
		return execution;
	}
	expect(execution.result, JSON.stringify(execution.result)).toMatchObject({
		ok: true,
		completion: "deferred",
	});
	return execution;
}

export function teammateDefinition(
	id: string,
	prompt: string,
	model: string = "inherit",
): TeammateDefinition {
	return {
		schemaVersion: 1,
		id,
		name: `Teammate ${id}`,
		description: `Fixture ${id}`,
		model,
		prompt,
		sourcePath: `/fixture/${id}.md`,
		projectRelativePath: `.nimblings/teammates/${id}.md`,
		definitionHash: `definition-${id}`,
	};
}

export function teammateRegistryFor(
	definition: TeammateDefinition | undefined,
	...others: TeammateDefinition[]
): TeammateRegistry {
	return {
		async get(ignoredProjectRoot, id) {
			return [definition, ...others].find((entry) => entry?.id === id) ?? null;
		},
	} as TeammateRegistry;
}

export const PRIMARY_ARTIFACT_BYTES = Uint8Array.from(
	Buffer.from("phase2d-primary-artifact-bytes", "utf8"),
);
export const SECONDARY_ARTIFACT_BYTES = Uint8Array.from(
	Buffer.from("phase2d-secondary-file-artifact-bytes", "utf8"),
);

export function phase2dArtifactTool(): ToolHandler<JsonValue> {
	return {
		spec: {
			tool_id: "tool:phase2d.artifact",
			display_name: "Phase 2D Artifact Publisher",
			description:
				"Publish deterministic bytes through the Tool Artifact owner.",
			input_schema: {
				type: "object",
				properties: { publish: { const: true } },
				required: ["publish"],
				additionalProperties: false,
			},
			kind: "builtin",
			mutating: true,
		},
		async execute(ignoredValue, context) {
			if (
				context.surface !== "tool_node" ||
				!context.provenance.node_run_id ||
				!context.writeArtifact
			) {
				throw new Error(
					"Artifact ToolNode did not receive normalized provenance/writer.",
				);
			}
			const primary = await context.writeArtifact({
				role: "output",
				value: { source: "phase2d" },
				bytes: PRIMARY_ARTIFACT_BYTES,
				mime: "application/octet-stream",
				storage_preference: "inline",
			});
			if (!primary) {
				throw new Error("Artifact publication did not return an identity.");
			}
			await context.writeArtifact({
				role: "diagnostic",
				value: { source: "phase2d" },
				bytes: SECONDARY_ARTIFACT_BYTES,
				mime: "application/octet-stream",
				storage_preference: "file",
			});
			return {
				ok: true,
				summary: "Artifact publication completed.",
				modelText: "Artifact publication completed.",
				structured: { published: true },
			};
		},
	};
}

export function phase2dEchoTool(): ToolHandler<JsonValue> {
	return {
		spec: {
			tool_id: "tool:phase2d.echo",
			display_name: "Phase 2D Echo",
			description: "Echo a deterministic focused-test payload.",
			input_schema: {
				type: "object",
				properties: { text: { type: "string" } },
				required: ["text"],
				additionalProperties: false,
			},
			kind: "builtin",
		},
		execute(value, context) {
			if (
				context.surface !== "tool_node" ||
				!context.provenance.node_run_id ||
				!context.provenance.flow_run_id
			) {
				throw new Error("ToolNode provenance did not reach the real handler.");
			}
			const text =
				value &&
				typeof value === "object" &&
				!Array.isArray(value) &&
				typeof value.text === "string"
					? value.text
					: "";
			return {
				ok: true,
				summary: `Echoed ${text}`,
				modelText: text,
				structured: { text },
			};
		},
	};
}

export function phase2dFailTool(): ToolHandler<JsonValue> {
	return {
		spec: {
			tool_id: "tool:phase2d.fail",
			display_name: "Phase 2D Failure",
			description: "Return a deterministic focused-test business failure.",
			input_schema: { type: "object" },
			kind: "builtin",
		},
		execute(ignoredValue, context) {
			if (
				context.surface !== "tool_node" ||
				!context.provenance.node_run_id ||
				!context.provenance.flow_run_id
			) {
				throw new Error("ToolNode provenance did not reach the real handler.");
			}
			return {
				ok: false,
				summary: "Deterministic Phase 2D Tool failure.",
				error: {
					code: "phase2d_tool_failed",
					message: "Deterministic Phase 2D Tool failure.",
					retryable: false,
				},
			};
		},
	};
}

function resultChildActorId(
	result: ModelRequest["input"][number]["tool_result"],
): string {
	const structured = result?.structured;
	if (
		!structured ||
		typeof structured !== "object" ||
		Array.isArray(structured)
	) {
		throw new Error("Agent result is missing structured child identity.");
	}
	const childActorId = structured.child_actor_id;
	if (typeof childActorId !== "string") {
		throw new Error("Agent result is missing child_actor_id.");
	}
	return childActorId;
}

export function agentSpawnCall(
	toolCallId: string,
	argumentsJson: Record<string, JsonValue>,
): ModelStreamEvent {
	return {
		kind: "tool_call_completed",
		tool_call: {
			tool_call_id: toolCallId,
			tool_id: "tool:agent.spawn",
			arguments_json: argumentsJson,
		},
	};
}

export function completedModelEvent(): ModelStreamEvent {
	return {
		kind: "completed",
		response: { status: "completed", stop_reason: "stop" },
	};
}

export function toolCallsCompletedModelEvent(): ModelStreamEvent {
	return {
		kind: "completed",
		response: { status: "completed", stop_reason: "tool_calls" },
	};
}
