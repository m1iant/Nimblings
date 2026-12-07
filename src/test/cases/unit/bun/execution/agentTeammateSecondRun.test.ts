import { prepareSessionRuntimeStartup, beginSessionRuntimeClose, completeSessionRuntimeClose } from "../../../../../storage";
import { questionnaireArgs } from "../../../../support/fixtures/questionnaire.support";
import { afterEach, describe, expect, it } from "vitest";

import { createCaptainEffectivePolicy } from "../../../../../server/captain/captainToolSet";
import type { TeammateRegistry } from "../../../../../config";
import type { JsonValue } from "../../../../../core";
import {
	createAINodeExecutionServices,
	readToolResultFollowups,
} from "../../../../../execution";
import {
	type AdapterStreamInput,
	generateDurableModel,
	type ModelCapabilities,
	type ModelProviderAdapter,
	type ModelProviderRef,
	type ModelStreamEvent,
} from "../../../../../model";
import {
	applyQueuedCommand,
	createStorageModelCallPersistence,
	ensureCaptainActorConversation,
	startTurn,
	submitCommand,
	type SessionDbHandle,
} from "../../../../../storage";
import { completeAgentChildRound } from "../../../../../storage/agents/agentSpawnFactOwner";
import { recoverSessionStartup } from "../../../../../storage/sessions/startupRecovery";
import {
	createDeterministicClock,
	createDeterministicIdSource,
} from "../../../../support";
import type { ToolInvocationExecution } from "../../../../../tools";
import {
	assertIntegrity,
	at,
	teammateDefinition,
	cleanupFlowRuntimeFixtures,
	freshDb,
	MutableTeammateRegistry,
	one,
} from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";

afterEach(cleanupFlowRuntimeFixtures);

type Deferred = {
	promise: Promise<void>;
	resolve(): void;
};

function deferred(): Deferred {
	let resolveValue = () => {};
	const promise = new Promise<void>((resolve) => {
		resolveValue = resolve;
	});
	return { promise, resolve: resolveValue };
}

type AdapterMode = "success" | "failure" | "input" | "hold";

class TeammateRoundAdapter implements ModelProviderAdapter {
	readonly id: string;
	readonly requests: AdapterStreamInput["request"][] = [];
	readonly observed = deferred();
	readonly release = deferred();

	constructor(
		private readonly mode: AdapterMode,
		id: string,
	) {
		this.id = id;
	}

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return {};
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.requests.push(input.request);
		const requestNumber = this.requests.length;
		if (this.mode === "failure") {
			throw new Error("second_run_injected_failure");
		}
		if (this.mode === "input" && requestNumber === 1) {
			yield {
				kind: "tool_call_completed",
				tool_call: {
					tool_call_id: "call_second_run_input",
					tool_id: "tool:user.input_request",
					arguments_json: questionnaireArgs("Continue the Teammate round?"),
				},
			};
			yield {
				kind: "completed",
				response: { status: "completed", stop_reason: "tool_calls" },
			};
			return;
		}
		if (this.mode === "hold") {
			input.cancellation?.onAbort(() => this.release.resolve());
			this.observed.resolve();
			await this.release.promise;
		}
		yield {
			kind: "text_delta",
			text: `teammate-round-result-${requestNumber}`,
		};
		yield {
			kind: "completed",
			response: { status: "completed", stop_reason: "stop" },
		};
	}
}

type SpawnTarget =
	| { kind: "new" }
	| { kind: "agent"; actor_id: string }
	| { kind: "teammate"; teammate_id: string };

class SpawnSourceAdapter implements ModelProviderAdapter {
	readonly id = "second-run-spawn-source";

	constructor(
		private readonly prompt: string,
		private readonly target: SpawnTarget,
	) {}

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return {};
	}

	async *stream(ignoredInput: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		yield {
			kind: "tool_call_completed",
			tool_call: {
				tool_call_id: `call_${this.prompt.toLowerCase().replaceAll(/[^a-z0-9]+/g, "_")}`,
				tool_id: "tool:agent.spawn",
				arguments_json: {
					prompt: this.prompt,
					target: this.target,
				},
			},
		};
		yield {
			kind: "completed",
			response: { status: "completed", stop_reason: "tool_calls" },
		};
	}
}

type Fixture = {
	db: SessionDbHandle;
	parentTurnId: string;
	registry: MutableTeammateRegistry;
	adapter: TeammateRoundAdapter;
	services: ReturnType<typeof createAINodeExecutionServices>;
	clock: ReturnType<typeof createDeterministicClock>;
};

async function setup(
	name: string,
	mode: AdapterMode = "success",
	options: Partial<Parameters<typeof createAINodeExecutionServices>[0]> = {},
): Promise<Fixture> {
	const db = await freshDb(`second_run_${name}`);
	const clock = createDeterministicClock({ now: at(500), step_ms: 1 });
	const parentTurnId = `turn_second_run_${name}`;
	ensureCaptainActorConversation(db, {
		actor_id: "actor_captain",
		conversation_id: "conversation_captain",
		created_at: clock.tick(),
	});
	const command = submitCommand(db, {
		client_command_id: `client_second_run_${name}`,
		command_type: "captain.send_message",
		conversation_id: "conversation_captain",
		input: { text: `SECOND-RUN-${name}` },
		server_ids: {
			command_id: `command_second_run_${name}`,
			input_item_id: `item_second_run_${name}`,
		},
		now: clock.tick(),
	});
	expect(command.kind).toBe("accepted");
	applyQueuedCommand(
		db,
		`command_second_run_${name}`,
		{ turn_id: parentTurnId },
		clock.tick(),
	);
	startTurn(db, parentTurnId, clock.tick());
	const registry = new MutableTeammateRegistry(
		teammateDefinition("reviewer", "TEAMMATE-V1", "teammate-model-v1"),
	);
	const adapter = new TeammateRoundAdapter(mode, `second-run-${name}`);
	const services = createAINodeExecutionServices({
		db,
		ids: createDeterministicIdSource(`second-run-${name}`),
		now: () => clock.tick(),
		model: { provider_id: adapter.id, model_id: "host-model" },
		adapter,
		captainEffectivePolicy: createCaptainEffectivePolicy(),
		teammateRegistry: registry as unknown as TeammateRegistry,
		...options,
	});
	return { db, parentTurnId, registry, adapter, services, clock };
}

async function dispatchSpawn(
	fixture: Fixture,
	input: {
		modelCallId: string;
		prompt: string;
		target?: SpawnTarget;
	},
): Promise<ToolInvocationExecution> {
	const source = new SpawnSourceAdapter(
		input.prompt,
		input.target ?? { kind: "teammate", teammate_id: "reviewer" },
	);
	const response = await generateDurableModel({
		request: {
			model: { provider_id: source.id, model_id: "spawn-source" },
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
					description: "Spawn a child Agent.",
					input_schema:
						fixture.services.toolInvocationService.getSpec("tool:agent.spawn")
							?.input_schema ?? { type: "object" },
					kind: "agent",
				},
			],
			provenance: {
				session_id: fixture.db.session.session_id,
				actor_id: "actor_captain",
				conversation_id: "conversation_captain",
				turn_id: fixture.parentTurnId,
			},
		},
		adapter: source,
		persistence: createStorageModelCallPersistence({
			db: fixture.db,
			now: () => fixture.clock.tick(),
		}),
		execution: {
			model_call_id: input.modelCallId,
			operation_id: input.modelCallId,
			owner_actor_id: "actor_captain",
		},
	});
	const call = response.tool_calls?.[0];
	if (!call) throw new Error("Agent spawn call missing.");
	return fixture.services.toolInvocationService.invokeModelToolCall({
		tool_call: call,
		surface: "captain_agent_tool_call",
		effectivePolicy: createCaptainEffectivePolicy(),
		provenance: {
			session_id: fixture.db.session.session_id,
			actor_id: "actor_captain",
			conversation_id: "conversation_captain",
			turn_id: fixture.parentTurnId,
			model_call_id: input.modelCallId,
		},
	});
}

type ChildRow = {
	agent_spawn_id: string;
	child_turn_id: string;
	actor_id: string;
	conversation_id: string;
	execution_teammate_id: string | null;
	ready_event_seq: number;
	child_status: string;
	tool_status: string;
	tool_outcome: string | null;
	result_item_id: string | null;
};

function childRows(db: SessionDbHandle): ChildRow[] {
	return db.sqlite
		.prepare(`
			SELECT spawn.agent_spawn_id, spawn.child_turn_id, child.actor_id,
			       child.conversation_id, child.execution_teammate_id,
			       child.ready_event_seq, child.status AS child_status,
			       operation.operation_status AS tool_status,
			       operation.outcome AS tool_outcome, tool.result_item_id
			FROM agent_spawns spawn
			JOIN turns child ON child.turn_id=spawn.child_turn_id
			JOIN tool_invocations tool ON tool.tool_invocation_id=spawn.agent_spawn_id
			JOIN operations operation ON operation.operation_id=spawn.agent_spawn_id
			ORDER BY child.ready_event_seq, child.turn_id
		`)
		.all() as ChildRow[];
}

function status(db: SessionDbHandle, turnId: string): string {
	return one<{ status: string }>(
		db,
		"SELECT status FROM turns WHERE turn_id=?",
		turnId,
	).status;
}

async function completeFirstRound(fixture: Fixture, label: string): Promise<ChildRow> {
	await dispatchSpawn(fixture, {
		modelCallId: `model_${label}`,
		prompt: label,
	});
	const result =
		await fixture.services.agentRuntime.drainParentDependencies(
			fixture.parentTurnId,
		);
	expect(result).toEqual([expect.objectContaining({ status: "completed" })]);
	return childRows(fixture.db).at(-1)!;
}

function restartParent(fixture: Fixture): void {
	expect(status(fixture.db, fixture.parentTurnId)).toBe("queued");
	startTurn(fixture.db, fixture.parentTurnId, fixture.clock.tick());
}

describe("normalized Teammate second-run replacement catalog", () => {
	it("AGENT-003 K busy Teammate admits no hidden successor Turn", async () => {
		const fixture = await setup("busy", "hold");
		await dispatchSpawn(fixture, {
			modelCallId: "model_busy_first",
			prompt: "BUSY-FIRST",
		});
		const drain =
			fixture.services.agentRuntime.drainParentDependencies(
				fixture.parentTurnId,
			);
		await fixture.adapter.observed.promise;
		expect(childRows(fixture.db)).toHaveLength(1);
		expect(childRows(fixture.db)[0]).toMatchObject({
			child_status: "running",
			tool_status: "running",
		});
		expect(status(fixture.db, fixture.parentTurnId)).toBe("waiting_agent");
		fixture.adapter.release.resolve();
		await expect(drain).resolves.toEqual([
			expect.objectContaining({ status: "completed" }),
		]);
		expect(childRows(fixture.db)).toHaveLength(1);
		assertIntegrity(fixture.db);
	});

	it("leaves reused ordinary child execution outside the Teammate lane", async () => {
		const fixture = await setup("ordinary_reuse");
		await dispatchSpawn(fixture, {
			modelCallId: "model_ordinary_first",
			prompt: "ORDINARY-FIRST",
			target: { kind: "new" },
		});
		await fixture.services.agentRuntime.drainParentDependencies(
			fixture.parentTurnId,
		);
		const first = childRows(fixture.db)[0]!;
		restartParent(fixture);
		await dispatchSpawn(fixture, {
			modelCallId: "model_ordinary_second",
			prompt: "ORDINARY-SECOND",
			target: { kind: "agent", actor_id: first.actor_id },
		});
		await fixture.services.agentRuntime.drainParentDependencies(
			fixture.parentTurnId,
		);
		const rows = childRows(fixture.db);
		expect(rows).toHaveLength(2);
		expect(rows.map((row) => row.actor_id)).toEqual([
			first.actor_id,
			first.actor_id,
		]);
		expect(rows.map((row) => row.execution_teammate_id)).toEqual([null, null]);
	});

	it("keeps a reused ordinary child's project instructions and opens its next task with the change", async () => {
		let project = "Project rule: verify every result.";
		const fixture = await setup("ordinary_project", "success", { sessionProjectContextProvider: () => ({ title: "AGENTS.md", text: project }) });
		await dispatchSpawn(fixture, { modelCallId: "model_ordinary_project_first", prompt: "ORDINARY-PROJECT-FIRST", target: { kind: "new" } });
		await fixture.services.agentRuntime.drainParentDependencies(fixture.parentTurnId);
		const first = childRows(fixture.db)[0]!;
		project = `${project}\nProject rule: date every result.`;
		restartParent(fixture);
		await dispatchSpawn(fixture, { modelCallId: "model_ordinary_project_second", prompt: "ORDINARY-PROJECT-SECOND", target: { kind: "agent", actor_id: first.actor_id } });
		await fixture.services.agentRuntime.drainParentDependencies(fixture.parentTurnId);
		const [before, after] = fixture.adapter.requests;
		const projectText = (request: typeof before) => request?.input.find((item) => item.layer === "session_project_context")?.text;
		// The request keeps opening with the instructions the conversation was given.
		expect(projectText(after)).toBe(projectText(before));
		expect(projectText(after)).not.toContain("date every result");
		const history = after!.input.filter((item) => item.layer === "owning_actor_history");
		const change = history.findIndex((item) => item.title === "Context update");
		expect(history[change]).toMatchObject({ role_hint: "developer" });
		expect(history[change]!.text).toContain("Project rule: date every result.");
		expect(history.findIndex((item) => item.text.includes("ORDINARY-PROJECT-SECOND"))).toBeGreaterThan(change);
		expect(history.findIndex((item) => item.text.includes("ORDINARY-PROJECT-FIRST"))).toBeLessThan(change);
	});

	it("keeps a pending Teammate predecessor as the only admitted round", async () => {
		const fixture = await setup("pending", "hold");
		await dispatchSpawn(fixture, {
			modelCallId: "model_pending",
			prompt: "PENDING-FIRST",
		});
		const first =
			fixture.services.agentRuntime.drainParentDependencies(
				fixture.parentTurnId,
			);
		await fixture.adapter.observed.promise;
		const concurrent = fixture.services.agentRuntime.drainReadyTurns();
		expect(await concurrent).toEqual([]);
		expect(childRows(fixture.db)).toHaveLength(1);
		fixture.adapter.release.resolve();
		await first;
	});

	it("AGENT-003 K edit between rounds gives the resumed round the current Teammate", async () => {
		const fixture = await setup("edit");
		const first = await completeFirstRound(fixture, "EDIT-FIRST");
		expect(fixture.adapter.requests[0]?.model.model_id).toBe(
			"teammate-model-v1",
		);
		fixture.registry.current = teammateDefinition(
			"reviewer",
			"TEAMMATE-V2",
			"teammate-model-v2",
		);
		restartParent(fixture);
		const second = await completeFirstRound(fixture, "EDIT-SECOND");
		expect(second.actor_id).toBe(first.actor_id);
		expect(second.conversation_id).toBe(first.conversation_id);
		expect(fixture.adapter.requests[1]?.model.model_id).toBe(
			"teammate-model-v2",
		);
		expect(
			fixture.adapter.requests[1]?.input.some((item) =>
				item.text.includes("TEAMMATE-V2"),
			),
		).toBe(true);
	});

	it("AGENT-003 K concurrent drains execute one exact child ModelCall", async () => {
		const fixture = await setup("concurrent", "hold");
		await dispatchSpawn(fixture, {
			modelCallId: "model_concurrent",
			prompt: "CONCURRENT",
		});
		const turnId = childRows(fixture.db)[0]!.child_turn_id;
		const left = fixture.services.agentRuntime.drainTurn(turnId);
		const right = fixture.services.agentRuntime.drainTurn(turnId);
		await fixture.adapter.observed.promise;
		expect(fixture.adapter.requests).toHaveLength(1);
		fixture.adapter.release.resolve();
		expect(await Promise.all([left, right])).toEqual([
			expect.objectContaining({ status: "completed" }),
			expect.objectContaining({ status: "completed" }),
		]);
		expect(
			one<{ total: number }>(
				fixture.db,
				"SELECT COUNT(*) AS total FROM model_calls WHERE turn_id=?",
				turnId,
			).total,
		).toBe(1);
	});

	it("AGENT-003 K first-use creates one Teammate Actor and Conversation", async () => {
		const fixture = await setup("first_use");
		const child = await completeFirstRound(fixture, "FIRST-USE");
		expect(child).toMatchObject({
			execution_teammate_id: "reviewer",
			child_status: "completed",
			tool_outcome: "success",
		});
		expect(
			one<{ actor_kind: string; teammate_id: string }>(
				fixture.db,
				"SELECT actor_kind, teammate_id FROM actors WHERE actor_id=?",
				child.actor_id,
			),
		).toEqual({ actor_kind: "teammate", teammate_id: "reviewer" });
	});

	it("AGENT-003 K nested spawn remains absent from the child policy surface", async () => {
		const fixture = await setup("nested_denial");
		fixture.registry.current = {
			...fixture.registry.current,
			defaultAbilityRequest: {
				tools: { allow: [], deny: ["tool:agent.spawn"] },
			},
		};
		await completeFirstRound(fixture, "NESTED-DENIAL");
		expect(
			fixture.adapter.requests[0]?.tools?.some(
				(tool) => tool.id === "tool:agent.spawn",
			),
		).toBe(false);
	});

	it("AGENT-003 K provenance success joins source Model, Tool, parent, and child", async () => {
		const fixture = await setup("provenance_success");
		await dispatchSpawn(fixture, {
			modelCallId: "model_provenance_success",
			prompt: "PROVENANCE-SUCCESS",
		});
		await fixture.services.agentRuntime.drainParentDependencies(
			fixture.parentTurnId,
		);
		expect(
			one<{
				source_model_call_id: string;
				parent_turn_id: string;
				child_parent_turn_id: string;
				tool_id: string;
			}>(
				fixture.db,
				`SELECT tool.source_model_call_id, source.turn_id AS parent_turn_id,
				        child.parent_turn_id AS child_parent_turn_id, tool.tool_id
				 FROM agent_spawns spawn
				 JOIN tool_invocations tool ON tool.tool_invocation_id=spawn.agent_spawn_id
				 JOIN model_calls source ON source.model_call_id=tool.source_model_call_id
				 JOIN turns child ON child.turn_id=spawn.child_turn_id`,
			),
		).toEqual({
			source_model_call_id: "model_provenance_success",
			parent_turn_id: fixture.parentTurnId,
			child_parent_turn_id: fixture.parentTurnId,
			tool_id: "tool:agent.spawn",
		});
	});

	it("AGENT-003 K provenance failure terminalizes child and source Tool together", async () => {
		const fixture = await setup("provenance_failure", "failure");
		await dispatchSpawn(fixture, {
			modelCallId: "model_provenance_failure",
			prompt: "PROVENANCE-FAILURE",
		});
		const result =
			await fixture.services.agentRuntime.drainParentDependencies(
				fixture.parentTurnId,
			);
		expect(result).toEqual([expect.objectContaining({ status: "failed" })]);
		expect(childRows(fixture.db)[0]).toMatchObject({
			child_status: "failed",
			tool_status: "finished",
			tool_outcome: "failure",
		});
	});

	it("AGENT-003 K waiting input keeps the exact child and Agent Tool nonterminal", async () => {
		const fixture = await setup("waiting_input", "input");
		await dispatchSpawn(fixture, {
			modelCallId: "model_waiting_input",
			prompt: "WAITING-INPUT",
		});
		expect(
			await fixture.services.agentRuntime.drainParentDependencies(
				fixture.parentTurnId,
			),
		).toEqual([expect.objectContaining({ status: "waiting_input" })]);
		const child = childRows(fixture.db)[0]!;
		expect(child).toMatchObject({
			child_status: "waiting_input",
			tool_status: "running",
		});
		const request = one<{ input_request_id: string }>(
			fixture.db,
			"SELECT input_request_id FROM input_requests WHERE status='pending'",
		);
		await fixture.services.executionControlService.answerInputRequest({
			inputRequestId: request.input_request_id,
			answer: "continue",
			clientCommandId: "client_second_run_input_answer",
			requestedBy: { actorId: "actor_captain" },
		});
		await fixture.services.agentRuntime.drainParentDependencies(
			fixture.parentTurnId,
		);
		expect(childRows(fixture.db)[0]).toMatchObject({
			child_status: "completed",
			tool_outcome: "success",
		});
	});

	it("AGENT-003 K pause and continue remain parent-owned while preserving a child InputRequest", async () => {
		const fixture = await setup("pause_resume", "input");
		await dispatchSpawn(fixture, {
			modelCallId: "model_pause_resume",
			prompt: "PAUSE-RESUME",
		});
		await fixture.services.agentRuntime.drainParentDependencies(
			fixture.parentTurnId,
		);
		const child = childRows(fixture.db)[0]!;
		expect(
			submitCommand(fixture.db, {
				client_command_id: "client_pause_child",
				command_type: "turn.pause",
				conversation_id: child.conversation_id,
				turn_id: child.child_turn_id,
				server_ids: { command_id: "command_pause_child" },
				now: fixture.clock.tick(),
			}),
		).toMatchObject({ kind: "rejected", code: "turn_stale" });
		expect(status(fixture.db, child.child_turn_id)).toBe("waiting_input");
		expect(
			submitCommand(fixture.db, {
				client_command_id: "client_continue_child",
				command_type: "turn.continue",
				conversation_id: child.conversation_id,
				turn_id: child.child_turn_id,
				server_ids: { command_id: "command_continue_child" },
				now: fixture.clock.tick(),
			}),
		).toMatchObject({ kind: "rejected", code: "turn_stale" });
		expect(status(fixture.db, child.child_turn_id)).toBe("waiting_input");
	});

	it("AGENT-003 K host shutdown settles the foreground child and reopen interrupts only its parent without automatic retry", async () => {
		const fixture = await setup("cancel", "hold");
		prepareSessionRuntimeStartup(fixture.db, fixture.clock.tick());
		await dispatchSpawn(fixture, {
			modelCallId: "model_cancel",
			prompt: "CANCEL",
		});
		const originalChild = childRows(fixture.db)[0]!;
		const drain =
			fixture.services.agentRuntime.drainParentDependencies(
				fixture.parentTurnId,
			).catch(error => error);
		await fixture.adapter.observed.promise;
		beginSessionRuntimeClose(fixture.db, fixture.clock.tick());
		expect(
			await fixture.services.agentRuntime.stop({ timeoutMs: 5_000 }),
		).toEqual({ status: "stopped", remainingTurnIds: [] });
		expect(await drain).toEqual([{ turnId: originalChild.child_turn_id, status: "cancelled" }]);
		const closedChild = childRows(fixture.db)[0]!;
		expect(closedChild).toMatchObject({ agent_spawn_id: originalChild.agent_spawn_id, child_turn_id: originalChild.child_turn_id, child_status: "cancelled", tool_status: "finished", tool_outcome: "failure", result_item_id: expect.any(String) });
		const result = one<{ json_body: string }>(fixture.db, "SELECT json_body FROM conversation_items WHERE item_id=?", closedChild.result_item_id!);
		expect(JSON.parse(result.json_body)).toMatchObject({ tool_invocation_id: originalChild.agent_spawn_id, ok: false, error: { code: "agent_spawn_host_closing", message: "The host stopped this child Agent while it was shutting down, before the child's task was complete. The task was not started again. You can decide whether to delegate it again.", retryable: false } });
		completeSessionRuntimeClose(fixture.db, fixture.clock.tick());
		prepareSessionRuntimeStartup(fixture.db, fixture.clock.tick());
		const recovered = recoverSessionStartup({ db: fixture.db, now: () => fixture.clock.tick() });
		expect(childRows(fixture.db)).toEqual([closedChild]);
		expect(one(fixture.db, "SELECT json_body FROM conversation_items WHERE item_id=?", closedChild.result_item_id!)).toEqual(result);
		expect(recovered.agentTurnIds).toEqual([]);
		expect(status(fixture.db, fixture.parentTurnId)).toBe("interrupted");
		expect(fixture.adapter.requests).toHaveLength(1);
		expect(fixture.db.sqlite.prepare("SELECT item_id FROM conversation_items WHERE conversation_id=? AND item_kind='assistant_output'").all(closedChild.conversation_id)).toEqual([]);
		assertIntegrity(fixture.db);
	});

	it("AGENT-003 K interrupt propagates an unknown active child boundary to its parent", async () => {
		const fixture = await setup("interrupt", "hold");
		await dispatchSpawn(fixture, {
			modelCallId: "model_interrupt",
			prompt: "INTERRUPT",
		});
		const drain =
			fixture.services.agentRuntime.drainParentDependencies(
				fixture.parentTurnId,
			);
		await fixture.adapter.observed.promise;
		const recovered = recoverSessionStartup({
			db: fixture.db,
			now: () => fixture.clock.tick(),
		});
		fixture.adapter.release.resolve();
		await drain.catch(() => undefined);
		expect(recovered.interruptedTurnIds).toEqual(
			expect.arrayContaining([
				fixture.parentTurnId,
				childRows(fixture.db)[0]!.child_turn_id,
			]),
		);
		expect(childRows(fixture.db)[0]).toMatchObject({
			child_status: "interrupted",
			tool_status: "crashed",
			tool_outcome: "unknown",
		});
	});

	it("AGENT-003 K restart reconstructs queued admission and resolves the current Teammate", async () => {
		const fixture = await setup("restart");
		await dispatchSpawn(fixture, {
			modelCallId: "model_restart",
			prompt: "RESTART",
		});
		const queued = childRows(fixture.db)[0]!;
		expect(queued.child_status).toBe("queued");
		await fixture.services.agentRuntime.stop();
		fixture.registry.current = teammateDefinition(
			"reviewer",
			"TEAMMATE-RESTART-V2",
			"teammate-model-restart-v2",
		);
		const recovered = recoverSessionStartup({
			db: fixture.db,
			now: () => fixture.clock.tick(),
		});
		expect(recovered.agentTurnIds).toContain(queued.child_turn_id);
		const adapter = new TeammateRoundAdapter("success", "restart-new-runtime");
		const services = createAINodeExecutionServices({
			db: fixture.db,
			ids: createDeterministicIdSource("second-run-restart-new"),
			now: () => fixture.clock.tick(),
			model: { provider_id: adapter.id, model_id: "host-model" },
			adapter,
			captainEffectivePolicy: createCaptainEffectivePolicy(),
			teammateRegistry: fixture.registry as unknown as TeammateRegistry,
		});
		expect(
			await services.agentRuntime.drainTurn(queued.child_turn_id),
		).toEqual(
			expect.objectContaining({
				turnId: queued.child_turn_id,
				status: "completed",
			}),
		);
		expect(adapter.requests[0]?.model.model_id).toBe(
			"teammate-model-restart-v2",
		);
	});

	it("AGENT-003 K accepted handoff is one normalized Tool-result followup", async () => {
		const fixture = await setup("accepted_handoff");
		const child = await completeFirstRound(fixture, "ACCEPTED-HANDOFF");
		restartParent(fixture);
		const followups = readToolResultFollowups(
			fixture.db,
			fixture.parentTurnId,
		);
		expect(followups).toHaveLength(1);
		expect(followups[0]?.snapshot).toMatchObject({
			toolId: "tool:agent.spawn",
			ok: true,
			structured: {
				kind: "agent.result",
				child_actor_id: child.actor_id,
				child_turn_id: child.child_turn_id,
			},
		});
		expect(
			one<{ total: number }>(
				fixture.db,
				"SELECT COUNT(*) AS total FROM conversation_items WHERE item_kind='result_handoff'",
			).total,
		).toBe(0);
	});

	it("AGENT-003 K rejected duplicate handoff is fenced without another Item", async () => {
		const fixture = await setup("rejected_handoff");
		const child = await completeFirstRound(fixture, "REJECTED-HANDOFF");
		const before = one<{ total: number }>(
			fixture.db,
			"SELECT COUNT(*) AS total FROM conversation_items",
		).total;
		expect(() =>
			completeAgentChildRound(fixture.db, {
				agent_spawn_id: child.agent_spawn_id,
				child_turn_id: child.child_turn_id,
				result: { kind: "agent.result", text: "duplicate" } as JsonValue,
				terminal_at: fixture.clock.tick(),
			}),
		).toThrow(/agent_round_fenced/);
		expect(
			one<{ total: number }>(
				fixture.db,
				"SELECT COUNT(*) AS total FROM conversation_items",
			).total,
		).toBe(before);
		assertIntegrity(fixture.db);
	});
});
