import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type {
	ModelCallPersistenceEvent,
	ModelProviderAdapter,
	ModelRequest,
} from "../../../../model";
import {
	closeSessionDb,
	createStorageModelCallPersistence,
	ensureCaptainActorConversation,
	openSessionDb,
	startTurn,
	terminalizeTurn,
} from "../../../../storage";
import { appendAcceptedItemInTx } from "../../../../storage/conversations/conversationItemWriter";
import { createTurnInTx } from "../../../../storage/conversations/turnWriter";
import { stopExactTurnInTx } from "../../../../storage/sessions/executionScopeStop";
import { createReplayModelFenceDiagnostics } from "../../../tooling/replay/engine/modelFenceDiagnostics";
import { writeReplayRequestExport } from "../../../tooling/replay/engine/replayRequestExport";

const at = (n: number) => `2026-11-23T00:00:00.${String(n).padStart(3, "0")}Z`;
async function fixture(
	run: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>,
) {
	const f = await setup();
	try {
		await run(f);
	} finally {
		await closeSessionDb(f.db);
		rmSync(f.root, { recursive: true, force: true });
	}
}
async function setup() {
	const root = mkdtempSync(join(tmpdir(), "nimblings-fence-diagnostics-"));
	const { db } = await openSessionDb({
		session_id: "session_fence",
		project_root: root,
	});
	ensureCaptainActorConversation(db, {
		actor_id: "actor_fence",
		conversation_id: "conversation_fence",
		created_at: at(0),
	});
	db.transaction((tx) => {
		appendAcceptedItemInTx(tx, {
			item_id: "input_fence",
			conversation_id: "conversation_fence",
			item_kind: "user_input",
			text_body: "Observe fence",
			created_at: at(1),
		});
		createTurnInTx(tx, {
			turn_id: "turn_fence",
			actor_id: "actor_fence",
			conversation_id: "conversation_fence",
			input_item_id: "input_fence",
			created_at: at(2),
		});
	});
	startTurn(db, "turn_fence", at(3));
	const request: ModelRequest = {
		model: { provider_id: "fake", model_id: "fake" },
		input: [],
		provenance: {
			session_id: "session_fence",
			actor_id: "actor_fence",
			conversation_id: "conversation_fence",
			turn_id: "turn_fence",
		},
	};
	const path = join(root, "model-completion-fenced.json");
	let clock = 10;
	const diagnostics = createReplayModelFenceDiagnostics({
		path,
		product_db: () => db,
		now: () => at(clock++),
	});
	const base = createStorageModelCallPersistence({
		db,
		now: () => at(clock++),
	});
	const persistence = diagnostics.decorate(base);
	const ids = await persistence.allocateIds({
		request,
		requested_model_call_id: "call_fence",
		requested_operation_id: "call_fence",
	});
	await persistence.appendEvent({
		...ids,
		event_type: "model.model_call.started",
		request,
		provenance: request.provenance,
		payload: { provider_id: "fake", model_id: "fake" },
	});
	const terminal: ModelCallPersistenceEvent = {
		...ids,
		event_type: "model.model_call.completed",
		provenance: request.provenance,
		response: {
			status: "completed",
			assistant_text: "done",
			tool_calls: [],
			stop_reason: "stop",
		},
		payload: { outcome: "success", operation_status: "finished" },
	};
	const adapter: ModelProviderAdapter = {
		id: "fake",
		capabilities: () => ({}),
		async *stream() {
			yield { kind: "completed", response: terminal.response! };
		},
	};
	const deliver = async () => {
		for await (const _ of diagnostics
			.observeAdapter(adapter)
			.stream({ request, call_context: ids })) {
			/* real observation seam */
		}
	};
	const read = () => JSON.parse(readFileSync(path, "utf8"));
	clock = 20;
	return {
		root,
		db,
		path,
		base,
		persistence,
		terminal,
		diagnostics,
		deliver,
		read,
	};
}

describe("first Replay model_completion_fenced diagnostic (no host/provider)", () => {
	it("captures early termination before result delivery, preserving the real storage error", async () =>
		fixture(async (f) => {
			f.db.transaction((tx) =>
				stopExactTurnInTx(
					tx,
					"turn_fence",
					"cancelled",
					at(15),
					"this_turn_only",
				),
			);
			await f.deliver();
			await expect(f.persistence.appendEvent(f.terminal)).rejects.toThrow(
				"model_completion_fenced: call_fence",
			);
			const report = f.read();
			expect(report.model_call).toMatchObject({
				model_call_id: "call_fence",
				operation_id: "call_fence",
				operation_status: "finished",
				outcome: "cancelled",
				actor_id: "actor_fence",
				conversation_id: "conversation_fence",
				turn_id: "turn_fence",
				terminal_at: at(15),
			});
			expect(report.model_call.started_at).toEqual(expect.any(String));
			expect(report.result_delivery.turn_terminal_event_seq).toBeGreaterThan(
				report.result_delivery.model_started_event_seq,
			);
			expect(report.turn).toMatchObject({
				status: "cancelled",
				terminal_at: at(15),
			});
			expect(report.turn.terminal_events).toEqual([
				expect.objectContaining({
					event_type: "turn.terminal",
					event_seq: expect.any(Number),
					occurred_at: at(15),
				}),
			]);
			// Stop settles the call as well as its Turn: both independently observed facts are true.
			expect(report.classification).toEqual({
				early_termination: true,
				duplicate_settlement: true,
			});
			expect(report.settlements.complete.observed_attempts).toHaveLength(1);
			expect(report.settlements.settle.model_call.count).toBe(1);
			expect(report.settlements.settle.turn.count).toBe(1);
			expect(report.settlements.fence.observed_count).toBe(1);
		}));
	it("captures repeated settlement and freezes the first evidence before later Turn shutdown", async () =>
		fixture(async (f) => {
			await f.deliver();
			await f.persistence.appendEvent(f.terminal);
			await expect(f.persistence.appendEvent(f.terminal)).rejects.toThrow(
				"model_completion_fenced",
			);
			const first = readFileSync(f.path, "utf8");
			expect(f.read()).toMatchObject({
				classification: {
					early_termination: false,
					duplicate_settlement: true,
				},
				model_call: { operation_status: "finished", outcome: "success" },
				turn: { status: "running", terminal_events: [] },
			});
			expect(
				f
					.read()
					.settlements.complete.observed_attempts.map(
						(a: { result: string }) => a.result,
					),
			).toEqual(["returned", "fenced"]);
			expect(f.read().settlements.settle.model_call).toMatchObject({
				count: 1,
				events: [expect.objectContaining({ event_type: "operation.terminal" })],
			});
			terminalizeTurn(f.db, {
				turn_id: "turn_fence",
				status: "completed",
				terminal_at: at(90),
			});
			await expect(f.persistence.appendEvent(f.terminal)).rejects.toThrow(
				"model_completion_fenced",
			);
			expect(readFileSync(f.path, "utf8")).toBe(first);
			// An isolated host restart creates another observer; the attempt's first file still wins.
			const restarted = createReplayModelFenceDiagnostics({
				path: f.path,
				product_db: () => f.db,
			});
			await expect(
				restarted.decorate(f.base).appendEvent(f.terminal),
			).rejects.toThrow("model_completion_fenced");
			expect(readFileSync(f.path, "utf8")).toBe(first);
		}));
	it("leaves no diagnostic for successful completion", async () =>
		fixture(async (f) => {
			await f.deliver();
			await f.persistence.appendEvent(f.terminal);
			expect(existsSync(f.path)).toBe(false);
		}));
	it("uses unknown when the result-delivery observation is absent", async () =>
		fixture(async (f) => {
			f.db.transaction((tx) =>
				stopExactTurnInTx(
					tx,
					"turn_fence",
					"cancelled",
					at(15),
					"this_turn_only",
				),
			);
			await expect(f.persistence.appendEvent(f.terminal)).rejects.toThrow(
				"model_completion_fenced",
			);
			expect(f.read().classification.early_termination).toBe("unknown");
			expect(f.read().settlements.complete.unobserved_attempt_count).toBe(
				"unknown",
			);
		}));
	it("does not mislabel shutdown after result delivery as early termination", async () =>
		fixture(async (f) => {
			await f.deliver();
			f.db.transaction((tx) =>
				stopExactTurnInTx(
					tx,
					"turn_fence",
					"cancelled",
					at(21),
					"this_turn_only",
				),
			);
			await expect(f.persistence.appendEvent(f.terminal)).rejects.toThrow(
				"model_completion_fenced",
			);
			expect(f.read()).toMatchObject({
				turn: { status: "cancelled" },
				result_delivery: {
					turn_status: "running",
					turn_terminal_event_seq: null,
				},
				classification: {
					early_termination: false,
					duplicate_settlement: true,
				},
			});
		}));
	it("preserves unrelated errors and original fence identity even if diagnostics cannot be written", async () =>
		fixture(async (f) => {
			const error = new Error("model_completion_fenced: call_fence");
			const observer = createReplayModelFenceDiagnostics({
				path: f.root,
				product_db: () => f.db,
			});
			const failed = observer.decorate({
				...f.base,
				allocateIds: (input) => f.base.allocateIds(input),
				writeArtifact: (input) => f.base.writeArtifact(input),
				async appendEvent() {
					throw error;
				},
			});
			await expect(failed.appendEvent(f.terminal)).rejects.toBe(error);
			const unrelated = new Error("other storage error");
			const pass = f.diagnostics.decorate({
				...failed,
				async appendEvent() {
					throw unrelated;
				},
			});
			await expect(pass.appendEvent(f.terminal)).rejects.toBe(unrelated);
			expect(existsSync(f.path)).toBe(false);
		}));
	it("retains first-fence evidence beside exported diagnostics after the temporary Replay root is removed", async () =>
		fixture(async (f) => {
			await f.deliver();
			await f.persistence.appendEvent(f.terminal);
			await expect(f.persistence.appendEvent(f.terminal)).rejects.toThrow(
				"model_completion_fenced",
			);
			const input = join(f.root, "input"),
				out = join(f.root, "export");
			mkdirSync(input);
			writeFileSync(join(input, "scenario.json"), "{}");
			writeFileSync(join(input, "conversation.jsonl"), "");
			const exportInput = {
				out_directory: out,
				input_directory: input,
				scenario_id: "fixture",
				artifact_directory: f.root,
				workspace_paths: [],
				captured: [],
				global_config_sha256: "fixture",
				expected_commit: null,
				actual_commit: null,
				checkout_dirty: null,
				terminal: {
					status: "failed" as const,
					phase: "action",
					failure_code: "ACTION_WAIT_TIMEOUT",
				},
			};
			const withFence = writeReplayRequestExport(exportInput);
			const exported = join(out, "model-completion-fenced.json");
			expect(readFileSync(exported, "utf8")).toBe(readFileSync(f.path, "utf8"));
			rmSync(f.path);
			expect(
				JSON.parse(readFileSync(exported, "utf8")).classification
					.duplicate_settlement,
			).toBe(true);
			// Reusing an output directory must not attribute an old fence to the next run.
			expect(writeReplayRequestExport(exportInput)).toEqual(withFence);
			expect(existsSync(exported)).toBe(false);
		}));
});
