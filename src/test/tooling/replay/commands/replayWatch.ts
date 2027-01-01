import { withReplayCliHome } from "./replayCliHome";
import { ensureWorkspaceStoragePaths } from "../../../../config";
import { assertQuestionnaireSupported } from "../engine/waitObserver";
import { attachReplayWatchLiveDiagnostics, markReplayWatchCleanup } from "./replayWatchLiveDiagnostics";
import { ReplayPageActionGateRegistry } from "./replayPageActionGate";
import { executeReplayPreviewConfirm, consumeReplayBatch2HeldCommand } from "./replayWatchBatch2";
import { executeReplayBatch1Command } from "./replayWatchBatch1";
import { isExtendedActionKind } from "../engine/scenarioExtendedContracts";
import { executeExtendedVisibleCommand, showExternalReplayEvent } from "./replayWatchExtended";
import { ReplayWatchConversation } from "./replayWatchConversation";
import { readPublishedGraphPreviewVersion } from "../engine/publishedPreview";
import { testTime } from "../../../support/common/testTime";
import type { LoadedScenarioInput } from "../engine/scenarioInput";
import { isChannelConversationReference, isChannelTurnReference } from "../engine/scenarioAsyncContracts";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

import react from "@vitejs/plugin-react";
import {
	chromium,
	type Browser,
	type Page,
} from "@playwright/test";
import { createServer as createViteServer, type ViteDevServer } from "vite";
import { appServerForwardPlugin } from "../../../../launcher/appServerForward";

import { runReplayCli } from "../engine/cli";
import {
	executeReplayAttempt,
	exportProductDbSnapshot,
	type AppServerRequest,
	type ScenarioActionResult,
} from "../engine/runtime";
import type { WebUIAction } from "../webuiActionSchema";
import {
	captureReplayWatchTeammates,
	restoreReplayWatchTeammates,
	type ReplayWatchTeammateFiles,
} from "./replayWatchTeammates";

export type ReplayWatchSpeed = "manual" | "slow" | "normal" | "fast";

/** The product's browser-local theme choice; replay only presets it. */
export type ReplayTheme = "classic" | "notebook";
export const REPLAY_THEME_STORAGE_KEY = "nimblings:theme";

/** A mounted connected Session has no connection warning in the current UI. */
export async function waitForReplayWatchLive(page: Page, timeoutMs = testTime(8_000)) {
	const diagnostics = await attachReplayWatchLiveDiagnostics(page);
	try {
		await page.locator(".content-surface").waitFor({ timeout: timeoutMs });
		await page.locator(".live-pill").waitFor({ state: "detached", timeout: timeoutMs });
	} catch (cause) {
		let snapshot: string;
		try { snapshot = JSON.stringify(diagnostics.snapshot()); } catch { throw cause; }
		const error = new Error(`${cause instanceof Error ? cause.message : String(cause)}\nReplay connection diagnostics: ${snapshot}`, { cause });
		if (cause instanceof Error) error.name = cause.name;
		throw error;
	}
}

export function parseReplayTheme(value: string | undefined): ReplayTheme {
	const theme = value ?? "classic";
	if (theme !== "classic" && theme !== "notebook") {
		throw new Error(`Invalid --theme ${JSON.stringify(theme)}; expected classic or notebook.`);
	}
	return theme;
}

/**
 * Runs before any page script on every document of the context, but writes
 * only on the product origin (generated applications share the context) and
 * only into an empty slot, so a theme changed in the watched window survives
 * reloads.
 */
export function replayThemeInitScript(theme: ReplayTheme, productOrigin: string) {
	const key = JSON.stringify(REPLAY_THEME_STORAGE_KEY);
	return {
		content: `try { if (window.location.origin === ${JSON.stringify(productOrigin)} && window.localStorage.getItem(${key}) === null) window.localStorage.setItem(${key}, ${JSON.stringify(theme)}); } catch {}`,
	};
}

export type ReplayWatchOptions = Readonly<{
	scenarioId: string;
	runId: string;
	inputRoot: string;
	artifactRoot: string;
	speed: ReplayWatchSpeed;
	theme: ReplayTheme;
}>;

const SPEED_DELAYS_MS: Readonly<
	Record<Exclude<ReplayWatchSpeed, "manual">, number>
> = {
	slow: 3_000,
	normal: 1_200,
	fast: 350,
};
const RUNTIME_DELAYS_MS: Readonly<Record<ReplayWatchSpeed, number>> = {
	manual: 1_600,
	slow: 1_600,
	normal: 700,
	fast: 180,
};
const TYPING_DURATIONS_MS: Readonly<Record<ReplayWatchSpeed, number>> = {
	manual: 2_400,
	slow: 2_400,
	normal: 1_100,
	fast: 320,
};
const DEFAULT_PROJECT_ROOT = resolve(
	fileURLToPath(new URL("../../../../../", import.meta.url)),
);
const CAPTAIN_RESPONSE_SELECTOR =
	".message-list .conversation-turn.assistant, .message-list .transcript-tool-row";

const HELP = `Usage:
  bun src/test/tooling/replay/commands/replayWatch.ts --scenario <scenario-id> [options]

Options:
  --speed manual|slow|normal|fast   Playback speed (default: normal)
  --theme classic|notebook         Browser theme preset before the first page load (default: classic)
  --run-id <id>                    Optional unique run ID
  --input-root <path>              Default: src/test/data/scenarios
  --artifact-root <path>           Default: artifacts/test-runs
  --help                           Show this help

While running:
  Enter / next     advance one boundary in manual mode
  speed <preset>   change speed for subsequent boundaries
  close             close the retained final window and clean up
  Ctrl-C            cancel at the next safe boundary and clean up
`;

export function parseReplayWatchOptions(
	argv: readonly string[],
	projectRoot = DEFAULT_PROJECT_ROOT,
): ReplayWatchOptions | "help" {
	if (argv.includes("--help")) return "help";
	const allowed = new Set([
		"--scenario",
		"--run-id",
		"--input-root",
		"--artifact-root",
		"--speed",
		"--theme",
	]);
	const values = new Map<string, string>();
	for (let index = 0; index < argv.length; index += 2) {
		const key = argv[index];
		const value = argv[index + 1];
		if (
			!key ||
			!allowed.has(key) ||
			!value ||
			value.startsWith("--") ||
			values.has(key)
		) {
			throw new Error(`Invalid replay-watch arguments.\n\n${HELP}`);
		}
		values.set(key, value);
	}
	if (argv.length % 2 !== 0) {
		throw new Error(`Invalid replay-watch arguments.\n\n${HELP}`);
	}
	const scenarioId = values.get("--scenario")?.trim() ?? "";
	if (!scenarioId) throw new Error(`--scenario is required.\n\n${HELP}`);
	const speed = (values.get("--speed") ?? "normal") as ReplayWatchSpeed;
	if (!isReplayWatchSpeed(speed)) {
		throw new Error(`Invalid --speed ${JSON.stringify(speed)}.\n\n${HELP}`);
	}
	const theme = parseReplayTheme(values.get("--theme"));
	return Object.freeze({
		scenarioId,
		runId: values.get("--run-id") ?? defaultRunId(scenarioId, theme),
		inputRoot: resolve(
			projectRoot,
			values.get("--input-root") ?? "src/test/data/scenarios",
		),
		artifactRoot: resolve(
			projectRoot,
			values.get("--artifact-root") ?? "artifacts/test-runs",
		),
		speed,
		theme,
	});
}

export type ReplayWatchGraphSelector = Readonly<{
	graph_binding_id: string;
	graph_node_id: string;
}>;

export type ReplayWatchFlowRunTarget = Readonly<{
	graph_binding_id: string;
	type: "preview" | "graph_version";
}>;

/**
 * The node's Conversation page while the node is in its room: the AINode's own Conversation, or its
 * Teammate's tab when the node runs in that Teammate's Conversation. Its composer and questionnaire
 * send the node's own commands (/ai-nodes/:node_run_id/messages, /input-requests/:id/answer).
 */
export function aiNodeConversationSelector(graphNodeId: string): string {
	return `.conversation-page[data-graph-node-id=${JSON.stringify(graphNodeId)}]`;
}

export function directAINodeGraphSelector(
	action: unknown,
): ReplayWatchGraphSelector | null {
	if (!isRecord(action)) return null;
	if (
		action.kind !== "conversation.message.submit" &&
		action.kind !== "input.answer"
	) {
		return null;
	}
	return findGraphNodeSelector(action.target);
}

export function flowRunTarget(
	action: unknown,
): ReplayWatchFlowRunTarget | null {
	if (!isRecord(action) || action.kind !== "graph.run.start") return null;
	const target = action.target;
	if (!isRecord(target) || !isRecord(target.ref)) return null;
	if (
		(target.ref.type !== "preview" && target.ref.type !== "graph_version") ||
		typeof target.ref.graph_binding_id !== "string"
	) {
		return null;
	}
	return Object.freeze({
		type: target.ref.type,
		graph_binding_id: target.ref.graph_binding_id,
	});
}

export function replayWatchDelayMs(speed: ReplayWatchSpeed): number | null {
	return speed === "manual" ? null : SPEED_DELAYS_MS[speed];
}

export function replayWatchRuntimeDelayMs(speed: ReplayWatchSpeed): number {
	return RUNTIME_DELAYS_MS[speed];
}

export async function waitForReplayWatchCaptainConversation(
	page: Page,
	options: Readonly<{
		commandResult?: unknown;
		knownSignature?: string;
		timeoutMs?: number;
	}> = {},
) {
	const deadline = Date.now() + (options.timeoutMs ?? 30_000);
	const remaining = () => Math.max(1, deadline - Date.now());
	let diagnostic: unknown;
	while (Date.now() < deadline) {
		const state = await page.evaluate((selector) => {
			const visible = (element: Element | null) =>
				!!element &&
				element.getClientRects().length > 0 &&
				getComputedStyle(element).visibility !== "hidden";
			const captainSelected =
				document
					.querySelector("#nimblings-tab-captain")
					?.getAttribute("aria-selected") === "true";
			const responses = Array.from(document.querySelectorAll(selector)).filter(
				visible,
			);
			return {
				captainSelected: captainSelected,
				captainVisible:
					captainSelected &&
					visible(document.querySelector(".ordered-conversation-composer textarea")),
				responseCount: responses.length,
				signature: JSON.stringify(
					responses.map((item) => item.textContent?.trim() ?? ""),
				),
				activeTab:
					document
						.querySelector('[role="tab"][aria-selected="true"]')
						?.textContent?.trim()
						.slice(0, 100) ?? null,
			};
		}, CAPTAIN_RESPONSE_SELECTOR);
		diagnostic = {
			captainVisible: state.captainVisible,
			responseCount: state.responseCount,
			activeTab: state.activeTab,
		};
		if (
			state.captainVisible &&
			(options.knownSignature === undefined ||
				(state.responseCount > 0 && state.signature !== options.knownSignature))
		)
			return;
		// A late command-result focus may replace Captain after a successful click.
		// Re-open only if selection moved; loading Captain keeps the same deadline.
		if (!state.captainSelected) {
			await page
				.locator('.tree-nav .tree-title[data-tree-item-id="captain"]')
				.click({ timeout: remaining() });
		}
		await new Promise((resolveDelay) =>
			setTimeout(resolveDelay, Math.min(100, remaining())),
		);
	}
	throw new Error(
		`Captain conversation${options.knownSignature === undefined ? "" : " response"} did not become visible; page=${JSON.stringify(diagnostic)}.`,
	);
}

export class ReplayWatchController {
	readonly pageActionGates = new ReplayPageActionGateRegistry();
	private browser?: Browser;
	private page?: Page;
	private vite?: ViteDevServer;
	private presentationServer?: ChildProcess;
	private presentationWorkspace?: string;
	private presentationTeammates?: ReplayWatchTeammateFiles;
	private productPort?: number;
	private sessionId?: string;
	private resume?: () => void;
	private releaseFinalHold?: () => void;
	private cancelled = false;
	private lastActionState?: ScenarioActionResult;
	private pendingFlowFocus?: Promise<void>;
	private readonly latestFlowRunIds = new Map<string, string>();
	private flowOrdinal = 0;
	private pendingBrowserSubmitActionId?: string;
	private graphFree?: { actionId: string; controller: ReplayWatchConversation };
	private returnToGraphBindingAfterAction?: string;
	private pendingResponse?: Readonly<{
		kind: "captain" | "ai" | "queue";
		knownSignature: string;
		commandResult?: unknown;
		submittedText?: string;
	}>;

	constructor(
		private speed: ReplayWatchSpeed,
		private readonly projectRoot: string,
		private readonly checks?: { viewport: { width: number; height: number }; headless: boolean; cacheDir?: string; onPage?(page: Page): Promise<void> },
		private readonly theme: ReplayTheme = "classic",
	) {}

	get currentPage() { return this.page; }
	get currentState() { return this.lastActionState; }

	setSpeed(speed: ReplayWatchSpeed) {
		this.speed = speed;
		console.log(`[replay-watch] speed=${speed}`);
		if (speed !== "manual") this.release();
	}

	next() {
		this.release();
	}

	cancel() {
		if (this.cancelled) return;
		this.cancelled = true;
		console.log(
			"[replay-watch] cancellation requested; cleaning up at the next boundary",
		);
		this.release();
		this.releaseFinalHold?.();
	}

	closeWindow() {
		if (this.releaseFinalHold) {
			this.releaseFinalHold();
			return;
		}
		this.cancel();
	}

	async beforeAction(
		action: WebUIAction,
		state: ScenarioActionResult,
		productPort: number,
		scenario?: LoadedScenarioInput,
	) {
		this.throwIfCancelled();
		if (isExtendedActionKind(action.kind)) {
			const page = await this.requireProductPage(productPort, state.session_id);
			if (action.kind === "process.signal") await showExternalReplayEvent(page, action);
			await this.boundary("before", action.action_id);
			return;
		}
		const ref = "ref" in action.target ? action.target.ref : undefined;
		if (isChannelConversationReference(ref) || isChannelTurnReference(ref)) {
			const page = await this.requireProductPage(productPort, state.session_id);
			const channel = scenario?.scenario.channels.find(channel => channel.channel_id === ref.channel_id);
			if (ref.channel_id === "captain") await this.openCaptainConversation(page);
			else {
				if (channel?.kind !== "teammate_direct") throw new Error("Browser direct chat requires its declared Teammate channel.");
				await page.locator(`.tree-title[data-tree-item-id=${JSON.stringify(`teammate:${channel.expected_teammate_id}`)}]`).click();
				await page.locator(`.teammate-conversation-page[data-teammate-id=${JSON.stringify(channel.expected_teammate_id)}]`).waitFor();
			}
			const controller = new ReplayWatchConversation(page, this.pageActionGates);
			await controller.stage(action);
			this.graphFree = { actionId: action.action_id, controller };
			await this.boundary("before", action.action_id);
			return;
		}
		if (action.kind === "captain.prompt.submit") {
			const page = await this.requireProductPage(productPort, state.session_id);
			await this.openCaptainConversation(page);
			const input = page.locator(".ordered-conversation-composer textarea");
			this.pendingResponse = {
				kind: "captain",
				knownSignature: await this.collectionSignature(
					page.locator(CAPTAIN_RESPONSE_SELECTOR),
				),
			};
			await this.stageText(input, action);
			await this.boundary("before", action.action_id);
			this.throwIfCancelled();
			this.pendingBrowserSubmitActionId = action.action_id;
			return;
		}
		if (action.kind === "graph.preview.confirm") {
			const page = await this.requireProductPage(productPort, state.session_id);
			const graph = graphStateForAction(action, state);
			await this.openExactGraphPreview(page, graph, state.session_id!);
			this.pendingBrowserSubmitActionId = action.action_id;
			await this.boundary("before", action.action_id);
			this.throwIfCancelled();
			return;
		}
		if (action.kind === "graph.run.start") {
			if (this.pageActionGates.pending.some(held => held.actionId === action.action_id && held.stage === "preview-paired-run")) { this.pendingBrowserSubmitActionId = action.action_id; return; }
			const page = await this.requireProductPage(productPort, state.session_id);
			const target = flowRunTarget(action);
			if (!target) {
				throw new Error(
					`Unsupported FlowRun target for ${action.action_id}.`,
				);
			}
			const graph = exactGraphState(state, target.graph_binding_id);
			if (target.type !== "preview" && target.type !== "graph_version")
				throw new Error(
					`Unsupported FlowRun target for ${action.action_id}.`,
				);
			if (!graph.graph_version_id)
				throw new Error(`Graph binding ${graph.binding_id} has no confirmed GraphVersion.`);
			// The normalized confirmation already happened; use the confirmed Graph's
			// Run button so the Preview button does not issue another confirmation.
			await page.locator(
				`.tree-nav .tree-title[data-tree-item-id=${JSON.stringify(`graph:${graph.graph_id}`)}]`,
			).click({ timeout: 10_000 });
			await page.locator(
				`.graph-runtime-page[data-graph-id=${JSON.stringify(graph.graph_id)}]` +
					`[data-graph-version-id=${JSON.stringify(graph.graph_version_id)}]`,
			).waitFor({ timeout: 10_000 });
			await page.getByRole("button", { name: "Run", exact: true }).waitFor();
			await this.boundary("before", action.action_id);
			this.throwIfCancelled();
			this.pendingBrowserSubmitActionId = action.action_id;
			return;
		}

		if (action.kind.startsWith("recovery.") || action.kind.startsWith("flow.")) {
			const page = await this.requireProductPage(productPort, state.session_id);
			const graph = graphStateForAction(action, state);
			await this.flowButton(page, graph.flow_run_id!).click();
			this.pendingBrowserSubmitActionId = action.action_id;
			return;
		}

		const graphSelector = directAINodeGraphSelector(action);
		if (graphSelector) {
			const page = await this.requireProductPage(productPort, state.session_id);
			const graph = exactGraphState(state, graphSelector.graph_binding_id);
			await this.tryOpenAINodeConversation(
				page,
				graph,
				graphSelector.graph_node_id,
			);
			const conversation = aiNodeConversationSelector(graphSelector.graph_node_id);
			const input =
				action.kind === "input.answer"
					? page.locator(`${conversation} .conversation-input-form textarea`)
					: page.locator(`${conversation} .ordered-conversation-composer textarea`);
			this.pendingResponse = {
				kind: action.kind === "conversation.message.submit" ? "queue" : "ai",
				...(action.kind === "conversation.message.submit" &&
				typeof action.payload.text === "string"
					? { submittedText: action.payload.text }
					: {}),
				knownSignature: await this.collectionSignature(
					page.locator(
						".message-list .conversation-turn.assistant, .message-list .transcript-tool-row",
					),
				),
			};
			this.returnToGraphBindingAfterAction = graph.binding_id;
			if (action.kind === "input.answer") await this.stageInputAnswer(page, action, conversation);
			else await this.stageText(input, action);
			await this.boundary("before", action.action_id);
			this.throwIfCancelled();
			this.pendingBrowserSubmitActionId = action.action_id;
			return;
		}
	}

	async afterAction(action: WebUIAction, productReopened = false) {
		if (action.kind === "session.create") return;
		await this.waitForVisibleResponse(action.action_id);
		if (productReopened && this.page) await waitForReplayWatchLive(this.page);
		if (action.kind === "graph.run.start" && this.pendingFlowFocus) {
			await this.pendingFlowFocus;
			this.pendingFlowFocus = undefined;
		}
		await this.waitForPaint();
		await this.boundary("after", action.action_id);
		if (this.returnToGraphBindingAfterAction && this.page) {
			const bindingId = this.returnToGraphBindingAfterAction;
			this.returnToGraphBindingAfterAction = undefined;
			try {
				await this.openFlowGraph(
					this.page,
					exactGraphState(this.lastActionState, bindingId),
				);
			} catch (error) {
				console.warn(
					`[replay-watch] Graph return skipped: ${boundedError(error)}`,
				);
			}
		}
		this.throwIfCancelled();
	}

	async executeActionCommand(input: Parameters<ReplayWatchController["executeActionCommandInner"]>[0]) {
		try {
			this.pageActionGates.assertHealthy();
			return await this.executeActionCommandInner(input);
		} catch (error) { await this.pageActionGates.abortAll(error); throw error; }
	}

	private async executeActionCommandInner(
		input: Readonly<{
			action: WebUIAction;
			request: AppServerRequest;
			execute(request: AppServerRequest): Promise<unknown>;
			observe_dispatch?(request: AppServerRequest): void;
		}>,
	) {
		if (isExtendedActionKind(input.action.kind)) {
			if (!this.page) throw new Error("Extended command has no product page.");
			return executeExtendedVisibleCommand({ ...input, page: this.page, page_action_gates: this.pageActionGates, open_captain: () => this.openCaptainConversation(this.page!) });
		}
		if (this.graphFree?.actionId === input.action.action_id) return this.graphFree.controller.execute(input);
		if (
			!this.page ||
			this.page.isClosed() ||
			this.pendingBrowserSubmitActionId !== input.action.action_id
		) {
			return input.execute(input.request);
		}
		this.pendingBrowserSubmitActionId = undefined;
		if (input.request.method !== "POST" || !isRecord(input.request.body)) {
			throw new Error(
				`Replay action ${input.action.action_id} did not produce a browser-submittable command.`,
			);
		}
		const page = this.page;
		const plan = input.request.page_action_plan;
		if (input.action.kind === "graph.run.start" && plan?.kind === "paired-run" && (!plan.restore_without_hold || this.pageActionGates.pending.some(held => held.actionId === input.action.action_id && held.stage === "preview-paired-run"))) {
			return consumeReplayBatch2HeldCommand({ page, action_id: input.action.action_id, source_action_id: plan.source_action_id, stage: "preview-paired-run", request: input.request, registry: this.pageActionGates, bind_dispatch: input.observe_dispatch });
		}
		if (input.action.kind === "graph.preview.confirm") {
			if (plan?.kind !== "preview-confirm") throw new Error("Preview confirmation has no shared paired Run plan.");
			return executeReplayPreviewConfirm({ page, action_id: input.action.action_id, request: input.request, registry: this.pageActionGates, bind_dispatch: input.observe_dispatch, plan,
				perform: () => page.getByRole("button", { name: "Run", exact: true }).click() });
		}

		const controlLabel = ({ "graph.preview.confirm": "Run", "graph.run.start": "Run", "recovery.restart": "Restart", "flow.resume": "Continue", "flow.pause": "Pause", "flow.cancel": "Stop FlowRun" } as Record<string, string>)[input.action.kind];
		const browserRunsGraph = Boolean(controlLabel);
		const aiNode = directAINodeGraphSelector(input.action)?.graph_node_id;
		const conversation = aiNode ? aiNodeConversationSelector(aiNode) : undefined;
		const selector = browserRunsGraph
			? undefined
			: input.action.kind === "captain.prompt.submit"
				? ".ordered-conversation-composer textarea"
				: input.action.kind === "input.answer"
					? `${conversation} .conversation-input-form textarea`
					: `${conversation} .ordered-conversation-composer textarea`;
		// A questionnaire answered with one of its options has no text box to check.
		const pickedOption = input.action.kind === "input.answer" &&
			(await page.locator(`${conversation} .questionnaire-form`).count()) > 0 &&
			(await page.locator(selector!).count()) === 0;
		const textInput = selector && !pickedOption ? page.locator(selector) : undefined;
		const flowControlId = /\/flow-runs\/([^/]+)\/(?:cancel|restart)$/.exec(input.request.path)?.[1];
		if ((input.action.kind === "flow.cancel" || input.action.kind === "recovery.restart") && !flowControlId) throw new Error("FlowRun control needs an exact FlowRun ID.");
		const submitButton = input.action.kind === "flow.cancel" && flowControlId
			? page.locator(`.tree-flow-stop-control[data-flow-run-id=${JSON.stringify(decodeURIComponent(flowControlId))}]`).getByTestId("tree-flow-stop")
			: input.action.kind === "recovery.restart" && flowControlId
				? page.locator(`.failed-flow-restart[data-flow-run-id=${JSON.stringify(decodeURIComponent(flowControlId))}]`).getByRole("button", { name: "Restart", exact: true })
				: browserRunsGraph
			? input.action.kind === "flow.resume" ? page.getByRole("button", { name: /^(Continue|Retry once)$/ }) : page.getByRole("button", { name: controlLabel!, exact: true })
			: input.action.kind === "captain.prompt.submit"
				? page.locator('.ordered-conversation-composer button[type="submit"]')
				: input.action.kind === "input.answer"
					? page.locator(`${conversation} .conversation-input-form button[type="submit"]`)
					: page.locator(`${conversation} .ordered-conversation-composer button[type="submit"]`);
		await submitButton.waitFor();
		const submitEnabled = await submitButton.isEnabled();
		const stagedText = textInput ? await textInput.inputValue() : undefined;
		const expectedText = input.action.kind === "captain.prompt.submit" ? input.action.payload.text : undefined;
		console.log(
			`[replay-watch] browser submit ready ${input.action.action_id}` +
				(stagedText === undefined ? "" : ` text=${stagedText.length}`) +
				` enabled=${submitEnabled}`,
		);
		if ((textInput && !stagedText?.trim()) || !submitEnabled ||
			(typeof expectedText === "string" && stagedText !== expectedText)) {
			throw new Error(
				`Replay action ${input.action.action_id} visible composer is not ready to submit.`,
			);
		}
		if (["captain.prompt.submit", "graph.run.start", "flow.pause", "flow.resume"].includes(input.action.kind)) {
			// The paired automatic Run returned above; this only clicks an independent Run.
			const commandResult = await executeReplayBatch1Command({ page, action_id: input.action.action_id,
				request: input.request, bind_dispatch: input.observe_dispatch, registry: this.pageActionGates,
				perform: () => input.action.kind === "captain.prompt.submit" && textInput ? textInput.press("Enter") : submitButton.click(),
			});
			if (input.action.kind === "captain.prompt.submit" && this.pendingResponse?.kind === "captain") {
				this.pendingResponse = { ...this.pendingResponse, commandResult };
			}
			return commandResult;
		}
		if (!["input.answer", "conversation.message.submit", "recovery.restart", "flow.cancel"].includes(input.action.kind)) throw new Error(`No shared page command plan for ${input.action.kind}.`);
		const commandResult = await executeReplayBatch1Command({ page, action_id: input.action.action_id, request: input.request,
			bind_dispatch: input.observe_dispatch, registry: this.pageActionGates, perform: () => submitButton.click() });
		if (this.pendingResponse?.kind === "queue") {
			this.pendingResponse = { ...this.pendingResponse, commandResult };
			await this.waitForVisibleResponse(input.action.action_id);
			const bindingId = this.returnToGraphBindingAfterAction;
			if (!bindingId) throw new Error("Queued guidance has no owning Graph binding.");
			await this.openFlowGraph(page, exactGraphState(this.lastActionState, bindingId));
			const inspector = page.getByRole("button", { name: "Close inspector", exact: true });
			if (await inspector.count()) await inspector.click();
			await page.getByRole("button", { name: "Fit all", exact: true }).click();
			this.returnToGraphBindingAfterAction = undefined;
		}
		return commandResult;
	}

	onActionCommanded(action: WebUIAction, state: ScenarioActionResult) {
		this.lastActionState = state;
		const bindingId = findGraphBinding(
			"ref" in action.target ? action.target.ref : undefined,
		);
		const graph = bindingId ? exactGraphState(state, bindingId) : undefined;
		if (graph?.flow_run_id) {
			this.latestFlowRunIds.set(graph.binding_id, graph.flow_run_id);
		}
		if (action.kind !== "graph.run.start" || !this.page || !graph || action.wait_for.kind === "command.result" && action.wait_for.code) return;
		if (!graph.flow_run_id) {
			throw new Error(`Action ${action.action_id} returned no FlowRun.`);
		}
		const page = this.page;
		const flowRunId = graph.flow_run_id;
		this.flowOrdinal += 1;
		const ordinal = this.flowOrdinal;
		this.pendingFlowFocus = this.focusFlowGraph(
			page,
			flowRunId,
			graph.graph_id,
			ordinal,
		);
		// Attach a handler immediately; afterAction still awaits and propagates the failure.
		void this.pendingFlowFocus.catch(() => {});
	}

	async beforeReplayResponseDelivery(
		input: Readonly<{
			model_call_id: string;
			operation_id: string;
		}>,
	) {
		this.throwIfCancelled();
		const delay = replayWatchRuntimeDelayMs(this.speed);
		if (this.page && !this.page.isClosed()) {
			const graphVisible = await this.page
				.locator(".graph-runtime-page")
				.isVisible()
				.catch(() => false);
			if (graphVisible) {
				await this.waitForPaint();
				const current = await this.page
					.locator('.graph-node[data-current="true"] .graph-node-title')
					.allTextContents();
				console.log(
					`[replay-watch] running ${current.join(", ") || input.model_call_id}`,
				);
			}
		}
		await new Promise((resolveDelay) => setTimeout(resolveDelay, delay));
	}

	async close() {
		markReplayWatchCleanup(this.page);
		let gateError: unknown;
		try { await this.pageActionGates.close(); } catch (error) { gateError = error; }
		await this.graphFree?.controller.close();
		this.graphFree = undefined;
		await this.stopPresentationServer();
		const httpServer = this.vite?.httpServer as
			| { closeAllConnections?: () => void }
			| undefined;
		httpServer?.closeAllConnections?.();
		await Promise.race([
			Promise.allSettled([this.browser?.close(), this.vite?.close()]),
			new Promise((resolveTimeout) => setTimeout(resolveTimeout, 5_000)),
		]);
		this.cleanupPresentationWorkspace();
		if (gateError) throw gateError;
	}

	async holdFinalWindow() {
		if (!this.page || this.page.isClosed()) return;
		console.log(
			"[replay-watch] Replay ended; final window remains open. Enter close to clean up.",
		);
		await new Promise<void>((resolveHold) => {
			this.releaseFinalHold = resolveHold;
		});
		this.releaseFinalHold = undefined;
	}

	async retainFinalProduct(artifactPath: string) {
		if (this.presentationServer && this.presentationWorkspace) {
			console.log("[replay-watch] final product snapshot remains browsable");
			return;
		}
		const snapshot = resolve(
			artifactPath,
			"product-db",
			`${this.sessionId ?? ""}.sqlite`,
		);
		await this.startPresentationSnapshot(snapshot);
	}

	confirmProductClosed(sessionId: string, workspace: string) {
		if (sessionId !== this.sessionId) {
			throw new Error("Replay watch validation snapshot Session changed.");
		}
		this.presentationTeammates = captureReplayWatchTeammates(workspace);
		console.log(
			"[replay-watch] normalized product closed; frozen UI retained during validation",
		);
	}

	async freezeProductPage() {
		if (!this.page || this.page.isClosed()) return;
		await this.page.evaluate(() =>
			window.dispatchEvent(new Event("nimblings:freeze")),
		);
		console.log("[replay-watch] product UI frozen on its last live data");
	}

	private async startPresentationSnapshot(snapshot: string) {
		if (!this.page || !this.productPort || !this.sessionId) return;
		if (!existsSync(snapshot)) {
			console.warn("[replay-watch] final product snapshot is unavailable");
			return;
		}
		if (!this.presentationTeammates) {
			throw new Error("Replay watch has no closed-runtime Teammate snapshot.");
		}
		await this.stopPresentationServer();
		this.cleanupPresentationWorkspace();
		this.presentationWorkspace = mkdtempSync(
			resolve(tmpdir(), "nimblings-replay-watch-presentation-"),
		);
		const workspace = this.presentationWorkspace;
		const paths = ensureWorkspaceStoragePaths(workspace);
		const presentationDb = resolve(paths.sessionsDir, `${this.sessionId}.sqlite`);
		mkdirSync(paths.sessionsDir, { recursive: true, mode: 0o700 });
		exportProductDbSnapshot({
			source_path: snapshot,
			destination_path: presentationDb,
			session_artifacts_dir: paths.sessionArtifactsDir(this.sessionId),
		});
		restoreReplayWatchTeammates(workspace, this.presentationTeammates);
		this.presentationServer = await this.startPresentationServer(workspace);
		await this.page.evaluate(() => {
			window.dispatchEvent(new Event("nimblings:resume"));
			window.dispatchEvent(new Event("nimblings:refresh"));
		});
		console.log("[replay-watch] final product snapshot remains browsable");
	}

	private async startPresentationServer(workspace: string) {
		if (!this.productPort || !this.sessionId) {
			throw new Error("Replay watch presentation identity is unavailable.");
		}
		const appServerModule = pathToFileURL(
			resolve(this.projectRoot, "src/server/index.ts"),
		).href;
		const readyMarker = "__NIMBLINGS_PRESENTATION_READY__";
		const source = `
import { startNimblingsServer } from ${JSON.stringify(appServerModule)};
const server = await startNimblingsServer({
  workspaceRoot: ${JSON.stringify(workspace)},
  sessionId: ${JSON.stringify(this.sessionId)},
  host: "127.0.0.1",
  port: ${this.productPort},
  liveProviderCalls: false,
});
process.stdout.write(${JSON.stringify(`${readyMarker}\n`)});
let closing = false;
const close = async () => {
  if (closing) return;
  closing = true;
  try {
    await server.close();
    process.exit(0);
  } catch (error) {
    console.error(error);
    process.exit(1);
  }
};
process.on("SIGTERM", () => void close());
process.on("SIGINT", () => void close());
await new Promise(() => undefined);
`;
		const child = spawn(process.execPath, ["--eval", source], {
			cwd: this.projectRoot,
			env: { ...process.env },
			stdio: ["ignore", "pipe", "pipe"],
		});
		child.stderr?.on("data", (chunk) =>
			process.stderr.write(`[replay-presentation] ${String(chunk)}`),
		);
		try {
			await new Promise<void>((resolveReady, rejectReady) => {
				let output = "";
				const timeout = setTimeout(() => {
					rejectReady(
						new Error("Presentation AppServer did not become ready."),
					);
				}, 10_000);
				const finish = (error?: Error) => {
					clearTimeout(timeout);
					child.stdout?.off("data", onData);
					child.off("exit", onExit);
					if (error) rejectReady(error);
					else resolveReady();
				};
				const onData = (chunk: Buffer) => {
					output += chunk.toString("utf8");
					if (output.includes(readyMarker)) finish();
				};
				const onExit = () =>
					finish(new Error("Presentation AppServer exited before readiness."));
				child.stdout?.on("data", onData);
				child.once("exit", onExit);
			});
		} catch (error) {
			child.kill("SIGTERM");
			throw error;
		}
		return child;
	}

	private async stopPresentationServer() {
		const child = this.presentationServer;
		this.presentationServer = undefined;
		if (!child || child.exitCode !== null || child.signalCode !== null) return;
		let exited = false;
		const exit = new Promise<void>((resolveExit) => {
			child.once("exit", () => {
				exited = true;
				resolveExit();
			});
		});
		child.kill("SIGTERM");
		await Promise.race([
			exit,
			new Promise((resolveTimeout) => setTimeout(resolveTimeout, 5_000)),
		]);
		if (!exited) {
			child.kill("SIGKILL");
			await exit;
		}
	}

	private cleanupPresentationWorkspace() {
		const workspace = this.presentationWorkspace;
		this.presentationWorkspace = undefined;
		if (!workspace || !existsSync(workspace)) return;
		rmSync(workspace, { recursive: true, force: true });
		console.log(`[replay-watch] cleaned ${workspace}`);
	}

	async requireProductPage(port: number, sessionId: string | null) {
		if (!sessionId) throw new Error("Replay watch has no selected Session.");
		if (this.page) return this.page;
		this.productPort = port;
		this.sessionId = sessionId;
		console.log(`[replay-watch] opening product Session on ${port}`);
		this.vite = await createViteServer({
			configFile: false,
			root: this.projectRoot,
			cacheDir: this.checks?.cacheDir,
			logLevel: "error",
			plugins: [react(), appServerForwardPlugin({ target: `http://127.0.0.1:${port}`, prefixes: ["/sessions", "/auth"], keepHost: ["/sessions", "/auth"] })],
			server: {
				host: "127.0.0.1",
				port: await reserveAvailablePort(),
				strictPort: true,
				hmr: this.checks ? false : undefined,
				watch: this.checks ? null : undefined,
			},
		});
		await this.vite.listen();
		const address = this.vite.httpServer?.address();
		if (!address || typeof address === "string") {
			throw new Error("Replay watch Vite server did not bind.");
		}
		this.browser = await chromium.launch({
			headless: this.checks?.headless ?? false,
			args: ["--start-maximized"],
		});
		this.browser.on("disconnected", () => this.releaseFinalHold?.());
		const context = await this.browser.newContext({ viewport: this.checks?.viewport ?? null });
		await context.addInitScript(
			replayThemeInitScript(this.theme, `http://127.0.0.1:${address.port}`),
		);
		this.page = await context.newPage();
		await attachReplayWatchLiveDiagnostics(this.page);
		await this.checks?.onPage?.(this.page);
		await this.page.goto(
			`http://127.0.0.1:${address.port}/ui?session=${sessionId}`,
		);
		await this.page.locator(".content-surface").waitFor();
		await waitForReplayWatchLive(this.page);
		console.log(
			`[replay-watch] headed product UI opened for Session ${sessionId}`,
		);
		return this.page;
	}

	private async openCaptainConversation(page: Page) {
		await waitForReplayWatchCaptainConversation(page);
	}

	private async openExactGraphPreview(
		page: Page,
		graph: ScenarioActionResult["graphs"][number],
		sessionId: string,
	) {
		if (!graph.graph_preview_id) {
			throw new Error(`Graph binding ${graph.binding_id} has no GraphPreview.`);
		}
		// Ordered Captain input stays in its conversation; navigate to the exact Graph.
		await page.locator(
			`.tree-nav .tree-title[data-tree-item-id=${JSON.stringify(`graph:${graph.graph_id}`)}]`,
		).click({ timeout: 10_000 });
		const graphSelector = `.graph-runtime-page[data-graph-id=${JSON.stringify(graph.graph_id)}]`;
		const exactPreview = `${graphSelector}[data-graph-preview-id=${JSON.stringify(graph.graph_preview_id)}]`;
		await page.locator(`${exactPreview}, ${graphSelector}[data-graph-version-id]`).waitFor({ timeout: 10_000 });
		const versionId = await page.locator(graphSelector).getAttribute("data-graph-version-id");
		if (!versionId) return;
		const published = await readPublishedGraphPreviewVersion({
			read: path => page.evaluate(async path => (await fetch(path)).json(), path),
			sessionId, graphId: graph.graph_id, previewId: graph.graph_preview_id, versionId,
		});
		if (!published) throw new Error("Displayed page is not this preview's published GraphVersion.");
		return published;
	}

	private async openAINodeConversation(
		page: Page,
		graph: ScenarioActionResult["graphs"][number],
		graphNodeId: string,
	) {
		const flowRunId = this.requireFlowRunId(graph);
		const flowRun = this.flowButton(page, flowRunId);
		await flowRun.waitFor({ timeout: 2_000 });
		await flowRun.click({ timeout: 2_000 });
		await this.openGraphFromFlowPage(page, graph.graph_id, 2_000);
		const node = page.locator(
			`.react-flow__node[data-id=${JSON.stringify(graphNodeId)}]`,
		);
		await node.waitFor({ timeout: 2_000 });
		// Enter on a focused node opens its execution, as a keyboard user would; unlike a click it
		// does not depend on the node's place on a canvas that may still be moving or partly covered.
		await node.focus({ timeout: 2_000 });
		await node.press("Enter", { timeout: 2_000 });
		// Opening reads the node's exact Conversation first, then shows it in the room of this node.
		await page.locator(aiNodeConversationSelector(graphNodeId)).waitFor({ timeout: 10_000 });
		console.log(`[replay-watch] focused AINode ${graphNodeId}`);
	}

	private async tryOpenAINodeConversation(
		page: Page,
		graph: ScenarioActionResult["graphs"][number],
		graphNodeId: string,
	) {
		for (let attempt = 1; attempt <= 2; attempt += 1) {
			try {
				await this.openAINodeConversation(page, graph, graphNodeId);
				return true;
			} catch (error) {
				if (attempt === 2) {
					throw new Error(
						`Replay watch could not open AINode ${graphNodeId}: ${boundedError(error)}`,
						{ cause: error },
					);
				}
				await new Promise((resolveDelay) => setTimeout(resolveDelay, 500));
			}
		}
		return false;
	}

	private async focusFlowGraph(
		page: Page,
		flowRunId: string,
		graphId: string,
		ordinal: number,
	) {
		// The HTTP response is visible to Playwright before React's Run handler
		// applies its tab update. Let that exact receipt settle before navigating.
		await page.waitForFunction(({ sessionId, graphId, flowRunId: flowRunId }) => {
			const surface = document.querySelector<HTMLElement>(".graph-runtime-page");
			if (surface?.dataset.graphId !== graphId || surface.dataset.runCommandPending !== "false") return false;
			const state = JSON.parse(sessionStorage.getItem(`nimblings.graphWorkspace:${sessionId}`) ?? "{}");
			return state.tabs?.some((tab: { graph_id: string; graph_flow_run_id?: string }) => tab.graph_id === graphId && tab.graph_flow_run_id === flowRunId);
		}, { sessionId: this.sessionId, graphId, flowRunId: flowRunId }, { timeout: 30_000 });
		const flowRun = this.flowButton(page, flowRunId);
		await flowRun.waitFor({ timeout: 30_000 });
		await flowRun.click();
		await this.openGraphFromFlowPage(page, graphId);
		console.log(`[replay-watch] watching FlowRun ${ordinal} Graph`);
	}

	private async openFlowGraph(
		page: Page,
		graph: ScenarioActionResult["graphs"][number],
	) {
		const flowRun = this.flowButton(page, this.requireFlowRunId(graph));
		await flowRun.waitFor({ timeout: 10_000 });
		await flowRun.click();
		await this.openGraphFromFlowPage(page, graph.graph_id);
	}

	private async openGraphFromFlowPage(
		page: Page,
		graphId: string,
		timeout = 10_000,
	) {
		await page
			.getByRole("button", { name: "Open in Graph" })
			.click({ timeout: testTime(timeout) });
		await this.assertGraphPage(page, graphId, timeout);
	}

	private async assertGraphPage(page: Page, graphId: string, timeout = 10_000) {
		await page
			.locator(`.graph-runtime-page[data-graph-id=${JSON.stringify(graphId)}]`)
			.waitFor({ timeout: testTime(timeout) });
	}

	private requireFlowRunId(
		graph: ScenarioActionResult["graphs"][number],
	): string {
		const flowRunId = this.latestFlowRunIds.get(graph.binding_id);
		if (!flowRunId || flowRunId !== graph.flow_run_id) {
			throw new Error(
				`Graph binding ${graph.binding_id} has no exact current FlowRun.`,
			);
		}
		return flowRunId;
	}

	private flowButton(page: Page, flowRunId: string) {
		return page.locator(
			`.tree-nav .tree-title[data-tree-item-id=${JSON.stringify(`flow-run:${flowRunId}`)}]`,
		);
	}

	/**
	 * Answer the node's Input the way a person does: a prompt is typed; on a questionnaire the
	 * option whose label is the Scenario text is picked, any other text is written under Other
	 * (`normalizedInputAnswer` builds the normalized command the same way).
	 */
	private async stageInputAnswer(page: Page, action: WebUIAction, conversation: string) {
		const form = page.locator(`${conversation} .conversation-input-form`);
		await form.waitFor();
		if (!(await form.evaluate((element) => element.classList.contains("questionnaire-form")))) {
			await this.stageText(form.locator("textarea"), action);
			return;
		}
		const questions = form.locator("fieldset.questionnaire-question");
		const count = await questions.count();
		assertQuestionnaireSupported(count);
		const text = action.payload.text;
		const options = questions.locator("label.questionnaire-option");
		for (const option of await options.all()) {
			const label = (await option.locator(".questionnaire-option-label").textContent())?.trim();
			if (label === text && label !== "Other") {
				await option.locator('input[type="radio"]').check();
				return;
			}
		}
		await options.filter({ has: page.locator(".questionnaire-option-label", { hasText: /^Other$/ }) })
			.locator('input[type="radio"]').check();
		await this.stageText(questions.locator("textarea"), action);
	}

	private async stageText(
		input: ReturnType<Page["locator"]>,
		action: WebUIAction,
	) {
		const text = action.payload.text;
		if (typeof text !== "string" || text.length === 0) {
			throw new Error(
				`Replay action ${action.action_id} has no normalized text.`,
			);
		}
		await input.waitFor();
		const characters = [...text];
		const frameCount = Math.min(
			24,
			Math.max(8, Math.ceil(characters.length / 40)),
		);
		const frameSize = Math.ceil(characters.length / frameCount);
		const frameDelay = Math.round(TYPING_DURATIONS_MS[this.speed] / frameCount);
		for (let offset = 0; offset < characters.length; offset += frameSize) {
			await input.fill(characters.slice(0, offset + frameSize).join(""));
			if (offset + frameSize < characters.length) {
				await input.page().waitForTimeout(frameDelay);
			}
		}
	}

	private async waitForVisibleResponse(actionId: string) {
		const pending = this.pendingResponse;
		this.pendingResponse = undefined;
		if (!pending || !this.page) return;
		try {
			if (pending.kind === "captain") {
				await waitForReplayWatchCaptainConversation(this.page, pending);
			} else if (pending.kind === "queue") {
				if (!pending.submittedText)
					throw new Error("Queued guidance has no submitted text.");
				const delivered = this.page.locator('.message-list .conversation-turn.user')
					.filter({ hasText: pending.submittedText });
				const commandId = isRecord(pending.commandResult) ? pending.commandResult.command_id : undefined;
				const visible = typeof commandId === "string"
					? delivered.or(this.page.locator(`.managed-queue-item[data-command-id=${JSON.stringify(commandId)}]`))
					: delivered;
				await visible.first().waitFor({ timeout: 30_000 });
			} else {
				await this.waitForCollectionChange(
					this.page,
					CAPTAIN_RESPONSE_SELECTOR,
					pending.knownSignature,
					30_000,
				);
			}
			console.log(`[replay-watch] visible response ${actionId}`);
		} catch (error) {
			console.error(
				`[replay-watch] ${pending.kind} response boundary failed for ${actionId}: ${boundedError(error, 800)}`,
			);
			throw error;
		}
	}

	private async waitForCollectionChange(
		page: Page,
		selector: string,
		knownSignature: string,
		timeoutMs: number,
	) {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (
				(await this.collectionSignature(page.locator(selector))) !==
				knownSignature
			) {
				return;
			}
			await new Promise((resolveDelay) => setTimeout(resolveDelay, 150));
		}
		const diagnostic = await page.evaluate(() => ({
			live: document.querySelector(".live-pill")?.textContent?.trim() ?? null,
			activeTab:
				document.querySelector(".tab.active .tab-label")?.textContent?.trim() ??
				null,
			conversationTitle:
				document.querySelector(".conversation-page h2")?.textContent?.trim() ??
				null,
			users: document.querySelectorAll(".message-list .conversation-turn.user")
				.length,
			previews: document.querySelectorAll(".message-list .graph-preview-turn")
				.length,
			fallbacks: Array.from(
				document.querySelectorAll(".read-fallback,.read-error-banner"),
			)
				.slice(0, 3)
				.map((element) => element.textContent?.trim() ?? ""),
		}));
		throw new Error(
			`Visible item did not appear for ${selector}; page=${JSON.stringify(diagnostic)}.`,
		);
	}

	private async collectionSignature(locator: ReturnType<Page["locator"]>) {
		return JSON.stringify(
			(await locator.allTextContents()).map((text) => text.trim()),
		);
	}

	private async boundary(kind: "before" | "after", actionId: string) {
		this.throwIfCancelled();
		console.log(`[replay-watch] ${kind} ${actionId} speed=${this.speed}`);
		const delay = this.checks ? 0 : replayWatchDelayMs(this.speed);
		if (delay !== null) {
			await new Promise((resolveDelay) => setTimeout(resolveDelay, delay));
			return;
		}
		await new Promise<void>((resolveBoundary) => {
			this.resume = resolveBoundary;
		});
	}

	private async waitForPaint() {
		if (!this.page) return;
		await this.page.evaluate(
			() =>
				new Promise<void>((resolvePaint) => {
					requestAnimationFrame(() =>
						requestAnimationFrame(() => resolvePaint()),
					);
				}),
		);
	}

	private release() {
		const resume = this.resume;
		this.resume = undefined;
		resume?.();
	}

	private throwIfCancelled() {
		if (this.cancelled) throw new Error("REPLAY_WATCH_CANCELLED");
	}
}

export async function runReplayWatch(
	options: ReplayWatchOptions,
): Promise<number> {
	const projectRoot = DEFAULT_PROJECT_ROOT;
	const controller = new ReplayWatchController(
		options.speed,
		projectRoot,
		undefined,
		options.theme,
	);
	const terminalInput = createInterface({ input: process.stdin });
	terminalInput.on("line", (line) => {
		const command = line.trim().toLowerCase();
		if (command === "close" || command === "quit" || command === "exit") {
			controller.closeWindow();
			return;
		}
		if (!command || command === "next" || command === "continue") {
			controller.next();
			return;
		}
		const speed = command.startsWith("speed ")
			? command.slice("speed ".length).trim()
			: command;
		if (isReplayWatchSpeed(speed)) controller.setSpeed(speed);
		else console.log(`[replay-watch] unknown command ${JSON.stringify(line)}`);
	});
	const cancel = () => controller.cancel();
	process.on("SIGINT", cancel);
	process.on("SIGTERM", cancel);

	let exitCode = 1;
	try {
		console.log(
			`[replay-watch] scenario=${options.scenarioId} run=${options.runId} speed=${options.speed} theme=${options.theme}`,
		);
		const terminal = await runReplayCli(
			"strict",
			[
				"--scenario",
				options.scenarioId,
				"--run-id",
				options.runId,
				"--input-root",
				options.inputRoot,
				"--artifact-root",
				options.artifactRoot,
			],
			{
				executeAttempt: async (attempt) => {
					const normalizedAttempt = attempt as Parameters<
						typeof executeReplayAttempt
					>[0];
					return executeReplayAttempt({
						...normalizedAttempt,
						test_hooks: {
							execute_action_command: (input) =>
								controller.executeActionCommand(input),
							before_replay_response_delivery: (input) =>
								controller.beforeReplayResponseDelivery(input),
							on_action_commanded: (action, state) =>
								controller.onActionCommanded(action, state),
							before_action_boundary: async (action, state) => {
								try {
									await controller.beforeAction(
										action,
										state,
										normalizedAttempt.binding.listener.port,
										normalizedAttempt.scenario_input,
									);
								} catch (error) {
									console.error(
										`[replay-watch] UI boundary failed for ${action.action_id}: ${boundedError(error)}`,
									);
									throw error;
								}
							},
							after_action_boundary: (action) =>
								controller.afterAction(
									action,
									normalizedAttempt.scenario_input.scenario.lifecycle_controls.some(
										(control) =>
											(control.kind === "server.restart" || control.kind === "server.sigkill") &&
											control.after_action_id === action.action_id,
									),
								),
							before_product_close: () => controller.freezeProductPage(),
							after_product_close: (input) =>
								controller.confirmProductClosed(
									input.session_id,
									normalizedAttempt.binding.owned_paths.workspace,
								),
						},
					});
				},
			},
		);
		exitCode = terminal.exit_code;
		const causalFailures = terminal.causal_report?.failures.slice(0, 5) ?? [];
		console.log(
			`[replay-watch] ${terminal.ok ? "PASS" : "FAIL"} phase=${terminal.phase}` +
				` failure=${terminal.failure_code ?? "none"}` +
				` causal=${causalFailures.join(",") || "none"}`,
		);
		if (terminal.artifact_path) {
			await controller.retainFinalProduct(terminal.artifact_path);
		}
		await controller.holdFinalWindow();
	} finally {
		process.off("SIGINT", cancel);
		process.off("SIGTERM", cancel);
		terminalInput.close();
		await controller.close();
		cleanupRunArtifacts(options);
	}
	return exitCode;
}

function cleanupRunArtifacts(options: ReplayWatchOptions) {
	const runRoot = resolve(options.artifactRoot, options.runId);
	if (!existsSync(runRoot)) return;
	rmSync(runRoot, { recursive: true, force: true });
	console.log(`[replay-watch] cleaned ${runRoot}`);
}

function defaultRunId(scenarioId: string, theme: ReplayTheme) {
	const timestamp = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
	return `${scenarioId}-watch-${theme}-${timestamp}-${process.pid}`;
}

function isReplayWatchSpeed(value: string): value is ReplayWatchSpeed {
	return (
		value === "manual" ||
		value === "slow" ||
		value === "normal" ||
		value === "fast"
	);
}

function findGraphNodeSelector(
	value: unknown,
): ReplayWatchGraphSelector | null {
	if (Array.isArray(value)) {
		for (const item of value) {
			const found = findGraphNodeSelector(item);
			if (found) return found;
		}
		return null;
	}
	if (!isRecord(value)) return null;
	if (
		value.type === "graph_node" &&
		typeof value.name === "string" &&
		typeof value.graph_binding_id === "string"
	) {
		return Object.freeze({
			graph_binding_id: value.graph_binding_id,
			graph_node_id: value.name,
		});
	}
	for (const item of Object.values(value)) {
		const found = findGraphNodeSelector(item);
		if (found) return found;
	}
	return null;
}

function actionGraphBindingId(action: WebUIAction): string {
	const target = "ref" in action.target ? action.target.ref : undefined;
	const selector = findGraphBinding(target);
	if (!selector) {
		throw new Error(`Action ${action.action_id} has no exact Graph binding.`);
	}
	return selector;
}

function findGraphBinding(value: unknown): string | null {
	if (!isRecord(value)) return null;
	if (typeof value.graph_binding_id === "string") {
		return value.graph_binding_id;
	}
	for (const item of Object.values(value)) {
		const found = findGraphBinding(item);
		if (found) return found;
	}
	return null;
}

function graphStateForAction(
	action: WebUIAction,
	state: ScenarioActionResult,
) {
	return exactGraphState(state, actionGraphBindingId(action));
}

function exactGraphState(
	state: ScenarioActionResult | undefined,
	bindingId: string,
): ScenarioActionResult["graphs"][number] {
	const matches = state?.graphs.filter(
		(graph) => graph.binding_id === bindingId,
	);
	if (matches?.length !== 1) {
		throw new Error(`Graph binding ${bindingId} is unavailable or ambiguous.`);
	}
	return matches[0]!;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function boundedError(error: unknown, limit = 240) {
	const message = error instanceof Error ? error.message : String(error);
	return message.replaceAll(/\s+/g, " ").slice(0, limit);
}

if (import.meta.main) {
	try {
		const options = parseReplayWatchOptions(process.argv.slice(2));
		if (options === "help") {
			console.log(HELP);
			process.exit(0);
		}
		process.exit(await withReplayCliHome(() => runReplayWatch(options)));
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	}
}

async function reserveAvailablePort(): Promise<number> {
 const server = createNetServer();
 await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
 const address = server.address();
 if (!address || typeof address === "string") throw new Error("No ephemeral browser port");
 await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
 return address.port;
}
