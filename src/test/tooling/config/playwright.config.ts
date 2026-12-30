import { resolve } from "node:path";

import { defineConfig } from "@playwright/test";

import "../../support/common/isolatedNimblingsHome";
import { testTime } from "../../support/common/testTime";

const projectRoot = process.cwd();
const runId =
	process.env.NIMBLINGS_TEST_RUN_ID?.trim() ||
	`local-${new Date().toISOString().replaceAll(/[:.]/g, "-")}-${process.pid}`;
const evidenceDir =
	process.env.NIMBLINGS_TEST_OUTPUT_DIR?.trim() ||
	`artifacts/test-runs/${runId}`;
const viewport = (() => {
	const configured = process.env.NIMBLINGS_TEST_VIEWPORT?.trim();
	if (!configured) return { width: 1200, height: 800 };
	const match = /^(\d+)x(\d+)$/u.exec(configured);
	if (!match) {
		throw new Error(
			"NIMBLINGS_TEST_VIEWPORT must use the exact <width>x<height> form.",
		);
	}
	const width = Number(match[1]);
	const height = Number(match[2]);
	if (width < 320 || height < 320) {
		throw new Error("NIMBLINGS_TEST_VIEWPORT dimensions must each be at least 320.");
	}
	return { width, height };
})();

// A headed Chromium window comes to the front on macOS and takes the keyboard
// from whoever is working, so e2e runs without a window unless asked. The
// "chromium" channel runs the full browser in its new headless mode, not the
// separate headless shell. NIMBLINGS_E2E_HEADED=1 shows a window, placed off-screen.
const headed = process.env.NIMBLINGS_E2E_HEADED === "1";

export default defineConfig({
	outputDir: resolve(projectRoot, evidenceDir, "playwright-traces"),
	testDir: resolve(projectRoot, "src/test/cases/e2e/webUI"),
	testMatch: ["**/*.e2e.ts"],
	// NIMBLINGS_TEST_TIME_SCALE multiplies these limits on a busy machine. See docs/dev/testing.md.
	timeout: testTime(30000),
	expect: { timeout: testTime(5_000) },
	use: {
		headless: !headed,
		channel: "chromium",
		// Keep failed-test DOM snapshots and sources; passing tests skip final ZIP packaging.
		// This reduces exposure to observed trace stalls; their root cause remains unconfirmed.
		// Omit screencast frames so trace packaging does not consume the page test timeout.
		trace: { mode: "retain-on-failure", screenshots: false, snapshots: true, sources: true },
		viewport,
		...(headed ? { launchOptions: { args: ["--window-position=-32000,-32000"] } } : {}),
	},
});
