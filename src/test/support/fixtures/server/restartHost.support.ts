import { testTime } from "../../common/testTime";
import { Database } from "bun:sqlite";
import { dirname } from "node:path";
import { resolveSessionDbRef } from "../../../../storage/sessions/sessionDb";
import { CONTEXT_CHECKPOINT_KIND } from "../../../../storage/conversations/contextCheckpoint";
import { traceBytes } from "../../common/turnLoopTrace";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { readConversationPage, startNimblingsServer, startNimblingsWorkspaceServer, type StartedNimblingsServer, type StartNimblingsServerInput } from "../../../../server";
import { readSessionProcesses } from "../../../../server/sessions/sessionProcesses";
import { waitUntil } from "../../common/wait";
import { assertAsyncStoreSound } from "../storage/asyncInvariantAssert.support";
import type { KeepScript } from "./asyncKeepWorld.support";
import { RestartModelAdapter } from "./restartHostModel.support";
import { fileRequestObserver } from "../../../tooling/turnRuntime/requestCapture";
import { requestCaptureDirectory } from "../../../tooling/turnRuntime/requestCaptureWorkspace";
import { RESTART_PID_DIR, restartScenario, sendCaptainMessage, writeRestartTeammates } from "./restartHostScenarios.support";

// This fixture is shared with Playwright. Install Vitest's capture/cleanup hooks
// during Vitest collection only, before the importing suite registers its tests.
if (process.env.VITEST) await import("../../storage/tempSessionDbHooks");

/**
 * Restart tests with a real process: a child process (restart-host-process.ts) runs a product host on a task-owned workspace and
 * is killed (SIGKILL, no cleanup at all) or asked to close (SIGTERM, the public `close()`); then this process starts a new product
 * host on the same workspace and Session, which runs the real startup order (Kill recovery, startup recovery, resumes, the Flow
 * scheduler, the startup deliveries). Nothing is copied or edited in the database.
 *
 * Ownership is recorded before anything starts: the task directory, the child's pid, every pid a scenario command wrote. All waits
 * are bounded. `finally` closes the new host, kills the child if it still lives and stops every recorded command (and the process
 * group it leads), then removes the task directory. If this process itself is killed, the child dies on its own (it watches its
 * parent) and the scenario commands end within their own bound.
 */

const CHILD_ENTRY = resolve("src/test/support/fixtures/server/restartHostProcess.ts");
const CAPTURE_CHILD_ENTRY = resolve("src/test/support/fixtures/server/restartCaptureBootstrap.support.ts");
export const RESTART_SESSION_ID = "restart_host_session";

export type RestartEvent = { kind: string; at: number; [key: string]: unknown };

export class RestartHostRun {
	readonly workspaceRoot: string;
	private child?: ChildProcess;
	private childExit?: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
	host?: StartedNimblingsServer;
	model?: RestartModelAdapter;

	constructor(readonly taskDir: string, readonly scenarioName: string, readonly capture?: { file: string; scene: string }) {
		this.workspaceRoot = join(taskDir, "workspace");
	}

	/** Starts the child host on the scenario. */
	startChild(): void {
		if (this.child) throw new Error("The child host was already started");
		const log = join(this.taskDir, "child.log");
		writeFileSync(log, "");
		// process.execPath: the Bun binary running this test (never a `bun` looked up on PATH).
		const tracing = process.env.NIMBLINGS_TURN_REQUEST_CAPTURE && JSON.parse(process.env.NIMBLINGS_TURN_REQUEST_CAPTURE).trace;
		if (tracing) {
			const config = JSON.parse(process.env.NIMBLINGS_TURN_REQUEST_CAPTURE!);
			writeFileSync(join(dirname(config.file), `trace-${process.env.NIMBLINGS_TURN_REQUEST_CASE}-child-expected.json`), JSON.stringify({ expected: "child must export, or SIGKILL must be explicitly restricted" }));
		}
		const child = spawn(process.execPath, [tracing ? CAPTURE_CHILD_ENTRY : CHILD_ENTRY, this.workspaceRoot, this.taskDir, RESTART_SESSION_ID, this.scenarioName], {
			cwd: resolve("."), stdio: ["ignore", "pipe", "pipe"], env: { ...process.env,
				...(this.capture ? { NIMBLINGS_TEST_REQUEST_CAPTURE: JSON.stringify(this.capture) } : {}) },
		});
		this.child = child;
		writeFileSync(join(this.taskDir, "child.pid"), String(child.pid ?? ""));
		const chunks: string[] = [];
		child.stdout?.on("data", (data) => chunks.push(String(data)));
		child.stderr?.on("data", (data) => chunks.push(String(data)));
		this.childExit = new Promise((resolveExit) => child.once("exit", (code, signal) => {
			writeFileSync(log, chunks.join(""));
			resolveExit({ code, signal });
		}));
	}

	events(): RestartEvent[] {
		const file = join(this.taskDir, "events.jsonl");
		if (!existsSync(file)) return [];
		const lines = readFileSync(file, "utf8").split("\n");
		// A concurrent append can leave the last record incomplete in this read.
		lines.pop();
		return lines.filter(Boolean).map((line) => JSON.parse(line) as RestartEvent);
	}

	/** Waits for the scenario's evidence line; fails at once (with the child's output) if the child exits or the scenario failed first. */
	async waitForEvent(kind: string, timeoutMs = 30_000): Promise<RestartEvent> {
		let exited = false;
		void this.childExit?.then(() => { exited = true; });
		let found: RestartEvent | undefined;
		await waitUntil(() => {
			const events = this.events();
			const failed = events.find((event) => event.kind === "scenario_failed");
			if (failed) throw new Error(`The child scenario failed: ${String(failed.message)}\n${this.childLog()}`);
			found = events.find((event) => event.kind === kind);
			if (!found && exited) throw new Error(`The child host exited before "${kind}"\n${this.childLog()}`);
			return found !== undefined;
		}, `the child host's "${kind}"`, { timeoutMs, intervalMs: 20 });
		return found!;
	}

	/** Waits until the child is gone; returns how it ended. */
	async waitForChildExit(timeoutMs = 30_000): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
		if (!this.childExit) throw new Error("No child host");
		const limitMs = testTime(timeoutMs);
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const exit = await Promise.race([this.childExit, new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error(`The child host did not exit within ${limitMs} ms\n${this.childLog()}`)), limitMs);
			})]);
			if (exit.signal === "SIGKILL") this.captureKilledHost();
			return exit;
		} finally { clearTimeout(timer); }
	}

	/** The child is gone and no recovery writer has started. Do not invent its lost write order. */
	private captureKilledHost(): void {
		const encoded = process.env.NIMBLINGS_TURN_REQUEST_CAPTURE;
		if (!encoded) return;
		const config = JSON.parse(encoded) as { trace?: boolean; file: string };
		if (!config.trace) return;
		const caseId = Number(process.env.NIMBLINGS_TURN_REQUEST_CASE);
		const file = join(dirname(config.file), `trace-${caseId}-child.json`);
		if (existsSync(file)) return;
		const ref = resolveSessionDbRef({ project_root: this.workspaceRoot, session_id: RESTART_SESSION_ID });
		const db = new Database(ref.db_path, { readonly: true });
		try {
			const snapshot = { case: caseId, generation: "child", restricted: "SIGKILL: child write order and in-memory ID/time trajectories unavailable; sources installed, durable events/checkpoints read before recovery", connections: [{ connection: 1, session: RESTART_SESSION_ID, writes: null,
				events: db.query("SELECT * FROM events ORDER BY event_seq").all(),
				checkpoints: db.query("SELECT * FROM conversation_items WHERE json_extract(json_body, '$.checkpoint_kind')=? ORDER BY conversation_id, item_ordinal").all(CONTEXT_CHECKPOINT_KIND),
			}], ids: null, time: null };
			writeFileSync(file, traceBytes(snapshot) + "\n");
		} finally { db.close(); }
	}

	signalChild(signal: NodeJS.Signals): void {
		if (!this.child?.pid) throw new Error("No child host");
		process.kill(this.child.pid, signal);
	}

	childLog(): string {
		const file = join(this.taskDir, "child.log");
		return existsSync(file) ? readFileSync(file, "utf8") : "";
	}

	/** Starts the next host on the same workspace and Session (the child must be gone: the Session lock is the child's until then). */
	async startNextHost(script: KeepScript, options: Pick<StartNimblingsServerInput, "now"> & { workspaceHost?: boolean } = {}): Promise<StartedNimblingsServer> {
		if (this.host) throw new Error("The next host was already started");
		if (this.child && this.child.exitCode === null && this.child.signalCode === null) throw new Error("The child host is still running");
		this.model = new RestartModelAdapter(script, undefined, this.capture ? fileRequestObserver(this.capture.file, this.capture.scene, "RestartModelAdapter") : undefined);
		const modelRef = { provider_id: "fake", model_id: "restart-host" };
		const { workspaceHost, ...serverOptions } = options;
		const start = workspaceHost ? startNimblingsWorkspaceServer : startNimblingsServer;
		const host = await start({
			workspaceRoot: this.workspaceRoot, sessionId: RESTART_SESSION_ID, port: 0, liveProviderCalls: false, generateSessionTitles: false,
			globalConfigPath: join(this.taskDir, "global", "config.json"), skillUserHome: join(this.taskDir, "home"),
			modelAdapters: [this.model], model: modelRef, graphGeneratorModel: modelRef,
			...serverOptions,
		});
		if (!host.db || !host.context || !host.sessionId) throw new Error("The reopened Session was not loaded");
		// Keep the live getters when Settings replaces the Session runtime.
		this.host = host as StartedNimblingsServer;
		return this.host;
	}

	requireHost(): StartedNimblingsServer {
		if (!this.host) throw new Error("The next host is not started");
		return this.host;
	}

	sendCaptain(text: string, clientCommandId: string) {
		return sendCaptainMessage(this.requireHost(), text, clientCommandId);
	}

	async conversation(conversationId = "conversation_captain") {
		const page = await readConversationPage(this.requireHost().context!, conversationId, { turnLimit: 100, itemLimit: 500 });
		if (!page || page.status !== "ok") throw new Error(`Conversation ${conversationId} unavailable: ${JSON.stringify(page)}`);
		return page;
	}

	async turns(conversationId = "conversation_captain") {
		return (await this.conversation(conversationId)).recent_turns;
	}

	async processes() {
		const page = await readSessionProcesses(this.requireHost().context!, 100);
		if (page.status !== "ok") throw new Error(JSON.stringify(page));
		return page;
	}

	assertSound(expected: Parameters<typeof assertAsyncStoreSound>[1] = {}) {
		return assertAsyncStoreSound(this.requireHost().db!, expected);
	}

	/** Every command a scenario recorded (in this workspace): its pid and the process group it was in while alive. */
	recordedCommands(): Array<{ name: string; pid: number; pgid: number }> {
		const dir = join(this.workspaceRoot, RESTART_PID_DIR);
		if (!existsSync(dir)) return [];
		return readdirSync(dir).filter((name) => name.endsWith(".pid")).map((name) => {
			const [pid, pgid] = readFileSync(join(dir, name), "utf8").trim().split(/\s+/).map(Number);
			return { name: name.slice(0, -4), pid: pid ?? 0, pgid: pgid ?? 0 };
		}).filter((entry) => Number.isInteger(entry.pid) && entry.pid > 0);
	}

	recordedCommandPids(): number[] {
		return this.recordedCommands().map((entry) => entry.pid);
	}

	/**
	 * Stops everything this run owns, each step bounded and each failure collected: the next host (its close may refuse while a
	 * writer is still active), the child host, every recorded command and its process group. The task directory is removed only when
	 * all of them are known to be gone; otherwise it is kept (its path is in the error) so nothing still running loses its files.
	 */
	async cleanup(): Promise<void> {
		const errors: unknown[] = [];
		if (this.host) {
			await withinMs(this.host.close(), 30_000, "the next host's close").catch((error: unknown) => errors.push(error));
		}
		if (this.child?.pid && this.child.exitCode === null && this.child.signalCode === null) {
			try { process.kill(this.child.pid, "SIGKILL"); } catch { /* already gone */ }
			await this.waitForChildExit(10_000).catch((error: unknown) => errors.push(error));
		}
		const commands = this.recordedCommands();
		const ownGroup = Number(spawnSync("ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8" }).stdout.trim());
		for (const command of commands) stopRecordedCommand(command, ownGroup);
		await waitUntil(() => commands.every((command) => !isAlive(command.pid) && !groupAlive(command.pgid, ownGroup)),
			"the recorded commands and their process groups to end", { timeoutMs: 10_000 })
			.catch((error: unknown) => errors.push(error));
		if (errors.length > 0) throw new AggregateError(errors, `Restart host cleanup failed; the task directory is kept: ${this.taskDir}`);
		rmSync(this.taskDir, { recursive: true, force: true });
	}
}

export function isAlive(pid: number): boolean {
	try { process.kill(pid, 0); return true; } catch { return false; }
}

function groupAlive(pgid: number, ownGroup: number): boolean {
	if (!(pgid > 0) || pgid === ownGroup) return false;
	try { process.kill(-pgid, 0); return true; } catch { return false; }
}

/** Kills a recorded command's process group (never this test's own group) and the command itself. */
function stopRecordedCommand(command: { pid: number; pgid: number }, ownGroup: number): void {
	if (command.pgid > 0 && command.pgid !== ownGroup) {
		try { process.kill(-command.pgid, "SIGKILL"); } catch { /* already gone */ }
	}
	try { process.kill(command.pid, "SIGKILL"); } catch { /* already gone */ }
}

async function withinMs<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
	const limitMs = testTime(ms);
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([work, new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new Error(`${label} did not settle within ${limitMs} ms`)), limitMs);
		})]);
	} finally { clearTimeout(timer); }
}

/** Runs one restart test: a task-owned directory and workspace, the scenario's Teammates, cleanup in every case. */
export async function withRestartHost<T>(scenarioName: string, run: (restart: RestartHostRun) => Promise<T>): Promise<T> {
	const taskDir = requestCaptureDirectory("restart") ?? mkdtempSync(join(tmpdir(), "nimblings-restart-host-"));
	const restart = new RestartHostRun(taskDir, scenarioName);
	let result: T | undefined;
	let failure: unknown;
	try {
		mkdirSync(restart.workspaceRoot, { recursive: true });
		mkdirSync(join(taskDir, "global"), { recursive: true });
		writeFileSync(join(taskDir, "global", "config.json"), "{}");
		writeRestartTeammates(restart.workspaceRoot, (await restartScenario(scenarioName)).teammates ?? []);
		result = await run(restart);
	} catch (error) {
		failure = error;
	}
	let cleanupFailure: unknown;
	try {
		await restart.cleanup();
	} catch (error) {
		cleanupFailure = error;
	}
	if (failure !== undefined && cleanupFailure !== undefined) throw new AggregateError([failure, cleanupFailure], "The restart test and its cleanup both failed");
	if (failure !== undefined) throw failure;
	if (cleanupFailure !== undefined) throw cleanupFailure;
	return result as T;
}
