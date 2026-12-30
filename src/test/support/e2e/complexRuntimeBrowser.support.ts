import { ensureWorkspaceStoragePaths } from "../../../config";
import { testTime } from "../common/testTime";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Browser, Page } from "@playwright/test";
import { openReadonlySqliteDatabase } from "../../../storage/sqlite/connection";
import { waitUntil } from "../common/wait";

export type HostIdentity = {
	pid: number;
	generation: number;
	workspace: string;
	sessionId?: string;
	product_url: string;
	web_url: string;
	preview_url: string | null;
};

export class ComplexRuntimeBrowserHarness {
	root = "";
	identity?: HostIdentity;
	private child?: ChildProcess;
	private stopped?: Promise<{
		code: number | null;
		signal: NodeJS.Signals | null;
	}>;
	private generations: HostIdentity[] = [];
	private mode: "visual" | "restart" = "visual";
	async start(mode: "visual" | "restart") {
		this.mode = mode;
		const configured = process.env.NIMBLINGS_COMPLEX_BROWSER_ROOT;
		if (configured) {
			assert(
				resolve(configured).startsWith(
					"/tmp/nimblings-complex-browser-20260929-",
				),
			);
			await mkdir(configured, { recursive: true });
			this.root = await mkdtemp(join(configured, `${mode}-`));
		} else
			this.root = await mkdtemp(
				`/tmp/nimblings-complex-browser-20260929-${mode}-`,
			);
		console.info(`COMPLEX_BROWSER_EVIDENCE ${this.root}`);
		return this.startHost(1);
	}
	async startHost(generation: number, sessionId?: string) {
		const script = resolve(
			"src/test/support/e2e/complexProductHost.support.ts",
		);
		const child = spawn(
			Bun.which("bun") ?? "bun",
			[
				script,
				this.root,
				this.mode,
				String(generation),
				...(sessionId ? [sessionId] : []),
			],
			{
				cwd: process.cwd(),
				env: { ...process.env },
				stdio: ["ignore", "pipe", "pipe", "ipc"],
			},
		);
		this.child = child;
		this.stopped = new Promise((done) =>
			child.once("exit", (code, signal) => done({ code, signal })),
		);
		let output = "";
		child.stdout?.on("data", (data) => {
			output += String(data);
		});
		child.stderr?.on("data", (data) => {
			output += String(data);
		});
		child.once(
			"exit",
			() => void writeFile(join(this.root, `host-${generation}.log`), output),
		);
		const ready = join(this.root, `host-${generation}-ready.json`);
		await this.waitFor(
			() => {
				if (child.exitCode !== null || child.signalCode !== null)
					throw new Error(`Host exited before ready: ${output}`);
				return existsSync(ready);
			},
			"real product host ready",
			45_000,
		);
		this.identity = JSON.parse(readFileSync(ready, "utf8")) as HostIdentity;
		assert.equal(this.identity.pid, child.pid);
		this.generations.push(this.identity);
		return this.identity;
	}
	async stopHost(crash = false) {
		const child = this.child;
		if (!child || !this.stopped) return;
		const stopped = this.stopped;
		if (child.exitCode === null && child.signalCode === null) {
			if (crash) child.kill("SIGKILL");
			else child.send({ kind: "close-owned-host" });
		}
		const timeout = setTimeout(() => {
			if (child.exitCode === null && child.signalCode === null)
				child.kill("SIGKILL");
		}, testTime(15_000));
		let exit: Awaited<typeof stopped>;
		try {
			exit = await stopped;
		} finally {
			clearTimeout(timeout);
		}
		await this.record(`process-${this.identity?.generation}-exit`, {
			pid: child.pid,
			expected_crash: crash,
			...exit,
		});
		this.child = undefined;
		if (crash)
			assert(
				exit.signal === "SIGKILL" || exit.code === 137,
				"Host must exit from requested SIGKILL",
			);
		else
			assert.equal(
				exit.code,
				0,
				`Product host must close cleanly: ${JSON.stringify(exit)}`,
			);
	}
	async finish() {
		await this.stopHost();
		const checks = [];
		for (const host of this.generations) {
			let alive = true;
			try {
				process.kill(host.pid, 0);
			} catch {
				alive = false;
			}
			assert(!alive, `Host PID ${host.pid} must exit`);
			for (const url of [
				host.product_url,
				host.web_url,
				host.preview_url,
			].filter((url): url is string => Boolean(url))) {
				let listening = false;
				try {
					await fetch(url, { signal: AbortSignal.timeout(testTime(500)) });
					listening = true;
				} catch {}
				assert(!listening, `Owned listener must close: ${url}`);
				checks.push({ pid: host.pid, url, process_alive: alive, listening });
			}
		}
		const native = this.jsonLines("native-processes.jsonl");
		for (const row of native.filter((item) => item.phase === "spawned")) {
			let alive = true;
			try {
				process.kill(Number(row.pid), 0);
			} catch {
				alive = false;
			}
			assert(!alive, `Native process ${row.pid} must exit`);
		}
		await this.record("cleanup", {
			checks,
			native_processes: native,
			retained_for_main_visual_review: this.root,
		});
	}
	async record(name: string, value: unknown) {
		await writeFile(
			join(this.root, `${name}.json`),
			JSON.stringify(value, null, 2),
		);
	}
	jsonLines(name: string): Array<Record<string, any>> {
		const path = join(this.root, name);
		return existsSync(path)
			? readFileSync(path, "utf8")
					.trim()
					.split("\n")
					.filter(Boolean)
					.map((line) => JSON.parse(line))
			: [];
	}
	async waitFor(
		check: () => boolean | Promise<boolean>,
		label: string,
		timeoutMs = 20_000,
	) {
		await waitUntil(check, label, { timeoutMs, intervalMs: 50 });
	}
	async browserEvidence(browser: Browser) {
		const cdp = await browser.newBrowserCDPSession();
		try {
			await this.record(
				"browser-processes",
				await cdp.send("SystemInfo.getProcessInfo"),
			);
		} finally {
			await cdp.detach();
		}
	}
	async capture(page: Page, name: string) {
		await page.screenshot({
			path: join(this.root, `${name}.png`),
			fullPage: true,
		});
		await writeFile(join(this.root, `${name}.html`), await page.content());
		await writeFile(
			join(this.root, `${name}.aria.txt`),
			await page.locator("body").ariaSnapshot(),
		);
		const metrics = await page.evaluate(() => ({
			viewport: { width: innerWidth, height: innerHeight },
			document: {
				width: document.documentElement.scrollWidth,
				height: document.documentElement.scrollHeight,
			},
		}));
		await this.record(`${name}-metrics`, metrics);
		return metrics;
	}
	readRuntime(sessionId: string) {
		const path = join(
			ensureWorkspaceStoragePaths(join(this.root, "workspace")).sessionsDir,
			`${sessionId}.sqlite`,
		);
		const db = openReadonlySqliteDatabase(path);
		try {
			return {
				db_path: path,
				tools: db
					.prepare(`SELECT tool.tool_invocation_id, tool.tool_id, tool.source_model_call_id,
				tool.source_tool_call_item_id, tool.result_item_id, result.json_body AS result_json, source.json_body AS source_json, operation.operation_status, operation.outcome,
				(SELECT MIN(event_seq) FROM events WHERE operation_id=operation.operation_id) AS created_event_seq,
				(SELECT MAX(event_seq) FROM events WHERE operation_id=operation.operation_id) AS last_event_seq
				FROM tool_invocations tool JOIN operations operation ON operation.operation_id=tool.tool_invocation_id
				JOIN conversation_items source ON source.item_id=tool.source_tool_call_item_id
				JOIN conversation_items result ON result.item_id=tool.result_item_id
				ORDER BY created_event_seq`)
					.all() as Array<Record<string, any>>,
				models: db
					.prepare(`SELECT model.model_call_id, model.turn_id, model.call_ordinal,
				operation.operation_status, operation.outcome, (SELECT MIN(event_seq) FROM events WHERE operation_id=operation.operation_id) AS created_event_seq,
				(SELECT MAX(event_seq) FROM events WHERE operation_id=operation.operation_id) AS last_event_seq
				FROM model_calls model JOIN operations operation ON operation.operation_id=model.model_call_id
				ORDER BY created_event_seq`)
					.all() as Array<Record<string, any>>,
				turns: db
					.prepare(
						"SELECT turn_id, retry_of_turn_id, status FROM turns ORDER BY ready_event_seq",
					)
					.all() as Array<Record<string, any>>,
				integrity: db.prepare("PRAGMA integrity_check").get(),
				foreign_keys: db.prepare("PRAGMA foreign_key_check").all(),
			};
		} finally {
			db.close();
		}
	}
}
