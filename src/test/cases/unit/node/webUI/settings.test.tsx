import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SettingsReadDTO, SettingsFieldDTO } from "../../../../../server/settings/settingsContracts";
import { AttachmentPolicyNote, AppearanceSettings, McpRuntimeStatus, SettingsPage } from "../../../../../webUI/settings/pageSettings";
import { refreshSessionSkillCatalog } from "../../../../../webUI/settings/settingsClient";
import { SettingsField } from "../../../../../webUI/settings/settingsFields";
import { McpSettingsField } from "../../../../../webUI/settings/settingsMcp";
import { fieldInput, inheritedDisplayValue, prepareSettingsChanges, type SettingDraft } from "../../../../../webUI/settings/settingsDraft";

// Render the real page with query snapshots; draft injection identifies the draft
// shape rather than depending on the component's hook ordering.
const scene = vi.hoisted(() => ({
	data: undefined as SettingsReadDTO | undefined,
	scope: "global" as "global" | "project",
	drafts: { global: { fields: {} }, project: { fields: {} } } as Record<
		string,
		{ fields: Record<string, { input: string }> }
	>,
	queryError: null as Error | null,
	section: "models",
	feedback: vi.fn(),
	invalidate: vi.fn(),
}));
vi.mock("@tanstack/react-query", () => ({
	useQuery: () => ({
		data: scene.data,
		error: scene.queryError,
		isLoading: false,
		refetch: vi.fn(),
	}),
	useQueryClient: () => ({
		cancelQueries: vi.fn(),
		setQueryData: vi.fn(),
		invalidateQueries: scene.invalidate,
	}),
	useMutation: (options: {
		mutationFn(input: unknown): Promise<unknown>;
		onSuccess(result: unknown, input: unknown): void;
		onError(error: unknown): void;
	}) => ({
		isPending: false,
		mutate: (input: unknown) => options.mutationFn(input).then(result => options.onSuccess(result, input), options.onError),
	}),
}));
vi.mock("react", async () => {
	const { createRequire } = await import("node:module");
	const react: typeof import("react") = createRequire(import.meta.url)("react");
	return {
		...react,
		useState: (initial: unknown) => {
			const state = react.useState(
				initial &&
					typeof initial === "object" &&
					"global" in initial &&
					"project" in initial
					? scene.drafts
					: initial === "models" ? scene.section : initial,
			);
			return initial === "" && scene.section !== "models" ? [state[0], scene.feedback] : state;
		},
	};
});
const cleanSettings: SettingsReadDTO = {
	status: "ok",
	scopes: {
		global: { path: "/global/config.json", exists: true, revision: "g1" },
		project: { path: "/project/config.json", exists: true, revision: "p1" },
	},
	fields: [],
	restart_required: false,
	runtime: {
		state: "applied",
		apply_supported: true,
		active_revisions: { global: "g1", project: "p1" },
	},
};
const pageHtml = () =>
	renderToStaticMarkup(
		createElement(SettingsPage, { onClose: () => undefined }),
	);
const action = (html: string, text: string) =>
	html.match(
		new RegExp(`<button\\b[^>]*>(?:(?!</button>)[\\s\\S])*?${text}</button>`),
	)?.[0];
beforeEach(() => {
	scene.section = "models";
	scene.feedback.mockClear();
	scene.invalidate.mockClear();
	scene.data = cleanSettings;
	scene.scope = "global";
	scene.queryError = null;
	scene.drafts = { global: { fields: {} }, project: { fields: {} } };
	vi.stubGlobal("sessionStorage", { getItem: () => scene.scope });
});
afterEach(() => vi.unstubAllGlobals());

describe("Settings page action visibility", () => {
	it("shows the current clean scope without idle write buttons or permanent path chrome", () => {
		const html = pageHtml();
		for (const name of ["Discard", "Save", "Apply"])
			expect(action(html, name)).toBeUndefined();
		expect(html).toContain("Global settings · saved and applied");
		expect(html).toMatch(
			/<details[^>]*><summary>Where is this saved\?<\/summary>[\s\S]*?\/global\/config.json[\s\S]*?<\/details>/,
		);
		expect(html).not.toContain("Save writes this scope.");
	});
	it("shows only Discard and Save for unsaved edits in the selected scope", () => {
		scene.drafts.global.fields.model = { input: "new-model" };
		const html = pageHtml();
		expect(action(html, "Discard")).toBeDefined();
		expect(action(html, "Save")).toBeDefined();
		expect(action(html, "Apply")).toBeUndefined();
		expect(html).toContain("Global settings · 1 unsaved change");
	});
	it("offers Apply after save, without describing saved settings as active", () => {
		scene.data = {
			...cleanSettings,
			restart_required: true,
			runtime: { ...cleanSettings.runtime!, state: "pending" },
		};
		const html = pageHtml();
		expect(action(html, "Apply")).toBeDefined();
		expect(action(html, "Apply")).not.toContain('disabled=""');
		expect(action(html, "Save")).toBeUndefined();
		expect(action(html, "Discard")).toBeUndefined();
		expect(html).toContain(
			"Global settings · saved, not applied yet — Apply to use them in this project",
		);
	});
	it("keeps Apply visible and disabled while the runtime is applying", () => {
        scene.data = {...cleanSettings, runtime: {...cleanSettings.runtime!, state: "applying"}};
        const html = pageHtml();
        expect(action(html, "Applying…")).toContain('disabled=""');
        expect(html).toContain("Global settings · applying…");
        expect(action(html, "Save")).toBeUndefined();
    });
	it("keeps restart-only activation visible and Apply disabled", () => {
		scene.data = {
			...cleanSettings,
			restart_required: true,
			runtime: {
				...cleanSettings.runtime!,
				state: "pending",
				apply_supported: false,
			},
		};
		const html = pageHtml();
		expect(html).toContain("Restart this host to activate saved settings.");
		expect(action(html, "Apply")).toContain('disabled=""');
		expect(action(html, "Save")).toBeUndefined();
	});
	it("explains blocked Apply while another scope is dirty and describes only the selected scope", () => {
		scene.data = { ...cleanSettings, restart_required: true };
		scene.drafts.project.fields.model = { input: "project-model" };
		const html = pageHtml();
		expect(action(html, "Apply")).toContain('disabled=""');
		expect(html).toContain(
			"Save or discard all unsaved changes before applying",
		);
		expect(html).toContain("Global settings · saved, not applied yet");
		expect(html).not.toContain("Global settings · 1 unsaved change");
		expect(action(html, "Save")).toBeUndefined();
	});
	it("retains visible read failures", () => {
		scene.queryError = new Error("Settings could not be read");
		expect(pageHtml()).toMatch(/role="alert"[^>]*>Settings could not be read/);
	});
	it("keeps Appearance browser-local and immediate without write controls", async () => {
		const { setTheme } = await import("../../../../../webUI/components/theme");
		const values = new Map<string, string>();
		const root = { dataset: {} as Record<string, string> };
		vi.stubGlobal("document", { documentElement: root });
		vi.stubGlobal("window", {
			localStorage: {
				getItem: (key: string) => values.get(key),
				setItem: (key: string, value: string) => values.set(key, value),
			},
			addEventListener: vi.fn(),
		});
		setTheme("notebook");
		expect(root.dataset.theme).toBe("notebook");
		expect([...values.values()]).toContain("notebook");
		const html = renderToStaticMarkup(createElement(AppearanceSettings));
		expect(html).toContain("not part of Save or Apply");
		expect(action(html, "Save")).toBeUndefined();
		expect(action(html, "Apply")).toBeUndefined();
	});
});

const limit: SettingsFieldDTO = {
	key: "runtime_limits.max_repair_attempts_per_node",
	label: "Repair attempts",
	description: "Automatic retries",
	type: "number",
	section: "runtime",
	min: 0,
	max: 100,
	default_value: 2,
	global_value: 3,
	project_value: 5,
	effective_value: 5,
	global_effective_value: 3,
	global_inherited_value: 2,
	project_inherited_value: 3,
	source: "project",
};

describe("Settings scope editing", () => {
	it("distinguishes Unlimited overrides from inherited numbers and keeps Reset separate", () => {
		const unlimited: SettingsFieldDTO = { ...limit, key: "runtime_limits.max_model_calls_per_turn", label: "Model calls",
			min: 1, allow_unlimited: true, default_value: null, global_inherited_value: null,
			project_value: null, effective_value: null,
		};
		expect(fieldInput(unlimited, "project")).toBeNull();
		expect(fieldInput(unlimited, "project", { reset: true })).toBe("3");
		expect(inheritedDisplayValue(unlimited, "global")).toBe("Unlimited");
		expect(inheritedDisplayValue(unlimited, "project")).toBe("3");
		expect(prepareSettingsChanges([unlimited], { [unlimited.key]: { input: null } })).toEqual([{ key: unlimited.key, value: null }]);
		expect(prepareSettingsChanges([unlimited], { [unlimited.key]: { reset: true } })).toEqual([{ key: unlimited.key, reset: true }]);
		expect(prepareSettingsChanges([unlimited], { [unlimited.key]: { input: "8" } })).toEqual([{ key: unlimited.key, value: 8 }]);
		for (const input of ["", "0", "Infinity", "1.5"]) expect(() => prepareSettingsChanges([unlimited], { [unlimited.key]: { input } })).toThrow("valid whole number");
		expect(() => prepareSettingsChanges([limit], { [limit.key]: { input: null } })).toThrow("valid whole number");
		const html = renderToStaticMarkup(createElement(SettingsField, { field: unlimited, scope: "project", disabled: false, onChange: () => undefined }));
		expect(html).toContain('value="override" selected=""');
		expect(html).toContain('value="unlimited" selected=""');
		expect(html).not.toContain('type="number"');
		const global = renderToStaticMarkup(createElement(SettingsField, { field: unlimited, scope: "global", disabled: false, onChange: () => undefined }));
		expect(global).toContain("This project overrides this value: Unlimited.");
	});

	it("renders inherited Unlimited and numeric limits from the current saved Global value", () => {
		const inherited: SettingsFieldDTO = { ...limit, allow_unlimited: true, min: 1,
			project_value: undefined, global_value: null, effective_value: null, project_inherited_value: null,
		};
		const render = (field: SettingsFieldDTO) => renderToStaticMarkup(createElement(SettingsField, { field, scope: "project", disabled: false,
			onChange: () => { throw new Error("Inherited reads must not write"); },
		}));
		expect(render(inherited)).toContain("Inherit (Unlimited)");
		expect(render(inherited)).toContain("<strong>Unlimited</strong>");
		expect(render(inherited)).not.toContain("Not configured");
		expect(render({ ...inherited, global_value: 41, project_inherited_value: 41, effective_value: 41 })).toContain("Inherit (41)");
		expect(prepareSettingsChanges([inherited], {})).toEqual([]);
	});

	it("shows inherited MCP connections as fields with masked credentials and follows Global changes", () => {
		const value = JSON.stringify([{ server_id: "godot", display_name: "Godot", enabled: true,
			transport: {kind: "stdio", command: "npx", args: ["-y", "@satelliteoflove/godot-mcp"], env: {TOKEN: "[configured]"}} }]);
		const field: SettingsFieldDTO = {...limit, key: "mcp.servers", label: "MCP servers", type: "mcp_servers", section: "mcp",
			default_value: "[]", global_value: value, project_value: undefined, global_effective_value: value,
			effective_value: value, global_inherited_value: "[]", project_inherited_value: value, source: "global"};
		const render = (current: SettingsFieldDTO) => renderToStaticMarkup(createElement(SettingsField, {
			field: current, scope: "project", disabled: false, onChange: () => { throw new Error("Read must not write"); },
		}));
		const html = render(field);
		expect(html).toContain("Inherited from Global: Godot");
		expect(html).toContain('<fieldset class="mcp-server-editor" disabled=""');
		expect(html).toContain('type="password"');
		expect(html).toContain("Saved · enter to replace");
		expect(html).not.toContain("[configured]");
		expect(html).not.toContain("&quot;server_id&quot;");
		expect(render({...field, global_value: "[]", effective_value: "[]", project_inherited_value: "[]"})).toContain("Inherited from Global: No MCP servers configured");
		expect(prepareSettingsChanges([field], {[field.key]: {input: "[]"}})).toEqual([{key: "mcp.servers", value: "[]"}]);
		expect(prepareSettingsChanges([field], {[field.key]: {reset: true}})).toEqual([{key: "mcp.servers", reset: true}]);
	});
	it("shows actual MCP connection state and a disabled reconnect while work is pending", () => {
		const html = renderToStaticMarkup(createElement(McpRuntimeStatus, {
			runtime: {servers: [{server_id: "godot", state: "failed", transport_kind: "stdio", tool_count: 0, error_code: "connection_failed"}]},
			disabled: true, onReconnect: () => undefined,
		}));
		expect(html).toContain("failed");
		expect(html).toContain("0 tools");
		expect(html).toContain('disabled="">Reconnect');
		expect(html).not.toContain("ready");
	});
	it("shows untouched Project values as Inherit and follows new saved Global values without authoring copies", () => {
		const inherited: SettingsFieldDTO = {
			...limit,
			key: "models.captain_graph_generator.model_id",
			label: "Default agent model",
			section: "models",
			type: "string",
			project_value: undefined,
			global_value: "gpt-5.6-sol",
			effective_value: "gpt-5.6-sol",
			project_inherited_value: "gpt-5.6-sol",
			options: [
				{ value: "gpt-5.6-sol", label: "GPT-5.6 Sol" },
				{ value: "gpt-5.6-luna", label: "GPT-5.6 Luna" },
			],
		};
		const render = (field: SettingsFieldDTO) =>
			renderToStaticMarkup(
				createElement(SettingsField, {
					field,
					scope: "project",
					disabled: false,
					onChange: () => {
						throw Error("Reading inherited settings must not write");
					},
				}),
			);
		const initial = render(inherited);
		expect(initial).toContain('value="inherit" selected=""');
		expect(initial).toContain("Inherited value");
		expect(initial).toContain("Inherit (GPT-5.6 Sol)");
		expect(initial).not.toContain("Custom model…");
		const refreshed = render({
			...inherited,
			global_value: "gpt-5.6-luna",
			effective_value: "gpt-5.6-luna",
			project_inherited_value: "gpt-5.6-luna",
		});
		expect(refreshed).toContain("Inherit (GPT-5.6 Luna)");
		expect(refreshed).not.toContain("GPT-5.6 Sol");
		expect(prepareSettingsChanges([inherited], {})).toEqual([]);
	});
	it("distinguishes explicit false and empty-folder overrides from inherit and previews reset without copying", () => {
		for (const [type, value, inherited, display] of [
			["boolean", false, true, "Enabled"],
			["string_list", [], ["shared-skills"], "shared-skills"],
		] as const) {
			const field: SettingsFieldDTO = {
				...limit,
				type,
				project_value: typeof value === "boolean" ? value : [...value],
				project_inherited_value:
					typeof inherited === "boolean" ? inherited : [...inherited],
			};
			const render = (reset: boolean) =>
				renderToStaticMarkup(
					createElement(SettingsField, {
						field,
						scope: "project",
						disabled: false,
						draft: reset ? { reset: true } : undefined,
						onChange: () => undefined,
					}),
				);
			expect(render(false)).toContain('value="override" selected=""');
			expect(render(true)).toContain('value="inherit" selected=""');
			expect(render(true)).toContain(display);
			expect(
				prepareSettingsChanges([field], { [field.key]: { reset: true } }),
			).toEqual([{ key: field.key, reset: true }]);
		}
		expect(
			inheritedDisplayValue({
				...limit,
				type: "number",
				project_inherited_value: 0,
			}),
		).toBe("0");
	});

	it("shows the resolved Project credential fallback when its auth mode differs from Global", () => {
		const key: SettingsFieldDTO = {
			...limit,
			type: "secret",
			key: "models.providers.openai.api_key",
			project_value: undefined,
			global_credential_status: "codex_login",
			project_inherited_credential_status: "not_set",
		};
		expect(inheritedDisplayValue(key)).toBe("No API Key configured");
		expect(
			inheritedDisplayValue({
				...key,
				project_inherited_credential_status: "configured",
			}),
		).toBe("API Key configured");
	});

	it("renders a blank password field for a saved API Key and permits reset without a placeholder write", () => {
		const key: SettingsFieldDTO = {
			...limit,
			key: "models.providers.openai.api_key",
			label: "OpenAI API Key",
			section: "models",
			type: "secret",
			global_value: undefined,
			project_value: undefined,
			effective_value: null,
			global_effective_value: null,
			global_inherited_value: null,
			project_inherited_value: null,
			global_secret_set: true,
			project_secret_set: true,
			credential_status: "configured",
		};
		expect(fieldInput(key, "project")).toBe("");
		expect(fieldInput(key, "project", { reset: true })).toBe("");
		const html = renderToStaticMarkup(
			createElement(SettingsField, {
				field: key,
				scope: "project",
				disabled: false,
				onChange: () => undefined,
			}),
		);
		expect(html).toContain('type="password"');
		expect(html).toContain("Key saved");
		expect(html).not.toContain('disabled=""');
		expect(
			prepareSettingsChanges([key], { [key.key]: { reset: true } }),
		).toEqual([{ key: key.key, reset: true }]);
	});

	it("keeps custom model IDs writable and renders selectable presets", () => {
		const model: SettingsFieldDTO = {
			...limit,
			key: "models.captain_graph_generator.model_id",
			label: "Captain model",
			type: "string",
			section: "models",
			options: [{ value: "gpt-5.6-sol", label: "GPT-5.6 Sol" }],
			project_value: "my-custom-model",
		};
		expect(
			prepareSettingsChanges([model], {
				[model.key]: { input: " my-custom-model " },
			}),
		).toEqual([{ key: model.key, value: "my-custom-model" }]);
		const html = renderToStaticMarkup(
			createElement(SettingsField, {
				field: model,
				scope: "project",
				disabled: false,
				onChange: () => undefined,
			}),
		);
		expect(html).toContain('role="combobox"');
		expect(html).toContain('value="my-custom-model"');
	});
	it("keeps provider-default reasoning absent after reset and after reload", () => {
		const effort: SettingsFieldDTO = {
			...limit,
			key: "models.providers.openai.reasoning_effort",
			label: "Reasoning effort",
			type: "select",
			section: "models",
			default_value: "max",
			global_value: "high",
			project_value: undefined,
			global_effective_value: "high",
			effective_value: "high",
			global_inherited_value: null,
			project_inherited_value: "high",
		};
		expect(fieldInput(effort, "global", { reset: true })).toBe("");
		const reloaded = {
			...effort,
			global_value: undefined,
			global_effective_value: null,
			effective_value: null,
		};
		expect(fieldInput(reloaded, "global")).toBe("");
		expect(fieldInput(reloaded, "project")).toBe("");
		expect(
			renderToStaticMarkup(
				createElement(SettingsField, {
					field: reloaded,
					scope: "global",
					disabled: false,
					onChange: () => undefined,
				}),
			),
		).toContain("Provider default");
	});
	it("shows each scope's value and resets Project to Global without copying that value", () => {
		expect(fieldInput(limit, "global")).toBe("3");
		expect(fieldInput(limit, "project")).toBe("5");
		expect(fieldInput(limit, "project", { reset: true })).toBe("3");
		expect(
			prepareSettingsChanges([limit], { [limit.key]: { reset: true } }),
		).toEqual([{ key: limit.key, reset: true }]);
	});
	it("does not turn an empty numeric input into zero; permits zero repair attempts", () => {
		expect(() =>
			prepareSettingsChanges([limit], { [limit.key]: { input: "" } }),
		).toThrow("valid whole number");
		expect(() =>
			prepareSettingsChanges([limit], { [limit.key]: { input: "1.5" } }),
		).toThrow("valid whole number");
		expect(
			prepareSettingsChanges([limit], { [limit.key]: { input: "0" } }),
		).toEqual([{ key: limit.key, value: 0 }]);
	});
	it("keeps explicit false and an empty list as overrides", () => {
		const enabled: SettingsFieldDTO = {
			...limit,
			key: "image_generation.enabled",
			type: "boolean",
			default_value: true,
			global_value: true,
			project_value: false,
		};
		const roots: SettingsFieldDTO = {
			...limit,
			key: "skills.roots",
			type: "string_list",
			default_value: [],
			global_value: ["skills"],
			project_value: [],
		};
		expect(fieldInput(enabled, "project")).toBe(false);
		expect(fieldInput(roots, "project")).toBe("");
		expect(
			prepareSettingsChanges([enabled, roots], {
				[enabled.key]: { input: false },
				[roots.key]: { input: "" },
			}),
		).toEqual([
			{ key: enabled.key, value: false },
			{ key: roots.key, value: [] },
		]);
	});
	it("shows a project override while editing Global", () => {
		const html = renderToStaticMarkup(
			createElement(SettingsField, {
				field: limit,
				scope: "global",
				disabled: false,
				onChange: () => undefined,
			}),
		);
		expect(html).toContain("This project overrides this value: 5");
		expect(html).toContain('value="3"');
		expect(html).toContain('aria-label="Reset Repair attempts"');
	});
});

describe("Settings source badges", () => {
	const render = (field: SettingsFieldDTO) =>
		renderToStaticMarkup(
			createElement(SettingsField, {
				field,
				scope: "global",
				disabled: false,
				onChange: () => undefined,
			}),
		);
	it("omits the redundant Default badge without removing descriptions or enabling Reset", () => {
		const html = render({
			...limit,
			global_value: undefined,
			project_value: undefined,
			effective_value: 2,
		});
		expect(html).not.toContain("settings-source-default");
		expect(html).toContain("Automatic retries");
		expect(html).toMatch(
			/disabled=""[^>]*aria-label="Reset Repair attempts"|aria-label="Reset Repair attempts"[^>]*disabled=""/,
		);
	});
	it("keeps a Global badge and enabled Reset for an explicit override equal to the default", () => {
		const html = render({
			...limit,
			global_value: 2,
			project_value: undefined,
			effective_value: 2,
		});
		expect(html).toContain("settings-source-global");
		const reset = html.match(
			/<button[^>]*aria-label="Reset Repair attempts"[^>]*>/,
		)?.[0];
		expect(reset).toBeDefined();
		expect(reset).not.toContain('disabled=""');
	});
});

function findElement(
	node: ReactNode,
	predicate: (element: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>> | undefined {
	if (!node || typeof node !== "object") return undefined;
	if (Array.isArray(node)) {
		for (const child of node) {
			const hit = findElement(child, predicate);
			if (hit) return hit;
		}
		return undefined;
	}
	if (!isValidElement(node)) return undefined;
	const element = node as ReactElement<Record<string, unknown>>;
	if (predicate(element)) return element;
	return findElement(element.props.children as ReactNode, predicate);
}

describe("McpSettingsField local override isolation", () => {
	const globalServer = {
		server_id: "global_docs",
		display_name: "Global Docs",
		enabled: true,
		transport: {
			kind: "streamable_http" as const,
			url: "https://docs.example.invalid/mcp",
			headers: { Authorization: "[configured]" },
		},
	};
	const teamServer = {
		server_id: "team_srv",
		display_name: "Team Server",
		enabled: true,
		transport: {
			kind: "streamable_http" as const,
			url: "https://team.example.invalid/mcp",
		},
	};
	const personalLocalServer = {
		server_id: "personal_local_only",
		display_name: "Personal Local Server",
		enabled: true,
		transport: {
			kind: "stdio" as const,
			command: "node",
			args: ["local-only.mjs"],
			cwd: ".",
		},
	};

	const mcpFieldWithLocalOverride: SettingsFieldDTO = {
		...limit,
		key: "mcp.servers",
		label: "MCP servers",
		description: "MCP servers",
		section: "mcp",
		type: "mcp_servers",
		default_value: [],
		global_value: JSON.stringify([globalServer]),
		project_value: JSON.stringify([teamServer]),
		global_effective_value: JSON.stringify([globalServer]),
		effective_value: JSON.stringify([personalLocalServer]),
		global_inherited_value: JSON.stringify([]),
		project_inherited_value: JSON.stringify([personalLocalServer]),
		project_local_override: true,
	};

	it("shows Local override status and never copies personal project.local.json servers during Inherit -> Override -> Save", () => {
		const drafts: SettingDraft[] = [];
		const renderMcp = (field: SettingsFieldDTO, draft?: SettingDraft) => {
			let tree: ReactNode;
			const Probe = () => {
				tree = McpSettingsField({
					field,
					scope: "project",
					draft,
					disabled: false,
					onChange: (next) => drafts.push(next),
				});
				return tree;
			};
			const html = renderToStaticMarkup(createElement(Probe));
			return { html, tree };
		};

		// Inheriting project scope with a project.local.json override renders the Local badge and note.
		const localInherited = renderMcp({
			...mcpFieldWithLocalOverride,
			project_value: undefined,
		});
		expect(localInherited.html).toContain(">Local<");
		expect(localInherited.html).toContain(
			"Effective servers are currently overridden by .nimblings/project.local.json.",
		);

		// Step 1: Project scope currently overrides MCP; switch source selector to "inherit".
		const initial = renderMcp(mcpFieldWithLocalOverride);
		expect(initial.html).toContain("Team Server");
		const initialSelect = findElement(
			initial.tree,
			(el) =>
				el.type === "select" &&
				el.props["aria-label"] === "MCP servers source",
		);
		expect(initialSelect).toBeDefined();
		const initialOnChange = initialSelect!.props.onChange as (event: {
			target: { value: string };
		}) => void;
		initialOnChange({ target: { value: "inherit" } });
		expect(drafts.at(-1)).toEqual({ reset: true });

		// Step 2: Re-render with the reset draft (preview shows effective local servers with accurate label).
		const afterInherit = renderMcp(mcpFieldWithLocalOverride, drafts.at(-1));
		expect(afterInherit.html).toContain("Effective from project.local.json:");
		expect(afterInherit.html).toContain("Personal Local Server");

		// Step 3: Switch source selector back to "override" -> must seed from Global (teamSeed), NEVER project.local.json.
		const inheritSelect = findElement(
			afterInherit.tree,
			(el) =>
				el.type === "select" &&
				el.props["aria-label"] === "MCP servers source",
		);
		expect(inheritSelect).toBeDefined();
		const inheritOnChange = inheritSelect!.props.onChange as (event: {
			target: { value: string };
		}) => void;
		inheritOnChange({ target: { value: "override" } });
		const overrideDraft = drafts.at(-1);
		expect(overrideDraft).toBeDefined();
		expect("input" in overrideDraft!).toBe(true);

		// Step 4: Prepare save changes for project.json -> personal_local_only must NOT leak into team config,
		// and global credential markers must be blanked for re-entry.
		const changes = prepareSettingsChanges([mcpFieldWithLocalOverride], {
			"mcp.servers": overrideDraft!,
		});
		expect(changes).toHaveLength(1);
		const firstChange = changes[0]!;
		expect("value" in firstChange).toBe(true);
		const savedServers = JSON.parse(
			String("value" in firstChange ? firstChange.value : "[]"),
		) as Array<{
			server_id: string;
			transport: { headers?: Record<string, string> };
		}>;
		expect(savedServers.map((s) => s.server_id)).toEqual(["global_docs"]);
		expect(JSON.stringify(changes)).not.toContain("personal_local_only");
		expect(savedServers[0]?.transport.headers?.Authorization).toBe("");
	});
});

it("explains manual deletion and links to workspace storage", () => {
	const html = renderToStaticMarkup(createElement(AttachmentPolicyNote));
	expect(html).toContain("20 days");
	expect(html).toContain("Open Workspace Storage Manager");
	expect(html).toContain("no Trash");
});

it.each([
	["mcp", "Stop MCP", "mcp-runtime/stop", "Stopped active MCP servers."],
	["skills", "Refresh Skills", "skill-catalog/refresh", "Skill catalog refreshed."],
] as const)("runs the %s action for the open Session", async (section, label, route, notice) => {
	scene.section = section;
	scene.data = {
		...cleanSettings,
		fields: [{ ...limit, section }],
		skill_paths: { global: "/global", project: "/project", projectLocal: "/local" },
		mcp_runtime: { servers: [{ server_id: "docs", state: "ready", tool_count: 1, transport_kind: "stdio" }] },
	};
	expect(pageHtml()).toContain(label + " is available when a Session is open.");
	expect(pageHtml()).not.toContain(">" + label + "</button>");
	const fetcher = vi.fn(async (_path: string, _init: RequestInit) => Response.json({ status: "completed" }));
	vi.stubGlobal("fetch", fetcher);
	let click!: () => void;
	function Capture() {
		const page = SettingsPage({ sessionId: "session_test", onClose: () => undefined });
		const status = findElement(page, element => element.type === McpRuntimeStatus);
		const sectionView = status ? McpRuntimeStatus(status.props as Parameters<typeof McpRuntimeStatus>[0]) : page;
		const button = findElement(sectionView, element => element.type === "button" && element.props.children === label);
		expect(button?.props.disabled).toBe(false);
		click = button!.props.onClick as () => void;
		return page;
	}
	expect(renderToStaticMarkup(createElement(Capture))).toContain(label);
	await click();
	const [path, init] = fetcher.mock.calls[0];
	expect(path).toBe("/sessions/session_test/" + route);
	expect(init.method).toBe("POST");
	expect(JSON.parse(String(init.body))).toEqual({ client_command_id: expect.any(String), payload: {} });
	expect(scene.invalidate).toHaveBeenCalledWith({ queryKey: ["settings"] });
	expect(scene.invalidate).toHaveBeenCalledWith({ queryKey: ["read", "session_test"] });
	expect(scene.feedback).toHaveBeenCalledWith(notice);
});

it("reports a rejected refresh even when the HTTP request succeeded", async () => {
	vi.stubGlobal("fetch", async () => Response.json({ status: "failed", error: { message: "Active FlowRuns" } }));
	await expect(refreshSessionSkillCatalog("session_test")).rejects.toThrow("Active FlowRuns");
});

it.each([["stopped", false], ["ready", true]] as const)("disables Stop MCP for state %s with busy=%s", (state, busy) => {
	const html = renderToStaticMarkup(createElement(McpRuntimeStatus, {
		runtime: { servers: [{ server_id: "docs", state, tool_count: 0, transport_kind: "stdio" }] },
		onStop: vi.fn(), stopBusy: busy,
	}));
	expect(action(html, "Stop MCP")).toContain("disabled");
});
