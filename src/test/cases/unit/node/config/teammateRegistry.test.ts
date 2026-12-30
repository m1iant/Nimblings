import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createTeammateRegistry } from "../../../../../config/teammateRegistry";
import { formatTeammateDefinitionFile } from "../../../../../config/teammateDefinitionFile";
import { MODEL_REASONING_EFFORTS } from "../../../../../core";
import { TEAMMATE_ICONS, teammateIconMeaning, defaultTeammateIcon, pickTeammateIcon } from "../../../../../teammateIcons";
import type { TeammateMutationContext } from "../../../../../config/teammateRegistry";

const runRoot = mkdtempSync(join(tmpdir(), "nimblings-teammate-editor-"));
console.info(`TEAMMATE-EDITOR-SIMPLIFY-001 fixture root: ${runRoot}`);
afterAll(() => rmSync(runRoot, { recursive: true, force: true }));
let ordinal = 0;
function fixture() {
	const projectRoot = join(runRoot, String(++ordinal));
	const ctx: TeammateMutationContext = {
		projectRoot,
		sessionId: "session_one",
		clientCommandId: "create_one",
	};
	return { projectRoot, ctx, registry: createTeammateRegistry() };
}
const draft = {
	name: "Reviewer",
	description: "Reviews changes.",
	prompt: "Review carefully.",
};

describe("Teammate identity and names", () => {
	it("persists shared and automatic icons, and rejects invalid choices without rewriting the definition", async () => {
		const { projectRoot, registry, ctx } = fixture();
		const created = await registry.create({ projectRoot, ...draft, ui: { color: "blue", icon: "ladybug" } }, ctx);
		expect(readFileSync(created.sourcePath, "utf8")).toContain("icon: ladybug");
		expect((await createTeammateRegistry().get(projectRoot, created.id))?.ui).toEqual({ color: "blue", icon: "ladybug" });
		const before = readFileSync(created.sourcePath, "utf8");
		for (const icon of ["fox", "unknown", "https://example.com/avatar", "../cat"]) {
			await expect(registry.update({ projectRoot, id: created.id, patch: { ui: { icon } } }, ctx)).rejects.toThrow(/ui.icon/);
			expect(readFileSync(created.sourcePath, "utf8")).toBe(before);
			await expect(registry.create({ projectRoot, ...draft, id: `bad_${icon.replace(/[^a-z]/g, "")}`, name: "Invalid", ui: { icon } }, ctx)).rejects.toThrow(/ui.icon/);
		}
		const changed = await registry.update({ projectRoot, id: created.id, patch: { ui: { color: "blue", icon: "caterpillar" } } }, ctx);
		expect((await createTeammateRegistry().get(projectRoot, changed.id))?.ui).toEqual({ color: "blue", icon: "caterpillar" });
		const automatic = await registry.create({ projectRoot, ...draft, name: "Automatic", id: "auto" }, ctx);
		expect(automatic.ui?.icon).toBeTruthy();
		expect(readFileSync(automatic.sourcePath, "utf8")).toContain(`icon: ${automatic.ui?.icon}`);
		expect((await createTeammateRegistry().get(projectRoot, automatic.id))?.ui).toEqual(automatic.ui);
	});

	it("keeps an existing Teammate available when its saved avatar was removed", async () => {
		const { projectRoot, registry } = fixture();
		const root = join(projectRoot, ".nimblings", "teammates");
		mkdirSync(root, { recursive: true });
		const file = join(root, "legacy.md");
		const text = formatTeammateDefinitionFile({ definition: { ...draft, id: "legacy", ui: { color: "blue", icon: "fox" } } });
		writeFileSync(file, text);
		expect(await registry.get(projectRoot, "legacy")).toMatchObject({ id: "legacy", prompt: draft.prompt, ui: { color: "blue" } });
		expect((await registry.get(projectRoot, "legacy"))?.ui?.icon).toBeUndefined();
		expect(readFileSync(file, "utf8")).toBe(text);
	});

	it("picks avatars inside the serialized mutation: concurrent creates of one meaning never share one, and an old file counts with its shown avatar", async () => {
		const { projectRoot, registry, ctx } = fixture();
		const root = join(projectRoot, ".nimblings", "teammates");
		mkdirSync(root, { recursive: true });
		writeFileSync(join(root, "legacy.md"), formatTeammateDefinitionFile({ definition: { ...draft, id: "legacy", name: "Legacy" } }));
		const shown = defaultTeammateIcon("legacy");
		const meaning = teammateIconMeaning(shown) ?? "";
		const others = TEAMMATE_ICONS.filter(icon => icon.meaning === meaning && icon.id !== shown).map(icon => icon.id);
		const ids = others.map((_, index) => `same_role_${index}`);
		const created = await Promise.all(ids.map(id =>
			registry.create({ projectRoot, ...draft, id, name: id, iconMeaning: meaning }, { ...ctx, clientCommandId: id })));
		expect(created.map(teammate => teammate.ui?.icon).sort()).toEqual([...others].sort());
		for (const teammate of created) expect(readFileSync(teammate.sourcePath, "utf8")).toContain(`icon: ${teammate.ui?.icon}`);
		expect((await registry.get(projectRoot, "legacy"))?.ui).toBeUndefined();
		await expect(registry.create({ projectRoot, ...draft, id: "unknown_meaning", name: "Unknown", iconMeaning: "qa" }, ctx)).rejects.toThrow(/implement \(Implement, write code\)/);
		expect(await registry.get(projectRoot, "unknown_meaning")).toBeNull();
	});

	it("clears an authored turn limit on explicit inheritance while omitted partial updates retain it", async () => {
		const { projectRoot, registry, ctx } = fixture();
		const created = await registry.create({ projectRoot, ...draft }, ctx);
		expect(created.maxTurns).toBeUndefined();
		const finite = await registry.update({ projectRoot, id: created.id, patch: { maxTurns: 7 } }, ctx);
		expect(finite.maxTurns).toBe(7);
		await registry.update({ projectRoot, id: created.id, patch: { description: "Updated description" } }, ctx);
		expect((await createTeammateRegistry().get(projectRoot, created.id))?.maxTurns).toBe(7);
		for (const maxTurns of [0, 1.5]) {
			await expect(registry.update({ projectRoot, id: created.id, patch: { maxTurns } }, ctx)).rejects.toThrow();
			expect((await registry.get(projectRoot, created.id))?.maxTurns).toBe(7);
		}
		const inherited = await registry.update({ projectRoot, id: created.id, patch: { maxTurns: null } }, ctx);
		expect(inherited).toMatchObject({ id: created.id, name: created.name, sourcePath: created.sourcePath, prompt: created.prompt });
		expect(inherited.maxTurns).toBeUndefined();
		expect(readFileSync(created.sourcePath, "utf8")).not.toContain("max_turns");
		expect((await createTeammateRegistry().get(projectRoot, created.id))?.maxTurns).toBeUndefined();
		await registry.update({ projectRoot, id: created.id, patch: { maxTurns: 3 } }, ctx);
		expect((await createTeammateRegistry().get(projectRoot, created.id))?.maxTurns).toBe(3);
	});

	it.each([" custom-model ", "   "])("keeps retry identity after normalizing model %j on disk", async (model) => {
		const { projectRoot, registry, ctx } = fixture();
		const input = { projectRoot, ...draft, model };
		const created = await registry.create(input, ctx);
		expect(created.model).toBe(model.trim() || undefined);
		expect(await createTeammateRegistry().create(input, ctx)).toEqual(created);
		expect(await registry.list(projectRoot)).toHaveLength(1);
	});
	it("keeps a retried create's avatar after another Teammate took an avatar of its meaning", async () => {
		// The ID is generated; for about one ID in twelve no single taken avatar changes the pick, so take another.
		for (let attempt = 0; attempt < 10; attempt++) {
			const { projectRoot, registry, ctx } = fixture();
			const input = { projectRoot, ...draft, iconMeaning: "test" as const };
			const created = await registry.create(input, ctx);
			const mine = created.ui?.icon;
			// An avatar whose loss would make a fresh pick for this Teammate choose another one.
			const taken = TEAMMATE_ICONS.filter((icon) => icon.meaning === "test" && icon.id !== mine)
				.map((icon) => icon.id)
				.find((icon) => pickTeammateIcon({ teammateId: created.id, meaning: "test", used: new Set([icon]) }) !== mine);
			if (!taken) continue;
			await registry.create({ projectRoot, ...draft, id: "other", name: "Other", ui: { icon: taken } }, { ...ctx, clientCommandId: "other" });
			expect(await createTeammateRegistry().create(input, ctx)).toEqual(created);
			return;
		}
		throw new Error("no generated ID made the taken avatar matter");
	});
	it("generates a stable identity, retries after reloading, and preserves it on rename", async () => {
		const { projectRoot, registry, ctx } = fixture();
		const created = await registry.create({ projectRoot, ...draft }, ctx);
		expect(created.id).toMatch(/^teammate_[a-f0-9]{32}$/);
		const reloaded = createTeammateRegistry();
		expect(await reloaded.create({ projectRoot, ...draft }, ctx)).toEqual(
			created,
		);
		expect(await reloaded.list(projectRoot)).toHaveLength(1);
		await expect(
			reloaded.create(
				{ projectRoot, ...draft, prompt: "A different request." },
				ctx,
			),
		).rejects.toMatchObject({ name: "teammate.create_request_conflict" });
		const renamed = await registry.update(
			{ projectRoot, id: created.id, patch: { name: "Senior Reviewer" } },
			ctx,
		);
		expect(renamed.id).toBe(created.id);
		expect(renamed.sourcePath).toBe(created.sourcePath);
		expect(renamed.prompt).toBe(created.prompt);
	});

	it("scopes generated IDs by project and Session while preserving explicit authored IDs", async () => {
		const { projectRoot, registry, ctx } = fixture();
		const one = await registry.create({ projectRoot, ...draft }, ctx);
		const two = await registry.create(
			{ projectRoot, ...draft, name: "Writer" },
			{ ...ctx, sessionId: "session_two" },
		);
		const three = await registry.create(
			{ projectRoot: `${projectRoot}-other`, ...draft },
			ctx,
		);
		expect(new Set([one.id, two.id, three.id]).size).toBe(3);
		const authored = await registry.create(
			{ projectRoot, ...draft, id: "author_old", name: "Author" },
			ctx,
		);
		expect(authored.id).toBe("author_old");
		await expect(
			registry.create(
				{ projectRoot, ...draft, id: "author_old", name: "Author" },
				ctx,
			),
		).rejects.toMatchObject({ name: "teammate.id.duplicate" });
	});

	it("rejects trimmed, case-normalized and Unicode-compatible duplicate names on create and rename", async () => {
		const { projectRoot, registry, ctx } = fixture();
		await registry.create({ projectRoot, ...draft, id: "reviewer" }, ctx);
		for (const name of [" reviewer ", "REVIEWER", "Ｒｅｖｉｅｗｅｒ"]) {
			await expect(
				registry.create({ projectRoot, ...draft, id: "other", name }, ctx),
			).rejects.toMatchObject({ name: "teammate.name.duplicate" });
		}
		const writer = await registry.create(
			{ projectRoot, ...draft, id: "writer", name: "Writer" },
			ctx,
		);
		await expect(
			registry.update(
				{ projectRoot, id: writer.id, patch: { name: " Reviewer " } },
				ctx,
			),
		).rejects.toMatchObject({ name: "teammate.name.duplicate" });
		expect(await registry.get(projectRoot, "writer")).toEqual(writer);
		expect(
			await registry.update(
				{ projectRoot, id: "reviewer", patch: { name: "REVIEWER" } },
				ctx,
			),
		).toMatchObject({ id: "reviewer", name: "REVIEWER" });
	});

	it("reports loaded conflicts without losing definitions and permits an explicit rename repair", async () => {
		const { projectRoot, registry, ctx } = fixture();
		const root = join(projectRoot, ".nimblings", "teammates");
		mkdirSync(root, { recursive: true });
		for (const id of ["first", "second"]) {
			writeFileSync(
				join(root, `${id}.md`),
				formatTeammateDefinitionFile({ definition: { ...draft, id } }),
			);
		}
		const snapshot = await registry.load(projectRoot);
		expect(snapshot.teammates.map((teammate) => teammate.id)).toEqual([
			"first",
			"second",
		]);
		expect(snapshot.diagnostics).toMatchObject([
			{ code: "teammate.name.duplicate", teammate_id: "second" },
		]);
		expect(await registry.get(projectRoot, "second")).toMatchObject({
			id: "second",
			prompt: draft.prompt,
		});
		await registry.update(
			{ projectRoot, id: "second", patch: { name: "Editor" } },
			ctx,
		);
		expect((await registry.load(projectRoot)).diagnostics).toEqual([]);
		expect(
			(await registry.list(projectRoot)).map((teammate) => teammate.name),
		).toEqual(["Reviewer", "Editor"]);
	});

	it("does not overwrite an invalid existing authored file", async () => {
		const { projectRoot, registry, ctx } = fixture();
		const root = join(projectRoot, ".nimblings", "teammates");
		mkdirSync(root, { recursive: true });
		const path = join(root, "existing.md");
		writeFileSync(path, "Incomplete authored definition\n");
		await expect(
			registry.create({ projectRoot, ...draft, id: "existing" }, ctx),
		).rejects.toMatchObject({ code: "EEXIST" });
		expect(readFileSync(path, "utf8")).toBe("Incomplete authored definition\n");
	});

	it("serializes concurrent create and rename through separate registry instances sharing a project", async () => {
		const { projectRoot, registry, ctx } = fixture();
		const other = createTeammateRegistry();
		const createResults = await Promise.allSettled([
			registry.create({ projectRoot, ...draft, id: "first" }, ctx),
			other.create(
				{ projectRoot, ...draft, id: "second", name: " reviewer " },
				ctx,
			),
		]);
		expect(createResults.map((result) => result.status)).toEqual([
			"fulfilled",
			"rejected",
		]);
		await registry.create(
			{ projectRoot, ...draft, id: "second", name: "Writer" },
			ctx,
		);
		const renameResults = await Promise.allSettled([
			registry.update(
				{ projectRoot, id: "first", patch: { name: "Shared" } },
				ctx,
			),
			other.update(
				{ projectRoot, id: "second", patch: { name: " shared " } },
				ctx,
			),
		]);
		expect(renameResults.map((result) => result.status)).toEqual([
			"fulfilled",
			"rejected",
		]);
		const mixedResults = await Promise.allSettled([
			registry.update(
				{ projectRoot, id: "first", patch: { name: "Target" } },
				ctx,
			),
			other.create({ projectRoot, ...draft, id: "third", name: "TARGET" }, ctx),
		]);
		expect(mixedResults.map((result) => result.status)).toEqual([
			"fulfilled",
			"rejected",
		]);
		expect((await registry.load(projectRoot)).diagnostics).toEqual([]);
	});

	it("settles simultaneous retries into the same definition", async () => {
		const { projectRoot, registry, ctx } = fixture();
		const results = await Promise.all([
			registry.create({ projectRoot, ...draft }, ctx),
			createTeammateRegistry().create({ projectRoot, ...draft }, ctx),
		]);
		expect(results[0]).toEqual(results[1]);
		expect(await registry.list(projectRoot)).toHaveLength(1);
	});

	it.each(["inherit", ...MODEL_REASONING_EFFORTS] as const)(
		"round-trips the supported %s effort through file creation, update and reload",
		async (effort) => {
			const { projectRoot, registry, ctx } = fixture();
			const teammate = await registry.create(
				{ projectRoot, ...draft, reasoningEffort: effort },
				ctx,
			);
			expect(
				await createTeammateRegistry().get(projectRoot, teammate.id),
			).toMatchObject({ reasoningEffort: effort });
			await registry.update(
				{
					projectRoot,
					id: teammate.id,
					patch: { reasoningEffort: "inherit" },
				},
				ctx,
			);
			expect(
				await registry.update(
					{ projectRoot, id: teammate.id, patch: { reasoningEffort: effort } },
					ctx,
				),
			).toMatchObject({ reasoningEffort: effort });
		},
	);
});

describe("Teammate default ability request", () => {
	it.each(["allow", "deny"] as const)("rejects impossible tools %s on direct create without creating a file", async (field) => {
		const { projectRoot, registry, ctx } = fixture();
		await expect(registry.create({ projectRoot, ...draft, id: "impossible", defaultAbilityRequest: { tools: { [field]: ["file.read"] } } }, ctx))
			.rejects.toMatchObject({ name: "teammate.default_ability_request.invalid", message: expect.stringContaining(`default_ability_request.tools.${field}[0]`) });
		expect(await registry.get(projectRoot, "impossible")).toBeNull();
	});

	it("rejects impossible tools on direct update and preserves the saved bytes", async () => {
		const { projectRoot, registry, ctx } = fixture();
		const created = await registry.create({ projectRoot, ...draft, id: "reader" }, ctx);
		const before = readFileSync(created.sourcePath, "utf8");
		await expect(registry.update({ projectRoot, id: created.id, patch: { defaultAbilityRequest: { tools: { deny: ["search"] } } } }, ctx))
			.rejects.toMatchObject({ name: "teammate.default_ability_request.invalid", message: expect.stringContaining('"search"') });
		expect(readFileSync(created.sourcePath, "utf8")).toBe(before);
	});

	it("loads manually written short-name policies through all registry reads", async () => {
		const { projectRoot, registry, ctx } = fixture();
		const root = join(projectRoot, ".nimblings", "teammates");
		mkdirSync(root, { recursive: true });
		writeFileSync(join(root, "legacy.md"), ["---", "schema_version: 1", "id: legacy", "name: Legacy", "description: Old definition", "default_ability_request:", "  tools:", "    deny: [search]", "---", "Review.", ""].join("\n"));
		const expected = { tools: { deny: ["search"] } };
		expect((await registry.load(projectRoot)).byId.get("legacy")?.defaultAbilityRequest).toEqual(expected);
		expect((await registry.get(projectRoot, "legacy"))?.defaultAbilityRequest).toEqual(expected);
		await registry.refresh({ projectRoot, mode: "read_only_diagnostics" }, ctx);
		expect((await registry.get(projectRoot, "legacy"))?.defaultAbilityRequest).toEqual(expected);
		expect(await registry.resolveRefs({ projectRoot, refs: [{ teammateId: "legacy" }] })).toMatchObject({ ok: true, refs: [{ teammateId: "legacy" }], diagnostics: [] });
	});

	it("rejects a description-only save of an old impossible policy, but permits clearing it", async () => {
		const { projectRoot, registry, ctx } = fixture();
		const root = join(projectRoot, ".nimblings", "teammates");
		mkdirSync(root, { recursive: true });
		const path = join(root, "legacy.md");
		writeFileSync(path, formatTeammateDefinitionFile({ definition: { ...draft, id: "legacy", defaultAbilityRequest: { tools: { deny: ["search"] } } } }));
		const before = readFileSync(path, "utf8");
		await expect(registry.update({ projectRoot, id: "legacy", patch: { description: "Changed description" } }, ctx))
			.rejects.toMatchObject({ name: "teammate.default_ability_request.invalid", message: expect.stringContaining("default_ability_request.tools.deny[0]") });
		expect(readFileSync(path, "utf8")).toBe(before);
		expect((await registry.update({ projectRoot, id: "legacy", patch: { defaultAbilityRequest: null } }, ctx)).defaultAbilityRequest).toBeUndefined();
	});

	it("keeps valid mixed tool patterns, empty lists and bare MCP server names writable", async () => {
		const { projectRoot, registry, ctx } = fixture();
		const request = { tools: { allow: ["*", "tool:*", "tool:sleep", "mcp:*", "mcp:github.search", "mcp:github.*", "*.search", "*search", "m*", "t*"], deny: ["tool:file.write"] }, mcpServers: { allow: ["github"], deny: ["review-server"] }, skills: { allow: ["review"] } };
		const created = await registry.create({ projectRoot, ...draft, defaultAbilityRequest: request }, ctx);
		expect((await registry.get(projectRoot, created.id))?.defaultAbilityRequest).toEqual(request);
		expect((await registry.update({ projectRoot, id: created.id, patch: { defaultAbilityRequest: { tools: { allow: [], deny: [] } } } }, ctx)).defaultAbilityRequest).toEqual({ tools: { allow: [] } });
		expect((await registry.update({ projectRoot, id: created.id, patch: { defaultAbilityRequest: { tools: { allow: "*" } } } }, ctx)).defaultAbilityRequest).toEqual({ tools: { allow: "*" } });
	});

	it("rejects the RequestedAbilityPolicy shape with a named key, loads the authored shape, and clears it on null", async () => {
		const { projectRoot, registry, ctx } = fixture();
		const root = join(projectRoot, ".nimblings", "teammates");
		mkdirSync(root, { recursive: true });
		writeFileSync(join(root, "wrong.md"), ["---", "schema_version: 1", "id: wrong", "name: Wrong shape", "description: Authored like a policy.",
			"default_ability_request:", "  id: readonly_policy", "  tools:", "    toolIds:", "      allow: [tool:file.read]", "---", "Read only.", ""].join("\n"));
		writeFileSync(join(root, "strict.md"), ["---", "schema_version: 1", "id: strict", "name: Strict reader", "description: Reads only.",
			"default_ability_request:", "  tools:", "    allow: [tool:file.read, tool:search.grep]", "  mcp_servers:", "    allow: [review-server]", "    deny: []", "---", "Read only.", ""].join("\n"));
		const snapshot = await registry.load(projectRoot);
		expect(snapshot.byId.has("wrong")).toBe(false);
		const diagnostic = snapshot.diagnostics.find((item) => item.code === "teammate.default_ability_request.invalid");
		expect(diagnostic?.path).toBe(join(root, "wrong.md"));
		expect(diagnostic?.message).toContain("default_ability_request.id is not a section");
		expect(diagnostic?.message).toContain("tools, skills and mcp_servers");
		expect(snapshot.byId.get("strict")?.defaultAbilityRequest).toEqual({ tools: { allow: ["tool:file.read", "tool:search.grep"] }, mcpServers: { allow: ["review-server"] } });
		// The API shape (mcpServers) round-trips to the authored file as mcp_servers.
		const created = await registry.create({ projectRoot, ...draft, id: "api", name: "Api", defaultAbilityRequest: { tools: { deny: ["tool:shell.exec"] }, mcpServers: { allow: "*" } } }, ctx);
		expect(created.defaultAbilityRequest).toEqual({ tools: { deny: ["tool:shell.exec"] }, mcpServers: { allow: "*" } });
		expect(readFileSync(join(root, "api.md"), "utf8")).toContain("mcp_servers:");
		await expect(registry.create({ projectRoot, ...draft, id: "bad", name: "Bad", defaultAbilityRequest: { tools: { toolIds: { allow: [] } } } as never }, ctx))
			.rejects.toMatchObject({ message: expect.stringContaining("default_ability_request.tools.toolIds") });
		const cleared = await registry.update({ projectRoot, id: "api", patch: { defaultAbilityRequest: null } }, ctx);
		expect(cleared.defaultAbilityRequest).toBeUndefined();
		expect(readFileSync(join(root, "api.md"), "utf8")).not.toContain("default_ability_request");
		const kept = await registry.update({ projectRoot, id: "strict", patch: { description: "Still reads only." } }, ctx);
		expect(kept.defaultAbilityRequest).toEqual({ tools: { allow: ["tool:file.read", "tool:search.grep"] }, mcpServers: { allow: ["review-server"] } });
	});
});

it("updates and deletes only the active local override, then reveals the team role", async () => {
	const { projectRoot, registry, ctx } = fixture();
	const team = await registry.create({ projectRoot, id: "reviewer", ...draft }, ctx);
	const dir = join(projectRoot, ".nimblings/teammates.local");
	mkdirSync(dir);
	const local = join(dir, "reviewer.md");
	writeFileSync(local, formatTeammateDefinitionFile({ definition: { ...draft, id: team.id, prompt: "Personal" } }));
	expect(await registry.list(projectRoot)).toMatchObject([{ sourcePath: local, prompt: "Personal" }]);
	await registry.update({ projectRoot, id: team.id, patch: { prompt: "Updated" } }, ctx);
	expect(readFileSync(local, "utf8")).toContain("Updated");
	expect(readFileSync(team.sourcePath, "utf8")).toContain(draft.prompt);
	await registry.delete({ projectRoot, id: team.id }, ctx);
	expect((await registry.get(projectRoot, team.id))?.sourcePath).toBe(team.sourcePath);
});
