import { handleAppServerHttpMutationRequest } from "../../../../server/http/mutationRouter";
import { testTime } from "../../common/testTime";
import { waitWithTimeoutSnapshot } from "../../common/waitTimeout";
import { readRuntimeWaitSnapshot } from "../storage/runtimeWaitSnapshot.support";
import { Database } from "bun:sqlite";
import { cpSync, renameSync } from "node:fs";
import { join } from "node:path";
import { cleanupSessionShellProcesses, createAppServerContextWithoutCaptain, createProviderBackedCaptainGraphGeneratorAppServerContext, ensureCaptainSessionFacts, postCaptainUserMessageRoute, readConversationPage, readFlowRunPage, readOperationDetail, type AppServerContext } from "../../../../server";
import { disposeCaptainReminderWatch } from "../../../../server/runtime/reminderWatch";
import { readSessionProcesses } from "../../../../server/sessions/sessionProcesses";
import { saveShellConsoleOutputsTo } from "../../../../server/operations/shellConsoleOutput";
import { shutdownProductSessionExecutionWaiters, runProductSessionStartupSequence } from "../../../../server/bootstrap/start";
import { type TeammateDefinition } from "../../../../config";
import { type AINodeExecutionServices } from "../../../../execution";
import { type DraftGraph } from "../../../../graph";
import { createModelCancellationController, type AdapterStreamInput, type ModelError, type ModelProviderAdapter, type ModelProviderRef, type ModelRequest, type ModelStreamEvent, type ModelToolCall } from "../../../../model";
import { FakeProviderAdapter } from "../../fakes/modelProviderFake";
import { imageEncoder } from "../../../../model/modelInputImages";
import { ensureTeammateConversation, prepareSessionRuntimeStartup, recoverSessionStartup, type SessionDbHandle } from "../../../../storage";
import { createForegroundRealShellToolHandlers, ShellProcessSupervisor } from "../../../../tools";
import { createDeterministicClock, createDeterministicIdSource } from "../../index";
import { createInMemoryTeammateRegistry } from "../../harnesses/appServerHarness";
import { openTempSessionDb, reopenTempSessionDb } from "../../storage/tempSessionDbHooks";
import { persistCompiledGraph, testGraphIdForVersion } from "../../harnesses/flowHarness";
import { assertAsyncStoreSound } from "../storage/asyncInvariantAssert.support";
import { environmentRequestObserver } from "../../../tooling/turnRuntime/requestCaptureEnvironment";
/** `events`: the stream as given, for answers the shorthands cannot express (several output Items, commentary, text with tool calls). */
export type KeepReply = { text: string } | { tools: ModelToolCall[] } | { fail: Pick<ModelError, "code" | "message"> } | { events: ModelStreamEvent[] };
export type KeepRequest = {
	index: number;
	turnId: string | undefined;
	actorId: string | undefined;
	/** Counts actual requests, including context checkpoints. */
	turnRequest: number;
	request: ModelRequest;
	/** The actual token, so a late-callback test can observe cancellation before releasing. */
	cancellation: AdapterStreamInput["cancellation"];
};
export type KeepScript = (call: KeepRequest) => KeepReply | Promise<KeepReply>;
export type KeepRequestHold = {
	entered: Promise<KeepRequest>;
	release(): void;
};

/** Only the provider is fake. The script sees and answers each request after the runtime builds it. */
export class KeepModelAdapter implements ModelProviderAdapter {
	readonly id = "fake";
	readonly requests: KeepRequest[] = [];
	private readonly delegate: FakeProviderAdapter;
	readonly images: string[][] = [];
	private readonly counts = new Map<string | undefined, number>();
	private readonly holds: Array<{
		matches: (call: KeepRequest) => boolean;
		enter: (call: KeepRequest) => void;
		wait: Promise<void>;
		release: () => void;
		claimed: boolean;
	}> = [];
	constructor(private readonly script: KeepScript, imageInput = false, private readonly observeRequest = environmentRequestObserver("KeepModelAdapter")) { this.delegate = new FakeProviderAdapter({ imageInput }); }
	capabilities(model: ModelProviderRef) { return this.delegate.capabilities(model); }

	/** One matching request; deliberately keeps waiting after cancellation until the test releases it. */
	holdRequest(matches: (call: KeepRequest) => boolean): KeepRequestHold {
		let enter!: (call: KeepRequest) => void;
		let release!: () => void;
		const entered = new Promise<KeepRequest>((resolve) => { enter = resolve; });
		const wait = new Promise<void>((resolve) => { release = resolve; });
		this.holds.push({ matches, enter, wait, release, claimed: false });
		return { entered, release };
	}

	/** Always called by the world's finalizer, including when a test throws before seeing entered. */
	releaseHeldRequests(): void {
		for (const hold of this.holds.splice(0)) hold.release();
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.observeRequest?.(input);
		this.images.push(input.request.input.flatMap(item => (item.content ?? []).flatMap(part => part.type === "image" ? [imageEncoder(input)(part)] : [])));
		const request = structuredClone(input.request);
		const turnId = request.provenance?.turn_id;
		const turnRequest = (this.counts.get(turnId) ?? 0) + 1;
		this.counts.set(turnId, turnRequest);
		const call: KeepRequest = {
			index: this.requests.length, turnId, actorId: request.provenance?.actor_id,
			turnRequest, request, cancellation: input.cancellation,
		};
		this.requests.push(call);
		const hold = this.holds.find((candidate) => !candidate.claimed && candidate.matches(call));
		if (hold) {
			hold.claimed = true;
			hold.enter(call);
			await hold.wait;
		}
		const reply = await this.script(call);
		if ("events" in reply) {
			for (const event of reply.events) yield event;
		} else if ("fail" in reply) {
			yield { kind: "failed", error: { ...reply.fail, retryable: false } };
		} else if ("text" in reply) {
			yield { kind: "text_delta", text: reply.text };
			yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
		} else {
			for (const toolCall of reply.tools) yield { kind: "tool_call_completed", tool_call: toolCall };
			yield { kind: "completed", response: { status: "completed", stop_reason: "tool_calls", tool_calls: reply.tools } };
		}
	}
}

export function keepRequestText(call: KeepRequest): string {
	return call.request.input.map((item) => item.text ?? "").join("\n");
}

type ShellController = NonNullable<AppServerContext["shellProcessController"]>;
/** Controller failure injection, not a claim that a real OS process resists SIGKILL. */
export function createKeepShellStopControl() {
	const modes = new Map<string, "fail" | "throw">();
	const calls: Array<Parameters<ShellController["stop"]>[0]> = [];
	const gates = new Map<string, { enter: () => void; opened: Promise<void> }>();
	return {
		modes, calls,
		/** Holds the next stop of `processRef` before the real stop runs: `entered` resolves when that stop is reached, and the stop
		 * completes only after `release()`. Release it in a finally, so a failing case does not leave the cleanup waiting. */
		gate(processRef: string): { entered: Promise<void>; release(): void } {
			let enter!: () => void;
			let release!: () => void;
			const entered = new Promise<void>((resolve) => { enter = resolve; });
			const opened = new Promise<void>((resolve) => { release = resolve; });
			gates.set(processRef, { enter, opened });
			return { entered, release };
		},
		wrap(real: ShellController): ShellController {
			return {
				...real,
				stop(input) {
					calls.push({ ...input });
					const gate = gates.get(input.processRef);
					if (gate) {
						gates.delete(input.processRef);
						gate.enter();
						return gate.opened.then(() => real.stop(input));
					}
					const mode = modes.get(input.processRef);
					if (mode === "throw") throw new Error("test-owned shell stop controller failure");
					if (mode !== "fail") return real.stop(input);
					const snapshot = real.snapshot?.(input.processRef);
					if (!snapshot) throw new Error(`Cannot report a held-process failure without an actual snapshot: ${input.processRef}`);
					return {
						...snapshot, found: true, status: "kill_failed", stop_signal: input.signal ?? "SIGTERM", escalated: false,
					};
				},
			};
		},
	};
}

export type KeepSoundness = NonNullable<Parameters<typeof assertAsyncStoreSound>[1]>;
export type KeepWorldOptions = {
	observeRequest?: import("../../../tooling/turnRuntime/requestCapture").ModelRequestObserver;
	tag: string;
	script: KeepScript;
	/** Test-owned sources, passed through before any runtime services are constructed. */
	idSource?: ReturnType<typeof createDeterministicIdSource>;
	clockSource?: ReturnType<typeof createDeterministicClock>;
	/** Existing production seams for dispatch/compaction race and model-limit tests. */
	contextOptions?: Pick<Parameters<typeof createProviderBackedCaptainGraphGeneratorAppServerContext>[0], "modelCallPersistenceDecorator" | "modelLimits" | "modelRuntimeConfig" | "extraCapabilities" | "projectContextProvider" | "policyResolver" | "captainEffectivePolicy">;
	/** Existing Captain compaction capability, for cases that must exercise a real summarisation request. */
	captainContextCompactionThresholdTokens?: number;
	teammates?: TeammateDefinition[];
	imageInput?: boolean;
	shell?: "managed_async" | "foreground";
	clock?: { now?: string; step_ms?: number };
	/** The built-in managed real-shell context accepts this controller before services are constructed. */
	stopControl?: ReturnType<typeof createKeepShellStopControl>;
	/** Existing production timer capability; cases can advance one handback without faking the event loop. */
	shellHandbackSchedule?: Parameters<typeof createAppServerContextWithoutCaptain>[0]["shellHandbackSchedule"];
	/** Existing product dependency; a case may hold delivery of an actual TypeScript execution result. */
	typescript?: Parameters<typeof createAppServerContextWithoutCaptain>[0]["typescript"];
	expectedSoundness?: KeepSoundness;
};

/** Shared preparation and external reads. Action-specific gates and progress belong in the individual tests. */
export class AsyncKeepWorld {
	readonly model: KeepModelAdapter;
	readonly clock;
	readonly ids;
	readonly teammates = new Map<string, { actorId: string; conversationId: string }>();
	readonly snapshots: AsyncKeepWorld[] = [];
	context!: AppServerContext;
	expectedSoundness: KeepSoundness;
	recovery?: ReturnType<typeof recoverSessionStartup>;
	private services!: AINodeExecutionServices;
	private captainCancellation = createModelCancellationController();
	private generation = 0;
	private componentsClosed = false;
	private finished = false;
	private readonly captainMessages = new Set<Promise<unknown>>();

	private constructor(public db: SessionDbHandle, readonly options: KeepWorldOptions) {
		this.model = new KeepModelAdapter(options.script, options.imageInput, options.observeRequest);
		this.clock = options.clockSource ?? createDeterministicClock({ now: "2030-01-01T00:00:00.000Z", ...options.clock });
		this.ids = options.idSource ?? createDeterministicIdSource(`async-keep:${options.tag}`);
		this.expectedSoundness = options.expectedSoundness ?? {};
	}

	/** With `recover`, the database goes through the host's own startup sequence (it first finishes a Kill the host did not
	 * complete, then runs startup recovery); the runtime start itself is left to the case. */
	static async open(options: KeepWorldOptions, db?: SessionDbHandle, recover = false): Promise<AsyncKeepWorld> {
		const world = new AsyncKeepWorld(db ?? await openTempSessionDb(), options);
		if (recover) {
			await runProductSessionStartupSequence({
				sessionId: world.db.session.session_id,
				db: world.db,
				now: world.now,
				recover: () => recoverSessionStartup({ db: world.db, now: world.now }),
				startRuntime: (recovery) => { world.recovery = recovery; },
			});
		}
		await world.createContext();
		return world;
	}

	private async createContext(): Promise<void> {
		if (this.options.shell === "foreground" && this.options.stopControl) throw new Error("Stop control requires managed async shells");
		await ensureCaptainSessionFacts(this.db, undefined, this.now);
		const registry = createInMemoryTeammateRegistry(this.options.teammates ?? []);
		for (const teammate of this.options.teammates ?? []) {
			const owner = ensureTeammateConversation(this.db, { teammate_id: teammate.id, name: teammate.name, created_at: this.now() });
			this.teammates.set(teammate.id, { actorId: owner.actor_id, conversationId: owner.conversation_id });
		}
		this.captainCancellation = createModelCancellationController();
		const shell: Pick<Parameters<typeof createAppServerContextWithoutCaptain>[0],
			"shellRuntime" | "shellSupervisor" | "shellProcessController" | "shellConsoleSource" | "extraCapabilities"> = { shellRuntime: "managed_async" };
		if (this.options.shell === "foreground") {
			const supervisor = new ShellProcessSupervisor();
			saveShellConsoleOutputsTo(supervisor, this.db);
			shell.shellRuntime = "disabled";
			shell.shellConsoleSource = supervisor;
			shell.extraCapabilities = [{
				capability_id: "runtime.shell.real_foreground", display_name: "Foreground real shell", phase: "phase2",
				handlers: createForegroundRealShellToolHandlers({ supervisor, defaultCwd: this.db.session.project_root }),
			}];
		} else if (this.options.stopControl) {
			const supervisor = new ShellProcessSupervisor();
			shell.shellSupervisor = supervisor;
			shell.shellProcessController = this.options.stopControl.wrap({
				snapshot: (ref) => supervisor.snapshot(ref),
				heldProcessRefs: () => supervisor.listHeldProcessRefs(),
				hasTerminalStopReceipt: (ref) => supervisor.hasTerminalStopReceipt(ref),
				stop: ({ processRef, signal }) => supervisor.stop(processRef, (signal ?? "SIGTERM") as NodeJS.Signals),
			});
		}
		this.context = createProviderBackedCaptainGraphGeneratorAppServerContext({
			...this.options.contextOptions,
			db: this.db, sessionId: this.db.session.session_id, projectRoot: this.db.session.project_root,
			ids: this.ids.fork(`runtime-${this.generation++}`), now: this.now,
			model: { provider_id: "fake", model_id: this.options.tag },
			graphGeneratorModel: { provider_id: "fake", model_id: this.options.tag },
			modelAdapters: [this.model], modelCancellation: this.captainCancellation,
			captainContextCompactionThresholdTokens: this.options.captainContextCompactionThresholdTokens,
			teammateRegistry: registry.registry,
			onRuntimeServices: (services) => { this.services = services; },
			shellHandbackSchedule: this.options.shellHandbackSchedule,
			typescript: this.options.typescript,
			// Use the default factory: observers and the later Captain service must share this exact context object.
			...shell,
		});
		this.componentsClosed = false;
	}

	readonly now = () => this.clock.tick();

	sendCaptain(text: string, clientCommandId = this.ids.next("message")) {
		const work = postCaptainUserMessageRoute(this.context, { sessionId: this.context.sessionId }, {
			client_command_id: clientCommandId,
			payload: { message_text: text, conversation_id: "conversation_captain", requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
		});
		this.captainMessages.add(work);
		// Observe rejection immediately; the caller still receives the original rejecting promise.
		void work.then(() => this.captainMessages.delete(work), () => this.captainMessages.delete(work));
		return work;
	}

	sendTeammate(teammateId: string, text: string, clientCommandId = this.ids.next("message")) {
		const teammate = this.teammates.get(teammateId);
		if (!teammate) throw new Error(`Unknown test Teammate ${teammateId}`);
		return handleAppServerHttpMutationRequest(this.context, {
			method: "POST", path: `/sessions/${this.context.sessionId}/conversations/${teammate.conversationId}/agent-messages`,
			body: JSON.stringify({ client_command_id: clientCommandId, payload: { message: text } }),
		});
	}

	async conversation(conversationId = "conversation_captain", options: Parameters<typeof readConversationPage>[2] = {}) {
		const page = await readConversationPage(this.context, conversationId, { turnLimit: 100, itemLimit: 500, ...options });
		if (!page || page.status !== "ok") throw new Error(`Conversation page unavailable: ${conversationId}: ${JSON.stringify(page)}`);
		return page;
	}

	async turns(conversationId = "conversation_captain") { return (await this.conversation(conversationId)).recent_turns; }
	async items(conversationId = "conversation_captain") {
		const turns = await this.turns(conversationId);
		const items = turns.flatMap((turn) => [...(turn.input_item ? [turn.input_item] : []), ...turn.items]);
		return [...new Map(items.map((item) => [item.item_id, item])).values()].sort((a, b) => a.item_ordinal - b.item_ordinal);
	}
	async text(conversationId = "conversation_captain") {
		return (await this.items(conversationId)).map((item) => item.body.kind === "text" ? item.body.text : "").join("\n");
	}
	async tools(conversationId = "conversation_captain") {
		return (await this.items(conversationId)).flatMap((item) => item.tool ? [item.tool] : []);
	}
	/** Preparation through the existing graph writer; execution and progression stay in each case. */
	async saveGraph(draft: DraftGraph, tag = this.ids.next("graph")) {
		const graphVersionId = `version_${tag}`;
		await persistCompiledGraph(this.db, graphVersionId, draft, {
			teammateResolver: { resolveTeammateRef: async (ref) => {
				const teammate = this.options.teammates?.find((entry) => entry.id === ref.teammateId);
				if (!teammate) throw new Error(`Graph fixture references unregistered Teammate ${ref.teammateId}`);
				return { ok: true, ref: { teammateId: teammate.id, definitionHash: teammate.definitionHash, displayName: teammate.name } };
			} },
		});
		return { graphId: testGraphIdForVersion(graphVersionId), graphVersionId };
	}
	processes(limit = 100) { return readSessionProcesses(this.context, limit); }
	flowRun(flowRunId: string) { return readFlowRunPage(this.context, flowRunId); }
	operation(operationId: string) { return readOperationDetail(this.context, operationId); }
	assertSound(expected = this.expectedSoundness) { return assertAsyncStoreSound(this.db, expected); }
	/** These join one component only; they neither drive Flow work nor decide that the whole test is settled. */
	waitForCaptainIdle() { return this.keepWithin(this.context.captainInteractionService?.waitForIdle?.() ?? Promise.resolve(), "Captain idle"); }
	waitForAgentsIdle() { return this.keepWithin(this.context.agentRuntime!.waitForIdle(), "Agent runtime idle"); }
	private keepWithin<T>(work: Promise<T>, label: string): Promise<T> {
		return waitWithTimeoutSnapshot(work, label, testTime(5000), () => readRuntimeWaitSnapshot({
			db: this.db,
			agents: this.context.agentRuntime,
			lastModelRequest: () => {
				const call = this.model.requests.at(-1);
				return call ? {
					index: call.index, turnId: call.turnId, actorId: call.actorId, turnRequest: call.turnRequest,
					model: call.request.model, provenance: call.request.provenance,
					cancellationAborted: call.cancellation?.aborted,
				} : null;
			},
		}));
	}

	/** E3: public components only; this does not claim to cover the private product-host close entry. Leaves DB readable. */
	async closeComponents(): Promise<void> {
		if (this.componentsClosed) return;
		shutdownProductSessionExecutionWaiters(this.context);
		disposeCaptainReminderWatch(this.context);
		this.captainCancellation.abort("shutdown");
		const cancellation = this.services.modelCancellationRegistry;
		if (!cancellation.cancelAll) throw new Error("Missing structured Flow cancellation");
		cancellation.cancelAll({ reason: "shutdown" });
		const agentsStopping = this.context.agentRuntime!.stop({ timeoutMs: 5000 });
		this.model.releaseHeldRequests();
		const agents = await agentsStopping;
		const shells = await cleanupSessionShellProcesses(this.context);
		await this.waitForCaptainIdle();
		await this.keepWithin(Promise.all([...this.captainMessages]), "Captain message routes");
		if (agents.status !== "stopped" || shells.status !== "completed") {
			throw new Error(`Component close unfinished: ${JSON.stringify({ agents, shells })}`);
		}
		await this.context.shellProcessExitObserver?.close();
		this.componentsClosed = true;
	}

	/**
	 * Normal same-file reopen, after all old writers stopped. Use snapshotAndRecover for an actual in-flight image.
	 * Exposes recovery.captainTurnIds/agentTurnIds: the case explicitly starts recoverable work with the public
	 * resumeRecoveredCaptainAndAgentWork(context, recovery); an interrupted Turn still needs the user's Resume route.
	 */
	async reopenRecovered(): Promise<void> {
		await this.closeComponents();
		this.db = await reopenTempSessionDb(this.db);
		prepareSessionRuntimeStartup(this.db, this.now());
		this.recovery = recoverSessionStartup({ db: this.db, now: this.now });
		await this.createContext();
	}

	/** E4 simulation: snapshot an in-flight DB without stopping its writer; recover only the independently owned copy.
	 * Like reopenRecovered, this prepares the replacement runtime without driving its recoverable work.
	 */
	async snapshotAndRecover(script: KeepScript = this.options.script): Promise<AsyncKeepWorld> {
		const target = await openTempSessionDb(this.db.session.session_id);
		// Keep this tracked directory for the exported DB and reopen hook; closeTempSessionDb removes it.
		target.close();
		const exported = join(target.session.project_root, "in-flight-snapshot.sqlite");
		const reader = new Database(this.db.session.db_path, { readonly: true, strict: true });
		try { reader.prepare("VACUUM INTO ?").run(exported); }
		finally { reader.close(); }
		// Copy only task-owned workspace files. Never copy the live database, its WAL or lifetime lock.
		const sourceDb = this.db.session.db_path;
		cpSync(this.db.session.project_root, target.session.project_root, {
			recursive: true,
			filter: (path) => path !== sourceDb && !path.startsWith(`${sourceDb}-`) && !path.startsWith(`${sourceDb}.`),
		});
		renameSync(exported, target.session.db_path);
		const db = await reopenTempSessionDb(target);
		const copy = await AsyncKeepWorld.open({
			...this.options, tag: `${this.options.tag}-snapshot-${this.snapshots.length}`, script, stopControl: undefined,
			clock: { now: this.clock.nowIso(), step_ms: this.clock.step_ms },
		}, db, true);
		this.snapshots.push(copy);
		return copy;
	}

	/** Test-finally cleanup; clear injected controller failures, release model holds, then check each owned DB. */
	async finish(): Promise<void> {
		if (this.finished) return;
		const errors: unknown[] = [];
		for (const copy of this.snapshots) {
			try { await copy.finish(); } catch (error) { errors.push(error); }
		}
		this.options.stopControl?.modes.clear();
		this.model.releaseHeldRequests();
		try { await this.closeComponents(); } catch (error) { errors.push(error); }
		try { this.assertSound(); } catch (error) { errors.push(error); }
		this.finished = errors.length === 0;
		if (errors.length) throw new AggregateError(errors, "Async keep world finalization failed");
	}
}

export async function withAsyncKeepWorld<T>(options: KeepWorldOptions, run: (world: AsyncKeepWorld) => Promise<T>): Promise<T> {
	const world = await AsyncKeepWorld.open(options);
	let result: T;
	try { result = await run(world); }
	catch (error) {
		try { await world.finish(); }
		catch (cleanupError) { throw new AggregateError([error, cleanupError], "Async keep case and finalization both failed"); }
		throw error;
	}
	await world.finish();
	return result;
}

/** Actual host check, independent of a Processes page's persisted status. No PID ownership is inferred here. */
export function keepPidAlive(pid: number): boolean {
	if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error(`Expected a positive PID, received ${pid}`);
	try { process.kill(pid, 0); return true; }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
		throw error;
	}
}
