import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { FlowRunPageDTO } from "../../../../../server";
import { FlowRunControls } from "../../../../../webUI/flowRuns/flowRunControls";

function flowRun(status = "running", action = "flow_run.pause"): FlowRunPageDTO {
	return {
		session_id: "session_pause", flow_run_id: "flow_pause", flow_status: status,
		actions: action ? [{ action_id: action, label: action === "flow_run.pause" ? "Pause" : "Continue", kind: "command",
			target_ref: { kind: "flow_run", session_id: "session_pause", flow_run_id: "flow_pause" } }] : [],
	} as FlowRunPageDTO;
}

function render(value: FlowRunPageDTO, theme = "classic", inline = false) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
	try {
		return renderToStaticMarkup(<QueryClientProvider client={client}><div data-theme={theme}>
			<FlowRunControls flow={value} inline={inline} navigationAction={<button type="button">Open Graph</button>} />
		</div></QueryClientProvider>);
	} finally { client.clear(); }
}

describe("shared Graph and Flow Pause controls", () => {
	it.each(["classic", "notebook"])("keeps inline Pause and Continue out of a card in %s", theme => {
		for (const value of [flowRun(), flowRun("paused", "flow_run.resume")]) {
			const html = render(value, theme, true);
			expect(html).toContain('class="flow-controls-inline"');
			expect(html).not.toContain('class="command-card flow-controls-card"');
			expect(html).toContain(value.flow_status === "paused" ? "Continue</button>" : "Pause</button>");
		}
	});
	it.each(["classic", "notebook"])("renders the enabled Pause action with its icon in %s", theme => {
		const html = render(flowRun(), theme);
		expect(html).toMatch(/<button[^>]*>[\s\S]*?class="[^"]*lucide-pause[^"]*"[\s\S]*?Pause<\/button>/);
		expect(html.indexOf("Open Graph")).toBeLessThan(html.lastIndexOf("Pause"));
		expect(html).not.toContain("Continue</button>");
	});
	it.each(["pausing", "paused", "succeeded", "failed", "cancelled", "interrupted"])("does not invent Pause when %s has no action", status => {
		expect(render(flowRun(status, ""))).not.toContain("lucide-pause");
	});
	it.each(["disabled", "foreign_session", "foreign_flow", "navigation"])("does not offer a %s Pause action", invalid => {
		const value = flowRun();
		const action = value.actions[0]!;
		if (invalid === "disabled") action.disabled = true;
		if (invalid === "navigation") action.kind = "navigate";
		if (action.target_ref?.kind === "flow_run") {
			if (invalid === "foreign_session") action.target_ref.session_id = "another_session";
			if (invalid === "foreign_flow") action.target_ref.flow_run_id = "another_flow";
		}
		expect(render(value)).not.toContain("lucide-pause");
	});
	it("keeps Continue in the same action row for the paused run", () => {
		const html = render(flowRun("paused", "flow_run.resume"));
		expect(html).toContain("Continue</button>");
		expect(html).not.toContain("lucide-pause");
		expect(html.indexOf("Open Graph")).toBeLessThan(html.indexOf("Continue</button>"));
	});
});
