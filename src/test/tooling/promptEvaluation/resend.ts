import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadProjectConfig } from "../../../config/projectConfig";
import type { JsonValue } from "../../../core";
import type { ModelResponse } from "../../../model";
import { summarizeUsage } from "./observation";
import {
	type FrozenRequest,
	frozenRequestFromBody,
	assertOnlyPathsDiffer,
	assertResendableBody,
	replaceExactlyOnce,
	replaceToolResultsExactlyOnce,
	type ReplacementLocation,
	sha256Text,
} from "./resendRequest";
import { type FrozenSendAdapterInput, type FrozenSendResult, sendFrozenBody } from "./resendProvider";
import { fisherExactTwoSided, newcombeDifference, wilsonInterval } from "./statistics";

/**
 * Single-request resend experiment: take one recorded provider request body,
 * replace one prompt passage, send the original (arm A) and the edited body
 * (arm B) N times each to the same model, judge each reply with a fixed
 * program, and compare the arms. Tool calls in replies are judged, never
 * executed, so this measures the next step only.
 */

export type ResendVerdict = { pass: boolean; reason: string };
export type ResendJudge = (response: ModelResponse) => ResendVerdict;

export type ResendArm = "A" | "B";

export type ResendSample = {
	arm: ResendArm;
	position: number;
	sent_body_sha256?: string;
	endpoint?: string;
	status: ModelResponse["status"] | "transport_error";
	assistant_text?: string;
	tool_calls?: { tool_id: string; arguments: JsonValue }[];
	usage?: ModelResponse["usage"];
	error?: { code?: string; message: string };
	verdict?: ResendVerdict;
	judge_error?: string;
	elapsed_ms?: number;
	/** The full reply the judge saw, so the sample can be judged again later. */
	response?: ModelResponse;
};

/** Blocks of one A and one B in seeded random order, so warm-up and drift hit both arms alike. */
export function interleavedPlan(repeats: number, seed: number): ResendArm[] {
	const random = mulberry32(seed);
	const plan: ResendArm[] = [];
	for (let block = 0; block < repeats; block += 1)
		plan.push(...(random() < 0.5 ? (["A", "B"] as const) : (["B", "A"] as const)));
	return plan;
}

/**
 * Runs the plan in order and stops at the first sample that is not a
 * completed, judged reply: a model or transport failure, or a judge error.
 * Dropping such samples and carrying on would compare arms on a selected
 * subset, so the run is reported incomplete instead.
 */
export async function runArms(input: {
	plan: readonly ResendArm[];
	send: (arm: ResendArm) => Promise<FrozenSendResult>;
	judge: ResendJudge;
	onSample?: (sample: ResendSample) => void;
}): Promise<{ samples: ResendSample[]; stopped?: { position: number; reason: string } }> {
	const samples: ResendSample[] = [];
	for (const [index, arm] of input.plan.entries()) {
		const position = index + 1;
		let sample: ResendSample;
		try {
			const result = await input.send(arm);
			sample = judgeSample(sampleFromResult(arm, position, result), result.response, input.judge);
		} catch (error) {
			sample = {
				arm,
				position,
				status: "transport_error",
				error: { message: error instanceof Error ? error.message : String(error) },
			};
		}
		samples.push(sample);
		input.onSample?.(sample);
		// Fixed codes only: judge and provider messages may quote reply text and are kept in the private samples.
		const reason =
			sample.judge_error !== undefined
				? "judge_error"
				: sample.status !== "completed"
					? `${sample.status}${sample.error?.code ? ` (${sample.error.code})` : ""}`
					: undefined;
		if (reason) return { samples, stopped: { position, reason } };
	}
	return { samples };
}

/**
 * Per-arm counts always; the B−A comparison only when every planned sample
 * of both arms produced a judged reply.
 */
export function summarizeArms(samples: readonly ResendSample[], plannedPerArm: number) {
	const arm = (name: ResendArm) => {
		const all = samples.filter((sample) => sample.arm === name);
		const judged = all.filter((sample) => sample.verdict !== undefined);
		const passes = judged.filter((sample) => sample.verdict?.pass).length;
		return {
			planned: plannedPerArm,
			attempted: all.length,
			judged: judged.length,
			passes,
			failed_replies: all.filter((sample) => sample.status !== "completed").length,
			judge_errors: all.filter((sample) => sample.judge_error !== undefined).length,
			pass_rate: wilsonInterval(passes, judged.length),
			usage: summarizeUsage(all.map((sample) => ({ usage: sample.usage }))),
		};
	};
	const a = arm("A");
	const b = arm("B");
	const complete = [a, b].every((entry) => entry.judged === plannedPerArm && entry.attempted === plannedPerArm);
	return {
		complete,
		A: a,
		B: b,
		comparison: complete
			? {
					difference_b_minus_a: newcombeDifference(a.passes, a.judged, b.passes, b.judged),
					fisher_two_sided_p: fisherExactTwoSided(a.passes, a.judged, b.passes, b.judged),
				}
			: null,
	};
}

export function sampleFromResult(arm: ResendArm, position: number, result: FrozenSendResult): ResendSample {
	const response = result.response;
	return {
		arm,
		position,
		...(result.sent_body_sha256 ? { sent_body_sha256: result.sent_body_sha256 } : {}),
		...(result.endpoint ? { endpoint: result.endpoint } : {}),
		status: response.status,
		...(response.assistant_text !== undefined ? { assistant_text: response.assistant_text } : {}),
		...(response.tool_calls?.length
			? {
					tool_calls: response.tool_calls.map((call) => ({
						tool_id: call.tool_id,
						arguments: call.arguments_json,
					})),
				}
			: {}),
		...(response.usage ? { usage: response.usage } : {}),
		...(response.error ? { error: { code: response.error.code, message: response.error.message } } : {}),
		elapsed_ms: result.elapsed_ms,
		response,
	};
}

export function judgeSample(sample: ResendSample, response: ModelResponse, judge: ResendJudge): ResendSample {
	if (response.status !== "completed") return sample;
	try {
		// The judge gets a copy, so nothing it does can change the saved reply.
		const verdict = judge(structuredClone(response));
		if (typeof verdict?.pass !== "boolean" || typeof verdict.reason !== "string")
			throw new Error("Judge must return { pass: boolean, reason: string }.");
		return { ...sample, verdict };
	} catch (error) {
		// A judge failure is a tool failure, not a model failure; the sample is left unjudged.
		return { ...sample, judge_error: error instanceof Error ? error.message : String(error) };
	}
}

/**
 * The unchanged body must come back as a completed reply, from exactly the
 * frozen bytes, with the recorded input token count. Only a token mismatch
 * may be overridden, and the override is recorded.
 */
export function checkCalibration(
	result: FrozenSendResult,
	frozen: Pick<FrozenRequest, "body_text" | "recorded_usage">,
	options: { ignoreTokenMismatch?: boolean } = {},
) {
	const recorded = frozen.recorded_usage?.input_tokens;
	const observed = result.response.usage?.input_tokens;
	const completed = result.response.status === "completed";
	const sentBodyMatches = result.sent_body_sha256 === sha256Text(frozen.body_text);
	const tokensMatch = recorded !== undefined && observed !== undefined ? recorded === observed : null;
	const blocking = [
		...(completed ? [] : [`reply ${result.response.status}`]),
		...(sentBodyMatches ? [] : ["sent body differs from the frozen body"]),
	];
	const tokenProblem =
		tokensMatch === true ? undefined : tokensMatch === null ? "input tokens missing" : "input tokens differ";
	const overridden = Boolean(tokenProblem) && blocking.length === 0 && options.ignoreTokenMismatch === true;
	return {
		passed: blocking.length === 0 && (tokenProblem === undefined || overridden),
		overridden,
		problems: [...blocking, ...(tokenProblem ? [tokenProblem] : [])],
		recorded_input_tokens: recorded ?? null,
		observed_input_tokens: observed ?? null,
		input_tokens_match: tokensMatch,
		sent_body_matches_frozen: sentBodyMatches,
	};
}

/**
 * Requests, tool results and encrypted reasoning are sensitive: the output
 * directory must be outside any Git work tree, or ignored by it.
 */
export function assertPrivateOutputLocation(outDir: string): void {
	const parent = dirname(outDir);
	if (!existsSync(parent)) throw new Error(`Parent of ${outDir} does not exist.`);
	const top = spawnSync("git", ["-C", parent, "rev-parse", "--show-toplevel"], { encoding: "utf8" });
	if (top.status !== 0) return;
	const target = join(realpathSync(parent), basename(outDir));
	const ignored = spawnSync("git", ["-C", top.stdout.trim(), "check-ignore", "-q", "--no-index", target], {
		encoding: "utf8",
	});
	if (ignored.status !== 0)
		throw new Error(`${outDir} is inside the Git work tree ${top.stdout.trim()} and not ignored; choose an ignored or outside directory.`);
}

function mulberry32(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function argument(name: string) {
	const index = process.argv.indexOf(name);
	return index < 0 ? undefined : process.argv[index + 1];
}

function writePrivate(path: string, text: string): void {
	writeFileSync(path, text, { mode: 0o600 });
	chmodSync(path, 0o600);
}

async function loadFrozen(): Promise<FrozenRequest> {
	const allowHostedTools = process.argv.includes("--allow-hosted-tools");
	const dbPath = argument("--db");
	if (dbPath) {
		const modelCallId = argument("--model-call-id");
		if (!modelCallId) throw new Error("--db needs --model-call-id.");
		// Loaded lazily: the session reader needs bun:sqlite.
		const { loadFrozenRequestFromSession } = await import("./resendSession");
		return loadFrozenRequestFromSession({ dbPath: resolve(dbPath), modelCallId, allowHostedTools });
	}
	const bodyFile = argument("--body-file");
	if (!bodyFile) throw new Error("Give --db PATH --model-call-id ID, or --body-file PATH.");
	const text = readFileSync(resolve(bodyFile), "utf8");
	const body = JSON.parse(text);
	const recordedInput = argument("--recorded-input-tokens");
	const conversationId = argument("--conversation-id");
	const turnId = argument("--turn-id");
	return frozenRequestFromBody({
		source: { kind: "body_file", path: resolve(bodyFile) },
		provider_id: "openai",
		model_id: argument("--model-id") ?? String(body.model),
		body,
		body_text: text,
		explicitRouting: {
			...(conversationId ? { conversation_id: conversationId } : {}),
			...(turnId ? { turn_id: turnId } : {}),
		},
		...(recordedInput !== undefined ? { recorded_usage: { input_tokens: Number(recordedInput) } } : {}),
		allowHostedTools,
	});
}

async function adapterInput(requestTimeoutMs: number): Promise<{ adapter: FrozenSendAdapterInput; source: string }> {
	const projectRoot = argument("--project-root");
	if (!projectRoot) return { adapter: { authSource: { type: "codex_chatgpt" }, requestTimeoutMs }, source: "codex_chatgpt" };
	return projectAdapterInput(projectRoot, requestTimeoutMs);
}

export async function projectAdapterInput(projectRoot: string, requestTimeoutMs: number): Promise<{ adapter: FrozenSendAdapterInput; source: string }> {
	const loaded = await loadProjectConfig({ projectRoot: resolve(projectRoot) });
	const models = loaded.config.models;
	if (!models.configured || !models.ok) throw new Error(`Model configuration in ${projectRoot} is invalid.`);
	const provider = models.config.providers.openai;
	if (!provider) throw new Error(`No openai provider is configured in ${projectRoot}.`);
	return {
		adapter: {
			api_key_env: provider.apiKeyEnv,
			authSource:
				provider.authSource === "codex_chatgpt"
					? { type: "codex_chatgpt" }
					: provider.authSource === "api_key"
						? { type: "api_key", api_key: provider.apiKey }
						: { type: "api_key_env", api_key_env: provider.apiKeyEnv, api_key: provider.apiKey },
			usageCostRates: provider.pricing,
			requestTimeoutMs,
		},
		source: `project:${loaded.source.configPath}`,
	};
}

function toolSourceHashes(): Record<string, string> {
	const directory = dirname(new URL(import.meta.url).pathname);
	return Object.fromEntries(
		["resend.ts", "resendRequest.ts", "resendSession.ts", "resendProvider.ts", "statistics.ts"].map((file) => [
			file,
			sha256Text(readFileSync(join(directory, file), "utf8")),
		]),
	);
}

async function main(): Promise<void> {
	const out = argument("--out");
	if (!out) throw new Error("--out NEW_DIRECTORY is required.");
	const outDir = resolve(out);
	if (existsSync(outDir)) throw new Error(`Refusing to reuse ${outDir}.`);
	assertPrivateOutputLocation(outDir);
	const repeats = Number(argument("--repeats") ?? "0");
	if (!Number.isInteger(repeats) || repeats < 0) throw new Error("--repeats must be a whole number.");
	const seed = Number(argument("--seed") ?? "1");
	const requestTimeoutMs = Number(argument("--timeout-ms") ?? "300000");
	const live = process.argv.includes("--live");
	const calibrate = !process.argv.includes("--no-calibrate");
	const ignoreTokenMismatch = process.argv.includes("--ignore-calibration");
	const oldFile = argument("--replace-old");
	const newFile = argument("--replace-new");
	if (Boolean(oldFile) !== Boolean(newFile)) throw new Error("--replace-old and --replace-new go together.");
	const bodyBFile = argument("--body-b");
	const toolResultCallIds = process.argv.flatMap((value, index) => process.argv[index - 1] === "--tool-result-call-id" ? [value] : []);
	if (process.argv.includes("--tool-result-call-id") && (!toolResultCallIds.length || toolResultCallIds.some(id => !id.trim() || id.startsWith("--")) || !oldFile || !newFile))
		throw new Error("--tool-result-call-id needs a call id and --replace-old/--replace-new.");
	const allowDiff = process.argv.flatMap((value, index) => (process.argv[index - 1] === "--allow-diff" ? [value] : []));
	if (bodyBFile && oldFile) throw new Error("Give either a replacement or a whole B body, not both.");
	if (repeats > 0 && !oldFile && !bodyBFile) throw new Error("Comparing arms needs --replace-old/--replace-new or --body-b.");
	const judgePath = argument("--judge");
	if (repeats > 0 && !judgePath) throw new Error("Comparing arms needs --judge MODULE.");

	const frozen = await loadFrozen();
	let edited: { text: string; location: ReplacementLocation; locations?: ReplacementLocation[] } | undefined;
	if (oldFile && newFile) {
		const replacement = {
			old_text: readFileSync(resolve(oldFile), "utf8"),
			new_text: readFileSync(resolve(newFile), "utf8"),
		};
		if (toolResultCallIds.length) {
			const replaced = replaceToolResultsExactlyOnce(frozen.body, replacement, toolResultCallIds);
			edited = { text: JSON.stringify(replaced.body), location: replaced.locations[0]!,
				...(toolResultCallIds.length > 1 ? { locations: replaced.locations } : {}) };
		} else {
			const replaced = replaceExactlyOnce(frozen.body, replacement);
			edited = { text: JSON.stringify(replaced.body), location: replaced.location };
		}
	} else if (bodyBFile) {
		const text = readFileSync(resolve(bodyBFile), "utf8");
		const bodyB = assertResendableBody(JSON.parse(text), { allowHostedTools: process.argv.includes("--allow-hosted-tools") });
		assertOnlyPathsDiffer(frozen.body, bodyB, allowDiff);
		edited = { text, location: { path: `whole body; allowed: ${allowDiff.join(", ")}`, offset: -1 } };
	}
	const judge: ResendJudge | undefined = judgePath
		? ((await import(pathToFileURL(resolve(judgePath)).href)) as { judge: ResendJudge }).judge
		: undefined;
	if (judgePath && typeof judge !== "function") throw new Error(`${judgePath} does not export judge().`);
	const plan = interleavedPlan(repeats, seed);
	const { adapter, source: authSource } = await adapterInput(requestTimeoutMs);

	mkdirSync(outDir, { mode: 0o700 });
	chmodSync(outDir, 0o700);
	writePrivate(`${outDir}/body-A.json`, frozen.body_text);
	if (edited) writePrivate(`${outDir}/body-B.json`, edited.text);
	writePrivate(
		`${outDir}/experiment.json`,
		JSON.stringify(
			{
				source: frozen.source,
				provider_id: frozen.provider_id,
				model_id: frozen.model_id,
				body_model: frozen.body.model,
				tool_ids: frozen.tool_ids,
				routing: frozen.routing,
				recorded_usage: frozen.recorded_usage ?? null,
				body_a_sha256: sha256Text(frozen.body_text),
				body_b_sha256: edited ? sha256Text(edited.text) : null,
				replacement: edited && oldFile
					? {
							...(edited.locations ? { locations: edited.locations } : { location: edited.location }),
							...(toolResultCallIds.length > 1 ? { tool_result_call_ids: toolResultCallIds }
								: toolResultCallIds.length ? { tool_result_call_id: toolResultCallIds[0] } : {}),
							old_sha256: sha256Text(readFileSync(resolve(oldFile as string), "utf8")),
							new_sha256: sha256Text(readFileSync(resolve(newFile as string), "utf8")),
						}
					: null,
				body_b_file: bodyBFile ? { path: resolve(bodyBFile), allowed_diff: allowDiff } : null,
				judge: judgePath
					? { path: resolve(judgePath), sha256: sha256Text(readFileSync(resolve(judgePath), "utf8")) }
					: null,
				repeats_per_arm: repeats,
				seed,
				plan,
				calibrate,
				ignore_calibration_token_mismatch: ignoreTokenMismatch,
				request_timeout_ms: requestTimeoutMs,
				auth: authSource,
				tool_source_sha256: toolSourceHashes(),
				started_at: new Date().toISOString(),
			},
			null,
			2,
		),
	);
	if (!live) {
		console.log(JSON.stringify({ live: false, out: outDir, plan, tool_ids: frozen.tool_ids.length }, null, 2));
		return;
	}

	const send = (bodyText: string) => sendFrozenBody({ frozen, bodyText, adapter });
	let calibration: ReturnType<typeof checkCalibration> | undefined;
	let calibrationUsage: ModelResponse["usage"] | undefined;
	if (calibrate) {
		let result: FrozenSendResult;
		try {
			result = await send(frozen.body_text);
		} catch (error) {
			process.exitCode = 1;
			console.error(`Calibration send failed: ${error instanceof Error ? error.message : String(error)}`);
			return;
		}
		calibration = checkCalibration(result, frozen, { ignoreTokenMismatch });
		calibrationUsage = result.response.usage;
		writePrivate(
			`${outDir}/calibration.json`,
			JSON.stringify({ ...calibration, sample: sampleFromResult("A", 0, result) }, null, 2),
		);
		// Only counts and hashes go to the terminal; reply text stays in the private files.
		console.log(JSON.stringify({ calibration: { ...calibration, out: outDir } }, null, 2));
		if (!calibration.passed) {
			process.exitCode = 1;
			console.error(`Calibration failed (${calibration.problems.join("; ")}); the arms were not run.`);
			return;
		}
	}
	if (!plan.length) return;
	const { samples, stopped } = await runArms({
		plan,
		send: (arm) => send(arm === "A" ? frozen.body_text : (edited as { text: string }).text),
		judge: judge as ResendJudge,
		onSample: (sample) => appendFileSync(`${outDir}/samples.jsonl`, `${JSON.stringify(sample)}\n`, { mode: 0o600 }),
	});
	const summary = {
		...summarizeArms(samples, repeats),
		...(stopped ? { stopped } : {}),
		calibration: calibration
			? { passed: calibration.passed, overridden: calibration.overridden, problems: calibration.problems, usage: calibrationUsage ?? null }
			: null,
		finished_at: new Date().toISOString(),
	};
	writePrivate(`${outDir}/summary.json`, JSON.stringify(summary, null, 2));
	console.log(
		JSON.stringify(
			{
				complete: summary.complete,
				stopped: summary.stopped ?? null,
				A: { judged: summary.A.judged, passes: summary.A.passes, pass_rate: summary.A.pass_rate },
				B: { judged: summary.B.judged, passes: summary.B.passes, pass_rate: summary.B.pass_rate },
				comparison: summary.comparison,
				out: outDir,
			},
			null,
			2,
		),
	);
	if (!summary.complete) process.exitCode = 1;
}

if (import.meta.main) {
	await main();
}
