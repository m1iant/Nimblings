import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { commandResultDTOSchema } from "../../../../../core";
import {
	PendingSendController,
	type PendingSend,
	type PendingSendDependencies,
} from "../../../../../webUI/conversations/input/pendingSendController";
import { ConversationTransportError } from "../../../../../webUI/conversations/input/conversationInputTransport";
import { prepareOrderedSend } from "../../../../../webUI/conversations/input/conversationMessageCommand";
import {
	createInputDraft,
	createInputDraftFromParts,
	type InputDraft,
} from "../../../../../webUI/conversations/input/orderedInputDraft";
import { filterVisibleLocalPendingJobs } from "../../../../../webUI/conversations/input/conversationQueuePanel";
import { prepareEditablePendingDraft } from "../../../../../webUI/conversations/input/pendingSendQueue";
import { createClientCommandId } from "../../../../../webUI/data/commandClient";
import type { InputImageUploadDTO } from "../../../../../webUI/conversations/input/conversationInputImageClient";

const ack = commandResultDTOSchema.parse({
	status: "accepted",
	command_id: "cmd_1",
	command_type: "captain_turn.submit",
});

function createMemoryStorage(): Storage {
	const map = new Map<string, string>();
	return {
		get length() {
			return map.size;
		},
		clear: () => map.clear(),
		getItem: (key: string) => map.get(key) ?? null,
		key: (index: number) => [...map.keys()][index] ?? null,
		removeItem: (key: string) => {
			map.delete(key);
		},
		setItem: (key: string, value: string) => {
			map.set(key, value);
		},
	};
}

function makeJobInput(
	id: string,
	text: string,
	target: PendingSend["target"] = { kind: "captain", conversationId: "conv_1" },
	sessionId = "sess_1",
) {
	const draft = createInputDraft(text);
	const requestedBy = { actor_id: "actor_captain", conversation_id: target.conversationId };
	return {
		draft,
		requestedBy,
		target,
		prepared: prepareOrderedSend(
			{ sessionId, clientCommandId: id, requestedBy },
			{ target, inputContent: { parts: [{ type: "text", text }] } },
		),
	};
}

async function flush() {
	for (let i = 0; i < 15; i++) await Promise.resolve();
}

const controllers: PendingSendController[] = [];

beforeEach(() => {
	vi.stubGlobal("sessionStorage", createMemoryStorage());
});

afterEach(() => {
	for (const c of controllers.splice(0)) c.dispose();
	vi.unstubAllGlobals();
});

describe("Pending send edits, cancellation and queue recovery", () => {
	it("only resumes a pending cancellation and its edit in the original workspace", async () => {
		const send = vi.fn(async () => ack);
		const cancel = vi.fn(async () => ({ status: "cancelled" as const }));
		const deps: PendingSendDependencies = {
			send,
			cancel,
			lookup: async () => ({ status: "absent" }),
			prepare: (_job, draft, id) => makeJobInput(id ?? "edited", draft.parts
				.map(part => part.type === "text" ? part.text : "").join("")).prepared,
			settled: vi.fn(),
		};
		const original = new PendingSendController({
			...deps, send: () => new Promise(() => {}),
		}, "workspace-a");
		const other = new PendingSendController(undefined, "workspace-b");
		const restored = new PendingSendController(undefined, "workspace-a");
		controllers.push(original, other, restored);
		original.enqueue(makeJobInput("first", "original"));
		original.requestCancel("first", createInputDraft("replacement"));
		original.dispose();
		other.configure(deps);
		expect(other.getSnapshot()).toHaveLength(0);
		expect(cancel).not.toHaveBeenCalled();
		restored.configure(deps);
		await flush();
		expect(cancel).toHaveBeenCalledTimes(1);
		expect(send).toHaveBeenCalledTimes(1);
		expect(send).toHaveBeenCalledWith(expect.objectContaining({ clientCommandId: "edited" }), expect.anything());
	});

	it("preserves alreadyDelivered replacement edit across confirmDelivered and localJobs filtering", async () => {
		let resolveSend!: (value: typeof ack) => void;
		const deps: PendingSendDependencies = {
			send: vi.fn(() => new Promise<typeof ack>((resolve) => { resolveSend = resolve; })),
			lookup: vi.fn(async () => ({ status: "absent" as const })),
			cancel: vi.fn(async () => ({
				status: "accepted" as const,
				commandId: "cmd_original",
				commandStatus: "applied" as const,
			})),
			prepare: vi.fn((job, draft) =>
				prepareOrderedSend(
					{ sessionId: job.sessionId, clientCommandId: createClientCommandId(), requestedBy: job.requestedBy },
					{ target: job.target, inputContent: { parts: [{ type: "text", text: "EDITED" }] } },
				),
			),
			settled: vi.fn(),
		};
		const controller = new PendingSendController(deps);
		controllers.push(controller);

		controller.enqueue(makeJobInput("client_orig", "ORIGINAL"));
		await flush();
		// User edits while original send is still in flight; server already applied original before cancel arrives
		controller.requestCancel("client_orig", createInputDraft("EDITED"));
		resolveSend(ack);
		await flush();

		const blocked = controller.getSnapshot().find((j) => j.id === "client_orig");
		expect(blocked?.alreadyDelivered).toBe(true);
		expect(blocked?.phase).toBe("blocked");

		// Transcript refreshes and contains the original delivered message
		controller.confirmDelivered("client_orig", "cmd_original");

		// replacement edit must NOT be deleted by confirmDelivered or hidden by localJobs filter
		expect(controller.getSnapshot()).toHaveLength(1);
		expect(controller.getSnapshot()[0]?.alreadyDelivered).toBe(true);

		const visible = filterVisibleLocalPendingJobs({
			pendingJobs: controller.getSnapshot(),
			suppressed: new Set(),
			normalizedRows: [],
			representedInputs: [{ conversation_id: "conv_1", accepted_client_command_id: "client_orig" }],
		});
		expect(visible).toHaveLength(1);
		expect(visible[0]?.alreadyDelivered).toBe(true);
	});

	it("clear() atomically cancels all jobs in scope without pumping waiting jobs mid-clear", async () => {
		const sentIds: string[] = [];
		const deps: PendingSendDependencies = {
			send: vi.fn(async (cmd) => {
				sentIds.push(cmd.clientCommandId);
				if (cmd.clientCommandId === "m1") {
					throw new ConversationTransportError({
						operation: "command",
						kind: "http",
						code: "request_failed",
						message: "Permanent error",
						disposition: "none",
						httpStatus: 400,
					});
				}
				return ack;
			}),
			lookup: vi.fn(async () => ({ status: "absent" as const })),
			cancel: vi.fn(async () => ({ status: "cancelled" as const })),
			prepare: vi.fn((job) => job.prepared),
			settled: vi.fn(),
		};
		const controller = new PendingSendController(deps);
		controllers.push(controller);

		// Create a blocked m1 followed by a waiting m2 (attemptCount=0)
		controller.enqueue(makeJobInput("m1", "first"));
		await flush();
		expect(controller.getSnapshot()[0]?.phase).toBe("blocked");
		// m1 failed permanently with unknown=true -> force unknown=false blocked replacement state via alreadyDelivered
		controller.requestCancel("m1", createInputDraft("edited"));
		await flush();
		// Put m1 in blocked with unknown=false (the exact state from alreadyDelivered or non-unknown block)
		const controller2 = new PendingSendController({
			...deps,
			cancel: vi.fn(async () => ({
				status: "accepted" as const,
				commandId: "cmd_m1",
				commandStatus: "applied" as const,
			})),
		});
		controllers.push(controller2);
		sentIds.length = 0;

		let releaseM1!: () => void;
		const deps2: PendingSendDependencies = {
			send: vi.fn((cmd) => {
				sentIds.push(cmd.clientCommandId);
				if (cmd.clientCommandId === "m1") {
					return new Promise<typeof ack>((resolve) => {
						releaseM1 = () => resolve(ack);
					});
				}
				return Promise.resolve(ack);
			}),
			lookup: vi.fn(async () => ({ status: "absent" as const })),
			cancel: vi.fn(async () => ({
				status: "accepted" as const,
				commandId: "cmd_m1",
				commandStatus: "applied" as const,
			})),
			prepare: vi.fn((job) => job.prepared),
			settled: vi.fn(),
		};
		const c = new PendingSendController(deps2);
		controllers.push(c);

		c.enqueue(makeJobInput("m1", "first"));
		await flush();
		c.requestCancel("m1", createInputDraft("first edited"));
		releaseM1();
		await flush();
		expect(c.getSnapshot()[0]).toMatchObject({ id: "m1", phase: "blocked", unknown: false });

		c.enqueue(makeJobInput("m2", "second"));
		await flush();
		expect(sentIds).toEqual(["m1"]);

		// Clicking Clear queue must NEVER submit m2!
		c.clear("sess_1", "conversation:conv_1");
		await flush();
		expect(sentIds).toEqual(["m1"]);
		expect(c.getSnapshot()).toHaveLength(0);
	});

	it("persists held/paused unsent jobs across reload and keeps them held until released", async () => {
		const send1 = vi.fn(async () => ack);
		const deps1: PendingSendDependencies = {
			send: send1,
			lookup: vi.fn(async () => ({ status: "absent" as const })),
			cancel: vi.fn(async () => ({ status: "cancelled" as const })),
			prepare: vi.fn((job, draft) =>
				prepareOrderedSend(
					{ sessionId: job.sessionId, clientCommandId: job.id, requestedBy: job.requestedBy },
					{ target: job.target, inputContent: { parts: [{ type: "text", text: "IMPORTANT" }] } },
				),
			),
			settled: vi.fn(),
		};
		const c1 = new PendingSendController(deps1);
		controllers.push(c1);

		c1.setHeld("sess_1", "conversation:conv_1", true);
		c1.enqueue(makeJobInput("held_1", "IMPORTANT"));
		await flush();
		expect(send1).not.toHaveBeenCalled();

		// Simulate page reload: fresh PendingSendController configured with same sessionStorage
		const send2 = vi.fn(async () => ack);
		const c2 = new PendingSendController();
		controllers.push(c2);
		c2.configure({
			...deps1,
			send: send2,
		});
		await flush();

		// Job must survive reload and stay held until hold is released!
		expect(c2.getSnapshot()).toHaveLength(1);
		expect(c2.getSnapshot()[0]?.id).toBe("held_1");
		expect(send2).not.toHaveBeenCalled();

		// Once hold is released, it sends cleanly
		c2.setHeld("sess_1", "conversation:conv_1", false);
		await flush();
		expect(send2).toHaveBeenCalledTimes(1);
	});

	it("editing a pending image message after an attempt re-stages the File instead of reusing a consumed token", async () => {
		const file = new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" });
		const oldUpload: InputImageUploadDTO = {
			status: "staged",
			session_id: "sess_1",
			artifact_id: "art_old",
			upload_token: "tok_consumed",
			mime: "image/png",
			width: 100,
			height: 100,
			sha256: "a".repeat(64),
			size_bytes: 4,
			expires_at: new Date(Date.now() + 60_000).toISOString(),
		};
		const newUpload: InputImageUploadDTO = {
			...oldUpload,
			artifact_id: "art_new",
			upload_token: "tok_fresh",
		};
		const draftWithImage: InputDraft = createInputDraftFromParts([
			{ type: "text", id: "t1", text: "old caption" },
			{ type: "image", id: "img1", source: "upload", status: "ready", file, detail: "auto", uploaded: oldUpload },
		]);
		const uploadSpy = vi.fn(async () => newUpload);

		const editable = prepareEditablePendingDraft(
			{ draft: draftWithImage, attemptCount: 1, unknown: true },
			uploadSpy,
		);
		const imgPart = editable.parts.find((p) => p.type === "image");
		expect(imgPart?.type).toBe("image");
		expect(imgPart && imgPart.type === "image" && imgPart.source !== "retained" && imgPart.status).toBe("uploading");
		await flush();
		expect(uploadSpy).toHaveBeenCalledTimes(1);
		if (imgPart && imgPart.type === "image" && imgPart.source === "upload" && imgPart.status === "uploading") {
			const outcome = await imgPart.request;
			expect(outcome).toEqual({ ok: true, value: newUpload });
		}
	});

	it("editing a delegation_target_stale job strips obsolete guideDelegationTurnId while network-error edit keeps it", async () => {
		const preparedTargets: PendingSend["target"][] = [];
		const deps: PendingSendDependencies = {
			send: vi.fn(async (cmd) => {
				if (cmd.clientCommandId === "stale_guide") {
					throw new ConversationTransportError({
						operation: "command",
						kind: "stale",
						code: "delegation_target_stale",
						message: "The delegated task is no longer active.",
						disposition: "refresh_and_review",
						httpStatus: 409,
					});
				}
				return ack;
			}),
			lookup: vi.fn(async () => ({ status: "absent" as const })),
			cancel: vi.fn(async () => ({ status: "cancelled" as const })),
			prepare: vi.fn((job: PendingSend, draft: InputDraft) => {
				preparedTargets.push(job.target);
				const text = draft.parts
					.filter((p): p is { type: "text"; id: string; text: string } => p.type === "text")
					.map((p) => p.text)
					.join("");
				return prepareOrderedSend(
					{ sessionId: job.sessionId, clientCommandId: `new_${preparedTargets.length}`, requestedBy: job.requestedBy },
					{ target: job.target, inputContent: { parts: [{ type: "text", text }] } },
				);
			}),
			settled: vi.fn(),
		};
		const controller = new PendingSendController(deps);
		controllers.push(controller);

		const target: PendingSend["target"] = {
			kind: "agent",
			conversationId: "conv_tm",
			guideDelegationTurnId: "turn_dead",
		};
		controller.enqueue(makeJobInput("stale_guide", "guide text", target));
		await flush();
		expect(controller.getSnapshot()[0]?.phase).toBe("blocked");

		// User edits and saves -> replacement must NOT carry obsolete guideDelegationTurnId
		controller.requestCancel("stale_guide", createInputDraft("normal followup"));
		await flush();

		expect(preparedTargets).toHaveLength(1);
		expect(preparedTargets[0]).toEqual({ kind: "agent", conversationId: "conv_tm" });
		expect(controller.getSnapshot()).toHaveLength(0);
	});

	it("persists unknown head job across reload so FIFO order and lookup reconciliation are preserved", async () => {
		const order: string[] = [];
		let lookupCalledFor: string | undefined;
		const deps1: PendingSendDependencies = {
			send: vi.fn().mockRejectedValue(
				new ConversationTransportError({
					operation: "command",
					code: "network_error",
					kind: "network",
					disposition: "same_command",
					message: "Connection interrupted.",
				}),
			),
			lookup: vi.fn().mockRejectedValue(new Error("still offline")),
			cancel: vi.fn(),
			prepare: vi.fn((job, draft: InputDraft, id) => {
				const text = draft.parts
					.filter((p) => p.type === "text")
					.map((p) => (p.type === "text" ? p.text : ""))
					.join("");
				return prepareOrderedSend(
					{ sessionId: job.sessionId, clientCommandId: id ?? job.id, requestedBy: job.requestedBy },
					{ target: job.target, inputContent: { parts: [{ type: "text", text }] } },
				);
			}),
			settled: vi.fn(),
		};
		const c1 = new PendingSendController(deps1);
		controllers.push(c1);
		c1.enqueue(makeJobInput("cmd_head", "first message"));
		c1.enqueue(makeJobInput("cmd_tail", "second message"));
		await flush();
		expect(c1.getSnapshot().map((j) => [j.id, j.unknown])).toEqual([
			["cmd_head", true],
			["cmd_tail", false],
		]);
		c1.dispose();

		// Simulate page reload: new controller restores both jobs and MUST lookup cmd_head before sending cmd_tail
		const deps2: PendingSendDependencies = {
			send: vi.fn(async (cmd) => {
				order.push(`send:${cmd.clientCommandId}`);
				return commandResultDTOSchema.parse({
					status: "accepted",
					command_id: `srv_${cmd.clientCommandId}`,
					command_type: "captain_turn.submit",
				});
			}),
			lookup: vi.fn(async (job) => {
				lookupCalledFor = job.id;
				order.push(`lookup:${job.id}`);
				return {
					status: "accepted" as const,
					commandId: `srv_${job.id}`,
					commandStatus: "applied" as const,
				};
			}),
			cancel: vi.fn(),
			prepare: deps1.prepare,
			settled: vi.fn(),
		};
		const c2 = new PendingSendController();
		controllers.push(c2);
		c2.configure(deps2);
		await flush();

		expect(lookupCalledFor).toBe("cmd_head");
		expect(order).toEqual(["lookup:cmd_head", "send:cmd_tail"]);
	});

	it("preserves restart_report/captainPendingTurn across reload and blocks expired-image sends instead of stripping them", async () => {
		const makeDeps = (
			sendFn = vi.fn(async (cmd) =>
				commandResultDTOSchema.parse({
					status: "accepted",
					command_id: `srv_${cmd.clientCommandId}`,
					command_type: "captain_turn.submit",
				}),
			),
		): PendingSendDependencies => ({
			send: sendFn,
			lookup: vi.fn().mockResolvedValue(undefined),
			cancel: vi.fn(),
			prepare: vi.fn((job, draft, id) => {
				const parts: Array<
					| { type: "text"; text: string }
					| { type: "restart_report"; report_ids: number[]; analysis_only?: boolean }
				> = [];
				for (const p of draft.parts) {
					if (p.type === "text" && p.text) parts.push({ type: "text", text: p.text });
					if (p.type === "restart_report") {
						parts.push({
							type: "restart_report",
							report_ids: p.report_ids,
							...(p.analysis_only !== undefined ? { analysis_only: p.analysis_only } : {}),
						});
					}
				}
				return prepareOrderedSend(
					{ sessionId: job.sessionId, clientCommandId: id ?? job.id, requestedBy: job.requestedBy },
					{
						target: job.target,
						inputContent: { parts: parts.length ? parts : [{ type: "text", text: "placeholder" }] },
						captainPendingTurn: draft.captainPendingTurn,
					},
				);
			}),
			settled: vi.fn(),
		});

		const c1 = new PendingSendController(makeDeps());
		controllers.push(c1);
		c1.setHeld("sess_1", "conversation:conv_1", true);

		// Job 1: restart_report + captainPendingTurn
		const reportDraft: InputDraft = {
			id: "draft_rep_1",
			parts: [
				{
					type: "restart_report",
					id: "rep_1",
					report_ids: [42],
					title: "Restart report",
					openCount: 1,
					preview: "Summary",
				},
				{ type: "text", id: "txt_1", text: "review report" },
			],
			captainPendingTurn: {
				turn_id: "turn_99",
				expected_retryable_event_seq: 12,
				choice: "resume_with_report",
			},
		};
		c1.enqueue({
			...makeJobInput("cmd_report", "review report"),
			draft: reportDraft,
		});

		// Job 2: text + expired staged image
		const expiredImageDraft: InputDraft = {
			id: "draft_img_exp",
			parts: [
				{ type: "text", id: "txt_2", text: "see screenshot" },
				{
					type: "image",
					id: "img_exp",
					source: "staged",
					status: "ready",
					filename: "exp.png",
					thumbnailUrl: "data:image/png;base64,AAAA",
					detail: "auto",
					uploaded: {
						status: "staged",
						upload_token: "tok_expired",
						artifact_id: "art_exp",
						session_id: "sess_1",
						mime: "image/png",
						size_bytes: 100,
						width: 10,
						height: 10,
						sha256: "deadbeef",
						expires_at: "2020-01-01T00:00:00.000Z",
					},
				},
			],
		};
		c1.enqueue({
			...makeJobInput("cmd_expired_img", "see screenshot"),
			draft: expiredImageDraft,
		});
		c1.dispose();

		// Reload controller while still held
		const sendAfterReload = vi.fn(async (cmd) =>
			commandResultDTOSchema.parse({
				status: "accepted",
				command_id: `srv_${cmd.clientCommandId}`,
				command_type: "captain_turn.submit",
			}),
		);
		const c2 = new PendingSendController();
		controllers.push(c2);
		c2.configure(makeDeps(sendAfterReload));

		const restored = c2.getSnapshot();
		expect(restored).toHaveLength(2);
		expect(
			restored[0]?.draft.parts.some(
				(p) => p.type === "restart_report" && p.report_ids[0] === 42,
			),
		).toBe(true);
		expect(restored[0]?.draft.captainPendingTurn?.choice).toBe("resume_with_report");
		expect(restored[0]?.phase).toBe("waiting");

		// Expired image job MUST be blocked and NEVER auto-sent as stripped text
		expect(restored[1]?.id).toBe("cmd_expired_img");
		expect(restored[1]?.phase).toBe("blocked");
		expect(restored[1]?.error).toMatch(/image expired/i);

		// Release hold via syncSessionHeldQueues
		c2.syncSessionHeldQueues("sess_1", []);
		await flush();

		expect(sendAfterReload).toHaveBeenCalledTimes(1);
		expect(sendAfterReload.mock.calls[0]?.[0].clientCommandId).toBe("cmd_report");
		expect(c2.getSnapshot().map((j) => [j.id, j.phase])).toEqual([["cmd_expired_img", "blocked"]]);
	});
});
