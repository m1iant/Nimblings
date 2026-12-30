import assert from "node:assert/strict";
import {
	appendFileSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { startNimblingsWorkspaceServer } from "../../../server/bootstrap/start";
import type { JsonValue } from "../../../core";
import type {
	AdapterStreamInput,
	ModelProviderAdapter,
	ModelStreamEvent,
} from "../../../model";
import { ShellProcessSupervisor } from "../../../tools";
import { findFreeTcpPort } from "../common/tcpPort";
import { startNimblingsWebDevServer } from "../../../launcher/productDevServer";

export const BUILD_PROMPT =
	"Build the Night Gallery page with a Plan a visit button. It must fit a narrow screen. Build the static output and report when ready for browser review.";
export const REPAIR_PROMPT =
	"Repair these actual browser findings and rebuild the same page:";
export const RESTART_PROMPT =
	"Append COMPLETED_ONCE to completed-effects.txt exactly once, then report completion. Preserve completed work if the host is interrupted.";
export const EFFECT_COMMAND =
	"printf 'COMPLETED_ONCE\\n' >> completed-effects.txt";

const HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Night Gallery</title><link rel="icon" href="data:,"><style>
*{box-sizing:border-box}body{margin:0;background:#171422;color:#f8edd5;font-family:Georgia,serif;min-height:100vh;padding:32px 24px}main{width:760px;margin:auto;border:1px solid #645573;border-radius:16px;padding:32px}small{color:#e5bb77;letter-spacing:.15em;text-transform:uppercase}h1{font-size:clamp(42px,7vw,72px);line-height:1;margin:24px 0}p{line-height:1.7;color:#d1c5dc}button{background:#e8c082;border:0;border-radius:6px;padding:16px 24px;font:inherit;color:#24192b;cursor:pointer}#status{min-height:2em}
</style></head><body><main><small>Independent exhibition</small><h1>Light after midnight</h1><p>Discover a quiet collection of luminous studies.<br>Open Thursday through Sunday.</p><button type="button" onclick="document.querySelector('#status').textContent='Your gallery visit is confirmed.'">Button</button><p id="status" role="status"></p></main></body></html>`;
const BUILD_SCRIPT = `import {mkdirSync,copyFileSync} from 'node:fs';
mkdirSync('dist',{recursive:true});copyFileSync('index.html','dist/index.html');console.log('BUILD_OK');
`;

/** Controls only model replies. Every File/Shell call goes through the product runtime. */
class ComplexBrowserAdapter implements ModelProviderAdapter {
	id = "openai";
	private counts = new Map<string, number>();
	constructor(
		private root: string,
		private generation: number,
	) {}
	capabilities() {
		return {};
	}
	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		const call = input.call_context;
		assert(call, "A real persisted ModelCall must own each adapter request");
		const request = input.request;
		const prompt =
			request.input.filter((item) => item.role_hint === "user").at(-1)?.text ??
			"";
		const key = request.provenance.turn_id;
		assert(key);
		const ordinal = this.counts.get(key) ?? 0;
		this.counts.set(key, ordinal + 1);
		const log = (value: unknown) =>
			appendFileSync(
				join(this.root, "model-requests.jsonl"),
				`${JSON.stringify(value)}\n`,
			);
		log({ generation: this.generation, pid: process.pid, call, request });
		const tool = (id: string, args: JsonValue): ModelStreamEvent => {
			assert(
				request.tools?.some((spec) => spec.id === id),
				`Native tool ${id} must be visible`,
			);
			return {
				kind: "tool_call_completed",
				tool_call: {
					tool_call_id: `complex_${call.model_call_id}_${ordinal}`,
					tool_id: id,
					arguments_json: args,
				},
			};
		};
		const results = request.input.flatMap((item) =>
			item.kind === "tool_result" && item.tool_result ? [item.tool_result] : [],
		);
		if (prompt.includes(REPAIR_PROMPT)) {
			assert(prompt.includes("PAGE_HORIZONTAL_OVERFLOW"));
			assert(prompt.includes("CTA_LABEL_MISMATCH"));
			if (ordinal === 0)
				yield tool("tool:file.update", {
					path: "index.html",
					replacements: [
						{ old_text: "width:760px", new_text: "width:min(760px,100%)" },
						{
							old_text: ">Button</button>",
							new_text: ">Plan a visit</button>",
						},
					],
				});
			else if (ordinal === 1) {
				assert(
					results.some(
						(result) => result.toolId === "tool:file.update" && result.ok,
					),
				);
				yield tool("tool:shell.exec", {
					command: "node build.mjs",
					mode: "foreground",
					timeout_ms: 10_000,
				});
			} else {
				assert(
					results.some(
						(result) =>
							result.toolId === "tool:shell.exec" &&
							result.ok &&
							JSON.stringify(result).includes("BUILD_OK"),
					),
				);
				yield {
					kind: "text_delta",
					text: "The observed gallery defects are repaired and the real build passed. Review the updated page.",
				};
			}
		} else if (prompt.includes(BUILD_PROMPT)) {
			if (ordinal === 0)
				yield tool("tool:file.write", { path: "index.html", content: HTML });
			else if (ordinal === 1) {
				assert(
					results.some(
						(result) => result.toolId === "tool:file.write" && result.ok,
					),
				);
				yield tool("tool:file.write", {
					path: "build.mjs",
					content: BUILD_SCRIPT,
				});
			} else if (ordinal === 2) {
				assert.equal(
					results.filter(
						(result) => result.toolId === "tool:file.write" && result.ok,
					).length,
					2,
				);
				yield tool("tool:shell.exec", {
					command: "node build.mjs",
					mode: "foreground",
					timeout_ms: 10_000,
				});
			} else {
				assert(
					results.some(
						(result) =>
							result.toolId === "tool:shell.exec" &&
							result.ok &&
							JSON.stringify(result).includes("BUILD_OK"),
					),
				);
				yield {
					kind: "text_delta",
					text: "The gallery files and real build are ready for browser review.",
				};
			}
		} else if (this.generation === 2) {
			// Captain recovery must carry actual completed work into its fresh continuation.
			assert(results.some(result => result.toolId === "tool:shell.exec" && result.ok &&
				typeof result.toolArguments === "object" && result.toolArguments !== null && !Array.isArray(result.toolArguments) && result.toolArguments.command === EFFECT_COMMAND),
				"Recovery must retain the completed native Shell result, not only the user's command text");
			writeFileSync(
				join(this.root, "continued-request.json"),
				JSON.stringify({ call, request }, null, 2),
			);
			yield {
				kind: "text_delta",
				text: "Recovered the interrupted response. The completed native side effect remains exactly once.",
			};
		} else if (prompt.includes(RESTART_PROMPT)) {
			if (ordinal === 0)
				yield tool("tool:shell.exec", {
					command: EFFECT_COMMAND,
					mode: "foreground",
					timeout_ms: 10_000,
				});
			else {
				assert(
					results.some(
						(result) =>
							result.toolId === "tool:shell.exec" &&
							result.ok &&
							result.toolArguments &&
							typeof result.toolArguments === "object" &&
							!Array.isArray(result.toolArguments) &&
							result.toolArguments.command === EFFECT_COMMAND,
					),
				);
				writeFileSync(
					join(this.root, "in-flight-request.json"),
					JSON.stringify({ call, request }, null, 2),
				);
				yield {
					kind: "request_progress",
					progress: {
						phase: "awaiting_output",
						evidence: "provider_acknowledgement",
					},
				};
				await new Promise<void>((done) =>
					input.cancellation?.onAbort(() => done()),
				);
			}
		} else
			throw new Error(`Unexpected actual request: ${prompt.slice(0, 200)}`);
		yield {
			kind: "completed",
			response: { status: "completed", stop_reason: "stop" },
		};
	}
}

async function main() {
	const [rootArg, mode, generationArg, sessionId] = process.argv.slice(2);
	assert(rootArg && (mode === "visual" || mode === "restart"));
	const root = resolve(rootArg);
	assert(root.startsWith("/tmp/nimblings-complex-browser-20260929-"));
	const generation = Number(generationArg);
	const workspace = join(root, "workspace");
	const home = join(root, "home");
	mkdirSync(workspace, { recursive: true });
	mkdirSync(home, { recursive: true });
	const globalDir = join(root, "global");
	mkdirSync(globalDir, { recursive: true });
	const global = join(globalDir, "config.json");
	writeFileSync(
		global,
		JSON.stringify({
			models: {
				default_provider_id: "openai",
				providers: {
					openai: { model_id: "gpt-6-astra", reasoning_effort: "high" },
				},
			},
		}),
	);
	const supervisor = new ShellProcessSupervisor({
		spawnObserver: {
			prepareSpawn(input) {
				return {
					environment: Object.fromEntries(
						Object.entries(process.env).filter(
							(entry): entry is [string, string] => entry[1] !== undefined,
						),
					),
					spawned(control) {
						appendFileSync(
							join(root, "native-processes.jsonl"),
							`${JSON.stringify({ phase: "spawned", command: input.command, cwd: input.cwd, pid: control.pid, process_group_id: control.process_group_id })}\n`,
						);
					},
					exited(control) {
						appendFileSync(
							join(root, "native-processes.jsonl"),
							`${JSON.stringify({ phase: "exited", pid: control.pid, process_group_id: control.process_group_id })}\n`,
						);
					},
				};
			},
		},
	});
	const host = await startNimblingsWorkspaceServer({
		workspaceRoot: workspace,
		sessionId,
		globalConfigPath: global,
		skillUserHome: home,
		host: "127.0.0.1",
		port: 0,
		liveProviderCalls: false,
		modelAdapters: [new ComplexBrowserAdapter(root, generation)],
		model: { provider_id: "openai", model_id: "gpt-6-astra" },
		graphGeneratorModel: { provider_id: "openai", model_id: "gpt-6-astra" },
		shellSupervisor: supervisor,
	});
	const webPort = await findFreeTcpPort();
	const web = await startNimblingsWebDevServer({
		sourceRoot: process.cwd(),
		host: "127.0.0.1",
		port: webPort,
		appServerUrl: host.url,
		cacheDir: join(root, `vite-cache-${generation}`),
		liveUpdates: false,
	});
	const address = web.httpServer?.address();
	assert(address && typeof address !== "string");
	const preview =
		mode === "visual"
			? Bun.serve({
					hostname: "127.0.0.1",
					port: 0,
					fetch(request) {
						if (new URL(request.url).pathname !== "/")
							return new Response("Not found", { status: 404 });
						try {
							return new Response(
								readFileSync(join(workspace, "dist/index.html")),
								{
									headers: {
										"content-type": "text/html; charset=utf-8",
										"cache-control": "no-store",
									},
								},
							);
						} catch {
							return new Response("Build not ready", { status: 404 });
						}
					},
				})
			: undefined;
	writeFileSync(
		join(root, `host-${generation}-ready.json`),
		JSON.stringify(
			{
				pid: process.pid,
				generation,
				workspace,
				sessionId,
				product_url: host.url,
				web_url: `http://127.0.0.1:${address.port}`,
				preview_url: preview ? `http://127.0.0.1:${preview.port}` : null,
				live_provider_calls: false,
				adapter_family: "fake",
			},
			null,
			2,
		),
	);
	let closing = false;
	const stop = async () => {
		if (closing) return;
		closing = true;
		preview?.stop(true);
		host.listener.server.closeAllConnections?.();
		const webServer = web.httpServer as { closeAllConnections?(): void } | null;
		webServer?.closeAllConnections?.();
		const closed = await Promise.allSettled([web.close(), host.close()]);
		writeFileSync(
			join(root, `host-${generation}-stopped.json`),
			JSON.stringify(
				{
					pid: process.pid,
					product_listener_closed: !host.listener.server.listening,
					web_listener_closed: web.httpServer?.address() == null,
					close_errors: closed
						.filter((entry) => entry.status === "rejected")
						.map((entry) => String(entry.reason)),
				},
				null,
				2,
			),
		);
		process.exit(closed.some((entry) => entry.status === "rejected") ? 1 : 0);
	};
	process.on("message", (message) => {
		if (
			message &&
			typeof message === "object" &&
			"kind" in message &&
			message.kind === "close-owned-host"
		)
			void stop();
	});
	process.on("SIGTERM", () => void stop());
	process.on("SIGINT", () => void stop());
}

if (import.meta.main) await main();
