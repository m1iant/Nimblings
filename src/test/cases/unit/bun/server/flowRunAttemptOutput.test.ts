import assert from "node:assert/strict";
import { describe, expect, it } from "vitest";
import {
	readFlowRunPage,
	type AppServerContext,
} from "../../../../../server";
import {
	completeModelCall,
	createAINodeTurn,
	createNodeRun,
	publishArtifact,
	publishOutputNode,
	publishNodeResult,
	startNodeRun,
	startModelCall,
	terminalizeTurn,
} from "../../../../../storage";
import { buildOutputDraftGraph } from "../../../../support";
import {
	createRunningGraphNodeFixture,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { createCurrentTestFlowServices } from "../../../../support/harnesses/flowHarness";

async function outputFixture() {
	const db = await openTempSessionDb("attempt_output");
	await createRunningGraphNodeFixture(db, {
		graphVersionId: "snapshot_attempt_output",
		flowRunId: "flow_attempt_output",
		nodeRunId: "first_attempt",
		graphNodeId: "ai_complete",
		draft: buildOutputDraftGraph(),
	});
	const context: AppServerContext = {
		db,
		sessionId: db.session.session_id,
		projectRoot: db.session.project_root,
		flowRunService: createCurrentTestFlowServices({ db }).flowRunService,
	};
	async function attempts() {
		const page = await readFlowRunPage(context, "flow_attempt_output");
		assert(page?.presentation);
		return page.presentation.visits.flatMap((visit) => visit.attempts);
	}
	return { db, context, attempts };
}

describe("FlowRun exact attempt output", () => {
	it("shows the written text, paths and credentials included, and bounds only the preview", async () => {
		const { db, attempts } = await outputFixture();
		const source = [
			`password="${"SECRET_HEAD".repeat(2_000)}\nSECRET_TAIL"`,
			`Saved: ${db.session.project_root}/reports/result.txt`,
			"Other: /Users/private-person/elsewhere/file.txt",
			"Authorization: Bearer HEADER_SECRET",
			"z".repeat(20_000),
		].join("\n");
		publishNodeResult(db, {
			node_result_id: "text_result",
			node_run_id: "first_attempt",
			value: { kind: "text", text: source },
		});
		const expected = source;
		const output = (await attempts())[0]?.output;
		expect(output).toEqual({
			node_result_id: "text_result",
			content_url: "/sessions/attempt_output/flow-runs/flow_attempt_output/node-results/text_result/content",
			value_kind: "text",
			text: expected.slice(0, 16_000),
			truncated: true,
			omitted_chars: expected.length - 16_000,
		});
		expect(output?.text).toContain("SECRET_HEAD");
	});

	it("shows structured results with every authored key and value", async () => {
		const { db, attempts } = await outputFixture();
		publishNodeResult(db, {
			node_result_id: "json_result",
			node_run_id: "first_attempt",
			value: {
				kind: "json",
				value: {
					answer: "Ship",
					payload: {
						business_result: "Delivery text",
						access_token: "PAYLOAD_SECRET",
					},
					credentials: { name: "NESTED_SECRET" },
					passwordless: "Business field",
					file: `${db.session.project_root}/reports/result.txt`,
				},
			},
		});
		const output = (await attempts())[0]?.output;
		expect(output).toMatchObject({
			node_result_id: "json_result",
			value_kind: "json",
			truncated: false,
			omitted_chars: 0,
		});
		expect(JSON.parse(output?.text ?? "null")).toEqual({
			answer: "Ship", credentials: { name: "NESTED_SECRET" }, file: `${db.session.project_root}/reports/result.txt`,
			passwordless: "Business field", payload: { access_token: "PAYLOAD_SECRET", business_result: "Delivery text" },
		});
	});

	it("keeps published results on their exact attempt and materializes artifact business text", async () => {
		const { db, attempts } = await outputFixture();
		const first = publishNodeResult(db, {
			node_run_id: "first_attempt",
			value: { kind: "text", text: "Earlier answer" },
		});
		createNodeRun(db, {
			node_run_id: "second_attempt",
			flow_run_id: "flow_attempt_output",
			graph_node_id: "ai_complete",
			status: "ready",
		});
		startNodeRun(db, "second_attempt");
		const pending = await attempts();
		expect(
			pending.find((attempt) => attempt.node_run_id === "first_attempt")
				?.output,
		).toMatchObject({
			node_result_id: first.node_result_id,
			text: "Earlier answer",
		});
		expect(
			pending.find((attempt) => attempt.node_run_id === "second_attempt")
				?.output,
		).toBeUndefined();
		const turn = createAINodeTurn(db, {
			node_run_id: "second_attempt",
			prompt: "Create output",
		});
		const model = startModelCall(db, {
			turn_id: turn.turn_id,
			provider_id: "fixture",
			model_id: "fixture",
		});
		const artifact = publishArtifact(db, {
			artifact_kind: "test.business-output",
			mime: "text/plain",
			bytes: new TextEncoder().encode(
				'"quoted business output"\npassword=ARTIFACT_SECRET',
			),
			links: [
				{ operation_id: model.model_call_id, role: "output", ordinal: 0 },
			],
		});
		completeModelCall(db, {
			model_call_id: model.model_call_id,
			outcome: "success",
			responses: [
				{ item_kind: "assistant_output", text_body: "Created output" },
			],
		});
		terminalizeTurn(db, { turn_id: turn.turn_id, status: "completed" });
		const second = publishNodeResult(db, {
			node_run_id: "second_attempt",
			value: { kind: "artifact", artifact_id: artifact.artifact_id },
		});
		createNodeRun(db, {
			node_run_id: "emission_attempt",
			flow_run_id: "flow_attempt_output",
			graph_node_id: "output",
			status: "ready",
		});
		startNodeRun(db, "emission_attempt");
		publishOutputNode(db, {
			output_node_run_id: "emission_attempt",
			producer_node_run_id: "second_attempt",
			source_node_result_id: second.node_result_id,
		});
		const completed = await attempts();
		expect(
			completed.find((attempt) => attempt.node_run_id === "first_attempt")
				?.output,
		).toEqual(pending[0]?.output);
		expect(
			completed.find((attempt) => attempt.node_run_id === "second_attempt")
				?.output,
		).toEqual({
			node_result_id: second.node_result_id,
			content_url: `/sessions/attempt_output/flow-runs/flow_attempt_output/node-results/${second.node_result_id}/content`,
			value_kind: "artifact",
			text: '"quoted business output"\npassword=ARTIFACT_SECRET',
			truncated: false,
			omitted_chars: 0,
		});
		// OutputNode has an emission, not its own published NodeResult.
		expect(
			completed.find((attempt) => attempt.node_run_id === "emission_attempt")
				?.output,
		).toBeUndefined();
	});

	it("keeps exact identities for older OutputNode emissions beyond the recent twenty", async () => {
		const { db, context } = await outputFixture();
		const result = publishNodeResult(db, {
			node_run_id: "first_attempt",
			value: { kind: "text", text: "Published output" },
		});
		for (let ordinal = 1; ordinal <= 21; ordinal += 1) {
			const nodeRunId = `output_attempt_${ordinal}`;
			createNodeRun(db, {
				node_run_id: nodeRunId,
				flow_run_id: "flow_attempt_output",
				graph_node_id: "output",
				status: "ready",
			});
			startNodeRun(db, nodeRunId);
			publishOutputNode(db, {
				output_node_run_id: nodeRunId,
				producer_node_run_id: "first_attempt",
				source_node_result_id: result.node_result_id,
			});
		}
		const page = await readFlowRunPage(context, "flow_attempt_output");
		expect(page?.outputs).toHaveLength(20);
		expect(page?.presentation?.outputs).toHaveLength(21);
		expect(
			page?.presentation?.outputs.find(
				(output) => output.node_run_id === "output_attempt_1",
			),
		).toMatchObject({
			output_emission_id: "output_attempt_1",
			node_run_id: "output_attempt_1",
			source_node_result_id: result.node_result_id,
			text: "Published output",
		});
	});

	it.each([
		"235672939922312384512080919979245552004822320228683630512290",
		"true",
		"null",
		'"quoted"',
	])(
		"preserves authored plain output %s without parsing it as JSON",
		async (text) => {
			const { db, attempts } = await outputFixture();
			publishNodeResult(db, {
				node_run_id: "first_attempt",
				value: { kind: "text", text },
			});
			expect((await attempts())[0]?.output).toMatchObject({
				text,
				truncated: false,
				omitted_chars: 0,
			});
		},
	);

	it("does not split a surrogate pair or undercount its omitted characters", async () => {
		const { db, attempts } = await outputFixture();
		publishNodeResult(db, {
			node_run_id: "first_attempt",
			value: { kind: "text", text: `${"a".repeat(15_999)}🌄tail` },
		});
		expect((await attempts())[0]?.output).toMatchObject({
			text: "a".repeat(15_999),
			truncated: true,
			omitted_chars: 6,
		});
	});
});
