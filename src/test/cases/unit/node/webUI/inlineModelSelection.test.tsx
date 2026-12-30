import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelSelectionDTO } from "../../../../../server/settings/modelSelectionContracts";
import { AgentModelBadge } from "../../../../../webUI/settings/agentModelBadge";
import {
	changeModelSelection,
	ModelSelectionRequestError,
	modelPresetsForProvider,
	modelSelectionQueryKey,
	readModelSelection,
	reconcileModelSelectionProjection,
} from "../../../../../webUI/settings/modelSelectionClient";

const target = { sessionId: "session_one", conversationId: "conversation_one" };
function selection(patch: Partial<ModelSelectionDTO> = {}): ModelSelectionDTO {
	return {
		status: "available",
		source: "current_configuration",
		scope: "captain",
		provider_id: "openai",
		model_id: "gpt-6-astra",
		reasoning_effort: "xhigh",
		effort_source: "role_configuration",
		control: {
			session_id: target.sessionId,
			conversation_id: target.conversationId,
			revision: 2,
			model_id: null,
			reasoning_effort: null,
			inherited: {
				provider_id: "openai",
				model_id: "gpt-6-astra",
				reasoning_effort: "xhigh",
				effort_source: "role_configuration",
			},
			editable: true,
		},
		...patch,
	};
}
function response(value = selection()) {
	return new Response(
		JSON.stringify({ status: "ok", model_selection: value }),
		{ status: 200 },
	);
}
afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe("inline model selection transport and ownership", () => {
	it("keeps the existing save deadline when page reads use a shorter deadline", async () => {
		vi.useFakeTimers();
		let signal!: AbortSignal;
		vi.stubGlobal("fetch", vi.fn((ignoredUrl: string, init: RequestInit) => {
			signal = init.signal!;
			return new Promise((ignoredResolve, reject) => signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true }));
		}));
		const saved = changeModelSelection(target, { expected_revision: 2, model_id: null, reasoning_effort: null }).catch(error => error);
		try {
			await vi.advanceTimersByTimeAsync(59_999);
			expect(signal.aborted).toBe(false);
		} finally {
			await vi.advanceTimersByTimeAsync(1);
			expect(await saved).toBeInstanceOf(ModelSelectionRequestError);
			expect(signal.aborted).toBe(true);
		}
	});

	it("reads and writes one exact escaped Conversation coordinate with independent inheritance", async () => {
		const exact = {
			sessionId: "session / one",
			conversationId: "conversation / one",
		};
		const value = selection();
		if (!value.control) throw Error("Missing control");
		value.control.session_id = exact.sessionId;
		value.control.conversation_id = exact.conversationId;
		const fetcher = vi.fn(async () => response(value));
		vi.stubGlobal("fetch", fetcher);
		await readModelSelection(exact);
		await changeModelSelection(exact, {
			expected_revision: 2,
			model_id: "private/model-id",
			reasoning_effort: null,
		});
		expect(fetcher).toHaveBeenNthCalledWith(
			1,
			"/sessions/session%20%2F%20one/conversations/conversation%20%2F%20one/model-selection",
			expect.objectContaining({ method: "GET" }),
		);
		expect(fetcher).toHaveBeenNthCalledWith(
			2,
			"/sessions/session%20%2F%20one/conversations/conversation%20%2F%20one/model-selection",
			expect.objectContaining({
				method: "PATCH",
				body: JSON.stringify({
					expected_revision: 2,
					model_id: "private/model-id",
					reasoning_effort: null,
				}),
			}),
		);
	});
	it("serializes rapid writes from different visible badges for the same target", async () => {
		const pending = Promise.withResolvers<Response>();
		const fetcher = vi
			.fn()
			.mockImplementationOnce(() => pending.promise)
			.mockImplementation(() => Promise.resolve(response()));
		vi.stubGlobal("fetch", fetcher);
		const change = {
			expected_revision: 2,
			model_id: null,
			reasoning_effort: "none",
		};
		const first = changeModelSelection(target, change);
		await expect(changeModelSelection(target, change)).rejects.toThrow(
			"already being saved",
		);
		expect(fetcher).toHaveBeenCalledTimes(1);
		pending.resolve(response());
		await first;
		await changeModelSelection(target, change);
		expect(fetcher).toHaveBeenCalledTimes(2);
	});
	it("does not block another Agent while one selection is being saved", async () => {
		const pending = Promise.withResolvers<Response>();
		const other = { ...target, conversationId: "sibling" };
		const second = selection();
		if (!second.control) throw Error("Missing control");
		second.control.conversation_id = other.conversationId;
		vi.stubGlobal(
			"fetch",
			vi
				.fn()
				.mockImplementationOnce(() => pending.promise)
				.mockResolvedValueOnce(response(second)),
		);
		const change = {
			expected_revision: 2,
			model_id: null,
			reasoning_effort: null,
		};
		const first = changeModelSelection(target, change);
		expect(await changeModelSelection(other, change)).toEqual(second);
		pending.resolve(response());
		await first;
	});
	it("exposes current conflict values without turning a rejected write into success", async () => {
		const current = selection({ model_id: "confirmed-other-model" });
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(
						JSON.stringify({ status: "conflict", model_selection: current }),
						{ status: 409 },
					),
			),
		);
		try {
			await changeModelSelection(target, {
				expected_revision: 1,
				model_id: "requested",
				reasoning_effort: null,
			});
			throw Error("Expected a conflict");
		} catch (error) {
			expect(error).toBeInstanceOf(ModelSelectionRequestError);
			expect(error).toMatchObject({ selection: current });
			expect((error as Error).message).toContain("changed elsewhere");
		}
	});
	it("keeps uncertain receipt explicit and allows a read to discover the actual committed choice", async () => {
		const confirmed = selection({ model_id: "confirmed-after-disconnect" });
		vi.stubGlobal(
			"fetch",
			vi
				.fn()
				.mockRejectedValueOnce(new TypeError("network"))
				.mockResolvedValueOnce(response(confirmed)),
		);
		await expect(
			changeModelSelection(target, {
				expected_revision: 2,
				model_id: "requested",
				reasoning_effort: "high",
			}),
		).rejects.toThrow("could not be confirmed");
		expect(await readModelSelection(target)).toEqual(confirmed);
	});
	it("rejects successful-looking receipts for a different Conversation", async () => {
		const wrong = selection();
		if (!wrong.control) throw Error("Missing control");
		wrong.control.conversation_id = "other";
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => response(wrong)),
		);
		await expect(readModelSelection(target)).rejects.toThrow(
			"did not confirm this conversation",
		);
	});
	it("uses changed inherited defaults at the same revision, preserving newer override receipts", () => {
		const old = selection();
		const incoming = selection({ model_id: "new-inherited" });
		if (!incoming.control || !old.control) throw Error("Missing control");
		incoming.control.inherited.model_id = "new-inherited";
		expect(reconcileModelSelectionProjection(old, incoming)).toBe(incoming);
		const newer = selection({
			model_id: "confirmed-override",
			control: { ...old.control, revision: 3, model_id: "confirmed-override" },
		});
		expect(reconcileModelSelectionProjection(newer, incoming)).toBe(newer);
	});
	it("offers provider-specific convenience presets while custom IDs remain a separate editor", () => {
		expect(
			modelPresetsForProvider("openai").every((option) =>
				option.value.startsWith("gpt-"),
			),
		).toBe(true);
		expect(
			modelPresetsForProvider("anthropic").every((option) =>
				option.value.startsWith("claude-"),
			),
		).toBe(true);
	});
});

describe("inline model badge read scope", () => {
	it("exposes a keyboard button only for editable current Conversation scopes", () => {
		const client = new QueryClient();
		try {
			const render = (readOnly = false) =>
				renderToStaticMarkup(
					<QueryClientProvider client={client}>
						<AgentModelBadge selection={selection()} readOnly={readOnly} />
					</QueryClientProvider>,
				);
			expect(render()).toContain(
				'aria-label="Change provider, model and reasoning effort for this conversation"',
			);
			expect(render()).toContain('aria-haspopup="dialog"');
			expect(render(true)).not.toContain("<button");
			expect(render(true)).toContain("historical view is read-only");
		} finally {
			client.clear();
		}
	});
	it("keeps Teammate definition editing distinct from a runtime picker", () => {
		const html = renderToStaticMarkup(
			<AgentModelBadge selection={selection()} onEdit={() => undefined} />,
		);
		expect(html).toContain('type="button"');
		expect(html).toContain(
			"Edit Teammate definition model and reasoning effort",
		);
		expect(html).not.toContain("aria-haspopup");
	});
	it("uses a newly reserved draft target rather than the previous bootstrap identity", () => {
		const client = new QueryClient();
		const draft = {
			sessionId: "new_reserved_draft",
			conversationId: "conversation_captain",
		};
		const exact = selection({ model_id: "draft-chosen-model" });
		if (!exact.control) throw Error("Missing control");
		exact.control.session_id = draft.sessionId;
		exact.control.conversation_id = draft.conversationId;
		client.setQueryData(modelSelectionQueryKey(draft), exact);
		try {
			const html = renderToStaticMarkup(
				<QueryClientProvider client={client}>
					<AgentModelBadge selection={selection()} target={draft} />
				</QueryClientProvider>,
			);
			expect(html).toContain("draft-chosen-model");
			expect(html).not.toContain("GPT-6 Astra");
		} finally {
			client.clear();
		}
	});
});
