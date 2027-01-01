import { handleAppServerHttpMutationRequest } from "../../../../server/http/mutationRouter";
import { Database } from "bun:sqlite";
import { testTime } from "../../common/testTime";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { postCaptainUserMessageRoute, type StartedNimblingsServer, type StartNimblingsServerInput } from "../../../../server";
import { postSessionExecutionControlRoute } from "../../../../server/sessions/sessionExecutionCommands";
import { readSessionProcesses } from "../../../../server/sessions/sessionProcesses";
import { createSidebarNimbling, ensureTeammateConversation, type SessionDbHandle } from "../../../../storage";
import { type ModelToolCall } from "../../../../model";
import { createGraphFixtureBuilder } from "../../builders/graph/builder";
import { type KeepRequest, type KeepScript } from "./asyncKeepWorld.support";
import { type RestartModelAdapter } from "./restartHostModel.support";
import { waitingToolSpinScenario } from "./waitingToolSpinScenario.support";
/**
 * Scenarios the restart-host child process runs (restart-host-process.ts). A scenario drives a real product host up to the moment
 * the test wants it to die, writes evidence of that moment to the task directory, then either kills itself with SIGKILL
 * (`die`) or waits for the parent's signal (`waitForParent`). Every scenario lives here, by name, because the child cannot import a
 * test file. Commands a scenario starts must be bounded (at most 60 s) and write their pid with `pidFileCommand`, so the parent can
 * stop what the host left behind.
 */

export type RestartTeammate = { id: string; name: string; prompt: string };

export type ChildHost = {
	server: StartedNimblingsServer;
	model: RestartModelAdapter;
	workspaceRoot: string;
	/** Appends one evidence line the parent waits on. */
	emit(kind: string, data?: Record<string, unknown>): void;
	/** Kills this process at once (no cleanup runs): the hard kill the restart tests need. */
	die(): never;
	/** Keeps the host running until the parent sends a signal. */
	waitForParent(): Promise<never>;
	sendCaptain(text: string, clientCommandId: string): Promise<unknown>;
};

export type RestartScenario = {
	teammates?: RestartTeammate[];
	script: KeepScript;
	/** Runs when a request reaches the provider, before the scripted reply (e.g. to kill the host while that model call is in flight). */
	onRequest?: (call: KeepRequest, host: ChildHost) => void | Promise<void>;
	/** Existing embedding options of the child's product host (for example the Web fetch DNS seam the host already accepts). */
	serverOptions?: Pick<StartNimblingsServerInput, "webFetchRuntime">;
	run(host: ChildHost): Promise<void>;
};

/** The directory, inside the workspace, where commands write their pid (the parent reads it to stop what the host left behind). */
export const RESTART_PID_DIR = ".restart-pids";

/**
 * A shell command that records, while it is alive, its own pid and its process group ("<pid> <pgid>"), before running `body`. The
 * parent stops the recorded group (when it is not the test's own) and the pid; the group is read here because a leader that has
 * already exited can no longer be asked for it.
 */
export function pidFileCommand(name: string, body: string): string {
	return `mkdir -p ${RESTART_PID_DIR} && echo "$$ $(ps -o pgid= -p $$ | tr -d ' ')" > ${RESTART_PID_DIR}/${name}.pid && ${body}`;
}

/** A shell loop that waits for `file` and gives up on its own after `maxSeconds` (exit 3), so it never outlives a killed host. */
export function boundedGate(file: string, maxSeconds = 60): string {
	return `i=0; while [ ! -f ${file} ]; do i=$((i+1)); [ $i -gt ${testTime(maxSeconds * 20)} ] && exit 3; sleep 0.05; done`;
}

/** Waits (bounded) until a command started with `pidFileCommand(name, …)` has written its pid; returns it. */
export async function waitForPidFile(workspaceRoot: string, name: string, timeoutMs = 15_000): Promise<number> {
	const file = join(workspaceRoot, RESTART_PID_DIR, `${name}.pid`);
	const limitMs = testTime(timeoutMs);
	const deadline = Date.now() + limitMs;
	for (;;) {
		const pid = existsSync(file) ? Number(readFileSync(file, "utf8").trim().split(/\s+/)[0]) : 0;
		if (pid > 0) return pid;
		if (Date.now() > deadline) throw new Error(`No pid from command ${name} within ${limitMs} ms`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

export function writeRestartTeammates(workspaceRoot: string, teammates: readonly RestartTeammate[]): void {
	if (teammates.length === 0) return;
	const dir = join(workspaceRoot, ".nimblings", "teammates");
	mkdirSync(dir, { recursive: true });
	for (const teammate of teammates) {
		writeFileSync(join(dir, `${teammate.id}.md`),
			`---\nschema_version: 1\nid: ${teammate.id}\nname: ${teammate.name}\ndescription: Test Teammate ${teammate.id}.\n---\n${teammate.prompt}\n`, "utf8");
	}
}

export function appendRestartEvent(taskDir: string, kind: string, data: Record<string, unknown> = {}): void {
	appendFileSync(join(taskDir, "events.jsonl"), `${JSON.stringify({ kind, at: Date.now(), ...data })}\n`, "utf8");
}

export function sendCaptainMessage(server: StartedNimblingsServer, text: string, clientCommandId: string) {
	return postCaptainUserMessageRoute(server.context!, { sessionId: server.sessionId! }, {
		client_command_id: clientCommandId,
		payload: { message_text: text, conversation_id: "conversation_captain", requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
	});
}

const SCENARIOS: Record<string, RestartScenario> = {
	waiting_tool_spin_shell: waitingToolSpinScenario("ShellNode"),
	waiting_tool_spin_ainode: waitingToolSpinScenario("AINode"),
	/** The fixture's own check: a Captain Turn completes, a bounded background command runs, the host is killed. */
	smoke: {
		script: (call) => call.turnRequest === 1
			? { tools: [{ tool_call_id: "bg", tool_id: "tool:shell.exec", arguments_json: { command: pidFileCommand("smoke", "sleep 60"), mode: "background" } }] }
			: { text: "started" },
		async run(host) {
			await host.sendCaptain("start a background job", "smoke_message");
			await waitForPidFile(host.workspaceRoot, "smoke");
			host.emit("captain_done");
			host.die();
		},
	},
	/** A scenario that fails after its host started a foreground command: the parent's cleanup must still stop that command. */
	failing_after_command: {
		script: (call) => call.turnRequest === 1
			? { tools: [{ tool_call_id: "fg", tool_id: "tool:shell.exec", arguments_json: { command: pidFileCommand("left", boundedGate("never-opened")) } }] }
			: { text: "unused" },
		async run(host) {
			void host.sendCaptain("run a command", "failing_message");
			await waitForPidFile(host.workspaceRoot, "left");
			throw new Error("planned scenario failure after the command started");
		},
	},
	/** The same, but the host stays up until the parent sends SIGTERM (the normal close path). */
	smoke_close: {
		script: () => ({ text: "hello" }),
		async run(host) {
			await host.sendCaptain("hello", "smoke_close_message");
			host.emit("captain_done");
			await host.waitForParent();
		},
	},
};

/** Creates a small saved-draft Graph (one ShellNode) through the host's own revision service; graph.run takes its draft ids. */
export async function createDraftGraph(server: StartedNimblingsServer, draft?: ReturnType<ReturnType<typeof createGraphFixtureBuilder>["build"]>) {
	const created = await server.context!.graphRevisionService!.create({
		revision: {
			name: "Restart fixture graph", execution_profile: { rerun: "safe", recovery: "resume", reason: "Test graph" },
			draft_graph: draft ?? createGraphFixtureBuilder().start("start")
				.shellNode("work", { label: "Work", cwd: server.workspaceRoot, timeout_ms: 20_000, command: "echo GRAPH-RAN" })
				.end("end").edge("in", "start", "work").edge("out", "work", "end").build(),
		},
		actor: { actor_id: "actor_captain", actor_kind: "captain", captain_capability: true },
		requester: { kind: "captain_tool", captain_conversation_id: "conversation_captain", captain_turn_id: "create_fixture", tool_invocation_id: "create_fixture" },
		coordinate: { captain_turn_ordinal: 1, captain_model_call_ordinal: 1, model_tool_call_ordinal: 1 },
	});
	return { graph_id: created.graph.graph_id, graph_preview_id: created.preview.graph_preview_id, preview_hash: created.preview.preview_hash };
}

let draftGraph: Awaited<ReturnType<typeof createDraftGraph>> | undefined;

SCENARIOS.unadmitted_graph_run = {
	script: (call) => call.turnRequest === 1 && draftGraph
		? { tools: [{ tool_call_id: "run", tool_id: "tool:graph.run", arguments_json: { ...draftGraph } }] }
		: { text: "unused" },
	async run(host) {
		draftGraph = await createDraftGraph(host.server);
		// graph.run on a draft reads the latest preview of the Graph before its Run Command is admitted (captain-graph-run.ts). The host
		// dies on that read: the call has started, its Run Command does not exist yet.
		// The wrapper calls the real reader first, then records the facts and dies before the value goes back to graph.run.
		const store = host.server.context!.graphPreviewStore!;
		const readLatest = store.readLatestByGraph.bind(store);
		store.readLatestByGraph = (graphId) => {
			const preview = readLatest(graphId);
			const db = host.server.db!;
			const calls = db.sqlite.prepare("SELECT tool_invocation_id FROM tool_invocations WHERE tool_id='tool:graph.run'").all() as Array<{ tool_invocation_id: string }>;
			const commands = db.sqlite.prepare("SELECT COUNT(*) AS n FROM commands WHERE command_type='graph.run'").get() as { n: number };
			host.emit("dying_before_admission", {
				graph_id: graphId, preview_found: preview !== null, graph_run_calls: calls.length,
				tool_invocation_id: calls[0]?.tool_invocation_id, run_commands: commands.n,
			});
			return host.die();
		};
		void host.sendCaptain("run the graph", "unadmitted_message");
		await host.waitForParent();
	},
};

/** Session Pause or Continue as the page sends it; `sequence` is the control sequence the page last saw. */
export async function sessionControl(server: StartedNimblingsServer, action: "pause" | "continue", sequence: number, clientCommandId: string) {
	const result = await postSessionExecutionControlRoute(server.context!, { sessionId: server.sessionId!, action },
		{ client_command_id: clientCommandId, payload: { expected_control_sequence: sequence, requested_by: { actor_id: "actor_captain" } } });
	if ((result.body as { status?: string }).status !== "completed") throw new Error(`Session ${action}: ${JSON.stringify(result.body)}`);
}

const isCaptainCall = (call: KeepRequest) => call.actorId === "actor_captain";

SCENARIOS.task_background_command_paused = {
	teammates: [{ id: "worker", name: "Worker", prompt: "You do the tasks you are given." }],
	script: (call) => {
		if (isCaptainCall(call)) return call.turnRequest === 1
			? { tools: [{ tool_call_id: "delegate", tool_id: "tool:agent.spawn", arguments_json: { prompt: "WORKER task", mode: "background", target: { kind: "teammate", teammate_id: "worker" } } }] }
			: { text: "delegated" };
		// The worker's task Turn: one reply with a background command and a foreground command that waits for the gate.
		return call.turnRequest === 1
			? { tools: ([
				{ tool_call_id: "bg", tool_id: "tool:shell.exec", arguments_json: { command: pidFileCommand("task-bg", "sleep 60"), mode: "background" } },
				{ tool_call_id: "fg", tool_id: "tool:shell.exec", arguments_json: { command: pidFileCommand("task-fg", `${boundedGate("task-gate")}; echo gate passed`) } },
			] as ModelToolCall[]) }
			: { text: "worker done" };
	},
	async run(host) {
		await host.sendCaptain("delegate the task", "task_message");
		await waitForPidFile(host.workspaceRoot, "task-bg");
		// Paused while the foreground command still runs: when it ends, the task Turn stops before its next model request.
		await sessionControl(host.server, "pause", 0, "task_pause");
		writeFileSync(join(host.workspaceRoot, "task-gate"), "open");
		const db = host.server.db!;
		const deadline = Date.now() + testTime(15_000);
		while (!db.sqlite.prepare(`SELECT 1 FROM tool_invocations tool JOIN operations operation ON operation.operation_id=tool.tool_invocation_id
			WHERE tool.tool_id='tool:shell.exec' AND operation.operation_status='finished' AND tool.result_item_id IS NOT NULL
			  AND json_extract((SELECT json_body FROM conversation_items WHERE item_id=tool.source_tool_call_item_id), '$.model_tool_call_id')='fg'`).get()) {
			if (Date.now() > deadline) throw new Error("The foreground command of the task did not finish");
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		// Give the Turn the moment to reach the checkpoint before its next model request; a request would show in the model's log.
		await new Promise((resolve) => setTimeout(resolve, 300));
		host.emit("task_between_calls", { worker_requests: host.model.requests.filter((call) => !isCaptainCall(call)).length });
		host.die();
	},
};

/** Waits (bounded) until the Processes page shows the command whose text contains `needle` as no longer running. */
async function waitForCommandEnd(server: StartedNimblingsServer, needle: string, timeoutMs = 15_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const page = await readSessionProcesses(server.context!, 100);
		const entry = page.status === "ok" ? page.processes.find((process) => process.command.includes(needle)) : undefined;
		if (entry && entry.state !== "running") return;
		if (Date.now() > deadline) throw new Error(`Command ${needle} did not end: ${JSON.stringify(entry ?? null)}`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

/** Background command `name` that ends when its gate opens and prints a marker made at run time (NOTE-<NAME>-42). */
const noticeCommand = (name: string): ModelToolCall => ({
	tool_call_id: `bg_${name}`, tool_id: "tool:shell.exec",
	arguments_json: { command: pidFileCommand(`k34-${name}`, `${boundedGate(`gate-${name}`)}; echo NOTE-${name.toUpperCase()}-$((40+2))`), mode: "background" },
});
const openGate = (host: ChildHost, name: string) => writeFileSync(join(host.workspaceRoot, `gate-${name}`), "open");
const isNoticeRequest = (call: KeepRequest) => call.turnRequest === 1 && call.request.input.some((item) => (item.text ?? "").includes("[Runtime notice"));

SCENARIOS.notice_turn_cut = {
	// Captain starts three background commands A, B, C. A and B end while Captain's Turn waits on its second model request, so the
	// Turn-end scan queues them as one notice; that notice Turn is cut by the hard kill on its first model call while C still runs.
	script: (call) => {
		if (isNoticeRequest(call)) return { text: "read the notice" };
		return call.turnRequest === 1 ? { tools: [noticeCommand("a"), noticeCommand("b"), noticeCommand("c")] } : { text: "started three" };
	},
	async onRequest(call, host) {
		if (isNoticeRequest(call)) {
			// C is still running: the kill loses it, and the next host owes Captain its loss.
			host.emit("notice_turn_cut", { turn_id: call.turnId, notice_text: call.request.input.map((item) => item.text ?? "").join("\n") });
			host.die();
		}
		if (call.actorId === "actor_captain" && call.turnRequest === 2) {
			openGate(host, "a");
			openGate(host, "b");
			await waitForCommandEnd(host.server, "gate-a");
			await waitForCommandEnd(host.server, "gate-b");
		}
	},
	async run(host) {
		await host.sendCaptain("start three jobs", "k34_message");
		await host.waitForParent();
	},
};

SCENARIOS.background_child_cut = {
	// Captain delegates a background Nimbling and ends its Turn; the host dies while the Nimbling's first model call is in flight.
	script: (call) => {
		if (call.actorId === "actor_captain") return call.turnRequest === 1
			? { tools: [{ tool_call_id: "delegate", tool_id: "tool:agent.spawn", arguments_json: { prompt: "CHILD-CUT-JOB", mode: "background" } }] }
			: { text: "delegated" };
		return { text: "unused" };
	},
	async onRequest(call, host) {
		if (call.actorId !== "actor_captain") {
			host.emit("child_model_call_in_flight", { turn_id: call.turnId });
			host.die();
		}
	},
	async run(host) {
		await host.sendCaptain("delegate the job", "background_child_message");
		await host.waitForParent();
	},
};

/**
 * Dies between the handback record and the result: wraps `transaction` of the host's own SQLite connection. Every storage
 * transaction starts there (transaction-lifecycle.ts), so the first outermost transaction after the handback committed is reached
 * before the result can be stored. There, with no transaction open on the connection, it reads synchronously whether this call's
 * handback is stored and its result is not; when both hold it writes the evidence (synchronously) and kills the host without
 * calling the original. Until then every transaction is delegated unchanged; it counts them for the evidence.
 */
function dieAfterHandbackBeforeResult(host: ChildHost): void {
	dieAtFirstTransactionWhen(host, "dying_after_handback", (sqlite) => {
		const call = sqlite.prepare(`SELECT tool.tool_invocation_id, tool.result_item_id, operation.operation_status FROM tool_invocation_detachments moved
			JOIN tool_invocations tool ON tool.tool_invocation_id = moved.tool_invocation_id
			JOIN operations operation ON operation.operation_id = tool.tool_invocation_id
			WHERE moved.detached_by = 'handback'`).get() as { tool_invocation_id: string; result_item_id: string | null; operation_status: string } | null;
		if (!call || call.result_item_id !== null || !["starting", "running"].includes(call.operation_status)) return undefined;
		return { tool_invocation_id: call.tool_invocation_id, handback_stored: true, result_stored: false, operation_status: call.operation_status };
	});
}

/**
 * Kills the host at the first outermost storage transaction for which `facts` (read synchronously, with no transaction open on
 * the connection) returns evidence; the evidence is written first, and that transaction is not run. Until then every transaction is
 * delegated unchanged (their count goes into the evidence). `db.sqlite` is the statement-cache proxy
 * (storage/sqlite/statement-cache.ts): it opens every transaction with the raw connection's own `transaction`, and an assignment
 * through it lands on the raw connection, so the wrapper replaces the raw connection's method with one around bun's native one.
 */
export function dieAtFirstTransactionWhen(host: ChildHost, kind: string, facts: (sqlite: SessionDbHandle["sqlite"]) => Record<string, unknown> | undefined): void {
	const sqlite = host.server.db!.sqlite;
	const nativeTransaction = Database.prototype.transaction;
	let delegated = 0;
	const check = (raw: Database) => {
		if (raw.inTransaction) return;
		const evidence = facts(sqlite);
		if (!evidence) { delegated++; return; }
		host.emit(kind, { ...evidence, delegated_before: delegated });
		host.die();
	};
	(sqlite as unknown as { transaction: unknown }).transaction = function (this: Database, fn: (...args: unknown[]) => unknown) {
		const raw = this;
		const tx = nativeTransaction.call(raw, fn) as unknown as Record<string, (...args: unknown[]) => unknown> & ((...args: unknown[]) => unknown);
		const wrapped = ((...args: unknown[]) => { check(raw); return tx(...args); }) as typeof tx;
		for (const mode of ["deferred", "immediate", "exclusive"] as const)
			wrapped[mode] = (...args: unknown[]) => { check(raw); return tx[mode]!(...args); };
		return wrapped;
	};
}

SCENARIOS.task_handback_cut = {
	teammates: [{ id: "worker", name: "Worker", prompt: "You do the tasks you are given." }],
	script: (call) => {
		if (call.actorId === "actor_captain") return call.turnRequest === 1
			? { tools: [{ tool_call_id: "delegate", tool_id: "tool:agent.spawn", arguments_json: { prompt: "HANDBACK task", mode: "background", target: { kind: "teammate", teammate_id: "worker" } } }] }
			: { text: "delegated" };
		return call.turnRequest === 1
			? { tools: [{ tool_call_id: "long", tool_id: "tool:shell.exec", arguments_json: { command: pidFileCommand("k42", boundedGate("k42-gate")), handback_seconds: 30 } }] }
			: { text: "worker done" };
	},
	async run(host) {
		// The wrapped connection is the one the host's own runtime uses.
		host.emit("connection", { same_as_context: host.server.context!.db === host.server.db && host.server.context!.db.sqlite === host.server.db!.sqlite });
		dieAfterHandbackBeforeResult(host);
		await host.sendCaptain("delegate the task", "k42_message");
		await host.waitForParent();
	},
};

/** The conversation of a named Teammate in this Session (made when the host loads the Teammate). */
export function teammateConversationId(server: StartedNimblingsServer, teammateId: string): string {
	const row = server.db!.sqlite.prepare(`SELECT conversation.conversation_id FROM conversations conversation
		JOIN actors actor ON actor.actor_id = conversation.owner_actor_id WHERE actor.teammate_id = ?`).get(teammateId) as { conversation_id: string } | null;
	if (!row) throw new Error(`No conversation for Teammate ${teammateId}`);
	return row.conversation_id;
}

/**
 * K22: the owner (Captain, or Teammate `worker` in direct chat) starts a background command, then the host dies while the owner's
 * second model request is in flight: the next host offers that Turn for Resume, and the lost command's notice waits behind it.
 */
function cutWithLostCommand(owner: "captain" | "teammate"): RestartScenario {
	return {
		teammates: owner === "teammate" ? [{ id: "worker", name: "Worker", prompt: "You do the work you are asked to." }] : [],
		script: (call): ReturnType<KeepScript> => call.turnRequest === 1
			? { tools: [
				{ tool_call_id: "bg", tool_id: "tool:shell.exec", arguments_json: { command: pidFileCommand(`k22-${owner}`, boundedGate("k22-never")), mode: "background" } },
				// Still pending after the crash: this owner genuinely receives the later Stop/Kill summary.
				{ tool_call_id: "reminder", tool_id: "tool:captain.reminder_set", arguments_json: { delay_seconds: 86_400, note: "K22 retained source" } },
			] }
			: { text: "unused" },
		async onRequest(call, host) {
			if (call.turnRequest !== 2) return;
			host.emit("owner_cut", { turn_id: call.turnId });
			host.die();
		},
		async run(host) {
			if (owner === "captain") {
				await host.sendCaptain("K22 start a job", "k22_message");
			} else {
				// The Teammate's conversation as its page makes it when first opened.
				const conversationId = ensureTeammateConversation(host.server.db!, { teammate_id: "worker", name: "Worker" }).conversation_id;
				await handleAppServerHttpMutationRequest(host.server.context!, {
					method: "POST", path: `/sessions/${host.server.sessionId}/conversations/${conversationId}/agent-messages`,
					body: JSON.stringify({ client_command_id: "k22_message", payload: { message: "K22 start a job" } }),
				});
			}
			await host.waitForParent();
		},
	};
}
SCENARIOS.k22_captain = cutWithLostCommand("captain");
SCENARIOS.k22_teammate = cutWithLostCommand("teammate");

/**
 * K27: Teammate `worker`'s direct chat Turn runs a foreground command when the host dies, and a second message to it waits in its
 * queue. With `includeCaptain`, Captain is in the same state (a foreground command, a second message queued behind it).
 */
function queuedBehindCutCommand(includeCaptain: boolean): RestartScenario {
	return {
		teammates: [{ id: "worker", name: "Worker", prompt: "You do the work you are asked to." }],
		script: (call) => {
			const text = call.request.input.map((item) => item.text ?? "").join("\n");
			if (call.turnRequest === 1 && text.includes("FIRST")) {
				const name = call.actorId === "actor_captain" ? "k27-captain" : "k27-worker";
				return { tools: [{ tool_call_id: "fg", tool_id: "tool:shell.exec", arguments_json: { command: pidFileCommand(name, boundedGate(`${name}-gate`)) } }] };
			}
			return { text: "unused before the restart" };
		},
		async run(host) {
			const db = host.server.db!;
			const conversationId = ensureTeammateConversation(db, { teammate_id: "worker", name: "Worker" }).conversation_id;
			const toWorker = (text: string, id: string) => handleAppServerHttpMutationRequest(host.server.context!, {
				method: "POST", path: `/sessions/${host.server.sessionId}/conversations/${conversationId}/agent-messages`,
				body: JSON.stringify({ client_command_id: id, payload: { message: text } }),
			});
			await toWorker("FIRST job for the worker", "k27_worker_first");
			await waitForPidFile(host.workspaceRoot, "k27-worker");
			await toWorker("SECOND message for the worker", "k27_worker_second");
			if (includeCaptain) {
				void host.sendCaptain("FIRST job for Captain", "k27_captain_first");
				await waitForPidFile(host.workspaceRoot, "k27-captain");
				void host.sendCaptain("SECOND message for Captain", "k27_captain_second");
			}
			// Both second messages are queued (their owner is busy) before the host dies.
			const deadline = Date.now() + 15_000;
			const queued = () => (db.sqlite.prepare("SELECT COUNT(*) AS n FROM commands WHERE status='queued' AND client_command_id LIKE 'k27_%_second'").get() as { n: number }).n;
			while (queued() < (includeCaptain ? 2 : 1)) {
				if (Date.now() > deadline) throw new Error("The second messages were not queued");
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
			host.emit("queued_behind_command", { conversation_id: conversationId });
			host.die();
		},
	};
}
SCENARIOS.k27_teammate = queuedBehindCutCommand(false);
SCENARIOS.k27_teammate_and_captain = queuedBehindCutCommand(true);

SCENARIOS.web_fetch_on_close = {
	// Captain's web.fetch waits on a DNS answer that never comes (the host's own fetch DNS seam), when the host is closed normally.
	serverOptions: { webFetchRuntime: { dnsResolver: { resolve: (ignoredHostname, context) => new Promise((_, reject) => {
		context.signal.addEventListener("abort", () => reject(context.signal.reason ?? new Error("aborted")), { once: true });
	}) } } },
	script: (call) => call.turnRequest === 1
		? { tools: [{ tool_call_id: "fetch", tool_id: "tool:web.fetch", arguments_json: { url: "https://example.com/" } }] }
		: { text: "unused before the close" },
	async run(host) {
		void host.sendCaptain("fetch a page", "web_fetch_message");
		const db = host.server.db!;
		const deadline = Date.now() + testTime(15_000);
		while (!db.sqlite.prepare(`SELECT 1 FROM tool_invocations tool JOIN operations operation ON operation.operation_id = tool.tool_invocation_id
			WHERE tool.tool_id = 'tool:web.fetch' AND operation.operation_status = 'running'`).get()) {
			if (Date.now() > deadline) throw new Error("web.fetch did not start");
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		host.emit("fetch_in_flight");
		await host.waitForParent();
	},
};

SCENARIOS.shellnode_result_stored_node_running = {
	// Captain runs a one-ShellNode draft in the background; the host dies right after the ShellNode's command result is stored and
	// before the node moves on (the node is still running).
	script: (call) => call.turnRequest === 1 && draftGraph
		? { tools: [{ tool_call_id: "run", tool_id: "tool:graph.run", arguments_json: { ...draftGraph, mode: "background" } }] }
		: { text: "the Flow runs in the background" },
	async run(host) {
		draftGraph = await createDraftGraph(host.server);
		dieAtFirstTransactionWhen(host, "dying_with_shellnode_result_stored", (sqlite) => {
			const row = sqlite.prepare(`SELECT node.node_run_id, node.flow_run_id, flow.status AS flow_status, tool.tool_invocation_id
				FROM node_runs node JOIN flow_runs flow ON flow.flow_run_id = node.flow_run_id
				JOIN tool_invocations tool ON tool.direct_node_run_id = node.node_run_id
				JOIN operations operation ON operation.operation_id = tool.tool_invocation_id
				WHERE node.status = 'running' AND operation.operation_status = 'finished' AND operation.outcome = 'success'`).get() as Record<string, unknown> | null;
			return row ?? undefined;
		});
		void host.sendCaptain("run the graph in the background", "shellnode_window_message");
		await host.waitForParent();
	},
};

let aiNodeGraph: Awaited<ReturnType<typeof createDraftGraph>> | undefined;
SCENARIOS.ainode_tool_result_stored_flow_waiting = {
	// Captain runs a one-AINode draft in the background; the node's model runs a foreground command (it waits on a gate that never
	// opens). The host dies while the Flow waits on that tool. (A window with the command's result stored and the Flow still waiting
	// on the tool was looked for and never occurs: the Flow leaves waiting_tool in the transaction that stores the result.)
	script: (call) => {
		if (call.request.provenance?.graph_node_id === "ask") return call.turnRequest === 1
			? { tools: [{ tool_call_id: "quick", tool_id: "tool:shell.exec", arguments_json: { command: pidFileCommand("node-fg", boundedGate("node-fg-gate")) } }] }
			: { tools: [{ tool_call_id: "done", tool_id: "tool:ai_node.complete", arguments_json: { text: "node finished" } }] };
		return call.turnRequest === 1 && aiNodeGraph
			? { tools: [{ tool_call_id: "run", tool_id: "tool:graph.run", arguments_json: { ...aiNodeGraph, mode: "background" } }] }
			: { text: "the Flow runs in the background" };
	},
	async run(host) {
		aiNodeGraph = await createDraftGraph(host.server, createGraphFixtureBuilder().start("start")
			.aiNode("ask", { label: "Worker", context_mode: "fresh", initial_prompt: "Run the command, then complete." })
			.end("end").edge("in", "start", "ask").edge("out", "ask", "end").build());
		dieAtFirstTransactionWhen(host, "dying_with_node_tool_in_flight", (sqlite) => {
			const row = sqlite.prepare(`SELECT flow.flow_run_id, flow.status AS flow_status, turn_row.status AS turn_status, tool.tool_invocation_id
				FROM tool_invocations tool
				JOIN operations operation ON operation.operation_id = tool.tool_invocation_id
				JOIN model_calls call ON call.model_call_id = tool.source_model_call_id
				JOIN turns turn_row ON turn_row.turn_id = call.turn_id
				JOIN node_runs node ON node.node_run_id = turn_row.node_run_id
				JOIN flow_runs flow ON flow.flow_run_id = node.flow_run_id
				WHERE tool.tool_id = 'tool:shell.exec' AND tool.result_item_id IS NULL
				  AND operation.operation_status = 'running' AND flow.status = 'waiting_tool'`).get() as Record<string, unknown> | null;
			return row && existsSync(join(host.workspaceRoot, RESTART_PID_DIR, "node-fg.pid")) ? row : undefined;
		});
		void host.sendCaptain("run the worker graph in the background", "ainode_window_message");
		await host.waitForParent();
	},
};

/** Two ShellNodes in a row; the restart cases below kill the host after the first has succeeded and before the second has started. */
const twoStepGraph = (server: StartedNimblingsServer) => createGraphFixtureBuilder().start("start")
	.shellNode("first", { label: "First", cwd: server.workspaceRoot, timeout_ms: 20_000, command: "echo FIRST-RAN" })
	.shellNode("second", { label: "Second", cwd: server.workspaceRoot, timeout_ms: 20_000, command: "echo SECOND-RAN" })
	.end("end").edge("in", "start", "first").edge("next", "first", "second").edge("out", "second", "end").build();

/** No node is half done: "first" has succeeded and "second" has not started (it is absent or only ready). */
function dieBetweenSteps(host: ChildHost): void {
	dieAtFirstTransactionWhen(host, "dying_between_steps", (sqlite) => {
		const row = sqlite.prepare(`SELECT flow.flow_run_id, flow.status AS flow_status FROM flow_runs flow
			WHERE EXISTS (SELECT 1 FROM node_runs node WHERE node.flow_run_id = flow.flow_run_id AND node.graph_node_id = 'first' AND node.status = 'succeeded')
			  AND NOT EXISTS (SELECT 1 FROM node_runs node WHERE node.flow_run_id = flow.flow_run_id AND node.graph_node_id IN ('second','end') AND node.status <> 'ready')
			  AND flow.status NOT IN ('succeeded','failed','cancelled','interrupted')`).get() as Record<string, unknown> | null;
		if (!row) return undefined;
		const nodes = sqlite.prepare("SELECT graph_node_id, status FROM node_runs WHERE flow_run_id = ? ORDER BY rowid").all(String(row.flow_run_id));
		return { ...row, nodes: JSON.stringify(nodes) };
	});
}

let twoStepDraft: Awaited<ReturnType<typeof createDraftGraph>> | undefined;
for (const mode of ["background", "foreground"] as const) SCENARIOS[`flow_between_steps_${mode}`] = {
	// Captain runs the two-step draft (in the background, or waiting on it in the foreground); the host dies between the two steps.
	script: (call) => call.turnRequest === 1 && twoStepDraft
		? { tools: [{ tool_call_id: "run", tool_id: "tool:graph.run", arguments_json: { ...twoStepDraft, mode } }] }
		: { text: "unused before the kill" },
	async run(host) {
		twoStepDraft = await createDraftGraph(host.server, twoStepGraph(host.server));
		dieBetweenSteps(host);
		void host.sendCaptain(`run the two-step graph (${mode})`, `between_steps_${mode}_message`);
		await host.waitForParent();
	},
};

/**
 * The scenario of that name: one of this file's, or one from the partner's own scenario file (restart-codex-scenarios.support.ts),
 * loaded only when asked for, so a scenario module that fails to load cannot break the others. Both are loaded in the child process,
 * so neither may import vitest (directly or through the temp-database hooks or the flow harness).
 */
// Page acceptance uses a real source Turn at a provider boundary, not a forged epoch/Turn row.
for (const owner of ["captain", "teammate", "nimbling"] as const) for (const answered of [false, true]) {
 SCENARIOS[`page_reopen_${owner}_${answered ? "answered" : "unanswered"}`] = {
  teammates: owner === "teammate" ? [{ id: "page_reviewer", name: "Page reviewer", prompt: "Answer this direct conversation." }] : [],
  script: call => answered && call.turnRequest === 1
   ? { tools: [{ tool_call_id: "work", tool_id: "tool:shell.exec", arguments_json: { command: "printf 'page work completed'" } }] }
   : { text: "unreachable pending response" },
  async onRequest(call, host) {
   if (call.turnRequest !== (answered ? 2 : 1)) return;
   host.emit("page_reply_in_flight", { turn_id: call.turnId, conversation_id: call.request.provenance?.conversation_id, answered });
   const cancellation = call.cancellation;
   if (!cancellation) throw new Error("Missing product cancellation token");
   await new Promise<void>(resolveCancelled => {
    if (cancellation.aborted) resolveCancelled();
    else cancellation.onAbort(() => resolveCancelled());
   });
   throw new Error("Page fixture request cancelled by product shutdown");
  },
  async run(host) {
   const text = "PAGE-ORIGINAL-INPUT-UNIQUE";
   if (owner === "captain") void host.sendCaptain(text, "page_original");
   else {
    const handle = owner === "nimbling" ? createSidebarNimbling(host.server.db!)
     : ensureTeammateConversation(host.server.db!, { teammate_id: "page_reviewer", name: "Page reviewer" });
    await handleAppServerHttpMutationRequest(host.server.context!, { method: "POST", path: `/sessions/${host.server.sessionId}/conversations/${handle.conversation_id}/agent-messages`,
     body: JSON.stringify({ client_command_id: "page_original", payload: { message: text } }) });
   }
   await host.waitForParent();
  },
 };
}

export async function restartScenario(name: string): Promise<RestartScenario> {
	const scenario = SCENARIOS[name] ?? (await import("./restartCodexScenarios.support")).codexRestartScenario(name)
		?? (await import("./reopenBoundaries.support")).reopenBoundaryScenario(name)
		?? (await import("./restartShellCloseNotice.support")).shellCloseNoticeScenario(name)
		?? (await import("./restartFlowRetry.support")).flowRetryScenario(name)
		?? (await import("./restartSubgraphScenarios.support")).subgraphRestartScenario(name)
		?? (await import("./reopenReportScene.support")).reopenReportScene(name);
	if (!scenario) throw new Error(`Unknown restart scenario: ${name}`);
	return scenario;
}
