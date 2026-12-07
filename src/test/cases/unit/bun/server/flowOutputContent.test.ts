import { readFlowRunPageWithSummaryParity as readFlowRunPage } from "../../../../support/fixtures/server/flowSummaryParity";
import { Buffer } from "node:buffer";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import type { JsonValue } from "../../../../../core";

import type { AppServerContext } from "../../../../../server/bootstrap/contextTypes";
import { readableFlowRunOutputContent } from "../../../../../server/flowRuns/flowOutputContent";
import { handleAppServerNodeHttpRequest } from "../../../../../server/http/server";
import {
	createNodeRun,
	publishOutputNode,
	publishNodeResult,
	startNodeRun,
} from "../../../../../storage";
import { buildOutputDraftGraph } from "../../../../support";
import {
	createRunningGraphNodeFixture,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const SESSION_ID = "session_output_content";
const FLOW_RUN_ID = "flow_output_content";
const OUTPUT_ID = "node_output_content";
const structuredOutputs: JsonValue[] = [null, false, 0, [], {}, { items: [{ name: "Tea", qty: 12 }], confirmed: false, note: null }];

describe("FlowRun full output content", () => {
	it("reads a complete JSON NodeResult through its exact Run and result id", async () => {
		const context = await outputContext(() => ({ kind: "json", value: {
			credentials: { access_token: "HIDDEN" },
			items: Array.from({ length: 260 }, (_, index) => ({ index, note: "Readable business value" })),
		} }));
		const page = await readFlowRunPage(context, FLOW_RUN_ID);
		const result = page?.node_results.find((item) => item.node_result_id === "result_output_content");
		const emission = page?.output_node_emissions.find((item) => item.source_node_result_id === result?.node_result_id);
		const attempt = page?.presentation?.visits.flatMap((visit) => visit.attempts)
			.find((item) => item.output?.node_result_id === result?.node_result_id)?.output;
		expect(result?.result_preview.truncated).toBe(true);
		expect(attempt?.truncated).toBe(true);
		expect(result?.content_url).toBe(`/sessions/${SESSION_ID}/flow-runs/${FLOW_RUN_ID}/node-results/result_output_content/content`);
		expect(attempt?.content_url).toBe(result?.content_url);
		expect(emission?.value_kind).toBe("json");
		expect(emission?.content_url).toBe(contentPath());
		expect(emission?.output_preview.text).toContain('"access_token": "HIDDEN"');
		const before = totalChanges(context);
		const full = await dispatch(context, result!.content_url!);
		expect(full).toMatchObject({ status: 200, headers: { "cache-control": "private, no-store" } });
		const parsed = JSON.parse(full.body);
		expect(parsed.items).toHaveLength(260);
		expect(parsed.items[259]).toEqual({ index: 259, note: "Readable business value" });
		expect(parsed.credentials).toEqual({ access_token: "HIDDEN" });
		expect(result?.result_preview.text).toContain('"access_token": "HIDDEN"');
		for (const path of [
			result!.content_url!.replace(SESSION_ID, "another_session"),
			result!.content_url!.replace(FLOW_RUN_ID, "another_run"),
			result!.content_url!.replace("result_output_content", "another_result"),
		]) expect(await dispatch(context, path)).toMatchObject({ status: 404, body: "Node result not found." });
		expect((await dispatch(context, result!.content_url!, "POST")).status).toBe(405);
		expect(totalChanges(context)).toBe(before);
	});

	it("serves complete UTF-8 text exactly as written, with read-only ownership checks", async () => {
		let written = "";
		const context = await outputContext((projectRoot) => ({
			kind: "text",
			text: written = [
				"a".repeat(15_990),
				`api_key="${"CROSS_BOUNDARY_SECRET".repeat(1_200)}\nMULTILINE_SECRET_TAIL"`,
				"Readable business result. ".repeat(3_000),
				`Report: ${projectRoot}/reports/result.txt`,
				"Reference: /Users/private-person/elsewhere/external.txt",
				"Angle reference: </Users/private-person/reports/angle.txt>",
				"Link: https://reader:URL_PASSWORD@example.com/result?access_token=URL_TOKEN&view=full",
				"Authorization: Bearer HEADER_SECRET",
				"<script>Plain business text.</script>",
				"COMPLETE_RESULT_TAIL 🌄",
			].join("\n"),
		}));
		const before = totalChanges(context);
		const response = await dispatch(context, contentPath());
		expect(response.status).toBe(200);
		expect(response.headers).toMatchObject({
			"content-type": "text/plain; charset=utf-8",
			"content-length": String(Buffer.byteLength(response.body, "utf8")),
			"cache-control": "private, no-store",
			"x-content-type-options": "nosniff",
		});
		expect(response.body.length).toBeGreaterThan(64_000);
		// Paths, links and credential-shaped values are the node's own output: nothing is rewritten.
		expect(response.body).toBe(written);
		expect(response.body).toContain(`Report: ${context.projectRoot}/reports/result.txt`);
		expect(response.body).toContain("Link: https://reader:URL_PASSWORD@example.com/result?access_token=URL_TOKEN&view=full");

		for (const path of [
			contentPath("session_other"),
			contentPath(SESSION_ID, "flow_other"),
			contentPath(SESSION_ID, FLOW_RUN_ID, "output_missing"),
		]) {
			const missing = await dispatch(context, path);
			expect(missing).toMatchObject({ status: 404, body: "Output not found." });
		}
		const denied = await dispatch(context, contentPath(), "POST");
		expect(denied.status).toBe(405);
		expect(JSON.parse(denied.body)).toMatchObject({ allowed_methods: ["GET"] });
		expect((await dispatch(context, contentPath())).body).toBe(response.body);
		expect(totalChanges(context)).toBe(before);
	});

	it("serves an AINode result whole: its text, then all of its data as one JSON block", async () => {
		const issues = Array.from({ length: 200 }, (_, index) => ({ id: `F04-${index}`, fix: "Name the facility that can really do it. ".repeat(3) }));
		const context = await outputContext(() => ({ kind: "json", value: {
			text: "REVISE — two facilities still lack a real process.",
			data: { verdict: "REVISE", issues, credentials: { access_token: "DATA_SECRET" }, nested: { payload: { password: "NESTED_DATA_SECRET", note: "kept" } } },
		} }));
		const page = await readFlowRunPage(context, FLOW_RUN_ID);
		const attempt = page?.presentation?.visits.flatMap((visit) => visit.attempts)
			.find((item) => item.output?.node_result_id === "result_output_content")?.output;
		const full = await dispatch(context, attempt!.content_url!);
		expect(full.status).toBe(200);
		const [text, block] = full.body.split("\n\n```json\n");
		expect(text).toBe("REVISE — two facilities still lack a real process.");
		expect(block?.endsWith("\n```")).toBe(true);
		expect(JSON.parse(block!.slice(0, -4))).toEqual({ verdict: "REVISE", issues, credentials: { access_token: "DATA_SECRET" }, nested: { payload: { password: "NESTED_DATA_SECRET", note: "kept" } } });
		expect(full.body).toContain('"id": "F04-199"');
		expect(attempt?.truncated).toBe(true);
		expect(full.body.startsWith(attempt!.text)).toBe(true);
		// The OutputNode that publishes this result shows the same whole content.
		const published = page?.presentation?.outputs[0];
		const emission = page?.output_node_emissions[0];
		expect((await dispatch(context, published!.content_url!)).body).toBe(full.body);
		expect(published?.truncated).toBe(true);
		expect(full.body.startsWith(published!.text)).toBe(true);
		expect(emission?.output_preview.truncated).toBe(true);
		expect(emission?.output_preview.omitted_chars).toBe(full.body.length - emission!.output_preview.text.length);
		expect(full.body.startsWith(emission!.output_preview.text)).toBe(true);
	});

	it("renders the complete structured business result while preserving business payload fields", async () => {
		const context = await outputContext(() => ({
			kind: "json",
			value: {
				answer: "Landscape",
				chapters: Array.from({ length: 250 }, (_, index) => ({
					title: `Chapter ${index + 1}`,
					body: "Readable chapter body. ".repeat(20),
				})),
				nested: { a: { b: { c: { d: { e: { f: { answer: "Deep business value" } } } } } } },
				credentials: { access_token: "NESTED_SECRET" },
				payload: { business_result: "Complete delivery", access_token: "PAYLOAD_SECRET" },
				passwordless: "Allowed business field",
			},
		}));
		const before = totalChanges(context);
		const response = await dispatch(context, contentPath());
		expect(response.status).toBe(200);
		expect(response.body).toContain('"answer": "Landscape"');
		expect(response.body).toContain('"title": "Chapter 250"');
		expect(response.body).toContain('"answer": "Deep business value"');
		expect(response.body).toContain('"passwordless": "Allowed business field"');
		expect(response.body).toContain('"business_result": "Complete delivery"');
		expect(response.body.length).toBeGreaterThan(64_000);
		expect(response.body).toContain('"access_token": "NESTED_SECRET"');
		expect(response.body).toContain('"access_token": "PAYLOAD_SECRET"');
		expect(response.body).not.toContain("omitted]");
		expect(totalChanges(context)).toBe(before);
	});

	it.each(structuredOutputs)(
		"preserves JSON type through both published output and node-result previews (%j)", async value => {
			const context = await outputContext(() => ({kind: "json", value}));
			const page = await readFlowRunPage(context, FLOW_RUN_ID);
			const output = page?.presentation?.outputs[0];
			expect(output).toMatchObject({value_kind:"json", truncated:false});
			expect(JSON.parse(output!.text)).toEqual(value);
			const attempt = page?.presentation?.visits.find(visit => visit.graph_node_id === "ai_complete")?.attempts[0]?.output;
			expect(attempt).toMatchObject({value_kind:"json", truncated:false});
			expect(JSON.parse(attempt!.text)).toEqual(value);
		});

	it("keeps JSON valid in previews and provides the complete structured output after the preview limit", async () => {
		const context = await outputContext(() => ({kind:"json", value:{payload:{password:"HIDDEN", note:"Allowed"}, items:Array.from({length:300},(_,i)=>({name:`Item ${i}`,description:"Detail ".repeat(25)}))}}));
		const page = await readFlowRunPage(context, FLOW_RUN_ID);
		const output = page?.presentation?.outputs[0];
		expect(output?.truncated).toBe(true);
		expect(output?.content_url).toBeTruthy();
		const full = await dispatch(context, output!.content_url!);
		const parsed = JSON.parse(full.body);
		expect(parsed.payload).toEqual({password:"HIDDEN",note:"Allowed"});
		expect(parsed.items).toHaveLength(300);
		const small = await outputContext(() => ({kind:"json", value:{password:"HIDDEN",confirmed:false}}));
		const smallPage = await readFlowRunPage(small,FLOW_RUN_ID);
		expect(JSON.parse(smallPage!.presentation!.outputs[0]!.text)).toEqual({password:"HIDDEN",confirmed:false});
	});

	it("preserves JSON only when the source NodeResult is structured, and keeps plain prose intact", () => {
		const prose = "Landscape\nFinal explanation 🌄";
		expect(readableFlowRunOutputContent(JSON.stringify(prose), "json")).toBe(prose);
		expect(readableFlowRunOutputContent(JSON.stringify(prose), "text")).toBe(JSON.stringify(prose));
		expect(readableFlowRunOutputContent(prose, "text")).toBe(prose);
		expect(readableFlowRunOutputContent(prose)).toBe(prose);
		expect(readableFlowRunOutputContent('{"orientation":"Landscape"}', "json")).toBe(JSON.stringify({ orientation: "Landscape" }, null, 2));
		expect(readableFlowRunOutputContent('{"orientation":"Landscape"}', "text")).toBe('{"orientation":"Landscape"}');
	});

	it("keeps a digit-only text output verbatim", async () => {
		const digits = "235672939922312384512080919979245552004822320228683630512290";
		const context = await outputContext(() => ({ kind: "text", text: digits }));
		const response = await dispatch(context, contentPath());
		expect(response.status).toBe(200);
		expect(response.body).toBe(digits);
		expect(readableFlowRunOutputContent(digits, "text")).toBe(digits);
		expect(readableFlowRunOutputContent(digits)).toBe(digits);
	});

	it("keeps true / null / quoted / decimal text outputs verbatim", () => {
		for (const text of ["true", "null", '"quoted"', "0.0000001", "12345678901234567890", "[1, 2]"]) {
			expect(readableFlowRunOutputContent(text, "text")).toBe(text);
			expect(readableFlowRunOutputContent(text, "artifact")).toBe(text);
		}
	});

	it("keeps credential-shaped text, multiline quoted values and links verbatim", () => {
		const source = [
			`password="FIRST_SECRET\n${"QUOTED_SECRET".repeat(2_000)}\nLAST_SECRET"`,
			"Public prose Authorization: Bearer INLINE_BEARER_SECRET",
			"https://user:URL_PASS@example.com/result?token=QUERY_SECRET&view=full",
			'fetch(root+"/data/industry/current/manifest.json")',
		].join("\n");
		expect(readableFlowRunOutputContent(source, "text")).toBe(source);
		expect(readableFlowRunOutputContent(JSON.stringify({ source }), "json")).toBe(JSON.stringify({ source }, null, 2));
	});
});

async function outputContext(
	makeValue: (projectRoot: string) => Parameters<typeof publishNodeResult>[1]["value"],
): Promise<AppServerContext> {
	const db = await openTempSessionDb(SESSION_ID);
	await createRunningGraphNodeFixture(db, {
		graphVersionId: "snapshot_output_content",
		flowRunId: FLOW_RUN_ID,
		nodeRunId: "producer_output_content",
		graphNodeId: "ai_complete",
		draft: buildOutputDraftGraph(),
	});
	const result = publishNodeResult(db, {
		node_result_id: "result_output_content",
		node_run_id: "producer_output_content",
		value: makeValue(db.session.project_root),
	});
	createNodeRun(db, {
		node_run_id: OUTPUT_ID,
		flow_run_id: FLOW_RUN_ID,
		graph_node_id: "output",
		status: "ready",
	});
	startNodeRun(db, OUTPUT_ID);
	publishOutputNode(db, {
		output_node_run_id: OUTPUT_ID,
		producer_node_run_id: "producer_output_content",
		source_node_result_id: result.node_result_id,
	});
	return { db, sessionId: SESSION_ID, projectRoot: db.session.project_root } as AppServerContext;
}

function contentPath(
	sessionId = SESSION_ID,
	flowRunId = FLOW_RUN_ID,
	outputId = OUTPUT_ID,
): string {
	return `/sessions/${sessionId}/flow-runs/${flowRunId}/outputs/${outputId}/content`;
}

async function dispatch(context: AppServerContext, path: string, method = "GET") {
	const request = Object.assign(Readable.from([]), {
		method, url: path, headers: {},
	}) as IncomingMessage;
	const result = { status: 0, headers: {} as Record<string, string>, body: "" };
	const response = {
		writeHead(status: number, headers: Record<string, string>) {
			result.status = status;
			result.headers = headers;
		},
		end(body: string) { result.body = body; },
	} as unknown as ServerResponse;
	await handleAppServerNodeHttpRequest(context, request, response);
	return result;
}

function totalChanges(context: AppServerContext): number {
	return (context.db.sqlite.prepare("SELECT total_changes() AS value").get() as { value: number }).value;
}
