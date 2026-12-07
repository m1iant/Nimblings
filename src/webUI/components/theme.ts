import { useSyncExternalStore } from "react";

/**
 * The look of the conversation is a browser-local choice: it lives on
 * `<html data-theme>` and in localStorage, never in the database or the URL.
 * Classic is the default and what any unknown or unreadable value falls back to.
 */
export const THEMES = [
	{ id: "classic", label: "Classic", description: "The compact working layout." },
	{ id: "notebook", label: "Notebook", description: "A document-style conversation: headings in the margin, tool names beside each call." },
] as const;
export type ThemeName = (typeof THEMES)[number]["id"];
const DEFAULT_THEME: ThemeName = "classic";
export const THEME_STORAGE_KEY = "nimblings:theme";

type ThemeStorage = Pick<Storage, "getItem" | "setItem">;

export function parseTheme(value: unknown): ThemeName {
	return THEMES.some((theme) => theme.id === value) ? (value as ThemeName) : DEFAULT_THEME;
}

/** localStorage itself can throw (blocked site data, sandboxed frames). */
function browserStorage(): ThemeStorage | undefined {
	try {
		return typeof window === "undefined" ? undefined : window.localStorage;
	} catch {
		return undefined;
	}
}

export function readStoredTheme(storage: ThemeStorage | undefined = browserStorage()): ThemeName {
	try {
		return parseTheme(storage?.getItem(THEME_STORAGE_KEY));
	} catch {
		return DEFAULT_THEME;
	}
}

/** Returns false when the browser refused to keep the choice. */
export function writeStoredTheme(theme: ThemeName, storage: ThemeStorage | undefined = browserStorage()): boolean {
	if (!storage) return false;
	try {
		storage.setItem(THEME_STORAGE_KEY, theme);
		return true;
	} catch {
		return false;
	}
}

type ThemeState = { theme: ThemeName; persisted: boolean };

const DEFAULT_STATE: ThemeState = { theme: DEFAULT_THEME, persisted: true };
let state = DEFAULT_STATE;
const listeners = new Set<() => void>();

function applyTheme(theme: ThemeName, persisted: boolean): void {
	if (state.theme !== theme || state.persisted !== persisted) state = { theme, persisted };
	if (typeof document !== "undefined") document.documentElement.dataset.theme = theme;
	for (const listener of listeners) listener();
}

/** Called once before React renders, so the first paint already has the theme. */
export function restoreTheme(): ThemeName {
	applyTheme(readStoredTheme(), true);
	if (typeof window !== "undefined") {
		window.addEventListener("storage", (event) => {
			// Another tab saved a choice (so this browser keeps it after all), or
			// cleared all storage (key is null), which leaves the default.
			if (event.key === THEME_STORAGE_KEY || event.key === null) applyTheme(parseTheme(event.newValue), true);
		});
	}
	return state.theme;
}

export function setTheme(theme: ThemeName): void {
	applyTheme(theme, writeStoredTheme(theme));
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

export function themeSnapshot(): ThemeState {
	return state;
}

export function useTheme(): ThemeState {
	return useSyncExternalStore(subscribe, themeSnapshot, () => DEFAULT_STATE);
}
