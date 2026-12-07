import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, resolve } from "node:path";

import type { Page } from "@playwright/test";
import type { Plugin } from "vite";

import { rejectSourceCounterCoverage } from "../../tooling/coverage/nativeCoveragePolicy";

export function e2eCoverageVitePlugins(ignoredRootDir = process.cwd()): Plugin[] {
	if (coverageDirectory()) {
		rejectSourceCounterCoverage("Browser source-transform plugin");
	}
	return [];
}

export async function e2eCoverageViteServerOptions(): Promise<
	| { port: 0 }
	| {
			port: number;
			strictPort: true;
	  }
> {
	if (!coverageDirectory()) return { port: 0 };
	const port = await new Promise<number>((resolvePromise, reject) => {
		const reservation = createServer();
		reservation.once("error", reject);
		reservation.listen(0, "127.0.0.1", () => {
			const address = reservation.address();
			if (!address || typeof address === "string") {
				reservation.close();
				reject(
					new Error("Dynamic Vite port reservation returned no TCP port."),
				);
				return;
			}
			reservation.close((error) => {
				if (error) reject(error);
				else resolvePromise(address.port);
			});
		});
	});
	return { port, strictPort: true };
}

export async function captureE2eBrowserCoverage(ignoredPage: Page): Promise<void> {
	if (coverageDirectory()) {
		rejectSourceCounterCoverage("Browser injected-counter collection");
	}
}

export async function writeE2eProcessCoverage(): Promise<void> {
	if (coverageDirectory()) {
		rejectSourceCounterCoverage("Bun product injected-counter collection");
	}
}

export async function appendE2eRuntimeEvidence(
	value: Record<string, unknown>,
): Promise<void> {
	const directory = coverageDirectory();
	if (!directory) return;
	const path = resolve(directory, "runtime-evidence.jsonl");
	await mkdir(dirname(path), { recursive: true });
	let existing = "";
	try {
		existing = await readFile(path, "utf8");
	} catch {
		// The first event creates the evidence ledger.
	}
	await writeFile(path, `${existing}${JSON.stringify(value)}\n`, "utf8");
}

function coverageDirectory(): string | null {
	const configured = process.env.NIMBLINGS_E2E_COVERAGE_DIRECTORY?.trim();
	return configured ? resolve(configured) : null;
}
