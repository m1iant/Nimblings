import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
	OperationDetailDTO,
	OperationDetailReadDTO,
	OperationDTO,
} from "../../../../../server";
import { readClient } from "../../../../../webUI/data/readClient";
import {
	OperationPanel,
} from "../../../../../webUI/operations/pageOperation";
import * as readQueries from "../../../../../webUI/data/readQuery";
import { qk } from "../../../../../webUI/data/queryKeys";

describe("Operation page normalized read states", () => {
	it.each([undefined, 41])("omits only the mode argument already shown by the Background badge (snapshot %s)", snapshot => {
		const detail = agentLifecycleDetail("completed");
		if (detail.view.kind !== "agent") throw Error("Agent required");
		detail.view.mode = "background";
		detail.parameters = [{ name: "mode", value: "background" }, { name: "target", value: "Audit worker" }];
		const html = renderOperationPanel(detail, snapshot);
		expect(html).toContain('class="state-chip">Background</span>');
		expect(html).not.toContain("<dt>mode</dt>");
		expect(html).toContain("<dt>target</dt>");
		expect(html).toContain("Audit worker");
	});
	it("keeps mode parameters when the header does not already present that fact", () => {
		const detail = agentLifecycleDetail("completed");
		if (detail.view.kind !== "agent") throw Error("Agent required");
		detail.view.mode = "foreground";
		detail.parameters = [{ name: "mode", value: "foreground" }];
		expect(renderOperationPanel(detail)).toContain("<dt>mode</dt>");
		const generic = currentDetail();
		generic.parameters = [{ name: "mode", value: "background" }];
		expect(renderOperationPanel(generic)).toContain("<dt>mode</dt>");
	});
 it.each(["running","queued","waiting_input","paused"])("labels the returned call separately while its Agent is %s",state=>{
  const html=renderOperationPanel(agentLifecycleDetail(state));
  const line=html.match(/data-testid="operation-execution-line"[^>]*>([\s\S]*?)<\/p>/)?.[1] ?? "";
  expect(line).toContain('Call returned <time dateTime="2026-09-04T07:00:01.010Z"');
  expect(line).toContain("agent still working");expect(line).not.toContain("Ended");
  expect(html).toContain('class="tool-duration">call 10ms</span>');
 });
 it.each(["completed","interrupted"])("keeps the true Agent end time for %s work",state=>{
  const html=renderOperationPanel(agentLifecycleDetail(state));
  const line=html.match(/data-testid="operation-execution-line"[^>]*>([\s\S]*?)<\/p>/)?.[1] ?? "";
  expect(line).toContain('Ended <time dateTime="2026-09-04T07:05:00.000Z"');
  expect(line).not.toContain("Call returned");expect(line).not.toContain("agent still working");
  expect(html).not.toContain('class="tool-duration">call ');
 });
	afterEach(() => vi.restoreAllMocks());
	it("shows a background Agent's exact task controls and keeps saved task details read-only", () => {
		const detail = currentDetail();
		detail.view = Object.assign({ kind: "agent" as const, tool_invocation_id: "spawn_exact", tool_id: "tool:agent.spawn", operation_status: "finished", has_prompt: true, spawn_state: "created" as const,
			prompt_preview: { text: "Review this exact task", truncated: false, omitted_chars: 0, max_chars: 100 }, child_conversation_id: "child_exact", child_turn_id: "turn_exact", child_turn_status: "running" },
			{ background: { agent_spawn_id: "spawn_exact", child_actor_id: "actor_exact", child_conversation_id: "child_exact", child_turn_id: "turn_exact", kind: "nimbling" as const, title: "Review", state: "running", can_stop: true, origin: { operation_id: "spawn_exact", conversation_id: "caller_exact", turn_id: "caller_turn" } } });
		const live = renderOperationPanel(detail);
		expect(live).toContain("Background");
  const header=live.match(/<header[^>]*operation-detail-header[^>]*>([\s\S]*?)<\/header>/)?.[1] ?? "";
  expect(header).toContain('data-testid="agent-detail-state"');
  expect(header).toContain('data-testid="agent-detail-stop"');
  expect(live.match(/data-testid="agent-detail-state"/g)).toHaveLength(1);
  expect(live.replace(/<header[\s\S]*?<\/header>/," ")).not.toMatch(/class="state-chip[^"]*"[^>]*>running<\/span>/i);
		expect(live).toContain('data-testid="agent-detail-stop"');
		expect(live).toContain("Review this exact task");
		const saved = renderOperationPanel(detail, 41);
		expect(saved).toContain("Saved view");
		expect(saved).not.toContain('data-testid="agent-detail-stop"');
	});

	it("renders start, end and the result without storage labels or ids", () => {
		const html = renderOperationPanel(currentDetail());

		expect(html).not.toContain("Current durable view");
		expect(html).toContain("Normalized operation");
		expect(html).toContain("Operation interrupted.");
		expect(html).toContain("interrupted");
		expect(html).toMatch(/Started <time dateTime="2026-09-04T07:00:01.000Z">\d\d:00:01<\/time>/);
		expect(html).toMatch(/ · Ended <time dateTime="2026-09-04T07:00:02.000Z">/);
		expect(html).not.toContain("graph_snapshot_page");
		expect(html).not.toContain("operation_current");
		expect(html).not.toContain("Updated");
		expect(html).not.toContain("last_event_seq");
		expect(html).not.toContain("presentation_ref_json");
	});

	it("distinguishes not-found from a redacted stored-fact failure", () => {
		const notFound = renderOperationPanel({
			status: "not_found",
			session_id: "session_page",
			operation_id: "operation_missing",
		});
		expect(notFound).toContain("Operation not found.");
		expect(notFound).not.toContain("Operation detail unavailable.");

		const storedFactFailure = renderOperationPanel({
			status: "stored_fact_error",
			session_id: "session_page",
			operation_id: "operation_invalid",
			error: {
				code: "operation_stored_fact_invalid",
				message: "Stored operation facts could not be materialized.",
			},
		});
		expect(storedFactFailure).toContain("Operation detail unavailable.");
		expect(storedFactFailure).toContain(
			"Stored operation facts could not be materialized.",
		);
		expect(storedFactFailure).toContain('role="alert"');
	});

	it("renders exact structured InputRequest state from the typed AppServer DTO", () => {
		const html = renderOperationPanel(inputDetail());

		expect(html).toContain("InputRequest");
		expect(html).toContain("Where should this deploy?");
		expect(html).toContain("cn-north");
		expect(html).toContain("replicas");
		expect(html).not.toContain("command_input_page");
		expect(html).not.toContain("answer_json");
		expect(html).not.toContain("request_hash");
	});

	it("distinguishes pending, cancelled, and bounded-away Input answers", () => {
		const pending = inputDetail();
		if (pending.view.kind !== "input" || pending.view.request_state === "not_created") throw new Error("expected created input view");
		pending.view.status = "pending";
		pending.view.answer_present = false;
		delete pending.view.answer_value;
		delete pending.view.answer_command_id;
		delete pending.view.answer_result_kind;
		delete pending.view.answered_at;
		const pendingHtml = renderOperationPanel(pending);
		expect(pendingHtml).toContain("Waiting for an answer.");
		expect(pendingHtml).not.toContain("command_input_page");

		const cancelled = inputDetail();
		if (cancelled.view.kind !== "input" || cancelled.view.request_state === "not_created") throw new Error("expected created input view");
		cancelled.view.status = "cancelled";
		cancelled.view.answer_present = false;
		delete cancelled.view.answer_value;
		delete cancelled.view.answer_command_id;
		delete cancelled.view.answer_result_kind;
		delete cancelled.view.answered_at;
		cancelled.view.cancelled_at = "2026-09-04T07:00:01.000Z";
		const cancelledHtml = renderOperationPanel(cancelled);
		expect(cancelledHtml).toContain("cancelled");
		expect(cancelledHtml).toContain("This input request was cancelled.");
		expect(cancelledHtml).not.toContain("command_input_page");

		const omitted = inputDetail();
		if (omitted.view.kind !== "input" || omitted.view.request_state === "not_created") throw new Error("expected created input view");
		delete omitted.view.answer_value;
		omitted.view.answer_value_omitted = true;
		omitted.view.answer_value_omitted_chars = 321;
		omitted.view.answer_value_omitted_records = 4;
		const omittedHtml = renderOperationPanel(omitted);
		expect(omittedHtml).toContain("The answer is outside this Event boundary.");
		expect(omittedHtml).toContain("Answer bounded");
		expect(omittedHtml).toContain("4 records omitted");
		expect(omittedHtml).toContain("321 characters omitted");
	});

	it("renders a pending read without inventing Operation facts", () => {
		vi.spyOn(readClient, "operation").mockImplementation(
			async () => await new Promise<never>(() => undefined),
		);

		const html = renderOperationPanel();

		expect(html).toContain("Loading details");
		expect(html).not.toContain("Normalized operation");
		expect(html).not.toContain("Current durable view");
	});

	it("isolates fixed-S cache identity and never admits live shell reads", () => {
		const fixed = currentDetail();
		fixed.view_boundary = { kind: "event_snapshot", event_seq: 23 };
		fixed.operation.view_boundary = {
			kind: "event_snapshot",
			event_seq: 23,
		};
		fixed.operation.target_ref = {
			kind: "operation",
			session_id: fixed.session_id,
			operation_id: fixed.operation.operation_id,
			snapshot_event_seq: 23,
		};
		const html = renderOperationPanel(fixed, 23);
		expect(html).toContain("Saved view");
		expect(html).not.toContain("Event snapshot 23");
		expect(qk.operation("session_page", "operation_current", 23)).not.toEqual(
			qk.operation("session_page", "operation_current"),
		);
		const activeShell = currentDetail();
		activeShell.view = {
			kind: "shell",
			tool_invocation_id: "tool_active_shell",
			tool_id: "tool:shell.exec",
			operation_status: "running",
			process_ref: "process_active_shell",
			live_stream_id: "shell:process_active_shell:output",
			process: {
				process_ref: "process_active_shell",
				origin_tool_invocation_id: "tool_active_shell",
				operation_status: "running",
				created_at: "2026-09-04T07:00:00.000Z",
				started_at: "2026-09-04T07:00:01.000Z",
				updated_at: "2026-09-04T07:00:01.000Z",
			},
		};
		const reads = vi.spyOn(readQueries, "useReadQuery");
		const shellRead = (enabled: boolean) => [
			qk.shellOutput("session_page", "operation_current"), expect.any(Function),
			expect.objectContaining({ enabled, retry: false }),
		];
		renderOperationPanel(activeShell);
		expect(reads.mock.calls).toContainEqual(shellRead(true));
		reads.mockClear();
		renderOperationPanel(fixed, 23);
		expect(reads.mock.calls).toContainEqual(shellRead(false));
		reads.mockClear();
		// A contradictory current DTO cannot make a fixed-S request subscribe live.
		renderOperationPanel(activeShell, 23);
		expect(reads.mock.calls).toContainEqual(shellRead(false));
		expect(reads.mock.calls).not.toContainEqual(shellRead(true));
	});
});

function renderOperationPanel(
	body?: OperationDetailReadDTO,
	snapshotEventSeq?: number,
	openTab?: () => void,
): string {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
	});
	const operationId =
		body?.status === "ok"
			? body.operation.operation_id
			: (body?.operation_id ?? "operation_pending");
	if (body) {
		queryClient.setQueryData(
			qk.operation(body.session_id, operationId, snapshotEventSeq),
			body,
		);
	}
	return renderToStaticMarkup(
		createElement(
			QueryClientProvider,
			{ client: queryClient },
			createElement(OperationPanel, {
				sessionId: body?.session_id ?? "session_page",
				operationId,
				snapshotEventSeq,
				openTab,
			}),
		),
	);
}

function currentDetail(): OperationDetailDTO {
	const operation = {
		view_boundary: { kind: "current_latest" },
		operation_id: "operation_current",
		operation_kind: "shell",
		operation_status: "crashed",
		outcome: "interrupted",
		title: "Normalized operation",
		summary: "Operation interrupted.",
		target_ref: {
			kind: "operation",
			session_id: "session_page",
			operation_id: "operation_current",
		},
		provenance_refs: [],
		created_at: "2026-09-04T07:00:00.000Z",
		started_at: "2026-09-04T07:00:01.000Z",
		updated_at: "2026-09-04T07:00:02.000Z",
		terminal_at: "2026-09-04T07:00:02.000Z",
	} satisfies OperationDTO;
	return {
		status: "ok",
		session_id: "session_page",
		view_boundary: { kind: "current_latest" },
		operation,
		title: operation.title,
		summary: operation.summary,
		detail_kind: "generic",
		view: {
			kind: "generic",
			operation_kind: "shell",
			operation_status: "crashed",
			outcome: "interrupted",
			message: "No specialized detail is available.",
		},
		evidence_refs: [],
		content_refs: [],
		related_refs: [],
		graph_context: { graph_snapshot_id: "graph_snapshot_page" },
		actions: [],
	};
}

function inputDetail(): OperationDetailDTO {
	const operation = {
		view_boundary: { kind: "current_latest" },
		operation_id: "input_request_page",
		operation_kind: "tool",
		operation_status: "finished",
		outcome: "success",
		title: "InputRequest",
		summary: "Input answered.",
		target_ref: {
			kind: "operation",
			session_id: "session_page",
			operation_id: "input_request_page",
		},
		provenance_refs: [],
		created_at: "2026-09-04T07:00:00.000Z",
		started_at: "2026-09-04T07:00:00.000Z",
		updated_at: "2026-09-04T07:00:01.000Z",
		terminal_at: "2026-09-04T07:00:01.000Z",
	} satisfies OperationDTO;
	return {
		status: "ok",
		session_id: "session_page",
		view_boundary: { kind: "current_latest" },
		operation,
		title: operation.title,
		summary: operation.summary,
		detail_kind: "input",
		view: {
			kind: "input",
			input_request_id: "input_request_page",
			source_kind: "input_node",
			status: "answered",
			question: "Where should this deploy?",
			answer_label: "Target",
			arguments_value: {
				prompt: "Where should this deploy?",
				answer_label: "Target",
			},
			answer_present: true,
			answer_value: { region: "cn-north", replicas: 2 },
			answer_value_max_chars: 65_536,
			answer_command_id: "command_input_page",
			answer_result_kind: "direct_result",
			created_at: "2026-09-04T07:00:00.000Z",
			answered_at: "2026-09-04T07:00:01.000Z",
		},
		evidence_refs: [],
		content_refs: [],
		related_refs: [],
		actions: [],
	};
}

function agentLifecycleDetail(state:string):OperationDetailDTO {
 const data=currentDetail();
 data.operation={...data.operation,operation_kind:"tool",tool_id:"tool:agent.spawn",operation_status:"finished",outcome:"success",terminal_at:"2026-09-04T07:00:01.010Z"};
 const ended=["completed","interrupted"].includes(state);
 data.view={kind:"agent",tool_invocation_id:"operation_current",tool_id:"tool:agent.spawn",operation_status:"finished",has_prompt:false,spawn_state:"created",child_conversation_id:"child_exact",child_turn_id:"turn_exact",child_turn_status:state,child_started_at:"2026-09-04T07:00:01.005Z",...(ended?{child_terminal_at:"2026-09-04T07:05:00.000Z"}:{})};
 return data;
}

it.each(["foreground","background"] as const)("shows initial prompt, Nimbling model, and Open conversation without embedding the transcript in %s mode", mode => {
 const detail=agentLifecycleDetail("completed");
 if(detail.view.kind!=="agent") throw Error("Agent required");
 detail.view.mode=mode;
 detail.view.has_prompt=true;
 detail.view.prompt_preview={text:"Review the latest test results.",truncated:false,omitted_chars:0,max_chars:100};
 detail.view.child_actor_kind="nimbling";
 detail.view.child_model_selection={
  status:"available",
  source:"current_configuration",
  scope:"nimbling",
  provider_id:"openai",
  model_id:"gpt-6.2-sol",
  reasoning_effort:"high",
  effort_source:"role_configuration",
 };
 if(mode==="background") detail.view.background={agent_spawn_id:"operation_current",child_actor_id:"child_actor",child_conversation_id:"child_exact",child_turn_id:"turn_exact",kind:"nimbling",title:"Task",state:"completed",started_at:"2026-09-04T07:00:01.005Z",ended_at:"2026-09-04T07:05:00.000Z",can_stop:false,origin:{operation_id:"operation_current"}};
 const html=renderOperationPanel(detail,undefined,() => {});
 expect(html).toContain('aria-label="Task prompt"');
 expect(html).toContain("Review the latest test results.");
 expect(html).toContain("gpt-6.2-sol");
 expect(html).toContain("High");
 expect(html).toContain('data-testid="agent-detail-open-conversation"');
 expect(html).toContain("Open conversation");
 expect(html).not.toContain('aria-label="Task execution"');
 expect(html).not.toContain('aria-label="Task status"');
 expect(html).not.toContain('Task started');
 expect(html.match(/data-testid="agent-detail-state"/g)).toHaveLength(1);
 expect(html.match(/Ended/g)).toHaveLength(1);
});
it("does not replace an unavailable or saved Agent conversation with a guessed transcript", () => {
 const detail=agentLifecycleDetail("completed");
 if(detail.view.kind!=="agent") throw Error("Agent required");
 const savedHtml=renderOperationPanel(detail,41,() => {});
 expect(savedHtml).toContain("Task conversation is unavailable in this saved view.");
 expect(savedHtml).not.toContain('data-testid="agent-detail-open-conversation"');
 delete detail.view.child_conversation_id;delete detail.view.child_turn_id;
 const missingHtml=renderOperationPanel(detail,undefined,() => {});
 expect(missingHtml).toContain("Task conversation is unavailable.");
 expect(missingHtml).not.toContain('data-testid="agent-detail-open-conversation"');
});
