import { graphSourceArgs } from "../builders/graphSource";
import { randomUUID } from "node:crypto";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Browser, Page } from "@playwright/test";
import {
	type StartedNimblingsWorkspaceServer,
	startNimblingsWorkspaceServer,
} from "../../../server/bootstrap/start";
import type { JsonValue } from "../../../core";
import type {
	AdapterStreamInput,
	ModelProviderAdapter,
	ModelStreamEvent,
} from "../../../model";
import {
	type StartedNimblingsWebServer,
	startNimblingsWebDevServer,
} from "../../../launcher/productDevServer";
import { createGraphFixtureBuilder } from "../builders/graph/builder";

export const STABILIZATION_PROMPTS = {
	first:
		"Review the attached pixel and acknowledge this new workspace conversation.",
	tools:
		"Update the task note, search for the missing marker, and report the hosted search observation.",
	agent: "Ask one unnamed ordinary Agent to inspect the task note.",
	graph: "Create the acceptance workflow with an AINode and final output.",
	update: "Update the same acceptance workflow to its revised AINode prompt.",
	rerun: "Run the selected saved acceptance workflow again without changing it.",
	stream:
		"Stream a short visible answer, then wait so I can pause this Session.",
	retry:
		"Recover this accepted model request after one temporary service failure.",
	delivery: "Acknowledge this message after browser delivery reconnects.",
	console: "Run the ten-second colored console check and report it.",
} as const;

/** About ten seconds of alternating stdout and stderr lines, each colored by the command itself. */
export const CONSOLE_CHECK_SCRIPT = [
	"let index = 0;",
	"const timer = setInterval(() => {",
	"  index += 1;",
	"  if (index % 2) process.stdout.write('\\u001b[32mstdout line ' + index + '\\u001b[0m\\n');",
	"  else process.stderr.write('\\u001b[31mstderr line ' + index + ' <b>not html</b>\\u001b[0m\\n');",
	"  if (index === 10) clearInterval(timer);",
	"}, 1000);",
].join(" ");
const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
const consoleCheckCommand = () => `${quote(process.execPath)} -e ${quote(CONSOLE_CHECK_SCRIPT)}`;
export const GRAPH_NAME = "Acceptance workflow";
export const graphDraft = (updated = false) =>
	createGraphFixtureBuilder()
		.start("start_1", "Start")
		.aiNode("review_1", {
			context_mode: "fresh",
			label: updated ? "Revised review" : "Review note",
			initial_prompt: updated
				? "Complete the revised acceptance review."
				: "Complete the acceptance review.",
		})
		.outputNode("result_1", { label: "Review result" })
		.end("end_1", "End")
		.edge("start_1-review_1", "start_1", "review_1")
		.edge("review_1-result_1", "review_1", "result_1")
		.edge("result_1-end_1", "result_1", "end_1")
		.build();
const revision = (updated = false) => ({
	name: GRAPH_NAME,
	execution_profile: {
		rerun: "safe",
		recovery: "restart",
		reason: "Read-only deterministic acceptance workflow.",
	},
	draft_graph: graphDraft(updated),
});
const asJson = (value: unknown): JsonValue => JSON.parse(JSON.stringify(value));

/** Only provider responses are controlled; every requested tool executes in Nimblings. */
export class StabilizationAdapter implements ModelProviderAdapter {
	id = "openai";
	requests: Array<{
		at: string;
		call: AdapterStreamInput["call_context"];
		request: AdapterStreamInput["request"];
	}> = [];
	outputs: Array<{
		call: AdapterStreamInput["call_context"];
		event: ModelStreamEvent;
	}> = [];
	private counts = new Map<string, number>();
	private releaseStream?: () => void;
	capabilities() {
		return {
			image_input: true,
		};
	}
	finishStream() {
		this.releaseStream?.();
	}
	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.requests.push({
			at: new Date().toISOString(),
			call: input.call_context,
			request: structuredClone(input.request),
		});
		for await (const event of this.respond(input)) {
			this.outputs.push({ call: input.call_context, event });
			yield event;
		}
	}
	private async *respond(
		input: AdapterStreamInput,
	): AsyncIterable<ModelStreamEvent> {
		const p = input.request.provenance;
		const prompt =
			input.request.input.filter((item) => item.role_hint === "user").at(-1)
				?.text ?? "";
		const key = p.turn_id ?? p.node_run_id ?? p.actor_id ?? "captain";
		const count = this.counts.get(key) ?? 0;
		this.counts.set(key, count + 1);
		const tool = (id: string, args: unknown): ModelStreamEvent => ({
			kind: "tool_call_completed",
			tool_call: {
				tool_call_id: `acceptance_${this.requests.length}_${count}`,
				tool_id: id,
				arguments_json: asJson(args),
			},
		});
		const done = (text: string): ModelStreamEvent => ({
			kind: "text_delta",
			text,
		});
		if (p.graph_node_id) {
			yield tool("tool:ai_node.complete", {
				text: "Acceptance Graph completed through a real AINode.",
			});
		} else if (p.actor_id && p.actor_id !== "actor_captain") {
			if (!count) yield tool("tool:file.read", { path: "task-note.txt" });
			else yield done("Unnamed Agent inspected the actual task note.");
		} else if (prompt.includes(STABILIZATION_PROMPTS.tools)) {
			if (!count)
				yield tool("tool:file.update", {
					path: "task-note.txt",
					replacements: [{ old_text: "pending", new_text: "reviewed" }],
				});
			else if (count === 1)
				yield tool("tool:search.grep", {
					query: "marker-that-does-not-exist",
					include: ["task-note.txt"],
				});
			else {
				yield {
					kind: "hosted_tool_call",
					tool_call: {
						provider_tool_call_id: "offline_hosted_search",
						tool_id: "tool:web.search",
						status: "completed",
						action: {
							type: "search",
							query: "acceptance workflow documentation",
							sources: [
								{
									url: "https://example.com/acceptance",
									title: "Offline provider source observation",
								},
							],
						},
					},
				};
				yield done(
					"The note is updated. The local search has no matches; the hosted search observation is recorded.",
				);
			}
		} else if (prompt.includes(STABILIZATION_PROMPTS.console)) {
			if (!count)
				yield tool("tool:shell.exec", {
					command: consoleCheckCommand(),
					timeout_ms: 30_000,
				});
			else yield done("The console check finished.");
		} else if (prompt.includes(STABILIZATION_PROMPTS.agent)) {
			if (!count)
				yield tool("tool:agent.spawn", {
					prompt: "Read task-note.txt and report its current status.",
					target: { kind: "new" },
				});
			else yield done("The unnamed Agent completed its inspection.");
		} else if (prompt.includes(STABILIZATION_PROMPTS.update)) {
			if (!count) {
				const text = input.request.input.map(item => item.text).join("\n");
				const read = (key: string) => {
					const value = [...text.matchAll(new RegExp(`"${key}"\\s*:\\s*"([^"\\n]+)"`, "g"))].at(-1)?.[1];
					if (!value) throw new Error(`Prior actual Graph create result lacks ${key}`);
					return value;
				};
				yield tool("tool:graph.update", { base: read("graph_preview_id"), ...graphSourceArgs(revision(true)) });
			} else yield done("The same Graph now has its revised preview.");
		} else if (prompt.includes(STABILIZATION_PROMPTS.rerun)) {
			if (!count) yield tool("tool:introspection.graph", { view: "list" });
			else if (count === 1) {
				const text = input.request.input.at(-1)?.text ?? "";
				const read = (key: string) => {
					const value = [...text.matchAll(new RegExp(`${key}: ([^\\s·]+)`, "g"))].at(-1)?.[1];
					if (!value) throw new Error(`Actual Graph list lacks ${key}: ${text}`);
					return value;
				};
				yield tool("tool:graph.run", { graph_id: read("graph id") });
			} else yield done("Captain started another run of the same saved revision.");
		} else if (prompt.includes(STABILIZATION_PROMPTS.graph)) {
			if (!count) yield tool("tool:graph.create", graphSourceArgs(revision()));
			else yield done("The acceptance workflow is ready for review.");
		} else if (prompt.includes(STABILIZATION_PROMPTS.stream)) {
			yield {
				kind: "request_progress",
				progress: {
					phase: "awaiting_output",
					evidence: "provider_acknowledgement",
				},
			};
			await new Promise((resolve) => setTimeout(resolve, 700));
			yield done("Visible streamed answer for the quiet-window check.");
			await new Promise<void>((resolve) => {
				this.releaseStream = resolve;
				input.cancellation?.onAbort(() => resolve());
			});
			this.releaseStream = undefined;
			if (input.cancellation?.aborted) {
				yield {
					kind: "failed",
					error: {
						code: "cancelled",
						message: "Cancelled by the user.",
						retryable: false,
					},
				};
				return;
			}
			yield done(" The stream has now finished.");
		} else if (prompt.includes(STABILIZATION_PROMPTS.retry) && !count) {
			yield {
				kind: "failed",
				error: {
					code: "provider_unavailable",
					message: "Offline acceptance transport failed once.",
					retryable: true,
				},
			};
			return;
		} else
			yield done(
				prompt.includes(STABILIZATION_PROMPTS.retry)
					? "The same accepted turn recovered."
					: prompt.includes(STABILIZATION_PROMPTS.delivery)
						? "The retained browser message arrived once."
						: "The image and first message were accepted.",
			);
		yield {
			kind: "completed",
			response: { status: "completed", stop_reason: "stop" },
		};
	}
}

export class StabilizationBrowserHarness {
	readonly root = resolve(
		process.env.NIMBLINGS_TEST_OUTPUT_DIR ??
			`artifacts/test-runs/ui-stabilization-${process.pid}`,
		`ui-stabilization-${process.pid}-${randomUUID().slice(0,8)}`,
	);
	readonly workspace = join(this.root, "workspace");
	readonly home = join(this.root, "home");
	readonly adapter = new StabilizationAdapter();
	host?: StartedNimblingsWorkspaceServer;
	web?: StartedNimblingsWebServer;
	url = "";
	async start() {
		await Promise.all([
			mkdir(this.workspace, { recursive: true }),
			mkdir(this.home, { recursive: true }),
		]);
		await writeFile(
			join(this.workspace, "task-note.txt"),
			"Acceptance status: pending\n",
		);
		await mkdir(join(this.root, "global"), { recursive: true });
		await writeFile(
			join(this.root, "global", "config.json"),
			JSON.stringify({
				models: {
					default_provider_id: "openai",
					providers: {
						openai: { model_id: "gpt-6-astra", reasoning_effort: "high" },
					},
				},
			}),
		);
		this.host = await startNimblingsWorkspaceServer({
			workspaceRoot: this.workspace,
			globalConfigPath: join(this.root, "global", "config.json"),
			skillUserHome: this.home,
			host: "127.0.0.1",
			port: 0,
			liveProviderCalls: false,
			modelAdapters: [this.adapter],
			model: { provider_id: "openai", model_id: "gpt-6-astra" },
			graphGeneratorModel: { provider_id: "openai", model_id: "gpt-6-astra" },
		});
		this.web = await startNimblingsWebDevServer({
			sourceRoot: process.cwd(),
			host: "127.0.0.1",
			port: 0,
			appServerUrl: this.host.url,
			cacheDir: join(this.root, "vite-cache"),
			liveUpdates: false,
		});
		const address = this.web.httpServer?.address();
		if (!address || typeof address === "string")
			throw new Error("Product Vite did not bind.");
		this.url = `http://127.0.0.1:${address.port}`;
		await this.record("runtime-started", {
			worker_pid: process.pid,
			parent_pid: process.ppid,
			product_host_url: this.host.url,
			web_url: this.url,
			workspace: this.workspace,
			home: this.home,
			global: join(this.root, "global", "config.json"),
			live_provider_calls: false,
		});
	}
	async record(name: string, value: unknown) {
		await mkdir(this.root, { recursive: true });
		await writeFile(
			join(this.root, `${name}.json`),
			JSON.stringify(value, null, 2),
		);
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
			width: innerWidth,
			height: innerHeight,
			documentWidth: document.documentElement.scrollWidth,
			documentHeight: document.documentElement.scrollHeight,
			bodyWidth: document.body.scrollWidth,
			overflowing: Array.from(
				document.querySelectorAll<HTMLElement>(
					".main-panel,.content-surface,.conversation-page,.graph-page,.settings-page",
				),
			)
				.filter(
					(e) =>
						e.getBoundingClientRect().width &&
						e.scrollWidth > e.clientWidth + 1,
				)
				.map((e) => ({
					class: e.className,
					scroll: e.scrollWidth,
					client: e.clientWidth,
				})),
		}));
		await this.record(`${name}-metrics`, metrics);
		return metrics;
	}
	async databaseFiles() {
		const walk = async (path: string): Promise<string[]> => {
			const entries = await readdir(path, { withFileTypes: true }).catch(
				() => [],
			);
			const nested = await Promise.all(
				entries.map((entry) =>
					entry.isDirectory()
						? walk(join(path, entry.name))
						: Promise.resolve(
								entry.name.endsWith(".sqlite") ? [join(path, entry.name)] : [],
							),
				),
			);
			return nested.flat();
		};
		return walk(this.workspace);
	}
	async stop() {
		this.adapter.finishStream();
		await this.record("provider-provenance", {
			requests: this.adapter.requests,
			outputs: this.adapter.outputs,
		});
		for (const server of [this.web?.httpServer, this.host?.listener.server]) {
			const closer = server as { closeAllConnections?: () => void } | undefined;
			closer?.closeAllConnections?.();
		}
		const closed = await Promise.allSettled([
			this.web?.close(),
			this.host?.close(),
		]);
		await this.record("runtime-stopped", {
			worker_pid: process.pid,
			product_listener_closed: !this.host?.listener.server.listening,
			web_listener_closed: this.web?.httpServer?.address() == null,
			close_errors: closed.flatMap((result) =>
				result.status === "rejected" ? [String(result.reason)] : [],
			),
			retained_for_visual_review: this.root,
		});
		for (const result of closed)
			if (result.status === "rejected") throw result.reason;
	}
}
