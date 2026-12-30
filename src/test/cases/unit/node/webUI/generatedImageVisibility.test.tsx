import {
	QueryClient,
	QueryClientProvider,
	QueryObserver,
} from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { idSchema } from "../../../../../core";
import type {
	ConversationItemDTO,
	OperationDetailDTO,
} from "../../../../../server";
import {
	ConversationGeneratedImage,
	generatedImagePollInterval,
} from "../../../../../webUI/conversations/conversationGeneratedImage";
import { queryKeysForReadModelHint } from "../../../../../webUI/data/liveInvalidation";
import { ConversationToolInvocationRow } from "../../../../../webUI/conversations/pageConversationTranscript";
import { InlineOperationDetails } from "../../../../../webUI/operations/operationDetailContent";
import { qk } from "../../../../../webUI/data/queryKeys";

const sessionId = "session_image";
const operationId = "invocation_image";
const url = "/sessions/session_image/artifacts/image_persisted/content";
const noop = () => undefined;

describe("Generated images stay in conversation content", () => {
	it("refreshes the mounted query on completion and keeps polling a stale running read", async () => {
		const pending = fixture();
		pending.operation.operation_status = "running";
		if (pending.view.kind === "tool" && pending.view.image)
			pending.view.image.content_url = undefined;
		const client = new QueryClient({
			defaultOptions: {
				queries: { retry: false, gcTime: Infinity, staleTime: Infinity },
			},
		});
		const key = qk.operation(sessionId, operationId);
		client.setQueryData(key, pending);
		const fetchDetail = vi.fn(async () => fixture());
		const observer = new QueryObserver(client, {
			queryKey: key,
			queryFn: fetchDetail,
		});
		const unsubscribe = observer.subscribe(noop);
		try {
			expect(
				generatedImagePollInterval("running", observer.getCurrentResult().data),
			).toBe(500);
			expect(
				generatedImagePollInterval("success", observer.getCurrentResult().data),
			).toBe(500);
			const invalidations = queryKeysForReadModelHint({
				kind: "operation_detail",
				session_id: idSchema.parse(sessionId),
				operation_id: idSchema.parse(operationId),
			});
			for (const queryKey of invalidations)
				await client.invalidateQueries({ queryKey, exact: false });
			expect(fetchDetail).toHaveBeenCalledOnce();
			const completed = observer.getCurrentResult().data!;
			expect(generatedImagePollInterval("success", completed)).toBe(false);
			const html = render(
				<ConversationGeneratedImage
					sessionId={sessionId}
					operationId={operationId}
					status="success"
				/>,
				completed,
			);
			expect(html).toContain(`src="${url}"`);
		} finally {
			unsubscribe();
			observer.destroy();
			client.clear();
		}
	});
	it.each([false, true])(
		"renders a clickable image outside a collapsed tool row (runtime operation: %s)",
		(withOperation) => {
			const detail = fixture();
			const html = render(
				<ConversationToolInvocationRow
					sessionId={sessionId}
					sourceItem={item()}
					operation={withOperation ? detail.operation : undefined}
					openTab={noop}
				/>,
				detail,
			);
			expect(html).toContain(
				`<img class="generated-image-preview" src="${url}"`,
			);
			expect(html).toContain(`href="${url}" target="_blank"`);
			expect(html).not.toContain("<details open");
			expect(html.lastIndexOf("</details>")).toBeLessThan(
				html.indexOf("conversation-generated-image"),
			);
			expect(html.match(/<img /g)).toHaveLength(1);
			expect(html).not.toContain(".nimblings/artifacts");
			expect(html).not.toContain(".nimblings/workspaces/");
		},
	);

	it("reconstructs the same preview from a fresh query cache and persisted response", () => {
		const first = render(
			<ConversationGeneratedImage
				sessionId={sessionId}
				operationId={operationId}
				status="success"
			/>,
			fixture(),
		);
		const reload = render(
			<ConversationGeneratedImage
				sessionId={sessionId}
				operationId={operationId}
				status="success"
			/>,
			JSON.parse(JSON.stringify(fixture())),
		);
		expect(reload).toBe(first);
		expect(reload).toContain(`src="${url}"`);
		expect(reload).toContain('aria-label="Open image"');
	});

	it.each(["session", "operation", "tool"])(
		"rejects mismatched %s detail without selecting another image",
		(mismatch) => {
			const detail = fixture();
			if (mismatch === "session") detail.session_id = "another_session";
			if (mismatch === "operation")
				detail.operation.operation_id = "another_invocation";
			if (mismatch === "tool" && detail.view.kind === "tool")
				detail.view.tool_id = "tool:file.read";
			const html = render(
				<ConversationGeneratedImage
					sessionId={sessionId}
					operationId={operationId}
					status="success"
				/>,
				detail,
			);
			expect(html).not.toContain("<img");
			expect(html).toContain("Retry image");
		},
	);

	it("does not duplicate the visible image when expanded tool metadata is rendered", () => {
		const detail = fixture();
		const html = render(
			<>
				<InlineOperationDetails data={detail} suppressImagePreview />
				<ConversationGeneratedImage
					sessionId={sessionId}
					operationId={operationId}
					status="success"
				/>
			</>,
			detail,
		);
		expect(html.match(/<img /g)).toHaveLength(1);
		expect(html).toContain("gpt-image-2");
	});

	it("shows generation progress and a usable retry when a completed result lacks image content", () => {
		const detail = fixture();
		if (detail.view.kind === "tool" && detail.view.image)
			detail.view.image.content_url = undefined;
		const running = render(
			<ConversationGeneratedImage
				sessionId={sessionId}
				operationId={operationId}
				status="running"
			/>,
			detail,
		);
		expect(running).toContain("Generating image");
		expect(running).not.toContain("<img");
		const completed = render(
			<ConversationGeneratedImage
				sessionId={sessionId}
				operationId={operationId}
				status="success"
			/>,
			detail,
		);
		expect(completed).toContain("Retry image");
		expect(completed).not.toContain("<img");
		const failed = render(
			<ConversationGeneratedImage
				sessionId={sessionId}
				operationId={operationId}
				status="failure"
			/>,
			detail,
		);
		expect(failed).not.toContain("<img");
		expect(failed).not.toContain("Generating image");
	});

	it("does not fetch an image from a foreign invocation's conversation ref", () => {
		const source = item();
		source.tool!.operation_ref = {
			kind: "operation",
			session_id: "foreign_session",
			operation_id: operationId,
		};
		const html = render(
			<ConversationToolInvocationRow
				sessionId={sessionId}
				sourceItem={source}
				openTab={noop}
			/>,
			fixture(),
		);
		expect(html).not.toContain("conversation-generated-image");
		expect(html).not.toContain("<img");
	});
});

function render(element: ReactNode, detail: OperationDetailDTO): string {
	const client = new QueryClient({
		defaultOptions: {
			queries: { retry: false, gcTime: Infinity, staleTime: Infinity },
		},
	});
	client.setQueryData(qk.operation(sessionId, operationId), detail);
	try {
		return renderToStaticMarkup(
			<QueryClientProvider client={client}>{element}</QueryClientProvider>,
		);
	} finally {
		client.clear();
	}
}
function item(): ConversationItemDTO {
	return {
		item_id: "call_image",
		conversation_id: "conversation_image",
		item_ordinal: 1,
		item_kind: "tool_call",
		producer_turn_id: "turn_image",
		body: {
			kind: "json",
			preview: "{}",
			truncated: false,
			omitted_chars: 0,
			max_chars: 400,
		},
		artifact_refs: [],
		created_at: "2026-09-14T00:00:00.000Z",
		tool: {
			tool_invocation_id: operationId,
			tool_id: "tool:image.generate",
			operation_status: "finished",
			outcome: "success",
			operation_ref: {
				kind: "operation",
				session_id: sessionId,
				operation_id: operationId,
			},
			detail: {
				kind: "json",
				value: { prompt: "A blue robot" },
				omitted: false,
				omitted_chars: 0,
				omitted_records: 0,
			},
		},
	};
}
function fixture(): OperationDetailDTO {
	const operation: OperationDetailDTO["operation"] = {
		view_boundary: { kind: "current_latest" },
		operation_id: operationId,
		operation_kind: "tool",
		tool_id: "tool:image.generate",
		operation_status: "finished",
		outcome: "success",
		title: "Generate image",
		summary: "Image generated.",
		target_ref: {
			kind: "operation",
			session_id: sessionId,
			operation_id: operationId,
		},
		provenance_refs: [],
		created_at: "2026-09-14T00:00:00.000Z",
		updated_at: "2026-09-14T00:00:01.000Z",
		terminal_at: "2026-09-14T00:00:01.000Z",
	};
	return {
		status: "ok",
		session_id: sessionId,
		view_boundary: { kind: "current_latest" },
		operation,
		title: operation.title,
		summary: operation.summary,
		detail_kind: "tool",
		evidence_refs: [],
		content_refs: [],
		related_refs: [],
		actions: [],
		view: {
			kind: "tool",
			tool_invocation_id: operationId,
			tool_id: "tool:image.generate",
			tool_kind: "image",
			invocation_surface: "captain_agent_tool_call",
			operation_status: "finished",
			image: {
				image_detail_kind: "generation",
				mode: "generate",
				prompt_preview: {
					text: "A blue robot",
					truncated: false,
					omitted_chars: 0,
					max_chars: 400,
				},
				model: "gpt-image-2",
				artifact_id: "image_persisted",
				content_url: url,
				mime: "image/png",
				size_bytes: 8,
				reference_count: 0,
			},
		},
	};
}
