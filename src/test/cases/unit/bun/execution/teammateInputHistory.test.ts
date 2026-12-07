import { describe, expect, it } from "vitest";
import {
	readConversationPage,
	readConversationTurnPage,
	type AppServerContext,
} from "../../../../../server";
import type { JsonValue } from "../../../../../core";
import type { ModelRequest } from "../../../../../model";
import {
	captureAINodeInputReferences,
	createGraphWithSnapshot,
	ensureCaptainActorConversation,
	readAINodeHistoricalInputs,
	type SessionDbHandle,
} from "../../../../../storage";
import {
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
	graphSnapshotDocument,
} from "../../../../support";
import {
	createCurrentTestFlowServices,
} from "../../../../support/harnesses/flowHarness";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import {
	teammateDefinition,
	teammateRegistryFor,
} from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";

const TASK = "Store the supplied input and reply with only stored.";

describe("Teammate history of actual AINode runtime inputs", () => {
	it("keeps actual earlier completion calls and results in the shared Teammate Conversation", async () => {
		const db = await openTempSessionDb();
		ensureCaptainActorConversation(db, { created_at: "2026-09-10T09:00:00.000Z" });
		const graph = createGraphFixtureBuilder({
			contract: { teammate_refs: [{ teammateId: "reviewer" }] },
		}).start("start");
		let prior = "start";
		for (const id of ["first", "second", "third"]) {
			graph
				.aiNode(id, {
					context_mode: "fresh",
					initial_prompt: `Task for ${id}`,
					teammate_ref: { teammateId: "reviewer" },
				})
				.edge(`to_${id}`, prior, id);
			prior = id;
		}
		graph.end("end").edge("to_end", prior, "end");
		createGraphWithSnapshot(db, {
			graph_id: "graph_chain",
			graph_snapshot_id: "snapshot_chain",
			graph_json: graphSnapshotDocument(graph.build()),
		});
		persist(db, "recall", { teammate: "reviewer" });
		const requests: ModelRequest[] = [];
		const values: Record<string, string> = {
			first: "FIRST_OUTPUT_412",
			second: "SECOND_OUTPUT_821",
		};
		const services = runtime(
			db,
			"chain",
			requests,
			"reviewer",
			(request) => values[request.provenance.graph_node_id ?? ""] ?? "stored",
		);
		const flowRun = await run(db, services, "chain", "chain");
		await run(db, services, "recall", "recall");
		const recalled = requests.at(-1)!;
		expect(recalled.input.some((item) => item.title === "Earlier work by this Teammate")).toBe(false);
		expect(new Set(requests.map((request) => request.provenance.conversation_id)).size).toBe(1);
		for (const [source, value] of Object.entries(values)) {
			const result = db.sqlite.prepare(`SELECT result.value_kind,result.json_body FROM node_results result
				JOIN node_runs node ON node.node_run_id=result.node_run_id WHERE node.flow_run_id=? AND node.graph_node_id=?`).get(flowRun, source);
			expect(result).toEqual({ value_kind: "json", json_body: JSON.stringify({ text: value }) });
			expect(JSON.stringify(recalled.input)).toContain(value);
			expect(recalled.input.some((item) => item.layer === "owning_actor_history" && JSON.stringify(item).includes(value))).toBe(true);
		}
		await services.agentRuntime.stop();
		expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
	});

	it("starts a Teammate AINode from a Decision that hands on its upstream result, on every loop visit", async () => {
		const db = await openTempSessionDb();
		ensureCaptainActorConversation(db, { created_at: "2026-09-10T09:00:00.000Z" });
		const graph = createGraphFixtureBuilder({
			contract: { variables: [{ name: "n", type: "number", initial: 0 }], teammate_refs: [{ teammateId: "reviewer" }] },
		})
			.start("start")
			.typeScriptNode("check", {
				code: 'const n = (ctx.variables.get("n") ?? 0) + 1; ctx.variables.set("n", n); return "CHECK_PASSED_" + n;',
				reads_variables: ["n"],
				writes_variables: ["n"],
			})
			.decisionNode("gate", { code: 'return (ctx.variables.get("n") ?? 0) <= 2 ? "pass" : "stop";', reads_variables: ["n"] } as never)
			.aiNode("agent", {
				context_mode: "fresh",
				initial_prompt: "Review the change.",
				teammate_ref: { teammateId: "reviewer" },
			})
			.end("end")
			.edge("to_check", "start", "check")
			.edge("to_gate", "check", "gate")
			.edge("pass", "gate", "agent", { condition: { kind: "decision_case", value: "pass" } })
			.edge("stop", "gate", "end", { condition: { kind: "decision_case", value: "stop" } })
			.edge("again", "agent", "check");
		createGraphWithSnapshot(db, {
			graph_id: "graph_gate",
			graph_snapshot_id: "snapshot_gate",
			graph_json: graphSnapshotDocument(graph.build()),
		});
		const requests: ModelRequest[] = [];
		const services = runtime(db, "gate", requests);
		await run(db, services, "gate", "gate");
		const turns = [...new Set(requests.map((request) => request.provenance.turn_id))];
		expect(turns).toHaveLength(2);
		// The Decision is the edge's source; the result it handed on was produced by the check, a different one each visit.
		for (const [index, turnId] of turns.entries()) {
			if (!turnId) throw new Error("the AINode request has no Turn");
			expect(readAINodeHistoricalInputs(db, turnId)).toEqual([
				expect.objectContaining({ source_node_id: "gate", edge_id: "pass", value: `CHECK_PASSED_${index + 1}` }),
			]);
		}
		await services.agentRuntime.stop();
	});

	it("retains string InputNode user Items across new Runs and reload", async () => {
		let db = await openTempSessionDb();
		console.info(
			`Teammate input fixture PID=${process.pid} DB=${db.session.db_path}`,
		);
		ensureCaptainActorConversation(db, { created_at: "2026-09-10T09:00:00.000Z" });
		persist(db, "store", { input: true, teammate: "reviewer" });
		persist(db, "recall", { teammate: "reviewer" });
		persist(db, "ordinary", {});
		persist(db, "other", { teammate: "other" });
		const requests: ModelRequest[] = [];
		let services = runtime(db, "first", requests);
		const first = await run(db, services, "store", "first", "INPUT_ONLY_417");
		const firstRequest = requests.at(-1);
		expect(
			firstRequest?.input.find((item) => item.layer === "owning_actor_history" && item.text?.includes("INPUT_ONLY_417"))
				?.text,
		).toContain("INPUT_ONLY_417");
		expect(
			JSON.stringify(
				db.sqlite
					.prepare("SELECT text_body,json_body FROM conversation_items")
					.all(),
			),
		).toContain("INPUT_ONLY_417");
		const outputs = db.sqlite
			.prepare(`
			SELECT result.json_body FROM node_results result JOIN node_runs node
			ON node.node_run_id=result.node_run_id WHERE node.flow_run_id=? AND node.graph_node_id='agent'
		`)
			.all(first);
		expect(outputs).toEqual([{ json_body: JSON.stringify({ text: "stored" }) }]);
		await assertPublicTranscript(db, services, firstRequest, "INPUT_ONLY_417");
		await services.agentRuntime.stop();
		db = await reopenTempSessionDb(db);
		services = runtime(db, "reopened", requests);
		await run(db, services, "store", "second", "INPUT_ONLY_928");
		expect(count(memory(requests.at(-1)), "INPUT_ONLY_417")).toBe(1);
		await run(db, services, "recall", "recall");
		const recalled = memory(requests.at(-1));
		expect(count(recalled, "INPUT_ONLY_417")).toBe(1);
		expect(count(recalled, "INPUT_ONLY_928")).toBe(1);
		await run(db, services, "ordinary", "ordinary");
		expect(memory(requests.at(-1))).not.toContain("INPUT_ONLY_");
		await services.agentRuntime.stop();
		services = runtime(db, "other", requests, "other");
		await run(db, services, "other", "other");
		expect(memory(requests.at(-1))).not.toContain("INPUT_ONLY_");
		await services.agentRuntime.stop();
		expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
	});

	it("retains an input once through actual Guard repair without attributing a later output to the rejected attempt", async () => {
		const db = await openTempSessionDb();
		ensureCaptainActorConversation(db, { created_at: "2026-09-10T09:00:00.000Z" });
		persist(db, "repair", { input: true, teammate: "reviewer", repair: true });
		persist(db, "recall", { teammate: "reviewer" });
		const requests: ModelRequest[] = [];
		const services = runtime(db, "repair", requests, "reviewer", (request) =>
			request.provenance.graph_node_id === "agent" && requests.length === 1
				? "draft"
				: "stored",
		);
		const flowRun = await run(
			db,
			services,
			"repair",
			"repair",
			"REPAIR_INPUT_ONLY_651",
		);
		expect(requests).toHaveLength(2);
		expect(
			new Set(requests.map((request) => request.provenance.conversation_id))
				.size,
		).toBe(1);
		const attempts = db.sqlite
			.prepare(`
			SELECT node.attempt,node.status,result.json_body FROM node_runs node
			LEFT JOIN node_results result ON result.node_run_id=node.node_run_id
			WHERE node.flow_run_id=? AND node.graph_node_id='agent' ORDER BY node.attempt
		`)
			.all(flowRun);
		expect(attempts).toEqual([
			{ attempt: 1, status: "failed", json_body: null },
			{ attempt: 2, status: "succeeded", json_body: JSON.stringify({ text: "stored" }) },
		]);
		await assertPublicTranscript(db, services, requests[1], "Guard");
		await run(db, services, "recall", "recall");
		const recalled = memory(requests.at(-1));
		expect(count(recalled, "REPAIR_INPUT_ONLY_651")).toBe(1);
		expect(requests.at(-1)?.input.some((item) => item.layer === "owning_actor_history" && JSON.stringify(item).includes("draft"))).toBe(true);
		expect(recalled).toContain("draft");
		await services.agentRuntime.stop();
		expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
	});

	it("does not import an OutputNode emission that the earlier AINode never received", async () => {
		const db = await openTempSessionDb();
		ensureCaptainActorConversation(db, { created_at: "2026-09-10T09:00:00.000Z" });
		persist(db, "output", { input: true, output: true, teammate: "reviewer" });
		persist(db, "recall", { teammate: "reviewer" });
		const requests: ModelRequest[] = [];
		const services = runtime(db, "output", requests);
		await run(db, services, "output", "output", "OUTPUT_ONLY_NOT_SUPPLIED_863");
		expect(requests).toHaveLength(1);
		expect(
			requests[0]?.input.map((item) => item.text).join("\n"),
		).not.toContain("OUTPUT_ONLY_NOT_SUPPLIED_863");
		expect(
			db.sqlite
				.prepare("SELECT COUNT(*) AS total FROM output_node_emissions")
				.get(),
		).toEqual({ total: 1 });
		await run(db, services, "recall", "recall");
		expect(memory(requests.at(-1))).not.toContain(
			"OUTPUT_ONLY_NOT_SUPPLIED_863",
		);
		await services.agentRuntime.stop();
		expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
	});
});

function persist(
	db: SessionDbHandle,
	id: string,
	options: {
		input?: boolean;
		output?: boolean;
		teammate?: string;
		repair?: boolean;
	},
) {
	const builder = createGraphFixtureBuilder({
		contract: {
			teammate_refs: options.teammate
				? [{ teammateId: options.teammate }]
				: [],
		},
	}).start("start");
	let prior = "start";
	if (options.input) {
		builder
			.inputNode("input", { prompt: "Provide the value to store" })
			.edge("to_input", prior, "input");
		prior = "input";
	}
	if (options.output) {
		builder.outputNode("output").edge("to_output", prior, "output");
		prior = "output";
	}
	builder
		.aiNode("agent", {
			context_mode: "fresh",
			initial_prompt: options.input ? TASK : "Recall earlier work.",
			...(options.teammate
				? { teammate_ref: { teammateId: options.teammate } }
				: {}),
			...(options.repair
				? {
						output_guard: {
							max_repair_attempts: 1,
							expression: {
								kind: "check" as const,
								checker: {
									kind: "regex" as const,
									input: { kind: "control_handoff" as const },
									pattern: "^stored$",
								},
							},
						},
					}
				: {}),
		})
		.end("end")
		.edge("to_end", "agent", "end");
	if (options.input && !options.output) builder.edge("to_agent", prior, "agent", { input_name: "message" });
	else builder.edge("to_agent", prior, "agent");
	createGraphWithSnapshot(db, {
		graph_id: `graph_${id}`,
		graph_snapshot_id: `snapshot_${id}`,
		graph_json: graphSnapshotDocument(builder.build()),
	});
}

function runtime(
	db: SessionDbHandle,
	prefix: string,
	requests: ModelRequest[],
	teammate = "reviewer",
	answer?: (request: ModelRequest) => string,
) {
	const clock = createDeterministicClock({
		now: "2026-09-10T09:00:00.000Z",
		step_ms: 1,
	});
	const services = createCurrentTestFlowServices({
		db,
		ids: createDeterministicIdSource(prefix),
		now: () => clock.tick(),
		teammateRegistry: teammateRegistryFor(
			teammateDefinition(
				teammate,
				"Use the current assignment and relevant history.",
			),
		),
		modelCompletion({ request }) {
			requests.push(request);
			if (request.provenance.turn_id && request.provenance.node_run_id) {
				const marker = db.sqlite
					.prepare(`
					SELECT json_body,created_at FROM conversation_items WHERE producer_turn_id=?
					AND json_extract(json_body,'$.context_kind')='aiNodeInputs'
				`)
					.get(request.provenance.turn_id) as
					| { json_body: string; created_at: string }
					| undefined;
				if (marker) {
					const body = JSON.parse(marker.json_body);
					captureAINodeInputReferences(db, {
						turn_id: request.provenance.turn_id,
						node_run_id: request.provenance.node_run_id,
						inputs: body.inputs,
						created_at: marker.created_at,
					});
					expect(
						db.sqlite
							.prepare(`
						SELECT COUNT(*) AS total FROM conversation_items WHERE producer_turn_id=?
						AND json_extract(json_body,'$.context_kind')='aiNodeInputs'
					`)
							.get(request.provenance.turn_id),
					).toEqual({ total: 1 });
					expect(
						readAINodeHistoricalInputs(
							db,
							request.provenance.turn_id,
						),
					).toHaveLength(body.inputs.length);
				} else {
					expect(
						readAINodeHistoricalInputs(
							db,
							request.provenance.turn_id,
						),
					).toEqual([]);
				}
			}
			return answer?.(request) ?? "stored";
		},
	});
	const runTurn = services.aiNodeTurnRunner.runAINodeTurn.bind(
		services.aiNodeTurnRunner,
	);
	services.aiNodeTurnRunner.runAINodeTurn = async (input) => {
		const turnId = input.context.turnId;
		if (
			turnId &&
			!db.sqlite
				.prepare("SELECT 1 FROM model_calls WHERE turn_id=?")
				.get(turnId)
		) {
			expect(readAINodeHistoricalInputs(db, turnId)).toEqual([]);
		}
		return runTurn(input);
	};
	return services;
}

async function run(
	db: SessionDbHandle,
	services: ReturnType<typeof runtime>,
	id: string,
	command: string,
	answer?: JsonValue,
) {
	const started = await services.flowRunService.startGraphVersionRun({
		graphId: `graph_${id}`,
		graphVersionId: `snapshot_${id}`,
		clientCommandId: `run_${command}`,
		requestedBy: { actorId: "actor_captain" },
	});
	const kicked = await services.flowRuntimeService.kick({
		flowRunId: started.flowRunId,
	});
	if (answer !== undefined) {
		expect(kicked.result).toMatchObject({
			kind: "blocked",
			reason: "waiting_input",
		});
		const request = db.sqlite
			.prepare(`
			SELECT request.input_request_id FROM input_requests request
			JOIN tool_invocations tool ON tool.tool_invocation_id=request.input_request_id
			JOIN node_runs node ON node.node_run_id=tool.direct_node_run_id WHERE node.flow_run_id=?
		`)
			.get(started.flowRunId) as { input_request_id: string };
		expect(
			await services.executionControlService.answerInputRequest({
				inputRequestId: request.input_request_id,
				answer,
				clientCommandId: `answer_${command}`,
				requestedBy: { actorId: "actor_captain" },
			}),
		).toMatchObject({ status: "completed" });
		await services.drainSchedulerUntilIdle({ flowRunId: started.flowRunId });
	}
	expect(
		db.sqlite
			.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?")
			.get(started.flowRunId),
		JSON.stringify(
			db.sqlite
				.prepare(
					"SELECT error_json FROM node_runs WHERE error_json IS NOT NULL",
				)
				.all(),
		),
	).toEqual({ status: "succeeded" });
	return started.flowRunId;
}

function memory(request: ModelRequest | undefined): string {
	expect(request?.input.some((item) => item.title === "Earlier work by this Teammate")).toBe(false);
	return request?.input.filter((item) => item.layer === "owning_actor_history").map((item) => item.text ?? JSON.stringify(item)).join("\n") ?? "";
}

function count(text: string, needle: string): number {
	return text.split(needle).length - 1;
}

function historyEntries(text: string): Array<{ role: string; text: string }> {
	return JSON.parse(text.slice(text.indexOf("[")));
}

async function assertPublicTranscript(
	db: SessionDbHandle,
	services: ReturnType<typeof runtime>,
	request: ModelRequest | undefined,
	visibleText: string,
) {
	const context: AppServerContext = {
		db,
		sessionId: db.session.session_id,
		projectRoot: db.session.project_root,
		flowRunService: services.flowRunService,
		flowRuntimeService: services.flowRuntimeService,
		executionControlService: services.executionControlService,
	};
	const conversationId = request?.provenance.conversation_id;
	const turnId = request?.provenance.turn_id;
	if (!conversationId || !turnId)
		throw new Error("Missing actual request owner");
	const page = await readConversationPage(context, conversationId);
	const detail = await readConversationTurnPage(
		context,
		conversationId,
		turnId,
	);
	for (const value of [page, detail]) {
		expect(value?.status).toBe("ok");
		expect(JSON.stringify(value)).not.toContain("aiNodeInputs");
		expect(JSON.stringify(value)).toContain(visibleText);
	}
}
