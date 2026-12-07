import { describe, expect, it } from "vitest";
import {
	type AppServerContext,
	createTeammateCommand,
	getTeammateDetailRoute,
	getTeammateListRoute,
	listTeammates,
	readTeammate,
	readElementPage,
} from "../../../../../server";
import {
	readTeammateSessionSummary,
} from "../../../../../server/settings/teammateSessionSummary";
import { buildAINodeRuntimeByNodeRunId } from "../../../../../server/flowRuns/flowRunAINodeRuntime";
import {
	nodeRunAINodeInteractionDTO,
	nodeRunSummaryDTO,
} from "../../../../../server/flowRuns/flowRunPageDtos";
import { graphVisualizerNodeRunInput } from "../../../../../server/flowRuns/graphAndRunPages";
import type { GraphDefinition } from "../../../../../graph";
import {
	applyQueuedCommand,
	type ConversationTurnStatus,
	completeModelCall,
	completeAINodeTurn,
	createActorConversation,
	createAINodeTurn,
	createFlowRun,
	createGraphWithSnapshot,
	createNodeRun,
	listActors,
	type NodeRunRow,
	publishNodeResult,
	type SessionDbHandle,
	spawnAgentChild,
	markFlowRunRunning,
	startInputRequest,
	startModelCall,
	startNodeRun,
	startToolInvocation,
	startTurn,
	submitCommand,
	terminalizeTurn,
	transitionActorLifecycle,
} from "../../../../../storage";
import { terminalizeFlowRun } from "../../../../support/fixtures/storage/flowRunTerminalFixture";
import {
	appendAcceptedItemInTx,
} from "../../../../../storage/conversations/conversationItemWriter";
import {
	createTurnInTx,
} from "../../../../../storage/conversations/turnWriter";
import { pauseTurnAtSafeBoundaryInTx } from "../../../../../storage/sessions/executionDependencyFactOwner";
import { createGraphFixtureBuilder, graphSnapshotDocument } from "../../../../support";
import {
	createInMemoryTeammateRegistry,
	fakeTeammateDefinition,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const NONTERMINAL = [
	"queued",
	"running",
	"pausing",
	"waiting_input",
	"waiting_agent",
	"waiting_tool",
	"paused",
] as const;
const TERMINAL = ["completed", "failed", "cancelled", "interrupted"] as const;

describe("Fresh Teammate/AINode runtime reads", () => {
	it.each(NONTERMINAL)(
		"treats normalized %s Teammate Turn participation as active",
		async (status) => {
			const db = await openTempSessionDb();
			await createTeammateStatusFixture(db, status, status);
			const summary = await readTeammateSessionSummary(db, "developer");
			expect(summary).toMatchObject({
				runtime_actor: {
					actor_id: `actor_${status}`,
					primary_conversation_id: `conversation_${status}`,
					active_turn_id: `turn_${status}`,
				},
				participation: {
					actor_count: 1,
					conversation_count: 1,
					turn_count: 1,
					active_turn_count: 1,
					last_turn: { turn_id: `turn_${status}`, status },
				},
			});
		},
	);

	it.each(TERMINAL)(
		"treats normalized %s Teammate Turn participation as terminal",
		async (status) => {
			const db = await openTempSessionDb();
			await createTeammateStatusFixture(db, status, status);
			const summary = await readTeammateSessionSummary(db, "developer");
			expect(summary).toMatchObject({
				runtime_actor: {
					actor_id: `actor_${status}`,
					primary_conversation_id: `conversation_${status}`,
				},
				participation: {
					actor_count: 1,
					turn_count: 1,
					active_turn_count: 0,
					last_turn: { turn_id: `turn_${status}`, status },
				},
			});
			expect(summary.runtime_actor).not.toHaveProperty("active_turn_id");
		},
	);

	it("keeps one Teammate Actor and Conversation through sequential Turns and physical reopen", async () => {
		let db = await openTempSessionDb();
		await createTeammateStatusFixture(db, "completed", "older", { createdAt: at(1) });
		await createTeammateStatusFixture(db, "waiting_tool", "current", { createdAt: at(20) });
		await createTeammateStatusFixture(db, "running", "other", { teammateId: "reviewer", createdAt: at(40) });
		const before = await readTeammateSessionSummary(db, "developer");
		expect(before).toMatchObject({ runtime_actor: { actor_id: "actor_older", primary_conversation_id: "conversation_older", active_turn_id: "turn_current" },
			participation: { actor_count: 1, conversation_count: 1, open_conversation_count: 1, turn_count: 2, active_turn_count: 1,
				last_turn: { turn_id: "turn_current", conversation_id: "conversation_older", status: "waiting_tool" } } });
		expect(await listActors(db, { teammate_id: "developer" })).toHaveLength(1);
		expect(await readTeammateSessionSummary(db, "reviewer")).toMatchObject({ participation: { actor_count: 1, turn_count: 1, active_turn_count: 1 } });
		db = await reopenTempSessionDb(db);
		expect(await readTeammateSessionSummary(db, "developer")).toEqual(before);
		const isolated = await openTempSessionDb();
		expect(await readTeammateSessionSummary(isolated, "developer")).toEqual({ participation: { actor_count: 0, conversation_count: 0, open_conversation_count: 0, turn_count: 0, active_turn_count: 0 } });
	});

	it("keeps the Teammate Conversation open after its latest Turn completes", async () => {
		const db = await openTempSessionDb();
		await createTeammateStatusFixture(db, "completed", "reused", { createdAt: at(1) });
		await createTeammateStatusFixture(db, "completed", "followup", { createdAt: at(20) });
		const summary = await readTeammateSessionSummary(db, "developer");
		expect(summary).toMatchObject({ runtime_actor: { actor_id: "actor_reused", primary_conversation_id: "conversation_reused", lifecycle: "active" },
			participation: { actor_count: 1, conversation_count: 1, open_conversation_count: 1, turn_count: 2, active_turn_count: 0, last_turn: { turn_id: "turn_followup" } } });
		expect(summary.runtime_actor).not.toHaveProperty("active_turn_id");
	});

	it("queues later Teammate Turns without admitting a second active Turn", async () => {
		const db = await openTempSessionDb();
		await createTeammateStatusFixture(db, "waiting_tool", "active", { createdAt: at(1) });
		await createTeammateStatusFixture(db, "queued", "later", { createdAt: at(20) });
		expect(() => startTurn(db, "turn_later", at(24))).toThrow();
		expect(db.sqlite.prepare("SELECT status FROM turns WHERE turn_id='turn_later'").get()).toEqual({ status: "queued" });
		expect(await readTeammateSessionSummary(db, "developer")).toMatchObject({ runtime_actor: { actor_id: "actor_active", primary_conversation_id: "conversation_active" }, participation: { actor_count: 1, conversation_count: 1, turn_count: 2 } });
	});

	it("selects the only Teammate owner before its first Turn", async () => {
		const db = await openTempSessionDb();
		createActorConversation(db, { actor_id: "owner", actor_kind: "teammate", teammate_id: "developer", conversation_id: "conversation_owner", created_at: at(1) });
		expect(await readTeammateSessionSummary(db, "developer")).toMatchObject({ runtime_actor: { actor_id: "owner", primary_conversation_id: "conversation_owner" }, participation: { actor_count: 1, conversation_count: 1, turn_count: 0, active_turn_count: 0 } });
	});

	it("serves Teammate detail/route/Element with truthful no-mailbox Fresh facts", async () => {
		const db = await openTempSessionDb();
		await createTeammateStatusFixture(db, "waiting_input", "detail", {
			createdAt: at(60),
		});
		const fake = createInMemoryTeammateRegistry([
			fakeTeammateDefinition(db.session.project_root, {
				id: "developer",
				name: "Developer",
				description: "Use for implementation.",
				prompt: "Write production code.",
			}),
		]);
		const context = {
			sessionId: db.session.session_id,
			db,
			projectRoot: db.session.project_root,
			teammateRegistry: fake.registry,
		} as AppServerContext;

		await expect(listTeammates(context)).resolves.toMatchObject({
			status: "ok",
			teammates: [{ teammate_id: "developer", name: "Developer" }],
		});
		await expect(
			getTeammateListRoute(context, { sessionId: db.session.session_id }),
		).resolves.toMatchObject({
			http_status: 200,
			body: {
				status: "ok",
				teammates: [{ teammate_id: "developer", name: "Developer" }],
			},
		});
		await expect(
			createTeammateCommand(context, {
				clientCommandId: "teammate_create_reviewer",
				id: "reviewer",
				name: "Reviewer",
				description: "Use for review.",
				prompt: "Review production code.",
			}),
		).resolves.toMatchObject({
			status: "completed",
			command_type: "teammate.create",
			result_ref: {
				kind: "teammate",
				teammate_id: "reviewer",
			},
		});
		await expect(
			readTeammate(context, { teammateId: "reviewer" }),
		).resolves.toMatchObject({
			status: "ok",
			teammate: {
				teammate_id: "reviewer",
				participation: {
					actor_count: 0,
					conversation_count: 0,
					turn_count: 0,
				},
			},
		});
		await expect(listTeammates(context)).resolves.toMatchObject({
			teammates: [{ teammate_id: "developer" }, { teammate_id: "reviewer" }],
		});

		const detail = await readTeammate(context, { teammateId: "developer" });
		expect(detail).toMatchObject({
			status: "ok",
			teammate: {
				teammate_id: "developer",
				runtime_actor: {
					actor_id: "actor_detail",
					primary_conversation_id: "conversation_detail",
					active_turn_id: "turn_detail",
				},
				participation: { actor_count: 1, active_turn_count: 1 },
			},
		});
		if (detail.status !== "ok") throw new Error("Expected Teammate detail.");
		expect(detail.teammate).not.toHaveProperty("mailbox");
		const serialized = JSON.stringify(detail);
		for (const retired of [
			"target_context",
			"active_lease",
			"effective_policy",
			"last_event_seq",
			'"mailbox"',
		]) {
			expect(serialized).not.toContain(retired);
		}

		await expect(
			getTeammateDetailRoute(context, {
				sessionId: db.session.session_id,
				teammateId: "developer",
			}),
		).resolves.toMatchObject({
			http_status: 200,
			body: { status: "ok", teammate: { teammate_id: "developer" } },
		});
		await expect(
			readElementPage(context, "teammate:developer"),
		).resolves.toMatchObject({
			status: "ok",
			page_kind: "teammate",
			related_refs: expect.arrayContaining([
				{
					kind: "actor",
					session_id: db.session.session_id,
					actor_id: "actor_detail",
				},
				{
					kind: "conversation",
					session_id: db.session.session_id,
					conversation_id: "conversation_detail",
				},
				{
					kind: "conversation_turn",
					session_id: db.session.session_id,
					conversation_id: "conversation_detail",
					turn_id: "turn_detail",
				},
			]),
		});
	});

	it("resolves Teammate and default AINode runtime from Fresh Turn ownership", async () => {
		const teammate = await createAINodeFixture("teammate", "developer");
		const teammateRuntime = await buildAINodeRuntimeByNodeRunId(
			teammate.db,
			{
				graph: teammate.graph,
				nodeRuns: [teammate.nodeRun],
			},
		);
		expect(teammateRuntime.get(teammate.nodeRun.node_run_id)).toEqual({
			actor_id: "actor_ainode_teammate",
			conversation_id: "conversation_ainode_teammate",
			turn_id: "turn_ainode_teammate",
		});

		const defaultAi = await createAINodeFixture("default");
		const defaultRuntime = await buildAINodeRuntimeByNodeRunId(defaultAi.db, {
			graph: defaultAi.graph,
			nodeRuns: [defaultAi.nodeRun],
		});
		expect(defaultRuntime.get(defaultAi.nodeRun.node_run_id)).toEqual({
			conversation_id: "conversation_ainode_default",
			turn_id: "turn_ainode_default",
		});
		expect(
			JSON.stringify([...teammateRuntime, ...defaultRuntime]),
		).not.toContain("lease");
	});

	it("publishes AINode ownership only through the validated runtime and interaction fields", async () => {
		const fixture = await createAINodeFixture("dto_owner", "developer");
		const runtimeByNodeRunId = await buildAINodeRuntimeByNodeRunId(
			fixture.db,
			{ graph: fixture.graph, nodeRuns: [fixture.nodeRun] },
		);
		const poisonedGenericRow = {
			...fixture.nodeRun,
			status: "waiting_interaction",
			conversation_id: "conversation_generic_must_not_publish",
			turn_id: "turn_generic_must_not_publish",
		};
		const summary = nodeRunSummaryDTO(poisonedGenericRow, {
			executionState: "ran",
			aiNodeRuntimeByNodeRunId: runtimeByNodeRunId,
		});
		expect(summary).not.toHaveProperty("conversation_id");
		expect(summary).not.toHaveProperty("turn_id");
		expect(summary.ai_node_runtime).toEqual({
			actor_id: "actor_ainode_dto_owner",
			conversation_id: "conversation_ainode_dto_owner",
			turn_id: "turn_ainode_dto_owner",
		});
		expect(
			nodeRunAINodeInteractionDTO(poisonedGenericRow, {
				sessionId: fixture.db.session.session_id,
				queuedAINodeGuidanceCount: 0,
				runtime: summary.ai_node_runtime,
			}),
		).toMatchObject({
			conversation_id: "conversation_ainode_dto_owner",
			turn_id: "turn_ainode_dto_owner",
		});
		expect(
			graphVisualizerNodeRunInput(poisonedGenericRow, {
				kind: "ai_node",
				runtime: summary.ai_node_runtime,
			}),
		).toMatchObject({
			actor_id: "actor_ainode_dto_owner",
			conversation_id: "conversation_ainode_dto_owner",
			turn_id: "turn_ainode_dto_owner",
		});
		expect(
			graphVisualizerNodeRunInput(poisonedGenericRow, {
				kind: "ai_node",
			}),
		).toMatchObject({
			conversation_id: undefined,
			turn_id: undefined,
		});
	});

	it("enforces the Teammate/default graph-owner discriminator in both directions", async () => {
		const defaultWithTeammate = await createAINodeFixture(
			"default_with_teammate",
			undefined,
			"developer",
		);
		await expect(
			buildAINodeRuntimeByNodeRunId(defaultWithTeammate.db, {
				graph: defaultWithTeammate.graph,
				nodeRuns: [defaultWithTeammate.nodeRun],
			}),
		).rejects.toThrow("default_owner_mismatch");

		const teammateWithDefault = await createAINodeFixture(
			"teammate_with_default",
			"developer",
			null,
		);
		await expect(
			buildAINodeRuntimeByNodeRunId(teammateWithDefault.db, {
				graph: teammateWithDefault.graph,
				nodeRuns: [teammateWithDefault.nodeRun],
			}),
		).rejects.toThrow("teammate_owner_mismatch");

		const teammateWithOtherTeammate = await createAINodeFixture(
			"teammate_with_other",
			"developer",
			"reviewer",
		);
		await expect(
			buildAINodeRuntimeByNodeRunId(teammateWithOtherTeammate.db, {
				graph: teammateWithOtherTeammate.graph,
				nodeRuns: [teammateWithOtherTeammate.nodeRun],
			}),
		).rejects.toThrow("teammate_owner_mismatch");
	});

	it("uses only the immutable NodeRun tuple across ready-to-current status races", async () => {
		for (const target of ["running", "waiting_input", "succeeded"] as const) {
			const fixture = await createReadyAINodeFixture(`status_race_${target}`);
			const barrier = controlledBarrier();
			const read = (async () => {
				await barrier.wait();
				return buildAINodeRuntimeByNodeRunId(fixture.db, {
					graph: fixture.graph,
					nodeRuns: [fixture.nodeRun],
				});
			})();

			let expected = new Map();
			try {
				startNodeRun(fixture.db, fixture.nodeRun.node_run_id, at(310));
				if (target !== "running") {
					const turn = createAINodeTurn(fixture.db, {
						node_run_id: fixture.nodeRun.node_run_id,
						prompt: "Race ownership.",
						conversation_id: `conversation_status_race_${target}`,
						input_item_id: `item_status_race_${target}`,
						turn_id: `turn_status_race_${target}`,
						created_at: at(311),
					});
					expected = new Map([
						[
							fixture.nodeRun.node_run_id,
							{
								conversation_id: turn.conversation_id,
								turn_id: turn.turn_id,
							},
						],
					]);
					if (target === "waiting_input") {
						startInputRequest(fixture.db, {
							tool_invocation_id: `input_status_race_${target}`,
							direct: { turn_id: turn.turn_id, input: { prompt: "Continue?" } },
							created_at: at(313),
						});
					} else {
						terminalizeTurn(fixture.db, {
							turn_id: turn.turn_id,
							status: "completed",
							terminal_at: at(313),
						});
						publishNodeResult(fixture.db, {
							node_result_id: `result_status_race_${target}`,
							node_run_id: fixture.nodeRun.node_run_id,
							value: { kind: "json", value: { text: "Done" } },
							created_at: at(314),
						});
					}
				}
			} finally {
				barrier.release();
			}

			const persisted = fixture.db.sqlite
				.prepare("SELECT status FROM node_runs WHERE node_run_id=?")
				.get(fixture.nodeRun.node_run_id) as { status: string } | undefined;
			expect(persisted?.status).toBe(target);
			await expect(read).resolves.toEqual(expected);
		}
	});

	it.each([
		{ label: "default", teammateId: undefined },
		{ label: "Teammate", teammateId: "developer" },
	] as const)(
		"keeps the $label node Turn selected when later direct chat uses its Conversation",
		async ({ label, teammateId: teammateId }) => {
			let fixture = await createAINodeFixture(
				`multi_turn_${label.toLowerCase()}`,
				teammateId,
			);
			const firstTurnId = fixture.nodeRun.turn_id;
			const conversationId = fixture.nodeRun.conversation_id;
			if (!firstTurnId || !conversationId) {
				throw new Error("Initial AINode ownership fixture is incomplete.");
			}
			await expect(
				buildAINodeRuntimeByNodeRunId(fixture.db, {
					graph: fixture.graph,
					nodeRuns: [fixture.nodeRun],
				}),
			).resolves.toEqual(
				new Map([
					[
						fixture.nodeRun.node_run_id,
						{
							...(teammateId
								? {
										actor_id: `actor_ainode_multi_turn_${label.toLowerCase()}`,
									}
								: {}),
							conversation_id: conversationId,
							turn_id: firstTurnId,
						},
					],
				]),
			);
			if (teammateId) startTurn(fixture.db, firstTurnId, at(129));
			completeAINodeTurn(fixture.db, {
				turn_id: firstTurnId,
				node_run_id: fixture.nodeRun.node_run_id,
				result: { text: "Published node result before direct chat." },
				terminal_at: at(130),
			});
			const accepted = submitCommand(
				fixture.db,
				{
					client_command_id: `client_${label}_second`,
					command_type: "ainode.send_message",
					conversation_id: conversationId,
					input: { text: "Second normalized Turn." },
					server_ids: {
						command_id: `command_${label}_second`,
						input_item_id: `item_${label}_second`,
					},
					now: at(131),
				},
				{
					aiNodeAdmissionTarget: {
						flow_run_id: fixture.nodeRun.flow_run_id,
						node_run_id: fixture.nodeRun.node_run_id,
					},
				},
			);
			if (accepted.kind !== "accepted") {
				throw new Error(`AINode FIFO fixture was ${accepted.kind}.`);
			}
			const secondTurnId = `turn_${label}_second`;
			const barrier = controlledBarrier();
			const atomicRead = (async () => {
				await barrier.wait();
				return buildAINodeRuntimeByNodeRunId(fixture.db, {
					graph: fixture.graph,
					nodeRuns: [fixture.nodeRun],
				});
			})();
			let applied: ReturnType<typeof applyQueuedCommand>;
			try {
				applied = applyQueuedCommand(
					fixture.db,
					accepted.command.command_id,
					{ turn_id: secondTurnId },
					at(132),
				);
			} finally {
				barrier.release();
			}
			expect(applied).toMatchObject({
				status: "applied",
				applied_turn_id: secondTurnId,
			});

			expect(fixture.db.sqlite.prepare("SELECT node_run_id FROM turns WHERE turn_id=?").get(secondTurnId)).toEqual({ node_run_id: null });

			const pointerFree = {
				...fixture.nodeRun,
				conversation_id: undefined,
				turn_id: undefined,
			};
			const expected = new Map([
				[
					fixture.nodeRun.node_run_id,
					{
						...(teammateId
							? { actor_id: `actor_ainode_multi_turn_${label.toLowerCase()}` }
							: {}),
						conversation_id: conversationId,
						turn_id: firstTurnId,
					},
				],
			]);
			await expect(atomicRead).resolves.toEqual(expected);
			await expect(
				buildAINodeRuntimeByNodeRunId(fixture.db, {
					graph: fixture.graph,
					nodeRuns: [pointerFree],
				}),
			).resolves.toEqual(expected);
			const exactPointer = {
				...pointerFree,
				conversation_id: conversationId,
				turn_id: secondTurnId,
			};
			await expect(
				buildAINodeRuntimeByNodeRunId(fixture.db, {
					graph: fixture.graph,
					nodeRuns: [exactPointer],
				}),
			).resolves.toEqual(expected);
			const stalePointer = { ...pointerFree, turn_id: firstTurnId };
			await expect(
				buildAINodeRuntimeByNodeRunId(fixture.db, {
					graph: fixture.graph,
					nodeRuns: [stalePointer],
				}),
			).resolves.toEqual(expected);

			fixture = { ...fixture, db: await reopenTempSessionDb(fixture.db) };
			await expect(
				buildAINodeRuntimeByNodeRunId(fixture.db, {
					graph: fixture.graph,
					nodeRuns: [pointerFree],
				}),
			).resolves.toEqual(expected);
		},
	);

	it("rejects conflicting NodeRun identities and reuses the anonymous Conversation despite fresh requested IDs", async () => {
		const fixture = await createAINodeFixture("identity_conflict");
		for (const [patch, reason] of [
			[{ flow_run_id: "flow_run_foreign" }, "flow_run_mismatch"],
			[{ graph_node_id: "start" }, "graph_node_mismatch"],
			[{ attempt: 2 }, "attempt_mismatch"],
		] as const) {
			await expect(
				buildAINodeRuntimeByNodeRunId(fixture.db, {
					graph: fixture.graph,
					nodeRuns: [{ ...fixture.nodeRun, ...patch }],
				}),
			).rejects.toThrow(reason);
		}
		await expect(
			buildAINodeRuntimeByNodeRunId(fixture.db, {
				graph: fixture.graph,
				nodeRuns: [fixture.nodeRun, fixture.nodeRun],
			}),
		).rejects.toThrow("duplicate_selection");

		terminalizeTurn(fixture.db, {
			turn_id: requiredId(fixture.nodeRun.turn_id),
			status: "completed",
			terminal_at: at(140),
		});
		createAINodeTurn(fixture.db, {
			node_run_id: fixture.nodeRun.node_run_id,
			prompt: "Split ownership.",
			conversation_id: "conversation_identity_split",
			input_item_id: "item_identity_split",
			turn_id: "turn_identity_split",
			created_at: at(141),
		});
		const pointerFree = {
			...fixture.nodeRun,
			conversation_id: undefined,
			turn_id: undefined,
		};
		await expect(
			buildAINodeRuntimeByNodeRunId(fixture.db, {
				graph: fixture.graph,
				nodeRuns: [pointerFree],
			}),
		).resolves.toEqual(new Map([[fixture.nodeRun.node_run_id, { conversation_id: fixture.nodeRun.conversation_id, turn_id: "turn_identity_split" }]]));
	});

	it.each(["active"] as const)(
		"reuses the %s Teammate Actor across FlowRuns and physical reopen",
		async (priorLifecycle) => {
			let first = await createAINodeFixture("prior", "developer");
			startTurn(first.db, "turn_ainode_prior", at(106));
			terminalizeTurn(first.db, {
				turn_id: "turn_ainode_prior",
				status: "completed",
				terminal_at: at(107),
			});
			publishNodeResult(first.db, {
				node_result_id: "result_ainode_prior",
				node_run_id: first.nodeRun.node_run_id,
				value: { kind: "json", value: { text: "prior result" } },
				created_at: at(108),
			});
			terminalizeFlowRun(first.db, {
				flow_run_id: first.nodeRun.flow_run_id,
				status: "succeeded",
				terminal_at: at(109),
			});

			const second = startAINodeRun(first.db, "second", {
				graphSnapshotId: "snapshot_prior",
			});
			await expect(
				buildAINodeRuntimeByNodeRunId(first.db, {
					graph: first.graph,
					nodeRuns: [second],
				}),
			).resolves.toEqual(new Map());
			const priorPointer = {
				...second,
				conversation_id: "conversation_ainode_prior",
			};
			await expect(
				buildAINodeRuntimeByNodeRunId(first.db, {
					graph: first.graph,
					nodeRuns: [priorPointer],
				}),
			).resolves.toEqual(new Map());

			first = { ...first, db: await reopenTempSessionDb(first.db) };
			await expect(
				buildAINodeRuntimeByNodeRunId(first.db, {
					graph: first.graph,
					nodeRuns: [second],
				}),
			).resolves.toEqual(new Map());

			const own = createAINodeTurn(first.db, {
				node_run_id: second.node_run_id,
				prompt: "Second run.",
				teammate_id: "developer",
				actor_id: "actor_ainode_second",
				conversation_id: "conversation_ainode_second",
				input_item_id: "item_ainode_second",
				turn_id: "turn_ainode_second",
				created_at: at(120),
			});
			const linkedSecond = {
				...second,
				actor_id: undefined,
				conversation_id: own.conversation_id,
				turn_id: own.turn_id,
			};
			const expected = new Map([
				[
					second.node_run_id,
					{
						actor_id: "actor_ainode_prior",
						conversation_id: "conversation_ainode_prior",
						turn_id: "turn_ainode_second",
					},
				],
			]);
			await expect(
				buildAINodeRuntimeByNodeRunId(first.db, {
					graph: first.graph,
					nodeRuns: [linkedSecond],
				}),
			).resolves.toEqual(expected);

			first = { ...first, db: await reopenTempSessionDb(first.db) };
			await expect(
				buildAINodeRuntimeByNodeRunId(first.db, {
					graph: first.graph,
					nodeRuns: [linkedSecond],
				}),
			).resolves.toEqual(expected);

			const stalePriorTurn = {
				...linkedSecond,
				turn_id: "turn_ainode_prior",
			};
			await expect(
				buildAINodeRuntimeByNodeRunId(first.db, {
					graph: first.graph,
					nodeRuns: [stalePriorTurn],
				}),
			).resolves.toEqual(expected);
			const stalePriorConversation = {
				...linkedSecond,
				conversation_id: "conversation_ainode_prior",
			};
			await expect(
				buildAINodeRuntimeByNodeRunId(first.db, {
					graph: first.graph,
					nodeRuns: [stalePriorConversation],
				}),
			).resolves.toEqual(expected);
		},
	);

	it("keeps same-Teammate nodes, another Teammate, default AINode and another Session exact", async () => {
		const db = await openTempSessionDb();
		const graph = multiOwnerAINodeGraph();
		createGraphWithSnapshot(db, {
			graph_id: "graph_multi_owner",
			graph_snapshot_id: "snapshot_multi_owner",
			graph_json: graphSnapshotDocument(graph),
			created_at: at(200),
		});
		createFlowRun(db, {
			flow_run_id: "flow_run_multi_owner",
			graph_snapshot_id: "snapshot_multi_owner",
			created_at: at(201),
		});
		markFlowRunRunning(db, "flow_run_multi_owner", at(202));

		const owners = [
			["ai_developer_one", "developer", "dev_one"],
			["ai_developer_two", "developer", "dev_two"],
			["ai_reviewer", "reviewer", "reviewer"],
			["ai_default", undefined, "default"],
		] as const;
		const rows: NodeRunRow[] = [];
		for (const [graphNodeId, teammateId, suffix] of owners) {
			const row = startAINodeRun(db, suffix, {
				flowRunId: "flow_run_multi_owner",
				graphNodeId,
			});
			const turn = createAINodeTurn(db, {
				node_run_id: row.node_run_id,
				prompt: suffix,
				...(teammateId ? { teammate_id: teammateId } : {}),
				...(teammateId ? { actor_id: `actor_${suffix}` } : {}),
				conversation_id: `conversation_${suffix}`,
				input_item_id: `item_${suffix}`,
				turn_id: `turn_${suffix}`,
				created_at: at(210 + rows.length),
			});
			rows.push({
				...row,
				conversation_id: turn.conversation_id,
				turn_id: turn.turn_id,
			});
		}

		const runtimes = await buildAINodeRuntimeByNodeRunId(db, {
			graph,
			nodeRuns: rows,
		});
		expect([...runtimes.values()]).toEqual([
			{
				actor_id: "actor_dev_one",
				conversation_id: "conversation_dev_one",
				turn_id: "turn_dev_one",
			},
			{
				actor_id: "actor_dev_one",
				conversation_id: "conversation_dev_one",
				turn_id: "turn_dev_two",
			},
			{
				actor_id: "actor_reviewer",
				conversation_id: "conversation_reviewer",
				turn_id: "turn_reviewer",
			},
			{
				conversation_id: "conversation_default",
				turn_id: "turn_default",
			},
		]);

		const foreign = await createAINodeFixture("foreign", "developer");
		const foreignUnlinked = {
			...foreign.nodeRun,
			conversation_id: undefined,
			turn_id: undefined,
		};
		await expect(
			buildAINodeRuntimeByNodeRunId(db, {
				graph: foreign.graph,
				nodeRuns: [foreignUnlinked],
			}),
		).rejects.toThrow("node_run_missing");
	});
});

async function createTeammateStatusFixture(
	db: SessionDbHandle,
	status: ConversationTurnStatus,
	suffix: string,
	options: { teammateId?: string; createdAt?: string } = {},
): Promise<void> {
	const teammateId = options.teammateId ?? "developer";
	const createdAt = options.createdAt ?? at(1);
	const existing = db.sqlite.prepare("SELECT actor.actor_id,conversation.conversation_id AS primary_conversation_id FROM actors actor JOIN conversations conversation ON conversation.owner_actor_id=actor.actor_id WHERE actor.teammate_id=?").get(teammateId) as { actor_id: string; primary_conversation_id: string } | null;
	const actorId = existing?.actor_id ?? `actor_${suffix}`;
	const conversationId = existing?.primary_conversation_id ?? `conversation_${suffix}`;
	const turnId = `turn_${suffix}`;
	if (!existing) createActorConversation(db, { actor_id: actorId, actor_kind: "teammate", teammate_id: teammateId, conversation_id: conversationId, created_at: createdAt });

	db.transaction((tx) => {
		const item = appendAcceptedItemInTx(tx, {
			item_id: `item_${suffix}`,
			conversation_id: conversationId,
			item_kind: "user_input",
			text_body: `Run ${suffix}`,
			created_at: tick(createdAt, 1),
		});
		createTurnInTx(tx, {
			turn_id: turnId,
			conversation_id: conversationId,
			input_item_id: item.item_id,
			actor_id: actorId,
			execution_teammate_id: teammateId,
			created_at: tick(createdAt, 2),
		});
	});
	if (status === "queued") return;
	startTurn(db, turnId, tick(createdAt, 3));
	if (status === "running") return;
	if (status === "waiting_input") {
		startInputRequest(db, {
			tool_invocation_id: `input_request_${suffix}`,
			direct: { turn_id: turnId, input: { prompt: "Continue?" } },
			created_at: tick(createdAt, 4),
		});
		return;
	}
	if (status === "waiting_tool") {
		startToolInvocation(db, {
			tool_invocation_id: `tool_invocation_${suffix}`,
			tool_id: "tool:file.read",
			direct: { turn_id: turnId, input: { path: "README.md" } },
			created_at: tick(createdAt, 4),
		});
		return;
	}
	if (status === "waiting_agent") {
		const child = createActorConversation(db, {
			actor_id: `actor_${suffix}_child`,
			actor_kind: "ordinary",
			parent_actor_id: actorId,
			conversation_id: `conversation_${suffix}_child`,
			created_at: tick(createdAt, 4),
		});
		const modelCallId = `model_call_${suffix}`;
		const toolCallItemId = `tool_call_item_${suffix}`;
		startModelCall(db, {
			model_call_id: modelCallId,
			turn_id: turnId,
			provider_id: "fixture",
			model_id: "deterministic",
			created_at: tick(createdAt, 5),
		});
		completeModelCall(db, {
			model_call_id: modelCallId,
			responses: [
				{
					item_id: toolCallItemId,
					item_kind: "tool_call",
					json_body: { tool_id: "tool:agent.spawn" },
				},
			],
			terminal_at: tick(createdAt, 6),
		});
		startToolInvocation(db, {
			tool_invocation_id: `agent_spawn_${suffix}`,
			tool_id: "tool:agent.spawn",
			source: { model_call_id: modelCallId, tool_call_item_id: toolCallItemId },
			created_at: tick(createdAt, 7),
		});
		expect(
			spawnAgentChild(db, {
				agent_spawn_id: `agent_spawn_${suffix}`,
				child_actor_id: child.actor_id,
				child_turn_id: `turn_${suffix}_child`,
				child_input_item_id: `item_${suffix}_child`,
				input: { prompt: "Help" },
				created_at: tick(createdAt, 8),
			}),
		).toMatchObject({ kind: "spawned" });
		return;
	}
	if (status === "pausing") {
		startModelCall(db, {
			model_call_id: `model_call_${suffix}`,
			turn_id: turnId,
			provider_id: "fixture",
			model_id: "deterministic",
			created_at: tick(createdAt, 4),
		});
		db.transaction((tx) =>
			pauseTurnAtSafeBoundaryInTx(tx, turnId, tick(createdAt, 5)),
		);
		return;
	}
	if (status === "paused") {
		db.transaction((tx) =>
			pauseTurnAtSafeBoundaryInTx(tx, turnId, tick(createdAt, 4)),
		);
		return;
	}
	terminalizeTurn(db, {
		turn_id: turnId,
		status,
		terminal_at: tick(createdAt, 4),
	});
}

async function createAINodeFixture(
	suffix: string,
	teammateId?: string,
	ownerTeammateId: string | null | undefined = teammateId,
): Promise<{
	db: SessionDbHandle;
	graph: GraphDefinition;
	nodeRun: NodeRunRow;
}> {
	const db = await openTempSessionDb();
	const graph = createGraphFixtureBuilder(
		teammateId
			? { contract: { teammate_refs: [{ teammateId: teammateId }] } }
			: undefined,
	)
		.start("start")
		.aiNode("ai", {
			context_mode: "fresh",
			initial_prompt: "Run.",
			...(teammateId ? { teammate_ref: { teammateId: teammateId } } : {}),
		})
		.end("end")
		.edge("edge_start_ai", "start", "ai")
		.edge("edge_ai_end", "ai", "end")
		.build() as unknown as GraphDefinition;
	createGraphWithSnapshot(db, {
		graph_id: `graph_${suffix}`,
		graph_snapshot_id: `snapshot_${suffix}`,
		graph_json: graphSnapshotDocument(graph),
		created_at: at(100),
	});
	createFlowRun(db, {
		flow_run_id: `flow_run_${suffix}`,
		graph_snapshot_id: `snapshot_${suffix}`,
		created_at: at(101),
	});
	markFlowRunRunning(db, `flow_run_${suffix}`, at(102));
	createNodeRun(db, {
		node_run_id: `node_run_${suffix}`,
		flow_run_id: `flow_run_${suffix}`,
		graph_node_id: "ai",
		status: "ready",
		created_at: at(103),
	});
	startNodeRun(db, `node_run_${suffix}`, at(104));
	const effectiveOwnerTeammateId =
		ownerTeammateId === null ? undefined : ownerTeammateId;
	const turn = createAINodeTurn(db, {
		node_run_id: `node_run_${suffix}`,
		prompt: "Run.",
		...(effectiveOwnerTeammateId
			? { teammate_id: effectiveOwnerTeammateId }
			: {}),
		...(effectiveOwnerTeammateId
			? { actor_id: `actor_ainode_${suffix}` }
			: {}),
		conversation_id: `conversation_ainode_${suffix}`,
		input_item_id: `item_ainode_${suffix}`,
		turn_id: `turn_ainode_${suffix}`,
		created_at: at(105),
	});
	return {
		db,
		graph,
		nodeRun: {
			node_run_id: `node_run_${suffix}`,
			flow_run_id: `flow_run_${suffix}`,
			graph_node_id: "ai",
			attempt: 1,
			status: "running",
			conversation_id: turn.conversation_id,
			turn_id: turn.turn_id,
			created_at: at(103),
			updated_at: at(105),
		},
	};
}

async function createReadyAINodeFixture(suffix: string): Promise<{
	db: SessionDbHandle;
	graph: GraphDefinition;
	nodeRun: NodeRunRow;
}> {
	const db = await openTempSessionDb();
	const graph = createGraphFixtureBuilder()
		.start("start")
		.aiNode("ai", { context_mode: "fresh", initial_prompt: "Run." })
		.end("end")
		.edge("edge_start_ai", "start", "ai")
		.edge("edge_ai_end", "ai", "end")
		.build() as unknown as GraphDefinition;
	createGraphWithSnapshot(db, {
		graph_id: `graph_${suffix}`,
		graph_snapshot_id: `snapshot_${suffix}`,
		graph_json: graphSnapshotDocument(graph),
		created_at: at(306),
	});
	createFlowRun(db, {
		flow_run_id: `flow_run_${suffix}`,
		graph_snapshot_id: `snapshot_${suffix}`,
		created_at: at(307),
	});
	markFlowRunRunning(db, `flow_run_${suffix}`, at(308));
	createNodeRun(db, {
		node_run_id: `node_run_${suffix}`,
		flow_run_id: `flow_run_${suffix}`,
		graph_node_id: "ai",
		status: "ready",
		created_at: at(309),
	});
	return {
		db,
		graph,
		nodeRun: {
			node_run_id: `node_run_${suffix}`,
			flow_run_id: `flow_run_${suffix}`,
			graph_node_id: "ai",
			attempt: 1,
			status: "ready",
			created_at: at(309),
			updated_at: at(309),
		},
	};
}

function controlledBarrier(): {
	wait: () => Promise<void>;
	release: () => void;
} {
	let release: (() => void) | undefined;
	const promise = new Promise<void>((resolve) => {
		release = resolve;
	});
	return {
		wait: () => promise,
		release: () => release?.(),
	};
}

function startAINodeRun(
	db: SessionDbHandle,
	suffix: string,
	options: {
		graphSnapshotId?: string;
		flowRunId?: string;
		graphNodeId?: string;
	},
): NodeRunRow {
	const flowRunId = options.flowRunId ?? `flow_run_${suffix}`;
	const graphNodeId = options.graphNodeId ?? "ai";
	if (!options.flowRunId) {
		if (!options.graphSnapshotId) {
			throw new Error("A GraphSnapshot is required for a new FlowRun fixture.");
		}
		createFlowRun(db, {
			flow_run_id: flowRunId,
			graph_snapshot_id: options.graphSnapshotId,
			created_at: at(300),
		});
		markFlowRunRunning(db, flowRunId, at(301));
	}
	const nodeRunId = `node_run_${suffix}`;
	createNodeRun(db, {
		node_run_id: nodeRunId,
		flow_run_id: flowRunId,
		graph_node_id: graphNodeId,
		status: "ready",
		created_at: at(302),
	});
	startNodeRun(db, nodeRunId, at(303));
	return {
		node_run_id: nodeRunId,
		flow_run_id: flowRunId,
		graph_node_id: graphNodeId,
		attempt: 1,
		status: "running",
		created_at: at(302),
		updated_at: at(303),
	};
}

function multiOwnerAINodeGraph(): GraphDefinition {
	return createGraphFixtureBuilder({
		contract: {
			teammate_refs: [
				{ teammateId: "developer" },
				{ teammateId: "reviewer" },
			],
		},
	})
		.start("start")
		.aiNode("ai_developer_one", {
			context_mode: "fresh",
			initial_prompt: "Developer one.",
			teammate_ref: { teammateId: "developer" },
		})
		.aiNode("ai_developer_two", {
			context_mode: "fresh",
			initial_prompt: "Developer two.",
			teammate_ref: { teammateId: "developer" },
		})
		.aiNode("ai_reviewer", {
			context_mode: "fresh",
			initial_prompt: "Reviewer.",
			teammate_ref: { teammateId: "reviewer" },
		})
		.aiNode("ai_default", {
			context_mode: "fresh",
			initial_prompt: "Default.",
		})
		.end("end")
		.edge("edge_start_developer_one", "start", "ai_developer_one")
		.edge(
			"edge_developer_one_developer_two", "ai_developer_one", "ai_developer_two",
		)
		.edge("edge_developer_two_reviewer", "ai_developer_two", "ai_reviewer")
		.edge("edge_reviewer_default", "ai_reviewer", "ai_default")
		.edge("edge_default_end", "ai_default", "end")
		.build() as unknown as GraphDefinition;
}

function freshTableNames(db: SessionDbHandle): string[] {
	return (
		db.sqlite
			.prepare(
				"SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
			)
			.all() as Array<{ name: string }>
	).map((row) => row.name);
}

function at(second: number): string {
	return new Date(Date.UTC(2026, 8, 2, 13, 0, second)).toISOString();
}

function tick(value: string, seconds: number): string {
	const date = new Date(value);
	date.setUTCSeconds(date.getUTCSeconds() + seconds);
	return date.toISOString();
}

function requiredId(value: string | undefined): string {
	if (!value) throw new Error("Required fixture ID is missing.");
	return value;
}
