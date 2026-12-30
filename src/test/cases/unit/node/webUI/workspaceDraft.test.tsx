import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { commandResultDTOSchema, idSchema } from "../../../../../core";
import { App } from "../../../../../webUI/app";
import { inputStateKey } from "../../../../../webUI/conversations/input/conversationInputProvider";
import { ConversationInputStore } from "../../../../../webUI/conversations/input/conversationInputStore";
import { observeInputUploads } from "../../../../../webUI/conversations/input/useInputDraft";
import { submitPreparedConversationCommand } from "../../../../../webUI/conversations/input/conversationInputTransport";
import { prepareOrderedSend } from "../../../../../webUI/conversations/input/conversationMessageCommand";
import { type InputImageUploadDTO } from "../../../../../webUI/conversations/input/conversationInputImageClient";
import { cancelPendingSendDelivery, readPendingSendReceipt } from "../../../../../webUI/conversations/input/pendingSendReceiptClient";
import {
	DraftConversation,
	DRAFT_CAPTAIN_ACTOR_ID,
	DRAFT_CAPTAIN_CONVERSATION_ID,
} from "../../../../../webUI/conversations/draftConversation";
import {
	beginDraftImageUpload,
	createInputDraft,
	draftToConversationInput,
	insertDraftImages,
} from "../../../../../webUI/conversations/input/orderedInputDraft";
import { TeammateManagerPanel } from "../../../../../webUI/settings/pageTeammates";
import {
	completeWorkspaceBootstrap,
	openWorkspaceDraft,
	promoteAcceptedWorkspaceDraft,
	reconcileWorkspacePublication,
	reserveDraftSessionId,
	selectWorkspaceNavigation,
	selectedPublishedSessionId,
	type WorkspaceNavigation,
	type WorkspaceSelection,
} from "../../../../../webUI/navigation/workspaceSelection";
import {
	workspaceTeammateKeys,
	workspaceClient,
	WorkspaceMutationError,
} from "../../../../../webUI/navigation/workspaceClient";
import { qk } from "../../../../../webUI/data/queryKeys";

const sessionId = "session_draft_target";
const target = {
	kind: "captain",
	conversationId: DRAFT_CAPTAIN_CONVERSATION_ID,
} as const;
const requestedBy = {
	actor_id: DRAFT_CAPTAIN_ACTOR_ID,
	conversation_id: DRAFT_CAPTAIN_CONVERSATION_ID,
};
const ack = commandResultDTOSchema.parse({
	status: "accepted",
	command_id: "command_original",
	command_type: "captain.send_message",
});
const stores: ConversationInputStore[] = [];
function store() {
	const value = new ConversationInputStore();
	stores.push(value);
	return value;
}
const uploaded: InputImageUploadDTO = {
	status: "staged",
	session_id: sessionId,
	artifact_id: "image_original",
	upload_token: "upload_original",
	mime: "image/png",
	sha256: "a".repeat(64),
	size_bytes: 4,
	width: 1,
	height: 1,
	expires_at: "2099-01-01T00:00:00Z",
};
afterEach(() => {
	for (const value of stores.splice(0)) value.pendingSends.dispose();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe("workspace draft lifecycle", () => {
	it("returns from history and an existing Session to the same unfinished draft and upload owner", async () => {
		let navigation: WorkspaceNavigation = { selection: { kind: "starting" } };
		navigation = selectWorkspaceNavigation(
			navigation,
			completeWorkspaceBootstrap(navigation.selection, sessionId),
		);
		const value = store();
		const key = inputStateKey(
			sessionId,
			"composer",
			"captain",
			DRAFT_CAPTAIN_CONVERSATION_ID,
			"",
		);
		const cell = value.cell(key, () =>
			createInputDraft("Keep this unfinished message"),
		);
		observeInputUploads(
			cell,
			(draft) => draft,
			(ignoredOld, draft) => draft,
		);
		const upload = Promise.withResolvers<InputImageUploadDTO>();
		const stage = vi.fn(() => upload.promise);
		const file = new File(["data"], "unfinished.png", { type: "image/png" });
		const part = beginDraftImageUpload(file, stage, "unfinished_image");
		cell.set(insertDraftImages(cell.get().value, [part]));
		const beforeNavigation = cell.get();
		if (navigation.selection.kind !== "draft")
			throw new Error("Expected initial draft");
		navigation = selectWorkspaceNavigation(navigation, {
			kind: "history",
			returnTo: navigation.selection,
		});
		navigation = selectWorkspaceNavigation(navigation, {
			kind: "session",
			sessionId: "existing_session",
		});
		navigation = openWorkspaceDraft(navigation, ["existing_session"]);
		expect(navigation).toEqual({
			selection: { kind: "draft", sessionId },
			draftSessionId: sessionId,
		});
		expect(
			openWorkspaceDraft(navigation, ["existing_session"]).selection,
		).toEqual(navigation.selection);
		const remounted = value.cell(
			inputStateKey(
				navigation.draftSessionId ?? "",
				"composer",
				"captain",
				DRAFT_CAPTAIN_CONVERSATION_ID,
				"",
			),
			createInputDraft,
		);
		expect(remounted).toBe(cell);
		expect(remounted.get()).toBe(beforeNavigation);
		expect(remounted.get().value.parts).toContain(part);
		upload.resolve(uploaded);
		if (part.source === "upload" && part.status === "uploading")
			await part.request;
		await Promise.resolve();
		expect(remounted.get().value.parts).toContainEqual(
			expect.objectContaining({
				type: "text",
				text: "Keep this unfinished message",
			}),
		);
		expect(remounted.get().value.parts).toContainEqual(
			expect.objectContaining({ file, status: "ready", uploaded }),
		);
		expect(stage).toHaveBeenCalledOnce();
	});

	it("retires only the published saved draft without stealing navigation or reusing its CLI target", () => {
		const away: WorkspaceNavigation = {
			selection: { kind: "session", sessionId: "existing_session" },
			draftSessionId: sessionId,
		};
		const value = store();
		value.recordReceipt({ sessionId, target }, ack);
		const published = value.acceptedSessions.get().value;
		const retired = reconcileWorkspacePublication(away, published);
		expect(retired.selection).toBe(away.selection);
		expect(retired.draftSessionId).toBeUndefined();
		expect(openWorkspaceDraft(retired, published).draftSessionId).not.toBe(
			sessionId,
		);
		// A New click racing React's publication effect also skips the accepted target.
		expect(openWorkspaceDraft(away, published).draftSessionId).not.toBe(
			sessionId,
		);
		const current: WorkspaceNavigation = {
			selection: { kind: "draft", sessionId: "newer_draft" },
			draftSessionId: "newer_draft",
		};
		expect(reconcileWorkspacePublication(current, published)).toBe(current);
		const cli = selectWorkspaceNavigation(
			{ selection: { kind: "starting" } },
			completeWorkspaceBootstrap({ kind: "starting" }, sessionId),
		);
		// The read-only normalized catalog is publication proof even without a local receipt.
		expect(reconcileWorkspacePublication(cli, [sessionId])).toEqual({
			selection: { kind: "session", sessionId },
			draftSessionId: undefined,
		});
	});

	it("reserves local coordinates without a mutation and keeps URL selection for published Sessions only", () => {
		const fetch = vi.fn();
		vi.stubGlobal("fetch", fetch);
		const first = reserveDraftSessionId(),
			second = reserveDraftSessionId();
		expect(idSchema.safeParse(first).success).toBe(true);
		expect(first).not.toBe(second);
		expect(fetch).not.toHaveBeenCalled();
		expect(
			selectedPublishedSessionId({ kind: "draft", sessionId: first }),
		).toBeNull();
		expect(
			selectedPublishedSessionId({
				kind: "history",
				returnTo: { kind: "session", sessionId: first },
			}),
		).toBeNull();
		expect(
			selectedPublishedSessionId({ kind: "session", sessionId: first }),
		).toBe(first);
	});

	it("opens Workspace Home by default, uses the optional CLI draft coordinate once, and ignores a late bootstrap after navigation", () => {
		expect(
			completeWorkspaceBootstrap({ kind: "starting" }, "requested_cli_target"),
		).toEqual({ kind: "draft", sessionId: "requested_cli_target" });
		expect(completeWorkspaceBootstrap({ kind: "starting" })).toEqual({
			kind: "history",
		});
		const edited = { kind: "draft", sessionId } as const;
		expect(completeWorkspaceBootstrap(edited, "late_cli_target")).toBe(edited);
		const history = { kind: "history", returnTo: edited } as const;
		expect(completeWorkspaceBootstrap(history, "late_cli_target")).toBe(
			history,
		);
	});

	it("promotes only the exact current draft; repeated and late acceptance cannot steal navigation", () => {
		const selected = { kind: "draft", sessionId } as const;
		const published = promoteAcceptedWorkspaceDraft(selected, [sessionId]);
		expect(published).toEqual({ kind: "session", sessionId });
		expect(promoteAcceptedWorkspaceDraft(published, [sessionId])).toBe(
			published,
		);
		for (const other of [
			{ kind: "draft", sessionId: "new_draft" },
			{ kind: "session", sessionId: "other_session" },
		] as const)
			expect(promoteAcceptedWorkspaceDraft(other, [sessionId])).toBe(other);
		const history = promoteAcceptedWorkspaceDraft(
			{ kind: "history", returnTo: selected },
			[sessionId],
		);
		expect(history).toEqual({ kind: "history", returnTo: published });
		expect(selectedPublishedSessionId(history)).toBeNull();
	});

	it("requires actual acceptance proof and distinguishes an absent fence from a cancelled published command", () => {
		const value = store(),
			job = { sessionId, target };
		expect(value.recordReceipt(job, { status: "absent" })).toBe(false);
		expect(value.recordReceipt(job, { status: "cancelled" })).toBe(false);
		expect(
			value.recordReceipt(
				job,
				commandResultDTOSchema.parse({
					status: "failed",
					command_id: "validation",
					command_type: "captain.send_message",
					error: { code: "invalid_input", message: "Rejected" },
				}),
			),
		).toBe(false);
		expect(value.acceptedSessions.get().value).toEqual([]);
		expect(
			value.recordReceipt(job, {
				status: "accepted",
				commandId: "actual",
				commandStatus: "failed",
			}),
		).toBe(true);
		expect(value.recordReceipt(job, ack)).toBe(true);
		expect(value.acceptedSessions.get().value).toEqual([sessionId]);
		const cancelled = store();
		expect(
			cancelled.recordReceipt(job, {
				status: "cancelled",
				commandId: "actual_cancelled",
			}),
		).toBe(true);
	});

	it("retries a lost first receipt with exact text/image wire and keeps a second intentional Send on the same target", async () => {
		vi.useFakeTimers();
		const value = store(),
			controller = value.pendingSends;
		const file = new File(["data"], "original.png", { type: "image/png" });
		const draft = createInputDraft("before");
		draft.parts.push(
			{
				id: "picture",
				type: "image",
				source: "upload",
				detail: "auto",
				file,
				status: "ready",
				uploaded,
			},
			{ id: "after", type: "text", text: "after" },
		);
		const first = prepareOrderedSend(
			{ sessionId, clientCommandId: "first_send", requestedBy },
			{ target, inputContent: draftToConversationInput(draft) },
		);
		const posts: Array<{ path: string; body: string }> = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (path: string, init: RequestInit) => {
				if (init.method === "GET")
					return Response.json({
						status: "not_found",
						client_command_id: "first_send",
						snapshot_event_seq: 0,
					});
				posts.push({ path, body: String(init.body) });
				if (posts.length === 1)
					throw new Error("Lost first acceptance response");
				return Response.json({
					...ack,
					command_id:
						posts.length === 3 ? "command_second" : "command_original",
				});
			}),
		);
		controller.configure({
			send: (prepared, signal) =>
				submitPreparedConversationCommand(prepared, { signal }),
			lookup: readPendingSendReceipt,
			cancel: cancelPendingSendDelivery,
			prepare: () => {
				throw new Error("Unexpected reprepare");
			},
			settled: (job, result) => {
				value.recordReceipt(job, result);
			},
		});
		controller.enqueue({ prepared: first, draft, target, requestedBy });
		await vi.advanceTimersByTimeAsync(0);
		expect(controller.getSnapshot()[0]?.draft.parts[1]).toMatchObject({ file });
		expect(value.acceptedSessions.get().value).toEqual([]);
		const secondDraft = createInputDraft("A later intentional message");
		controller.enqueue({
			prepared: prepareOrderedSend(
				{ sessionId, clientCommandId: "second_send", requestedBy },
				{ target, inputContent: draftToConversationInput(secondDraft) },
			),
			draft: secondDraft,
			target,
			requestedBy,
		});
		const selectedElsewhere: WorkspaceSelection = {
			kind: "draft",
			sessionId: "newer_draft",
		};
		await vi.advanceTimersByTimeAsync(5_000);
		expect(posts).toHaveLength(3);
		expect(posts[0]).toEqual(posts[1]);
		expect(
			posts.every(
				(request) => request.path === `/sessions/${sessionId}/captain-turns`,
			),
		).toBe(true);
		expect(posts[2]?.body).toContain("second_send");
		expect(posts[0]?.body).toContain("upload_original");
		expect(value.acceptedSessions.get().value).toEqual([sessionId]);
		expect(
			promoteAcceptedWorkspaceDraft(
				selectedElsewhere,
				value.acceptedSessions.get().value,
			),
		).toBe(selectedElsewhere);
		expect(controller.getSnapshot()).toEqual([]);
	});

	it("preserves later edits and the exact in-flight upload owner across draft promotion", async () => {
		const value = store();
		const key = inputStateKey(
			sessionId,
			"composer",
			"captain",
			DRAFT_CAPTAIN_CONVERSATION_ID,
			"",
		);
		const cell = value.cell(key, () => createInputDraft("First message"));
		const submitted = cell.get();
		cell.clearIfRevision(
			submitted.revision,
			createInputDraft("Later edit while first Send is unresolved"),
		);
		observeInputUploads(
			cell,
			(draft) => draft,
			(ignoredOld, draft) => draft,
		);
		const upload = Promise.withResolvers<InputImageUploadDTO>();
		const file = new File(["data"], "later.png", { type: "image/png" });
		const stage = vi.fn(() => upload.promise);
		const part = beginDraftImageUpload(file, stage, "later_image");
		cell.set(insertDraftImages(cell.get().value, [part]));
		const laterRevision = cell.get().revision;
		value.recordReceipt({ sessionId, target }, ack);
		const promoted = promoteAcceptedWorkspaceDraft(
			{ kind: "draft", sessionId },
			value.acceptedSessions.get().value,
		);
		expect(promoted).toEqual({ kind: "session", sessionId });
		const remounted = value.cell(key, createInputDraft);
		expect(remounted).toBe(cell);
		upload.resolve(uploaded);
		if (part.source === "upload" && part.status === "uploading")
			await part.request;
		await Promise.resolve();
		expect(cell.get().revision).toBe(laterRevision);
		expect(cell.get().value.parts).toContainEqual(
			expect.objectContaining({
				type: "text",
				text: "Later edit while first Send is unresolved",
			}),
		);
		expect(cell.get().value.parts).toContainEqual(
			expect.objectContaining({ file, status: "ready", uploaded }),
		);
		expect(stage).toHaveBeenCalledOnce();
	});

	it("renders workspace startup and draft navigation with no eager Session creation", () => {
		const fetch = vi.fn();
		vi.stubGlobal("fetch", fetch);
		vi.stubGlobal("location", {
			search: "",
			href: "http://localhost/",
			pathname: "/",
			hash: "",
		});
		const client = new QueryClient();
		client.setQueryData(qk.sessions, { status: "ok", sessions: [] });
		try {
			const start = renderToStaticMarkup(
				<QueryClientProvider client={client}>
					<App />
				</QueryClientProvider>,
			);
			expect(start).toContain("Loading Workspace");
			expect(start).toContain("Session history");
			const html = renderToStaticMarkup(
				<QueryClientProvider client={client}>
					<DraftConversation
						sessionId={sessionId}
						onHistory={() => {}}
						onNew={() => {}}
						onSettings={() => {}}
						onTeammates={() => {}}
					/>
				</QueryClientProvider>,
			);
			expect(html).toContain("Send a message to start.");
			expect(html).toContain("Ask Captain anything");
			expect(html).toContain("Teammates");
			expect(html).toContain("Settings");
			expect(html).not.toContain("Continue Session");
			expect(fetch).not.toHaveBeenCalled();
		} finally {
			client.clear();
		}
	});

	it("renders Workspace Teammate definitions with applied defaults and no fabricated runtime participation", () => {
		const client = new QueryClient();
		const teammate = {
			schema_version: 1,
			teammate_id: "reviewer",
			name: "Reviewer",
			description: "Review code",
			prompt: "Review carefully",
			definition_hash: "hash",
			project_relative_path: ".nimblings/teammates/reviewer.md",
		};
		client.setQueryData(workspaceTeammateKeys.all, {
			status: "ok",
			default_model_selection: {
				model_id: "gpt-6-astra",
				reasoning_effort: "xhigh",
				effort_source: "role_configuration",
			},
			teammates: [teammate],
		});
		client.setQueryData(workspaceTeammateKeys.detail("reviewer"), {
			status: "ok",
			teammate: teammate,
		});
		try {
			const html = renderToStaticMarkup(
				<QueryClientProvider client={client}>
					<TeammateManagerPanel />
				</QueryClientProvider>,
			);
			expect(html).toContain("Review carefully");
			expect(html).toContain("Inherit (GPT-6 Astra)");
			expect(html).not.toContain("Runtime actor");
			expect(html).not.toContain("Active runtime context");
		} finally {
			client.clear();
		}
	});
});

describe("workspace browser wire", () => {
	it("keeps the existing mutation deadline when page reads use a shorter deadline", async () => {
		vi.useFakeTimers();
		let signal!: AbortSignal;
		vi.stubGlobal("fetch", vi.fn((ignoredUrl: string, init: RequestInit) => {
			signal = init.signal!;
			return new Promise((ignoredResolve, reject) => signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true }));
		}));
		const renamed = workspaceClient.renameSession(sessionId, "renamed").catch(error => error);
		try {
			await vi.advanceTimersByTimeAsync(59_999);
			expect(signal.aborted).toBe(false);
		} finally {
			await vi.advanceTimersByTimeAsync(1);
			expect(await renamed).toBeInstanceOf(WorkspaceMutationError);
			expect(signal.aborted).toBe(true);
		}
	});

	it("keeps creation identity/body after an unknown receipt and uses only workspace definition routes", async () => {
		const requests: Array<{ path: string; method: string; body: string }> = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (path: string, init: RequestInit) => {
				requests.push({
					path,
					method: String(init.method),
					body: String(init.body),
				});
				if (requests.length === 1) throw new Error("Lost response");
				return Response.json({
					status: "completed",
					teammate_id: "generated",
				});
			}),
		);
		const input = {
			action: "create" as const,
			clientCommandId: "same_create",
			teammate: {
				name: "Reviewer",
				description: "Review",
				prompt: "Check",
				reasoningEffort: "none" as const,
			},
		};
		await expect(
			workspaceClient.teammateMutation(input),
		).rejects.toMatchObject({ definitive: false });
		await expect(
			workspaceClient.teammateMutation(input),
		).resolves.toMatchObject({ teammate_id: "generated" });
		expect(requests[0]).toEqual(requests[1]);
		expect(JSON.parse(requests[1]?.body ?? "")).toEqual({
			client_command_id: "same_create",
			teammate: input.teammate,
		});
		await workspaceClient.teammateMutation({
			action: "update",
			clientCommandId: "update",
			teammateId: "generated",
			teammate: { name: "Changed" },
		});
		await workspaceClient.teammateMutation({
			action: "delete",
			clientCommandId: "delete",
			teammateId: "generated",
		});
		await workspaceClient.teammateMutation({
			action: "refresh",
			clientCommandId: "refresh",
		});
		expect(requests.slice(2).map(({ path, method }) => [path, method])).toEqual(
			[
				["/workspace/teammates/generated", "PATCH"],
				["/workspace/teammates/generated", "DELETE"],
				["/workspace/teammates/refresh", "POST"],
			],
		);
	});

	it.each([
		[400, true],
		[409, true],
		[429, false],
		[500, false],
	] as const)(
		"classifies workspace mutation HTTP %s receipt certainty",
		async (status, definitive) => {
			vi.stubGlobal(
				"fetch",
				vi.fn(async () =>
					Response.json(
						{
							status: "failed",
							error: { code: "request_failed", message: "Failure" },
						},
						{ status },
					),
				),
			);
			const failure = await workspaceClient
				.teammateMutation({
					action: "create",
					clientCommandId: "stable",
					teammate: { name: "A" },
				})
				.catch((error: unknown) => error);
			expect(failure).toBeInstanceOf(WorkspaceMutationError);
			expect(failure).toMatchObject({ definitive });
		},
	);

	it("renames only the selected normalized identity and reads lightweight workspace bootstrap", async () => {
		const requests: Array<{ path: string; method: string; body?: string }> = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (path: string, init: RequestInit) => {
				requests.push({
					path,
					method: String(init.method),
					body: init.body ? String(init.body) : undefined,
				});
				return Response.json(
					path === "/workspace"
						? { status: "ok", initial_draft_session_id: "cli_target" }
						: { status: "ok", session_id: sessionId, title: "Renamed" },
				);
			}),
		);
		await expect(workspaceClient.bootstrap()).resolves.toMatchObject({
			initial_draft_session_id: "cli_target",
		});
		await expect(
			workspaceClient.renameSession(sessionId, "Renamed"),
		).resolves.toMatchObject({ session_id: sessionId });
		expect(requests).toEqual([
			{ path: "/workspace", method: "GET", body: undefined },
			{
				path: `/sessions/${sessionId}/rename`,
				method: "POST",
				body: '{"title":"Renamed"}',
			},
		]);
	});

	it("retains normalized command proof from cancellation without promoting an absent fence", async () => {
		let commandId: string | undefined;
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				Response.json({
					status: "cancelled",
					client_command_id: "client",
					conversation_id: DRAFT_CAPTAIN_CONVERSATION_ID,
					snapshot_event_seq: 0,
					...(commandId ? { command_id: commandId } : {}),
				}),
			),
		);
		const job = { sessionId, id: "client", target };
		expect(await cancelPendingSendDelivery(job)).toEqual({
			status: "cancelled",
		});
		commandId = "real_command";
		expect(await cancelPendingSendDelivery(job)).toEqual({
			status: "cancelled",
			commandId,
		});
	});
});
