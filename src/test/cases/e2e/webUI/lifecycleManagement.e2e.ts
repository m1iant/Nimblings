import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { expect } from "@playwright/test";
import { ensureWorkspaceStoragePaths } from "../../../../config";
import { writeCredentialsFileAtomic } from "../../../../config/credentialsStore";
import { startNimblingsWorkspaceServer, type StartedNimblingsWorkspaceServer } from "../../../../server";
import { startNimblingsManageServer } from "../../../../server/http/manageServer";
import { openSessionDbSync } from "../../../../storage";
import { publishArtifactRecordInTx } from "../../../../storage/operations/executionArtifactFactOwner";
import { CAPTAIN_GRAPH_CREATE_TOOL_ID } from "../../../../turnLoop";
import { createGraphFixtureBuilder } from "../../../support/builders/graph/builder";
import { graphSourceArgs } from "../../../support/builders/graphSource";
import { testTime } from "../../../support/common/testTime";
import { test } from "../../../support/e2e/browserTest";
import { FakeProviderAdapter } from "../../../support/fakes/modelProviderFake";
import { questionnaireArgs } from "../../../support/fixtures/questionnaire.support";

const WEB_DIST_DIR = resolve(process.cwd(), "dist/web");

function attachPageErrorCollector(page: import("@playwright/test").Page) {
	const errors: string[] = [];
	page.on("pageerror", error => errors.push(`pageerror: ${error.message}`));
	page.on("console", msg => {
		const text = msg.text();
		if (msg.type() === "error" && !text.includes("ResizeObserver")) errors.push(`console.error: ${text}`);
	});
	return errors;
}

test.describe("Lifecycle management E2E", () => {
	let prevNimblingsHome: string | undefined;
	let tempHome = "";

	test.beforeEach(() => {
		prevNimblingsHome = process.env.NIMBLINGS_HOME;
		tempHome = mkdtempSync(join(tmpdir(), "nimblings-lifecycle-e2e-home-"));
		process.env.NIMBLINGS_HOME = tempHome;
	});

	test.afterEach(() => {
		if (prevNimblingsHome === undefined) delete process.env.NIMBLINGS_HOME;
		else process.env.NIMBLINGS_HOME = prevNimblingsHome;
		if (tempHome) rmSync(tempHome, { recursive: true, force: true });
	});

	test("Session permanent delete (openable + unopenable old schema) and Workspace Storage warning + cleanup", async ({ page }) => {
		test.setTimeout(testTime(60_000));
		const errors = attachPageErrorCollector(page);
		const workspace = mkdtempSync(join(tmpdir(), "nimblings-lifecycle-ws-"));
		let host: StartedNimblingsWorkspaceServer | undefined;
		try {
			// Seed an openable session with an >20d old artifact
			const { db, session } = openSessionDbSync({ project_root: workspace, session_id: "session_old_artifact" });
			const published = db.transaction(tx => publishArtifactRecordInTx(tx, {
				artifact_kind: "user_input_file",
				mime: "text/plain",
				bytes: Buffer.from("stale-attachment-payload-bytes"),
				storage_preference: "file",
			}));
			const row = db.sqlite.prepare("SELECT storage_path FROM artifacts WHERE artifact_id = ?").get(published.artifact_id) as { storage_path: string };
			const artifactFile = row.storage_path;
			db.close();
			const oldTime = new Date(Date.now() - 25 * 24 * 60 * 60 * 1000);
			utimesSync(artifactFile, oldTime, oldTime);

			// Seed an unopenable legacy-schema session DB
			const paths = ensureWorkspaceStoragePaths(workspace);
			mkdirSync(paths.sessionsDir, { recursive: true });
			const legacyDbPath = join(paths.sessionsDir, "session_legacy_old.sqlite");
			const legacyDb = new Database(legacyDbPath);
			legacyDb.exec("CREATE TABLE legacy_only (id INTEGER PRIMARY KEY); PRAGMA user_version = 1;");
			legacyDb.close();

			const adapter = new FakeProviderAdapter({ id: "fake-lifecycle", scripts: [] });
			host = await startNimblingsWorkspaceServer({
				workspaceRoot: workspace,
				globalConfigPath: join(tempHome, "config.json"),
				skillUserHome: join(tempHome, "home"),
				host: "127.0.0.1",
				port: 0,
				liveProviderCalls: false,
				modelAdapters: [adapter],
				model: { provider_id: adapter.id, model_id: "deterministic" },
				webDistDir: WEB_DIST_DIR,
			});

			await page.goto(host.url);

			// #5: Proactive >20d storage warning banner appears on workspace start page
			await expect(page.getByText("Some files are older than 20 days.")).toBeVisible();
			await page.getByRole("button", { name: /Review.*clean|Manage storage|Storage/i }).first().click();

			// Delete the old artifact inside Storage Manager modal
			const storageDialog = page.getByRole("dialog");
			await expect(storageDialog).toBeVisible();
			await expect(storageDialog).toContainText("session_old_artifact");
			page.once("dialog", d => d.accept());
			await storageDialog.getByRole("button", { name: /^Delete$/i }).first().click();
			await expect.poll(() => existsSync(artifactFile)).toBe(false);
			await storageDialog.getByRole("button", { name: /Close/i }).click();
			await expect(page.getByText("Some files are older than 20 days.")).toHaveCount(0);

			// #1: Delete the unopenable legacy-schema session directly from history
			await expect(page.getByText("Session session_legacy_old")).toBeVisible();
			await expect(page.getByText("Cannot open")).toBeVisible();
			await page.getByRole("button", { name: "Delete Session session_legacy_old" }).click();
			await page.getByRole("dialog", { name: "Permanently delete this session?" }).getByRole("button", { name: "Delete permanently" }).click();
			await expect.poll(() => existsSync(legacyDbPath)).toBe(false);
			await expect(page.getByText("Session session_legacy_old")).toHaveCount(0);

			// #1: Delete the openable session directly from history
			await expect(page.getByText("Session session_old_artifact")).toBeVisible();
			await page.getByRole("button", { name: "Delete Session session_old_artifact" }).click();
			await page.getByRole("dialog", { name: "Permanently delete this session?" }).getByRole("button", { name: "Delete permanently" }).click();
			await expect.poll(() => existsSync(session.db_path)).toBe(false);
			await expect(page.getByText("Session session_old_artifact")).toHaveCount(0);

			expect(errors).toEqual([]);
		} finally {
			await host?.close();
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	test("Questionnaire Skip button, Sidebar unified Archived group, Settings Local OAuth toggle & Skills Refresh", async ({ page }) => {
		test.setTimeout(testTime(90_000));
		const errors = attachPageErrorCollector(page);
		const workspace = mkdtempSync(join(tmpdir(), "nimblings-lifecycle-chat-ws-"));
		let host: StartedNimblingsWorkspaceServer | undefined;
		try {
			const graphName = "Skip and Archive Graph";
			const graph = createGraphFixtureBuilder()
				.start("start_1")
				.aiNode("ask_1", { label: "Ask user", context_mode: "fresh", initial_prompt: "Ask which option to pick." })
				.end("end_1")
				.edge("e1", "start_1", "ask_1")
				.edge("e2", "ask_1", "end_1")
				.build();

			const adapter = new FakeProviderAdapter({
				id: "fake-skip-archive",
				scripts: [
					{
						script_id: "after_skip",
						match: { contains_text: "User skipped this questionnaire" },
						events: [
							{ kind: "text_delta", text: "Understood, proceeding with recommended defaults." },
							{
								kind: "tool_call_completed",
								tool_call: {
									tool_call_id: "finish_after_skip",
									tool_id: "tool:ai_node.complete",
									arguments_json: { text: "Understood, proceeding with recommended defaults." },
								},
							},
						],
					},
					{
						script_id: "ask_question",
						match: { provenance: { graph_node_id: "ask_1" } },
						events: [{
							kind: "tool_call_completed",
							tool_call: {
								tool_call_id: "q_1",
								tool_id: "tool:user.input_request",
								arguments_json: questionnaireArgs("Which deployment strategy?", "Strategy"),
							},
						}],
					},
					{
						script_id: "graph_ready",
						match: { contains_text: graphName },
						events: [{ kind: "text_delta", text: "Graph created and ready." }],
					},
					{
						script_id: "create_graph",
						match: { contains_text: "Create skip graph" },
						events: [{
							kind: "tool_call_completed",
							tool_call: {
								tool_call_id: "create_1",
								tool_id: CAPTAIN_GRAPH_CREATE_TOOL_ID,
								arguments_json: graphSourceArgs({
									name: graphName,
									execution_profile: { rerun: "safe", recovery: "resume", reason: "E2E test graph" },
									draft_graph: graph,
								}),
							},
						}],
					},
				],
			});

			host = await startNimblingsWorkspaceServer({
				workspaceRoot: workspace,
				globalConfigPath: join(tempHome, "config.json"),
				skillUserHome: join(tempHome, "home"),
				host: "127.0.0.1",
				port: 0,
				liveProviderCalls: false,
				modelAdapters: [adapter],
				model: { provider_id: adapter.id, model_id: "deterministic" },
				graphGeneratorModel: { provider_id: adapter.id, model_id: "deterministic" },
				webDistDir: WEB_DIST_DIR,
			});

			await page.goto(host.url);
			await page.getByRole("button", { name: "New conversation" }).first().click();

			// Create Graph via Captain
			await page.getByPlaceholder("Ask Captain anything, or describe a Graph you want").fill("Create skip graph");
			await page.getByRole("button", { name: "Send", exact: true }).click();
			await expect(page.getByText("Graph created and ready.", { exact: true })).toBeVisible();

			// Run the Graph and trigger the questionnaire
			const graphRow = page.locator('.tree-title[data-tree-kind="graph"]', { hasText: graphName });
			await expect(graphRow).toBeVisible();
			await graphRow.click();
			await page.getByRole("button", { name: "Run", exact: true }).click();

			const flowRow = page.locator('.tree-title[data-tree-kind="flow"]').first();
			await expect(flowRow).toBeVisible();
			await flowRow.click();

			// Open AINode conversation & verify #13c Skip button works with zero selections
			await page.getByRole("region", { name: "AINodes needing attention" })
				.getByRole("button", { name: "Open conversation", exact: true }).click();
			const skipBtn = page.getByTestId("questionnaire-skip-button");
			await expect(skipBtn).toBeVisible();
			await expect(skipBtn).toBeEnabled();
			await skipBtn.click();

			// Verify AI received the explicit skip message and completed cleanly
			await expect(page.getByText("Understood, proceeding with recommended defaults.")).toBeVisible();

			// Wait for FlowRun to reach succeeded so Graph becomes archivable
			await expect.poll(async () => {
				const sessionId = new URL(page.url()).searchParams.get("session");
				const flowRunId = (await flowRow.getAttribute("data-tree-item-id"))?.slice("flow-run:".length);
				if (!sessionId || !flowRunId) return "";
				const res = await page.request.get(`${host!.url}/sessions/${sessionId}/flow-runs/${flowRunId}`);
				return (await res.json()).flow_status;
			}, { timeout: testTime(20_000) }).toBe("succeeded");

			// #9/#10a: Archive the Graph into unified sidebar Archived group, then Restore it
			const archiveGraphBtn = page.getByRole("button", { name: `Archive ${graphName}` });
			await expect(archiveGraphBtn).toBeVisible();
			await archiveGraphBtn.click();

			const archivedBtn = page.getByRole("button", { name: "Archived" });
			await expect(archivedBtn).toBeVisible();
			await archivedBtn.click();
			const restoreGraphBtn = page.getByRole("button", { name: `Restore ${graphName}` });
			await expect(restoreGraphBtn).toBeVisible();
			await restoreGraphBtn.click();
			await expect(page.getByRole("button", { name: `Archive ${graphName}` })).toBeVisible();

			// #2 & #13b: Open Settings -> verify Local OAuth toggles & Refresh Skills button
			await page.getByRole("button", { name: "Settings" }).first().click();
			await page.getByRole("button", { name: "Providers & Proxies" }).click();
			await expect(page.getByText(/Disabling a login stops Nimblings from using it/i)).toBeVisible();
			await page.getByRole("button", { name: /Skills/i }).first().click();
			const refreshSkillsBtn = page.getByRole("button", { name: "Refresh Skills" });
			await expect(refreshSkillsBtn).toBeVisible();
			await refreshSkillsBtn.click();
			await expect(page.getByText(/Skill catalog refreshed/i)).toBeVisible();

			expect(errors).toEqual([]);
		} finally {
			await host?.close();
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	test("Dedicated nimblings manage loopback page manages missing workspaces and orphan credentials with no chat UI", async ({ page }) => {
		test.setTimeout(testTime(60_000));
		const errors = attachPageErrorCollector(page);
		const liveWorkspace = mkdtempSync(join(tmpdir(), "nimblings-manage-live-"));
		const deletedWorkspace = mkdtempSync(join(tmpdir(), "nimblings-manage-gone-"));
		let manageServer: Awaited<ReturnType<typeof startNimblingsManageServer>> | undefined;
		try {
			const live = ensureWorkspaceStoragePaths(liveWorkspace);
			const { db: liveDb } = openSessionDbSync({ project_root: liveWorkspace, session_id: "live_session_1" });
			liveDb.close();
			const gone = ensureWorkspaceStoragePaths(deletedWorkspace);
			const { db } = openSessionDbSync({ project_root: deletedWorkspace, session_id: "gone_session_1" });
			db.close();
			// Delete the original project directory so it becomes a "Missing directory" workspace
			rmSync(deletedWorkspace, { recursive: true, force: true });

			const orphanWsId = "ws_deadbeef12345678";
			const credsPath = join(tempHome, "credentials.json");
			writeCredentialsFileAtomic(credsPath, {
				version: 1,
				workspaces: {
					[gone.workspaceId]: { providers: { openai: "fixture-gone" } },
					[orphanWsId]: { providers: { anthropic: "fixture-orphan" } },
				},
			});

			manageServer = await startNimblingsManageServer({
				nimblingsHome: tempHome,
				staticWebDir: WEB_DIST_DIR,
			});

			await page.goto(manageServer.url);
			await expect(page.getByRole("heading", { name: "Nimblings Data Management" })).toBeVisible();
			// Confirm NO chat UI exists on manage page
			await expect(page.getByPlaceholder("Ask Captain anything, or describe a Graph you want")).toHaveCount(0);

			// Filter to Missing Projects -> verify deletedWorkspace appears and liveWorkspace is filtered out
			await page.getByRole("button", { name: "Missing Projects" }).click();
			await expect(page.getByText(deletedWorkspace)).toBeVisible();
			await expect(page.getByText("Missing directory")).toBeVisible();
			await expect(page.getByText(liveWorkspace)).toHaveCount(0);

			// Delete the missing workspace AND its saved credentials
			await page.getByRole("button", { name: "Delete Workspace Data" }).click();
			const dialog = page.getByRole("dialog");
			await expect(dialog).toBeVisible();
			await dialog.getByLabel(/Also remove saved credentials/i).check();
			await dialog.getByRole("button", { name: "Delete Workspace Data" }).click();

			await expect(page.getByText("Workspace data removed.")).toBeVisible();
			expect(existsSync(gone.workspaceDir)).toBe(false);

			// Switch to Has Credentials -> remove orphan credentials
			await page.getByRole("button", { name: "Has Credentials" }).click();
			await expect(page.getByText(orphanWsId)).toBeVisible();
			page.once("dialog", d => d.accept());
			await page.getByRole("button", { name: "Remove Credentials" }).click();
			await expect(page.getByText("Credentials removed.")).toBeVisible();

			const credsAfter = JSON.parse(readFileSync(credsPath, "utf8"));
			expect(credsAfter.workspaces?.[gone.workspaceId]).toBeUndefined();
			expect(credsAfter.workspaces?.[orphanWsId]).toBeUndefined();

			// Clean dead temp dirs action works cleanly
			await page.getByRole("button", { name: "Clean Dead Temp Dirs" }).click();
			await expect(page.getByRole("status")).toContainText(/Removed \d+ temp director(?:y|ies)/i);

			expect(errors).toEqual([]);
			expect(existsSync(live.workspaceDir)).toBe(true);
		} finally {
			await manageServer?.close();
			rmSync(liveWorkspace, { recursive: true, force: true });
			rmSync(deletedWorkspace, { recursive: true, force: true });
		}
	});
});
