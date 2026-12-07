import { testTime } from "../../common/testTime";
import { disposeCaptainReminderWatch } from "../../../../server/runtime/reminderWatch";
import type { AppServerContext } from "../../../../server";
import { createSessionKillCleanupService } from "../../../../server/sessions/sessionKillCleanup";
import { resetShellProcessRuntimeStateForTests, setShellProcessHostStartedAtForTests } from "../../../../server/operations/shellProcessRuntimeState";
import { shellStopFacts } from "../../../../execution";
import { createDeterministicIdSource } from "../../index";
import { createCurrentTestFlowServices } from "../../harnesses/flowHarness";
import type { ManagedShellProcessSnapshot, ShellSupervisorStopResult } from "../../../../tools";
import { listSessionStopActionsSync, type SessionStopActionDto } from "../../../../storage";
import { openStopWorld, type StopWorld } from "../storage/sessionStopFixture";
import type { IdleWorld } from "../storage/teammateIdleFixture";

/**
 * A busy Session and a controllable host for the Session Kill cleanup tests. The Session's
 * facts are real durable rows (openStopWorld); only the host is controllable: which Turns are still running in memory, which
 * commands it still holds, and how each stop of a command ends. Every call the host receives goes into one ordered log, so a test
 * can say "every Agent was told to stop before the first command was". The Session clock is 2030-01-01 (nothing here stamps with the
 * real time).
 */
export type StopMode = "ok" | "fail" | "throw";

export type KillHarness = {
	sw: StopWorld;
	world: IdleWorld;
	context: AppServerContext;
	/** Ordered: abort_captain:<turn>, abort_agent:<turn>, stop:<ref>:<reason>, kick:root, kick:agents, wake_flow:<id>. */
	log: string[];
	/** The commands the host still holds. */
	held: Set<string>;
	modes: Map<string, StopMode>;
	/** Holds the stop of a command until the returned function is called. */
	gate(processRef: string): () => void;
	/** Holds the real Flow runtime's cleanup of the Kill's cancelled Flows (logged as flow_abort_start / flow_abort_end) until the returned function is called. */
	gateFlowAbort(): () => void;
	/** Awaits every cleanup the Kill route started. */
	settle(): Promise<void>;
	actions(): SessionStopActionDto[];
	killAction(): SessionStopActionDto;
	dispose(): void;
};

export function stopResult(processRef: string, status: ShellSupervisorStopResult["status"]): ShellSupervisorStopResult {
	return {
		process_ref: processRef, found: true, status, stop_signal: "SIGTERM", escalated: false, exit_code: null, signal: "SIGTERM",
		stdout: { text: "", bytes: 0, truncated: false }, stderr: { text: "", bytes: 0, truncated: false }, duration_ms: 3,
	};
}

export function snapshotOf(processRef: string): ManagedShellProcessSnapshot {
	return {
		process_ref: processRef, command: "run", status: "running", exit_code: null, signal: null,
		stdout: { text: "", bytes: 0, truncated: false }, stderr: { text: "", bytes: 0, truncated: false }, duration_ms: 4,
	};
}

export async function openKillHarness(): Promise<KillHarness> {
	resetShellProcessRuntimeStateForTests();
	setShellProcessHostStartedAtForTests(0);
	const sw = await openStopWorld();
	const log: string[] = [];
	const held = new Set<string>([sw.captainShell.processRef, sw.adaShell.processRef]);
	const modes = new Map<string, StopMode>();
	const gates = new Map<string, Promise<void>>();
	const activeCaptain = new Set<string>([sw.captainTurn]);
	const activeAgents = new Set<string>([sw.adaTurn, sw.captainNimbling.childTurnId]);
	const runs: Promise<void>[] = [];
	// The Flow runtime is the real one (its control service ends a cancelled Flow's node commands); only the start and end of its cleanup are logged and can be held.
	const executionServices = createCurrentTestFlowServices({ db: sw.world.db, ids: createDeterministicIdSource("kill-cleanup-flow"), now: () => sw.world.tick(), modelCompletion: () => "unused" });
	let flowAbortGate: Promise<void> | undefined;
	const context = {
		sessionId: sw.world.db.session.session_id,
		db: sw.world.db,
		now: () => sw.world.tick(),
		shellProcessController: {
			snapshot: (ref: string) => (held.has(ref) ? snapshotOf(ref) : undefined),
			heldProcessRefs: () => [...held],
			async stop({ processRef, reason }: { processRef: string; reason?: string }) {
				log.push(`stop:${processRef}:${reason ?? ""}`);
				await gates.get(processRef);
				const mode = modes.get(processRef) ?? "ok";
				if (mode === "throw") throw new Error("controller exploded");
				if (mode === "fail") return stopResult(processRef, "kill_failed");
				held.delete(processRef);
				return stopResult(processRef, "stopped");
			},
		},
		captainInteractionService: {
			abortFencedTurn: (turnId: string) => { log.push(`abort_captain:${turnId}`); return activeCaptain.delete(turnId); },
			continueSessionExecution: async () => { log.push("kick:root"); },
			kickCaptainQueue: async () => { log.push("kick:captain_queue"); },
		},
		agentRuntime: {
			abortFencedTurns: (turnIds: readonly string[]) => {
				let count = 0;
				for (const turnId of turnIds) { log.push(`abort_agent:${turnId}`); if (activeAgents.delete(turnId)) count += 1; }
				return count;
			},
			drainReadyTurns: async () => { log.push("kick:agents"); },
		},
		wakeFlowRuntime: (flowRunId: string) => { log.push(`wake_flow:${flowRunId}`); },
		executionControlService: {
			...executionServices.executionControlService,
			async abortCancelledFlowRun(input: { flowRunId: string }) {
				log.push(`flow_abort_start:${input.flowRunId}`);
				await flowAbortGate;
				await executionServices.executionControlService.abortCancelledFlowRun?.(input);
				log.push(`flow_abort_end:${input.flowRunId}`);
			},
		},
	} as unknown as AppServerContext;
	const real = createSessionKillCleanupService(context);
	context.sessionKillCleanupService = {
		run: (id) => { const work = real.run(id); runs.push(work.catch(() => undefined)); return work; },
		retry: (id) => real.retry(id),
		isRunning: (id) => real.isRunning?.(id) ?? true,
	};
	const actions = () => listSessionStopActionsSync(sw.world.db);
	return {
		sw, world: sw.world, context, log, held, modes,
		gate(processRef) {
			let release!: () => void;
			gates.set(processRef, new Promise<void>((resolve) => { release = resolve; }));
			return () => { gates.delete(processRef); release(); };
		},
		gateFlowAbort() {
			let release!: () => void;
			flowAbortGate = new Promise<void>((resolve) => { release = resolve; });
			return () => { flowAbortGate = undefined; release(); };
		},
		async settle() { await Promise.all(runs); },
		actions,
		killAction: () => actions().find((action) => action.kind === "kill") as SessionStopActionDto,
		dispose() {
			disposeCaptainReminderWatch(context);
			shellStopFacts.reset();
			resetShellProcessRuntimeStateForTests();
		},
	};
}

export const killBody = (id: string) => ({ client_command_id: id, payload: { requested_by: { actor_id: "actor_captain" } } });

/** The newest attempt of each step of the Kill, by step key. */
export const stepResults = (action: SessionStopActionDto): Record<string, string> =>
	Object.fromEntries(action.steps.map((step) => [step.step_key, step.result]));

/** Polls until the condition holds; the cleanup is asynchronous work in this process. */
export async function until(condition: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
	const deadline = Date.now() + testTime(timeoutMs);
	while (!condition()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}.`);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}
