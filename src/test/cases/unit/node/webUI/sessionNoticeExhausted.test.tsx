import { describe, expect, it } from "vitest";

import { agentToolCompactPresentation } from "../../../../../webUI/operations/agentToolPresentation";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import type { FlowRunPageDTO } from "../../../../../server";
import { FlowRunAttention } from "../../../../../webUI/flowRuns/flowRunPresentation";
import { NOTICE_EXHAUSTED_TEXT, exhaustedNoticeText } from "../../../../../webUI/sessions/sessionStopView";

// "sent 3 times and never read" is visible, not silent.
describe("a notice nobody read after three deliveries", () => {
	it("says so in the words the Processes page and the conversation share", () => {
		expect(NOTICE_EXHAUSTED_TEXT).toBe("This notice was delivered 3 times and never read");
		expect(exhaustedNoticeText("the end of this command")).toBe("This notice was delivered 3 times and never read (the end of this command), so nothing more will be sent.");
	});

	it("shows it on a background agent's row in the conversation", () => {
		const summary = { mode: "background", child_turn_status: "completed", result_delivered: false, result_delivery_exhausted: true } as never;
		const row = agentToolCompactPresentation({ summary, status: "completed" });
		expect(row.statusText).toContain("This notice was delivered 3 times and never read (this agent's result)");
		const plain = agentToolCompactPresentation({ summary: { mode: "background", child_turn_status: "completed", result_delivered: false } as never, status: "completed" });
		expect(plain.statusText).toContain("result not delivered yet");
	});
});

describe("a Flow whose end Captain was told of three times and never read (RV2-C)", () => {
	const flowRun = (extra: object) => ({ session_id: "s", flow_run_id: "f", graph_id: "g", graph_version_id: "v", actions: [], presentation: { input_requests: [] }, ...extra }) as unknown as FlowRunPageDTO;
	const render = (value: FlowRunPageDTO) => {
		const client = new QueryClient();
		try { return renderToStaticMarkup(<QueryClientProvider client={client}><FlowRunAttention flow={value} openTab={() => {}} /></QueryClientProvider>); } finally { client.clear(); }
	};

	it("says so on the Flow, naming what was never read", () => {
		const html = render(flowRun({ captain_notice_delivery_exhausted: true }));
		expect(html).toContain('data-testid="flow-notice-exhausted"');
		expect(html).toContain("This notice was delivered 3 times and never read (the end of this FlowRun, sent to Captain), so nothing more will be sent.");
	});

	it("says nothing for a Flow whose end was read or never told", () => {
		expect(render(flowRun({}))).not.toContain("never read");
	});
});
