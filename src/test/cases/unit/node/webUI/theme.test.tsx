import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppearanceSettings } from "../../../../../webUI/settings/pageSettings";
import {
	parseTheme,
	readStoredTheme,
	restoreTheme,
	setTheme,
	THEME_STORAGE_KEY,
	themeSnapshot,
	writeStoredTheme,
} from "../../../../../webUI/components/theme";

function memoryStorage(initial: Record<string, string> = {}) {
	const values = new Map(Object.entries(initial));
	return {
		getItem: (key: string) => values.get(key) ?? null,
		setItem: (key: string, value: string) => void values.set(key, value),
		values,
	};
}

const throwing = {
	getItem: () => { throw new Error("SecurityError"); },
	setItem: () => { throw new Error("QuotaExceededError"); },
};

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("theme storage", () => {
	it("reads only known themes and falls back to Classic", () => {
		expect(parseTheme("notebook")).toBe("notebook");
		expect(parseTheme("classic")).toBe("classic");
		for (const value of [null, undefined, "", "Notebook", "dark", 1]) expect(parseTheme(value)).toBe("classic");
		expect(readStoredTheme(memoryStorage({ [THEME_STORAGE_KEY]: "notebook" }))).toBe("notebook");
		expect(readStoredTheme(memoryStorage({ [THEME_STORAGE_KEY]: "retro" }))).toBe("classic");
		expect(readStoredTheme(memoryStorage())).toBe("classic");
		expect(readStoredTheme(throwing)).toBe("classic");
		expect(readStoredTheme(undefined)).toBe("classic");
	});

	it("reports when the browser refuses to keep the choice", () => {
		const storage = memoryStorage();
		expect(writeStoredTheme("notebook", storage)).toBe(true);
		expect(storage.values.get(THEME_STORAGE_KEY)).toBe("notebook");
		expect(writeStoredTheme("notebook", throwing)).toBe(false);
		expect(writeStoredTheme("notebook", undefined)).toBe(false);
	});

	it("restores before render, applies on selection and follows other tabs", () => {
		const storage = memoryStorage({ [THEME_STORAGE_KEY]: "notebook" });
		const listeners: Array<(event: { key: string | null; newValue: string | null }) => void> = [];
		const root = { dataset: {} as Record<string, string> };
		vi.stubGlobal("document", { documentElement: root });
		vi.stubGlobal("window", {
			localStorage: storage,
			addEventListener: (type: string, listener: (typeof listeners)[number]) => {
				if (type === "storage") listeners.push(listener);
			},
		});
		expect(restoreTheme()).toBe("notebook");
		expect(root.dataset.theme).toBe("notebook");

		setTheme("classic");
		expect(root.dataset.theme).toBe("classic");
		expect(storage.values.get(THEME_STORAGE_KEY)).toBe("classic");

		for (const listener of listeners) listener({ key: THEME_STORAGE_KEY, newValue: "notebook" });
		expect(root.dataset.theme).toBe("notebook");
		for (const listener of listeners) listener({ key: "other", newValue: "classic" });
		expect(root.dataset.theme).toBe("notebook");
		for (const listener of listeners) listener({ key: null, newValue: null });
		expect(root.dataset.theme).toBe("classic");
	});

	it("still applies the theme when localStorage is unavailable", () => {
		const root = { dataset: {} as Record<string, string> };
		vi.stubGlobal("document", { documentElement: root });
		vi.stubGlobal("window", {
			get localStorage(): Storage { throw new Error("SecurityError"); },
			addEventListener: () => undefined,
		});
		expect(restoreTheme()).toBe("classic");
		setTheme("notebook");
		expect(root.dataset.theme).toBe("notebook");
	});

	it("shows the choice as saved once another tab stores it", () => {
		const root = { dataset: {} as Record<string, string> };
		const listeners: Array<(event: { key: string | null; newValue: string | null }) => void> = [];
		vi.stubGlobal("document", { documentElement: root });
		vi.stubGlobal("window", {
			localStorage: throwing,
			addEventListener: (type: string, listener: (typeof listeners)[number]) => {
				if (type === "storage") listeners.push(listener);
			},
		});
		restoreTheme();
		setTheme("notebook");
		expect(themeSnapshot()).toEqual({ theme: "notebook", persisted: false });
		const before = themeSnapshot();
		for (const listener of listeners) listener({ key: THEME_STORAGE_KEY, newValue: "notebook" });
		expect(themeSnapshot()).toEqual({ theme: "notebook", persisted: true });
		// A new snapshot object, so subscribed components re-render.
		expect(themeSnapshot()).not.toBe(before);
		expect(root.dataset.theme).toBe("notebook");
	});
});

describe("Settings → Appearance", () => {
	it("offers both themes as an immediate browser-local choice", () => {
		vi.stubGlobal("document", { documentElement: { dataset: {} } });
		vi.stubGlobal("window", { localStorage: memoryStorage(), addEventListener: () => undefined });
		setTheme("classic");
		const html = renderToStaticMarkup(createElement(AppearanceSettings));
		expect(html).toContain("Theme");
		expect(html).toContain('value="classic"');
		expect(html).toContain('value="notebook"');
		expect(html).toContain("Classic");
		expect(html).toContain("Notebook");
		expect(html).toContain("not part of Save or Apply");
		expect(html).toContain("Saved in this browser");
		// Server rendering has no browser storage; the default is Classic.
		expect(html).toMatch(/checked="" value="classic"/);
	});
});
