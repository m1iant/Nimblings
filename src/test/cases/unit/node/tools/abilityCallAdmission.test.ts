import {
	createScratchDirectoryManager,
	nodeRunScratchScopeKey,
} from "../../../../../tools";
import { createTestPhaseLog } from "../../../../support/common/testPhaseLog";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";
import type { RequestedAbilityPolicy } from "../../../../../core";
import { resolveForActorTurn, toolCallArgumentDenial, resolveNodeAbilityPolicy } from "../../../../../abilityPolicy";
import type { ModelProviderAdapter } from "../../../../../model";
import { createModelWebSearchBackend, webSearchModelRequest } from "../../../../../server/settings/modelWebSearchBackend";
import {
	createFileSystemToolHandlers,
	createSkillLoadToolHandlers,
	createToolInvocationService,
	createToolRegistry,
} from "../../../../../tools";
import { createInMemoryToolInvocationPersistence } from "../../../../support/fakes/toolInvocationPersistenceMemory";
import { tempDir } from "../../../../support/harnesses/toolsHarness";

/** The effective policy of an AINode whose ability_request is this one. */
const nodePolicy = (request: Omit<RequestedAbilityPolicy, "id">) =>
	resolveNodeAbilityPolicy({
		nodeGuardPolicy: { id: "node_limit", profile: "custom", ...request },
		nodeKind: "AINode",
		graphNodeId: "reader",
		now: () => "2026-11-03T00:00:00.000Z",
	}).effectivePolicy;

describe("abilities are checked when a call is made", () => {
	it("refuses a file read or write outside the node's files policy and touches nothing", async () => {
		const cwd = tempDir();
		mkdirSync(join(cwd, "docs"));
		writeFileSync(join(cwd, "docs", "a.md"), "inside\n");
		writeFileSync(join(cwd, "secret.txt"), "outside\n");
		const service = createToolInvocationService({
			registry: createToolRegistry(createFileSystemToolHandlers({ defaultCwd: cwd })),
			persistence: createInMemoryToolInvocationPersistence(),
		});
		const effectivePolicy = nodePolicy({ files: { read: { allow: ["docs/**"] }, write: { allow: [] } } });
		const call = (toolId: string, input: Record<string, unknown>, id: string) =>
			service.execute({ tool_id: toolId, input: input as never, surface: "test", tool_invocation_id: id, operation_id: `op_${id}`, provenance: {}, effectivePolicy });

		expect((await call("tool:file.read", { path: "docs/a.md" }, "in")).result).toMatchObject({ ok: true });
		const outside = (await call("tool:file.read", { path: "secret.txt" }, "out")).result;
		expect(outside).toMatchObject({ ok: false, error: { code: "file_read_denied" } });
		expect(JSON.stringify(outside)).not.toContain("outside");
		const write = (await call("tool:file.write", { path: "docs/new.md", content: "x" }, "write")).result;
		expect(write).toMatchObject({ ok: false, error: { code: "file_write_denied" } });
		expect(existsSync(join(cwd, "docs", "new.md"))).toBe(false);

		// A link inside docs/ does not reach a file outside it.
		mkdirSync(join(cwd, "private"));
		writeFileSync(join(cwd, "private", "key.txt"), "linked secret\n");
		symlinkSync(join(cwd, "private"), join(cwd, "docs", "link"));
		const linked = (await call("tool:file.read", { path: "docs/link/key.txt" }, "link")).result;
		expect(linked).toMatchObject({ ok: false, error: { code: "file_read_denied" } });
		expect(JSON.stringify(linked)).not.toContain("linked secret");

		// Writing through a link to a file that does not exist yet is refused as well.
		symlinkSync(join(cwd, "private", "new.txt"), join(cwd, "docs", "dangling.txt"));
		expect((await call("tool:file.write", { path: "docs/dangling.txt", content: "x" }, "dangling")).result).toMatchObject({ ok: false, error: { code: "file_write_denied" } });
		expect(existsSync(join(cwd, "private", "new.txt"))).toBe(false);

		// A search runs only where every file may be read, so it never reads the others.
		expect((await call("tool:search.grep", { query: "side" }, "grep_root")).result).toMatchObject({ ok: false, error: { code: "file_read_denied" } });
		expect((await call("tool:search.glob", { pattern: "**/*" }, "glob_root")).result).toMatchObject({ ok: false, error: { code: "file_read_denied" } });
		const grep = (await call("tool:search.grep", { query: "side", cwd: join(cwd, "docs") }, "grep_docs")).result;
		expect(grep).toMatchObject({ ok: true, structured: { match_count: 1 } });
		expect((await call("tool:search.grep", { query: "side", cwd: join(cwd, "docs", "link") }, "grep_link")).result).toMatchObject({ ok: false, error: { code: "file_read_denied" } });
	});

	it("follows a link the way the file system does before deciding a write", async () => {
		const cwd = tempDir();
		mkdirSync(join(cwd, "docs"));
		mkdirSync(join(cwd, "private", "deep"), { recursive: true });
		// docs/alias -> private/deep, docs/link -> alias/../new.txt: the write lands in private/new.txt.
		symlinkSync(join(cwd, "private", "deep"), join(cwd, "docs", "alias"));
		symlinkSync("alias/../new.txt", join(cwd, "docs", "link"));
		const service = createToolInvocationService({
			registry: createToolRegistry(createFileSystemToolHandlers({ defaultCwd: cwd })),
			persistence: createInMemoryToolInvocationPersistence(),
		});
		const effectivePolicy = nodePolicy({ files: { write: { allow: ["docs/**"] } } });
		const write = (path: string, id: string) =>
			service.execute({ tool_id: "tool:file.write", input: { path, content: "x" }, surface: "test", tool_invocation_id: id, operation_id: `op_${id}`, provenance: {}, effectivePolicy });
		expect((await write("docs/link", "via_link")).result).toMatchObject({ ok: false, error: { code: "file_write_denied" } });
		expect(existsSync(join(cwd, "private", "new.txt"))).toBe(false);
		expect((await write("docs/plain.md", "plain")).result).toMatchObject({ ok: true });
	});

	it("lets a spawned child use the files it asks for inside its parent's folder, and nothing else", async () => {
		const cwd = tempDir();
		mkdirSync(join(cwd, "gallery"));
		const service = createToolInvocationService({
			registry: createToolRegistry(createFileSystemToolHandlers({ defaultCwd: cwd })),
			persistence: createInMemoryToolInvocationPersistence(),
		});
		// An AINode may write gallery/** while its child requests only two files.
		const effectivePolicy = resolveForActorTurn({
			parentPolicy: nodePolicy({ files: { read: { allow: ["gallery/**"] }, write: { allow: ["gallery/**"] } } }),
			requestedPolicy: { id: "child", profile: "custom", files: { write: { allow: ["gallery/index.html", "gallery/src/app.ts", "outside.txt"] } } },
			actorId: "actor_child",
			turnId: "turn_child",
			now: () => "2026-11-04T00:00:00.000Z",
		});
		expect(effectivePolicy.files.write?.allow).toEqual(["gallery/index.html", "gallery/src/app.ts"]);
		expect(effectivePolicy.files.read?.allow).toEqual(["gallery/**"]);
		const record = createTestPhaseLog("ability-child-file-admission");
  const write = async (path: string, id: string) => {
   record("execute-enter", { path, id });
   try { return await service.execute({ tool_id: "tool:file.write", input: { path, content: "x" }, surface: "test", tool_invocation_id: id, operation_id: `op_${id}`, provenance: {}, effectivePolicy }); }
   finally { record("execute-return", { path, id }); }
  };
		expect((await write("gallery/index.html", "asked")).result).toMatchObject({ ok: true });
		expect((await write("gallery/other.ts", "not_asked")).result).toMatchObject({ ok: false, error: { code: "file_write_denied" } });
		expect((await write("outside.txt", "not_parent")).result).toMatchObject({ ok: false, error: { code: "file_write_denied" } });
		expect(existsSync(join(cwd, "outside.txt"))).toBe(false);
	});

	it("searches a directory when no denied file can be under it", async () => {
		const cwd = tempDir();
		mkdirSync(join(cwd, "docs"));
		writeFileSync(join(cwd, "docs", "a.md"), "inside\n");
		const service = createToolInvocationService({
			registry: createToolRegistry(createFileSystemToolHandlers({ defaultCwd: cwd })),
			persistence: createInMemoryToolInvocationPersistence(),
		});
		const grep = (read: { allow?: "*" | string[]; deny?: string[] }, id: string) =>
			service.execute({ tool_id: "tool:search.grep", input: { query: "inside", cwd: join(cwd, "docs") }, surface: "test", tool_invocation_id: id, operation_id: `op_${id}`, provenance: {}, effectivePolicy: nodePolicy({ files: { read } }) });
		// Denying the directory path itself names no file in it.
		expect((await grep({ allow: "*", deny: ["docs"] }, "exact")).result).toMatchObject({ ok: true });
		// A suffix rule inside the directory could match a file there.
		expect((await grep({ allow: "*", deny: ["*.md"] }, "suffix")).result).toMatchObject({ ok: false, error: { code: "file_read_denied" } });
	});

	it("refuses loading a Skill the node may not load, before the catalog is read", async () => {
		let loads = 0;
		const [load] = createSkillLoadToolHandlers({
			loadSkill: async () => {
				loads += 1;
				return { ok: false, code: "skill_not_found", message: "missing" } as never;
			},
		});
		const effectivePolicy = nodePolicy({ skills: { skillNames: { allow: ["writing"] } } });
		const ctx = { effectivePolicy, surface: "model_tool_call" as const, graphNodeId: "reader" };
		expect(toolCallArgumentDenial({ tool_id: "tool:skill.load", arguments_json: { name: "deploy" } }, load!.spec, ctx))
			.toMatchObject({ code: "skill_denied", retryable: false });
		expect(toolCallArgumentDenial({ tool_id: "tool:skill.load", arguments_json: { name: "writing" } }, load!.spec, ctx)).toBeUndefined();
		expect(loads).toBe(0);
	});

	it("refuses a Shell command the node may not run", () => {
		const effectivePolicy = nodePolicy({ shell: { enabled: true, commands: { allow: ["git status"] } } });
		const spec = { tool_id: "tool:shell.exec", kind: "shell", input_schema: { type: "object", required: ["command"], properties: { command: { type: "string" } } } } as never;
		const ctx = { effectivePolicy, surface: "model_tool_call" as const, graphNodeId: "reader" };
		expect(toolCallArgumentDenial({ tool_id: "tool:shell.exec", arguments_json: { command: "rm -rf build" } }, spec, ctx)).toMatchObject({ retryable: false });
	});

	it("runs a Shell call without cwd in the project root, so it needs '.' to be an allowed cwd", () => {
		const spec = { tool_id: "tool:shell.exec", kind: "shell", input_schema: { type: "object", required: ["command"], properties: { command: { type: "string" }, cwd: { type: "string" } } } } as never;
		const check = (cwd: string[], args: Record<string, string>, nodeKind: "AINode" | "spawned") => {
			const node = nodePolicy({ shell: { enabled: true, cwd: { allow: cwd } } });
			// A spawned QA Teammate limited to "." can request a check without an explicit cwd.
			const effectivePolicy = nodeKind === "AINode" ? node : resolveForActorTurn({
				parentPolicy: nodePolicy({ shell: { enabled: true } }),
				requestedPolicy: { id: "child", profile: "custom", shell: { enabled: true, cwd: { allow: cwd } } },
				actorId: "actor_child",
				turnId: "turn_child",
				now: () => "2026-11-04T00:00:00.000Z",
			});
			return toolCallArgumentDenial({ tool_id: "tool:shell.exec", arguments_json: { command: "bun gallery/scripts/evidence-check.mjs", ...args } }, spec, { effectivePolicy, surface: "model_tool_call" as const });
		};
		for (const kind of ["AINode", "spawned"] as const) {
			expect(check(["."], {}, kind)).toBeUndefined();
			expect(check(["*"], {}, kind)).toBeUndefined();
			expect(check(["gallery"], {}, kind)).toMatchObject({ code: "shell_command_denied" });
			expect(check(["gallery"], { cwd: "gallery" }, kind)).toBeUndefined();
		}
	});
});

describe("Web search runs as a request of its own after the call is allowed", () => {
	it("asks the model with only the provider's search tool and the domains the caller asked for", () => {
		const request = webSearchModelRequest({ provider_id: "openai", model_id: "gpt-test" }, { query: "bun release notes", domains: ["bun.sh"] as never, maxResults: 3 });
		expect(request.tools).toHaveLength(1);
		expect(request.tools?.[0]).toMatchObject({
			id: "tool:web.search",
			provider_execution: { provider_id: "openai", tool_type: "web_search", filters: { allowed_domains: ["bun.sh"] } },
		});
		expect(request.input.map((item) => item.text).join("\n")).toContain("bun release notes");
		// Without domains in the call, a finite allow list is sent as the filter.
		const model = { provider_id: "openai", model_id: "gpt-test" };
		const limited = webSearchModelRequest(model, { query: "bun", domains: [], maxResults: 3, domainPolicy: { allow: ["bun.sh", "*.bun.sh"] } });
		expect(limited.tools?.[0]?.provider_execution?.filters).toEqual({ allowed_domains: ["bun.sh"] });
		expect(webSearchModelRequest(model, { query: "bun", domains: [], maxResults: 3, domainPolicy: { allow: "*" } }).tools?.[0]?.provider_execution?.filters).toBeUndefined();
		// The provider's filter also visits subdomains, and a deny list cannot be sent: such searches are not run.
		expect(() => webSearchModelRequest(model, { query: "bun", domains: [], maxResults: 3, domainPolicy: { allow: ["github.com"] } })).toThrow("Not run");
		expect(() => webSearchModelRequest(model, { query: "bun", domains: [], maxResults: 3, domainPolicy: { allow: "*", deny: ["blocked.example"] } })).toThrow("Not run");
		expect(() => webSearchModelRequest(model, { query: "bun", domains: ["example.com"] as never, maxResults: 3, domainPolicy: { allow: "*", deny: ["ads.example.com"] } })).toThrow("Not run");
		// Naming one subdomain does not allow the others.
		expect(() => webSearchModelRequest(model, { query: "bun", domains: ["example.com"] as never, maxResults: 3, domainPolicy: { allow: ["example.com", "subdomain-probe.example.com"] } })).toThrow("Not run");
		expect(webSearchModelRequest(model, { query: "bun", domains: ["docs.example.com"] as never, maxResults: 3, domainPolicy: { allow: ["*.example.com"] } }).tools?.[0]?.provider_execution?.filters).toEqual({ allowed_domains: ["docs.example.com"] });
	});

	it("turns the cited sources of the answer into results, once each", async () => {
		// The adapter writes each citation into the answer as a link.
		const text = "Bun 1.3 shipped in October [bun.sh](<https://bun.sh/blog/bun-v1.3>). It added a SQL client [bun.sh](<https://bun.sh/blog/bun-v1.3>) and more [GitHub](<https://github.com/oven-sh/bun/releases>).";
		const adapter: ModelProviderAdapter = {
			id: "openai",
			capabilities: () => ({}),
			async *stream() {
				yield { kind: "completed", response: {
					status: "completed",
					assistant_text: text,
					citations: [
						{ type: "url_citation", url: "https://bun.sh/blog/bun-v1.3", title: "Bun 1.3", start_index: 27, end_index: 33 },
						{ type: "url_citation", url: "https://bun.sh/blog/bun-v1.3", title: "Bun 1.3", start_index: 62, end_index: 68 },
						{ type: "url_citation", url: "https://github.com/oven-sh/bun/releases", title: "Releases", start_index: 78, end_index: 84 },
					],
				} };
			},
		};
		const backend = createModelWebSearchBackend({ adapter, model: { provider_id: "openai", model_id: "gpt-test" } });
		const response = await backend.search({ query: "bun", domains: [], maxResults: 5 }, { signal: new AbortController().signal });
		expect(response.results.map((result) => result.url)).toEqual(["https://bun.sh/blog/bun-v1.3", "https://github.com/oven-sh/bun/releases"]);
		expect(response.results[0]).toMatchObject({ title: "Bun 1.3", snippet: "Bun 1.3 shipped in October" });
		expect(response.results[1]).toMatchObject({ title: "Releases", snippet: "and more" });
		expect(response).not.toHaveProperty("usage");
	});

	it("returns the tokens its own model request spent, also when the search did not complete", async () => {
		const usage = { input_tokens: 1200, cached_input_tokens: 1000, output_tokens: 80, reasoning_tokens: 30, total_tokens: 1280 };
		const adapterWith = (status: "completed" | "failed"): ModelProviderAdapter => ({
			id: "openai",
			capabilities: () => ({}),
			async *stream() {
				yield { kind: "completed", response: status === "completed"
					? { status, assistant_text: "See [Bun](<https://bun.sh/>).", citations: [{ type: "url_citation", url: "https://bun.sh/", title: "Bun", start_index: 4, end_index: 9 }], usage }
					: { status, error: { code: "provider_unavailable", message: "stopped", retryable: true }, usage } };
			},
		});
		const expected = { provider_id: "openai", model_id: "gpt-test", input_tokens: 1200, cached_input_tokens: 1000, output_tokens: 80, reasoning_tokens: 30 };
		const ok = await createModelWebSearchBackend({ adapter: adapterWith("completed"), model: { provider_id: "openai", model_id: "gpt-test" } })
			.search({ query: "bun", domains: [], maxResults: 5 }, { signal: new AbortController().signal });
		expect(ok.usage).toEqual(expected);
		const failed = createModelWebSearchBackend({ adapter: adapterWith("failed"), model: { provider_id: "openai", model_id: "gpt-test" } })
			.search({ query: "bun", domains: [], maxResults: 5 }, { signal: new AbortController().signal });
		await expect(failed).rejects.toMatchObject({ code: "web_search_backend_failed", detail: { backend_usage: expected } });
	});
});

it("allows only the active node's managed file grants under a workspace restriction", async () => {
	const cwd = tempDir();
	const scratchManager = createScratchDirectoryManager();
	const scope = scratchManager.ensureScope(nodeRunScratchScopeKey("mine"));
	const other = scratchManager.ensureScope(nodeRunScratchScopeKey("other"));
	if (!scope.runDir) throw new Error("Missing run");
	writeFileSync(join(scope.runDir, "in/data.txt"), "needle");
	const log = join(scope.spillDir, "log");
	writeFileSync(log, "needle");
	const service = createToolInvocationService({
		scratchManager,
		registry: createToolRegistry(
			createFileSystemToolHandlers({ defaultCwd: cwd }),
		),
		persistence: createInMemoryToolInvocationPersistence(),
	});
	const policy = nodePolicy({
		files: { read: { allow: ["src/**"] }, write: { allow: [] } },
	});
	let n = 0;
	const call = async (
		tool: string,
		input: Record<string, unknown>,
		effectivePolicy = policy,
	) => {
		const id = "managed_" + ++n;
		return (
			await service.execute({
				tool_id: "tool:" + tool,
				input: input as never,
				surface: "test",
				tool_invocation_id: id,
				operation_id: id,
				provenance: { node_run_id: "mine" },
				effectivePolicy,
			})
		).result;
	};
	try {
		for (const path of ["@run/in/data.txt", log])
			expect(await call("file.read", { path })).toMatchObject({ ok: true });
		for (const dir of ["@scratch", "@run/out"]) {
			const path = dir + "/a.txt";
			expect(await call("file.write", { path, content: "test" })).toMatchObject(
				{ ok: true },
			);
			expect(
				await call("file.update", {
					path,
					replacements: [{ old_text: "test", new_text: "needle" }],
				}),
			).toMatchObject({ ok: true });
		}
		for (const cwd of ["@run/in", "@scratch"]) {
			expect(
				await call("search.glob", { cwd, pattern: "*.txt" }),
			).toMatchObject({ ok: true });
			expect(await call("search.grep", { cwd, query: "needle" })).toMatchObject(
				{ ok: true, structured: { match_count: 1 } },
			);
		}
		for (const path of [
			"@run/in/new",
			log,
			join(other.scratchDir, "x"),
			".nimblings/x",
			"unapproved.txt",
		])
			expect(
				await call("file.write", { path, content: "bad", overwrite: true }),
			).toMatchObject({ ok: false });
		const unrestricted = nodePolicy({ files: { write: { allow: "*" } } });
		for (const path of [log, join(scope.runDir, "in/new")])
			expect(
				await call(
					"file.write",
					{ path, content: "bad", overwrite: true },
					unrestricted,
				),
			).toMatchObject({ ok: false });
	} finally {
		scratchManager.disposeAll();
	}
});
