import { Database } from "bun:sqlite";
import {
	chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { testTime } from "../../../support/common/testTime";
import {
	attemptFixture, scenarioInput, backgroundToolMissingScenario,
} from "../../../support/replay/engine/runtimeHarness.support";
import {
	executeReplayAttempt,
	reopenSelectedSessionForFrozenExport,
} from "../../../tooling/replay/engine/runtime";
import { reattachAuthorCheckpointTakeovers } from "../../../tooling/replay/engine/authorCheckpointTakeover";
import { CHECKPOINT_SCRATCH_STAGING_DIR } from "../../../tooling/replay/engine/authorCheckpoint";
import { SHELL_COLOR_ENVIRONMENT, ShellProcessSupervisor } from "../../../../tools/shell/processSupervisor";
import {
	createScratchDirectoryManager,
	scopeDirectorySegment,
	turnScratchScopeKey,
} from "../../../../tools/scratch/scratchDirectoryManager";
import { runReplayCli } from "../../../tooling/replay/engine/cli";
import { withTriggerSourceCompatibility, triggerSourceInputDigest } from "../../../tooling/replay/engine/triggerSourceCompat";
import {
	claimReplayResourceRuntimeQuiescenceAttestation,
} from "../../../tooling/replay/engine/replayResourceRuntimeBinding";
import {
	createReplayRequestRecorder, writeReplayRequestExport,
} from "../../../tooling/replay/engine/replayRequestExport";
import {
	parseScenarioInputDocuments, type LoadedScenarioInput,
} from "../../../tooling/replay/engine/scenarioInput";

// Native product contracts: copied state must resume without replaying old tools.
type Checkpoint =
	| { kind: "save"; directory: string; after_responses: number; after_action_id?: string; allow_takeover?: boolean }
	| { kind: "resume"; directory: string };
type Attempt = Parameters<typeof executeReplayAttempt>[0];
type Fixture = Awaited<ReturnType<typeof attemptFixture>>;
const roots: string[] = [];
let serial = 0;

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function checkpointDirectory() {
	const root = mkdtempSync(join(tmpdir(), "nimblings-author-checkpoint-"));
	roots.push(root);
	return join(root, "checkpoint");
}

function input(options: { missingFollowup?: boolean; background?: boolean; secondReply?: boolean } = {}) {
	const response = (entryId: string, turn: number, call: number, content: string) => ({
		entry_id: entryId, kind: "model_response", channel_id: "captain",
		turn_ordinal: turn, call_ordinal: call, role: "assistant", content, tool_calls: [],
	});
	const source = scenarioInput("strict_ready", [
		{
			...response("response-write", 1, 1, "Persist a real workspace change."),
			tool_calls: [{
				tool_call_id: "call-checkpoint-tool",
				tool_id: options.background ? "tool:shell.exec" : "tool:file.write",
				arguments_json: options.background ? {
					command: "sleep 60", cwd: ".", mode: "background",
					output_limit: { max_stdout_bytes: 1024, max_stderr_bytes: 1024 },
				} : {
					path: "checkpoint-proof.txt", content: "written by the real first Turn\n",
					create_dirs: true, overwrite: false,
				},
			}],
		},
		response("response-finish", 1, 2, "The first Turn is complete."),
		{
			entry_id: "message-captain-2", kind: "message", channel_id: "captain",
			turn_ordinal: 2, role: "user", content: "Continue using the saved work.",
		},
		response("response-second", 2, 1, "The next Turn is complete."),
	], { acceptance: { required_causal_links: ["response_to_model_call"] } });
	return parseScenarioInputDocuments(JSON.stringify({ ...source.scenario, input_state: "authoring" }),
		source.conversation.filter(row =>
			!(options.missingFollowup && row.entry_id === "response-finish") &&
			!(!options.secondReply && row.entry_id === "response-second"),
		).map(row => JSON.stringify(row)).join("\n"));
}

function productFactCount(fixture: Fixture, sql: string): number {
	const directory = join(fixture.binding.owned_paths.session, "sessions");
	let count = 0;
	for (const name of readdirSync(directory).filter(name => name.endsWith(".sqlite"))) {
		const db = new Database(join(directory, name), { readonly: true });
		try { count += (db.query(sql).get() as { n: number }).n; }
		finally { db.close(); }
	}
	return count;
}

function backgroundAgentInput() {
	const base = input({ secondReply: true });
	const template = backgroundToolMissingScenario();
	const spawn = template.conversation.find(row => row.entry_id === "response-graph-background-spawn-1")!;
	if (spawn.kind !== "model_response") throw new Error("Native spawn fixture changed.");
	const sourceCall = spawn.tool_calls[0]!;
	const child = template.conversation.find(row => row.entry_id === "response-agent-background-tool-1")!;
	const entries = base.conversation.flatMap(row => {
		if (row.entry_id === "response-write") return [{ ...row, tool_calls: [{ ...sourceCall, tool_call_id: "call-checkpoint-child", arguments_json: { ...(sourceCall.arguments_json as Record<string, unknown>), mode: "background" } }] }];
		if (row.entry_id === "response-finish") return [{ ...row, tool_calls: [{ tool_call_id: "captain-ready", tool_id: "tool:file.write", arguments_json: { path: "captain-ready", content: "ready", create_dirs: true, overwrite: false } }] },
			{ ...row, entry_id: "captain-completed", call_ordinal: 3, tool_calls: [] }];
		return row.entry_id === "message-captain-2" ? [] : [row];
	});
	if (child.kind !== "model_response") throw new Error("Native Agent fixture changed.");
	entries.push({ ...child, tool_calls: [{ tool_call_id: "child-gap-tool", tool_id: "tool:shell.exec", arguments_json: {
		command: "while test ! -f captain-ready; do sleep 0.01; done; sleep 0.1; printf child-ready", cwd: ".", mode: "foreground", timeout_ms: 5000,
		output_limit: { max_stdout_bytes: 1024, max_stderr_bytes: 1024 },
	} }] }, { ...child, entry_id: "child-completed", call_ordinal: 2, content: "Completed from the same Turn.", tool_calls: [] });
	return parseScenarioInputDocuments(JSON.stringify({ ...base.scenario,
		actors: [...base.scenario.actors, { actor_key: "child", expected_kind: "nimbling" }],
		channels: [...base.scenario.channels, { channel_id: "agent-background-tool-child", kind: "spawned_agent", actor_key: "child", parent_channel_id: "captain", parent_turn_ordinal: 1, parent_call_ordinal: 1, spawn_tool_call_id: "call-checkpoint-child" }],
		actions: base.scenario.actions.filter(action => action.action_id !== "captain-prompt-02").map(action => action.action_id === "captain-prompt-01" ? { ...action, wait_for: { kind: "notice.turn.completed", source: { channel_id: "captain", turn_ordinal: 1, call_ordinal: 1, tool_call_id: "call-checkpoint-child" } } } : action),
	}), entries.map(row => JSON.stringify(row)).join("\n"));
}

async function attempt(
	scenario: LoadedScenarioInput,
	checkpoint?: Checkpoint,
	hooks?: (fixture: Fixture) => Attempt["test_hooks"],
	prepare?: (fixture: Fixture) => void,
) {
	const fixture = await attemptFixture(`author-checkpoint-${++serial}`, scenario.scenario.scenario_id);
	roots.push(fixture.root);
	console.info("Author checkpoint fixture", JSON.stringify({
		run_id: fixture.runId, pid: process.pid, root: fixture.root,
		owned_paths: fixture.binding.owned_paths, port: fixture.port,
	}));
	prepare?.(fixture);
	const recorder = createReplayRequestRecorder();
	const ownedRealpaths = Object.fromEntries(Object.entries(fixture.binding.owned_paths).map(([role, path]) => [role, realpathSync(path)]));
	const extra = hooks?.(fixture);
	try {
		const options: Attempt & { author_checkpoint?: Checkpoint } = {
			mode: "authoring", run_id: fixture.runId, scenario_input: scenario,
			artifact_directory: fixture.artifacts, authority: fixture.authority, binding: fixture.binding,
			...(checkpoint ? { author_checkpoint: checkpoint } : {}),
			test_hooks: { ...extra, on_model_request(call) {
				recorder.on_model_request(call);
				extra?.on_model_request?.(call);
			} },
		};
		const result = await executeReplayAttempt(options);
		console.info("Author checkpoint outcome", JSON.stringify({ status: result.status, ...("failure_code" in result ? { code: result.failure_code } : {}), ...(result.status === "checkpoint_rejected" ? { message: result.message } : {}) }));
		const sessions = join(fixture.binding.owned_paths.session, "sessions");
		console.info("Author checkpoint product databases", JSON.stringify({
			run_id: fixture.runId,
			files: existsSync(sessions) ? readdirSync(sessions).filter(name => name.endsWith(".sqlite")) : [],
		}));
		const proof = join(fixture.binding.owned_paths.workspace, "checkpoint-proof.txt");
		return { result, fixture, recorder, ownedRealpaths, proof: existsSync(proof) ? readFileSync(proof, "utf8") : null };
	} finally {
		await fixture.binding.stop_observation();
		const cleanup = await fixture.scope.finalize(
			"succeeded", claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding),
		);
		console.info("Author checkpoint cleanup", JSON.stringify({
			run_id: fixture.runId, status: cleanup.status, cleanup: cleanup.cleanup,
			verified: cleanup.ledger.verified, violations: cleanup.violations,
		}));
		expect(cleanup).toMatchObject({
			status: "completed", cleanup: { status: "completed", errors: [] },
			ledger: { verified: { process_scope_empty: true, owned_paths_removed: true,
				ports: [{ host: "127.0.0.1", port: fixture.port, released: true }] } },
			violations: [],
		});
	}
}

const save = (directory: string, n = 2): Extract<Checkpoint, { kind: "save" }> => ({
	kind: "save", directory, after_responses: n, after_action_id: "captain-prompt-01",
});

function nextRequestBytes(run: Awaited<ReturnType<typeof attempt>>, scenario: LoadedScenarioInput) {
	const inputDirectory = join(run.fixture.root, "comparison-input");
	const output = join(run.fixture.root, "comparison-output");
	mkdirSync(inputDirectory);
	writeFileSync(join(inputDirectory, "scenario.json"), JSON.stringify(scenario.scenario));
	writeFileSync(join(inputDirectory, "conversation.jsonl"), scenario.conversation.map(row => JSON.stringify(row)).join("\n"));
	writeReplayRequestExport({
		out_directory: output, scenario_id: scenario.scenario.scenario_id, input_directory: inputDirectory,
		global_config_sha256: "same-fixture-config", expected_commit: null, actual_commit: null, checkout_dirty: null,
		terminal: { status: "failed", phase: "authoring_waiting_response", failure_code: "AUTHORING_WAITING_RESPONSE" },
		captured: run.recorder.captured(), artifact_directory: run.fixture.artifacts,
		owned_paths: run.fixture.binding.owned_paths, owned_realpaths: run.ownedRealpaths,
		workspace_paths: [...(existsSync(join(run.fixture.artifacts, "checkpoint-lineage.json")) ? [JSON.parse(readFileSync(join(run.fixture.artifacts, "checkpoint-lineage.json"), "utf8")).original_roots.workspace] : []), run.fixture.binding.owned_paths.workspace],
	});
	const rows = readFileSync(join(output, "requests.jsonl"), "utf8").trim().split("\n");
	const next = rows.filter(row => {
		const coordinate = JSON.parse(row).coordinate;
		return coordinate?.channel_id === "captain" && coordinate.turn_ordinal === 2 && coordinate.call_ordinal === 1;
	});
	expect(next).toHaveLength(1);
	return Buffer.from(JSON.stringify(JSON.parse(next[0]!).request));
}

describe("REPLAY-002 author quiet checkpoint contract", () => {
	it("refuses takeover when the old leader has exited but its process group remains alive", async () => {
		const directory = checkpointDirectory();
		const saved = await attempt(input({ background: true }), { ...save(directory), allow_takeover: true });
		expect(saved.result).toMatchObject({ status: "checkpoint_saved" });
		const manifest = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8"));
		const shell = manifest.takeovers.find((item: { kind: string }) => item.kind === "shell");
		const frozen = await reopenSelectedSessionForFrozenExport({ session_id: manifest.session_id,
			workspace_root: join(directory, "workspace"), source_path: join(directory, "session", "sessions", `${manifest.session_id}.sqlite`) });
		const supervisor = new ShellProcessSupervisor();
		const nativeKill = process.kill.bind(process);
		expect(() => nativeKill(shell.previous_pid, 0)).toThrow();
		const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
			if (pid === -shell.previous_pid && signal === 0) return true;
			return nativeKill(pid, signal);
		});
		try {
			await expect(reattachAuthorCheckpointTakeovers({ sessionId: manifest.session_id, db: frozen.product_db,
				context: { sessionId: manifest.session_id, db: frozen.product_db, shellProcessSnapshotSource: supervisor,
					get flowRunService(): never { throw new Error("Shell takeover must not access FlowRun service."); },
				}, items: manifest.takeovers,
			})).rejects.toThrow("source process group is still alive");
			expect(kill).toHaveBeenCalledWith(-shell.previous_pid, 0);
		} finally {
			kill.mockRestore();
			for (const ref of supervisor.listHeldProcessRefs()) await supervisor.stop(ref);
			await frozen.close();
		}
	}, testTime(20_000));

	it("rejects a checkpoint inside a non-Captain action without a saved command receipt", async () => {
		const directory = checkpointDirectory();
		const original = input();
		const scenario = parseScenarioInputDocuments(JSON.stringify({ ...original.scenario, actions: [
			...original.scenario.actions.filter(action => action.action_id !== "captain-prompt-02").map(action =>
				action.action_id === "captain-prompt-01" ? { ...action, wait_for: { kind: "command.result", status: "accepted" } } : action),
			{ action_id: "wait-for-captain", kind: "ui.wait_for", target: { ref: { type: "session", scope: "current" } },
				payload: {}, wait_for: { kind: "conversation.turn.status", channel_id: "captain", turn_ordinal: 1, status: "completed" }, timeout_ms: testTime(5000) },
		] }), original.conversation.filter(row => row.entry_id !== "message-captain-2").map(row => {
			if (row.kind !== "model_response") return row;
			if (row.entry_id === "response-write") return { ...row, tool_calls: [{ tool_call_id: "wait-for-action", tool_id: "tool:shell.exec", arguments_json: {
				command: "while test ! -f release-before-snapshot; do sleep 0.01; done; printf released", mode: "foreground", timeout_ms: testTime(5000),
				output_limit: { max_stdout_bytes: 1024, max_stderr_bytes: 1024 },
			} }] };
			return { ...row, tool_calls: [{ tool_call_id: "write-after-release", tool_id: "tool:file.write", arguments_json: {
				path: "after-release", content: "written", create_dirs: true, overwrite: false,
			} }] };
		}).map(row => JSON.stringify(row)).join("\n"));
		const saved = await attempt(scenario, { kind: "save", directory, after_responses: 2, allow_takeover: true }, fixture => ({
			before_action_boundary(action) {
				if (action.action_id === "wait-for-captain") writeFileSync(join(fixture.binding.owned_paths.workspace, "release-before-snapshot"), "release");
			},
		}));
		expect(saved.result).toMatchObject({ status: "checkpoint_rejected", failure_code: "checkpoint_action_unsupported", message: expect.stringContaining("ui.wait_for") });
		expect(existsSync(directory)).toBe(false);
	}, testTime(20_000));

	it.each(["process.stop", "process.signal"] as const)("restored Shell retains native %s and delivers its normal exit notice", async kind => {
		const original = input({ background: true, secondReply: true });
		const scenario = parseScenarioInputDocuments(JSON.stringify({ ...original.scenario, actions: [
			...original.scenario.actions.filter(action => action.action_id !== "captain-prompt-02"),
			{ action_id: "stop-restored-shell", kind, target: { ref: { type: "turn", scope: "for_channel", channel_id: "captain", turn_ordinal: 1 } },
				payload: { call_ordinal: 1, tool_call_id: "call-checkpoint-tool", ...(kind === "process.signal" ? { signal: "SIGTERM" } : {}) },
				wait_for: { kind: "notice.turn.completed", source: { channel_id: "captain", turn_ordinal: 1, call_ordinal: 1, tool_call_id: "call-checkpoint-tool" } }, timeout_ms: testTime(5000) },
		] }), original.conversation.filter(row => row.entry_id !== "message-captain-2").map(row => JSON.stringify(row)).join("\n"));
		const policy = { schema_version: 1, input_sha256: triggerSourceInputDigest(scenario),
			captain_user_turns: [{ source_action_id: "captain-prompt-01", message_entry_id: scenario.conversation.find(row => row.kind === "message")!.entry_id, conversation_channel: "captain", turn_kind: "user" }],
			inserted_turns: [{ source: "runtime_notices", conversation_channel: "captain", turn_kind: "notification", handling: "requires_real_response", turn_ordinal: 2,
				sources: [{ channel_id: "captain", turn_ordinal: 1, call_ordinal: 1, tool_call_id: "call-checkpoint-tool" }] }] };
		const directory = checkpointDirectory();
		const saved = await withTriggerSourceCompatibility(scenario, policy, () => attempt(scenario, { ...save(directory), allow_takeover: true }));
		expect(saved.result).toMatchObject({ status: "checkpoint_saved" });
		const manifest = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8"));
		const resumed = await withTriggerSourceCompatibility(scenario, policy, () => attempt(scenario, { kind: "resume", directory }));
		expect(resumed.result).toMatchObject({ status: "completed" });
		expect(resumed.recorder.captured()).toHaveLength(1);
		const directoryDb = join(resumed.fixture.artifacts, "product-db");
		const db = new Database(join(directoryDb, readdirSync(directoryDb).find(name => name.endsWith(".sqlite"))!), { readonly: true });
		try {
			expect(db.query("SELECT process_ref FROM shell_processes").all()).toEqual([{ process_ref: manifest.takeovers[0].process_ref }]);
			expect(db.query("SELECT COUNT(*) AS n FROM events WHERE event_type IN ('runtime_epoch.reopen_reported','runtime_epoch.lost')").get()).toEqual({ n: 0 });
		} finally { db.close(); }
	}, testTime(20_000));

	it("explicit takeover resumes a background Agent along its original spawn and model-gap Turn", async () => {
		const directory = checkpointDirectory();
		const scenario = backgroundAgentInput();
		const policy = { schema_version: 1, input_sha256: triggerSourceInputDigest(scenario),
			captain_user_turns: [{ source_action_id: "captain-prompt-01", message_entry_id: "message-captain-01", conversation_channel: "captain", turn_kind: "user" }],
			inserted_turns: [{ source: "runtime_notices", conversation_channel: "captain", turn_kind: "notification", handling: "requires_real_response", turn_ordinal: 2,
				sources: [{ channel_id: "captain", turn_ordinal: 1, call_ordinal: 1, tool_call_id: "call-checkpoint-child" }] }] };
		policy.captain_user_turns[0]!.message_entry_id = scenario.conversation.find(row => row.kind === "message")!.entry_id;
		const saved = await withTriggerSourceCompatibility(scenario, policy, () => attempt(scenario, { kind: "save", directory, after_responses: 4, allow_takeover: true }));
		expect(saved.result).toMatchObject({ status: "checkpoint_saved" });
		const manifest = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8"));
		const agent = manifest.takeovers.find((item: { kind: string }) => item.kind === "agent");
		expect(agent).toMatchObject({ agent_spawn_id: expect.any(String), actor_id: expect.any(String), conversation_id: expect.any(String), turn_id: expect.any(String) });
		const resumed = await withTriggerSourceCompatibility(scenario, policy, () => attempt(scenario, { kind: "resume", directory }));
		expect(resumed.result).toMatchObject({ status: "completed" });
		expect(JSON.parse(resumed.recorder.captured()[0]!.request_json).provenance.turn_id).toBe(agent.turn_id);
	}, testTime(20_000));

	it("explicit takeover parks Captain before allocating its next ModelCall and resumes the same Turn", async () => {
		const directory = checkpointDirectory();
		const scenario = input({ background: true, secondReply: true });
		const saved = await attempt(scenario, { kind: "save", directory, after_responses: 1, allow_takeover: true });
		expect(saved.result).toMatchObject({ status: "checkpoint_saved" });
		expect(saved.recorder.captured()).toHaveLength(1);
		const manifest = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8"));
		expect(manifest.takeovers).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "captain", turn_id: expect.any(String) }), expect.objectContaining({ kind: "shell" })]));
		const resumed = await attempt(scenario, { kind: "resume", directory });
		expect(resumed.result).toMatchObject({ status: "completed" });
		expect(JSON.parse(resumed.recorder.captured()[0]!.request_json).provenance.turn_id).toBe(manifest.takeovers.find((item: { kind: string }) => item.kind === "captain").turn_id);
	}, testTime(20_000));

	it("resumed model-gap Turn can stop at its first missing response after host registration", async () => {
		const directory = checkpointDirectory();
		const scenario = input({ missingFollowup: true, background: true });
		const saved = await attempt(scenario, { kind: "save", directory, after_responses: 1, allow_takeover: true });
		expect(saved.result).toMatchObject({ status: "checkpoint_saved" });
		const resumed = await attempt(scenario, { kind: "resume", directory });
		expect(resumed.result).toMatchObject({ status: "authoring_waiting_response", waiting: {
			coordinate: { channel_id: "captain", turn_ordinal: 1, call_ordinal: 2 },
		} });
		expect(resumed.recorder.captured()).toHaveLength(1);
		expect(existsSync(join(resumed.fixture.artifacts, "authoring-waiting-response.json"))).toBe(true);
	}, testTime(20_000));

	it("authenticates a resumed missing request inside its restored asynchronous action wait", async () => {
		const directory = checkpointDirectory();
		const original = input({ missingFollowup: true, background: true });
		const scenario = parseScenarioInputDocuments(JSON.stringify({ ...original.scenario, actions: original.scenario.actions.map(action =>
			action.action_id === "captain-prompt-01" ? { ...action, wait_for: {
				kind: "conversation.turn.status", channel_id: "captain", turn_ordinal: 1, status: "completed",
			} } : action,
		) }), original.conversation.map(row => JSON.stringify(row)).join("\n"));
		const saved = await attempt(scenario, { kind: "save", directory, after_responses: 1, allow_takeover: true });
		expect(saved.result).toMatchObject({ status: "checkpoint_saved" });
		const resumed = await attempt(scenario, { kind: "resume", directory }, () => ({
			async before_action_boundary() {
				// Startup can resume the Turn before the restored action's deadline exists.
				await new Promise(resolve => setTimeout(resolve, 25));
			},
		}));
		expect(resumed.result).toMatchObject({ status: "authoring_waiting_response", waiting: {
			coordinate: { channel_id: "captain", turn_ordinal: 1, call_ordinal: 2 },
		} });
		expect(resumed.recorder.captured()).toHaveLength(1);
	}, testTime(20_000));

	it("joins a parked takeover when its restored action fails before starting", async () => {
		const directory = checkpointDirectory();
		const scenario = input({ missingFollowup: true, background: true });
		const saved = await attempt(scenario, { kind: "save", directory, after_responses: 1, allow_takeover: true });
		expect(saved.result).toMatchObject({ status: "checkpoint_saved" });
		const resumed = await attempt(scenario, { kind: "resume", directory }, () => ({
			before_action_boundary() { throw new Error("Restored action failed before admission."); },
		}));
		expect(resumed.result).toMatchObject({ status: "failed", failure_code: "normalized_runtime_failed" });
		expect(resumed.recorder.captured()).toHaveLength(0);
	}, testTime(20_000));

	it("control: the existing native path consumes two replies, writes the file and exports Captain/2/1", async () => {
		const run = await attempt(input());
		expect(run.result).toMatchObject({ status: "authoring_waiting_response", waiting: {
			coordinate: { channel_id: "captain", turn_ordinal: 2, call_ordinal: 1 },
		} });
		expect(run.proof).toBe("written by the real first Turn\n");
		expect(run.recorder.captured()).toHaveLength(3);
	}, testTime(20_000));

	it("saves a quiet point and resumes the real next Turn without replaying the first ToolInvocation", async () => {
		const directory = checkpointDirectory();
		const saved = await attempt(input(), save(directory));
		expect(saved.result).toMatchObject({ status: "checkpoint_saved" });
		expect(saved.recorder.captured()).toHaveLength(2);
		expect(JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8"))).toMatchObject({
			schema_version: 1, consumed_responses: 2, takeovers: [], original_realpaths: saved.ownedRealpaths,
		});
		const resumed = await attempt(input({ secondReply: true }), { kind: "resume", directory });
		expect(resumed.result).toMatchObject({ status: "completed" });
		expect(JSON.parse(readFileSync(join(resumed.fixture.artifacts, "checkpoint-lineage.json"), "utf8")).original_realpaths).toEqual(saved.ownedRealpaths);
		expect(resumed.proof).toBe("written by the real first Turn\n");
		expect(resumed.recorder.captured()).toHaveLength(1);
		const snapshotDirectory = join(resumed.fixture.artifacts, "product-db");
		const files = readdirSync(snapshotDirectory).filter(name => name.endsWith(".sqlite"));
		expect(files).toHaveLength(1);
		const db = new Database(join(snapshotDirectory, files[0]!), { readonly: true });
		try {
			expect(db.query("SELECT COUNT(*) AS n FROM tool_invocations WHERE tool_id='tool:file.write'").get()).toEqual({ n: 1 });
			expect(db.query("SELECT COUNT(*) AS n FROM events WHERE event_type='runtime_epoch.reopen_reported'").get()).toEqual({ n: 0 });
			expect(db.query("SELECT COUNT(*) AS n FROM events WHERE event_type='queue.held'").get()).toEqual({ n: 0 });
			expect(db.query("SELECT end_kind FROM session_runtime_epochs ORDER BY opened_event_seq LIMIT 1").get()).toEqual({ end_kind: "closed" });
			expect(db.query("SELECT COUNT(*) AS n FROM session_runtime_epochs WHERE end_kind='lost'").get()).toEqual({ n: 0 });
		} finally { db.close(); }
	}, testTime(20_000));

	it("rejects N inside a genuinely running Turn before shutdown can make it look quiet", async () => {
		const directory = checkpointDirectory();
		let runningBeforeDelivery = 0;
		const run = await attempt(input({ missingFollowup: true }), save(directory, 1), fixture => ({
			before_replay_response_delivery() {
				runningBeforeDelivery = productFactCount(fixture, "SELECT COUNT(*) AS n FROM turns WHERE status='running'");
			},
		}));
		expect(runningBeforeDelivery).toBeGreaterThan(0);
		expect(run.result).toMatchObject({ status: "checkpoint_rejected", failure_code: "checkpoint_turn_active" });
		expect(existsSync(directory)).toBe(false);
	}, testTime(20_000));

	it("rejects a real managed background Shell even after its caller Turn completes", async () => {
		const directory = checkpointDirectory();
		let activeShells = 0;
		const run = await attempt(input({ background: true }), save(directory), fixture => ({
			after_action_boundary(action) {
				if (action.action_id !== "captain-prompt-01") return;
				activeShells = productFactCount(fixture, "SELECT COUNT(*) AS n FROM shell_processes shell JOIN operations operation ON operation.operation_id=shell.process_ref WHERE operation.operation_status NOT IN ('finished','crashed')");
			},
		}));
		expect(activeShells).toBeGreaterThan(0);
		expect(run.result).toMatchObject({ status: "checkpoint_rejected", failure_code: "checkpoint_background_shell_active" });
		expect(existsSync(directory)).toBe(false);
	}, testTime(20_000));

	it("explicit takeover saves a live background Shell and resumes its original process record and output", async () => {
		const directory = checkpointDirectory();
		const original = input({ background: true, secondReply: true });
		const scenario = parseScenarioInputDocuments(JSON.stringify(original.scenario), original.conversation.flatMap(row => {
			if (row.entry_id === "response-write") return [{ ...row, tool_calls: [{
				tool_call_id: "call-checkpoint-tool", tool_id: "tool:shell.exec", arguments_json: {
					command: "printf 'boot\\n'; if test ! -f takeover-started; then printf 'before\\n'; touch takeover-started; fi; while test ! -f takeover-finish; do sleep 0.02; done; printf 'after\\n'",
					mode: "background", readiness: { kind: "stdout_regex", pattern: "boot" },
					output_limit: { max_stdout_bytes: 1024, max_stderr_bytes: 1024 },
				},
			}] }];
			if (row.entry_id !== "response-second") return [row];
			return [{ ...row, tool_calls: [{ tool_call_id: "finish-takeover-shell", tool_id: "tool:file.write", arguments_json: {
				path: "takeover-finish", content: "finish", create_dirs: true, overwrite: false,
			} }] }, { ...row, entry_id: "response-second-finish", call_ordinal: 2, content: "Finished after the real resumed process." }];
		}).map(row => JSON.stringify(row)).join("\n"));
		const saved = await attempt(scenario, { ...save(directory), allow_takeover: true });
		expect(saved.result).toMatchObject({ status: "checkpoint_saved" });
		const manifest = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8"));
		expect(manifest.takeovers).toEqual([expect.objectContaining({ kind: "shell", process_ref: expect.any(String), environment: expect.any(Object), output_offset: expect.any(Object) })]);
		const resumed = await attempt(scenario, { kind: "resume", directory }, fixture => ({
			async after_action_boundary(action) {
				if (action.action_id !== "captain-prompt-02") return;
				const deadline = Date.now() + testTime(3_000);
				while (productFactCount(fixture, "SELECT COUNT(*) AS n FROM shell_processes s JOIN operations o ON o.operation_id=s.process_ref WHERE o.operation_status NOT IN ('finished','crashed')")) {
					if (Date.now() >= deadline) throw new Error("Resumed real background process did not finish.");
					await new Promise(resolve => setTimeout(resolve, 10));
				}
			},
		}));
		const files = readdirSync(join(resumed.fixture.artifacts, "product-db")).filter(name => name.endsWith(".sqlite"));
		const db = new Database(join(resumed.fixture.artifacts, "product-db", files[0]!), { readonly: true });
		try {
			expect(db.query("SELECT process_ref,exit_code,stdout_tail FROM shell_processes").all()).toEqual([{
				process_ref: manifest.takeovers[0].process_ref, exit_code: 0, stdout_tail: "boot\nbefore\nboot\nafter\n",
			}]);
			expect(db.query("SELECT COUNT(*) AS n FROM events WHERE event_type='runtime_epoch.reopen_reported'").get()).toEqual({ n: 0 });
		} finally { db.close(); }
	}, testTime(20_000));

	it("rejects a changed consumed response prefix before any resumed ModelCall", async () => {
		const directory = checkpointDirectory();
		expect((await attempt(input(), save(directory))).result).toMatchObject({ status: "checkpoint_saved" });
		const original = input();
		const changed = parseScenarioInputDocuments(JSON.stringify(original.scenario), original.conversation.map(row => JSON.stringify(
			row.entry_id === "response-finish" ? { ...row, content: "Changed after the checkpoint." } : row,
		)).join("\n"));
		const run = await attempt(changed, { kind: "resume", directory });
		expect(run.result).toMatchObject({ status: "checkpoint_rejected", failure_code: "checkpoint_prefix_mismatch" });
		expect(run.recorder.captured()).toHaveLength(0);
	}, testTime(20_000));

	it("exports the same next actual ModelRequest bytes as a full run under the existing normalization rules", async () => {
		const scenario = input();
		const full = await attempt(scenario);
		expect(full.result).toMatchObject({ status: "authoring_waiting_response" });
		const fullBytes = nextRequestBytes(full, scenario);
		const directory = checkpointDirectory();
		expect((await attempt(scenario, save(directory))).result).toMatchObject({ status: "checkpoint_saved" });
		const resumed = await attempt(scenario, { kind: "resume", directory });
		expect(resumed.result).toMatchObject({ status: "authoring_waiting_response", waiting: {
			coordinate: { channel_id: "captain", turn_ordinal: 2, call_ordinal: 1 },
		} });
		expect(resumed.recorder.captured()).toHaveLength(1);
		const nextBytes = nextRequestBytes(resumed, scenario);
		const differences: unknown[] = [];
		const diff = (a: unknown, b: unknown, path: string) => {
			if (JSON.stringify(a) === JSON.stringify(b)) return;
			if (a && b && typeof a === "object" && typeof b === "object") {
				for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) diff((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key], `${path}.${key}`);
			} else differences.push({ path, before: a, after: b });
		};
		diff(JSON.parse(fullBytes.toString()), JSON.parse(nextBytes.toString()), "request");
		console.info("Checkpoint next-request differences", JSON.stringify(differences));
		expect(nextBytes.equals(fullBytes)).toBe(true);
	}, testTime(20_000));

	it("only checkpoint-out seals the runtime epoch; ordinary authoring keeps Replay close", async () => {
		const ordinary = await attempt(input());
		const files = readdirSync(join(ordinary.fixture.artifacts, "product-db")).filter(name => name.endsWith(".sqlite"));
		const db = new Database(join(ordinary.fixture.artifacts, "product-db", files[0]!), { readonly: true });
		try { expect(db.query("SELECT end_kind FROM session_runtime_epochs ORDER BY opened_event_seq DESC LIMIT 1").get()).toEqual({ end_kind: null }); }
		finally { db.close(); }
		const directory = checkpointDirectory();
		expect((await attempt(input(), save(directory))).result.status).toBe("checkpoint_saved");
		for (const name of readdirSync(join(directory, "session/sessions")).filter(name => name.endsWith(".sqlite"))) {
			const savedDb = new Database(join(directory, "session/sessions", name), { readonly: true });
			try { expect(savedDb.query("SELECT end_kind FROM session_runtime_epochs ORDER BY opened_event_seq DESC LIMIT 1").get()).toEqual({ end_kind: "closed" }); }
			finally { savedDb.close(); }
		}
	}, testTime(20_000));

	it.each(["product_sha256", "tooling_sha256", "environment_sha256"])("rejects a changed %s with a rebuild instruction before starting the host", async key => {
		const directory = checkpointDirectory();
		expect((await attempt(input(), save(directory))).result.status).toBe("checkpoint_saved");
		const path = join(directory, "manifest.json"), manifest = JSON.parse(readFileSync(path, "utf8"));
		manifest[key] = "0".repeat(64); writeFileSync(path, JSON.stringify(manifest));
		const resumed = await attempt(input(), { kind: "resume", directory });
		expect(resumed.result).toMatchObject({ status: "checkpoint_rejected", failure_code: `checkpoint_${key}_mismatch`, message: expect.stringContaining("create a fresh checkpoint from the start") });
		expect(resumed.recorder.captured()).toHaveLength(0);
	}, testTime(20_000));

	it("rejects an altered checkpoint file and any change to the used action payload", async () => {
		const directory = checkpointDirectory();
		expect((await attempt(input(), save(directory))).result.status).toBe("checkpoint_saved");
		const original = input(), scenario = JSON.parse(JSON.stringify(original.scenario));
		scenario.actions[0].payload.title = "Changed used action";
		const changed = parseScenarioInputDocuments(JSON.stringify(scenario), original.conversation.map(row => JSON.stringify(row)).join("\n"));
		expect((await attempt(changed, { kind: "resume", directory })).result).toMatchObject({ status: "checkpoint_rejected", failure_code: "checkpoint_prefix_mismatch" });
		writeFileSync(join(directory, "workspace/checkpoint-proof.txt"), "changed copied bytes");
		const corrupt = await attempt(original, { kind: "resume", directory });
		expect(corrupt.result).toMatchObject({ status: "checkpoint_rejected", failure_code: "checkpoint_integrity_mismatch" });
		expect(corrupt.recorder.captured()).toHaveLength(0);
	}, testTime(20_000));

	it("preserves freshly provisioned read-only runtime files and rebinds only their exact confinement constant", async () => {
		const directory = checkpointDirectory();
		const prepare = (fixture: Fixture) => {
			const runtime = join(fixture.binding.owned_paths.workspace, "node_modules/playwright-core/lib"); mkdirSync(runtime, { recursive: true });
			for (const [file, bytes] of [["coreBundle.js", `before; const replayOwnedTmpdir = ${JSON.stringify(fixture.binding.owned_paths.tmpdir)}; after;`], ["unchanged.js", "same immutable package bytes"]]) {
				const path = join(runtime, file!); writeFileSync(path, bytes!); chmodSync(path, 0o444);
			}
		};
		expect((await attempt(input(), save(directory), undefined, prepare)).result.status).toBe("checkpoint_saved");
		const resumed = await attempt(input({ secondReply: true }), { kind: "resume", directory }, undefined, prepare);
		expect(resumed.result.status).toBe("completed");
		expect(JSON.parse(readFileSync(join(resumed.fixture.artifacts, "checkpoint-lineage.json"), "utf8")).preserved_runtime_files).toEqual(["node_modules/playwright-core/lib/coreBundle.js"]);
		const mismatch = await attempt(input(), { kind: "resume", directory }, undefined, fixture => {
			prepare(fixture);
			const path = join(fixture.binding.owned_paths.workspace, "node_modules/playwright-core/lib/unchanged.js");
			chmodSync(path, 0o600); writeFileSync(path, "different installed package bytes"); chmodSync(path, 0o444);
		});
		expect(mismatch.result).toMatchObject({ status: "checkpoint_rejected", failure_code: "checkpoint_runtime_mismatch" });
		expect(mismatch.recorder.captured()).toHaveLength(0);
	}, testTime(20_000));

	it("restores managed scratch contents and rebinds background Shell takeover to the resumed ScratchDirectoryManager", async () => {
		const directory = checkpointDirectory();
		const base = input({ background: true, secondReply: true });
		const entries = base.conversation.map(row => {
			if (row.kind !== "model_response" || row.entry_id !== "response-write") return row;
			return {
				...row,
				tool_calls: [{
					tool_call_id: "call-checkpoint-tool",
					tool_id: "tool:shell.exec",
					arguments_json: {
						command: [
							'if [ ! -f seed-done ]; then printf "from-pre-checkpoint" > "$NIMBLINGS_SCRATCH_DIR/carried.txt"; touch seed-done; fi',
							'printf "%s|%s" "$(cat "$NIMBLINGS_SCRATCH_DIR/carried.txt")" "$NIMBLINGS_SCRATCH_DIR" > scratch-takeover-proof.txt',
							'echo PROOF_WRITTEN',
							"sleep 60",
						].join("; "),
						cwd: ".",
						mode: "background",
						readiness: { kind: "stdout_regex", pattern: "PROOF_WRITTEN" },
						output_limit: { max_stdout_bytes: 1024, max_stderr_bytes: 1024 },
					},
				}],
			};
		});
		const scenario = parseScenarioInputDocuments(
			JSON.stringify(base.scenario),
			entries.map(row => JSON.stringify(row)).join("\n"),
		);
		const saved = await attempt(scenario, { kind: "save", directory, after_responses: 1, allow_takeover: true });
		expect(saved.result).toMatchObject({ status: "checkpoint_saved" });
		expect(existsSync(join(directory, "tmpdir", "nimblings-scratch"))).toBe(true);
		const manifest = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8"));
		const savedShell = manifest.takeovers.find((item: { kind: string }) => item.kind === "shell");
		expect(savedShell.environment.NIMBLINGS_SCRATCH_DIR).toContain(saved.ownedRealpaths.tmpdir);

		let resumedProof = "";
		let resumedTmpdirReal = "";
		const resumed = await attempt(scenario, { kind: "resume", directory }, fixture => ({
			before_product_close() {
				resumedTmpdirReal = realpathSync(fixture.binding.owned_paths.tmpdir);
				const proofPath = join(fixture.binding.owned_paths.workspace, "scratch-takeover-proof.txt");
				if (existsSync(proofPath)) resumedProof = readFileSync(proofPath, "utf8");
			},
		}));
		expect(resumed.result).toMatchObject({ status: "completed" });
		const [carriedContent, resumedScratchPath] = resumedProof.split("|");
		expect(carriedContent).toBe("from-pre-checkpoint");
		expect(resumedScratchPath).toContain(join(resumedTmpdirReal, "nimblings-scratch"));
		expect(resumedScratchPath).not.toBe(savedShell.environment.NIMBLINGS_SCRATCH_DIR);

		// Missing saved managed scratch snapshot must refuse Shell takeover instead of running unmanaged.
		const broken = checkpointDirectory();
		mkdirSync(broken, { recursive: true });
		const copyInto = (from: string, to: string) => {
			for (const name of readdirSync(from)) {
				if (from === directory && name === "tmpdir") continue;
				const src = join(from, name);
				const dst = join(to, name);
				if (existsSync(src) && readdirSync && (() => { try { readdirSync(src); return true; } catch { return false; } })()) {
					mkdirSync(dst, { recursive: true });
					copyInto(src, dst);
				} else {
					writeFileSync(dst, readFileSync(src));
				}
			}
		};
		copyInto(directory, broken);
		const brokenManifest = JSON.parse(readFileSync(join(broken, "manifest.json"), "utf8"));
		for (const key of Object.keys(brokenManifest.files)) {
			if (key.startsWith("tmpdir/")) delete brokenManifest.files[key];
		}
		writeFileSync(join(broken, "manifest.json"), JSON.stringify(brokenManifest, null, 2));
		const refused = await attempt(scenario, { kind: "resume", directory: broken });
		expect(refused.result).toMatchObject({ status: "checkpoint_rejected", failure_code: "checkpoint_invalid" });
	}, testTime(25_000));

	it("preserves shared checkpoint-scratch across multi-session takeover and restores ended vs active scope lifecycle", async () => {
		const dirA = checkpointDirectory();
		const dirB = checkpointDirectory();
		const scenarioActive = input({ background: true, secondReply: true });
		const savedActive = await attempt(scenarioActive, { kind: "save", directory: dirA, after_responses: 1, allow_takeover: true });
		expect(savedActive.result).toMatchObject({ status: "checkpoint_saved" });
		const savedEnded = await attempt(scenarioActive, { kind: "save", directory: dirB, after_responses: 2, allow_takeover: true });
		expect(savedEnded.result).toMatchObject({ status: "checkpoint_saved" });

		const manifestA = JSON.parse(readFileSync(join(dirA, "manifest.json"), "utf8"));
		const manifestB = JSON.parse(readFileSync(join(dirB, "manifest.json"), "utf8"));
		const shellA = manifestA.takeovers.find((item: { kind: string }) => item.kind === "shell");
		const shellB = manifestB.takeovers.find((item: { kind: string }) => item.kind === "shell");
		expect(shellA).toBeTruthy();
		expect(shellB).toBeTruthy();
		expect(manifestA.takeovers.some((item: { kind: string }) => item.kind === "captain")).toBe(true);
		expect(manifestB.takeovers.some((item: { kind: string }) => item.kind === "captain")).toBe(false);

		const sharedTmp = mkdtempSync(join(tmpdir(), "nimblings-multi-session-takeover-"));
		roots.push(sharedTmp);
		const scratchBase = join(sharedTmp, "nimblings-scratch");
		const stagingRoot = join(sharedTmp, CHECKPOINT_SCRATCH_STAGING_DIR);
		mkdirSync(join(stagingRoot, "ns-a"), { recursive: true });
		mkdirSync(join(stagingRoot, "ns-b"), { recursive: true });

		const frozenA = await reopenSelectedSessionForFrozenExport({
			session_id: manifestA.session_id,
			workspace_root: join(dirA, "workspace"),
			source_path: join(dirA, "session", "sessions", `${manifestA.session_id}.sqlite`),
		});
		const frozenB = await reopenSelectedSessionForFrozenExport({
			session_id: manifestB.session_id,
			workspace_root: join(dirB, "workspace"),
			source_path: join(dirB, "session", "sessions", `${manifestB.session_id}.sqlite`),
		});
		const turnIdA = (frozenA.product_db.sqlite.prepare(
			"SELECT COALESCE(ti.direct_turn_id, mc.turn_id) AS turn_id FROM tool_invocations ti LEFT JOIN model_calls mc ON mc.model_call_id = ti.source_model_call_id WHERE ti.tool_invocation_id = ?",
		).get(shellA.tool_invocation_id) as { turn_id: string }).turn_id;
		const turnIdB = (frozenB.product_db.sqlite.prepare(
			"SELECT COALESCE(ti.direct_turn_id, mc.turn_id) AS turn_id FROM tool_invocations ti LEFT JOIN model_calls mc ON mc.model_call_id = ti.source_model_call_id WHERE ti.tool_invocation_id = ?",
		).get(shellB.tool_invocation_id) as { turn_id: string }).turn_id;
		const scopeKeyA = turnScratchScopeKey(turnIdA);
		const scopeKeyB = turnScratchScopeKey(turnIdB);
		const stagedA = join(stagingRoot, "ns-a", scopeDirectorySegment(scopeKeyA));
		const stagedB = join(stagingRoot, "ns-b", scopeDirectorySegment(scopeKeyB));
		mkdirSync(join(stagedA, "scratch"), { recursive: true });
		mkdirSync(join(stagedA, "spill"), { recursive: true });
		writeFileSync(join(stagedA, "scratch", "a.txt"), "session-a-scratch");
		mkdirSync(join(stagedB, "scratch"), { recursive: true });
		mkdirSync(join(stagedB, "spill"), { recursive: true });
		writeFileSync(join(stagedB, "scratch", "b.txt"), "session-b-scratch");

		const scratchManager = createScratchDirectoryManager({ baseDir: scratchBase, namespace: "resumed-multi" });
		const supervisor = new ShellProcessSupervisor();
		const rebindForShared = (item: typeof shellA, ns: string, scopeKey: string, workspaceDir: string) => {
			const stagedScratch = join(scratchBase, ns, scopeDirectorySegment(scopeKey), "scratch");
			const nextEnv = {
				...process.env,
				...SHELL_COLOR_ENVIRONMENT,
				NIMBLINGS_SCRATCH_DIR: stagedScratch,
			};
			const filtered = Object.fromEntries(Object.entries(nextEnv).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
			return {
				...item,
				input: { ...item.input, cwd: workspaceDir, env: { NIMBLINGS_SCRATCH_DIR: stagedScratch } },
				environment: filtered,
			};
		};
		const itemsA = manifestA.takeovers.map((item: { kind: string }) =>
			item.kind === "shell" ? rebindForShared(item, "ns-a", scopeKeyA, join(dirA, "workspace")) : item,
		);
		const itemsB = manifestB.takeovers.map((item: { kind: string }) =>
			item.kind === "shell" ? rebindForShared(item, "ns-b", scopeKeyB, join(dirB, "workspace")) : item,
		);
		try {
			// Session A reattaches first; Session B's staged directory must remain intact.
			await reattachAuthorCheckpointTakeovers({
				sessionId: manifestA.session_id,
				db: frozenA.product_db,
				context: {
					sessionId: manifestA.session_id,
					db: frozenA.product_db,
					shellProcessSnapshotSource: supervisor,
					scratchManager,
					get flowRunService(): never { throw new Error("Shell takeover must not access FlowRun service."); },
				},
				items: itemsA,
			});
			expect(existsSync(stagedA)).toBe(false);
			expect(existsSync(join(stagedB, "scratch", "b.txt"))).toBe(true);
			const scopeA = scratchManager.lookupScope(scopeKeyA);
			if (!scopeA) throw new Error("Expected scopeA to be restored");
			expect(readFileSync(join(scopeA.scratchDir, "a.txt"), "utf8")).toBe("session-a-scratch");
			expect(scratchManager.activePins(scopeKeyA)).toContain(shellA.process_ref);

			// Session B reattaches second from the shared stagingRoot, then empty stagingRoot cleans up.
			await reattachAuthorCheckpointTakeovers({
				sessionId: manifestB.session_id,
				db: frozenB.product_db,
				context: {
					sessionId: manifestB.session_id,
					db: frozenB.product_db,
					shellProcessSnapshotSource: supervisor,
					scratchManager,
					get flowRunService(): never { throw new Error("Shell takeover must not access FlowRun service."); },
				},
				items: itemsB,
			});
			expect(existsSync(stagingRoot)).toBe(false);
			const scopeB = scratchManager.lookupScope(scopeKeyB);
			if (!scopeB) throw new Error("Expected scopeB to be restored");
			expect(readFileSync(join(scopeB.scratchDir, "b.txt"), "utf8")).toBe("session-b-scratch");
			expect(scratchManager.activePins(scopeKeyB)).toContain(shellB.process_ref);

			// R2: Stopping Session B's shell (whose owning Turn already completed) automatically removes scopeB.
			await supervisor.stop(shellB.process_ref);
			expect(scratchManager.hasScope(scopeKeyB)).toBe(false);
			expect(existsSync(scopeB.rootDir)).toBe(false);

			// R2: Stopping Session A's shell (whose owning Turn is still parked/active) must keep scopeA alive.
			await supervisor.stop(shellA.process_ref);
			expect(scratchManager.hasScope(scopeKeyA)).toBe(true);
			expect(existsSync(join(scopeA.scratchDir, "a.txt"))).toBe(true);
		} finally {
			for (const ref of supervisor.listHeldProcessRefs()) await supervisor.stop(ref);
			scratchManager.disposeAll();
			await frozenA.close();
			await frozenB.close();
		}
	}, testTime(25_000));

	it("strict rejects checkpoint flags at argument validation", async () => {
		const directory = checkpointDirectory();
		expect(await runReplayCli("strict", [
			"--scenario", "example-3-parallel-audit", "--run-id", "run-checkpoint-strict",
			"--resume-checkpoint", directory,
		])).toMatchObject({ phase: "arguments", failure_code: "invalid_arguments" });
		expect(existsSync(directory)).toBe(false);
	});
});
