import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { ConversationItemToolDTO } from "../../../../../server";
import { commandClient } from "../../../../../webUI/data/commandClient";
import { MoveToBackgroundButton } from "../../../../../webUI/operations/moveToBackgroundButton";

// The one button on a running foreground call's row ("Move to background").

type Background = NonNullable<ConversationItemToolDTO["background"]> | undefined;

function render(background: Background): string {
	return renderToStaticMarkup(
		createElement(QueryClientProvider, { client: new QueryClient() },
			createElement(MoveToBackgroundButton, { sessionId: "session_x", operationId: "tool_1", background })),
	);
}

describe("Move to background button", () => {
	it("shows one English button on a call the user may move now, naming the action for assistive tech", () => {
		const html = render({ can_move: true });
		expect(html).toMatch(/data-testid="move-to-background"[^>]*>Move to background</);
		expect(html).toContain('type="button"');
		expect(html).toContain('aria-label="Move this call to the background"');
		expect(html).not.toContain("Stop");
	});

	it("shows nothing when the row has no background facts (a Teammate's row, a node's row, a background call, another tool)", () => {
		expect(render(undefined)).toBe("");
	});

	it("shows nothing for a call that cannot be moved now", () => {
		expect(render({ can_move: false })).toBe("");
	});

	it("shows a small marker, and no button, for a call that was moved", () => {
		const html = render({ can_move: false, moved_at: "2030-01-01T00:00:00.000Z" });
		expect(html).toContain('data-moved-to-background="true"');
		expect(html).toContain("Moved to background");
		expect(html).not.toContain('data-testid="move-to-background"');
		// The marker only states what happened; it does not promise the call is still running.
		expect(html).toContain('title="The user moved this call to the background"');
		expect(html).not.toMatch(/keeps running|still running/);
	});
});

describe("command client: move a call to the background", () => {
	it("posts to the call's own move-to-background route with the requester and the command id", async () => {
		const calls: Array<{ url: string; body: unknown }> = [];
		const original = globalThis.fetch;
		globalThis.fetch = (async (url: string, init?: RequestInit) => {
			calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
			return new Response(JSON.stringify({ status: "completed", command_id: "cmd_1", command_type: "tool_call.move_to_background" }), { status: 200, headers: { "content-type": "application/json" } });
		}) as typeof fetch;
		try {
			await commandClient.moveToolCallToBackground({ sessionId: "session x", operationId: "tool:1", clientCommandId: "cmd_1" });
		} finally {
			globalThis.fetch = original;
		}
		expect(calls).toHaveLength(1);
		expect(calls[0]?.url).toContain("/sessions/session%20x/operations/tool%3A1/move-to-background");
		expect(calls[0]?.body).toMatchObject({ client_command_id: "cmd_1", payload: { requested_by: expect.any(Object) } });
	});

	it("says a call that was handed back by the host's handback time was handed back, not moved by the user", () => {
		const html = render({ can_move: false, moved_at: "2030-01-01T00:00:00.000Z", moved_by: "handback" });
		expect(html).toContain('data-moved-to-background="true"');
		expect(html).toContain("Handed back to background");
		expect(html).toContain('title="This call was handed back to the background after the time it asked for"');
		expect(html).not.toContain("Moved to background");
		expect(html).not.toContain('data-testid="move-to-background"');
		// The user's marker is unchanged when the fact says the user did it.
		expect(render({ can_move: false, moved_at: "2030-01-01T00:00:00.000Z", moved_by: "user" })).toContain("Moved to background");
	});
});
