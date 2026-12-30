import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { AppServerContext } from "../../../../../server/bootstrap/contextTypes";
import type { ModelSelectionDTO } from "../../../../../server/settings/modelSelectionContracts";
import {
	createWorkspaceTeammateService,
	WorkspaceTeammateServiceError,
} from "../../../../../server/settings/workspaceTeammateService";
import { createTeammateRegistry } from "../../../../../config/teammateRegistry";
import { formatTeammateDefinitionFile } from "../../../../../config/teammateDefinitionFile";

const runRoot = mkdtempSync(
	join(tmpdir(), "nimblings-workspace-teammate-service-"),
);
console.info(`SESSION-HISTORY-LIFECYCLE-001 Teammate fixture: ${runRoot}`);
afterAll(() => {
	rmSync(runRoot, { recursive: true, force: true });
	expect(existsSync(runRoot)).toBe(false);
});
let ordinal = 0;
const draft = {
	name: "Reviewer",
	description: "Reviews changes.",
	prompt: "Review carefully.",
};
const selection: ModelSelectionDTO = {
	status: "available",
	source: "current_configuration",
	scope: "agent",
	provider_id: "openai",
	model_id: "applied-agent-model",
	reasoning_effort: "high",
	effort_source: "role_configuration",
};

function fixture() {
	const projectRoot = join(runRoot, String(++ordinal));
	const registry = createTeammateRegistry();
	const onChanged = vi.fn<() => void>();
	let runtimeModelSelections: AppServerContext["runtimeModelSelections"] = {
		agent: selection,
	};
	const input = {
		projectRoot,
		registry,
		modelSelections: () => ({ runtimeModelSelections }),
		onChanged,
	};
	return {
		...input,
		input,
		service: createWorkspaceTeammateService(input),
		setSelection(value: ModelSelectionDTO) {
			runtimeModelSelections = { agent: value };
		},
	};
}

function createRequest(clientCommandId = "create_one", teammate: Record<string, unknown> = draft) {
	return {
		operation: "create" as const,
		body: { client_command_id: clientCommandId, teammate },
	};
}

async function createdId(
	service: ReturnType<typeof createWorkspaceTeammateService>,
) {
	const result = await service.mutate(createRequest());
	if (result.status !== "completed" || !result.teammate_id)
		throw new Error("Expected created Teammate");
	return result.teammate_id;
}

describe("Workspace Teammate definitions without a Session", () => {
	it("rejects impossible tool patterns at the workspace input with 400, the request path and raw value", async () => {
		const { service, onChanged } = fixture();
		await expect(service.mutate(createRequest("impossible_create", { ...draft, defaultAbilityRequest: { tools: { allow: ["file.read"] } } })))
			.rejects.toMatchObject({ statusCode: 400, code: "teammate.invalid_default_ability_request", message: expect.stringMatching(/teammate\.defaultAbilityRequest\.tools\.allow\[0\].*"file\.read"/) });
		expect(onChanged).not.toHaveBeenCalled();
		const id = await createdId(service);
		await expect(service.mutate({ operation: "update", teammateId: id, body: { client_command_id: "impossible_update", teammate: { defaultAbilityRequest: { tools: { deny: ["search"] } } } } }))
			.rejects.toMatchObject({ statusCode: 400, code: "teammate.invalid_default_ability_request", message: expect.stringContaining('"search"') });
		expect((await service.list()).teammates).toHaveLength(1);
	});

	it("maps the real registry rejection of a legacy description-only save to 400 without hiding the diagnostic", async () => {
		const { service, registry, projectRoot } = fixture();
		const id = await createdId(service);
		const created = await registry.get(projectRoot, id);
		if (!created) throw new Error("Missing created Teammate");
		writeFileSync(created.sourcePath, formatTeammateDefinitionFile({ definition: { ...created, defaultAbilityRequest: { tools: { deny: ["search"] } } } }));
		const before = readFileSync(created.sourcePath, "utf8");
		expect(await service.read(id)).toMatchObject({ teammate: { default_ability_request: { tools: { deny: ["search"] } } } });
		await expect(service.mutate({ operation: "update", teammateId: id, body: { client_command_id: "legacy_update", teammate: { description: "Changed" } } }))
			.rejects.toMatchObject({ statusCode: 400, code: "teammate.default_ability_request.invalid", message: expect.stringMatching(/default_ability_request\.tools\.deny\[0\].*"search"/) });
		expect(readFileSync(created.sourcePath, "utf8")).toBe(before);
	});

	it("round-trips finite and inherited turn limits, preserves omitted updates, and replays the reset receipt without a Session", async () => {
		const { service, input, projectRoot } = fixture();
		const id = await createdId(service);
		const update = (clientCommandId: string, teammate: object) => service.mutate({
			operation: "update", teammateId: id,
			body: JSON.parse(JSON.stringify({ client_command_id: clientCommandId, teammate })),
		});
		await update("finite", { maxTurns: 7 });
		await update("partial", { prompt: "Keep the limit" });
		expect(await service.read(id)).toMatchObject({ teammate: { max_turns: 7 } });
		for (const maxTurns of [0, 1.5]) {
			await expect(update(`invalid_${maxTurns}`, { maxTurns })).rejects.toMatchObject({ statusCode: 400 });
		}
		const reset = await update("reset", { maxTurns: null });
		expect(await update("reset", { maxTurns: null })).toBe(reset);
		const reloaded = createWorkspaceTeammateService({ ...input, registry: createTeammateRegistry() });
		const read = await reloaded.read(id);
		expect(read).toMatchObject({ teammate: { teammate_id: id, name: draft.name, prompt: "Keep the limit" } });
		if (read.status !== "ok") throw new Error("Expected reloaded Teammate");
		expect(read.teammate.max_turns).toBeUndefined();
		await update("finite_again", { maxTurns: 3 });
		expect(await reloaded.read(id)).toMatchObject({ teammate: { max_turns: 3 } });
		expect(readdirSync(join(projectRoot, ".nimblings")).sort()).toEqual([".gitignore", "teammates"]);
	});

	it("checks default ability requests with the shared parser: wrong shapes name the key, the authored alias is accepted, null clears", async () => {
		const { service, input } = fixture();
		await expect(service.mutate(createRequest("bad_shape", { ...draft, defaultAbilityRequest: { tools: { toolIds: { allow: [] } } } }))).rejects.toMatchObject({
			statusCode: 400, code: "teammate.invalid_default_ability_request", message: expect.stringContaining("teammate.defaultAbilityRequest.tools.toolIds"),
		});
		const created = await service.mutate(createRequest("alias", { ...draft, defaultAbilityRequest: { tools: { allow: [] }, mcp_servers: { allow: ["review-server"], deny: [] } } }));
		if (created.status !== "completed" || !created.teammate_id) throw new Error("Expected created Teammate");
		const id = created.teammate_id;
		expect(await service.read(id)).toMatchObject({ teammate: { default_ability_request: { tools: { allow: [] }, mcpServers: { allow: ["review-server"] } } } });
		const update = (clientCommandId: string, teammate: object) => service.mutate({ operation: "update", teammateId: id, body: JSON.parse(JSON.stringify({ client_command_id: clientCommandId, teammate })) });
		await expect(update("bad_patch", { defaultAbilityRequest: { skills: { allow: "all" } } })).rejects.toMatchObject({ statusCode: 400, code: "teammate.invalid_default_ability_request" });
		await update("keep", { description: "Still reads only." });
		expect(await service.read(id)).toMatchObject({ teammate: { default_ability_request: { tools: { allow: [] } } } });
		await update("clear", { defaultAbilityRequest: null });
		const read = await createWorkspaceTeammateService({ ...input, registry: createTeammateRegistry() }).read(id);
		if (read.status !== "ok") throw new Error("Expected reloaded Teammate");
		expect(read.teammate.default_ability_request).toBeUndefined();
	});

	it("reads an empty workspace without creating configuration or a Session", async () => {
		const { projectRoot, service } = fixture();
		expect(await service.list()).toEqual({
			status: "ok",
			default_model_selection: selection,
			teammates: [],
		});
		expect(await service.read("missing")).toEqual({
			status: "not_found",
			teammate_id: "missing",
		});
		expect(existsSync(projectRoot)).toBe(false);
	});

	it("coalesces concurrent create receipts and preserves the generated identity after restart", async () => {
		const { input, projectRoot, service, onChanged } = fixture();
		const request = createRequest();
		const [first, simultaneous] = await Promise.all([
			service.mutate(request),
			service.mutate(request),
		]);
		expect(first.status).toBe("completed");
		expect(simultaneous).toBe(first);
		expect(await service.mutate(request)).toBe(first);
		expect(onChanged).toHaveBeenCalledTimes(1);
		const restarted = createWorkspaceTeammateService({
			...input,
			registry: createTeammateRegistry(),
		});
		expect(await restarted.mutate(request)).toEqual(first);
		const listed = await restarted.list();
		expect(listed.teammates).toHaveLength(1);
		expect(listed.teammates[0]?.teammate_id).toMatch(
			/^teammate_[a-f0-9]{32}$/,
		);
		expect(readdirSync(join(projectRoot, ".nimblings")).sort()).toEqual([".gitignore", "teammates"]);
		expect(
			readdirSync(join(projectRoot, ".nimblings", "teammates")),
		).toHaveLength(1);
	});

	it("rejects changed payloads or operations reusing a request identity, including restarted creates", async () => {
		const { input, service } = fixture();
		const id = await createdId(service);
		const changed = createRequest("create_one", {
			...draft,
			prompt: "Changed instructions.",
		});
		await expect(service.mutate(changed)).rejects.toMatchObject({
			statusCode: 409,
			code: "teammate.command_conflict",
		});
		await expect(
			service.mutate({
				operation: "delete",
				teammateId: id,
				body: { client_command_id: "create_one" },
			}),
		).rejects.toMatchObject({ statusCode: 409 });
		await expect(
			createWorkspaceTeammateService({
				...input,
				registry: createTeammateRegistry(),
			}).mutate(changed),
		).rejects.toMatchObject({ statusCode: 409 });
		expect((await service.list()).teammates).toHaveLength(1);
	});

	it("preserves identity on rename and delegates normalized workspace name conflicts to the registry", async () => {
		const { service } = fixture();
		const id = await createdId(service);
		await expect(
			service.mutate(
				createRequest("duplicate", { ...draft, name: " ＲＥＶＩＥＷＥＲ " }),
			),
		).rejects.toMatchObject({
			statusCode: 409,
			code: "teammate.name.duplicate",
		});
		const update = {
			operation: "update" as const,
			teammateId: id,
			body: {
				client_command_id: "rename_one",
				teammate: {
					name: "Senior Reviewer",
					prompt: "Review the latest changes.",
				},
			},
		};
		expect(await service.mutate(update)).toEqual({
			status: "completed",
			teammate_id: id,
		});
		expect(
			await service.mutate({
				...update,
				body: {
					teammate: {
						prompt: "Review the latest changes.",
						name: "Senior Reviewer",
					},
					client_command_id: "rename_one",
				},
			}),
		).toEqual({ status: "completed", teammate_id: id });
		const read = await service.read(id);
		expect(read).toMatchObject({
			status: "ok",
			teammate: {
				teammate_id: id,
				name: "Senior Reviewer",
				prompt: "Review the latest changes.",
				project_relative_path: `.nimblings/teammates/${id}.md`,
			},
		});
		if (read.status !== "ok") throw new Error("Expected Teammate");
		expect(read.teammate).not.toHaveProperty("participation");
		expect(read.teammate).not.toHaveProperty("runtime_actor");
		expect(read).not.toHaveProperty("session_id");
	});

	it("reads the latest applied model selection while retaining definition overrides", async () => {
		const { service, setSelection } = fixture();
		const id = await createdId(service);
		setSelection({
			...selection,
			model_id: "new-applied-model",
			reasoning_effort: "xhigh",
		});
		expect(await service.read(id)).toMatchObject({
			teammate: {
				model_selection: {
					model_id: "new-applied-model",
					reasoning_effort: "xhigh",
				},
			},
		});
		await service.mutate({
			operation: "update",
			teammateId: id,
			body: {
				client_command_id: "override",
				teammate: { model: "teammate-model", reasoningEffort: "max" },
			},
		});
		expect(await service.list()).toMatchObject({
			default_model_selection: {
				model_id: "new-applied-model",
				reasoning_effort: "xhigh",
			},
			teammates: [
				{
					model_selection: {
						model_id: "teammate-model",
						reasoning_effort: "max",
						effort_source: "teammate",
					},
				},
			],
		});
		setSelection({
			...selection,
			provider_id: "anthropic",
			reasoning_effort: null,
			effort_source: "provider_default",
		});
		expect(await service.read(id)).toMatchObject({
			teammate: {
				model_selection: {
					provider_id: "anthropic",
					model_id: "teammate-model",
					reasoning_effort: "max",
					effort_source: "teammate",
				},
			},
		});
	});

	it("round-trips advanced definition fields and freezes DTOs without freezing registry data", async () => {
		const { service, registry, projectRoot } = fixture();
		await service.mutate({
			...createRequest(),
			body: {
				client_command_id: "advanced",
				teammate: {
					...draft,
					reasoningEffort: "none",
					maxTurns: 7,
					tags: ["review"],
					ui: { color: "blue", icon: "ladybug" },
					defaultAbilityRequest: {
						tools: { allow: ["tool:read"], deny: ["tool:write"] },
						skills: { allow: "*" },
						mcpServers: { deny: ["private"] },
					},
				},
			},
		});
		const definitions = await registry.list(projectRoot);
		for (const icon of ["fox", "missing"]) {
			await expect(service.mutate({ operation: "update", teammateId: definitions[0].id,
				body: { client_command_id: `invalid_${icon}`, teammate: { ui: { icon } } } })).rejects.toThrow(/not a catalog avatar/);
		}
		expect((await registry.list(projectRoot))[0].ui).toEqual({ color: "blue", icon: "ladybug" });
		vi.spyOn(registry, "list").mockResolvedValue(definitions);
		const result = await service.list();
		expect(result.teammates[0]).toMatchObject({
			reasoning_effort: "none",
			max_turns: 7,
			tags: ["review"],
			ui: { color: "blue", icon: "ladybug" },
			default_ability_request: {
				tools: { allow: ["tool:read"], deny: ["tool:write"] },
				skills: { allow: "*" },
				mcpServers: { deny: ["private"] },
			},
		});
		expect(Object.isFrozen(result)).toBe(true);
		expect(Object.isFrozen(result.teammates[0]?.tags)).toBe(true);
		expect(Object.isFrozen(definitions[0]?.tags)).toBe(false);
		definitions[0]?.tags?.push("registry-only");
		expect(result.teammates[0]?.tags).toEqual(["review"]);
	});

	it("rejects unknown, malformed and identity fields before any definition write", async () => {
		const { service, projectRoot, onChanged } = fixture();
		const invalidBodies: unknown[] = [
			null,
			{ client_command_id: " ../bad", teammate: draft },
			{ client_command_id: "invalid", teammate: draft, session_id: "fake" },
			{
				client_command_id: "invalid",
				teammate: { ...draft, id: "user_owned" },
			},
			{ client_command_id: "invalid", teammate: { ...draft, name: "  " } },
			{ client_command_id: "invalid", teammate: { ...draft, maxTurns: 0 } },
			{ client_command_id: "invalid", teammate: { ...draft, maxTurns: 1.5 } },
			{ client_command_id: "invalid", teammate: { ...draft, maxTurns: null } },
			{
				client_command_id: "invalid",
				teammate: { ...draft, reasoningEffort: "made_up" },
			},
			{
				client_command_id: "invalid",
				teammate: { ...draft, ui: { icon: "ladybug", unsafe: true } },
			},
		];
		for (const body of invalidBodies)
			await expect(
				service.mutate({ operation: "create", body }),
			).rejects.toMatchObject({
				statusCode: 400,
				code: "teammate.invalid_request",
			});
		// The ability field is checked by the shared parser, so its 400 names the path and the accepted shape.
		await expect(service.mutate({ operation: "create", body: { client_command_id: "invalid", teammate: { ...draft, defaultAbilityRequest: { tools: { allow: 4 } } } } }))
			.rejects.toMatchObject({ statusCode: 400, code: "teammate.invalid_default_ability_request", message: expect.stringContaining("teammate.defaultAbilityRequest.tools.allow") });
		expect(existsSync(projectRoot)).toBe(false);
		expect(onChanged).not.toHaveBeenCalled();
		const id = await createdId(service);
		for (const extra of [
			{ id: "changed" },
			{ sourcePath: "outside" },
			{ projectRoot: "outside" },
		]) {
			await expect(
				service.mutate({
					operation: "update",
					teammateId: id,
					body: {
						client_command_id: "invalid_update",
						teammate: { ...extra, prompt: "New" },
					},
				}),
			).rejects.toMatchObject({ statusCode: 400 });
		}
		await expect(service.read("../outside")).rejects.toMatchObject({
			statusCode: 400,
		});
		expect(await service.read(id)).toMatchObject({
			teammate: { prompt: draft.prompt },
		});
	});

	it("creates, updates, refreshes and deletes without a Session and notifies each change", async () => {
		const { service, projectRoot, onChanged } = fixture();
		expect(existsSync(projectRoot)).toBe(false);
		const id = await createdId(service);
		await service.mutate({
			operation: "update",
			teammateId: id,
			body: {
				client_command_id: "update",
				teammate: { description: "Updated description." },
			},
		});
		await service.mutate({
			operation: "refresh",
			body: { client_command_id: "refresh" },
		});
		await service.mutate({
			operation: "delete",
			teammateId: id,
			body: { client_command_id: "delete" },
		});
		expect(onChanged).toHaveBeenCalledTimes(4);
	});

	it("replays a successful delete receipt and reports genuinely missing updates/deletes", async () => {
		const { input, service } = fixture();
		const id = await createdId(service);
		const request = {
			operation: "delete" as const,
			teammateId: id,
			body: { client_command_id: "delete" },
		};
		const deleted = await service.mutate(request);
		expect(await service.mutate(request)).toBe(deleted);
		expect(await service.read(id)).toEqual({
			status: "not_found",
			teammate_id: id,
		});
		await expect(
			createWorkspaceTeammateService(input).mutate(request),
		).rejects.toMatchObject({ statusCode: 404, code: "teammate.not_found" });
		await expect(
			service.mutate({
				operation: "update",
				teammateId: id,
				body: {
					client_command_id: "missing_update",
					teammate: { name: "Missing" },
				},
			}),
		).rejects.toMatchObject({ statusCode: 404 });
	});

	it("bounds unexpected errors without claiming an ambiguous write did not happen", async () => {
		const { input, service, registry, projectRoot } = fixture();
		const realCreate = registry.create.bind(registry);
		vi.spyOn(registry, "create").mockImplementationOnce(async (...args) => {
			await realCreate(...args);
			throw new Error("private path /credentials secret token");
		});
		await expect(service.mutate(createRequest())).rejects.toMatchObject({
			statusCode: 500,
			code: "teammate.operation_failed",
			message:
				"The Teammate operation could not be confirmed. Refresh the definitions before retrying.",
		});
		expect(await registry.list(projectRoot)).toHaveLength(1);
		await expect(
			createWorkspaceTeammateService({
				...input,
				registry: createTeammateRegistry(),
			}).mutate(createRequest()),
		).resolves.toMatchObject({ status: "completed" });
		expect(await registry.list(projectRoot)).toHaveLength(1);
		vi.spyOn(registry, "list").mockRejectedValue(new Error("private token"));
		await expect(service.list()).rejects.toBeInstanceOf(
			WorkspaceTeammateServiceError,
		);
		await expect(service.list()).rejects.toMatchObject({
			statusCode: 500,
			code: "teammate.operation_failed",
		});
	});

	it("preserves a committed receipt when the change notification throws", async () => {
		const { service, onChanged } = fixture();
		onChanged.mockImplementation(() => {
			throw new Error("notification unavailable");
		});
		const result = await service.mutate(createRequest());
		expect(result.status).toBe("completed");
		expect(await service.mutate(createRequest())).toBe(result);
		expect(onChanged).toHaveBeenCalledTimes(1);
		expect((await service.list()).teammates).toHaveLength(1);
	});
});
