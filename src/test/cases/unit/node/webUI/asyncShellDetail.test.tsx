import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import type {
	OperationDetailDTO,
	ShellProcessRuntimeDTO,
} from "../../../../../server";
import * as shellOutput from "../../../../../webUI/operations/useShellConsoleOutput";
import { OperationPanel } from "../../../../../webUI/operations/pageOperation";
import {
	agentStatusText,
	processMarkerStatus,
	processName,
	endConfirmationText,
	processStatusText,
} from "../../../../../webUI/operations/processPresentation";
import { qk } from "../../../../../webUI/data/queryKeys";

/**
 * Fixture rendering only (design 4.3): it proves each state draws from the detail's `runtime` block.
 * It is not evidence that Stop works against a real process.
 */
describe("a stopped background Agent whose background command is not confirmed ended (FA1)", () => {
	it("says so next to who stopped it, and says nothing extra when nothing is left", () => {
		const stopped = { state: "cancelled", stopped_by: { kind: "user" as const, label: "User" } };
		expect(agentStatusText(stopped)).toBe("Stopped by User");
		expect(agentStatusText({ ...stopped, unsettled_process_refs: ["process_a"] })).toBe("Stopped by User \u00b7 1 background command not confirmed ended");
		expect(agentStatusText({ ...stopped, unsettled_process_refs: ["process_a", "process_b"] })).toBe("Stopped by User \u00b7 2 background commands not confirmed ended");
	});
});

describe("a background Agent or command stopped by a named Agent (ASYNC-WORKFLOW-20261107 batch 4 item 2)", () => {
	it("names the Teammate or Captain that stopped it", () => {
		expect(agentStatusText({ state: "cancelled", stopped_by: { kind: "teammate", label: "Teammate Tester" } })).toBe("Stopped by Teammate Tester");
		expect(agentStatusText({ state: "cancelled", stopped_by: { kind: "captain", label: "Captain" } })).toBe("Stopped by Captain");
		const html = render(detail({
			state: "stopped", end_reason: "flow_ended", runtime_owner: "released", can_stop: false, stops_with: "session",
			stopped_by: { kind: "teammate", label: "Teammate Tester", reason: "shell_stop_tool", at: "2030-01-01T00:10:00.000Z" },
		}, { ended: true }));
		expect(html).toContain('data-testid="process-stopped-by"');
		expect(html).toContain("Stopped by Teammate Tester");
	});
});

describe("a process stopped by a named Agent's tool (review F12-C4)", () => {
	it("does not say it was stopped from the page, in the status text or on the detail page", () => {
		expect(processStatusText({ state: "stopped", end_reason: "agent_stop" })).toBe("Stopped by an agent");
		const html = render(detail({
			state: "stopped", end_reason: "agent_stop", runtime_owner: "released", can_stop: false, stops_with: "session",
			stopped_by: { kind: "captain", label: "Captain", reason: "shell_stop_tool" },
		}, { ended: true }));
		expect(html).toContain("Stopped by Captain");
		expect(html).not.toContain("Stopped from the page");
	});
});

describe("process page from the launching call's detail (ASYNC-WORKFLOW-20261107 S5)", () => {
	it("offers Stop for a running process and says what stops it", () => {
		const html = render(detail({ state: "running", runtime_owner: "held", can_stop: true, stops_with: "flow" }));
		expect(html).toContain("Running");
		expect(html).toContain('data-testid="process-stop"');
		expect(html).toMatch(/data-testid="process-stop"[^>]*>Stop</);
		expect(html).toContain("The node that started it may be waiting on it.");
		expect(html).toContain("Stops when its FlowRun ends.");
		expect(html).not.toContain("operation_current");
	});

	it("shows Stopping… and disables the button until the host lets go", () => {
		const html = render(detail({ state: "stopping", runtime_owner: "held", can_stop: true, stops_with: "session" }, { ended: true }));
		expect(html).toContain("Stopping…");
		expect(html).toMatch(/<button[^>]*disabled=""[^>]*data-testid="process-stop"|<button[^>]*data-testid="process-stop"[^>]*disabled=""/);
		expect(html).not.toContain("Retry stop");
	});

	it("keeps Stop failed and Retry stop from the stored detail, not from page memory", () => {
		const html = render(detail({
			state: "stop_failed", runtime_owner: "held", can_stop: true, stops_with: "session",
			stop_attempt: { status: "kill_failed", at: "2026-09-04T07:00:03.000Z" },
		}, { ended: true }));
		expect(html).toContain("Stop failed");
		expect(html).toContain("The process is still held by the host. Try Stop again.");
  expect(html.match(/Stop failed/g)).toHaveLength(1);
		expect(html).toMatch(/data-testid="process-stop"[^>]*>Retry stop</);
		expect(html).toContain('role="alert"');
	});

	it("says nothing can be confirmed after a host restart, and offers no Stop", () => {
		const html = render(detail({ state: "unknown", end_reason: "host_restart", runtime_owner: "unknown", can_stop: false, stops_with: "session" }, { ended: true }));
		expect(html).toContain("This process may still be running after restart.");
		expect(html).toContain("does not keep the Teammate busy");
		expect(html).toContain("Confirmation is optional");
		expect(html).not.toContain('data-testid="process-stop"');
		expect(html).toContain("Outcome unknown after reopen");
	});

	it("shows the ending of a finished process and Captain's notification", () => {
		const html = render(detail(
			{ state: "exited", end_reason: "exited", runtime_owner: "released", can_stop: false, stops_with: "session" },
			{ ended: true, exitCode: 3 },
		));
		expect(html).toContain("Exited 3");
		expect(html.match(/Exited 3/g)).toHaveLength(1);
		expect(html).not.toContain("Exit code 3");
		expect(html).toContain("Notification: automatic");
		// It has ended: the notification is past, not promised (B11).
		expect(html).toContain("Captain was notified when it ended");
		expect(html).not.toContain("will be notified");
		expect(html).not.toContain('data-testid="process-stop"');
		expect(html).not.toContain("Open launching call");
		expect(html).toContain("Background");
	});

	it("shows the process's own start and end, not the launching call's", () => {
		const running = detail({ state: "running", runtime_owner: "held", can_stop: true, stops_with: "session" });
		if (running.view.kind !== "shell" || !running.view.process) throw new Error("shell view expected");
		// The launching call ended at 07:00:02; the process is still running since 07:00:01.
		const html = render(running);
		expect(html).toContain('Started <time dateTime="2026-09-04T07:00:01.000Z">');
		expect(html).not.toContain("Ended <time");
		const ended = detail({ state: "exited", end_reason: "exited", runtime_owner: "released", can_stop: false, stops_with: "session" }, { ended: true, exitCode: 0 });
		if (ended.view.kind !== "shell" || !ended.view.process) throw new Error("shell view expected");
		ended.view.process.terminal_at = "2026-09-04T07:05:10.000Z";
		expect(render(ended)).toContain('Ended <time dateTime="2026-09-04T07:05:10.000Z">');
	});

	it("tells a command that never became a background process", () => {
		const plain = detail({ state: "running", runtime_owner: "held", can_stop: true, stops_with: "session" });
		if (plain.view.kind !== "shell") throw new Error("expected shell view");
		delete plain.view.process;
		expect(render(plain)).toContain("Command");
		expect(render(plain)).not.toContain('data-testid="process-stop"');
	});
});

describe("process page: who stopped it, and settling what cannot be confirmed (ASYNC-WORKFLOW-20261107 batch 2b step 6)", () => {
	it("says who stopped it and when, and the reason of a confirmation", () => {
		const html = render(detail({
			state: "stopped", end_reason: "user_confirmed_ended", runtime_owner: "unknown", can_stop: false, stops_with: "session",
			stopped_by: { kind: "user", label: "User", reason: "user_confirmed_ended", at: "2030-01-01T00:10:00.000Z" },
		}, { ended: true }));
		expect(html).toContain('data-testid="process-stopped-by"');
		expect(html).toContain("Stopped by User");
		expect(html).toContain('<time dateTime="2030-01-01T00:10:00.000Z">');
		expect(html).toContain("Confirmed ended by user");
		expect(html).not.toContain('data-testid="process-confirm-ended"');
	});

	it("says the end record is pending and still offers Stop (which only writes the record)", () => {
		const html = render(detail({ state: "stopped", end_reason: "page_stop", runtime_owner: "released", can_stop: true, stops_with: "session", end_record_pending: true }, { ended: true }));
		expect(html).toContain('data-testid="process-end-record-pending"');
		expect(html).toContain('data-testid="process-stop"');
		expect(html).not.toContain("Retry stop");
	});

	it("shows a dash when an ended-by-stop process carries no stopper (older data), and nothing for a natural exit", () => {
		const stopped = render(detail({ state: "stopped", end_reason: "flow_ended", runtime_owner: "released", can_stop: false, stops_with: "flow" }, { ended: true }));
		expect(stopped).toContain("Stopped by \u2014");
		const exited = render(detail({ state: "exited", end_reason: "exited", runtime_owner: "released", can_stop: false, stops_with: "session" }, { ended: true, exitCode: 0 }));
		expect(exited).not.toContain('data-testid="process-stopped-by"');
	});

	it("offers Confirm ended for an unknown or stop_failed process, with a plain statement that nothing is signalled", () => {
		const unknown = render(detail({ state: "unknown", end_reason: "host_restart", runtime_owner: "unknown", can_stop: false, stops_with: "session", can_confirm_ended: true }, { ended: true }));
		expect(unknown).toMatch(/data-testid="process-confirm-ended"[^>]*>Confirm it has ended</);
		expect(unknown).toContain("It sends no signal and stops nothing");
		expect(unknown).toContain("it only records that the process has ended, so it is no longer shown as possibly still running.");
		expect(unknown).not.toContain("waiting on it");
		const failed = render(detail({ state: "stop_failed", runtime_owner: "held", can_stop: true, stops_with: "session", can_confirm_ended: true, stop_attempt: { status: "kill_failed", at: "2030-01-01T00:00:03.000Z" } }, { ended: true }));
		expect(failed).toContain('data-testid="process-confirm-ended"');
		expect(failed).toContain('data-testid="process-stop"');
		const running = render(detail({ state: "running", runtime_owner: "held", can_stop: true, stops_with: "session" }));
		expect(running).not.toContain('data-testid="process-confirm-ended"');
	});
});

describe("process wording and marker", () => {
	it("names a process by the first 40 characters of its command, cut at a space", () => {
		expect(processName("python3 -m http.server 8000 --bind 127.0.0.1 --directory docs")).toBe("python3 -m http.server 8000 --bind…");
		expect(processName("  npm\n  run   dev ")).toBe("npm run dev");
		expect(processName("x".repeat(60))).toBe(`${"x".repeat(40)}…`);
	});

	it("maps every state to the shared marker vocabulary", () => {
		expect(processMarkerStatus({ state: "starting" })).toBe("running");
		expect(processMarkerStatus({ state: "stopping" })).toBe("running");
		expect(processMarkerStatus({ state: "stop_failed" })).toBe("failed");
		expect(processMarkerStatus({ state: "exited", exit_code: 0 })).toBe("completed");
		expect(processMarkerStatus({ state: "exited", exit_code: 2 })).toBe("failed");
		expect(processMarkerStatus({ state: "exited", signal: "SIGKILL" })).toBe("failed");
		for (const state of ["stopped", "lost", "unknown"] as const) {
			expect(processMarkerStatus({ state })).toBe("cancelled");
		}
	});

	it("says the end notice was sent three times and never read, only when that is so (PG, decision 2)", () => {
		const base = { state: "exited", end_reason: "exited", runtime_owner: "released", can_stop: false, stops_with: "session" } as const;
		const exhausted = render(detail({ ...base, notice_delivery_exhausted: true }, { ended: true, exitCode: 0 }));
		expect(exhausted).toContain('data-testid="process-notice-exhausted"');
		expect(exhausted).toContain("This notice was delivered 3 times and never read (the end of this command), so nothing more will be sent.");
		expect(render(detail(base, { ended: true, exitCode: 0 }))).not.toContain("process-notice-exhausted");
	});

	it("says what confirmed that the process ended (RV2-C)", () => {
		expect(processStatusText({ state: "stopped", end_reason: "lost", end_confirmation: "upgrade_import" as never })).toBe("Lost (process disappeared)");
		expect(endConfirmationText("stop_succeeded")).toBe("Stop confirmed by the host");
		expect(endConfirmationText("user_confirmed_ended")).toBe("Confirmed ended by user");
		const base = { state: "stopped", end_reason: "lost", runtime_owner: "released", can_stop: false, stops_with: "session" } as const;
		const stopped = render(detail({ ...base, end_reason: "page_stop", end_confirmation: "stop_succeeded", stopped_by: { kind: "user", label: "User" } }, { ended: true }));
		expect(stopped).toContain("Stop confirmed by the host");
		expect(stopped).toContain("Stopped by User");
		const person = render(detail({ ...base, end_reason: "user_confirmed_ended", end_confirmation: "user_confirmed_ended" }, { ended: true }));
		expect(person).toContain("Confirmed ended by user");
		expect(render(detail({ ...base, end_reason: "page_stop" }, { ended: true }))).not.toContain("process-end-confirmation");
	});

	it("words a Stop the host confirmed like a Stop in the list's status text", () => {
		expect(processStatusText({ state: "stopped", end_reason: "page_stop", end_confirmation: "stop_succeeded" })).toBe("Stopped from the page");
	});

	it("words every end reason", () => {
		expect(processStatusText({ state: "stopped", end_reason: "page_stop" })).toBe("Stopped from the page");
		// P12: a process Kill stopped is "Stopped by Kill", never "Unknown".
		expect(processStatusText({ state: "stopped", end_reason: "session_killed" })).toBe("Stopped by Kill");
		expect(processMarkerStatus({ state: "stopped", end_reason: "session_killed" })).toBe("cancelled");
		expect(processStatusText({ state: "stopped", end_reason: "flow_ended" })).toBe("Stopped when FlowRun ended");
		expect(processStatusText({ state: "stopped", end_reason: "session_closed" })).toBe("Stopped when session closed");
		expect(processStatusText({ state: "stopped", end_reason: "turn_interrupted" })).toBe("Stopped when its turn was interrupted");
		expect(processStatusText({ state: "stopped", end_reason: "recovery" })).toBe("Stopped by recovery");
		expect(processStatusText({ state: "lost", end_reason: "lost" })).toBe("Lost (process disappeared)");
		expect(processStatusText({ state: "stopped", end_reason: "user_confirmed_ended" })).toBe("Confirmed ended by user");
		expect(processStatusText({ state: "exited", end_reason: "exited", signal: "SIGTERM" })).toBe("Exited by SIGTERM");
	});
});

it("keeps saved background Shell details read-only even if the saved runtime offered controls", () => {
	const body = detail({ state: "running", runtime_owner: "held", can_stop: true, can_confirm_ended: true, stops_with: "session" });
	const html = render(body, 41);
	expect(html).toContain("Background");
	expect(html).toContain("Saved view");
	expect(html).not.toContain('data-testid="process-stop"');
	expect(html).not.toContain('data-testid="process-confirm-ended"');
	expect(html).not.toContain("Running for");
});

function render(body: OperationDetailDTO, snapshotEventSeq?: number): string {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
	});
	queryClient.setQueryData(qk.operation("session_page", "tool_launch", snapshotEventSeq), body);
	return renderToStaticMarkup(
		createElement(
			QueryClientProvider,
			{ client: queryClient },
			createElement(OperationPanel, { sessionId: "session_page", operationId: "tool_launch", snapshotEventSeq }),
		),
	);
}

function detail(
	runtime: ShellProcessRuntimeDTO,
	options: { ended?: boolean; exitCode?: number } = {},
): OperationDetailDTO {
	const ended = options.ended === true;
	return {
		status: "ok",
		session_id: "session_page",
		view_boundary: { kind: "current_latest" },
		operation: {
			view_boundary: { kind: "current_latest" },
			operation_id: "tool_launch",
			operation_kind: "tool",
			operation_status: "finished",
			outcome: "success",
			title: "Shell command",
			summary: "Started async shell process.",
			target_ref: { kind: "operation", session_id: "session_page", operation_id: "tool_launch" },
			provenance_refs: [],
			created_at: "2026-09-04T07:00:00.000Z",
			started_at: "2026-09-04T07:00:01.000Z",
			updated_at: "2026-09-04T07:00:02.000Z",
			terminal_at: "2026-09-04T07:00:02.000Z",
		},
		title: "Shell command",
		summary: "Started async shell process.",
		detail_kind: "shell",
		view: {
			kind: "shell",
			tool_invocation_id: "tool_launch",
			tool_id: "tool:shell.exec",
			operation_status: "finished",
			outcome: "success",
			command: "python3 -m http.server 8000",
			process_ref: "process_tool_launch",
			process: {
				process_ref: "process_tool_launch",
				origin_tool_invocation_id: "tool_launch",
				operation_status: ended ? "finished" : "running",
				command: "python3 -m http.server 8000",
				...(options.exitCode !== undefined
					? { terminal: { kind: "exit" as const, exit_code: options.exitCode, timed_out: false as const } }
					: {}),
				created_at: "2026-09-04T07:00:00.000Z",
				started_at: "2026-09-04T07:00:01.000Z",
				updated_at: "2026-09-04T07:00:02.000Z",
				...(ended ? { terminal_at: "2026-09-04T07:00:02.000Z" } : {}),
				runtime,
			},
		},
		evidence_refs: [],
		content_refs: [],
		related_refs: [],
		graph_context: { graph_snapshot_id: "graph_snapshot_page" },
		actions: [],
	};
}


describe("process facts show an exit once", () => {
 it("keeps Exited 0 without repeating Exit code 0", () => {
  const html = render(detail({ state: "exited", end_reason: "exited", runtime_owner: "released", can_stop: false, stops_with: "session" }, { ended: true, exitCode: 0 }));
  const facts = html.match(/data-testid="process-facts"[^>]*>([\s\S]*?)<\/p>/)?.[1];
  expect(html.match(/Exited 0/g)).toHaveLength(1);
  expect(facts).not.toContain("Exited 0");
  expect(facts).not.toContain("Exit code 0");
 });
 it("keeps exit details alongside a special stop reason", () => {
  const html = render(detail({ state: "stopped", end_reason: "agent_stop", runtime_owner: "released", can_stop: false, stops_with: "session" }, { ended: true, exitCode: 143 }));
  const facts = html.match(/data-testid="process-facts"[^>]*>([\s\S]*?)<\/p>/)?.[1];
  expect(facts).toContain("Exit code 143");
  expect(html.match(/Stopped by an agent/g)).toHaveLength(1);
  expect(facts).not.toContain("Stopped by an agent");
 });
});


describe("running Shell elapsed units",()=>{
 it("uses days and hours for a long-running process",()=>{
  const started=Date.parse("2026-09-04T07:00:01.000Z");const clock=vi.spyOn(Date,"now").mockReturnValue(started+15_000_353_000);
  try{const html=render(detail({state:"running",runtime_owner:"held",can_stop:true,stops_with:"session"}));expect(html).toContain("Running for 173d 14h");expect(html).not.toContain("15000353s");}finally{clock.mockRestore();}
 });
});

it("uses one OperationPanel frame and one console subscription for either Shell mode", () => {
 const background = detail({state:"running",runtime_owner:"held",can_stop:true,stops_with:"session"});
 const foreground = structuredClone(background);
 if(foreground.view.kind !== "shell") throw Error("Shell required");
 delete foreground.view.process;
 const console = vi.spyOn(shellOutput,"useShellConsoleOutput");
 try {
  for(const data of [foreground,background]) {
   const html=render(data);
   expect(html).toContain('data-detail-reachable-from="flowrun-or-conversation"');
   expect(html).toContain('<h2>Shell command</h2>');
   expect(html.match(/class="tool-detail-stack shell-detail"/g)).toHaveLength(1);
  }
  expect(console).toHaveBeenCalledTimes(2);
 } finally { console.mockRestore(); }
});

it("shows an exit once and never calls a restart-unknown process ended", () => {
 const exited=render(detail({state:"exited",end_reason:"exited",runtime_owner:"released",can_stop:false,stops_with:"session"},{ended:true,exitCode:0}));
 expect(exited.match(/Exited 0/g)).toHaveLength(1);
 expect(exited).toContain('class="tool-duration">1.0s</span>');
 const unknown=render(detail({state:"unknown",end_reason:"host_restart",runtime_owner:"unknown",can_stop:false,stops_with:"session"},{ended:true}));
 const facts=unknown.match(/data-testid="process-facts"[^>]*>([\s\S]*?)<\/p>/)?.[1] ?? "";
 expect(facts).not.toContain("Ended");
 expect(facts).not.toContain("Outcome unknown");
 expect(unknown.match(/Outcome unknown/g)).toHaveLength(1);
});
