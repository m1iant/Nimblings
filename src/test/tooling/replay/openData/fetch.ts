import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BOOKS } from "./books";

/** Only public source URLs; no product configuration, personal data, cookies or credentials. */
export async function downloadSources(directory: string, transport: (url: string, options?: RequestInit) => Promise<Response> = fetch): Promise<void> {
	mkdirSync(directory, { recursive: true });
	const proxy = process.env.HTTPS_PROXY ?? process.env.https_proxy;
	for (const [name, url] of [
		["online-retail.zip", "https://archive.ics.uci.edu/static/public/352/online+retail.zip"],
		...BOOKS.map(book => [`pg${book.id}.txt`, `https://gutenberg.pglaf.org/cache/epub/${book.id}/pg${book.id}.txt`]),
	]) {
		const response = await transport(url!, proxy ? { proxy } as RequestInit : undefined);
		if (!response.ok) throw new Error(`Download failed: ${url} (${response.status})`);
		writeFileSync(join(directory, name!), Buffer.from(await response.arrayBuffer()));
	}
}
