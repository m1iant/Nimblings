import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { describe, expect, it } from "vitest";

import { UnopenableSessionRow } from "../../../../../webUI/sessions/unopenableSessionRow";

describe("a Session whose database cannot be opened", () => {
	it("is one grey row with the reason, and allows only permanent deletion", () => {
		const html = renderToStaticMarkup(createElement(UnopenableSessionRow, {
			session: {
				session_id: "old", title: "Session old", session_status: "open", updated_at: "2026-11-01T00:00:00.000Z",
				conversation_count: 0, flow_run_count: 0, active_flow_run_count: 0, interrupted_flow_run_count: 0,
				reopen_report_open_item_count: null,
				unopenable_reason: "Database objects do not exactly match the Session schema. Please create a new Session.",
			},
		}));
		expect(html).toContain('data-testid="session-unopenable"');
		expect(html).toContain("Database objects do not exactly match the Session schema. Please create a new Session.");
		expect(html).toContain("Cannot open");
		expect(html).toContain('aria-disabled="true"');
		expect(html).toContain('aria-label="Delete Session old"');
		expect(html.match(/<button/g)).toHaveLength(1);
	});
});
