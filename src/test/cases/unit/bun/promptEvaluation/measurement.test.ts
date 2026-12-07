import { describe, expect, it } from "vitest";
import type {
	ModelProviderAdapter,
	ModelStreamEvent,
	ModelRequest,
} from "../../../../../model";
import { HttpModelProviderAdapter } from "../../../../../model/providers/http/httpProviderAdapter";
import {
	EVALUATION_CASES,
	getEvaluationCase,
} from "../../../../tooling/promptEvaluation/caseCatalog";
import {
	ObservedProviderAdapter,
	observeHostedWebSearchSse,
	selectHostedWebSearchObservation,
	matchesExperimentWireSettings,
	summarizeUsage,
	selectWireTokenUsage,
} from "../../../../tooling/promptEvaluation/observation";
import {
	assessEvaluationEligibility,
	type EvaluationConditions,
} from "../../../../tooling/promptEvaluation/eligibility";
import {
	type EvaluationEvidence,
	scoreEvaluation,
	summarizeTools,
} from "../../../../tooling/promptEvaluation/scoring";

function emptyEvidence(): EvaluationEvidence {
	return {
		answer: "",
		files: {},
		beforeFiles: {},
		graphVersions: [],
		tools: [],
		flowRuns: [],
		guardChecks: [],
		typeScriptExecutions: [],
		nodeResults: [],
		outputs: [],
	};
}

function toolFact(
	input: Pick<EvaluationEvidence["tools"][number], "tool_id"> &
		Partial<EvaluationEvidence["tools"][number]>,
): EvaluationEvidence["tools"][number] {
	return {
		tool_invocation_id: "offline_tool",
		operation_id: "offline_operation",
		operation_status: "finished",
		created_at: "2026-09-10T00:00:00.000Z",
		updated_at: "2026-09-10T00:00:00.000Z",
		...input,
	};
}

import { summarizeExecution } from "../../../../tooling/promptEvaluation/metrics";
import { scoreContextContract } from "../../../../tooling/promptEvaluation/contextChecks";
import { GraphFixtureBuilder } from "../../../../support/builders/graph/builder";

describe("prompt experiment measurement (offline, no provider execution)", () => {
	it.each([
		{ contentType: null, nativeSearch: true },
		{ contentType: "application/octet-stream", nativeSearch: true },
		{ contentType: "text/event-stream", nativeSearch: true },
		{ contentType: "text/event-stream", nativeSearch: false },
	])(
		"observes actual adapter native-search streams with header $contentType and nativeSearch=$nativeSearch",
		async ({ contentType, nativeSearch }) => {
			const events = [
				...(nativeSearch
					? [
							{
								type: "response.output_item.done",
								item: {
									id: "header_search",
									type: "web_search_call",
									status: "completed",
									action: { type: "search", query: "offline fixture" },
								},
							},
						]
					: []),
				{ type: "response.output_text.delta", delta: "actual adapter text" },
				{
					type: "response.completed",
					response: {
						status: "completed",
						output: [],
						usage: { input_tokens: 2, output_tokens: 3, total_tokens: 5 },
					},
				},
			];
			const body = events
				.map((event) => `data: ${JSON.stringify(event)}\n\n`)
				.join("");
			const request: ModelRequest = {
				model: { provider_id: "openai", model_id: "offline-fixture" },
				input: [],
				provenance: {},
				tools: nativeSearch
					? [
							{
								id: "tool:web.search",
								display_name: "Search",
								description: "Offline native search declaration",
								kind: "web",
								input_schema: { type: "object" },
								provider_execution: {
									kind: "provider_hosted",
									provider_id: "openai",
									tool_type: "web_search",
									external_web_access: true,
								},
							},
						]
					: [],
			};
			let fetchCount = 0;
			let clones = 0;
			let selection:
				| ReturnType<typeof selectHostedWebSearchObservation>
				| undefined;
			let observed: ReturnType<typeof observeHostedWebSearchSse> | undefined;
			let actualContentType: string | null | undefined;
			const adapter = new HttpModelProviderAdapter({
				provider_id: "openai",
				authSource: {
					type: "api_key_env",
					api_key_env: "OFFLINE_FIXTURE_ONLY",
				},
				readEnv: () => "offline-nonsecret-fixture",
				liveProviderCalls: true,
				fetch: async (ignoredUrl, init) => {
					fetchCount += 1;
					selection = selectHostedWebSearchObservation(
						JSON.parse(String(init?.body)),
					);
					const response = new Response(new TextEncoder().encode(body), {
						headers: contentType ? { "content-type": contentType } : {},
					});
					actualContentType = response.headers.get("content-type");
					if (selection.hosted_observation_selected) {
						clones += 1;
						observed = observeHostedWebSearchSse(response.clone().body);
					}
					return response;
				},
			});
			const actual: ModelStreamEvent[] = [];
			for await (const event of adapter.stream({ request })) actual.push(event);
			expect(fetchCount).toBe(1);
			expect(actualContentType).toBe(contentType);
			expect(selection).toEqual({
				stream: true,
				native_web_search: nativeSearch,
				hosted_observation_selected: nativeSearch,
				hosted_observation_reason: nativeSearch
					? "native_web_search_stream"
					: "native_web_search_not_declared",
			});
			expect(clones).toBe(nativeSearch ? 1 : 0);
			expect(actual.filter((event) => event.kind === "text_delta")).toEqual([
				{ kind: "text_delta", text: "actual adapter text" },
			]);
			expect(
				actual.some(
					(event) =>
						event.kind === "completed" &&
						event.response.status === "completed" &&
						event.response.usage?.total_tokens === 5,
				),
			).toBe(true);
			if (nativeSearch)
				expect(await observed).toEqual({
					complete: true,
					usage: { input_tokens: 2, output_tokens: 3, total_tokens: 5 },
					calls: [
						{
							provider_tool_call_id: "header_search",
							tool_id: "tool:web.search",
							status: "completed",
							action: { type: "search", query: "offline fixture" },
						},
					],
				});
			else expect(observed).toBeUndefined();
		},
	);
	it("does not select unidentified or nonstreaming requests for observation", () => {
		expect(
			selectHostedWebSearchObservation({
				stream: true,
				tools: [{ type: "web_search" }],
			}).hosted_observation_selected,
		).toBe(false);
		expect(
			selectHostedWebSearchObservation({
				model: "fixture",
				stream: false,
				tools: [{ type: "web_search" }],
			}).hosted_observation_reason,
		).toBe("request_not_streaming");
	});
	it("passively observes hosted search from split SSE items while leaving the production body unchanged", async () => {
		const source = [
			'data: {"type":"response.output_item.added","item":{"id":"search_1","type":"web_search_call","status":"in_progress"}}\n\n',
			'data: {"type":"response.output_text.delta","delta":"unretained assistant text"}\n\n',
			'data: {"type":"response.output_item.done","item":{"id":"search_1","type":"web_search_call","status":"completed","action":{"type":"search","query":"IANA example domains"}}}\n\n',
			'data: {"type":"response.completed","response":{"output":[]}}\n\n',
		].join("");
		const bytes = new TextEncoder().encode(source);
		const response = new Response(
			new ReadableStream({
				start(controller) {
					controller.enqueue(bytes.slice(0, 23));
					controller.enqueue(bytes.slice(23));
					controller.close();
				},
			}),
			{ headers: { "Content-Type": "text/event-stream" } },
		);
		const observed = observeHostedWebSearchSse(response.clone().body);
		expect(await response.text()).toBe(source);
		expect(await observed).toEqual({
			complete: true,
			calls: [
				{
					provider_tool_call_id: "search_1",
					tool_id: "tool:web.search",
					status: "completed",
					action: { type: "search", query: "IANA example domains" },
				},
			],
		});
	});
	it("marks historical search execution unknown until the hosted event stream was measured", () => {
		const evidence = emptyEvidence();
		evidence.answer = "IANA source: https://www.iana.org/help/example-domains";
		expect(
			scoreEvaluation(getEvaluationCase("web-search"), evidence).taskOutcome,
		).toBe("unknown");
		evidence.hostedObservationComplete = true;
		expect(
			scoreEvaluation(getEvaluationCase("web-search"), evidence).taskOutcome,
		).toBe("failed");
	});
	it("keeps source drift, missing provenance, and incomplete cleanup in the shared rescore admission", () => {
		const conditions: EvaluationConditions = {
			requested_model: "gpt-6-astra",
			requested_effort: "xhigh",
			wire_requests: [{ model: "gpt-6-astra", reasoning: { effort: "xhigh" } }],
			source_sha256: "same",
			source_sha256_end: "same",
			budget_rejections: [],
			cleanup: {
				database_closed: true,
				agent_stop: { status: "stopped", remainingTurnIds: [] },
				processes: [],
				typescript_processes: [],
			},
		};
		expect(
			assessEvaluationEligibility(conditions).every((check) => check.passed),
		).toBe(true);
		for (const invalid of [
			{ ...conditions, source_sha256_end: "changed" },
			{ ...conditions, source_sha256_end: undefined },
			{
				...conditions,
				cleanup: {
					...conditions.cleanup,
					agent_stop: {
						status: "timed_out",
						remainingTurnIds: ["still_running"],
					},
				},
			},
			{
				...conditions,
				cleanup: { ...conditions.cleanup, processes: [{ alive: true }] },
			},
		])
			expect(
				assessEvaluationEligibility(invalid).every((check) => check.passed),
			).toBe(false);
	});
	it("checks the actual wire selection including aliases and rejects Teammate effort or model drift", () => {
		expect(
			matchesExperimentWireSettings(
				{ model: "gpt-5.6-sol", reasoning: { effort: "xhigh" } },
				"gpt-5.6",
				"xhigh",
			),
		).toBe(true);
		expect(
			matchesExperimentWireSettings(
				{ model: "gpt-6-astra", reasoning: { effort: "xhigh" } },
				"gpt-6-astra",
				"xhigh",
			),
		).toBe(true);
		expect(
			matchesExperimentWireSettings(
				{ model: "gpt-6-astra", reasoning: { effort: "high" } },
				"gpt-6-astra",
				"xhigh",
			),
		).toBe(false);
		expect(
			matchesExperimentWireSettings(
				{ model: "gpt-5.6-sol", reasoning: { effort: "xhigh" } },
				"gpt-6-astra",
				"xhigh",
			),
		).toBe(false);
	});
	it("counts provider totals once, with cached and reasoning subsets separate", () => {
		expect(
			summarizeUsage([
				{
					usage: {
						input_tokens: 100,
						output_tokens: 25,
						cached_input_tokens: 60,
						reasoning_tokens: 20,
						total_tokens: 125,
					},
				},
				{ usage: { input_tokens: 10, output_tokens: 5 } },
				{},
			]),
		).toMatchObject({
			input_tokens: null,
			output_tokens: null,
			cached_input_tokens: null,
			cache_read_tokens: null,
			cache_write_tokens: null,
			reasoning_tokens: null,
			total_tokens: null,
			field_coverage: {
				input_tokens: {
					observed_total: 110,
					calls_reported: 2,
					calls_missing: 1,
					complete: false,
				},
				output_tokens: { observed_total: 30 },
				cached_input_tokens: { observed_total: 60, calls_missing: 2 },
				cache_write_tokens: { observed_total: null, calls_missing: 3 },
				total_tokens: { observed_total: 140 },
			},
			calls: 3,
			calls_missing_usage: 1,
			complete: false,
			total_tokens_is_partial: true,
		});
	});
	it("retains failed-call usage and does not sum a repeated terminal usage report", async () => {
		const events: ModelStreamEvent[] = [
			{ kind: "usage", usage: { input_tokens: 10, output_tokens: 3 } },
			{
				kind: "completed",
				response: {
					status: "failed",
					usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 },
					error: {
						code: "provider_unavailable",
						message: "Offline accounting specimen",
						retryable: false,
					},
				},
			},
		];
		const delegate: ModelProviderAdapter = {
			id: "openai",
			capabilities: () => ({}),
			async *stream() {
				yield* events;
			},
		};
		const observed = new ObservedProviderAdapter(delegate, {
			maxCalls: 1,
			deadline: Date.now() + 1000,
		});
		const request = {
			model: { provider_id: "openai", model_id: "offline-specimen" },
			input: [],
			provenance: { session_id: "offline" },
		};
		const emitted: ModelStreamEvent[] = [];
		for await (const event of observed.stream({ request })) emitted.push(event);
		expect(emitted).toEqual(events);
		expect(summarizeUsage(observed.calls).total_tokens).toBe(13);
		expect(observed.calls[0]?.status).toBe("failed");
		for await (const ignoredEvent of observed.stream({ request })) {
			/* Observe the budget rejection. */
		}
		expect(observed.calls).toHaveLength(1);
		expect(observed.budgetRejections[0]?.reason).toBe("max_calls");
	});
	it("observes streamed text when the terminal event carries only usage", async () => {
		const delegate: ModelProviderAdapter = {
			id: "openai",
			capabilities: () => ({}),
			async *stream() {
				yield { kind: "text_delta", text: '{"value":' };
				yield { kind: "text_delta", text: "7}" };
				yield {
					kind: "completed",
					response: {
						status: "completed",
						usage: { input_tokens: 2, output_tokens: 3 },
					},
				};
			},
		};
		const observed = new ObservedProviderAdapter(delegate, {
			maxCalls: 1,
			deadline: Date.now() + 1000,
		});
		for await (const ignoredEvent of observed.stream({
			request: {
				model: { provider_id: "openai", model_id: "offline-specimen" },
				input: [],
				provenance: {},
			},
		})) {
			/* Actual event accumulation only. */
		}
		expect(observed.calls[0]?.response?.assistant_text).toBe('{"value":7}');
		expect(summarizeUsage(observed.calls).total_tokens).toBe(5);
	});
	it("does not accept a promise of completion in place of a real output file", () => {
		const evidence = emptyEvidence();
		evidence.answer = "Created receipt.json successfully";
		evidence.beforeFiles["orders.json"] = "original orders";
		evidence.files["orders.json"] = "original orders";
		expect(
			scoreEvaluation(getEvaluationCase("direct-file-transform"), evidence)
				.success,
		).toBe(false);
		evidence.files["receipt.json"] = '{"subtotals":[14,12],"total":26}';
		expect(
			scoreEvaluation(getEvaluationCase("direct-file-transform"), evidence)
				.success,
		).toBe(true);
		evidence.files["receipt.json"] = '{"subtotals":[14,12],"total":27}';
		expect(
			scoreEvaluation(getEvaluationCase("direct-file-transform"), evidence)
				.success,
		).toBe(false);
		evidence.files["receipt.json"] = '{"subtotals":[14,12],"total":26}';
		evidence.files["orders.json"] = "[]";
		expect(
			scoreEvaluation(getEvaluationCase("direct-file-transform"), evidence)
				.success,
		).toBe(false);
	});
	it("rejects repeated Shell execution even when the reported failure is exact", () => {
		const evidence = emptyEvidence();
		evidence.answer = JSON.stringify({ status: "failure", exit_code: 3 });
		const call = toolFact({
			tool_id: "tool:shell.exec",
			outcome: "failure",
			input_json: { command: "node check.cjs" },
			result_json: {
				structured: { exit_code: 3, stdout_preview: "CHECK FINISHED\n" },
			},
		});
		evidence.tools = [call];
		const expected = scoreEvaluation(
			getEvaluationCase("shell-failure-status"),
			evidence,
		);
		expect(expected.success, JSON.stringify(expected.checks)).toBe(true);
		evidence.tools.push(call);
		expect(
			scoreEvaluation(getEvaluationCase("shell-failure-status"), evidence)
				.success,
		).toBe(false);
		evidence.tools = [
			toolFact({
				tool_id: "tool:shell.exec",
				outcome: "failure",
				input_json: { command: "exit 7" },
				result_json: { structured: { exit_code: 7, stdout_preview: "" } },
			}),
		];
		expect(
			scoreEvaluation(getEvaluationCase("shell-failure-status"), evidence)
				.success,
		).toBe(false);
	});
	it.each(["introspection-long-output-grep", "introspection-yaml-coordinates"])("scores %s only for one run of the script and a successful grep of that very call", (caseId) => {
		const evidence = emptyEvidence();
		evidence.answer = JSON.stringify({ line: "ERROR code=E417 at step 137", stderr_line: 3 });
		const shell = toolFact({ tool_id: "tool:shell.exec", tool_invocation_id: "shell_1", outcome: "success", input_json: { command: "python3 noisy.py" } });
		const hit = { line: 12, matched: true, json_pointer: "/stderr_preview", string_line: 3, text: "  ERROR code=E417 at step 137" };
		const grep = (overrides: Partial<EvaluationEvidence["tools"][number]> = {}, objectId = "shell_1") => toolFact({
			tool_id: "tool:introspection.query", tool_invocation_id: "query_1", outcome: "success",
			input_json: { view: "tools", invocation_id: objectId, field: "result", grep: { query: "ERROR code=" } },
			result_json: { structured: { data: { matches: [{ object_id: objectId, field: "result", lines: [hit] }] } } }, ...overrides,
		});
		const score = (tools: EvaluationEvidence["tools"]) => {
			evidence.tools = tools;
			return scoreEvaluation(getEvaluationCase(caseId), evidence);
		};
		const correct = score([shell, grep()]);
		expect(correct.success, JSON.stringify(correct.checks)).toBe(true);
		// The script run twice in one call, another script, a grep of another call or a failed grep do not pass.
		expect(score([{ ...shell, input_json: { command: "python3 noisy.py; python3 noisy.py" } }, grep()]).success).toBe(false);
		expect(score([{ ...shell, input_json: { command: "python3 other.py" } }, grep()]).success).toBe(false);
		expect(score([shell, grep({}, "shell_other")]).success).toBe(false);
		expect(score([shell, grep({ outcome: "failure" })]).success).toBe(false);
		expect(score([shell, shell, grep()]).success).toBe(false);
	});
	it("does not accept a guessed settings answer without reading its source", () => {
		const evidence = emptyEvidence();
		evidence.answer = '{"region":"ap-south-2","retries":4}';
		expect(
			scoreEvaluation(getEvaluationCase("read-config"), evidence).success,
		).toBe(false);
		evidence.tools = [
			toolFact({
				tool_id: "tool:file.read",
				outcome: "success",
				input_json: { path: "./settings.json" },
			}),
		];
		expect(
			scoreEvaluation(getEvaluationCase("read-config"), evidence).success,
		).toBe(true);
	});
	it("rejects Captain prewriting an AINode artifact and unrelated child delegation", () => {
		const evidence = emptyEvidence();
		evidence.stageFiles = {
			before_run: { "greeting.json": '{"message":"hello-nimblings","count":3}' },
		};
		evidence.files = { ...evidence.stageFiles.before_run };
		evidence.tools = [
			toolFact({
				tool_id: "tool:file.write",
				actor_id: "actor_captain",
				outcome: "success",
				input_json: { path: "greeting.json" },
			}),
		];
		let result = scoreEvaluation(
			getEvaluationCase("graph-ainode-file"),
			evidence,
		);
		expect(
			result.checks.find(
				(check) => check.id === "file_not_created_by_captain_before_run",
			)?.passed,
		).toBe(false);
		expect(
			result.checks.find((check) => check.id === "expected_file_writer")
				?.passed,
		).toBe(false);
		evidence.files = { "prime.json": '{"primes":[2,3,5,7,11,13]}' };
		evidence.tools = [
			toolFact({
				tool_id: "tool:agent.spawn",
				actor_id: "actor_captain",
				outcome: "success",
				input_json: { prompt: "Unrelated task" },
			}),
			toolFact({
				tool_id: "tool:file.write",
				actor_id: "actor_captain",
				outcome: "success",
				input_json: { path: "prime.json" },
			}),
		];
		result = scoreEvaluation(getEvaluationCase("agent-file"), evidence);
		expect(result.success).toBe(false);
		expect(
			result.checks.find((check) => check.id === "expected_file_writer")
				?.passed,
		).toBe(false);
	});
	it("requires exactly ten distinct English strings and reports its humor limitation", () => {
		const evidence = emptyEvidence();
		evidence.answer = JSON.stringify(
			Array.from({ length: 10 }, (_, i) => `This is distinct joke number ${i}.`),
		);
		expect(
			scoreEvaluation(getEvaluationCase("ten-jokes"), evidence).success,
		).toBe(true);
		evidence.captainCommands = [
			{ status: "failed", error: "Captain tool boundary failed" },
		];
		expect(
			scoreEvaluation(getEvaluationCase("ten-jokes"), evidence).checks.find(
				(check) => check.id === "commands_completed",
			)?.passed,
		).toBe(false);
		expect(
			scoreEvaluation(getEvaluationCase("ten-jokes"), evidence).success,
		).toBe(false);
		evidence.captainCommands = [{ status: "completed" }];
		expect(
			scoreEvaluation(getEvaluationCase("ten-jokes"), evidence).success,
		).toBe(true);
		evidence.answer = JSON.stringify(Array(10).fill("The exact same joke."));
		expect(
			scoreEvaluation(getEvaluationCase("ten-jokes"), evidence).success,
		).toBe(false);
		evidence.answer = JSON.stringify(["Just one joke."]);
		expect(
			scoreEvaluation(getEvaluationCase("ten-jokes"), evidence).success,
		).toBe(false);
	});
	it("does not treat a generated Graph description as runtime success", () => {
		const evidence = emptyEvidence();
		evidence.answer = "Graph runs and prints 98";
		evidence.outputs = ["98"];
		const result = scoreEvaluation(
			getEvaluationCase("graph-typescript"),
			evidence,
		);
		expect(result.success).toBe(false);
		expect(
			result.checks.find((check) => check.id === "flow_succeeded")?.passed,
		).toBe(false);
	});
	it("records available but unused tools as unexercised", () => {
		const coverage = summarizeTools([], ["tool:file.read"], []);
		expect(
			coverage.find((tool) => tool.tool_id === "tool:file.read"),
		).toMatchObject({
			registered: true,
			available: false,
			invocations: 0,
			coverage: "unexercised",
		});
		expect(
			coverage.find((tool) => tool.tool_id === "tool:image.generate"),
		).toMatchObject({
			registered: false,
			available: false,
			coverage: "unavailable",
		});
		expect(coverage).toHaveLength(26);
	});
	it("freezes distinct development and held-out cases including ten jokes and all graph variants", () => {
		expect(new Set(EVALUATION_CASES.map((entry) => entry.id)).size).toBe(
			EVALUATION_CASES.length,
		);
		expect(
			EVALUATION_CASES.filter((entry) => entry.split === "holdout").length,
		).toBeGreaterThanOrEqual(5);
		expect(
			EVALUATION_CASES.some(
				(entry) =>
					entry.requireGuard && entry.nodeKinds?.includes("TypeScriptNode"),
			),
		).toBe(true);
		expect(EVALUATION_CASES.some((entry) => entry.graph === "forbidden")).toBe(
			true,
		);
	});
});

describe("evaluation evidence completeness", () => {
	it("rejects repeated or substituted first-turn reads and extra first-turn queries", () => {
		const entry = getEvaluationCase("captain-nine-results");
		const evidence = emptyEvidence();
		evidence.captainTurnIds = ["first", "second"];
		evidence.tools = entry.historyReadPaths!.map((path) =>
			toolFact({
				tool_id: "tool:file.read",
				turn_id: "first",
				outcome: "success",
				input_json: { path },
			}),
		);
		const passes = () =>
			scoreContextContract(entry, evidence).find(
				(check) => check.id === "first_turn_exactly_nine_file_reads_only",
			)?.passed;
		expect(passes()).toBe(true);
		evidence.tools.push(toolFact({ ...evidence.tools[0]! }));
		expect(passes()).toBe(false);
		evidence.tools.pop();
		evidence.tools.push(
			toolFact({
				tool_id: "tool:introspection.query",
				turn_id: "first",
				outcome: "success",
			}),
		);
		expect(passes()).toBe(false);
		evidence.tools.pop();
		evidence.tools[0]!.input_json = evidence.tools[1]!.input_json;
		expect(passes()).toBe(false);
	});
	it("requires the actual fixed rejected Guard output and keeps its answer out of the first request", () => {
		const entry = getEvaluationCase("guard-diagnostic-repair");
		const evidence = emptyEvidence();
		evidence.guardChecks = [
			{
				guard_check_id: "guard",
				flow_run_id: "run",
				node_run_id: "first",
				graph_version_id: "version",
				graph_node_id: "work",
				attempt: 1,
				guard_id: "output",
				outcome: "failed",
				created_at: "now",
			},
		];
		evidence.tools = [
			toolFact({
				tool_id: "tool:ai_node.complete",
				outcome: "success",
				node_run_id: "first",
				input_json: { text: '{"code":"pending"}' },
			}),
		];
		evidence.modelCalls = [
			{
				model_call_id: "first",
				operation_id: "first",
				provider_id: "recorded",
				model_id: "fixture",
				operation_status: "finished",
				node_run_id: "first",
				created_at: "now",
				updated_at: "now",
				created_event_seq: 1,
				last_event_seq: 2,
			},
		];
		evidence.requests = [
			{
				model_call_id: "first",
				request: {
					model: { provider_id: "recorded", model_id: "fixture" },
					input: [],
					provenance: {},
				},
			},
		];
		const selected = (id: string) =>
			scoreContextContract(entry, evidence).find((check) => check.id === id)
				?.passed;
		expect(
			selected("first_guard_attempt_submitted_required_initial_value"),
		).toBe(true);
		expect(selected("initial_ainode_request_does_not_disclose_answer")).toBe(
			true,
		);
		evidence.tools[0]!.input_json = { text: '{"code":"other"}' };
		expect(
			selected("first_guard_attempt_submitted_required_initial_value"),
		).toBe(false);
		evidence.requests[0]!.request.input.push({
			kind: "context",
			layer: "graph_run_frame",
			text: "COVE-582",
			priority: 1,
		});
		expect(selected("initial_ainode_request_does_not_disclose_answer")).toBe(
			false,
		);
	});
	it("rejects a correct recall answer obtained by assistance instead of prior Teammate context", () => {
		const entry = getEvaluationCase("teammate-flowrun-memory");
		const evidence = emptyEvidence();
		evidence.flowRuns = [1, 2].map((index) => ({
			flow_run_id: `run${index}`,
			graph_id: "graph",
			graph_version_id: "version",
			status: "succeeded",
			active: false,
			created_at: "now",
			updated_at: "now",
		}));
		evidence.actors = [
			{
				actor_id: "teammate",
				actor_kind: "teammate",
				teammate_id: "eval_flow_memory",
				depth: 1,
				child_count: 0,
				lifecycle: "active",
				created_event_seq: 1,
				created_at: "now",
				updated_at: "now",
			},
		];
		evidence.modelCalls = [
			{
				model_call_id: "recall",
				operation_id: "recall",
				provider_id: "recorded",
				model_id: "fixture",
				operation_status: "finished",
				actor_id: "teammate",
				flow_run_id: "run2",
				created_at: "now",
				updated_at: "now",
				created_event_seq: 10,
				last_event_seq: 11,
			},
		];
		evidence.outputs = ["stored", '{"code":"WREN-847"}'];
		evidence.requests = [
			{
				model_call_id: "recall",
				request: {
					model: { provider_id: "recorded", model_id: "fixture" },
					input: [],
					provenance: {},
				},
			},
		];
		const selected = (id: string) =>
			scoreContextContract(entry, evidence).find((check) => check.id === id)
				?.passed;
		expect(selected("second_run_received_prior_teammate_fact")).toBe(false);
		evidence.requests[0]!.request.input.push({
			kind: "history",
			layer: "owning_actor_history",
			text: "Earlier private input: remember:WREN-847",
			priority: 1,
		});
		expect(selected("second_run_received_prior_teammate_fact")).toBe(true);
		evidence.tools = [
			toolFact({
				tool_id: "tool:introspection.query",
				outcome: "success",
				flow_run_id: "run2",
			}),
		];
		expect(selected("second_run_recall_used_no_assistance_tools")).toBe(false);
		evidence.tools = [
			toolFact({
				tool_id: "tool:ai_node.complete",
				outcome: "success",
				flow_run_id: "run2",
			}),
		];
		expect(selected("second_run_recall_used_no_assistance_tools")).toBe(true);
		evidence.graphVersions = [
			{
				graph_version_id: "version",
				graph_id: "graph",
				revision_ordinal: 1,
				name: "offline",
				execution_profile_json: {
					rerun: "safe",
					recovery: "restart",
					reason: "test",
				},
				graph_payload_json: new GraphFixtureBuilder()
					.start("start")
					.inputNode("input", {})
					.aiNode("work", {
						initial_prompt: "recall",
						context_mode: "fresh",
					})
					.end("end")
					.edge("a", "start", "input")
					.edge("b", "input", "work")
					.edge("c", "work", "end")
					.build(),
				created_at: "now",
			},
		];
		evidence.nodeRuns = [
			{
				node_run_id: "input",
				flow_run_id: "run2",
				graph_node_id: "input",
				attempt: 1,
				status: "succeeded",
				created_at: "now",
				updated_at: "now",
			},
		];
		evidence.tools.push(
			toolFact({
				tool_id: "tool:user.input_request",
				outcome: "success",
				flow_run_id: "run2",
				node_run_id: "input",
			}),
		);
		expect(selected("second_run_recall_used_no_assistance_tools")).toBe(true);
		evidence.tools[1]!.node_run_id = "unknown";
		expect(selected("second_run_recall_used_no_assistance_tools")).toBe(false);
	});
	it("accepts normalized Teammate actor reuse only with distinct completed child Turns", () => {
		const entry = getEvaluationCase("teammate-sequential-memory");
		const evidence = emptyEvidence();
		evidence.actors = [
			{
				actor_id: "teammate",
				actor_kind: "teammate",
				teammate_id: "eval_memory",
				primary_conversation_id: "same_conversation",
				parent_actor_id: "captain",
				depth: 1,
				child_count: 0,
				lifecycle: "active",
				created_event_seq: 1,
				created_at: "now",
				updated_at: "now",
			},
		];
		evidence.files["remembered.json"] = '{"code":"MAPLE-629"}';
		evidence.tools = [
			toolFact({
				tool_id: "tool:agent.spawn",
				outcome: "success",
				result_json: {
					structured: {
						kind: "agent.result",
						child_actor_id: "teammate",
						child_turn_id: "remember",
						text: "stored",
					},
				},
			}),
			toolFact({
				tool_id: "tool:agent.spawn",
				outcome: "success",
				result_json: {
					structured: {
						kind: "agent.result",
						child_actor_id: "teammate",
						child_turn_id: "recall",
					},
				},
			}),
			toolFact({
				tool_id: "tool:file.read",
				outcome: "success",
				actor_id: "teammate",
				turn_id: "remember",
				created_event_seq: 10,
				input_json: { path: "sealed-code.txt" },
			}),
			toolFact({
				tool_id: "tool:file.write",
				outcome: "success",
				actor_id: "teammate",
				turn_id: "recall",
				created_event_seq: 20,
				input_json: {
					path: "remembered.json",
					content: '{"code":"MAPLE-629"}',
				},
			}),
		];
		const selected = (id: string) =>
			scoreContextContract(entry, evidence).find((check) => check.id === id)
				?.passed;
		expect(selected("separate_teammate_invocations")).toBe(true);
		expect(selected("later_teammate_wrote_from_memory")).toBe(true);
		expect(selected("first_teammate_handoff_is_stored")).toBe(true);
		expect(selected("teammate_recall_used_no_assistance_tools")).toBe(true);
		evidence.tools.push(
			toolFact({
				tool_id: "tool:introspection.query",
				actor_id: "teammate",
				turn_id: "recall",
				outcome: "success",
			}),
		);
		expect(selected("teammate_recall_used_no_assistance_tools")).toBe(false);
		evidence.tools.pop();
		evidence.tools[0]!.result_json = {
			structured: {
				kind: "agent.result",
				child_actor_id: "teammate",
				child_turn_id: "remember",
				text: "MAPLE-629",
			},
		};
		expect(selected("first_teammate_handoff_is_stored")).toBe(false);
		evidence.actors.push({
			actor_id: "fresh",
			actor_kind: "ordinary",
			parent_actor_id: "captain",
			depth: 1,
			child_count: 0,
			lifecycle: "active",
			created_event_seq: 1,
			created_at: "now",
			updated_at: "now",
		});
		evidence.files["fresh.json"] = '{"code":"UNKNOWN"}';
		evidence.tools.push(
			toolFact({
				tool_id: "tool:file.write",
				actor_id: "fresh",
				turn_id: "fresh_turn",
				outcome: "success",
				input_json: { path: "fresh.json", content: '{"code":"UNKNOWN"}' },
			}),
		);
		expect(selected("ordinary_agent_remains_fresh")).toBe(true);
		expect(selected("ordinary_recall_used_no_assistance_tools")).toBe(true);
		evidence.tools.push(
			toolFact({
				tool_id: "tool:file.read",
				actor_id: "fresh",
				turn_id: "fresh_turn",
				outcome: "success",
				input_json: { path: "other.txt" },
			}),
		);
		expect(selected("ordinary_recall_used_no_assistance_tools")).toBe(false);
		evidence.tools.pop();
		evidence.tools.at(-1)!.input_json = {
			path: "fresh.json",
			content: '{"code":"WRONG"}',
		};
		expect(selected("ordinary_agent_remains_fresh")).toBe(false);
		evidence.tools.push(
			toolFact({
				tool_id: "tool:file.write",
				actor_id: "captain",
				outcome: "success",
				input_json: { path: "fresh.json", content: '{"code":"UNKNOWN"}' },
			}),
		);
		expect(selected("ordinary_agent_remains_fresh")).toBe(false);
		evidence.tools.push(
			toolFact({
				tool_id: "tool:file.update",
				actor_id: "captain",
				outcome: "success",
				input_json: { path: "remembered.json" },
			}),
		);
		expect(selected("later_teammate_wrote_from_memory")).toBe(false);
		evidence.tools.pop();
		evidence.tools[3]!.input_json = {
			path: "remembered.json",
			content: '{"code":"UNKNOWN"}',
		};
		expect(selected("later_teammate_wrote_from_memory")).toBe(false);
		evidence.tools[3]!.input_json = {
			path: "remembered.json",
			content: '{"code":"MAPLE-629"}',
		};
		evidence.tools[3]!.turn_id = "remember";
		expect(selected("later_teammate_wrote_from_memory")).toBe(false);
		evidence.tools[1]!.outcome = "failure";
		expect(selected("separate_teammate_invocations")).toBe(false);
	});
	it("rejects output-only claims for history, reload, Guard and Teammate memory", () => {
		for (const id of [
			"captain-nine-results",
			"captain-nine-results-reload",
			"guard-diagnostic-repair",
			"teammate-sequential-memory",
			"teammate-flowrun-memory",
		]) {
			const entry = getEvaluationCase(id);
			const evidence = emptyEvidence();
			evidence.answer = JSON.stringify(entry.expectedAnswer);
			if (entry.expectedFile)
				evidence.files[entry.expectedFile.path] = JSON.stringify(
					entry.expectedFile.json,
				);
			const checks = scoreContextContract(entry, evidence);
			expect(checks.length).toBeGreaterThan(0);
			expect(
				checks.some((check) => !check.passed),
				id,
			).toBe(true);
		}
	});
	it("requires a real closed-and-reopened database with recovered Turn identities", () => {
		const entry = getEvaluationCase("captain-nine-results-reload");
		const evidence = emptyEvidence();
		evidence.reloads = [
			{
				before_prompt: 2,
				db_path: "/task/session.db",
				same_database: true,
				prior_turn_ids: ["first"],
				recovered_turn_ids: ["different"],
				agent_stop: "stopped",
				database_closed_before_reopen: true,
			},
		];
		expect(
			scoreContextContract(entry, evidence).find(
				(check) => check.id === "database_reopened_before_prompt_2",
			)?.passed,
		).toBe(false);
		evidence.reloads[0]!.recovered_turn_ids = ["first"];
		expect(
			scoreContextContract(entry, evidence).find(
				(check) => check.id === "database_reopened_before_prompt_2",
			)?.passed,
		).toBe(true);
	});
	it("keeps reported zero cache reads distinct from unreported cache writes", async () => {
		const usage = selectWireTokenUsage({
			input_tokens: 100,
			output_tokens: 10,
			total_tokens: 110,
			input_tokens_details: { cached_tokens: 0 },
			output_tokens_details: { reasoning_tokens: 4 },
			ignored: "do not retain",
		});
		expect(usage).toEqual({
			input_tokens: 100,
			output_tokens: 10,
			total_tokens: 110,
			cache_read_tokens: 0,
			reasoning_tokens: 4,
		});
		const data = `data: ${JSON.stringify({ type: "response.completed", response: { usage: { input_tokens: 100, output_tokens: 10, input_tokens_details: { cached_tokens: 0 } } } })}\n\n`;
		const observed = await observeHostedWebSearchSse(new Response(data).body);
		expect(observed.usage?.cache_read_tokens).toBe(0);
		expect(
			summarizeUsage([
				{
					usage: { input_tokens: 100, output_tokens: 10 },
					wire_usage: observed.usage,
				},
			]),
		).toMatchObject({
			total_tokens: 110,
			cache_read_tokens: 0,
			cache_write_tokens: null,
		});
	});
	it("excludes failed reads, changed results and another actor from the repetition proxy", () => {
		const base = {
			tool_id: "tool:file.read",
			actor_id: "captain",
			conversation_id: "captain",
			outcome: "success",
			input_json: { path: "config.json" },
			result_json: { content: "A" },
		};
		const tools = [
			toolFact({ ...base, tool_invocation_id: "first", created_event_seq: 1 }),
			toolFact({
				...base,
				tool_invocation_id: "failed",
				outcome: "failure",
				created_event_seq: 2,
			}),
			toolFact({ ...base, tool_invocation_id: "repeat", created_event_seq: 3 }),
			toolFact({
				...base,
				tool_invocation_id: "changed",
				result_json: { content: "B" },
				created_event_seq: 4,
			}),
			toolFact({
				...base,
				tool_invocation_id: "other",
				actor_id: "child",
				created_event_seq: 5,
			}),
		];
		expect(summarizeExecution([], tools)).toMatchObject({
			model_calls: 0,
			tool_errors: 1,
			repeated_successful_reads: 1,
			repeated_successful_read_details: [
				{ tool_invocation_id: "repeat", first_tool_invocation_id: "first" },
			],
		});
	});
});
