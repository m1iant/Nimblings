import { Database } from "bun:sqlite";
import { copyFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, vi } from "vitest";
import { applyHostModelLimits, TurnSteerContinuationRequiredError } from "../../../../core";
import { cleanupSessionShellProcesses, type AppServerContext } from "../../../../server";
import { handleAppServerHttpMutationRequest } from "../../../../server/http/mutationRouter";
import { shutdownProductSessionExecutionWaiters } from "../../../../server/bootstrap/start";
import { disposeCaptainReminderWatch } from "../../../../server/runtime/reminderWatch";
import { estimateModelRequestInputTokens, estimateTextTokens } from "../../../../modelContext";
import type { ModelRequest, ModelStreamEvent, ModelToolCall } from "../../../../model";
import * as storage from "../../../../storage";
import * as storageUtils from "../../../../storage/utils";
import { fileReadHandler } from "../../../../tools/builtins/filesystemTools";
import { readTurnSteersSync } from "../../../../storage/conversations/turnSteerState";
import { createDeterministicIdSource, createGraphFixtureBuilder } from "../..";
import { createInMemoryTeammateRegistry } from "../../harnesses/appServerHarness";
import { persistCompiledGraph } from "../../harnesses/flowHarness";
import { openTempSessionDb, reopenTempSessionDb } from "../../storage/tempSessionDbHooks";
import { ORDERED_INPUT_PNG, stageOrderedInputFixture } from "../orderedInput.support";
import { admitSteer, SteerAdapter, steerCaptainContext, steerSend } from "../steerRuntime.support";
import { steerTeammate } from "./agentTurnSteer.support";
import { firstTraceDifference } from "../../common/turnLoopTrace";

type Owner = "Captain" | "Agent" | "anonymous node" | "Teammate node";
export type GuideReentryMode = "reply" | "tool" | "tool and compaction";
const OLD = "OLD_FINAL_G7";
const FINAL = "GUIDED_FINAL_G7";
const compact = (request: ModelRequest) => request.tool_choice === "none";

/** External entropy only. Recreate each standard source at its saved prefix counters,
 * including already-forked sources; no owner, round, admission or request state is copied. */
function rewindableIds(seed: string) {
	const sources = new Map<string, ReturnType<typeof createDeterministicIdSource>>();
	function source(namespace: string): ReturnType<typeof createDeterministicIdSource> {
		if (!sources.has(namespace)) sources.set(namespace, createDeterministicIdSource(namespace));
		return {
			next: prefix => sources.get(namespace)!.next(prefix), peek: prefix => sources.get(namespace)!.peek(prefix),
			snapshot: () => sources.get(namespace)!.snapshot(), fork: name => source(`${namespace}:${name}`),
		};
	}
	return { ids: source(seed),
		snapshot: () => [...sources].map(([name, ids]) => [name, ids.snapshot()] as const),
		restore(snapshot: ReadonlyArray<readonly [string, Readonly<Record<string, number>>]>) {
			for (const name of sources.keys()) sources.set(name, createDeterministicIdSource(name));
			for (const [name, counters] of snapshot) {
				const ids = createDeterministicIdSource(name);
				for (const [prefix, count] of Object.entries(counters)) for (let n = 0; n < count; n++) ids.next(prefix);
				sources.set(name, ids);
			}
		},
	};
}

function databaseFacts(db: storage.SessionDbHandle): string {
	const tables = db.sqlite.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[];
	return JSON.stringify(tables.map(({ name }) => [name, db.sqlite.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()]));
}

function nextRequests(requests: ModelRequest[], from: number): ModelRequest[] {
	const ordinary = requests.findIndex((request, index) => index >= from && !compact(request));
	const next = requests.slice(from, ordinary < 0 ? undefined : ordinary + 1);
	expect(next.length, "the oracle must contain an actual next request").toBeGreaterThan(0);
	return next;
}

/** Same path and committed DB facts, original Turn/NodeRun, fresh public components.
 * This deliberately does not invoke host startup or the user Resume action. */
export async function checkGuideReentry(owner: Owner, guides: number, mode: GuideReentryMode): Promise<void> {
	const entropy = rewindableIds(`guide-reentry:${owner}:${guides}:${mode}`);
	const storageIds = entropy.ids.fork("storage");
	const mirrors = mkdtempSync(join(tmpdir(), "nimblings-guide-reentry-"));
	const clock = "2030-01-01T00:00:00.000Z";
	vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(clock));
	const idSpy = vi.spyOn(storageUtils, "newStorageId").mockImplementation(prefix => storageIds.next(prefix));
	const nowSpy = vi.spyOn(storageUtils, "nowIso").mockReturnValue(clock);
	const completion = storage.completeTurnWithAssistantOutput;
	const nodeCompletion = storage.completeAINodeTurn;
	let db!: storage.SessionDbHandle;
	let context: AppServerContext | undefined;
	let adapter!: SteerAdapter;
	let requestBytes = new Map<ModelRequest, string>();
	let targetTurn: string | undefined;
	let flowRunId: string | undefined;
	let phase = "live";
	let fileExecutions = 0, oldCompletions = 0;
	let fixtureError: unknown;
	const isNode = owner.endsWith("node");
	const limits = { "image-model": { context_window: 128_000, compact_percent: mode === "tool and compaction" ? 20 : 99 } };
	type Cut = { label: string; file: string; facts: string; ids: ReturnType<typeof entropy.snapshot>; from: number };
	const cuts: Cut[] = [];
	let imageInput: Awaited<ReturnType<typeof stageOrderedInputFixture>>;
	const ownRequests = () => adapter.requests.filter(request => request.provenance.turn_id === targetTurn);
	const ownRequestBytes = () => ownRequests().map(request => {
		const bytes = requestBytes.get(request);
		expect(bytes, "every provider request must have an entry-time byte witness").toBeDefined();
		return bytes!;
	});
	const ownImages = () => adapter.requests.flatMap((request, index) => request.provenance.turn_id === targetTurn ? [adapter.images[index]!] : []);
	function unpublished() {
		expect(db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(targetTurn!)).toMatchObject({ status: "running" });
		expect(db.sqlite.prepare("SELECT count(*) AS n FROM events WHERE event_type='turn.terminal' AND subject_id=?").get(targetTurn!)).toEqual({ n: 0 });
		if (isNode) expect(db.sqlite.prepare("SELECT count(*) AS n FROM node_results").get()).toEqual({ n: 0 });
	}
	function snapshot(label: string) {
		const file = join(mirrors, `${label}.sqlite`);
		const reader = new Database(db.session.db_path, { readonly: true, strict: true });
		try { reader.prepare("VACUUM INTO ?").run(file); } finally { reader.close(); }
		cuts.push({ label, file, facts: databaseFacts(db), ids: entropy.snapshot(), from: ownRequests().length });
	}
	function lateGuides(turnId: string) {
		if (turnId !== targetTurn || readTurnSteersSync(db, turnId).length) return;
		for (let n = 1; n <= guides; n++) admitSteer(db, turnId, `late_guide_${n}`, n === guides
			? { parts: [{ type: "text", text: `GUIDE_${n}` }, ...imageInput.parts] } : `GUIDE_${n}`);
	}
	const finishSpy = vi.spyOn(storage, "completeTurnWithAssistantOutput").mockImplementation((handle, input) => {
		if (input.status === "completed") lateGuides(input.turn_id);
		try { return completion(handle, input); }
		catch (error) {
			if (error instanceof TurnSteerContinuationRequiredError && phase === "live") {
				try { unpublished(); snapshot("guide"); } catch (error) { fixtureError ??= error; throw error; }
			}
			throw error;
		}
	});
	const nodeSpy = vi.spyOn(storage, "completeAINodeTurn").mockImplementation((handle, input) => {
		lateGuides(input.turn_id);
		try { return nodeCompletion(handle, input); }
		catch (error) {
			if (error instanceof TurnSteerContinuationRequiredError && phase === "live") {
				try { unpublished(); snapshot("guide"); } catch (error) { fixtureError ??= error; throw error; }
			}
			throw error;
		}
	});
	async function createContext() {
		requestBytes = new Map();
		adapter = new SteerAdapter(async function* (input): AsyncIterable<ModelStreamEvent> {
			const request = input.request;
			// Capture at provider entry; later owner work must not change the witness.
			requestBytes.set(request, JSON.stringify(request));
			if (request.provenance.node_run_id || owner === "Captain" || request.provenance.actor_id !== "actor_captain") targetTurn ??= request.provenance.turn_id;
			const selected = targetTurn ? readTurnSteersSync(db, targetTurn) : [];
			const guided = selected.length > 0;
			if (compact(request) && guided && request.provenance.turn_id === targetTurn) {
				expect(selected.map(row => row.status), "compaction must leave every late Guide pending").toEqual(Array(guides).fill("pending"));
				expect(request.input.some(item => selected.some(row => row.input_item_id === item.provenance?.ref))).toBe(false);
				for (let n = 1; n <= guides; n++) expect(JSON.stringify(request)).not.toContain(`GUIDE_${n}`);
				expect(adapter.images.at(-1), "compaction must not encode the pending Guide images").toEqual([]);
			}
			if (!compact(request) && guided && request.provenance.turn_id === targetTurn) unpublished();
			const readDone = db.sqlite.prepare("SELECT count(*) AS n FROM tool_invocations WHERE tool_id='tool:file.read'").get() as { n: number };
			const text = compact(request) ? "CHECKPOINT_G7" : guided ? FINAL : mode === "tool and compaction" ? OLD.repeat(12_000) : OLD;
			const call: ModelToolCall | undefined = !compact(request) && mode !== "reply" && !readDone.n
				? { tool_call_id: "read_g7", tool_id: "tool:file.read", arguments_json: { path: "reentry.txt" } }
				: !compact(request) && isNode && request.provenance.node_run_id
					? { tool_call_id: guided ? "guided_complete" : "old_complete", tool_id: "tool:ai_node.complete", arguments_json: { text: guided ? FINAL : OLD } } : undefined;
			// Upload tokens are consumable transport state, not part of the DB oracle.
			// Stage them only after the unread-result cut, immediately before the real
			// completion that admits the Guide; both continuations execute this step.
			if (!compact(request) && !guided && (!call || call.tool_id === "tool:ai_node.complete")) imageInput = await stageOrderedInputFixture(db);
			if (call) {
				if (isNode && call.tool_id === "tool:ai_node.complete") yield { kind: "text_delta", text };
				yield { kind: "tool_call_completed", tool_call: call };
			}
			else yield { kind: "text_delta", text };
			yield { kind: "completed", response: { status: "completed", stop_reason: call ? "tool_calls" : "stop", ...(call ? { tool_calls: [call] } : {}),
				usage: { input_tokens: estimateModelRequestInputTokens(request), output_tokens: call ? 1 : estimateTextTokens(text) } } };
		});
		context = await steerCaptainContext(db, adapter, { ids: entropy.ids.fork("runtime"), now: () => clock, modelLimits: limits,
			extraCapabilities: [{ capability_id: "runtime.guide_reentry.files", phase: "phase2", handlers: [fileReadHandler({ defaultCwd: db.session.project_root })] }],
			teammateRegistry: createInMemoryTeammateRegistry([steerTeammate(20)]).registry });
		const service = context.toolInvocationService!;
		const execute = service.execute.bind(service);
		service.execute = async input => {
			if (input.tool_id === "tool:file.read") fileExecutions++;
			if (input.model_tool_call_id === "old_complete") oldCompletions++;
			const result = await execute(input);
			try {
			if (input.tool_id === "tool:file.read" && phase === "live") {
				expect(result.result.ok, JSON.stringify(result.result)).toBe(true);
				const row = db.sqlite.prepare("SELECT tool.result_item_id, operation.outcome FROM tool_invocations tool JOIN operations operation ON operation.operation_id=tool.tool_invocation_id WHERE tool.tool_id='tool:file.read'").get() as { result_item_id: string; outcome: string };
				expect(row.outcome).toBe("success");
				expect(ownRequests().some(request => request.input.some(item => item.provenance?.ref === row.result_item_id))).toBe(false);
				expect(db.sqlite.prepare("SELECT count(*) AS n FROM events WHERE event_type='operation.starting' AND EXISTS (SELECT 1 FROM json_each(events.payload_json,'$.model_input_sample.tool_result_item_ids') WHERE value=?)").get(row.result_item_id)).toEqual({ n: 0 });
				snapshot("unread tool");
			}
			} catch (error) { fixtureError ??= error; throw error; }
			return result;
		};
	}
	async function idle() {
		await context?.captainInteractionService?.waitForIdle?.();
		await context?.agentRuntime?.waitForIdle();
		await context?.captainInteractionService?.waitForIdle?.();
	}
	async function close() {
		if (!context) return;
		await idle();
		shutdownProductSessionExecutionWaiters(context); disposeCaptainReminderWatch(context);
		await context.agentRuntime?.stop();
		await cleanupSessionShellProcesses(context); await context.shellProcessExitObserver?.close();
		context.captainInteractionService?.dispose?.(); context = undefined;
	}
	function guidedResult() {
		const rows = readTurnSteersSync(db, targetTurn!);
		expect(db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(targetTurn!), JSON.stringify(db.sqlite.prepare("SELECT payload_json FROM events WHERE subject_id=? AND event_type='turn.terminal'").all(targetTurn!))).toEqual({ status: "completed" });
		expect(rows.map(row => row.status), JSON.stringify({ phase, turns: db.sqlite.prepare("SELECT turn_id,status FROM turns").all(), nodes: db.sqlite.prepare("SELECT status,error_json FROM node_runs WHERE error_json IS NOT NULL").all(), completions: finishSpy.mock.calls.map(([, input]) => ({ turn: input.turn_id, status: input.status, diagnostics: input.diagnostics })), requestCount: ownRequests().length })).toEqual(Array(guides).fill("applied"));
		expect(db.sqlite.prepare("SELECT count(*) AS n FROM events WHERE event_type='steer.applied'").get()).toEqual({ n: guides });
		expect(db.sqlite.prepare("SELECT subject_id FROM events WHERE event_type='steer.applied' ORDER BY event_seq").all()).toEqual(rows.map(row => ({ subject_id: row.command.command_id })));
		for (const row of rows) expect(row.application?.model_call_id).not.toContain("_context_compaction");
		const request = ownRequests().find(request => !compact(request) && rows.every(row => request.input.some(item => item.provenance?.ref === row.input_item_id)));
		expect(request, JSON.stringify({ phase, rows, requests: ownRequests().map(request => ({ compact: compact(request), refs: request.input.map(item => item.provenance?.ref) })) })).toBeDefined();
		const indices = rows.map(row => { const at = request!.input.findIndex(item => item.provenance?.ref === row.input_item_id); expect(request!.input.filter(item => item.provenance?.ref === row.input_item_id)).toHaveLength(1); return at; });
		expect(indices).toEqual([...indices].sort((a, b) => a - b));
		for (const row of rows) {
			const item = request!.input.find(item => item.provenance?.ref === row.input_item_id)!;
			expect(item.text).toBe(row.text);
			expect(item.content).toEqual(row.parts);
		}
		const at = adapter.requests.indexOf(request!);
		expect(adapter.images[at]).toEqual([ORDERED_INPUT_PNG.toString("base64"), ORDERED_INPUT_PNG.toString("base64")]);
		expect(db.sqlite.prepare("SELECT count(*) AS n FROM tool_invocations WHERE tool_id='tool:file.read'").get()).toEqual({ n: mode === "reply" ? 0 : 1 });
		if (isNode) {
			const results = db.sqlite.prepare("SELECT json_body FROM node_results").all() as { json_body: string }[];
			expect(results.map(row => JSON.parse(row.json_body))).toEqual([{ text: FINAL }]);
		}
	}
	try {
		applyHostModelLimits(limits);
		db = await openTempSessionDb();
		writeFileSync(join(db.session.project_root, "reentry.txt"), "UNREAD_G7\n" + "actual file contents for the next request\n".repeat(240));
		await createContext();
		if (owner === "Captain") {
			const response = await steerSend(context!, "initial", "ORIGINAL TASK");
			if (fixtureError) throw fixtureError;
			expect(response.body.status, JSON.stringify(response)).toBe("completed");
		}
		else if (owner === "Agent") {
			const teammate = storage.ensureTeammateConversation(db, { teammate_id: "reviewer", name: "Reviewer" });
			await handleAppServerHttpMutationRequest(context!, { method: "POST", path: `/sessions/${context!.sessionId}/conversations/${teammate.conversation_id}/agent-messages`,
				body: JSON.stringify({ client_command_id: "initial", payload: { message: "ORIGINAL TASK" } }) });
		} else {
			const named = owner === "Teammate node";
			const graph = createGraphFixtureBuilder({ contract: { teammate_refs: named ? [{ teammateId: "reviewer" }] : [] } }).start("start")
				.aiNode("worker", { context_mode: "fresh", initial_prompt: "ORIGINAL TASK", ...(named ? { teammate_ref: { teammateId: "reviewer" } } : {}) })
				.end("end").edge("in", "start", "worker").edge("out", "worker", "end").build();
			await persistCompiledGraph(db, "snapshot_g7", graph, { teammateResolver: { async resolveTeammateRef(ref) { return { ok: true as const, ref }; } } });
			const run = await context!.flowRunService.startGraphVersionRun({ graphVersionId: "snapshot_g7", clientCommandId: "initial", requestedBy: { actorId: "actor_captain" } });
			flowRunId = run.flowRunId;
			await context!.flowRuntimeService!.kick({ flowRunId: flowRunId });
		}
		await idle(); if (fixtureError) throw fixtureError; guidedResult();
		expect(cuts.map(cut => cut.label)).toEqual(mode === "reply" ? ["guide"] : ["unread tool", "guide"]);
		const liveBytes = ownRequestBytes();
		const liveRequests = liveBytes.map(bytes => JSON.parse(bytes) as ModelRequest);
		const liveImages = structuredClone(ownImages());
		await close();
		for (const cut of cuts) {
			phase = cut.label;
			db.close();
			for (const suffix of ["-wal", "-shm"]) rmSync(db.session.db_path + suffix, { force: true });
			// Keep the Session path while replacing the prior SQLite file's inode.
			const replacement = db.session.db_path + ".replacement";
			copyFileSync(cut.file, replacement);
			renameSync(replacement, db.session.db_path);
			db = await reopenTempSessionDb(db);
			expect(databaseFacts(db), "opening an exact same-path mirror must not change persisted facts").toBe(cut.facts);
			entropy.restore(cut.ids);
			await createContext();
			expect(databaseFacts(db), "fresh component construction must not mutate the oracle facts").toBe(cut.facts);
			entropy.restore(cut.ids);
			if (owner === "Captain") await context!.captainInteractionService!.recoverTurn!(targetTurn!);
			else if (owner === "Agent") await context!.agentRuntime!.drainTurn(targetTurn!);
			else await context!.flowRuntimeService!.kick({ flowRunId: flowRunId! });
			await idle();
			const expected = nextRequests(liveRequests, cut.from);
			const restoredBytes = ownRequestBytes();
			const actual = nextRequests(restoredBytes.map(bytes => JSON.parse(bytes) as ModelRequest), 0);
			const expectedBytes = liveBytes.slice(cut.from, cut.from + expected.length);
			const actualBytes = restoredBytes.slice(0, actual.length);
			if (JSON.stringify(actualBytes) !== JSON.stringify(expectedBytes)) {
				throw new Error(`${owner}/${guides}/${mode}/${cut.label}: complete next request bytes differ\n${JSON.stringify(firstTraceDifference(expected, actual))}`);
			}
			expect(ownImages().slice(0, actual.length), "actual image encoder bytes").toEqual(liveImages.slice(cut.from, cut.from + expected.length));
			expect(actual.some(request => !compact(request)), "A compaction must be followed by an actual ordinary request; absence is not equivalence. " + JSON.stringify({ owner, guides, mode, cut: cut.label,
				live: expected.map(request => ({ compact: compact(request), provenance: request.provenance })),
				fresh: actual.map(request => ({ compact: compact(request), provenance: request.provenance })),
				turn: db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(targetTurn!),
				assistant: db.sqlite.prepare("SELECT length(text_body) AS chars,substr(text_body,1,24) AS prefix FROM conversation_items WHERE producer_turn_id=? AND item_kind='assistant_output' ORDER BY rowid").all(targetTurn!),
				steers: readTurnSteersSync(db, targetTurn!).map(row => ({ status: row.status, application: row.application })),
			})).toBe(true);
			if (mode === "tool and compaction" && cut.label === "guide") expect(compact(actual[0]!), "Guide reentry must exercise real compaction").toBe(true);
			guidedResult();
			expect(fileExecutions).toBe(mode === "reply" ? 0 : 1);
			if (isNode) expect(oldCompletions).toBe(mode === "reply" ? 1 : 2);
			await close();
		}
	} finally {
		try { await close(); }
		finally { finishSpy.mockRestore(); nodeSpy.mockRestore(); idSpy.mockRestore(); nowSpy.mockRestore(); vi.useRealTimers(); applyHostModelLimits(undefined); rmSync(mirrors, { recursive: true, force: true }); }
	}
}
