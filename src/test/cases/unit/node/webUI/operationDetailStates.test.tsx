import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type {
	CommandDetailDTO,
	MessageDetailDTO,
	OperationDetailDTO,
	OperationDetailReadDTO,
	OperationDetailView,
	OperationDTO,
	ShellLiveOutputSnapshotDTO,
} from "../../../../../server";
import type { FactViewBoundary } from "../../../../../core";
import { InputRequestAnswerForm } from "../../../../../webUI/flowRuns/flowRunInput";
import {
	AcceptedMessageDetail,
	CommandDetail,
} from "../../../../../webUI/conversations/pageMessageCommand";
import { OperationPanel } from "../../../../../webUI/operations/pageOperation";
import { ReadState } from "../../../../../webUI/data/pageReadState";
import { qk } from "../../../../../webUI/data/queryKeys";

describe("Phase 4E browser-independent detail states", () => {
	it("keeps Input current/later/fixed-S states explicit and permits exact empty Text", () => {
		const pending = inputDetail("pending", { kind: "current_latest" });
		const pendingHtml = renderOperation(pending);
		expect(pendingHtml).not.toContain("Current durable view");
		expect(pendingHtml).toContain("Waiting for an answer.");

		const answered = inputDetail("answered", { kind: "current_latest" });
		const laterHtml = renderOperation(answered);
		expect(laterHtml).toContain("LATER_ANSWER");
		expect(laterHtml).not.toContain("command_later_answer");

		const fixed = inputDetail("pending", {
			kind: "event_snapshot",
			event_seq: 41,
		});
		const fixedHtml = renderOperation(fixed);
		expect(fixedHtml).toContain("Saved view");
		expect(fixedHtml).toContain("Waiting for an answer.");
		expect(fixedHtml).not.toContain("LATER_ANSWER");
		expect(fixedHtml).not.toContain("command_later_answer");

		const formHtml = renderWithClient(
			new QueryClient(),
			createElement(InputRequestAnswerForm, {
				sessionId: "session_phase4e_web",
				input: {
					input_request_id: "input_action",
					source_kind: "node",
					status: "pending",
					has_prompt: true,
					prompt_preview: {
						text: "Answer once",
						truncated: false,
						omitted_chars: 0,
						max_chars: 16_000,
					},
					answer_label: "Answer",
					has_answer: false,
					created_at: "2026-09-05T13:00:00.000Z",
				},
				openTab: () => undefined,
			}),
		);
		expect(formHtml).toContain("Answer once");
		expect(formHtml).toContain('aria-label="Answer"');
		expect(formHtml).toContain('placeholder="Answer"');
		expect(formHtml).not.toContain("Answer format");
		expect(formHtml).not.toContain("<select");
		expect(formHtml).not.toMatch(/<button[^>]*disabled=""[^>]*>[^<]*<svg/iu);
	});

	it("uses live Shell bytes only for current running views and durable tails at terminal", () => {
		const fixedRunning = shellDetail("running", {
			kind: "event_snapshot",
			event_seq: 52,
		});
		const fixedHtml = renderOperation(fixedRunning, liveShellOutput());
		expect(fixedHtml).toContain("Saved view");
		expect(fixedHtml).toContain("running");
		expect(fixedHtml).not.toContain("LATER_LIVE_BYTES");

		const currentRunning = shellDetail("running", { kind: "current_latest" });
		const liveHtml = renderOperation(currentRunning, liveShellOutput());
		expect(liveHtml).toContain("LATER_LIVE_BYTES");
		expect(liveHtml).toContain('data-console-output=""');

		const terminal = shellDetail("cancelled", { kind: "current_latest" });
		const terminalHtml = renderOperation(terminal);
		expect(terminalHtml).toContain("cancelled");
		expect(terminalHtml).toContain("TERMINAL_DURABLE_TAIL");
		expect(terminalHtml).not.toContain("LATER_LIVE_BYTES");
	});

	it("renders Artifact-backed image success, partial, not-found, and corrupt states", () => {
		const successful = imageDetail(
			"/sessions/session_phase4e_web/artifacts/artifact_image/content",
		);
		const successHtml = renderOperation(successful);
		expect(successHtml).toContain("generated-image-preview");
		expect(successHtml).toContain(
			"/sessions/session_phase4e_web/artifacts/artifact_image/content",
		);
		expect(successHtml).toContain("image/png");

		const partialHtml = renderOperation(imageDetail(undefined));
		expect(partialHtml).toContain("Generated image content is unavailable.");
		expect(partialHtml).toContain("image/png");

		const notFoundHtml = renderOperation({
			status: "not_found",
			session_id: "session_phase4e_web",
			operation_id: "operation_missing",
		});
		expect(notFoundHtml).toContain("Operation not found.");

		const corruptHtml = renderOperation({
			status: "stored_fact_error",
			session_id: "session_phase4e_web",
			operation_id: "operation_corrupt",
			error: {
				code: "operation_stored_fact_invalid",
				message: "Stored operation facts could not be materialized.",
			},
		});
		expect(corruptHtml).toContain("Operation detail unavailable.");
		expect(corruptHtml).toContain('role="alert"');
	});

	it("shows Message/Command partial, cancel, later-write, loading, and reload states", () => {
		const message = messageDetail();
		const partialHtml = renderToStaticMarkup(
			createElement(AcceptedMessageDetail, { data: message }),
		);
		expect(partialHtml).toContain("Content truncated to 16000 of 24000");
		expect(partialHtml).toContain("Additional attachments omitted");

		const queued = commandDetail("queued", { kind: "current_latest" });
		const queuedHtml = renderToStaticMarkup(
			createElement(CommandDetail, { data: queued }),
		);
		expect(queuedHtml).toContain("queued");
		expect(queuedHtml).toContain("Queue position");

		const cancelled = commandDetail("cancelled", { kind: "current_latest" });
		const laterHtml = renderToStaticMarkup(
			createElement(CommandDetail, { data: cancelled }),
		);
		expect(laterHtml).toContain("cancelled");
		expect(laterHtml).not.toContain("Queue position</dt><dd>1");

		const fixedQueued = commandDetail("queued", {
			kind: "event_snapshot",
			event_seq: 63,
		});
		const fixedHtml = renderToStaticMarkup(
			createElement(CommandDetail, { data: fixedQueued }),
		);
		expect(fixedHtml).toContain("Saved view");
		expect(fixedHtml).toContain("queued");
		expect(fixedHtml).not.toContain("cancelled");

		const loadingHtml = renderToStaticMarkup(
			createElement(ReadState, {
				label: "Page",
				query: readState({ isLoading: true }),
			}),
		);
		expect(loadingHtml).toContain("Loading Page");
		const reloadHtml = renderToStaticMarkup(
			createElement(ReadState, {
				label: "Command",
				query: readState({
					error: new Error("offline"),
					hasLastGoodData: true,
					displayData: queued,
				}),
			}),
		);
		expect(reloadHtml).toContain(
			"Reload failed; showing last available data.",
		);
		expect(reloadHtml).toContain("Reload data");
	});
});

function renderOperation(
	body: OperationDetailReadDTO,
	shellOutput?: ShellLiveOutputSnapshotDTO,
): string {
	const client = new QueryClient({
		defaultOptions: {
			queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
		},
	});
	const operationId =
		body.status === "ok"
			? body.operation.operation_id
			: body.operation_id;
	const snapshotEventSeq =
		body.status === "ok" && body.view_boundary.kind === "event_snapshot"
			? body.view_boundary.event_seq
			: undefined;
	client.setQueryData(
		qk.operation(body.session_id, operationId, snapshotEventSeq),
		body,
	);
	if (shellOutput) {
		client.setQueryData(
			qk.shellOutput(body.session_id, operationId),
			shellOutput,
		);
	}
	return renderWithClient(
		client,
		createElement(OperationPanel, {
			sessionId: body.session_id,
			operationId,
			snapshotEventSeq,
		}),
	);
}

function renderWithClient(client: QueryClient, child: React.ReactElement): string {
	return renderToStaticMarkup(
		createElement(QueryClientProvider, { client }, child),
	);
}

function inputDetail(
	status: "pending" | "answered",
	boundary: FactViewBoundary,
): OperationDetailDTO {
	const view: Extract<OperationDetailView, { kind: "input" }> = {
		kind: "input",
		input_request_id: "input_phase4e_states",
		source_kind: "input_node",
		status,
		question: "Where should this deploy?",
		answer_label: "Target",
		arguments_value: { prompt: "Where should this deploy?" },
		answer_present: status === "answered",
		answer_value: status === "answered" ? "LATER_ANSWER" : undefined,
		answer_value_max_chars: 65_536,
		answer_command_id:
			status === "answered" ? "command_later_answer" : undefined,
		answer_result_kind: status === "answered" ? "direct_result" : undefined,
		created_at: "2026-09-05T13:00:00.000Z",
		answered_at:
			status === "answered" ? "2026-09-05T13:00:01.000Z" : undefined,
	};
	return operationDetail(view, boundary, {
		operationId: "input_phase4e_states",
		status: status === "pending" ? "running" : "finished",
		outcome: status === "answered" ? "success" : undefined,
	});
}

function shellDetail(
	status: "running" | "cancelled",
	boundary: FactViewBoundary,
): OperationDetailDTO {
	const terminal = status === "cancelled";
	const view: Extract<OperationDetailView, { kind: "shell" }> = {
		kind: "shell",
		tool_invocation_id: "tool_phase4e_shell",
		tool_id: "tool:shell.exec",
		tool_kind: "shell",
		invocation_surface: "shell_node",
		operation_status: "finished",
		outcome: "success",
		command: "long-running-command",
		mode: "background",
		process_ref: "process_phase4e_shell",
		process: {
			process_ref: "process_phase4e_shell",
			origin_tool_invocation_id: "tool_phase4e_shell",
			operation_status: terminal ? "finished" : "running",
			outcome: terminal ? "cancelled" : undefined,
			stdout: terminal
				? {
						bytes: 21,
						truncated: false,
						tail: "TERMINAL_DURABLE_TAIL",
						max_tail_bytes: 65_536,
					}
				: undefined,
			terminal: terminal ? { kind: "cancelled" } : undefined,
			created_at: "2026-09-05T13:01:00.000Z",
			updated_at: "2026-09-05T13:01:01.000Z",
			terminal_at: terminal ? "2026-09-05T13:01:02.000Z" : undefined,
		},
		...(terminal ? {} : { live_stream_id: "shell:process_phase4e_shell:output" }),
	};
	return operationDetail(view, boundary, {
		operationId: "tool_phase4e_shell",
		status: "finished",
		outcome: "success",
	});
}

function liveShellOutput(): ShellLiveOutputSnapshotDTO {
	return {
		status: "ok",
		session_id: "session_phase4e_web",
		operation_id: "tool_phase4e_shell",
		process_ref: "process_phase4e_shell",
		storage_operation_status: "running",
		runtime_snapshot_status: "running",
		stdout: { text: "LATER_LIVE_BYTES", bytes: 16, truncated: false },
		stderr: { text: "", bytes: 0, truncated: false },
		console: { head: "LATER_LIVE_BYTES", tail: "", bytes: 16, truncated: false, next_sequence: 1 },
		stream_id: "shell:process_phase4e_shell:output",
		read_model_hints: [],
	};
}

function imageDetail(contentUrl: string | undefined): OperationDetailDTO {
	const view: Extract<OperationDetailView, { kind: "tool" }> = {
		kind: "tool",
		tool_invocation_id: "tool_phase4e_image",
		tool_id: "tool:image.generate",
		tool_kind: "image",
		invocation_surface: "captain_agent_tool_call",
		operation_status: "finished",
		outcome: "success",
		image: {
			image_detail_kind: "generation",
			prompt_preview: {
				text: "A safe generated image",
				truncated: false,
				omitted_chars: 0,
				max_chars: 400,
			},
			artifact_id: "artifact_image",
			content_url: contentUrl,
			mime: "image/png",
			size_bytes: 123_456,
		},
	};
	return operationDetail(view, { kind: "current_latest" }, {
		operationId: "tool_phase4e_image",
		status: "finished",
		outcome: "success",
	});
}

function operationDetail(
	view: OperationDetailView,
	boundary: FactViewBoundary,
	input: { operationId: string; status: string; outcome?: string },
): OperationDetailDTO {
	const operation = {
		view_boundary: boundary,
		operation_id: input.operationId,
		operation_kind: view.kind === "shell" || view.kind === "input" ? "tool" : "tool",
		operation_status: input.status,
		outcome: input.outcome,
		title: `Phase 4E ${view.kind}`,
		summary: `Phase 4E ${view.kind} detail.`,
		target_ref: {
			kind: "operation",
			session_id: "session_phase4e_web",
			operation_id: input.operationId,
		},
		provenance_refs: [],
		created_at: "2026-09-05T13:00:00.000Z",
		updated_at: "2026-09-05T13:00:01.000Z",
		terminal_at: input.status === "finished" ? "2026-09-05T13:00:01.000Z" : undefined,
	} satisfies OperationDTO;
	return {
		status: "ok",
		session_id: "session_phase4e_web",
		view_boundary: boundary,
		operation,
		title: operation.title,
		summary: operation.summary,
		detail_kind: view.kind,
		view,
		evidence_refs: [],
		content_refs: [],
		related_refs: [],
		actions: [],
	};
}

function commandDetail(
	status: "queued" | "cancelled",
	boundary: FactViewBoundary,
): CommandDetailDTO {
	return {
		status: "ok",
		kind: "command",
		session_id: "session_phase4e_web",
		command_id: "command_phase4e_states",
		command_type: "captain.send_message",
		command_status: status,
		queue: {
			scope: "conversation:conversation_phase4e_states",
			sequence: 1,
			...(status === "queued" ? { position: 1 } : {}),
		},
		target: {
			kind: "conversation_send",
			conversation_id: "conversation_phase4e_states",
			input_item_id: "item_phase4e_states",
		},
		created_at: "2026-09-05T13:02:00.000Z",
		updated_at: "2026-09-05T13:02:01.000Z",
		terminal_at:
			status === "cancelled" ? "2026-09-05T13:02:01.000Z" : undefined,
		creation_event_seq: 63,
		last_event_seq: status === "cancelled" ? 64 : 63,
		view_boundary: boundary,
		target_ref: {
			kind: "command",
			session_id: "session_phase4e_web",
			command_id: "command_phase4e_states",
		},
		related_refs: [],
	};
}

function messageDetail(): MessageDetailDTO {
	const command = commandDetail("queued", { kind: "current_latest" });
	const { status: ignoredStatus, kind: ignoredKind, session_id: ignoredSession, ...nested } =
		command;
	return {
		status: "ok",
		kind: "accepted_message",
		session_id: "session_phase4e_web",
		message_id: "item_phase4e_states",
		item_id: "item_phase4e_states",
		conversation_id: "conversation_phase4e_states",
		item_ordinal: 1,
		body: {
			kind: "text",
			text: "bounded body",
			truncated: true,
			source_chars: 24_000,
			max_chars: 16_000,
		},
		artifacts: [
			{ artifact_id: "artifact_attachment", role: "attachment", ordinal: 0 },
		],
		artifacts_truncated: true,
		publication_event_seq: 62,
		command: nested,
		created_at: "2026-09-05T13:02:00.000Z",
		view_boundary: { kind: "current_latest" },
		target_ref: {
			kind: "message",
			session_id: "session_phase4e_web",
			message_id: "item_phase4e_states",
			conversation_id: "conversation_phase4e_states",
		},
		related_refs: [],
	};
}

function readState(overrides: {
	isLoading?: boolean;
	error?: unknown;
	hasLastGoodData?: boolean;
	displayData?: unknown;
}) {
	return {
		isLoading: false,
		isFetching: false,
		error: null,
		refetch: () => undefined,
		...overrides,
	};
}
