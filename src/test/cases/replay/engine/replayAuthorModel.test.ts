import { withReplayCliHome } from "../../../tooling/replay/commands/replayCliHome";
import { ensureWorkspaceStoragePaths, loadProjectConfig, resolveModelRuntimeConfig } from "../../../../config";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { ModelRequest, ModelResponse } from "../../../../model";
import { baseScenario, captainMessage, handBuiltModelRequest, realStaticAINodeRequest } from "../../../support/replay/engine/scenarioInputHarness.support";
import { createAuthoringWaitingResponse, loadScenarioInput, redactAuthoringModelRequest } from "../../../tooling/replay/engine/scenarioInput";
import { appendAuthoringModelResponse, configuredAuthoringModel } from "../../../tooling/replay/engine/replayAuthorModel";
import { readAuthoringModelRequest, writeAuthoringModelRequest } from "../../../tooling/replay/engine/authoringModelRequest";

const roots: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "nimblings-author-model-")));
	roots.push(root);
	const directory = join(root, "example-3-parallel-audit");
	mkdirSync(directory);
	writeFileSync(join(directory, "scenario.json"), JSON.stringify(baseScenario()));
	writeFileSync(join(directory, "conversation.jsonl"), `${JSON.stringify(captainMessage())}\n`);
	const request = handBuiltModelRequest({ tools: [] }) as unknown as ModelRequest;
	const redacted = redactAuthoringModelRequest(request);
	const handoff = {
		schema_version: 1, status: "authoring_waiting_response", code: "AUTHORING_WAITING_RESPONSE",
		scenario_id: "example-3-parallel-audit", channel_kind: "captain",
		coordinate: { channel_id: "captain", turn_ordinal: 1, call_ordinal: 1 },
		actual_request: redacted, visible_tools: [], output_contract: redacted.output_contract,
	};
	const handoffPath = join(root, "authoring-waiting-response.json");
	writeFileSync(handoffPath, JSON.stringify(handoff));
	privateFixture(handoffPath, request);
	return {
		directory, request,
		options: { handoff_path: handoffPath, input_directory: directory },
	};
}

function privateFixture(handoffPath: string, request: ModelRequest): void {
	const handoff = JSON.parse(readFileSync(handoffPath, "utf8"));
	const privatePath = join(dirname(handoffPath), "authoring-model-request.json");
	writeFileSync(privatePath, JSON.stringify(request));
	writeFileSync(`${privatePath}.binding.json`, JSON.stringify({ scenario_id: handoff.scenario_id, coordinate: handoff.coordinate, request_sha256: createHash("sha256").update(JSON.stringify(request)).digest("hex") }));
}

describe("answer one exported authoring request", () => {
	it.each(["unchanged", "changed structured data", "changed rendered text"])("round-trips a real builder result without reordering its structured keys (%s)", change => {
		const { directory, options } = fixture();
		const { request } = realStaticAINodeRequest({ structured: { zeta: "first", alpha: "second" }, toolResult: { toolId: "tool:shell.exec", modelText: "Completed." } });
		const handoff = createAuthoringWaitingResponse(loadScenarioInput(directory), { actual_request: request, channel_id: "captain", channel_kind: "captain", turn_ordinal: 1, call_ordinal: 1 });
		const exported = dirname(options.handoff_path);
		writeAuthoringModelRequest(exported, handoff);
		const privatePath = join(exported, "authoring-model-request.json");
		const body = readFileSync(privatePath, "utf8");
		const parsed = JSON.parse(body) as ModelRequest;
		const result = parsed.input.find(item => item.tool_result?.toolId === "tool:shell.exec")!;
		if (change === "unchanged") {
			expect(Object.keys(result.tool_result!.structured!)).toEqual(["zeta", "alpha"]);
			expect(readAuthoringModelRequest(exported, JSON.parse(JSON.stringify(handoff)))).toEqual(request);
		} else {
			if (change === "changed structured data") result.tool_result!.structured = { zeta: "changed", alpha: "second" };
			else result.text += "\nchanged";
			const changed = JSON.stringify(parsed);
			writeFileSync(privatePath, changed);
			const bindingPath = `${privatePath}.binding.json`;
			const binding = JSON.parse(readFileSync(bindingPath, "utf8"));
			binding.request_sha256 = createHash("sha256").update(changed).digest("hex");
			writeFileSync(bindingPath, JSON.stringify(binding));
			expect(() => readAuthoringModelRequest(exported, JSON.parse(JSON.stringify(handoff)))).toThrow();
		}
	});

	it("uses a bound private request instead of sending redacted native call identities", async () => {
		const { options, request } = fixture();
		const raw = { ...request, input: [{ kind: "tool_result", role_hint: "tool", layer: "tool_results", title: "Result", text: "ok", priority: 5, tool_result: { toolCallId: "native-call-123", toolId: "tool:shell.exec", structured: { ok: true }, ok: true, modelText: "ok", contentRefs: [] } }] } as unknown as ModelRequest;
		const handoff = JSON.parse(readFileSync(options.handoff_path, "utf8"));
		handoff.actual_request = redactAuthoringModelRequest(raw);
		writeFileSync(options.handoff_path, JSON.stringify(handoff));
		const privatePath = join(dirname(options.handoff_path), "authoring-model-request.json");
		writeFileSync(privatePath, JSON.stringify(raw));
		writeFileSync(`${privatePath}.binding.json`, JSON.stringify({ scenario_id: handoff.scenario_id, coordinate: handoff.coordinate, request_sha256: createHash("sha256").update(JSON.stringify(raw)).digest("hex") }));
		const generate = vi.fn(async (sent: ModelRequest): Promise<ModelResponse> => {
			if (JSON.stringify(sent.input).includes("[REDACTED]")) throw new Error("Provider rejects redacted call_id");
			return { status: "completed", assistant_text: "done", tool_calls: [] };
		});
		await expect(generate(handoff.actual_request)).rejects.toThrow("Provider rejects redacted call_id");
		generate.mockClear();
		await expect(appendAuthoringModelResponse(options, { generate })).resolves.toMatchObject({ calls: 1 });
		expect(generate).toHaveBeenCalledExactlyOnceWith(raw);
		expect(existsSync(privatePath)).toBe(false);
		expect(existsSync(`${privatePath}.binding.json`)).toBe(false);
	});

	it.each(["request", "coordinate"])("rejects a crossed private %s without reserving a call", async crossed => {
		const { options, request, directory } = fixture();
		const handoff = JSON.parse(readFileSync(options.handoff_path, "utf8"));
		const raw = crossed === "request" ? { ...request, input: [{ ...request.input[0]!, text: "another request" }] } : request;
		const privatePath = join(dirname(options.handoff_path), "authoring-model-request.json");
		writeFileSync(privatePath, JSON.stringify(raw));
		writeFileSync(`${privatePath}.binding.json`, JSON.stringify({ scenario_id: handoff.scenario_id, coordinate: { ...handoff.coordinate, ...(crossed === "coordinate" ? { call_ordinal: 2 } : {}) }, request_sha256: createHash("sha256").update(JSON.stringify(raw)).digest("hex") }));
		const generate = vi.fn(async (): Promise<ModelResponse> => ({ status: "completed", assistant_text: "unexpected" }));
		await expect(appendAuthoringModelResponse(options, { generate })).rejects.toThrow(/private.*match/i);
		expect(generate).not.toHaveBeenCalled();
		expect(existsSync(`${directory}.model-calls.json`)).toBe(false);
	});
	it("sends the exact exported request and preserves the complete response at its coordinate", async () => {
		const { directory, request, options } = fixture();
		const response: ModelResponse = {
			status: "completed", assistant_text: "  Result\n\n",
			output_parts: [{ kind: "reasoning", summary: ["step"], encrypted_content: "opaque-reasoning" }, { kind: "assistant_text", text: "  Result\n\n", message_phase: "final_answer" }],
			tool_calls: [], stop_reason: "stop", usage: { input_tokens: 17, output_tokens: 4 },
		};
		const generate = vi.fn(async () => response);
		await appendAuthoringModelResponse(options, { generate });
		expect(generate).toHaveBeenCalledExactlyOnceWith(request);
		const lines = readFileSync(join(directory, "conversation.jsonl"), "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
		expect(lines[1]).toMatchObject({ channel_id: "captain", turn_ordinal: 1, call_ordinal: 1, content: "  Result\n\n", captured_response: response });
		expect(loadScenarioInput(directory).model_responses[0]?.response).toEqual(response);
		expect(JSON.parse(readFileSync(`${directory}.model-calls.json`, "utf8")).calls).toBe(1);
	});

	it("keeps tool arguments and output parts instead of choosing or rewriting them", async () => {
		const { directory, options } = fixture();
		const tool = { tool_call_id: "read-1", tool_id: "tool:file.read", arguments_json: { path: "notes.txt", marker: "  keep  " }, provider_metadata: { opaque: "preserve" } };
		const response: ModelResponse = { status: "completed", tool_calls: [tool], output_parts: [{ kind: "tool_call", tool_call: tool }], stop_reason: "tool_calls" };
		await appendAuthoringModelResponse(options, { generate: async () => response });
		expect(loadScenarioInput(directory).model_responses[0]?.response).toEqual(response);
	});

	it("defaults to a persisted limit of 60 attempts", async () => {
		const { directory, options } = fixture();
		writeFileSync(`${directory}.model-calls.json`, JSON.stringify({ input_directory: directory, scenario_id: "example-3-parallel-audit", calls: 60 }));
		const generate = vi.fn();
		await expect(appendAuthoringModelResponse(options, { generate })).rejects.toThrow("60/60");
		expect(generate).not.toHaveBeenCalled();
	});

	it("records explicit unlimited attempts beyond prior grants without persisting authorization", async () => {
		const first = fixture(), second = fixture();
		writeFileSync(`${first.directory}.model-calls.json`, JSON.stringify({ input_directory: first.directory, scenario_id: "example-3-parallel-audit", calls: 700, max_calls: 70 }));
		writeFileSync(`${second.directory}.model-calls.json`, JSON.stringify({ input_directory: second.directory, scenario_id: "example-3-parallel-audit", calls: 60 }));
		const generate = vi.fn(async (): Promise<ModelResponse> => { throw new Error("simulated provider failure"); });
		for (const calls of [701, 702]) {
			privateFixture(first.options.handoff_path, first.request);
			await expect(appendAuthoringModelResponse({ ...first.options, allow_unlimited: true }, { generate })).rejects.toThrow("simulated provider failure");
			expect(JSON.parse(readFileSync(`${first.directory}.model-calls.json`, "utf8"))).toMatchObject({ calls, max_calls: "unlimited" });
		}
		await expect(appendAuthoringModelResponse(first.options, { generate })).rejects.toThrow("702/60");
		await expect(appendAuthoringModelResponse(second.options, { generate })).rejects.toThrow("60/60");
		expect(generate).toHaveBeenCalledTimes(2);
		const ledger = readFileSync(`${first.directory}.model-calls.ledger.jsonl`, "utf8").trim().split("\n").map(line => JSON.parse(line));
		expect(ledger).toEqual([700, 701].map(callsBefore => expect.objectContaining({ kind: "call_limit_override", input_directory: first.directory, max_calls: "unlimited", calls_before: callsBefore })));
		expect(existsSync(`${second.directory}.model-calls.ledger.jsonl`)).toBe(false);
	});

	it("requires an unambiguous unlimited grant before transport", async () => {
		const { directory, options } = fixture();
		const generate = vi.fn();
		await expect(appendAuthoringModelResponse({ ...options, allow_unlimited: true, allow_over_60: 70 }, { generate })).rejects.toThrow("Choose");
		await expect(appendAuthoringModelResponse({ ...options, allow_unlimited: "true" as unknown as boolean }, { generate })).rejects.toThrow("boolean");
		expect(generate).not.toHaveBeenCalled();
		expect(existsSync(`${directory}.model-calls.json`)).toBe(false);
	});

	it("rejects a requested limit above 60 before sending or reserving a call", async () => {
		const { directory, options } = fixture();
		const generate = vi.fn(async (): Promise<ModelResponse> => ({ status: "completed", assistant_text: "unexpected", tool_calls: [] }));
		await expect(appendAuthoringModelResponse({ ...options, max_calls: 61 }, { generate })).rejects.toThrow(/60/);
		expect(generate).not.toHaveBeenCalled();
		expect(existsSync(`${directory}.model-calls.json`)).toBe(false);
	});

	it.each(["budget override", "directory alias"])("keeps the exhausted count when changing the %s", async change => {
		const { directory, options } = fixture();
		writeFileSync(`${directory}.model-calls.json`, JSON.stringify({ input_directory: directory, scenario_id: "example-3-parallel-audit", calls: 60 }));
		const alternateBudget = join(dirname(directory), "different-calls.json");
		const alias = join(dirname(directory), "alias");
		symlinkSync(directory, alias, "dir");
		const changed = change === "budget override" ? { ...options, budget_path: alternateBudget } : { ...options, input_directory: alias };
		const generate = vi.fn(async (): Promise<ModelResponse> => ({ status: "completed", assistant_text: "unexpected", tool_calls: [] }));
		await expect(appendAuthoringModelResponse(changed, { generate })).rejects.toThrow("60/60");
		expect(generate).not.toHaveBeenCalled();
		expect(existsSync(alternateBudget)).toBe(false);
		expect(JSON.parse(readFileSync(`${directory}.model-calls.json`, "utf8")).calls).toBe(60);
	});

	it.each(["budget override", "limit override"])("rejects the CLI %s without model access", change => {
		const { directory, options } = fixture();
		const result = spawnSync(process.execPath, [resolve("src/test/tooling/replay/commands/replayAuthorModel.ts"),
			"--handoff", change === "budget override" ? join(directory, "nonexistent-handoff.json") : options.handoff_path, "--input-directory", directory, "--project-root", directory,
			...(change === "budget override" ? ["--budget", join(dirname(directory), "alternate-budget.json")] : ["--max-calls", "61"])], { encoding: "utf8", env: { ...process.env, HTTPS_PROXY: "http://127.0.0.1:1" } });
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(change === "budget override" ? /Invalid author-model arguments/ : /60/);
		expect(existsSync(`${directory}.model-calls.json`)).toBe(false);
	});

	it("explicitly grants only this directory calls 61–70, records the grant, and refuses 71", async () => {
		const { directory, options, request } = fixture();
		writeFileSync(`${directory}.model-calls.json`, JSON.stringify({ input_directory: directory, scenario_id: "example-3-parallel-audit", calls: 60 }));
		const generate = vi.fn(async (): Promise<ModelResponse> => { throw new Error("simulated provider failure"); });
		for (let count = 61; count <= 70; count++) {
			privateFixture(options.handoff_path, request);
			await expect(appendAuthoringModelResponse({ ...options, allow_over_60: 70 }, { generate })).rejects.toThrow("simulated provider failure");
			expect(JSON.parse(readFileSync(`${directory}.model-calls.json`, "utf8"))).toMatchObject({ calls: count, max_calls: 70, input_directory: directory });
		}
		await expect(appendAuthoringModelResponse({ ...options, allow_over_60: 70 }, { generate })).rejects.toThrow("70/70");
		expect(generate).toHaveBeenCalledTimes(10);
		const ledger = readFileSync(`${directory}.model-calls.ledger.jsonl`, "utf8").trim().split("\n").map(line => JSON.parse(line));
		expect(ledger).toContainEqual(expect.objectContaining({ kind: "call_limit_override", input_directory: directory, previous_limit: 60, max_calls: 70 }));
	});

	it("requires the flag again after a grant and never grants another directory implicitly", async () => {
		const first = fixture(), second = fixture();
		for (const { directory } of [first, second]) writeFileSync(`${directory}.model-calls.json`, JSON.stringify({ input_directory: directory, scenario_id: "example-3-parallel-audit", calls: 60 }));
		const generate = vi.fn(async (): Promise<ModelResponse> => { throw new Error("simulated provider failure"); });
		await expect(appendAuthoringModelResponse({ ...first.options, allow_over_60: 70 }, { generate })).rejects.toThrow("simulated provider failure");
		await expect(appendAuthoringModelResponse(first.options, { generate })).rejects.toThrow("61/60");
		await expect(appendAuthoringModelResponse(second.options, { generate })).rejects.toThrow("60/60");
		expect(generate).toHaveBeenCalledTimes(1);
		expect(existsSync(`${second.directory}.model-calls.ledger.jsonl`)).toBe(false);
	});

	it.each([60, 71, 69.5, Number.NaN, Number.POSITIVE_INFINITY])("rejects invalid explicit raised limit %s before transport", async limit => {
		const { directory, options } = fixture();
		const generate = vi.fn();
		await expect(appendAuthoringModelResponse({ ...options, allow_over_60: limit }, { generate })).rejects.toThrow(/61.*70/);
		expect(generate).not.toHaveBeenCalled();
		expect(existsSync(`${directory}.model-calls.json`)).toBe(false);
	});

	it.each(["rename", "copy"])("refuses to reset or transfer a bound budget by directory %s", async change => {
		const { directory, options } = fixture();
		writeFileSync(`${directory}.model-calls.json`, JSON.stringify({ input_directory: directory, scenario_id: "example-3-parallel-audit", calls: 59 }));
		const generate = vi.fn(async (): Promise<ModelResponse> => { throw new Error("simulated provider failure"); });
		await expect(appendAuthoringModelResponse(options, { generate })).rejects.toThrow("simulated provider failure");
		const moved = join(dirname(directory), "moved-input");
		if (change === "rename") renameSync(directory, moved); else cpSync(directory, moved, { recursive: true });
		await expect(appendAuthoringModelResponse({ ...options, input_directory: moved, allow_over_60: 70 }, { generate })).rejects.toThrow(/bound|another input|directory/i);
		expect(generate).toHaveBeenCalledTimes(1);
		expect(JSON.parse(readFileSync(`${directory}.model-calls.json`, "utf8")).calls).toBe(60);
		expect(existsSync(`${moved}.model-calls.json`)).toBe(false);
	});

	it("shares the existing count and grant ledger through a symlink or relative alias", async () => {
		const { directory, options, request } = fixture();
		writeFileSync(`${directory}.model-calls.json`, JSON.stringify({ input_directory: directory, scenario_id: "example-3-parallel-audit", calls: 60 }));
		const alias = join(dirname(directory), "alias");
		symlinkSync(directory, alias, "dir");
		const generate = vi.fn(async (): Promise<ModelResponse> => { throw new Error("simulated provider failure"); });
		for (const path of [alias, `${directory}/../example-3-parallel-audit`]) {
			await expect(appendAuthoringModelResponse({ ...options, input_directory: path }, { generate })).rejects.toThrow("60/60");
		}
		privateFixture(options.handoff_path, request);
		await expect(appendAuthoringModelResponse({ ...options, input_directory: alias, allow_over_60: 70 }, { generate })).rejects.toThrow("simulated provider failure");
		expect(generate).toHaveBeenCalledTimes(1);
		expect(JSON.parse(readFileSync(`${directory}.model-calls.json`, "utf8")).calls).toBe(61);
		expect(existsSync(`${alias}.model-calls.json`)).toBe(false);
		expect(existsSync(`${alias}.model-calls.ledger.jsonl`)).toBe(false);
	});

	it("does not send when the required override ledger cannot be written", async () => {
		const { directory, options } = fixture();
		writeFileSync(`${directory}.model-calls.json`, JSON.stringify({ input_directory: directory, scenario_id: "example-3-parallel-audit", calls: 60 }));
		mkdirSync(`${directory}.model-calls.ledger.jsonl`);
		const generate = vi.fn();
		await expect(appendAuthoringModelResponse({ ...options, allow_over_60: 70 }, { generate })).rejects.toThrow();
		expect(generate).not.toHaveBeenCalled();
		expect(JSON.parse(readFileSync(`${directory}.model-calls.json`, "utf8")).calls).toBe(60);
	});

	it("accepts the explicit CLI parameter but refuses request 71 without model access", () => {
		const { directory, options } = fixture();
		writeFileSync(`${directory}.model-calls.json`, JSON.stringify({ input_directory: directory, scenario_id: "example-3-parallel-audit", calls: 70, max_calls: 70 }));
		const result = spawnSync(process.execPath, [resolve("src/test/tooling/replay/commands/replayAuthorModel.ts"), "--handoff", options.handoff_path, "--input-directory", directory, "--project-root", directory, "--allow-over-60", "70"], { encoding: "utf8" });
		expect(result.status).toBe(1);
		expect(result.stderr).toContain("70/70");
		expect(JSON.parse(readFileSync(`${directory}.model-calls.json`, "utf8")).calls).toBe(70);
	});

	it("counts failed attempts and refuses the next call at a persisted cap", async () => {
		const { directory, options } = fixture();
		const before = readFileSync(join(directory, "conversation.jsonl"), "utf8");
		const generate = vi.fn(async (): Promise<ModelResponse> => { throw new Error("fake service failure"); });
		await expect(appendAuthoringModelResponse({ ...options, max_calls: 1 }, { generate })).rejects.toThrow("fake service failure");
		expect(readFileSync(join(directory, "conversation.jsonl"), "utf8")).toBe(before);
		await expect(appendAuthoringModelResponse({ ...options, max_calls: 1 }, { generate })).rejects.toThrow(/limit/i);
		expect(generate).toHaveBeenCalledTimes(1);
	});

	it("does not append a failed model response and never retries", async () => {
		const { directory, options } = fixture();
		const before = readFileSync(join(directory, "conversation.jsonl"), "utf8");
		const generate = vi.fn(async (): Promise<ModelResponse> => ({ status: "failed", error: { code: "provider_unavailable", message: "fake failure", retryable: true } }));
		await expect(appendAuthoringModelResponse(options, { generate })).rejects.toThrow("Model request failed (failed; provider_unavailable).");
		expect(generate).toHaveBeenCalledTimes(1);
		expect(readFileSync(join(directory, "conversation.jsonl"), "utf8")).toBe(before);
	});

	it("rejects a stale or duplicate coordinate before making another model request", async () => {
		const { options } = fixture();
		const generate = vi.fn(async (): Promise<ModelResponse> => ({ status: "completed", assistant_text: "done", tool_calls: [] }));
		await appendAuthoringModelResponse(options, { generate });
		await expect(appendAuthoringModelResponse(options, { generate })).rejects.toThrow(/already|coordinate/i);
		expect(generate).toHaveBeenCalledTimes(1);
	});

	it("preserves a completed response across a binding validation failure without another model call", async () => {
		const { directory, request, options } = fixture();
		const scenarioPath = join(directory, "scenario.json");
		const definition = JSON.parse(readFileSync(scenarioPath, "utf8"));
		definition.channels.push({ channel_id: "editor", kind: "teammate_direct", actor_key: "editor", expected_actor_kind: "teammate", expected_teammate_id: "editor", created_by: { channel_id: "captain", turn_ordinal: 1, call_ordinal: 1, tool_call_id: "placeholder" } });
		definition.actors.push({ actor_key: "editor", expected_kind: "teammate", teammate_id: "editor" });
		writeFileSync(scenarioPath, JSON.stringify(definition));
		const response: ModelResponse = { status: "completed", assistant_text: "Unmodified commentary", tool_calls: [{ tool_call_id: "actual-create", tool_id: "tool:teammate.create", arguments_json: { id: "editor", name: "Editor", description: "Summarize", prompt: "Write summaries" } }] };
		const generate = vi.fn(async () => response);
		await expect(appendAuthoringModelResponse(options, { generate })).rejects.toThrow(/Scenario input/);
		const pendingPath = `${directory}.pending-response.json`;
		expect(JSON.parse(readFileSync(pendingPath, "utf8"))).toMatchObject({ request, response });
		const handoff = JSON.parse(readFileSync(options.handoff_path, "utf8"));
		writeFileSync(options.handoff_path, JSON.stringify({ ...handoff, actual_request: { ...request, input: [{ ...request.input[0]!, text: "Another request" }] } }));
		await expect(appendAuthoringModelResponse(options, { generate })).rejects.toThrow(/Pending response does not match/);
		writeFileSync(options.handoff_path, JSON.stringify(handoff));
		definition.channels.at(-1).created_by.tool_call_id = "actual-create";
		writeFileSync(scenarioPath, JSON.stringify(definition));
		await expect(appendAuthoringModelResponse({ ...options, max_calls: 1 }, { generate })).resolves.toMatchObject({ calls: 1 });
		expect(generate).toHaveBeenCalledTimes(1);
		expect(loadScenarioInput(directory).model_responses[0]?.response).toEqual(response);
		expect(existsSync(pendingPath)).toBe(false);
	});

	it("refuses exported tool or scenario mismatches before calling the service", async () => {
		const { options } = fixture();
		const handoff = JSON.parse(readFileSync(options.handoff_path, "utf8"));
		handoff.visible_tools = [{ id: "tool:unexported" }];
		writeFileSync(options.handoff_path, JSON.stringify(handoff));
		const generate = vi.fn();
		await expect(appendAuthoringModelResponse(options, { generate })).rejects.toThrow(/tools/i);
		expect(generate).not.toHaveBeenCalled();
	});
});


it("imports the replay backend without changing the caller home", () => {
	const { directory } = fixture();
	const result = spawnSync("bun", ["-e", `
		const home = process.env.NIMBLINGS_HOME;
		await import("./src/test/tooling/replay/engine/replayResourceSandboxBackend.ts");
		if (process.env.NIMBLINGS_HOME !== home) throw new Error("home changed");
	`], { env: { ...process.env, NIMBLINGS_HOME: directory }, encoding: "utf8" });
	expect(result.status, result.stderr).toBe(0);
});

it("reads caller model settings during authoring without registering replay projects there", async () => {
	const { directory } = fixture();
	const caller = join(dirname(directory), "caller");
	mkdirSync(caller);
	vi.stubEnv("NIMBLINGS_HOME", caller);
	const models = { default_provider_id: "openai", providers: { openai: {
		model_id: "fixture-model", auth_source: "api_key",
	} } };
	writeFileSync(join(caller, "config.json"), JSON.stringify({ models }));
	writeFileSync(
		join(caller, "credentials.json"),
		JSON.stringify({ version: 1, global: { providers: { openai: "synthetic-fixture-key" } } }),
		{ mode: 0o600 },
	);
	let temporary: string | undefined;
	await withReplayCliHome(async () => {
		temporary = process.env.NIMBLINGS_HOME;
		const paths = ensureWorkspaceStoragePaths(directory);
		expect(paths.workspaceDir.startsWith(`${temporary}/workspaces/`)).toBe(true);
		const generate = configuredAuthoringModel(directory, "captain", {
			load_config: async input => {
				const loaded = await loadProjectConfig(input);
				const config = loaded.config.models;
				if (!config.configured || !config.ok) throw new Error("missing model");
				expect(config.config.providers.openai?.modelId).toBe("fixture-model");
				expect(config.config.providers.openai?.apiKey).toBe("synthetic-fixture-key");
				throw new Error("stop before provider call");
			},
		});
		await expect(generate.generate({} as ModelRequest)).rejects.toThrow("stop before provider call");
	}, { includeCredentials: true });
	expect(process.env.NIMBLINGS_HOME).toBe(caller);
	expect(existsSync(join(caller, "workspaces"))).toBe(false);
	expect(temporary && existsSync(temporary)).toBe(false);
});

describe("configured authoring transport with an in-memory HTTP service", () => {
	it.each(["completed body", "streamed parts", "native continuation", "HTTP failure"])("uses the product adapter and environment proxy once (%s)", async mode => {
		const status = mode === "HTTP failure" ? 503 : 200;
		const { directory, options } = fixture();
		const resolved = resolveModelRuntimeConfig({ default_provider_id: "openai", providers: { openai: { model_id: "fixture-model", api_key: "synthetic-fixture-key", auth_source: "api_key", reasoning_effort: "high" } } });
		if (!resolved.ok) throw new Error("Invalid fake model config");
		// All config reads stay inside test-owned dirs; no normal config or credentials.
		const isolatedGlobalDir = join(mkdtempSync(join(tmpdir(), "nimblings-replay-global-")), "global");
		const loaded = await loadProjectConfig({ projectRoot: directory, userHome: isolatedGlobalDir, globalConfigPath: join(isolatedGlobalDir, "config.json") });
		loaded.config.models = { configured: true, ...resolved };
		const loadConfig = vi.fn(async () => loaded);
		vi.stubEnv("HTTPS_PROXY", "http://proxy.example.invalid");
		let captured: Record<string, unknown> | undefined;
		let proxy: unknown;
		const fakeFetch = vi.fn(async (ignoredUrl: Parameters<typeof fetch>[0], init?: RequestInit) => {
			captured = JSON.parse(String(init?.body)); proxy = (init as RequestInit & { proxy?: string }).proxy;
			if (mode === "native continuation" && JSON.stringify(captured).includes("[REDACTED]")) return new Response("{}", { status: 400 });
			if (mode === "streamed parts") {
				const name = (captured!.tools as { name: string }[])[0]!.name;
				return new Response([
					{ type: "response.output_item.done", item: { type: "reasoning", id: "reason-1", summary: [{ type: "summary_text", text: "Plan" }], encrypted_content: "opaque" } },
					{ type: "response.output_item.done", item: { type: "message", id: "comment-1", role: "assistant", phase: "commentary", content: [{ type: "output_text", text: "Starting now." }] } },
					{ type: "response.output_item.done", item: { type: "function_call", id: "item-1", call_id: "call-1", name, arguments: '{"command":"echo test"}' } },
					{ type: "response.completed", response: { id: "fixture-stream", status: "completed" } },
				].map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), { status });
			}
			return new Response(status === 200 ? 'data: {"type":"response.completed","response":{"id":"fixture","status":"completed","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"  raw answer\\n"}]}]}}\n\n' : '{"error":{"message":"fixture unavailable"}}', { status });
		});
		const request = { model: { provider_id: "nimblings-normalized-replay", model_id: "normalized-captain" }, input: [{ kind: "context", role_hint: "user", layer: "node_tasks", title: "Task", text: "Exact exported prompt.", priority: 5 }], tools: mode === "streamed parts" ? [{ id: "tool:shell.exec", kind: "shell", display_name: "Shell", description: "Run", input_schema: { type: "object", properties: { command: { type: "string" } } } }] : [], provenance: { session_id: "test", conversation_id: "test", turn_id: "test", actor_id: "test" } } as ModelRequest;
		const handoff = JSON.parse(readFileSync(options.handoff_path, "utf8"));
		const rawRequest: ModelRequest = { ...request, output_contract: handoff.output_contract };
		if (mode === "native continuation") rawRequest.input.push({ kind: "tool_result", role_hint: "tool", layer: "owning_actor_history", text: "ok", priority: 5, tool_result: { toolCallId: "native-http-call", toolId: "tool:shell.exec", ok: true, modelText: "ok", providerMetadata: { provider_call_id: "native-http-call", provider_tool_name: "shell_exec" } } });
		handoff.actual_request = redactAuthoringModelRequest(rawRequest);
		handoff.visible_tools = handoff.actual_request.tools;
		writeFileSync(options.handoff_path, JSON.stringify(handoff));
		privateFixture(options.handoff_path, rawRequest);
		const generate = configuredAuthoringModel(directory, "captain", { load_config: loadConfig, fetch: fakeFetch });
		const before = readFileSync(join(directory, "conversation.jsonl"), "utf8");
		if (status === 200) {
			await appendAuthoringModelResponse(options, generate);
			const response = loadScenarioInput(directory).model_responses[0]!.response;
			if (mode === "streamed parts") {
				expect(response.tool_calls).toMatchObject([{ tool_call_id: "call-1", tool_id: "tool:shell.exec", arguments_json: { command: "echo test" } }]);
				expect(response.output_parts).toMatchObject([{ kind: "reasoning", summary: ["Plan"], encrypted_content: "opaque" }, { kind: "assistant_text", text: "Starting now.", message_phase: "commentary" }, { kind: "tool_call" }]);
			} else expect(response.assistant_text).toBe("  raw answer\n");
		} else {
			await expect(appendAuthoringModelResponse(options, generate)).rejects.toThrow(/failed/i);
			expect(readFileSync(join(directory, "conversation.jsonl"), "utf8")).toBe(before);
		}
		expect(fakeFetch).toHaveBeenCalledTimes(1);
		expect(loadConfig).toHaveBeenCalledExactlyOnceWith({ projectRoot: directory });
		expect(proxy).toBe("http://proxy.example.invalid");
		expect(captured).toMatchObject({ model: "fixture-model", reasoning: { effort: "high" } });
		expect(JSON.stringify(captured)).toContain("Exact exported prompt.");
		if (mode === "native continuation") expect(captured!.input).toContainEqual(expect.objectContaining({ type: "function_call_output", call_id: "native-http-call" }));
		expect(existsSync(join(dirname(options.handoff_path), "authoring-model-request.json"))).toBe(false);
		expect(JSON.parse(readFileSync(`${directory}.model-calls.json`, "utf8")).calls).toBe(1);
	});
});

describe("capture runtime reference evidence without editing model replies", () => {
 it.each(["valid", "crossed request", "unknown source"])("imports only the actual prior result catalog (%s)", async variant => {
  const {directory,options,request}=fixture();
  const definition=JSON.parse(readFileSync(join(directory,"scenario.json"),"utf8"));definition.input_state="authoring";
  writeFileSync(join(directory,"scenario.json"),JSON.stringify(definition));
  const origin={entry_id:"origin",channel_id:"captain",turn_ordinal:1,call_ordinal:1,kind:"model_response",role:"assistant",content:null,tool_calls:[{tool_call_id:"start",tool_id:"tool:shell.exec",arguments_json:{command:"background",mode:"background"}}]};
  writeFileSync(join(directory,"conversation.jsonl"),`${JSON.stringify(captainMessage())}\n${JSON.stringify(origin)}\n`);
  const handoff=JSON.parse(readFileSync(options.handoff_path,"utf8"));handoff.coordinate.call_ordinal=2;
  writeFileSync(options.handoff_path,JSON.stringify(handoff));privateFixture(options.handoff_path,request);
  const binding={kind:"process_ref",recorded_value:"recorded-process",source:{channel_id:"captain",turn_ordinal:1,call_ordinal:1,tool_call_id:variant==="unknown source"?"guessed":"start"},result_path:["structured","process_ref"]};
  writeFileSync(join(dirname(options.handoff_path),"runtime-reference-sources.json"),JSON.stringify({request_sha256:variant==="crossed request"?"wrong":createHash("sha256").update(JSON.stringify(handoff.actual_request)).digest("hex"),coordinate:handoff.coordinate,manifest:{schema_version:1,scenario_id:handoff.scenario_id,bindings:[binding]}}));
  const call={tool_call_id:"stop",tool_id:"tool:shell.stop",arguments_json:{process_ref:"recorded-process"}};
  const response:ModelResponse={status:"completed",tool_calls:[call],output_parts:[{kind:"tool_call",tool_call:call}],assistant_text:"Preserve this reply."};
  const generate=vi.fn(async()=>response);
  if(variant!=="valid") {
   await expect(appendAuthoringModelResponse(options,{generate})).rejects.toThrow();
   expect(generate).not.toHaveBeenCalled();expect(existsSync(`${directory}.model-calls.json`)).toBe(false);
  } else {
   await appendAuthoringModelResponse(options,{generate});
   const loaded=loadScenarioInput(directory);
   expect(loaded.model_responses[1]!.response).toEqual(response);
   expect(JSON.parse(readFileSync(`${directory}.runtime-references.json`,"utf8")).bindings).toEqual([binding]);
   expect(readFileSync(join(directory,"conversation.jsonl"),"utf8")).toContain(JSON.stringify(origin));
   expect(readFileSync(join(directory,"conversation.jsonl"),"utf8")).toContain('"process_ref":"recorded-process"');
  }
 });
});
