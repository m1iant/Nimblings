import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { SettingsReadDTO } from "../../../../../server/settings/settingsContracts";
import {
	SettingsRuntimeStatus,
	settingsStatus,
} from "../../../../../webUI/settings/settingsStatus";

const runtime: NonNullable<SettingsReadDTO["runtime"]> = {
	state: "pending",
	active_revisions: { global: "old", project: "project" },
	apply_supported: true,
};
const saved: SettingsReadDTO = {
	status: "ok",
	scopes: {
		global: { path: "/global/config.json", exists: true, revision: "global" },
		project: {
			path: "/project/config.json",
			exists: true,
			revision: "project",
		},
	},
	fields: [],
	restart_required: true,
	runtime: {
		state: "pending",
		active_revisions: { global: "old", project: "project" },
		apply_supported: true,
	},
};

describe("Settings saved versus active state", () => {
	it("never describes a successful save as applied while runtime revisions are pending", () => {
		const input = { data: saved, dirty: 0, saving: false, applying: false };
		expect(settingsStatus(input).label).toBe("Global settings · saved, not applied yet — Apply to use them in this project");
		expect(
			renderToStaticMarkup(createElement(SettingsRuntimeStatus, input)),
		).toContain("Apply to use them in this project");
		expect(
			settingsStatus({
				...input,
				data: { ...saved, runtime: { ...runtime, state: "applying" } },
			}).state,
		).toBe("applying");
		expect(
			settingsStatus({
				...input,
				data: {
					...saved,
					restart_required: false,
					runtime: { ...runtime, state: "applied" },
				},
			}).state,
		).toBe("applied");
	});
	it("shows unsaved work across scopes and preserves pending status after failed apply", () => {
		const input = { data: saved, dirty: 2, saving: false, applying: false };
		expect(settingsStatus(input).label).toBe("Global settings · 2 unsaved changes");
		expect(settingsStatus({ ...input, applying: true }).state).toBe("applying");
		expect(settingsStatus({ ...input, dirty: 0 }).state).toBe("pending");
		expect(settingsStatus({ ...input, data: undefined, dirty: 0 }).state).toBe(
			"loading",
		);
	});
});

it("names Project scope and preserves the restart instruction", () => {
 const input = {data: saved, dirty: 1, saving: false, applying: false, scope: "project" as const};
 expect(settingsStatus(input).label).toBe("Project settings · 1 unsaved change");
 expect(settingsStatus({...input, dirty: 0, data: {...saved, runtime: {...runtime, apply_supported: false}}}).label).toContain("Restart this host to activate saved settings.");
});
