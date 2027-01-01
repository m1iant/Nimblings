import type { BundledLanguage, BundledTheme, TokensResult } from "shiki";
import { bundledLanguages, bundledLanguagesInfo } from "shiki/langs";
import type { CodeHighlighterPlugin, ThemeInput } from "streamdown";

export type HighlightResult = TokensResult;

const MESSAGE_CODE_THEMES = [
	"github-light",
	"github-light",
] as const satisfies [BundledTheme, BundledTheme];
const MAX_HIGHLIGHT_RESULTS = 256;
const MAX_CACHE_CHARS = 2_000_000;
const MAX_CACHE_BYTES_PER_FILE = 200 * 1024;
let cachedChars = 0;

const supportedLanguages = Object.keys(bundledLanguages) as BundledLanguage[];
const normalizedLanguageByName = new Map<string, BundledLanguage>();

for (const info of bundledLanguagesInfo) {
	const normalized = info.id as BundledLanguage;
	normalizedLanguageByName.set(normalized.toLowerCase(), normalized);
	for (const alias of info.aliases ?? []) {
		normalizedLanguageByName.set(alias.toLowerCase(), normalized);
	}
}

const resultCache = new Map<string, HighlightResult>();
const callbacksByKey = new Map<
	string,
	Set<(result: HighlightResult) => void>
>();
const languageLoadByName = new Map<BundledLanguage, Promise<void>>();

let highlighterPromise: ReturnType<typeof createMessageHighlighter> | undefined;

async function createMessageHighlighter() {
	const [{ createHighlighterCore }, { createJavaScriptRegexEngine }, { default: theme }] = await Promise.all([
		import("shiki/core"),
		import("shiki/engine/javascript"),
		import("shiki/dist/themes/github-light.mjs"),
	]);
	return createHighlighterCore({
		engine: createJavaScriptRegexEngine({ forgiving: true }),
		langs: [],
		themes: [theme],
	});
}

async function ensureLanguage(language: BundledLanguage) {
	highlighterPromise ??= createMessageHighlighter();
	const highlighter = await highlighterPromise;
	if (highlighter.getLoadedLanguages().includes(language)) return highlighter;

	let load = languageLoadByName.get(language);
	if (!load) {
		load = highlighter.loadLanguage(bundledLanguages[language]).then(() => undefined);
		languageLoadByName.set(language, load);
	}
	await load;
	return highlighter;
}

function normalizedLanguage(language: string): BundledLanguage | undefined {
	return normalizedLanguageByName.get(language.trim().toLowerCase());
}

function plainTextResult(code: string): HighlightResult {
	return {
		bg: "transparent",
		fg: "inherit",
		tokens: code.split("\n").map((line) => [
			{
				content: line,
				color: "inherit",
				bgColor: "transparent",
				htmlStyle: {},
				offset: 0,
			},
		]),
	};
}

function cacheKey(code: string, language: BundledLanguage): string {
	return `${language}\0${code}`;
}

function cacheResult(key: string, result: HighlightResult) {
	if (!resultCache.delete(key)) cachedChars += key.length;
	resultCache.set(key, result);
	while (resultCache.size > MAX_HIGHLIGHT_RESULTS || cachedChars > MAX_CACHE_CHARS) {
		const oldest = resultCache.keys().next().value;
		if (oldest === undefined) break;
		resultCache.delete(oldest);
		cachedChars -= oldest.length;
	}
}

function publishResult(key: string, code: string, result: HighlightResult) {
	if (code.length <= MAX_CACHE_BYTES_PER_FILE && new TextEncoder().encode(code).length <= MAX_CACHE_BYTES_PER_FILE) cacheResult(key, result);
	const callbacks = callbacksByKey.get(key);
	callbacksByKey.delete(key);
	for (const callback of callbacks ?? []) callback(result);
}

const pluginThemes: [ThemeInput, ThemeInput] = [...MESSAGE_CODE_THEMES];

/**
 * Streamdown's stock code plugin creates one Shiki highlighter per language.
 * A single long AI reply can contain dozens of languages, so use Shiki's
 * one shared instance and lazily load each grammar once instead.
 */
export const messageCodeHighlighter: CodeHighlighterPlugin = {
	name: "shiki",
	type: "code-highlighter",
	getSupportedLanguages: () => supportedLanguages,
	getThemes: () => pluginThemes,
	supportsLanguage: (language) => normalizedLanguage(language) !== undefined,
	highlight({ code, language }, callback) {
		const normalized = normalizedLanguage(language);
		if (!normalized) return plainTextResult(code);

		const key = cacheKey(code, normalized);
		const cached = resultCache.get(key);
		if (cached) {
			resultCache.delete(key);
			resultCache.set(key, cached);
			return cached;
		}

		const existingCallbacks = callbacksByKey.get(key);
		if (callback) {
			if (existingCallbacks) existingCallbacks.add(callback);
			else callbacksByKey.set(key, new Set([callback]));
		}
		if (existingCallbacks) return null;

		void ensureLanguage(normalized)
			.then((highlighter) =>
				highlighter.codeToTokens(code, {
					lang: normalized,
					themes: {
						light: MESSAGE_CODE_THEMES[0],
						dark: MESSAGE_CODE_THEMES[1],
					},
				}),
			)
			.then((result) => publishResult(key, code, result))
			.catch(() => publishResult(key, code, plainTextResult(code)));

		return null;
	},
};

/** Shared raw-source entrypoint for non-Markdown code surfaces. */
export function highlightMessageCode(
	code: string,
	language: string,
	callback: (result: HighlightResult) => void,
): HighlightResult | null {
	return messageCodeHighlighter.highlight(
		{ code, language: language as BundledLanguage, themes: pluginThemes },
		(result) => callback(result as HighlightResult),
	) as HighlightResult | null;
}

export function plainMessageCode(code: string): HighlightResult {
	return plainTextResult(code.replace(/\n+$/, ""));
}
