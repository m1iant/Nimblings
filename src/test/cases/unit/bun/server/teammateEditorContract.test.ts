import { describe, expect, it } from "vitest";
import {
	patchTeammateUpdateRoute,
	postTeammateCreateRoute,
} from "../../../../../server/settings/teammateCommands";
import { createTeammateRegistry } from "../../../../../config/teammateRegistry";
import { teammateIconMeaning } from "../../../../../teammateIcons";
import { MODEL_REASONING_EFFORTS } from "../../../../../core";
import { createAppServerContextWithoutCaptain } from "../../../../../server/bootstrap/createAppServerContext";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { createDeterministicClock, createDeterministicIdSource } from "../../../../support";
import type { JsonValue } from "../../../../../core";
import type { TeammateRegistry } from "../../../../../config";
import { applyQueuedCommand, ensureCaptainActorConversation, startTurn, submitCommand } from "../../../../../storage";
import {
	createTeammateAppServerContext,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

type TempSessionDb = Awaited<ReturnType<typeof openTempSessionDb>>;

/** Runs Teammate tools through the actual AppServer capability as the Captain actor of one admitted Turn. */
function captainTeammateTools(db: TempSessionDb, registry: TeammateRegistry, name: string) {
	const clock = createDeterministicClock({ now: "2026-09-23T12:00:00.000Z", step_ms: 1 });
	ensureCaptainActorConversation(db, { conversation_id: "conversation_captain", created_at: clock.tick() });
	const admitted = submitCommand(db, {
		client_command_id: name, command_type: "captain.send_message", conversation_id: "conversation_captain",
		input: { text: "Update Teammate definition" },
		server_ids: { command_id: `command_${name}`, input_item_id: `item_${name}` }, now: clock.tick(),
	});
	if (admitted.kind !== "accepted") throw new Error("Expected accepted fixture command");
	const turnId = `turn_${name}`;
	applyQueuedCommand(db, admitted.command.command_id, { turn_id: turnId }, clock.tick());
	const context = createAppServerContextWithoutCaptain({
		db, sessionId: db.session.session_id,
		ids: createDeterministicIdSource(name), now: () => clock.tick(),
		model: { provider_id: "fake", model_id: "unused" }, adapter: new FakeProviderAdapter({ scripts: [] }),
		shellRuntime: "disabled", teammateRegistry: registry,
	});
	const service = context.toolInvocationService;
	if (!service) throw new Error("Missing tool invocation service");
	return (toolId: string, input: JsonValue) => {
		startTurn(db, turnId, clock.tick());
		return service.execute({ tool_id: toolId, input, surface: "test", provenance: { actor_id: "actor_captain", conversation_id: "conversation_captain", turn_id: turnId } });
	};
}

describe("Teammate editor route and file contract", () => {
	it("rejects impossible tool patterns on Session create and update with the payload path", async () => {
		const db = await openTempSessionDb();
		const registry = createTeammateRegistry();
		const context = createTeammateAppServerContext(db, registry);
		const params = { sessionId: context.sessionId, teammateId: "pattern_reader" };
		const payload = { id: params.teammateId, name: "Reader", description: "Reads", prompt: "Read", requested_by: { actor_id: "actor_captain" } };
		expect(await postTeammateCreateRoute(context, params, { client_command_id: "impossible_create", payload: { ...payload, default_ability_request: { tools: { allow: ["file.read"] } } } }))
			.toMatchObject({ http_status: 400, body: { code: "invalid_default_ability_request", message: expect.stringContaining("payload.default_ability_request.tools.allow[0]") } });
		expect(await registry.get(db.session.project_root, params.teammateId)).toBeNull();
		expect((await postTeammateCreateRoute(context, params, { client_command_id: "valid_create", payload })).body.status).toBe("completed");
		expect(await patchTeammateUpdateRoute(context, params, { client_command_id: "impossible_update", payload: { requested_by: payload.requested_by, default_ability_request: { tools: { deny: ["search"] } } } }))
			.toMatchObject({ http_status: 400, body: { code: "invalid_default_ability_request", message: expect.stringContaining('"search"') } });
		expect((await registry.get(db.session.project_root, params.teammateId))?.defaultAbilityRequest).toBeUndefined();
	});

	it("returns a trusted input error for an impossible Teammate tool policy before saving a definition", async () => {
		const db = await openTempSessionDb();
		const registry = createTeammateRegistry();
		const invoke = captainTeammateTools(db, registry, "teammate_pattern");
		const result = await invoke("tool:teammate.create", { id: "impossible", name: "Impossible", description: "Reads", prompt: "Read", default_ability_request: { tools: { deny: ["search"] } } });
		expect(result.result).toMatchObject({ ok: false, error: { code: "tool_input_invalid", message: expect.stringContaining("default_ability_request.tools.deny[0]") } });
		expect(result.result.error?.message).toContain('"search"');
		expect(await registry.get(db.session.project_root, "impossible")).toBeNull();
	});

	it("round-trips shared avatar choices and rejects unavailable icons on Session routes", async () => {
		const db = await openTempSessionDb();
		const registry = createTeammateRegistry();
		const context = createTeammateAppServerContext(db, registry);
		const params = { sessionId: context.sessionId, teammateId: "reviewer_icon" };
		const requestedBy = { actor_id: "actor_captain" };
		const payload = { id: params.teammateId, name: "Reviewer icon", description: "Finds bugs", prompt: "Review", ui: { color: "blue", icon: "ladybug" }, requested_by: requestedBy };
		expect((await postTeammateCreateRoute(context, params, { client_command_id: "icon_create", payload })).body.status).toBe("completed");
		for (const icon of ["fox", "missing"]) {
			const body = { client_command_id: `icon_${icon}`, payload: { ui: { icon }, requested_by: requestedBy } };
			expect(await patchTeammateUpdateRoute(context, params, body)).toMatchObject({ http_status: 400, body: { code: "teammate.ui.icon_invalid" } });
		}
		expect((await createTeammateRegistry().get(db.session.project_root, params.teammateId))?.ui).toEqual(payload.ui);
		expect((await patchTeammateUpdateRoute(context, params, { client_command_id: "icon_change", payload: { ui: { color: "blue", icon: "ant" }, requested_by: requestedBy } })).body.status).toBe("completed");
		expect((await createTeammateRegistry().get(db.session.project_root, params.teammateId))?.ui).toEqual({ color: "blue", icon: "ant" });
		// A person may still choose an avatar another Teammate already shows.
		const twin = { ...payload, id: "reviewer_twin", name: "Reviewer twin", ui: { icon: "ant" } };
		expect((await postTeammateCreateRoute(context, { sessionId: context.sessionId }, { client_command_id: "icon_twin", payload: twin })).body.status).toBe("completed");
		expect((await createTeammateRegistry().get(db.session.project_root, twin.id))?.ui).toEqual({ icon: "ant" });
	});

	it("applies tool reset and partial patches through the actual AppServer Teammate capability", async () => {
		const db = await openTempSessionDb();
		const registry = createTeammateRegistry();
		const invoke = captainTeammateTools(db, registry, "teammate_reset");
		expect((await invoke("tool:teammate.create", { id: "reviewer", name: "Reviewer", description: "Reviews", prompt: "Review", max_turns: 7, ui: { icon_meaning: "test" } })).result.ok).toBe(true);
		const icon = (await registry.get(db.session.project_root, "reviewer"))?.ui?.icon;
		expect(teammateIconMeaning(icon ?? "")).toBe("test");
		expect((await invoke("tool:teammate.update", { id: "reviewer", patch: { ui: { icon: "ant" } } })).result.ok).toBe(false);
		expect((await invoke("tool:teammate.update", { id: "reviewer", patch: { prompt: "Updated prompt" } })).result.ok).toBe(true);
		expect((await registry.get(db.session.project_root, "reviewer"))?.maxTurns).toBe(7);
		expect((await invoke("tool:teammate.update", { id: "reviewer", patch: { max_turns: null } })).result.ok).toBe(true);
		const inherited = await createTeammateRegistry().get(db.session.project_root, "reviewer");
		expect(inherited).toMatchObject({ id: "reviewer", prompt: "Updated prompt", ui: { icon } });
		expect(inherited?.maxTurns).toBeUndefined();
	});

	it("gives four tool creates of one meaning four different saved avatars, lists used_by, re-picks on update and explains wrong input", async () => {
		const db = await openTempSessionDb();
		const registry = createTeammateRegistry();
		const projectRoot = db.session.project_root;
		const invoke = captainTeammateTools(db, registry, "teammate_meaning");
		const builders = ["builder_a", "builder_b", "builder_c", "builder_d"];
		// Captain runs the calls of one response one after another; concurrent registry writes are covered in teammate-registry.test.ts.
		for (const id of builders)
			expect((await invoke("tool:teammate.create", { id, name: id, description: "Builds features", prompt: "Build", ui: { icon_meaning: "implement" } })).result.ok).toBe(true);
		const iconOf = async (id: string) => (await createTeammateRegistry().get(projectRoot, id))?.ui?.icon ?? "";
		const saved = await Promise.all(builders.map(iconOf));
		expect(new Set(saved).size).toBe(4);
		for (const icon of saved) expect(teammateIconMeaning(icon)).toBe("implement");

		const listed = (await invoke("tool:teammate.list", { view: "icons" })).result.structured as { meanings: { id: string; icons: { id: string; used_by: string[] }[] }[] };
		const implement = listed.meanings.find(meaning => meaning.id === "implement")?.icons ?? [];
		expect(implement.flatMap(icon => icon.used_by).sort()).toEqual(builders);
		for (const [index, id] of builders.entries()) expect(implement.find(icon => icon.id === saved[index])?.used_by).toEqual([id]);

		// The fifth takes the last implementation avatar; the sixth moves to an avatar nobody shows.
		for (const id of ["builder_e", "builder_f"])
			expect((await invoke("tool:teammate.create", { id, name: id, description: "Builds features", prompt: "Build", ui: { icon_meaning: "implement" } })).result.ok).toBe(true);
		expect(teammateIconMeaning(await iconOf("builder_e"))).toBe("implement");
		const sixth = await iconOf("builder_f");
		expect(teammateIconMeaning(sixth)).not.toBe("implement");
		expect([...saved, await iconOf("builder_e")]).not.toContain(sixth);

		// Its own avatar is not "used": the same meaning keeps it, a color change keeps it, another meaning re-picks.
		expect((await invoke("tool:teammate.update", { id: "builder_a", patch: { ui: { icon_meaning: "implement" } } })).result.ok).toBe(true);
		expect(await iconOf("builder_a")).toBe(saved[0]);
		expect((await invoke("tool:teammate.update", { id: "builder_a", patch: { ui: { color: "blue" } } })).result.ok).toBe(true);
		expect((await registry.get(projectRoot, "builder_a"))?.ui).toEqual({ color: "blue", icon: saved[0] });
		expect((await invoke("tool:teammate.update", { id: "builder_a", patch: { ui: { icon_meaning: "review" } } })).result.ok).toBe(true);
		const reviewIcon = await iconOf("builder_a");
		expect(teammateIconMeaning(reviewIcon)).toBe("review");
		expect((await registry.get(projectRoot, "builder_a"))?.ui?.color).toBe("blue");

		// A matching avatar that another Teammate also shows is re-picked.
		const twin = await registry.create({ projectRoot, id: "twin", name: "Twin", description: "Reviews", prompt: "Review", ui: { icon: reviewIcon } },
			{ projectRoot });
		expect(twin.ui?.icon).toBe(reviewIcon);
		expect((await invoke("tool:teammate.update", { id: "twin", patch: { ui: { icon_meaning: "review" } } })).result.ok).toBe(true);
		const twinIcon = await iconOf("twin");
		expect(teammateIconMeaning(twinIcon)).toBe("review");
		expect(twinIcon).not.toBe(reviewIcon);

		const unknown = await invoke("tool:teammate.create", { id: "qa", name: "QA", description: "Tests", prompt: "Test", ui: { icon_meaning: "qa" } });
		expect(unknown.result.ok).toBe(false);
		// The schema check answers first and names the allowed meanings; the validator behind it explains the same (teammate-effort.test.ts).
		for (const meaning of ["implement", "test", "review", "research", "plan", "write", "general"])
			expect(unknown.result.error?.message).toContain(`"${meaning}"`);
		const explicit = await invoke("tool:teammate.create", { id: "qa", name: "QA", description: "Tests", prompt: "Test", ui: { icon: "owl" } });
		expect(explicit.result.ok).toBe(false);
		expect(explicit.result.error?.message).toContain("did you mean icon_meaning?");
		expect(await registry.get(projectRoot, "qa")).toBeNull();
	});

	it("accepts explicit inheritance on Session updates while preserving omitted limits and rejecting invalid values", async () => {
		const db = await openTempSessionDb();
		const registry = createTeammateRegistry();
		const context = createTeammateAppServerContext(db, registry);
		const params = { sessionId: context.sessionId, teammateId: "reviewer" };
		const payload = { id: "reviewer", name: "Reviewer", description: "Reviews", prompt: "Review", requested_by: { actor_id: "actor_captain" } };
		for (const maxTurns of [null, 0, 1.5]) {
			expect(await postTeammateCreateRoute(context, params, { client_command_id: `invalid_create_${maxTurns}`, payload: { ...payload, max_turns: maxTurns } })).toMatchObject({ http_status: 400, body: { code: "invalid_max_turns" } });
		}
		expect((await postTeammateCreateRoute(context, params, { client_command_id: "create_finite", payload: { ...payload, max_turns: 7 } })).body.status).toBe("completed");
		const update = (clientCommandId: string, patch: object) => patchTeammateUpdateRoute(context, params, JSON.parse(JSON.stringify({ client_command_id: clientCommandId, payload: { ...patch, requested_by: payload.requested_by } })));
		expect((await update("partial", { description: "Updated description" })).body.status).toBe("completed");
		expect((await registry.get(db.session.project_root, "reviewer"))?.maxTurns).toBe(7);
		for (const maxTurns of [0, 1.5]) {
			expect(await update(`invalid_${maxTurns}`, { max_turns: maxTurns })).toMatchObject({ http_status: 400, body: { code: "invalid_max_turns" } });
		}
		const reset = await update("reset", { max_turns: null });
		expect(reset.body.status).toBe("completed");
		expect(await update("reset", { max_turns: null })).toEqual(reset);
		const inherited = await createTeammateRegistry().get(db.session.project_root, "reviewer");
		expect(inherited).toMatchObject({ id: "reviewer", name: "Reviewer", prompt: "Review", description: "Updated description" });
		expect(inherited?.maxTurns).toBeUndefined();
		expect((await update("finite_again", { max_turns: 3 })).body.status).toBe("completed");
		expect((await createTeammateRegistry().get(db.session.project_root, "reviewer"))?.maxTurns).toBe(3);
	});

	it("validates default_ability_request on Session routes, keeps it across partial updates and clears it on null", async () => {
		const db = await openTempSessionDb();
		const registry = createTeammateRegistry();
		const context = createTeammateAppServerContext(db, registry);
		const params = { sessionId: context.sessionId, teammateId: "strict" };
		const payload = { id: "strict", name: "Strict", description: "Reads", prompt: "Read", requested_by: { actor_id: "actor_captain" } };
		expect(await postTeammateCreateRoute(context, params, { client_command_id: "bad_shape", payload: { ...payload, default_ability_request: { tools: { toolIds: { allow: [] } } } } }))
			.toMatchObject({ http_status: 400, body: { code: "invalid_default_ability_request", message: expect.stringContaining("payload.default_ability_request.tools.toolIds") } });
		expect((await postTeammateCreateRoute(context, params, { client_command_id: "good_shape", payload: { ...payload, default_ability_request: { tools: { allow: ["tool:file.read"] }, mcpServers: { allow: "*" } } } })).body.status).toBe("completed");
		const authored = { tools: { allow: ["tool:file.read"] }, mcpServers: { allow: "*" } };
		expect((await registry.get(db.session.project_root, "strict"))?.defaultAbilityRequest).toEqual(authored);
		const update = (clientCommandId: string, patch: object) => patchTeammateUpdateRoute(context, params, JSON.parse(JSON.stringify({ client_command_id: clientCommandId, payload: { ...patch, requested_by: payload.requested_by } })));
		expect(await update("bad_patch", { default_ability_request: { skills: { allow: "all" } } })).toMatchObject({ http_status: 400, body: { code: "invalid_default_ability_request" } });
		expect((await update("keep", { description: "Still reads" })).body.status).toBe("completed");
		expect((await registry.get(db.session.project_root, "strict"))?.defaultAbilityRequest).toEqual(authored);
		expect((await update("clear", { default_ability_request: null })).body.status).toBe("completed");
		expect((await createTeammateRegistry().get(db.session.project_root, "strict"))?.defaultAbilityRequest).toBeUndefined();
	});

	it("returns the generated ID and safely retries the same create after re-instantiating the registry", async () => {
		const db = await openTempSessionDb();
		console.info(
			`TEAMMATE-EDITOR-SIMPLIFY-001 route fixture: ${db.session.project_root}`,
		);
		const registry = createTeammateRegistry();
		const context = createTeammateAppServerContext(db, registry);
		const body = {
			client_command_id: "generated_create",
			payload: {
				name: "Reviewer",
				description: "Review changes",
				prompt: "Review carefully.",
				requested_by: { actor_id: "actor_captain" },
			},
		};
		const first = await postTeammateCreateRoute(
			context,
			{ sessionId: context.sessionId },
			body,
		);
		expect(first.body).toMatchObject({
			status: "completed",
			result_ref: {
				kind: "teammate",
				teammate_id: expect.stringMatching(/^teammate_[a-f0-9]{32}$/),
			},
		});
		const freshContext = createTeammateAppServerContext(
			db,
			createTeammateRegistry(),
		);
		expect(
			await postTeammateCreateRoute(
				freshContext,
				{ sessionId: context.sessionId },
				body,
			),
		).toEqual(first);
		expect(await registry.list(db.session.project_root)).toHaveLength(1);
		const changed = await postTeammateCreateRoute(
			freshContext,
			{ sessionId: context.sessionId },
			{ ...body, payload: { ...body.payload, prompt: "Different request" } },
		);
		expect(changed.body).toMatchObject({ status: "failed" });
		expect(JSON.stringify(changed.body)).toContain(
			"teammate.create_request_conflict",
		);
		const duplicate = await postTeammateCreateRoute(
			context,
			{ sessionId: context.sessionId },
			{
				...body,
				client_command_id: "different_create",
				payload: { ...body.payload, name: " reviewer " },
			},
		);
		expect(duplicate.body).toMatchObject({ status: "failed" });
		expect(JSON.stringify(duplicate.body)).toContain("already exists");
	});

	it("accepts every UI effort in create and update and rejects unsupported efforts without writing", async () => {
		const db = await openTempSessionDb();
		console.info(
			`TEAMMATE-EDITOR-SIMPLIFY-001 effort fixture: ${db.session.project_root}`,
		);
		const registry = createTeammateRegistry();
		const context = createTeammateAppServerContext(db, registry);
		for (const effort of ["inherit", ...MODEL_REASONING_EFFORTS]) {
			const id = `teammate_${effort}`;
			const created = await postTeammateCreateRoute(
				context,
				{ sessionId: context.sessionId },
				{
					client_command_id: `create_${effort}`,
					payload: {
						id,
						name: effort,
						description: "Reviews",
						prompt: "Review.",
						reasoning_effort: effort,
						requested_by: { actor_id: "actor_captain" },
					},
				},
			);
			expect(created.body.status).toBe("completed");
			const updated = await patchTeammateUpdateRoute(
				context,
				{ sessionId: context.sessionId, teammateId: id },
				{
					client_command_id: `update_${effort}`,
					payload: {
						reasoning_effort: effort,
						requested_by: { actor_id: "actor_captain" },
					},
				},
			);
			expect(updated.body.status).toBe("completed");
			expect(await registry.get(db.session.project_root, id)).toMatchObject({
				reasoningEffort: effort,
			});
		}
		const rejected = await postTeammateCreateRoute(
			context,
			{ sessionId: context.sessionId },
			{
				client_command_id: "create_invalid",
				payload: {
					name: "Invalid",
					description: "Reviews",
					prompt: "Review.",
					reasoning_effort: "not-supported",
					requested_by: { actor_id: "actor_captain" },
				},
			},
		);
		expect(rejected).toMatchObject({
			http_status: 400,
			body: { code: "invalid_reasoning_effort" },
		});
		expect(await registry.list(db.session.project_root)).toHaveLength(
			MODEL_REASONING_EFFORTS.length + 1,
		);
	});
});
