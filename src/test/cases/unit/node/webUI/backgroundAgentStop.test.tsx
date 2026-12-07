import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { BackgroundAgentStopButton } from "../../../../../webUI/operations/backgroundAgentStopButton";
import { commandClient } from "../../../../../webUI/data/commandClient";

// The Stop button on a background Nimbling's row in the Processes group.

function render(props: { canStop: boolean; title?: string }): string {
	return renderToStaticMarkup(
		createElement(
			QueryClientProvider,
			{ client: new QueryClient() },
			createElement(BackgroundAgentStopButton, { sessionId: "session_x", agentSpawnId: "spawn_1", title: props.title ?? "Check the logs", canStop: props.canStop }),
		),
	);
}

describe("background Nimbling Stop button", () => {
	it("shows Stop on a running Nimbling the user may stop, naming it for assistive tech", () => {
		const html = render({ canStop: true });
		expect(html).toMatch(/data-testid="background-agent-stop"[^>]*>Stop</);
		expect(html).toContain('aria-label="Stop Check the logs"');
		expect(html).toContain('type="button"');
	});

	it("shows nothing for an ended Nimbling, one inside a graph node or a wait spawn (can_stop false)", () => {
		expect(render({ canStop: false })).toBe("");
	});
});

describe("command client: stop a background Nimbling", () => {
	it("posts to the spawn's own stop route with the requester and the command id", async () => {
		const calls: Array<{ url: string; body: unknown }> = [];
		const original = globalThis.fetch;
		globalThis.fetch = (async (url: string, init?: RequestInit) => {
			calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
			return new Response(JSON.stringify({ status: "completed", command_id: "cmd_1", command_type: "agent_spawn.stop" }), { status: 200, headers: { "content-type": "application/json" } });
		}) as typeof fetch;
		try {
			await commandClient.stopBackgroundAgent({ sessionId: "session x", agentSpawnId: "spawn:1", clientCommandId: "cmd_1" });
		} finally {
			globalThis.fetch = original;
		}
		expect(calls).toHaveLength(1);
		expect(calls[0]?.url).toContain("/sessions/session%20x/agent-spawns/spawn%3A1/stop");
		expect(calls[0]?.body).toMatchObject({ client_command_id: "cmd_1", payload: { requested_by: expect.any(Object) } });
	});
});
