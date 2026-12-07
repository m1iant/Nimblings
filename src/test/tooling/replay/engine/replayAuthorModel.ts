import { mergeAuthoringRuntimeReferences } from "./runtimeReferenceManifest";
import { appendFileSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { loadProjectConfig } from "../../../../config";
import { CONTEXT_COMPACTION_REQUEST_PROMPT } from "../../../../prompts";
import { createRuntimeModelProviderAdapters, generateAuxiliaryModelResponse, type ModelRequest, type ModelResponse } from "../../../../model";
import { loadScenarioInput, parseScenarioInputDocuments, type AuthoringWaitingResponse } from "./scenarioInput";
import { clearAuthoringModelRequest, readAuthoringModelRequest } from "./authoringModelRequest";

export type AuthoringModelOptions = Readonly<{
	handoff_path: string;
	input_directory: string;
	max_calls?: number;
	/** Explicit for this invocation and real input directory only; never inherited from disk. */
	allow_over_60?: number;
	/** Explicit unlimited authorization for this invocation, not persisted authority. */
	allow_unlimited?: boolean;
}>;

/** Reserve a persisted attempt before transport; a failure consumes the attempt, never a reply. */
export async function appendAuthoringModelResponse(
	options: AuthoringModelOptions,
	dependencies: { generate(request: ModelRequest): Promise<ModelResponse> },
): Promise<{ calls: number; entry_id: string }> {
	const baseMax = options.max_calls ?? 60;
	if (!Number.isSafeInteger(baseMax) || baseMax < 1 || baseMax > 60) throw new Error("Call limit must be an integer between 1 and 60.");
	const raised = options.allow_over_60;
	if (options.allow_unlimited !== undefined && typeof options.allow_unlimited !== "boolean") throw new Error("Unlimited authorization must be a boolean.");
	if (options.allow_unlimited && raised !== undefined) throw new Error("Choose a raised limit or unlimited authorization.");
	if (raised !== undefined && (!Number.isSafeInteger(raised) || raised < 61 || raised > 70)) throw new Error("Explicit raised call limit must be an integer between 61 and 70.");
	const max = options.allow_unlimited ? Infinity : raised ?? baseMax;
	const directory = realpathSync(options.input_directory);
	const scenario = loadScenarioInput(directory);
	if (scenario.scenario.input_state === "strict_ready") throw new Error("Cannot author a strict_ready Scenario.");
	const handoff = JSON.parse(readFileSync(options.handoff_path, "utf8")) as AuthoringWaitingResponse;
	const coordinate = handoff.coordinate;
	if (handoff.schema_version !== 1 || handoff.status !== "authoring_waiting_response" ||
		handoff.code !== "AUTHORING_WAITING_RESPONSE" || handoff.scenario_id !== scenario.scenario.scenario_id ||
		!coordinate || !scenario.scenario.channels.some(channel => channel.channel_id === coordinate.channel_id && channel.kind === handoff.channel_kind) ||
		![coordinate.turn_ordinal, coordinate.call_ordinal].every(value => Number.isSafeInteger(value) && value > 0)) {
		throw new Error("Handoff Scenario or coordinate does not match the authoring input.");
	}
	const publicRequest = handoff.actual_request as unknown as ModelRequest;
	if (!publicRequest || !Array.isArray(publicRequest.input) || !publicRequest.model ||
		!isDeepStrictEqual(publicRequest.tools ?? [], handoff.visible_tools) ||
		!isDeepStrictEqual(publicRequest.output_contract, handoff.output_contract)) throw new Error("Handoff request, tools or output contract mismatch.");
	if (scenario.model_responses.some(entry => entry.channel_id === coordinate.channel_id &&
		entry.turn_ordinal === coordinate.turn_ordinal && entry.call_ordinal === coordinate.call_ordinal)) {
		throw new Error("The exported coordinate already has a response.");
	}
	const conversationPath = join(directory, "conversation.jsonl");
	const before = readFileSync(conversationPath, "utf8");
	const scenarioPath = join(directory, "scenario.json");
	const scenarioBefore = readFileSync(scenarioPath, "utf8");
	// A renamed sibling still addresses the normalized Scenario counter, whose
	// recorded input_directory must match. Keep all authoring state outside input.
	const budgetPath = join(dirname(directory), `${scenario.scenario.scenario_id}.model-calls.json`);
	const pendingPath = `${directory}.pending-response.json`;
	const lock = `${budgetPath}.lock`;
	mkdirSync(lock); // A concurrent author must fail before reserving or sending anything.
	try {
		mergeAuthoringRuntimeReferences(directory, options.handoff_path, scenario, handoff);
		const budget = existsSync(budgetPath) ? JSON.parse(readFileSync(budgetPath, "utf8")) : { input_directory: directory, scenario_id: handoff.scenario_id, calls: 0 };
		if (budget.input_directory !== directory || budget.scenario_id !== handoff.scenario_id || !Number.isSafeInteger(budget.calls) || budget.calls < 0) throw new Error("Call budget belongs to another input or is invalid.");
		let response: ModelResponse;
		let request: ModelRequest;
		if (existsSync(pendingPath)) {
			const pending = JSON.parse(readFileSync(pendingPath, "utf8"));
			if (budget.calls < 1 || pending.scenario_id !== handoff.scenario_id || !isDeepStrictEqual(pending.coordinate, coordinate) || !isDeepStrictEqual(pending.handoff_request, handoff.actual_request)) throw new Error("Pending response does not match this exported request.");
			request = pending.request;
			response = pending.response;
		} else {
			if (budget.calls >= max) throw new Error(`Model call limit reached (${budget.calls}/${max}).`);
			const exportDirectory = dirname(options.handoff_path);
			request = readAuthoringModelRequest(exportDirectory, handoff);
			if (options.allow_unlimited) {
				appendFileSync(budgetPath.replace(/\.json$/, ".ledger.jsonl"), `${JSON.stringify({ kind: "call_limit_override", input_directory: directory, scenario_id: handoff.scenario_id, previous_limit: budget.max_calls ?? 60, max_calls: "unlimited", calls_before: budget.calls })}\n`, { mode: 0o600 });
				budget.max_calls = "unlimited";
			} else if (raised !== undefined && budget.max_calls !== raised) {
				appendFileSync(budgetPath.replace(/\.json$/, ".ledger.jsonl"), `${JSON.stringify({ kind: "call_limit_override", input_directory: directory, scenario_id: handoff.scenario_id, previous_limit: budget.max_calls ?? 60, max_calls: raised, calls_before: budget.calls })}\n`, { mode: 0o600 });
				budget.max_calls = raised;
			}
			budget.calls++;
			atomicWrite(budgetPath, `${JSON.stringify(budget)}\n`);
			try {
				response = await dependencies.generate(request);
				if (response.status === "completed") atomicWrite(pendingPath, `${JSON.stringify({ scenario_id: handoff.scenario_id, coordinate, request, handoff_request: handoff.actual_request, response })}\n`);
			} finally { clearAuthoringModelRequest(exportDirectory); }
		}
		if (response.status !== "completed") throw new Error(`Model request failed (${response.status}; ${response.error?.code ?? "unknown"}).`);
		const purpose = request.input.at(-1)?.title === CONTEXT_COMPACTION_REQUEST_PROMPT().title ? "context_compaction" : "conversation";
		const entry = {
			entry_id: `model-${coordinate.channel_id}-${coordinate.turn_ordinal}-${coordinate.call_ordinal}`,
			...coordinate, kind: "model_response", role: "assistant",
			...(purpose === "conversation" ? {} : { request_purpose: purpose }),
			content: response.assistant_text ?? null, tool_calls: (response.tool_calls ?? []).map(({ tool_call_id: toolCallId, tool_id: toolId, arguments_json: argumentsJson }) => ({ tool_call_id: toolCallId, tool_id: toolId, arguments_json: argumentsJson })), captured_response: response,
		};
		const entries = before.split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line));
		const nextIndex = entries.findIndex(previous => previous.channel_id === coordinate.channel_id &&
			(previous.turn_ordinal > coordinate.turn_ordinal || previous.kind === "model_response" &&
			previous.turn_ordinal === coordinate.turn_ordinal && previous.call_ordinal > coordinate.call_ordinal));
		entries.splice(nextIndex < 0 ? entries.length : nextIndex, 0, entry);
		const after = `${entries.map(value => JSON.stringify(value)).join("\n")}\n`;
		const definition = JSON.parse(scenarioBefore);
		if (definition.input_state === "design_seed") definition.input_state = "authoring";
		const scenarioAfter = `${JSON.stringify(definition, null, 2)}\n`;
		parseScenarioInputDocuments(scenarioAfter, after);
		if (readFileSync(conversationPath, "utf8") !== before || readFileSync(scenarioPath, "utf8") !== scenarioBefore) throw new Error("Conversation changed while the model was answering.");
		if (scenario.scenario.input_state === "design_seed") atomicWrite(scenarioPath, scenarioAfter);
		atomicWrite(conversationPath, after);
		rmSync(pendingPath);
		return { calls: budget.calls, entry_id: entry.entry_id };
	} finally {
		rmSync(lock, { recursive: true, force: true });
	}
}

function atomicWrite(path: string, text: string): void {
	const temporary = `${path}.${process.pid}.tmp`;
	try { writeFileSync(temporary, text, { flag: "wx", mode: 0o600 }); renameSync(temporary, path); }
	finally { rmSync(temporary, { force: true }); }
}

/** Product config and adapter own authentication. This command never handles credential files. */
export function configuredAuthoringModel(projectRoot: string, channelKind: string, dependencies: { load_config?: typeof loadProjectConfig; fetch?: (url: Parameters<typeof fetch>[0], init?: RequestInit) => Promise<Response> } = {}): { generate(request: ModelRequest): Promise<ModelResponse> } {
	return {
		async generate(exported) {
			const proxy = process.env.HTTPS_PROXY ?? process.env.https_proxy ?? process.env.ALL_PROXY ?? process.env.all_proxy;
			if (proxy && !/^https?:\/\//.test(proxy)) throw new Error("The configured authoring proxy must be an HTTP(S) URL.");
			const loaded = await (dependencies.load_config ?? loadProjectConfig)({ projectRoot: resolve(projectRoot) });
			const models = loaded.config.models;
			if (!models.configured || !models.ok) throw new Error("Product model configuration is unavailable.");
			const slot = channelKind === "captain" ? "captain_graph_generator" : "flow_runtime";
			const selection = models.config.selections[slot];
			const request: ModelRequest = {
				...exported, model: selection.model,
				inference: { ...exported.inference, reasoning_effort: selection.reasoningEffort ?? models.config.providers[selection.providerId]?.reasoningEffort },
			};
			const adapters = createRuntimeModelProviderAdapters({
				runtimeConfig: models.config, liveProviderCalls: true,
				fetch: (url, init) => (dependencies.fetch ?? fetch)(url, { ...init, proxy } as RequestInit),
			});
			return generateAuxiliaryModelResponse(adapters, { request });
		},
	};
}
