import { ensureWorkspaceStoragePaths } from "../../../../../config";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanSessionTitle, sessionTitleRequest } from "../../../../../server/sessions/sessionTitle";
import { startNimblingsWorkspaceServer, type StartedNimblingsWorkspaceServer } from "../../../../../server/bootstrap/start";
import { type AdapterStreamInput, type ModelStreamEvent } from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { testTime } from "../../../../support/common/testTime";
import { createDraftSessionAdmission } from "../../../../../storage";

const trashFailure = vi.hoisted(() => ({ fail: false, attempted: [] as string[] }));
vi.mock("node:child_process", async original => {
	const childProcess = await original<typeof import("node:child_process")>();
	return { ...childProcess, execFileSync: (...args: Parameters<typeof childProcess.execFileSync>) => {
		if (args[0] === "/usr/bin/trash" && Array.isArray(args[1])) {
			const candidate = args[1].find(path => path.includes("/.draft-admission/"));
			if (candidate) {
				trashFailure.attempted.push(candidate);
				if (trashFailure.fail) throw new Error("Injected candidate trash failure (exit 5)");
			}
		}
		return childProcess.execFileSync(...args);
	} };
});

const roots: string[] = [];
const hosts: StartedNimblingsWorkspaceServer[] = [];
afterEach(async () => {
	trashFailure.fail = false;
	for (const host of hosts.splice(0)) await host.close();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	trashFailure.attempted = [];
	vi.restoreAllMocks();
});

/** Answers the naming request with `title` (after `wait`), every Captain request like the plain fake. */
class TitleAdapter extends FakeProviderAdapter {
	titleRequests: AdapterStreamInput["request"][] = [];
	captainRequests = 0;
	wait?: Promise<void>;
	constructor(private readonly title: string) { super(); }
	override async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		if (!input.request.input[0]?.text.startsWith("You name conversations")) {
			this.captainRequests++;
			yield* super.stream(input);
			return;
		}
		this.titleRequests.push(input.request);
		await this.wait;
		yield { kind: "text_delta", text: this.title };
		yield { kind: "completed", response: { status: "completed", assistant_text: this.title, stop_reason: "stop" } };
	}
}

async function start(adapter: TitleAdapter, options: { generateSessionTitles?: boolean } = {}) {
	const root = mkdtempSync(join(tmpdir(), "nimblings-session-title-"));
	roots.push(root);
	const workspaceRoot = join(root, "workspace");
	const globalDir = join(root, "global");
	mkdirSync(workspaceRoot);
	mkdirSync(globalDir, { recursive: true });
	writeFileSync(join(globalDir, "config.json"), "{}");
	const host = await startNimblingsWorkspaceServer({
		workspaceRoot, globalConfigPath: join(globalDir, "config.json"), skillUserHome: join(root, "home"), port: 0,
		liveProviderCalls: false, modelAdapters: [adapter], model: { provider_id: adapter.id, model_id: "offline" },
		sessionId: "draft", ...options,
	});
	hosts.push(host);
	return host;
}
async function request(host: StartedNimblingsWorkspaceServer, path: string, body?: unknown) {
	const response = await fetch(`${host.url}${path}`, {
		method: body === undefined ? "GET" : "POST",
		headers: body === undefined ? undefined : { "content-type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
		signal: AbortSignal.timeout(4000),
	});
	return { status: response.status, body: await response.json() };
}
const send = (text: string, client = "first") => ({
	client_command_id: client,
	payload: { conversation_id: "conversation_captain", message_text: text, requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
});
const title = async (host: StartedNimblingsWorkspaceServer) => ((await request(host, "/sessions")).body.sessions as { title: string }[])[0]?.title;
const captainSettled = (host: StartedNimblingsWorkspaceServer) => expect.poll(() =>
	host.getSessionDb("draft")?.sqlite.prepare("SELECT status FROM turns LIMIT 1").get()).toMatchObject({ status: "completed" });

describe("Session title from the first input", { timeout: testTime(30000) }, () => {
	it("completes the first Captain Turn despite candidate trash failure and cleans its residue on reopen", async () => {
		const adapter = new TitleAdapter("Unused");
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		const host = await start(adapter);
		trashFailure.fail = true;
		expect((await request(host, "/sessions/draft/captain-turns", send("Keep the accepted input"))).status).toBe(200);
		await captainSettled(host);
		const db = host.getSessionDb("draft")!;
		const candidateDirectory = join(ensureWorkspaceStoragePaths(db.session.project_root).sessionsDir, ".draft-admission", "draft");
		expect(existsSync(join(candidateDirectory, "accepted.sqlite"))).toBe(true);
		expect(trashFailure.attempted[0]).toMatch(/\/draft-[a-f0-9-]{36}$/);
		expect(errors.mock.calls.some(call => call.map(String).join(" ").includes("Injected candidate trash failure"))).toBe(true);
		expect((await request(host, "/sessions/draft/captain-turns", send("Keep the accepted input"))).status).toBe(200);
		expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM turns").get()).toEqual({ count: 1 });
		await host.close();
		hosts.splice(hosts.indexOf(host), 1);
		trashFailure.fail = false;
		const recovered = createDraftSessionAdmission({ project_root: db.session.project_root });
		try {
			expect(recovered.submit({ session_id: "draft", request: {
				command_type: "captain.send_message", conversation_id: "conversation_captain", client_command_id: "first", input: { text: "Keep the accepted input" },
			}, content: { parts: [{ type: "text", text: "Keep the accepted input" }] } }).result.kind).toBe("idempotent");
			expect(existsSync(candidateDirectory)).toBe(false);
		} finally { recovered.dispose(); }
		const root = roots[0]!;
		const reopened = await startNimblingsWorkspaceServer({
			workspaceRoot: join(root, "workspace"), globalConfigPath: join(root, "global", "config.json"), skillUserHome: join(root, "home"), port: 0,
			liveProviderCalls: false, modelAdapters: [adapter], model: { provider_id: adapter.id, model_id: "offline" }, sessionId: "draft",
		});
		hosts.push(reopened);
		expect((await request(reopened, "/sessions/draft/captain-turns", send("Keep the accepted input"))).status).toBe(200);
		await captainSettled(reopened);
		expect(existsSync(candidateDirectory)).toBe(false);
		expect(reopened.getSessionDb("draft")!.sqlite.prepare("SELECT COUNT(*) AS count FROM turns").get()).toEqual({ count: 1 });
		expect(adapter.captainRequests).toBe(1);
	});

	it("reads a model reply as a short title", () => {
		expect(cleanSessionTitle("Title: \"Floyd–Warshall CLI\".\nextra")).toBe("Floyd–Warshall CLI");
		expect(cleanSessionTitle("  “A sample project guide”. ")).toBe("A sample project guide");
		expect(cleanSessionTitle("\n\n")).toBeUndefined();
		expect(cleanSessionTitle(undefined)).toBeUndefined();
		expect(Array.from(cleanSessionTitle("x".repeat(90))!)).toHaveLength(60);
	});

	it("asks with only the first input, no tools, no Turn and low effort", () => {
		const request = sessionTitleRequest({ model: { provider_id: "openai", model_id: "gpt" }, sessionId: "s", firstInput: "Plan a sample project" });
		expect(request.input.map((item) => item.role_hint)).toEqual(["developer", "user"]);
		expect(request.input[1]?.text).toBe("Plan a sample project");
		expect(request.tools).toBeUndefined();
		expect(request.tool_choice).toBe("none");
		expect(request.inference?.reasoning_effort).toBe("low");
		expect(request.provenance).toEqual({ session_id: "s" });
	});

	it("replaces the initial title beside the Captain Turn, outside Captain history", async () => {
		const adapter = new TitleAdapter("Tiny project setup");
		const host = await start(adapter, { generateSessionTitles: true });
		expect((await request(host, "/sessions/draft/captain-turns", send("Build a tiny project, then explain it"))).status).toBe(200);
		await expect.poll(() => title(host)).toBe("Tiny project setup");
		await captainSettled(host);
		expect(adapter.titleRequests).toHaveLength(1);
		expect(adapter.titleRequests[0]?.input[1]?.text).toBe("Build a tiny project, then explain it");
		expect(adapter.titleRequests[0]?.provenance.turn_id).toBeUndefined();
		const items = host.getSessionDb("draft")!.sqlite.prepare("SELECT COUNT(*) AS n FROM conversation_items WHERE text_body LIKE '%Tiny project setup%'").get() as { n: number };
		expect(items.n).toBe(0);
		// Later input never asks again.
		expect((await request(host, "/sessions/draft/captain-turns", send("And add tests", "second"))).status).toBe(200);
		await expect.poll(() => adapter.captainRequests).toBeGreaterThanOrEqual(2);
		expect(adapter.titleRequests).toHaveLength(1);
	});

	it("never replaces a rename made while the title request runs", async () => {
		const adapter = new TitleAdapter("Generated name");
		let release!: () => void;
		adapter.wait = new Promise((resolve) => { release = resolve; });
		const host = await start(adapter, { generateSessionTitles: true });
		expect((await request(host, "/sessions/draft/captain-turns", send("Build a tiny project"))).status).toBe(200);
		await expect.poll(() => adapter.titleRequests.length).toBe(1);
		expect(await title(host)).toBe("Build a tiny project");
		expect((await request(host, "/sessions/draft/rename", { title: "Mine" })).status).toBe(200);
		release();
		await captainSettled(host);
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(await title(host)).toBe("Mine");
	});

	it("stays off with scripted adapters unless asked", async () => {
		const adapter = new TitleAdapter("Unused");
		const host = await start(adapter);
		expect((await request(host, "/sessions/draft/captain-turns", send("Build a tiny project"))).status).toBe(200);
		await captainSettled(host);
		expect(adapter.titleRequests).toHaveLength(0);
		expect(await title(host)).toBe("Build a tiny project");
	});
});
