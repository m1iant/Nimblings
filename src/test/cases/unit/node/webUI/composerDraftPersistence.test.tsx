import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	AgentMessageComposer,
	AgentMessageDraftContext,
	AgentMessageDraftProvider,
	agentMessageDraftScope,
	agentMessagePayload,
	shouldPresentAgentSendImmediately,
	teammateFirstMessageDraftScope,
} from "../../../../../webUI/conversations/input/agentMessageComposer";
import {
	ConversationInputComposer,
	composerDraftScope,
} from "../../../../../webUI/conversations/input/conversationInputComposer";
import {
	InputStoreContext,
	inputStateKey,
} from "../../../../../webUI/conversations/input/conversationInputProvider";
import { ConversationInputStore } from "../../../../../webUI/conversations/input/conversationInputStore";
import {
	composerDraftStorageKey,
	deserializeComposerDraft,
	observeComposerDraftPersistence,
	readStoredComposerDraft,
	serializeComposerDraft,
	textDraftStorageKey,
	writeSessionDraftJson,
	writeSessionDraftText,
	writeStoredComposerDraft,
} from "../../../../../webUI/conversations/input/draftStorage";
import type { InputImageUploadDTO } from "../../../../../webUI/conversations/input/conversationInputImageClient";
import {
	beginDraftImageUpload,
	createInputDraft,
	draftToConversationInput,
	inputDraftSummary,
	insertDraftImages,
} from "../../../../../webUI/conversations/input/orderedInputDraft";
import { observeInputUploads } from "../../../../../webUI/conversations/input/useInputDraft";
import { ConversationView } from "../../../../../webUI/conversations/conversationView";
import { roomComposerPlaceholder } from "../../../../../webUI/graphs/blockedAINodes";
import { ConversationInputStoreProvider } from "../../../../../webUI/conversations/input/conversationInputProvider";
import { InputRequestAnswerForm } from "../../../../../webUI/flowRuns/flowRunInput";
import type { ConversationPageDTO, QueuePageDTO, SessionPageDTO } from "../../../../../server";
import { qk } from "../../../../../webUI/data/queryKeys";

class MemoryStorage implements Storage {
	private data = new Map<string, string>();
	get length() {
		return this.data.size;
	}
	clear() {
		this.data.clear();
	}
	getItem(key: string) {
		return this.data.get(key) ?? null;
	}
	key(index: number) {
		return [...this.data.keys()][index] ?? null;
	}
	removeItem(key: string) {
		this.data.delete(key);
	}
	setItem(key: string, value: string) {
		this.data.set(key, value);
	}
}

function makeStagedUpload(
	overrides: Partial<InputImageUploadDTO> = {},
): InputImageUploadDTO {
	return Object.freeze({
		status: "staged",
		session_id: "session_1",
		artifact_id: "artifact_img_1",
		upload_token: "tok_abc123",
		mime: "image/png",
		sha256: "a".repeat(64),
		size_bytes: 12_345,
		width: 800,
		height: 600,
		expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
		...overrides,
	});
}

let storage: MemoryStorage;

beforeEach(() => {
	storage = new MemoryStorage();
	vi.stubGlobal("sessionStorage", storage);
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("composer draft persistence (Scheme B staged images + sessionStorage)", () => {
	it("serializes and restores ordered text + staged image refs and converts cleanly to wire input", () => {
		const uploaded = makeStagedUpload();
		const thumb = "data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=";
		const draft = {
			id: "draft_1",
			parts: [
				{ type: "text" as const, id: "t1", text: "See screenshot:" },
				{
					type: "image" as const,
					id: "i1",
					detail: "auto" as const,
					source: "staged" as const,
					status: "ready" as const,
					filename: "route-map.png",
					uploaded,
					thumbnailUrl: thumb,
				},
				{ type: "text" as const, id: "t2", text: "Compare day 3." },
			],
		};

		const scope = inputStateKey("session_1", "composer", "captain", "conversation_captain");
		writeStoredComposerDraft(scope, draft);
		const raw = storage.getItem(composerDraftStorageKey(scope));
		expect(raw).toBeTruthy();

		const restored = readStoredComposerDraft(scope, { sessionId: "session_1" });
		const summary = inputDraftSummary(restored);
		expect(summary.ready).toBe(true);
		expect(summary.imageCount).toBe(1);
		expect(summary.text).toBe("See screenshot:\nCompare day 3.");

		const wire = draftToConversationInput(restored);
		expect(wire.parts).toEqual([
			{ type: "text", text: "See screenshot:" },
			{
				type: "image",
				artifact_id: "artifact_img_1",
				upload_token: "tok_abc123",
				detail: "auto",
			},
			{ type: "text", text: "Compare day 3." },
		]);

		// Clearing removes the storage key cleanly.
		writeStoredComposerDraft(scope, createInputDraft());
		expect(storage.getItem(composerDraftStorageKey(scope))).toBeNull();
	});

	it("drops expired or cross-session staged images and rejects unsafe thumbnail URLs", () => {
		const expired = makeStagedUpload({
			artifact_id: "artifact_expired",
			expires_at: new Date(Date.now() - 10_000).toISOString(),
		});
		const otherSession = makeStagedUpload({
			session_id: "session_other",
			artifact_id: "artifact_other",
		});
		const valid = makeStagedUpload({ artifact_id: "artifact_ok" });

		const raw = JSON.stringify({
			v: 1,
			parts: [
				{ type: "text", text: "keep text" },
				{ type: "staged_image", filename: "old.png", detail: "auto", uploaded: expired },
				{ type: "staged_image", filename: "other.png", detail: "auto", uploaded: otherSession },
				{
					type: "staged_image",
					filename: "ok.png",
					detail: "high",
					uploaded: valid,
					thumbnailUrl: "javascript:alert(1)",
				},
			],
		});

		const restored = deserializeComposerDraft(raw, { sessionId: "session_1" });
		expect(restored).toBeDefined();
		const images = restored!.parts.filter((part) => part.type === "image");
		expect(images).toHaveLength(1);
		expect(images[0]).toMatchObject({
			source: "staged",
			filename: "ok.png",
			detail: "high",
		});
		expect((images[0] as { thumbnailUrl?: string }).thumbnailUrl).toBeUndefined();
	});

	it("falls back to dropping thumbnails on sessionStorage quota errors without losing metadata or text", () => {
		const uploaded = makeStagedUpload();
		const draft = {
			id: "draft_quota",
			parts: [
				{ type: "text" as const, id: "t1", text: "Important note" },
				{
					type: "image" as const,
					id: "i1",
					detail: "auto" as const,
					source: "staged" as const,
					status: "ready" as const,
					filename: "big.png",
					uploaded,
					thumbnailUrl: "data:image/jpeg;base64,AAAA",
				},
			],
		};
		const scope = inputStateKey("session_1", "composer", "captain", "conversation_captain");
		let attempts = 0;
		const origSetItem = storage.setItem.bind(storage);
		vi.spyOn(storage, "setItem").mockImplementation((key, value) => {
			attempts += 1;
			if (attempts === 1) throw new DOMException("QuotaExceededError", "QuotaExceededError");
			origSetItem(key, value);
		});

		writeStoredComposerDraft(scope, draft);
		expect(attempts).toBe(2);
		const restored = readStoredComposerDraft(scope, { sessionId: "session_1" });
		expect(inputDraftSummary(restored)).toMatchObject({
			ready: true,
			imageCount: 1,
			text: "Important note",
		});
		const saved = storage.getItem(composerDraftStorageKey(scope));
		expect(saved).not.toContain("thumbnailUrl");
	});

	it("persists a staged image to sessionStorage when its background upload settles after switching tabs", async () => {
		const store = new ConversationInputStore();
		const scope = inputStateKey("session_1", "composer", "captain", "conversation_captain");
		const cell = store.cell(scope, createInputDraft);
		observeInputUploads(cell, (d) => d, (_v, d) => d);
		observeComposerDraftPersistence(scope, cell);

		let finishUpload!: (dto: InputImageUploadDTO) => void;
		const uploadPromise = new Promise<InputImageUploadDTO>((resolve) => {
			finishUpload = resolve;
		});
		const file = new File([new Uint8Array([1, 2, 3])], "clip.png", { type: "image/png" });
		const imagePart = beginDraftImageUpload(file, () => uploadPromise);
		cell.set(insertDraftImages(createInputDraft("Check this"), [imagePart]));

		// Before upload finishes, text is already saved and uploading image is omitted.
		expect(serializeComposerDraft(cell.get().value)?.parts).toEqual([
			{ type: "text", text: "Check this" },
		]);

		finishUpload(makeStagedUpload());
		await new Promise((resolve) => setTimeout(resolve, 10));

		// Reload into a brand-new ConversationInputStore: both text and staged image restore!
		const restored = readStoredComposerDraft(scope, { sessionId: "session_1" });
		expect(inputDraftSummary(restored)).toMatchObject({
			ready: true,
			imageCount: 1,
			text: "Check this",
		});
	});

	it("preserves standalone Agent and Teammate composer drafts across tab switches and simulated reload", () => {
		const sessionId = "session_1";
		const agentScopeA = agentMessageDraftScope(sessionId, "conversation_agent_a");
		const agentScopeB = agentMessageDraftScope(sessionId, "conversation_agent_b");
		const teammateDraftScope = teammateFirstMessageDraftScope(sessionId, "teammate_planner");

		writeSessionDraftText(agentScopeA, "Draft for Agent A");
		writeSessionDraftText(teammateDraftScope, "First message for Planner");

		// Fresh store simulates a full browser tab reload (or unmount/remount after switching agents).
		const freshStore = new ConversationInputStore();
		const htmlA = renderToStaticMarkup(
			createElement(
				InputStoreContext.Provider,
				{ value: freshStore },
				createElement(AgentMessageComposer, {
					sessionId,
					conversationId: "conversation_agent_a",
					placeholder: "Message Agent A",
					onAccepted: () => undefined,
				}),
			),
		);
		const htmlB = renderToStaticMarkup(
			createElement(
				InputStoreContext.Provider,
				{ value: freshStore },
				createElement(AgentMessageComposer, {
					sessionId,
					conversationId: "conversation_agent_b",
					placeholder: "Message Agent B",
					onAccepted: () => undefined,
				}),
			),
		);
		const htmlTeammate = renderToStaticMarkup(
			createElement(
				InputStoreContext.Provider,
				{ value: freshStore },
				createElement(AgentMessageDraftProvider, {
					sessionId,
					teammateId: "teammate_planner",
					conversationId: "conversation_agent_a",
					children: createElement(AgentMessageComposer, {
						sessionId,
						conversationId: "conversation_agent_a",
						placeholder: "Message Planner",
						onAccepted: () => undefined,
					}),
				}),
			),
		);

		expect(htmlA).toContain("Draft for Agent A");
		expect(htmlA).toContain("Attach images");
		expect(htmlB).not.toContain("Draft for Agent A");
		expect(htmlTeammate).toContain("Draft for Agent A");
		expect(storage.getItem(composerDraftStorageKey(agentScopeA))).toContain("Draft for Agent A");
		expect(storage.getItem(composerDraftStorageKey(agentScopeB))).toBeNull();
	});

	it("renders image attachments and preserves staged images in Teammate direct-message drafts", () => {
		const sessionId = "session_1";
		const scope = agentMessageDraftScope(sessionId, "conversation_teammate_1");
		const uploaded = makeStagedUpload({ artifact_id: "artifact_tm_1", upload_token: "tok_tm_1" });
		const imageDraft = {
			id: "draft_tm_img",
			parts: [
				{ type: "text" as const, id: "t1", text: "Check this screenshot" },
				{
					type: "image" as const,
					id: "i1",
					detail: "auto" as const,
					source: "staged" as const,
					status: "ready" as const,
					filename: "teammate-check.png",
					uploaded,
				},
			],
		};
		writeStoredComposerDraft(scope, imageDraft);

		const freshStore = new ConversationInputStore();
		const html = renderToStaticMarkup(
			createElement(
				InputStoreContext.Provider,
				{ value: freshStore },
				createElement(AgentMessageComposer, {
					sessionId,
					conversationId: "conversation_teammate_1",
					placeholder: "Message this Agent",
					onAccepted: () => undefined,
				}),
			),
		);
		expect(html).toContain("Attach images");
		expect(html).toContain("Check this screenshot");
		expect(html).toContain("teammate-check.png");
		expect(html).toContain("1 / 5 images");

		expect(agentMessagePayload(createInputDraft("plain hello"))).toEqual({
			message: "plain hello",
		});
		expect(agentMessagePayload(imageDraft)).toEqual({
			input_content: {
				parts: [
					{ type: "text", text: "Check this screenshot" },
					{
						type: "image",
						artifact_id: "artifact_tm_1",
						upload_token: "tok_tm_1",
						detail: "auto",
					},
				],
			},
		});

		const ordinaryHtml = renderToStaticMarkup(
			createElement(
				InputStoreContext.Provider,
				{ value: freshStore },
				createElement(AgentMessageComposer, {
					sessionId,
					conversationId: "conversation_ordinary_1",
					placeholder: "Message this Agent",
					allowImages: false,
					onAccepted: () => undefined,
				}),
			),
		);
		expect(ordinaryHtml).not.toContain("Attach images");
	});

	it("restores Captain composer staged image + text and Questionnaire choices from sessionStorage", () => {
		const sessionId = "session_1";
		const captainScope = composerDraftScope(sessionId, {
			kind: "captain",
			conversationId: "conversation_captain",
		});
		writeStoredComposerDraft(captainScope, {
			id: "saved_captain",
			parts: [
				{ type: "text", id: "t1", text: "Look at the route" },
				{
					type: "image",
					id: "i1",
					detail: "auto",
					source: "staged",
					status: "ready",
					filename: "sample.png",
					uploaded: makeStagedUpload(),
				},
			],
		});

		const store = new ConversationInputStore();
		const captainHtml = renderToStaticMarkup(
			createElement(
				InputStoreContext.Provider,
				{ value: store },
				createElement(ConversationInputComposer, {
					sessionId,
					target: { kind: "captain", conversationId: "conversation_captain" },
					requestedBy: { actor_id: "actor_captain", conversation_id: "conversation_captain" },
				}),
			),
		);
		expect(captainHtml).toContain("Look at the route");
		expect(captainHtml).toContain("sample.png");
		expect(captainHtml).toContain("1 / 5 images");

		const choicesScope = inputStateKey(sessionId, "questionnaire-choices", "req_q1");
		writeSessionDraftJson(
			choicesScope,
			{
				q1: { kind: "option", label: "Option A" },
				q2: { kind: "other", text: "Custom preference" },
			},
			(v) => Object.keys(v).length === 0,
		);

		const queryClient = new QueryClient();
		const questionnaireHtml = renderToStaticMarkup(
			createElement(
				QueryClientProvider,
				{ client: queryClient },
				createElement(
					InputStoreContext.Provider,
					{ value: store },
					createElement(InputRequestAnswerForm, {
						sessionId,
						input: {
							input_request_id: "req_q1",
							source_kind: "node",
							status: "pending",
							has_prompt: true,
							has_answer: false,
							created_at: new Date().toISOString(),
							questions: [
								{
									id: "q1",
									header: "Pace",
									question: "Which pace?",
									options: [
										{ label: "Option A", description: "Relaxed" },
										{ label: "Option B", description: "Fast" },
									],
								},
								{
									id: "q2",
									header: "Notes",
									question: "Any notes?",
									options: [{ label: "None", description: "No notes" }],
								},
							],
						},
					}),
				),
			),
		);
		queryClient.clear();
		expect(questionnaireHtml).toContain("checked");
		expect(questionnaireHtml).toContain("Custom preference");
	});

	it("decides immediate vs queued presentation for Teammate sends across busy, held, paused, and resume states", () => {
		const idle = {
			recent_turns: [],
			queued_inputs: [],
			has_more_queued_inputs: false,
			pending_agent_messages: [],
		};
		expect(shouldPresentAgentSendImmediately({ conversation: idle, sessionStatus: "running", queueHeld: false })).toBe(true);
		// A paused AINode Turn leaves direct chat free to start immediately while the Session is running.
		expect(
			shouldPresentAgentSendImmediately({
				conversation: { ...idle, recent_turns: [{ status: "paused" } as never] },
				sessionStatus: "running",
			}),
		).toBe(true);
		expect(
			shouldPresentAgentSendImmediately({
				conversation: { ...idle, recent_turns: [{ status: "running" } as never] },
				sessionStatus: "running",
			}),
		).toBe(false);
		expect(
			shouldPresentAgentSendImmediately({
				conversation: { ...idle, queued_inputs: [{} as never] },
				sessionStatus: "running",
			}),
		).toBe(false);
		expect(
			shouldPresentAgentSendImmediately({
				conversation: { ...idle, has_more_queued_inputs: true },
				sessionStatus: "running",
			}),
		).toBe(false);
		expect(
			shouldPresentAgentSendImmediately({
				conversation: idle,
				sessionStatus: "paused",
			}),
		).toBe(false);
		expect(
			shouldPresentAgentSendImmediately({
				conversation: idle,
				sessionStatus: "running",
				queueHeld: true,
			}),
		).toBe(false);
		expect(
			shouldPresentAgentSendImmediately({
				conversation: { ...idle, retryable_interrupted_turn_id: "turn_1" },
				sessionStatus: "running",
			}),
		).toBe(false);
	});

	it("does not flash an optimistic transcript row when immediatePresentation is false and guards duplicate submits", async () => {
		const submitted: string[] = [];
		const routed: Array<{ id: string; status: string; wasOptimistic?: boolean; text?: string }> = [];
		let fetchCalls = 0;
		let resolveFetch!: (response: Response) => void;
		const fetchPromise = new Promise<Response>((resolve) => {
			resolveFetch = resolve;
		});
		vi.stubGlobal("document", { activeElement: null });
		vi.stubGlobal("fetch", () => {
			fetchCalls += 1;
			return fetchPromise;
		});
		let submit: ((event: { preventDefault(): void }) => void) | undefined;
		function CaptureComposer() {
			const form = AgentMessageComposer({
				sessionId: "session_1",
				conversationId: "conversation_tm_busy",
				placeholder: "Message this Agent",
				immediatePresentation: false,
				onAccepted: () => undefined,
				onSubmitted: (text) => submitted.push(text),
				onRouted: (id, result) =>
					routed.push({
						id,
						status: result.status,
						wasOptimistic: result.wasOptimistic,
						text: result.text,
					}),
			});
			submit = form.props.onSubmit;
			return form;
		}
		renderToStaticMarkup(
			createElement(
				AgentMessageDraftContext.Provider,
				{
					value: {
						draft: createInputDraft("Follow-up while working"),
						onChange: () => undefined,
						pending: false,
						onPendingChange: () => undefined,
					},
				},
				createElement(CaptureComposer),
			),
		);
		expect(submit).toBeDefined();
		submit!({ preventDefault() {} });
		submit!({ preventDefault() {} });
		expect(submitted).toEqual([]);
		expect(fetchCalls).toBe(1);
		resolveFetch(
			new Response(JSON.stringify({ status: "queued", item_id: "item_q1" }), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		);
		await vi.waitFor(() => expect(routed).toHaveLength(1));
		expect(routed[0]).toMatchObject({
			status: "queued",
			wasOptimistic: false,
			text: "Follow-up while working",
		});
	});
});

describe("Unified ConversationInputComposer, Queue placement, and delegated Guide UX", () => {
	function renderConversationView(options: {
		conversation: ConversationPageDTO;
		sessionStatus?: "running" | "pausing" | "paused";
		queue?: QueuePageDTO;
	}) {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const sessionId = "session_unified";
		const sessionPage: SessionPageDTO = {
			status: "ok",
			kind: "session",
			session_id: sessionId,
			session_status: "open",
			graphs: [],
			execution_control: {
				status: options.sessionStatus ?? "running",
				control_sequence: 1,
			},
			active_flow_run_ids: [],
			active_flow_runs: [],
			recovery: {
				needs_recovery: false,
				recovery_flow_run_ids: [],
				interrupted_flow_run_ids: [],
			},
		} as SessionPageDTO;
		queryClient.setQueryData(qk.session(sessionId), sessionPage);
		queryClient.setQueryData(
			qk.queuePage({ sessionId, queueScope: `conversation:${options.conversation.conversation_id}` }),
			options.queue ?? {
				status: "ok",
				kind: "queue",
				session_id: sessionId,
				queue_scope: `conversation:${options.conversation.conversation_id}`,
				snapshot_event_seq: 1,
				held: false,
				pending_count: 1,
				items: [
					{
						kind: "input",
						command_id: "cmd_q1",
						command_type: "ainode.send_message",
						queue_seq: 1,
						queue_position: 1,
						status: "queued",
						input_item_id: "item_q1",
						preview_text: "Queued follow-up",
						preview_parts: [{ type: "text", text: "Queued follow-up" }],
						created_at: "2026-01-01T00:00:00Z",
						updated_at: "2026-01-01T00:00:00Z",
						can_edit: true,
					},
				],
				page: { limit: 30, has_more: false },
			},
		);
		queryClient.setQueryData(
			qk.steerPage({ sessionId, conversationId: options.conversation.conversation_id }),
			{
				status: "ok",
				session_id: sessionId,
				conversation_id: options.conversation.conversation_id,
				snapshot_event_seq: 1,
				items: [],
				total_count: 0,
				page: { limit: 20, has_more: false, next_cursor: null },
			},
		);
		return renderToStaticMarkup(
			createElement(
				QueryClientProvider,
				{ client: queryClient },
				createElement(
					ConversationInputStoreProvider,
					null,
					createElement(ConversationView, {
						sessionId,
						conversation: options.conversation,
						openTab: () => undefined,
					}),
				),
			),
		);
	}

	function baseConversation(
		actorKind: "captain" | "teammate" | "nimbling",
		overrides: Partial<ConversationPageDTO> = {},
	): ConversationPageDTO {
		const conversationId = `conv_${actorKind}`;
		return {
			status: "ok",
			kind: "conversation",
			session_id: "session_unified",
			conversation_id: conversationId,
			title: `${actorKind} chat`,
			conversation: {
				conversation_id: conversationId,
				owner: {
					kind: "actor",
					actor_id: `actor_${actorKind}`,
					actor_kind: actorKind,
					...(actorKind === "teammate" ? { teammate_id: "tm_1" } : {}),
				},
				status: "open",
				accepts_messages: true,
			},
			items: [],
			has_more: false,
			next_before_ordinal: null,
			recent_turns: [],
			pending_input_requests: [],
			queued_inputs: [],
			has_more_queued_inputs: false,
			...overrides,
		} as unknown as ConversationPageDTO;
	}

	it("shares the same draft scope between agentMessageDraftScope and unified agent ConversationInputComposer", () => {
		expect(
			composerDraftScope("session_1", { kind: "agent", conversationId: "conv_tm" }),
		).toBe(agentMessageDraftScope("session_1", "conv_tm"));
	});

	it("formats composer placeholders distinctly for delegated working, normal busy, and AINode rooms", () => {
		expect(roomComposerPlaceholder(undefined, true, true)).toBe(
			"Guide this delegated task · it reads this before its next step",
		);
		expect(roomComposerPlaceholder(undefined, true, false)).toBe(
			"Message this Agent · queued while working",
		);
		expect(roomComposerPlaceholder(undefined, false, false)).toBe(
			"Message this Agent",
		);
		expect(
			roomComposerPlaceholder(
				{
					node_run_id: "nr_1",
					flow_run_id: "fr_1",
					node_id: "node_1",
					node_label: "Planner",
					state: "working",
				} as any,
				true,
			),
		).toBe("Guide Planner · it reads this before its next step");
	});

	it.each(["captain", "teammate", "nimbling"] as const)(
		"%s places ConversationQueuePanel above the unified ConversationInputComposer and shows SessionExecutionNotice when paused",
		(actorKind) => {
			const html = renderConversationView({
				conversation: baseConversation(actorKind),
				sessionStatus: "paused",
			});
			const queueIndex = html.indexOf("Queued follow-up");
			const composerIndex = html.indexOf("ordered-conversation-composer");
			expect(queueIndex).toBeGreaterThan(-1);
			expect(composerIndex).toBeGreaterThan(-1);
			expect(queueIndex).toBeLessThan(composerIndex);
			expect(html).toContain("Session paused");
		},
	);

	it("deduplicates command-backed pending_agent_messages for Nimbling and shows delegated Guide placeholder for a working delegated Teammate", () => {
		const nimblingHtml = renderConversationView({
			conversation: baseConversation("nimbling", {
				pending_agent_messages: [
					{ item_id: "p1", text: "Command backed", queued_command: true } as any,
					{ item_id: "p2", text: "Legacy uncommanded", queued_command: false } as any,
				],
			}),
		});
		expect(nimblingHtml).not.toContain("Queued · Command backed");
		expect(nimblingHtml).toContain("Queued · Legacy uncommanded");

		const delegatedHtml = renderConversationView({
			conversation: baseConversation("teammate", {
				recent_turns: [
					{
						turn_id: "turn_del",
						status: "running",
						actor: { actor_id: "actor_teammate", kind: "teammate" },
						items: [],
						dependencies: [],
						delegation: {
							agent_spawn_id: "spawn_1",
							parent_actor_id: "actor_captain",
							parent_conversation_id: "conversation_captain",
							mode: "foreground",
						},
					} as any,
				],
			}),
		});
		expect(delegatedHtml).toContain(
			"Guide this delegated task · it reads this before its next step",
		);
	});
});
