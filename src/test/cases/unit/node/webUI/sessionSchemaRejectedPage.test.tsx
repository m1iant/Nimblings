import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SessionWorkspace } from "../../../../../webUI/app";
import { SessionUnopenablePage, sessionSchemaRejection } from "../../../../../webUI/sessions/unopenableSessionRow";
import { isUsableReadData } from "../../../../../webUI/data/readQuery";
import { qk } from "../../../../../webUI/data/queryKeys";

// The body AppServer answers (HTTP 409) when the Session's database is of another schema version.
const reason = "Database objects do not exactly match the Session schema. Please create a new Session.";
const rejection = { status: "error", code: "session_schema_rejected", message: reason };

const emptyStorage = { getItem: () => null, setItem: () => undefined, removeItem: () => undefined };
beforeEach(() => { vi.stubGlobal("sessionStorage", emptyStorage); vi.stubGlobal("localStorage", emptyStorage); });
afterEach(() => { vi.unstubAllGlobals(); });

function render(sessionId: string, bodies: unknown[] = [rejection]) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
	// Each body replaces the one before, as a later read does: the last one is what the page sees.
	for (const body of bodies) client.setQueryData(qk.session(sessionId), body);
	return renderToStaticMarkup(createElement(QueryClientProvider, { client },
		createElement(SessionWorkspace, {
			sessionId, sessionTitle: "old", onTeammates: () => undefined, onChooseSession: () => undefined,
			onCreateSession: () => undefined, onOpenSettings: () => undefined,
		})));
}

describe("opening a Session whose database is of another schema version", () => {
	it("shows the reason and a way to choose another Session or start a new one, and never stays on 'Loading session'", () => {
		const html = render("old_session");
		expect(html).toContain(reason);
		expect(html).toContain('data-testid="session-schema-rejected"');
		expect(html).toContain("Session history");
		expect(html).toContain("New conversation");
		expect(html).toContain('aria-label="Delete old_session"');
		expect(html).not.toContain("Loading session");
	});

	it("does not take the error body for data worth keeping as the last good read", () => {
		expect(isUsableReadData(rejection as never)).toBe(false);
		expect(isUsableReadData({ status: "ok" } as never)).toBe(true);
	});

	it("when the cache holds the 409 body (it replaced an earlier ok body before the first render), the page shows the reason; the mounted ok-then-409 transition is not covered", () => {
		const html = render("was_open", [{ status: "ok" }, rejection]);
		expect(html).toContain('data-testid="session-schema-rejected"');
		expect(html).toContain(reason);
		expect(html).not.toContain("Loading session");
	});

	it("an ordinary business error body is not taken for the schema rejection and stays usable data", () => {
		const business = { status: "error", code: "session_unavailable", message: "Something else went wrong." };
		expect(sessionSchemaRejection(business)).toBeUndefined();
		// The code alone, without a message to show, is not enough either.
		expect(sessionSchemaRejection({ status: "error", code: "session_schema_rejected" })).toBeUndefined();
		expect(sessionSchemaRejection(null)).toBeUndefined();
		expect(isUsableReadData(business as never)).toBe(true);
		expect(isUsableReadData({ status: "unavailable" } as never)).toBe(false);
		expect(isUsableReadData({ status: "projection_unavailable" } as never)).toBe(false);
		expect(render("business_error", [business])).not.toContain('data-testid="session-schema-rejected"');
	});

	it("its navigation buttons go to the Session list and to a new conversation", () => {
		const calls: string[] = [];
		const page = SessionUnopenablePage({ sessionId: "old_session", reason, onChooseSession: () => calls.push("choose"), onCreateSession: () => calls.push("create") });
		const buttons: Array<{ label: string; onClick: () => void }> = [];
		const walk = (node: unknown): void => {
			if (Array.isArray(node)) { node.forEach(walk); return; }
			if (!node || typeof node !== "object") return;
			const element = node as { type?: unknown; props?: { onClick?: () => void; children?: unknown } };
			if (element.type === "button" && element.props?.onClick) buttons.push({ label: String(element.props.children), onClick: element.props.onClick });
			walk(element.props?.children);
		};
		walk(page);
		expect(buttons.map((button) => button.label)).toEqual(["Session history", "New conversation"]);
		for (const button of buttons) button.onClick();
		expect(calls).toEqual(["choose", "create"]);
	});
});
