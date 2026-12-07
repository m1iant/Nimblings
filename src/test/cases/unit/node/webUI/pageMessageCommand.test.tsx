import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
	ArtifactDetailDTO,
	CommandDetailDTO,
	CommandDetailReadDTO,
	ConversationInputDisplayPart,
	MessageDetailDTO,
	MessageDetailReadDTO,
} from "../../../../../server";
import { readClient } from "../../../../../webUI/data/readClient";
import { AgentElementPage } from "../../../../../webUI/conversations/agentElementPage";
import { ArtifactDetail, ArtifactPanel } from "../../../../../webUI/operations/pageArtifact";
import {
	AcceptedMessageDetail,
	AcceptedMessagePanel,
	CommandDetail,
	CommandDetailPanel,
} from "../../../../../webUI/conversations/pageMessageCommand";
import { qk } from "../../../../../webUI/data/queryKeys";

describe("Web normalized Message and Command detail states", () => {
	afterEach(() => vi.restoreAllMocks());

	it("reads and renders frozen report Message parts verbatim, without using its flattened preview", async () => {
		const parts: ConversationInputDisplayPart[] = [{ type: "text" as const, text: "Before accepted report" },
			{ type: "restart_report" as const, report_ids: [42], analysis_only: true, text: "Accepted report snapshot",
				snapshot_event_seq: 45, execution_epoch_id: "epoch", omitted_count: 0, members: [] },
			{ type: "text" as const, text: "After accepted report" }];
		const dto = messageDetail({ body: { kind: "text", text: "Flattened preview", parts, truncated: false, source_chars: 100, max_chars: 16_000 } });
		const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(dto));
		const read = await readClient.message(dto.session_id, dto.message_id);
		expect(fetcher).toHaveBeenCalledWith(`/sessions/${dto.session_id}/messages/${dto.message_id}`, expect.anything());
		expect(read).toEqual(dto);
		const html = renderToStaticMarkup(createElement(AcceptedMessageDetail, { data: dto }));
		expect(html).toContain('class="restart-report-attachment"');expect(html).toContain("Accepted report snapshot");expect(html).toContain("Analyze only");
		expect(html).not.toContain("Flattened preview");expect(html.indexOf("Before accepted report")).toBeLessThan(html.indexOf("Accepted report snapshot"));expect(html.indexOf("Accepted report snapshot")).toBeLessThan(html.indexOf("After accepted report"));
	});

	it("renders a queued accepted Message without fictional delivery facts", () => {
		const html = renderToStaticMarkup(
			createElement(AcceptedMessageDetail, {
				data: messageDetail({
					body: {
						kind: "text",
						text: "## Deploy\n\nUse staging.",
						truncated: false,
						source_chars: 24,
						max_chars: 16_000,
					},
				}),
			}),
		);

		expect(html).toContain("Accepted message");
		expect(html).not.toContain("Current durable view");
		expect(html).toContain("Deploy");
		expect(html).toContain("queued");
		expect(html).toContain("No application Turn is visible");
		expect(html).not.toContain("delivery_status");
		expect(html).not.toContain("request_hash");
	});

	it("renders fixed-S attachment-only, bounded, and applied Turn states", () => {
		const attachmentOnly = messageDetail({
			view_boundary: { kind: "event_snapshot", event_seq: 42 },
			body: { kind: "none" },
			artifacts: [
				{ artifact_id: "artifact_image", role: "input", ordinal: 0 },
			],
			artifacts_truncated: true,
			turn: {
				turn_id: "turn_applied",
				turn_ordinal: 7,
				status: "running",
				created_at: "2026-09-05T09:00:02.000Z",
			},
		});
		attachmentOnly.command.command_status = "applied";
		attachmentOnly.command.effect = {
			kind: "turn",
			turn_id: "turn_applied",
		};
		const attachmentHtml = renderToStaticMarkup(
			createElement(AcceptedMessageDetail, { data: attachmentOnly }),
		);
		expect(attachmentHtml).toContain("Saved view");
		expect(attachmentHtml).toContain("Attachment-only message");
		expect(attachmentHtml).toContain("Attachment 1 · input");
		expect(attachmentHtml).not.toContain("artifact_image");
		expect(attachmentHtml).toContain("Additional attachments omitted");
		expect(attachmentHtml).toContain("Turn 7 · running");
		expect(attachmentHtml).not.toContain("turn_applied");

		const bounded = messageDetail({
			body: {
				kind: "json",
				preview: '{&quot;environment&quot;:&quot;staging&quot;}',
				truncated: true,
				source_chars: 20_000,
				max_chars: 16_000,
			},
		});
		const boundedHtml = renderToStaticMarkup(
			createElement(AcceptedMessageDetail, { data: bounded }),
		);
		expect(boundedHtml).toContain("Content truncated to 16000 of 20000");
	});

	it("renders cancelled and failed closed Command states", () => {
		const cancelled = commandDetail({
			command_status: "cancelled",
			terminal_at: "2026-09-05T09:00:03.000Z",
		});
		const cancelledHtml = renderToStaticMarkup(
			createElement(CommandDetail, { data: cancelled }),
		);
		expect(cancelledHtml).toContain("cancelled");
		expect(cancelledHtml).toContain("Normalized admitted command");

		const failed = commandDetail({
			command_status: "failed",
			failure_code: "target_closed",
			terminal_at: "2026-09-05T09:00:04.000Z",
		});
		const failedHtml = renderToStaticMarkup(
			createElement(CommandDetail, { data: failed }),
		);
		expect(failedHtml).toContain("failed");
		expect(failedHtml).toContain("target_closed");
		expect(failedHtml).not.toContain("failure_json");
	});

	it("distinguishes not-found and redacted stored-fact failures", () => {
		const notFound = renderMessagePanel({
			status: "not_found",
			session_id: "session_web",
			message_id: "item_missing",
		});
		expect(notFound).toContain("Message not found.");

		const corrupt = renderCommandPanel({
			status: "stored_fact_error",
			session_id: "session_web",
			command_id: "command_corrupt",
			error: {
				code: "command_stored_fact_invalid",
				message: "Stored Command facts could not be materialized.",
			},
		});
		expect(corrupt).toContain("Command detail unavailable.");
		expect(corrupt).toContain("Stored Command facts could not be materialized.");
		expect(corrupt).toContain('role="alert"');
	});

	it("shows loading state and dispatches Message element IDs through the normalized route", () => {
		vi.spyOn(readClient, "command").mockImplementation(
			async () => await new Promise<never>(() => undefined),
		);
		const loading = renderCommandPanel();
		expect(loading).toContain("Loading Page");
		expect(loading).not.toContain("Normalized admitted command");

		const client = queryClient();
		client.setQueryData(
			qk.message("session_web", "item_web"),
			messageDetail(),
		);
		const elementHtml = renderWithClient(
			client,
			createElement(AgentElementPage, {
				sessionId: "session_web",
				elementId: "message:item_web",
				openTab: () => undefined,
			}),
		);
		expect(elementHtml).toContain("Accepted message");
		expect(elementHtml).not.toContain("item_web");
	});

	it("isolates fixed-S Message, Command, and Artifact query identities", () => {
		const fixedMessage = messageDetail({
			view_boundary: { kind: "event_snapshot", event_seq: 42 },
		});
		const messageHtml = renderMessagePanel(fixedMessage, 42);
		expect(messageHtml).toContain("Saved view");

		const fixedCommand = commandDetail({
			view_boundary: { kind: "event_snapshot", event_seq: 42 },
		});
		const commandHtml = renderCommandPanel(fixedCommand, 42);
		expect(commandHtml).toContain("Saved view");

		const fixedArtifact = artifactDetail();
		const artifactClient = queryClient();
		artifactClient.setQueryData(
			qk.artifact("session_web", fixedArtifact.artifact_id, 42),
			fixedArtifact,
		);
		const artifactHtml = renderWithClient(
			artifactClient,
			createElement(ArtifactPanel, {
				sessionId: "session_web",
				artifactId: fixedArtifact.artifact_id,
				snapshotEventSeq: 42,
			}),
		);
		expect(artifactHtml).toContain("Saved view");
		expect(artifactHtml).toContain("Open complete content");
		for (const key of [
			qk.message("session_web", fixedMessage.message_id, 42),
			qk.command("session_web", fixedCommand.command_id, 42),
			qk.artifact("session_web", fixedArtifact.artifact_id, 42),
		]) {
			expect(key.at(-1)).toBe("event:42");
		}
	});

	it("renders bounded Artifact detail without private representation fields", () => {
		const html = renderToStaticMarkup(
			createElement(ArtifactDetail, { data: artifactDetail() }),
		);
		expect(html).toContain("Artifact · Saved view");
		expect(html).toContain("Preview is bounded");
		expect(html).toContain("Integrity: partial");
		expect(html).not.toContain("storage_path");
		expect(html).not.toContain("sha256");
	});
});

function renderMessagePanel(
	body: MessageDetailReadDTO,
	snapshotEventSeq?: number,
): string {
	const client = queryClient();
	client.setQueryData(
		qk.message(body.session_id, body.message_id, snapshotEventSeq),
		body,
	);
	return renderWithClient(
		client,
		createElement(AcceptedMessagePanel, {
			sessionId: body.session_id,
			messageId: body.message_id,
			snapshotEventSeq,
		}),
	);
}

function renderCommandPanel(
	body?: CommandDetailReadDTO,
	snapshotEventSeq?: number,
): string {
	const client = queryClient();
	const commandId = body?.command_id ?? "command_loading";
	if (body) {
		client.setQueryData(
			qk.command(body.session_id, commandId, snapshotEventSeq),
			body,
		);
	}
	return renderWithClient(
		client,
		createElement(CommandDetailPanel, {
			sessionId: body?.session_id ?? "session_web",
			commandId,
			snapshotEventSeq,
		}),
	);
}

function renderWithClient(client: QueryClient, child: React.ReactElement): string {
	return renderToStaticMarkup(
		createElement(QueryClientProvider, { client }, child),
	);
}

function queryClient(): QueryClient {
	return new QueryClient({
		defaultOptions: {
			queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
		},
	});
}

function messageDetail(
	overrides: Partial<MessageDetailDTO> = {},
): MessageDetailDTO {
	const fullCommand = commandDetail();
	const { status: ignoredStatus, kind: ignoredKind, session_id: ignoredSession, ...command } =
		fullCommand;
	return {
		status: "ok",
		kind: "accepted_message",
		session_id: "session_web",
		message_id: "item_web",
		item_id: "item_web",
		conversation_id: "conversation_web",
		item_ordinal: 2,
		body: {
			kind: "text",
			text: "Deploy to staging.",
			truncated: false,
			source_chars: 18,
			max_chars: 16_000,
		},
		artifacts: [],
		artifacts_truncated: false,
		publication_event_seq: 11,
		command,
		created_at: "2026-09-05T09:00:00.000Z",
		view_boundary: { kind: "current_latest" },
		target_ref: {
			kind: "message",
			session_id: "session_web",
			message_id: "item_web",
			conversation_id: "conversation_web",
		},
		related_refs: [],
		...overrides,
	};
}

function artifactDetail(): ArtifactDetailDTO {
	return {
		status: "ok",
		kind: "artifact",
		session_id: "session_web",
		artifact_id: "artifact_web",
		artifact_kind: "test.web",
		mime: "text/plain",
		size_bytes: 70_000,
		created_at: "2026-09-05T09:00:00.000Z",
		publication_event_seq: 40,
		view_boundary: { kind: "event_snapshot", event_seq: 42 },
		integrity: "partial",
		preview: {
			kind: "text",
			text: "bounded artifact",
			omitted: false,
			truncated: true,
			source_bytes_read: 64 * 1024,
		},
		content_url:
			"/sessions/session_web/artifacts/artifact_web/content?snapshot_event_seq=42",
		links: [],
		links_truncated: false,
		target_ref: {
			kind: "artifact",
			session_id: "session_web",
			artifact_id: "artifact_web",
			snapshot_event_seq: 42,
		},
		related_refs: [],
	};
}

function commandDetail(
	overrides: Partial<CommandDetailDTO> = {},
): CommandDetailDTO {
	return {
		status: "ok",
		kind: "command",
		session_id: "session_web",
		command_id: "command_web",
		command_type: "captain.send_message",
		command_status: "queued",
		queue: { scope: "conversation:conversation_web", sequence: 2, position: 1 },
		target: {
			kind: "conversation_send",
			conversation_id: "conversation_web",
			input_item_id: "item_web",
		},
		created_at: "2026-09-05T09:00:00.000Z",
		updated_at: "2026-09-05T09:00:00.000Z",
		creation_event_seq: 12,
		last_event_seq: 12,
		view_boundary: { kind: "current_latest" },
		target_ref: {
			kind: "command",
			session_id: "session_web",
			command_id: "command_web",
		},
		related_refs: [],
		...overrides,
	};
}
