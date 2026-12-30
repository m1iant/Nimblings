import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TeammateDetailDTO } from "../../../../../server/settings/teammateRouteContracts";
import { commandClient } from "../../../../../webUI/data/commandClient";
import { TeammateManagerPanel } from "../../../../../webUI/settings/pageTeammates";
import { teammateToDraft, normalizeTeammateDraft } from "../../../../../webUI/settings/teammateDraft";
import { qk } from "../../../../../webUI/data/queryKeys";
import { workspaceClient } from "../../../../../webUI/navigation/workspaceClient";

afterEach(() => vi.unstubAllGlobals());
const sessionId = "session_editor";
const teammate: TeammateDetailDTO = {
	schema_version: 1,
	teammate_id: "old_stable_id",
	name: "Reviewer",
	description: "Reviews changes",
	prompt: "Keep the authored prompt.",
	definition_hash: "hash",
	project_relative_path: ".nimblings/teammates/old_stable_id.md",
	reasoning_effort: "max",
	participation: {
		actor_count: 0,
		conversation_count: 0,
		open_conversation_count: 0,
		turn_count: 0,
		active_turn_count: 0,
	},
};

describe("Teammate editor", () => {
	it("preserves ui.color while normalizing and sending an icon change over Session and workspace wires", async () => {
		const requests: { payload?: object; teammate?: object }[] = [];
		vi.stubGlobal("fetch", vi.fn(async (ignoredUrl: string, init: RequestInit) => {
			requests.push(JSON.parse(String(init.body)));
			return new Response(JSON.stringify({ status: "completed" }), { status: 200 });
		}));
		const draft = teammateToDraft({ ...teammate, ui: { color: "blue", icon: "cat" } });
		const normalized = normalizeTeammateDraft({ ...draft, icon: "ladybug" });
		if (!normalized.ok) throw new Error(normalized.error);
		expect(normalized.ui).toEqual({ color: "blue", icon: "ladybug" });
		await commandClient.updateTeammate({ sessionId, teammateId: teammate.teammate_id, ui: normalized.ui });
		await commandClient.createTeammate({ ...normalized, sessionId, maxTurns: undefined, defaultAbilityRequest: undefined });
		await workspaceClient.teammateMutation({ action: "update", teammateId: teammate.teammate_id, clientCommandId: "icon", teammate: { ui: normalized.ui } });
		expect(requests[0]?.payload).toMatchObject({ ui: normalized.ui });
		expect(requests[1]?.payload).toMatchObject({ ui: normalized.ui });
		expect(requests[2]?.teammate).toMatchObject({ ui: normalized.ui });
		for (const icon of ["ant", "bee", "caterpillar"]) expect(normalizeTeammateDraft({ ...draft, icon }).ok).toBe(true);
		expect(normalizeTeammateDraft({ ...draft, icon: "nimbling-lantern-helper" }).ok).toBe(false);
	});

	it("keeps definition model buttons outside selection buttons and uses the existing form", () => {
		const client = new QueryClient();
		const definition = { ...teammate, model_selection: { status: "available", source: "current_configuration", scope: "agent", provider_id: "openai", model_id: "definition-model", reasoning_effort: "high", effort_source: "teammate" } };
		client.setQueryData(qk.teammates(sessionId), { status: "ok", session_id: sessionId, teammates: [definition] });
		client.setQueryData(qk.teammate(sessionId, teammate.teammate_id), { status: "ok", session_id: sessionId, teammate: definition });
		try {
			const html = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(TeammateManagerPanel, { sessionId })));
			expect(html).toContain("Edit Teammate definition model and reasoning effort");
			expect(html).not.toContain("Change provider, model and reasoning effort for this conversation");
			for (const match of html.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/g)) expect(match[1]).not.toContain("<button");
			expect(html).toContain('aria-label="Teammate model"');
		} finally { client.clear(); }
	});
	it("normalizes a cleared finite limit to an explicit reset on both update wires while blank creates omit it", async () => {
		const requests: { payload?: Record<string, unknown>; teammate?: Record<string, unknown> }[] = [];
		vi.stubGlobal("fetch", vi.fn(async (ignoredUrl: string, init: RequestInit) => {
			requests.push(JSON.parse(String(init.body)));
			return new Response(JSON.stringify({ status: "completed", teammate_id: teammate.teammate_id, result_ref: { kind: "teammate", teammate_id: teammate.teammate_id } }), { status: 200 });
		}));
		const draft = { ...teammateToDraft(null), name: teammate.name, description: teammate.description, prompt: teammate.prompt, maxTurnsText: "7" };
		expect(normalizeTeammateDraft(draft)).toMatchObject({ ok: true, maxTurns: 7 });
		const inherited = normalizeTeammateDraft({ ...draft, maxTurnsText: "  " });
		if (!inherited.ok) throw new Error(inherited.error);
		expect(inherited.maxTurns).toBeNull();
		await commandClient.updateTeammate({ sessionId, clientCommandId: "reset", teammateId: teammate.teammate_id, maxTurns: inherited.maxTurns });
		await workspaceClient.teammateMutation({ action: "update", clientCommandId: "reset", teammateId: teammate.teammate_id, teammate: { maxTurns: inherited.maxTurns } });
		expect(requests[0]?.payload).toMatchObject({ max_turns: null });
		expect(requests[1]?.teammate).toEqual({ maxTurns: null });
		await commandClient.createTeammate({ ...inherited, sessionId, clientCommandId: "create", maxTurns: inherited.maxTurns ?? undefined, defaultAbilityRequest: inherited.defaultAbilityRequest ?? undefined });
		await workspaceClient.teammateMutation({ action: "create", clientCommandId: "create", teammate: { name: inherited.name, description: inherited.description, prompt: inherited.prompt, maxTurns: inherited.maxTurns ?? undefined } });
		expect(requests[2]?.payload).not.toHaveProperty("max_turns");
		expect(requests[3]?.teammate).not.toHaveProperty("maxTurns");
		for (const maxTurnsText of ["0", "1.5", "invalid"])
			expect(normalizeTeammateDraft({ ...draft, maxTurnsText })).toMatchObject({ ok: false });
	});
	it("round-trips an authored default ability request, keeping an empty allow list distinct from inherit", () => {
		const authored = { tools: { allow: [] as string[] }, skills: { allow: "*" as const }, mcpServers: { allow: ["review-server"], deny: ["blocked"] } };
		const loaded = { ...teammate, default_ability_request: authored };
		const roundTrip = normalizeTeammateDraft({ ...teammateToDraft(loaded), description: "Only the description changed" });
		if (!roundTrip.ok) throw new Error(roundTrip.error);
		// Saving after an unrelated edit keeps "nothing allowed" instead of widening it to inherit.
		expect(roundTrip.defaultAbilityRequest).toEqual(authored);
		expect(teammateToDraft(loaded)).toMatchObject({ toolsAllowText: "none", skillsAllowText: "*", mcpAllowText: "review-server", mcpDenyText: "blocked" });
		const cleared = normalizeTeammateDraft({ ...teammateToDraft(teammate), toolsAllowText: "", skillsAllowText: "" });
		if (!cleared.ok) throw new Error(cleared.error);
		expect(cleared.defaultAbilityRequest).toBeNull();
		expect(normalizeTeammateDraft({ ...teammateToDraft(teammate), toolsAllowText: "none, tool:file.read" })).toMatchObject({ ok: false });
		expect(normalizeTeammateDraft({ ...teammateToDraft(teammate), toolsDenyText: "none" })).toMatchObject({ ok: false });
		const onlyDeny = normalizeTeammateDraft({ ...teammateToDraft(teammate), toolsDenyText: "tool:shell.exec" });
		if (!onlyDeny.ok) throw new Error(onlyDeny.error);
		expect(onlyDeny.defaultAbilityRequest).toEqual({ tools: { deny: ["tool:shell.exec"] } });
	});

	it("edits the existing prompt under Prompt and exposes loaded duplicate names without an ID field", () => {
		const client = new QueryClient();
		client.setQueryData(qk.teammates(sessionId), {
			status: "ok",
			session_id: sessionId,
			default_model_selection: { model_id: "gpt-6-astra", reasoning_effort: "high", effort_source: "role_configuration" },
			teammates: [
				teammate,
				{ ...teammate, teammate_id: "other", name: " reviewer " },
			],
		});
		client.setQueryData(qk.teammate(sessionId, teammate.teammate_id), {
			status: "ok",
			session_id: sessionId,
			teammate: teammate,
		});
		try {
			const html = renderToStaticMarkup(
				createElement(
					QueryClientProvider,
					{ client },
					createElement(TeammateManagerPanel, { sessionId }),
				),
			);
			expect(html).toContain("Some Teammates share a name");
			expect(html).toContain("Open each definition");
			expect(html).toContain("Inherit (GPT-6 Astra)");
			expect(html).toContain("Inherit (High)");
			expect(html).toContain("<span>Prompt</span>");
			expect(html).toContain("Keep the authored prompt.");
			expect(html).toContain("A short summary of what this Teammate does.");
			expect(html).toContain(
				"Instructions used by this Teammate when performing tasks.",
			);
			expect(html).not.toContain("<span>ID</span>");
			expect(html).not.toContain("<span>Instructions</span>");
			expect(html).toContain('<option value="max" selected');
		} finally {
			client.clear();
		}
	});

	it("retries a generated-ID create using the same command identity and original payload", async () => {
		const requests: unknown[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (ignoredUrl: string, init: RequestInit) => {
				requests.push(JSON.parse(String(init.body)));
				if (requests.length === 1) throw new Error("Lost response");
				return new Response(
					JSON.stringify({
						status: "completed",
						result_ref: { kind: "teammate", teammate_id: "server_generated" },
					}),
					{ status: 200 },
				);
			}),
		);
		const input = {
			sessionId,
			clientCommandId: "original_create",
			name: "Reviewer",
			description: "Reviews",
			prompt: "Review",
			reasoningEffort: "none" as const,
		};
		await expect(commandClient.createTeammate(input)).rejects.toThrow();
		await expect(commandClient.createTeammate(input)).resolves.toMatchObject({
			result_ref: { teammate_id: "server_generated" },
		});
		expect(requests[0]).toEqual(requests[1]);
		expect(requests[1]).toMatchObject({
			client_command_id: "original_create",
			payload: { reasoning_effort: "none" },
		});
		expect((requests[1] as { payload: object }).payload).not.toHaveProperty(
			"id",
		);
	});
});
