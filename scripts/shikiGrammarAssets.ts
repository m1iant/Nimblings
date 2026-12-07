import { stat } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import type { Plugin } from "vite";

const shikiGrammarModule = /[/\\]node_modules[/\\]@shikijs[/\\]langs[/\\]dist[/\\]([^/\\]+)\.mjs$/;
const grammarAssetThresholdBytes = 400_000;

/** Shiki's grammar modules contain data. Load large grammars as same-origin JSON. */
export function shikiGrammarAssets(): Plugin {
	return {
		name: "nimblings:shiki-grammar-assets",
		apply: "build",
		enforce: "pre",
		async load(id) {
			const language = shikiGrammarModule.exec(id)?.[1];
			if (!language || (await stat(id)).size < grammarAssetThresholdBytes) return;
			// Shiki's export includes any grammars this language embeds.
			const { default: grammars } = await import(pathToFileURL(id).href);
			const ref = this.emitFile({
				type: "asset",
				name: `${language}.grammar.json`,
				source: JSON.stringify([...new Set(grammars)]),
			});
			return `
				const response = await fetch(import.meta.ROLLUP_FILE_URL_${ref});
				if (!response.ok) throw new Error("Could not load the syntax grammar");
				export default (await response.json()).map(grammar => Object.freeze(grammar));
			`;
		},
	};
}
