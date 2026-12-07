import { describe, expect, it } from "vitest";

import { ensureCaptainSessionFacts } from "../../../server";
import {
	closeSessionDb,
	openSessionDb,
	listToolInvocationsSync,
	type SessionDbHandle,
} from "../../../storage";
import { createDeterministicClock } from "../../support";
import { persistCompiledGraph } from "../../support/harnesses/flowHarness";
import {
	ALPHA_TEAMMATE_ID,
	BETA_TEAMMATE_ID,
	beginFlow,
	buildGraph,
	CausalAgentAdapter,
	teammateResolverForRuntime,
	childRoleFromRequest,
	createTeammate,
	createResourceFixture,
	createRuntime,
	EXISTING_TEAMMATE_ID,
	finishBackgroundAndParent,
	MAIN_GRAPH_VERSION_ID,
	MARKERS,
	PARALLEL_PARENT_TEAMMATE_ID,
	PARALLEL_SESSION_ID,
	PREP_GRAPH_VERSION_ID,
	prepareResourceFixture,
	releaseSet,
	removeResourceFixture,
	requiredDeferred,
	resolveReleaseSet,
	RESULTS,
	type RuntimeBundle,
	SAME_TEAMMATE_ID,
	SAME_GRAPH_VERSION_ID,
	SAME_PARENT_TEAMMATE_ID,
	SAME_SESSION_ID,
	startFlow,
	stopRuntime,
	throwCombined,
	toError,
	updateTeammate,
	withDeadline,
} from "../../support/harnesses/comprehensive/teammateParallelAgentsHarness.support";
import { testTime } from "../../support/common/testTime";

type FreshSpawn = {
	agent_spawn_id: string;
	child_turn_id: string;
	child_actor_id: string;
	child_conversation_id: string;
	child_status: string;
	execution_teammate_id: string | null;
	ready_event_seq: number;
	parent_turn_id: string;
	parent_actor_id: string;
	parent_conversation_id: string;
	flow_run_id: string;
	source_model_call_id: string;
	tool_status: string;
	tool_outcome: string | null;
};

function freshSpawns(db: SessionDbHandle, flowRunId: string): FreshSpawn[] {
	return db.sqlite
		.prepare(`
			SELECT spawn.agent_spawn_id, spawn.child_turn_id,
			       child.actor_id AS child_actor_id,
			       child.conversation_id AS child_conversation_id,
			       child.status AS child_status,
			       child.execution_teammate_id, child.ready_event_seq,
			       parent.turn_id AS parent_turn_id,
			       parent.actor_id AS parent_actor_id,
			       parent.conversation_id AS parent_conversation_id,
			       parent_node.flow_run_id, tool.source_model_call_id,
			       operation.operation_status AS tool_status,
			       operation.outcome AS tool_outcome
			FROM agent_spawns spawn
			JOIN turns child ON child.turn_id=spawn.child_turn_id
			JOIN tool_invocations tool
			  ON tool.tool_invocation_id=spawn.agent_spawn_id
			JOIN operations operation
			  ON operation.operation_id=spawn.agent_spawn_id
			JOIN model_calls source_call
			  ON source_call.model_call_id=tool.source_model_call_id
			JOIN turns parent ON parent.turn_id=source_call.turn_id
			JOIN node_runs parent_node ON parent_node.node_run_id=parent.node_run_id
			WHERE parent_node.flow_run_id=?
			ORDER BY child.ready_event_seq, child.turn_id
		`)
		.all(flowRunId) as FreshSpawn[];
}

function flowRunStatus(db: SessionDbHandle, flowRunId: string): string {
	const row = db.sqlite
		.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?")
		.get(flowRunId) as { status: string } | undefined;
	if (!row) throw new Error(`Missing FlowRun ${flowRunId}`);
	return row.status;
}

function modelIdsForTurn(db: SessionDbHandle, turnId: string): string[] {
	return (
		db.sqlite
			.prepare(
				"SELECT model_id FROM model_calls WHERE turn_id=? ORDER BY call_ordinal",
			)
			.all(turnId) as Array<{ model_id: string }>
	).map((row) => row.model_id);
}

async function assertChildToolChains(db: SessionDbHandle, adapter: CausalAgentAdapter, roles: Parameters<CausalAgentAdapter["child"]>[0][]): Promise<void> {
	const invocations = await listToolInvocationsSync(db);
	for (const role of roles) {
		const child = adapter.child(role);
		expect(child.modelCallIds).toHaveLength(2);
		const owned = invocations.filter((row) => row.turn_id === child.turnId);
		expect(owned).toHaveLength(1);
		expect(owned[0]).toMatchObject({
			tool_id: "tool:introspection.query",
			actor_id: child.actorId,
			conversation_id: child.conversationId,
			source_model_call_id: child.modelCallIds[0],
			source_model_tool_call_id: child.introspectionCall!.tool_call_id,
			input_json: child.introspectionCall!.arguments_json,
			operation_status: "finished", outcome: "success",
		});
		const followup = child.secondRequest!.input.filter(
			(item) => item.tool_result?.toolCallId === child.introspectionCall?.tool_call_id,
		);
		expect(followup).toHaveLength(1);
		expect(owned[0]!.result_json).toMatchObject({
			ok: true, structured: followup[0]!.tool_result!.structured,
		});
		for (const otherRole of roles) {
			const other = adapter.child(otherRole);
			if (other.conversationId !== child.conversationId) {
				expect(JSON.stringify(followup)).not.toContain(other.conversationId);
				expect(JSON.stringify(followup)).not.toContain(other.actorId);
			}
		}
	}
}

function count(db: SessionDbHandle, sql: string, ...params: string[]): number {
	const row = db.sqlite.prepare(sql).get(...params) as
		| { total: number }
		| undefined;
	if (!row) throw new Error(`Missing count row for ${sql}`);
	return row.total;
}

function assertDatabaseValidity(db: SessionDbHandle): void {
	expect({
		integrity: db.sqlite.prepare("PRAGMA integrity_check").get(),
		foreignKeyViolations: db.sqlite.prepare("PRAGMA foreign_key_check").all(),
	}).toEqual({
		integrity: { integrity_check: "ok" },
		foreignKeyViolations: [],
	});
}

async function waitForChildStatus(
	db: SessionDbHandle,
	turnId: string,
	status: string,
): Promise<void> {
	await withDeadline(
		(async () => {
			for (;;) {
				const row = db.sqlite
					.prepare("SELECT status FROM turns WHERE turn_id=?")
					.get(turnId) as { status: string } | undefined;
				if (row?.status === status) return;
				await new Promise((resolve) => setTimeout(resolve, 2));
			}
		})(),
		`${turnId}=${status}`,
	);
}

async function cleanup(input: {
	fixture: ReturnType<typeof createResourceFixture>;
	db?: SessionDbHandle;
	runtime?: RuntimeBundle;
}): Promise<void> {
	if (input.runtime) await stopRuntime(input.runtime);
	if (input.db) await closeSessionDb(input.db);
	removeResourceFixture(input.fixture);
}

describe("COMP-AGENT-001 Teammate-backed normalized Agent runtime", () => {
	it("physically reopens, overlaps three Teammate children, and completes them in reverse order with the current definition", async () => {
		const fixture = createResourceFixture("parallel");
		let db: SessionDbHandle | undefined;
		let runtime: RuntimeBundle | undefined;
		let bodyError: Error | undefined;
		let cleanupError: Error | undefined;
		const releases = releaseSet(["existing", "alpha", "beta"]);

		try {
			prepareResourceFixture(fixture);
			const clock = createDeterministicClock({
				now: "2026-07-21T02:00:00.000Z",
				step_ms: 1,
			});
			db = (
				await openSessionDb({
					session_id: PARALLEL_SESSION_ID,
					project_root: fixture.owned.workspace,
					state_dir: fixture.owned.session,
				})
			).db;
			await ensureCaptainSessionFacts(db, "COMP-AGENT parallel", () =>
				clock.tick(),
			);
			const prepAdapter = new CausalAgentAdapter({
				sessionId: PARALLEL_SESSION_ID,
				graphVersionIds: [PREP_GRAPH_VERSION_ID],
			});
			runtime = createRuntime({
				sessionId: PARALLEL_SESSION_ID,
				projectRoot: fixture.owned.workspace,
				db,
				clock,
				adapter: prepAdapter,
				identity: "prep",
			});
			const parent = await createTeammate(runtime, {
				id: PARALLEL_PARENT_TEAMMATE_ID,
				name: "Parallel parent",
				prompt: "Coordinate the parallel Teammate children.",
				model: "host-parallel",
				allowNestedSpawn: true,
			});
			const existingR1 = await createTeammate(runtime, {
				id: EXISTING_TEAMMATE_ID,
				name: "Durable Existing R1",
				prompt: "EXISTING_TEAMMATE_REVISION_ONE",
				model: "teammate-existing-r1",
			});
			await persistCompiledGraph(
				db,
				PREP_GRAPH_VERSION_ID,
				buildGraph(
					`Prepare the durable existing Teammate Agent; existing_teammate=${existingR1.id}`,
					parent.id,
					[existingR1.id],
				),
				{ teammateResolver: teammateResolverForRuntime(runtime) },
			);
			const prepFlowRunId = await startFlow(runtime, {
				graphVersionId: PREP_GRAPH_VERSION_ID,
				commandId: "client_command_comp_agent_prep",
				turnId: "turn_comp_agent_prep_captain",
			});
			await finishBackgroundAndParent(runtime, prepFlowRunId);
			expect(flowRunStatus(db, prepFlowRunId)).toBe("succeeded");
			expect(prepAdapter.requests.map((entry) => entry.phase)).toEqual([
				"prep_parent_spawn",
				"prep_inspect",
				"prep_finish",
				"prep_parent_resume",
			]);
			const prepSpawns = freshSpawns(db, prepFlowRunId);
			expect(prepSpawns).toHaveLength(1);
			const prepared = prepSpawns[0]!;
			expect(prepared).toMatchObject({
				child_status: "completed",
				execution_teammate_id: EXISTING_TEAMMATE_ID,
				tool_status: "finished",
				tool_outcome: "success",
			});
			expect(modelIdsForTurn(db, prepared.child_turn_id)).toEqual([
				"teammate-existing-r1",
				"teammate-existing-r1",
			]);
			await assertChildToolChains(db, prepAdapter, ["prep"]);
			const immutablePrep = structuredClone(prepared);

			const existingR2 = await updateTeammate(runtime, {
				id: EXISTING_TEAMMATE_ID,
				name: "Durable Existing R2",
				prompt: "EXISTING_TEAMMATE_REVISION_TWO",
				model: "teammate-existing-r2",
			});
			expect(existingR2.definitionHash).not.toBe(existingR1.definitionHash);
			const alpha = await createTeammate(runtime, {
				id: ALPHA_TEAMMATE_ID,
				name: "Parallel Alpha",
				prompt: "ALPHA_TEAMMATE_ONLY_SENTINEL",
				model: "teammate-alpha",
			});
			const beta = await createTeammate(runtime, {
				id: BETA_TEAMMATE_ID,
				name: "Parallel Beta",
				prompt: "BETA_TEAMMATE_ONLY_SENTINEL",
				model: "teammate-beta",
			});
			expect(freshSpawns(db, prepFlowRunId)[0]).toEqual(immutablePrep);
			expect(modelIdsForTurn(db, prepared.child_turn_id)).toEqual([
				"teammate-existing-r1",
				"teammate-existing-r1",
			]);
			await persistCompiledGraph(
				db,
				MAIN_GRAPH_VERSION_ID,
				buildGraph(
					`Spawn three distinct Teammate child Actors under the current parent; existing_teammate=${existingR2.id}; alpha_teammate=${alpha.id}; beta_teammate=${beta.id}`,
					parent.id,
					[existingR2.id, alpha.id, beta.id],
				),
				{ teammateResolver: teammateResolverForRuntime(runtime) },
			);
			await stopRuntime(runtime);
			runtime = undefined;
			await closeSessionDb(db);
			db = undefined;

			db = (
				await openSessionDb({
					session_id: PARALLEL_SESSION_ID,
					project_root: fixture.owned.workspace,
					state_dir: fixture.owned.session,
				})
			).db;
			const mainAdapter = new CausalAgentAdapter({
				sessionId: PARALLEL_SESSION_ID,
				graphVersionIds: [MAIN_GRAPH_VERSION_ID],
				releases,
				priorChildren: [prepAdapter.child("prep")],
			});
			runtime = createRuntime({
				sessionId: PARALLEL_SESSION_ID,
				projectRoot: fixture.owned.workspace,
				db,
				clock,
				adapter: mainAdapter,
				identity: "reopened",
			});
			const mainFlow = await beginFlow(runtime, {
				graphVersionId: MAIN_GRAPH_VERSION_ID,
				commandId: "client_command_comp_agent_main",
				turnId: "turn_comp_agent_main_captain",
			});
			const mainFlowRunId = mainFlow.flowRunId;
			await withDeadline(
				Promise.all(
					(["existing", "alpha", "beta"] as const).map(
						(role) => requiredDeferred(releases.observed, role).promise,
					),
				),
				"three live Teammate children",
			);
			const overlapping = freshSpawns(db, mainFlowRunId);
			const existingRequest = mainAdapter.requests.find(
				(entry) => entry.phase === "existing_inspect",
			)!.request;
			const earlierTeammate = existingRequest.input.filter(
				(item) => item.provenance?.component === "messages" &&
					item.role_hint === "user" && item.text.includes(MARKERS.prep),
			);
			expect(earlierTeammate).toHaveLength(1);
			expect(earlierTeammate[0]!.text).toContain(MARKERS.prep);
			const priorChildren: Parameters<typeof childRoleFromRequest>[1] =
				new Map([["prep", prepAdapter.child("prep")]]);
			expect(childRoleFromRequest(existingRequest, priorChildren)).toBe("existing");
			expect(existingRequest.input.some((item) => item.text === RESULTS.prep)).toBe(true);
			const wrongTeammateHistory = structuredClone(existingRequest);
			wrongTeammateHistory.input.find(
				(item) => item.provenance?.ref === earlierTeammate[0]!.provenance?.ref,
			)!.provenance!.ref = "item_not_in_prior_teammate_turn";
			expect(() => childRoleFromRequest(wrongTeammateHistory, priorChildren)).toThrow(
				/Sibling child marker prep/,
			);
			expect(overlapping).toHaveLength(3);
			expect(overlapping.map((row) => row.child_status)).toEqual([
				"running",
				"running",
				"running",
			]);
			expect(new Set(overlapping.map((row) => row.child_actor_id)).size).toBe(3);
			expect(flowRunStatus(db, mainFlowRunId)).toBe("waiting_agent");

			for (const role of ["beta", "alpha", "existing"] as const) {
				requiredDeferred(releases.release, role).resolve(undefined);
				await waitForChildStatus(
					db,
					mainAdapter.child(role).turnId,
					"completed",
				);
				if (role !== "existing") {
					expect(flowRunStatus(db, mainFlowRunId)).toBe("waiting_agent");
				}
			}
			await withDeadline(mainFlow.drain, "parallel parent terminal drain");
			const terminal = freshSpawns(db, mainFlowRunId);
			expect(mainAdapter.child("existing").actorId).toBe(prepared.child_actor_id);
			expect(mainAdapter.child("existing").conversationId).toBe(prepared.child_conversation_id);
			expect(mainAdapter.child("existing").turnId).not.toBe(prepared.child_turn_id);
			expect(terminal[0]?.parent_actor_id).toBe(prepared.parent_actor_id);
			expect(terminal[0]?.parent_conversation_id).toBe(prepared.parent_conversation_id);
			expect(terminal[0]?.parent_turn_id).not.toBe(prepared.parent_turn_id);
			expect(freshSpawns(db, prepFlowRunId)[0]).toEqual(immutablePrep);
			expect(new Set(terminal.map((row) => row.child_actor_id))).toEqual(new Set([
				mainAdapter.child("existing").actorId,
				mainAdapter.child("alpha").actorId,
				mainAdapter.child("beta").actorId,
			]));
			for (const teammateId of [EXISTING_TEAMMATE_ID, ALPHA_TEAMMATE_ID, BETA_TEAMMATE_ID, PARALLEL_PARENT_TEAMMATE_ID]) {
				expect(count(db, `SELECT COUNT(*) AS total FROM actors actor JOIN conversations conversation
					ON conversation.owner_actor_id=actor.actor_id WHERE actor.teammate_id=? AND conversation.closed_at IS NULL`, teammateId)).toBe(1);
			}
			expect(terminal.map((row) => row.child_status)).toEqual([
				"completed",
				"completed",
				"completed",
			]);
			expect(terminal.map((row) => row.tool_outcome)).toEqual([
				"success",
				"success",
				"success",
			]);
			expect(modelIdsForTurn(db, mainAdapter.child("existing").turnId)).toEqual([
				"teammate-existing-r2",
				"teammate-existing-r2",
			]);
			await assertChildToolChains(db, mainAdapter, ["existing", "alpha", "beta"]);
			mainAdapter.assertFailClosedChildClassifier();
			expect(flowRunStatus(db, mainFlowRunId)).toBe("succeeded");
			expect(
				count(
					db,
					"SELECT COUNT(*) AS total FROM turns WHERE execution_teammate_id IS NOT NULL AND status IN ('running','pausing')",
				),
			).toBe(0);
			assertDatabaseValidity(db);
		} catch (error) {
			bodyError = new Error(
				`${toError(error).message}; actual ModelCall failures: ${JSON.stringify(
					db?.sqlite.prepare("SELECT model_call_id, error_json FROM model_calls WHERE error_json IS NOT NULL").all(),
				)}`,
				{ cause: error },
			);
		} finally {
			resolveReleaseSet(releases);
			try {
				await cleanup({
					fixture,
					db,
					runtime,
				});
			} catch (error) {
				cleanupError = toError(error);
			}
		}
		throwCombined(bodyError, cleanupError);
	}, testTime(60_000));

	it("appends sequential parent rounds to one same-Teammate Conversation and preserves prior native history", async () => {
		const fixture = createResourceFixture("same-teammate");
		let db: SessionDbHandle | undefined;
		let runtime: RuntimeBundle | undefined;
		let bodyError: Error | undefined;
		let cleanupError: Error | undefined;
		const releases = releaseSet(["sameA", "sameB"]);

		try {
			prepareResourceFixture(fixture);
			const clock = createDeterministicClock({
				now: "2026-07-21T03:00:00.000Z",
				step_ms: 1,
			});
			db = (
				await openSessionDb({
					session_id: SAME_SESSION_ID,
					project_root: fixture.owned.workspace,
					state_dir: fixture.owned.session,
				})
			).db;
			await ensureCaptainSessionFacts(db, "COMP-AGENT same Teammate", () =>
				clock.tick(),
			);
			const adapter = new CausalAgentAdapter({
				sessionId: SAME_SESSION_ID,
				graphVersionIds: [SAME_GRAPH_VERSION_ID],
				releases,
			});
			runtime = createRuntime({
				sessionId: SAME_SESSION_ID,
				projectRoot: fixture.owned.workspace,
				db,
				clock,
				adapter,
				identity: "same",
			});
			const parent = await createTeammate(runtime, {
				id: SAME_PARENT_TEAMMATE_ID,
				name: "Same-Teammate parent",
				prompt: "Coordinate one Teammate in sequential rounds.",
				model: "host-parallel",
				allowNestedSpawn: true,
			});
			const teammate = await createTeammate(runtime, {
				id: SAME_TEAMMATE_ID,
				name: "Serialized Teammate",
				prompt: "SAME_TEAMMATE_SHARED_CONVERSATION",
				model: "teammate-same",
			});
			await persistCompiledGraph(
				db,
				SAME_GRAPH_VERSION_ID,
				buildGraph(
					`Spawn one Teammate in two sequential parent ModelCalls; same_teammate=${teammate.id}; first_marker=${MARKERS.sameA}; second_marker=${MARKERS.sameB}`,
					parent.id,
					[teammate.id],
				),
				{ teammateResolver: teammateResolverForRuntime(runtime) },
			);
			const started = await beginFlow(runtime, {
				graphVersionId: SAME_GRAPH_VERSION_ID,
				commandId: "client_command_comp_agent_same",
				turnId: "turn_comp_agent_same_captain",
			});
			const flowRunId = started.flowRunId;
			await withDeadline(
				requiredDeferred(releases.observed, "sameA").promise,
				"first same-Teammate round",
			);
			const firstLive = freshSpawns(db, flowRunId);
			expect(firstLive).toHaveLength(1);
			expect(firstLive[0]).toMatchObject({
				child_status: "running",
				execution_teammate_id: SAME_TEAMMATE_ID,
				tool_status: "running",
			});
			expect(
				count(
					db,
					"SELECT COUNT(*) AS total FROM turns WHERE actor_id=?",
					firstLive[0]!.child_actor_id,
				),
			).toBe(1);

			requiredDeferred(releases.release, "sameA").resolve(undefined);
			await withDeadline(
				requiredDeferred(releases.observed, "sameB").promise,
				"second same-Teammate round",
			);
			const secondLive = freshSpawns(db, flowRunId);
			expect(secondLive).toHaveLength(2);
			expect(secondLive[0]).toMatchObject({
				child_status: "completed",
				tool_status: "finished",
				tool_outcome: "success",
			});
			expect(secondLive[1]).toMatchObject({
				child_status: "running",
				tool_status: "running",
			});
			expect(secondLive[1]!.child_actor_id).toBe(
				secondLive[0]!.child_actor_id,
			);
			expect(secondLive[1]!.child_conversation_id).toBe(
				secondLive[0]!.child_conversation_id,
			);
			expect(secondLive[1]!.child_turn_id).not.toBe(
				secondLive[0]!.child_turn_id,
			);
			expect(secondLive[1]!.ready_event_seq).toBeGreaterThan(
				secondLive[0]!.ready_event_seq,
			);
			expect(
				count(
					db,
					"SELECT COUNT(*) AS total FROM turns WHERE execution_teammate_id=? AND status IN ('running','pausing')",
					SAME_TEAMMATE_ID,
				),
			).toBe(1);

			requiredDeferred(releases.release, "sameB").resolve(undefined);
			await withDeadline(started.drain, "same-Teammate parent terminal drain");
			const terminal = freshSpawns(db, flowRunId);
			expect(terminal.map((row) => row.child_status)).toEqual([
				"completed",
				"completed",
			]);
			expect(terminal.map((row) => row.tool_outcome)).toEqual([
				"success",
				"success",
			]);
			expect(adapter.requests.map((entry) => entry.phase)).toEqual([
				"same_parent_spawn",
				"sameA_inspect",
				"sameA_finish",
				"same_parent_second_spawn",
				"sameB_inspect",
				"sameB_finish",
				"same_parent_resume",
			]);
			await assertChildToolChains(db, adapter, ["sameA", "sameB"]);
			adapter.assertFailClosedChildClassifier();
			const secondRequest = adapter.requests.find((entry) => entry.phase === "sameB_inspect")!.request;
			expect(secondRequest.input.filter((item) => item.text === RESULTS.sameA)).toHaveLength(1);
			expect(flowRunStatus(db, flowRunId)).toBe("succeeded");
			assertDatabaseValidity(db);
		} catch (error) {
			bodyError = toError(error);
		} finally {
			resolveReleaseSet(releases);
			try {
				await cleanup({
					fixture,
					db,
					runtime,
				});
			} catch (error) {
				cleanupError = toError(error);
			}
		}
		throwCombined(bodyError, cleanupError);
	}, testTime(60_000));
});
