import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type {
	SettingsFieldDTO,
	SettingsReadDTO,
	SettingsScope,
} from "../../../../../server/settings/settingsContracts";
import { ModelsWorkbench } from "../../../../../webUI/settings/modelsWorkbench";
import type { SettingDraft } from "../../../../../webUI/settings/settingsDraft";

function makeField(
	key: string,
	type: SettingsFieldDTO["type"],
	value?: string,
): SettingsFieldDTO {
	const resolved = value ?? null;
	return {
		key,
		section: "models",
		label: key,
		description: key,
		type,
		effective_value: resolved,
		global_effective_value: resolved,
		global_value: resolved,
		source: value !== undefined ? "global" : "default",
		global_inherited_value: null,
		project_inherited_value: resolved,
	};
}

function makeSettingsData(overrides?: {
	proxies?: Record<string, unknown>[];
	defaultProxyId?: string;
	openaiProxyId?: string;
	anthropicProxyId?: string;
	customProviders?: Record<string, unknown>[];
}): SettingsReadDTO {
	return {
		status: "ok",
		scopes: {
			global: { path: "/global/config.json", exists: true, revision: "g1" },
			project: { path: "/project/project.json", exists: false, revision: "p1" },
		},
		restart_required: false,
		notices: [],
		provider_catalog: {
			openai: {
				id: "openai",
				label: "OpenAI (Local OAuth - Codex)",
				kind: "builtin",
				protocol: "openai_responses",
				auth_status: "codex_login",
				models: [{ value: "gpt-5.4", label: "gpt-5.4" }],
			},
			anthropic: {
				id: "anthropic",
				label: "Anthropic (Local OAuth - Claude)",
				kind: "builtin",
				protocol: "anthropic_messages",
				auth_status: "claude_oauth",
				models: [{ value: "claude-sonnet-4-6", label: "claude-sonnet-4-6" }],
			},
			litellm: {
				id: "litellm",
				label: "LiteLLM",
				kind: "custom",
				protocol: "openai_responses",
				auth_status: "configured",
				models: [{ value: "gpt-4.1", label: "gpt-4.1" }],
			},
		},
		fields: [
			makeField(
				"models.proxies",
				"model_proxies",
				JSON.stringify(overrides?.proxies ?? []),
			),
			makeField("models.default_proxy_id", "string", overrides?.defaultProxyId),
			makeField(
				"models.providers.openai.proxy_id",
				"string",
				overrides?.openaiProxyId,
			),
			makeField(
				"models.providers.anthropic.proxy_id",
				"string",
				overrides?.anthropicProxyId,
			),
			makeField("models.providers.gateway.proxy_id", "string", undefined),
			makeField(
				"models.custom_providers",
				"custom_providers",
				JSON.stringify(overrides?.customProviders ?? []),
			),
			makeField("models.aliases", "model_aliases", "[]"),
		],
	};
}

function collectElements(node: ReactNode, out: ReactElement[] = []): ReactElement[] {
	if (!node) return out;
	if (Array.isArray(node)) {
		for (const item of node) collectElements(item, out);
		return out;
	}
	if (isValidElement(node)) {
		out.push(node);
		const props = node.props as { children?: ReactNode };
		if (props.children !== undefined) collectElements(props.children, out);
	}
	return out;
}

function CaptureWorkbenchTree(props: {
	data: SettingsReadDTO;
	onChangeField: (
		scope: SettingsScope,
		key: string,
		draft: SettingDraft,
	) => void;
	onCaptured: (tree: ReactNode) => void;
}) {
	props.onCaptured(
		ModelsWorkbench({
			tab: "providers",
			data: props.data,
			globalDrafts: {},
			projectDrafts: {},
			busy: false,
			refreshingProviders: false,
			onChangeField: props.onChangeField,
			onRefreshProviders: vi.fn(),
		}),
	);
	return null;
}

describe("ModelsWorkbench Network Proxies & per-provider proxy UI", () => {
	it("renders Network Proxies, Global Default Proxy, and per-provider proxy selectors for OAuth and LiteLLM", () => {
		const data = makeSettingsData({
			proxies: [
				{
					id: "sample-https",
					label: "Example HTTPS",
					url: "https://proxy.example.test:8443",
					username: "alice",
					password_set: true,
				},
				{
					id: "local-socks",
					label: "Local SOCKS5",
					url: "socks5h://127.0.0.1:7890",
				},
			],
			defaultProxyId: "sample-https",
			openaiProxyId: "local-socks",
			customProviders: [
				{
					id: "litellm",
					label: "LiteLLM",
					protocol: "openai_responses",
					base_url: "http://127.0.0.1:4000/v1",
					auth_source: "api_key_env",
					api_key_env: "LITELLM_API_KEY",
					proxy_id: "direct",
				},
			],
		});

		const html = renderToStaticMarkup(
			createElement(ModelsWorkbench, {
				tab: "providers",
				data,
				globalDrafts: {},
				projectDrafts: {},
				busy: false,
				refreshingProviders: false,
				onChangeField: vi.fn(),
				onRefreshProviders: vi.fn(),
			}),
		);

		expect(html).toContain("Network Proxies");
		expect(html).toContain("Global Default Proxy");
		expect(html).toContain("Global (All providers)");
		expect(html).toContain("Set as Global");
		expect(html).toContain('aria-label="Global model proxy"');
		expect(html).toContain('aria-label="OpenAI proxy"');
		expect(html).toContain('aria-label="Anthropic proxy"');
		expect(html).toContain('aria-label="Provider 1 proxy"');
		expect(html).toContain("Inherit Global (Example HTTPS)");
		expect(html).toContain("Example HTTPS (HTTPS TLS · proxy.example.test:8443)");
		expect(html).toContain("Local SOCKS5 (SOCKS5 · 127.0.0.1:7890)");
	});

	it("auto-extracts credentials when pasting a full proxy URL, toggles Global scope, and cleans up references on delete", () => {
		const changes: { scope: SettingsScope; key: string; draft: SettingDraft }[] = [];
		const onChangeField = (
			scope: SettingsScope,
			key: string,
			draft: SettingDraft,
		) => {
			changes.push({ scope, key, draft });
		};

		const data = makeSettingsData({
			proxies: [
				{
					id: "proxy-1",
					label: "Proxy 1",
					url: "http://127.0.0.1:7890",
				},
			],
			defaultProxyId: "proxy-1",
			openaiProxyId: "proxy-1",
			customProviders: [
				{
					id: "litellm",
					label: "LiteLLM",
					protocol: "openai_responses",
					base_url: "http://127.0.0.1:4000/v1",
					auth_source: "api_key_env",
					api_key_env: "LITELLM_API_KEY",
					proxy_id: "proxy-1",
				},
			],
		});

		let tree: ReactNode = null;
		renderToStaticMarkup(
			createElement(CaptureWorkbenchTree, {
				data,
				onChangeField,
				onCaptured: (captured) => {
					tree = captured;
				},
			}),
		);

		const elements = collectElements(tree);

		// 1. Pasting full authenticated SOCKS5H URL into Proxy 1 address splits cleanly
		const addrInput = elements.find(
			(el) =>
				el.type === "input" &&
				(el.props as Record<string, unknown>)["aria-label"] === "Proxy 1 address",
		);
		expect(addrInput).toBeDefined();
		if (!addrInput) return;
		(
			addrInput.props as {
				onChange: (event: { target: { value: string } }) => void;
			}
		).onChange({
			target: { value: "socks5h://bob:my-pass@127.0.0.1:1080" },
		});

		const proxyEdit = changes.find((c) => c.key === "models.proxies");
		expect(proxyEdit).toBeDefined();
		if (!proxyEdit) return;
		const updatedProxies = JSON.parse(
			String((proxyEdit.draft as { input: string }).input),
		) as Record<string, unknown>[];
		expect(updatedProxies[0]).toMatchObject({
			id: "proxy-1",
			url: "socks5h://127.0.0.1:1080",
			username: "bob",
			password: "my-pass",
		});

		// 2. Deleting Proxy 1 cleans up default_proxy_id, openai.proxy_id, and litellm.proxy_id
		changes.length = 0;
		const deleteBtn = elements.find(
			(el) =>
				el.type === "button" &&
				(el.props as Record<string, unknown>)["aria-label"] === "Remove proxy 1",
		);
		expect(deleteBtn).toBeDefined();
		if (!deleteBtn) return;
		(deleteBtn.props as { onClick: () => void }).onClick();

		expect(changes).toContainEqual({
			scope: "global",
			key: "models.proxies",
			draft: { input: "[]" },
		});
		expect(changes).toContainEqual({
			scope: "global",
			key: "models.default_proxy_id",
			draft: { reset: true },
		});
		expect(changes).toContainEqual({
			scope: "global",
			key: "models.providers.openai.proxy_id",
			draft: { reset: true },
		});
		const cpChange = changes.find((c) => c.key === "models.custom_providers");
		expect(cpChange).toBeDefined();
		if (!cpChange) return;
		const updatedCustom = JSON.parse(
			String((cpChange.draft as { input: string }).input),
		) as Record<string, unknown>[];
		expect(updatedCustom[0]?.proxy_id).toBeUndefined();
	});

	it("renders malformed proxy DTOs safely, rejects malformed credentialed pastes without leaking secrets, and invalidates draft passwords when endpoint changes", () => {
		const malformedData = makeSettingsData({
			proxies: [
				{ id: 123, url: undefined } as unknown as Record<string, unknown>,
				{
					id: "sample-https",
					label: "Example HTTPS",
					url: "https://proxy.example.test:8443",
					username: "alice",
					password_set: true,
				},
			],
		});

		// Must not crash when DTO contains malformed entries
		const html = renderToStaticMarkup(
			createElement(ModelsWorkbench, {
				tab: "providers",
				data: malformedData,
				globalDrafts: {},
				projectDrafts: {},
				busy: false,
				refreshingProviders: false,
				onChangeField: vi.fn(),
				onRefreshProviders: vi.fn(),
			}),
		);
		expect(html).toContain("Malformed proxy entry");

		// Capture element tree for interaction checks
		const changes: { scope: SettingsScope; key: string; draft: SettingDraft }[] = [];
		const onChangeField = (
			scope: SettingsScope,
			key: string,
			draft: SettingDraft,
		) => {
			changes.push({ scope, key, draft });
		};
		let tree: ReactNode = null;
		renderToStaticMarkup(
			createElement(CaptureWorkbenchTree, {
				data: malformedData,
				onChangeField,
				onCaptured: (captured) => {
					tree = captured;
				},
			}),
		);
		const elements = collectElements(tree);

		// Malformed credentialed URL paste MUST be rejected and NOT written to draft URL
		const addr2 = elements.find(
			(el) =>
				el.type === "input" &&
				(el.props as Record<string, unknown>)["aria-label"] === "Proxy 2 address",
		);
		expect(addr2).toBeDefined();
		if (!addr2) return;
		(
			addr2.props as {
				onChange: (event: { target: { value: string } }) => void;
			}
		).onChange({
			target: { value: "https://alice:top-secret-pw@proxy.example.test:8443/path?x=1" },
		});
		expect(changes.length).toBe(0);

		// Changing protocol on a proxy with an actual UNSAVED draft password drops the unsaved password
		const withUnsavedPwData = makeSettingsData({
			proxies: [
				{
					id: "sample-https",
					label: "Example HTTPS",
					url: "https://proxy.example.test:8443",
					username: "alice",
					password_set: true,
				},
			],
		});
		const unsavedGlobalDrafts: Record<string, SettingDraft> = {
			"models.proxies": {
				input: JSON.stringify([
					{
						id: "sample-https",
						label: "Example HTTPS",
						url: "https://proxy.example.test:8443",
						username: "alice",
						password: "unsaved-typed-password",
						password_set: true,
					},
				]),
			},
		};
		let tree2: ReactNode = null;
		const changes2: { scope: SettingsScope; key: string; draft: SettingDraft }[] = [];
		renderToStaticMarkup(
			createElement(() => {
				const rendered = ModelsWorkbench({
					tab: "providers",
					data: withUnsavedPwData,
					globalDrafts: unsavedGlobalDrafts,
					projectDrafts: {},
					busy: false,
					refreshingProviders: false,
					onChangeField: (scope, key, draft) => changes2.push({ scope, key, draft }),
					onRefreshProviders: vi.fn(),
				});
				tree2 = rendered;
				return rendered;
			}),
		);
		const els2 = collectElements(tree2);
		const proto2 = els2.find(
			(el) =>
				el.type === "select" &&
				(el.props as Record<string, unknown>)["aria-label"] === "Proxy 1 protocol",
		);
		expect(proto2).toBeDefined();
		if (!proto2) return;
		(
			proto2.props as {
				onChange: (event: { target: { value: string } }) => void;
			}
		).onChange({ target: { value: "socks5h" } });
		expect(changes2.length).toBe(1);
		const firstProtoChange = changes2[0];
		expect(firstProtoChange).toBeDefined();
		if (!firstProtoChange) return;
		const afterProto = JSON.parse(
			String((firstProtoChange.draft as { input: string }).input),
		) as Record<string, unknown>[];
		expect(afterProto[0]?.url).toBe("socks5h://proxy.example.test:8443");
		expect(afterProto[0]?.password).toBeUndefined();

		// Deleting a proxy whose draft ID collides with another proxy ('sample') MUST NOT wipe 'sample' references
		const collisionData = makeSettingsData({
			proxies: [
				{ id: "local", label: "Local", url: "socks5h://127.0.0.1:7890" },
				{ id: "sample", label: "Example", url: "https://proxy.example.test:8443" },
			],
			defaultProxyId: "sample",
			openaiProxyId: "sample",
		});
		const collisionDrafts: Record<string, SettingDraft> = {
			"models.proxies": {
				input: JSON.stringify([
					{
						id: "sample",
						previous_id: "local",
						label: "Local",
						url: "socks5h://127.0.0.1:7890",
					},
					{
						id: "sample",
						label: "Example",
						url: "https://proxy.example.test:8443",
					},
				]),
			},
		};
		let tree3: ReactNode = null;
		const changes3: { scope: SettingsScope; key: string; draft: SettingDraft }[] = [];
		renderToStaticMarkup(
			createElement(() => {
				const rendered = ModelsWorkbench({
					tab: "providers",
					data: collisionData,
					globalDrafts: collisionDrafts,
					projectDrafts: {},
					busy: false,
					refreshingProviders: false,
					onChangeField: (scope, key, draft) => changes3.push({ scope, key, draft }),
					onRefreshProviders: vi.fn(),
				});
				tree3 = rendered;
				return rendered;
			}),
		);
		const els3 = collectElements(tree3);
		const deleteRow1 = els3.find(
			(el) =>
				el.type === "button" &&
				(el.props as Record<string, unknown>)["aria-label"] === "Remove proxy 1",
		);
		expect(deleteRow1).toBeDefined();
		if (!deleteRow1) return;
		(deleteRow1.props as { onClick: () => void }).onClick();
		// Must NOT touch default_proxy_id ('sample') or openai.proxy_id ('sample')!
		expect(changes3.some((c) => c.key === "models.default_proxy_id")).toBe(false);
		expect(changes3.some((c) => c.key === "models.providers.openai.proxy_id")).toBe(false);

		// Credentialed paste with invalid port (port 0) MUST be rejected, and unbound passwords
		// on an invalid/incomplete endpoint MUST be dropped if retargeted to a valid endpoint
		const portZeroData = makeSettingsData({
			proxies: [
				{
					id: "new-proxy",
					label: "New Proxy",
					url: "http://a.invalid:0",
				},
			],
		});
		const unboundDrafts: Record<string, SettingDraft> = {
			"models.proxies": {
				input: JSON.stringify([
					{
						id: "new-proxy",
						label: "New Proxy",
						url: "http://a.invalid:0",
						password: "should-not-transfer",
					},
				]),
			},
		};
		let tree4: ReactNode = null;
		const changes4: { scope: SettingsScope; key: string; draft: SettingDraft }[] = [];
		renderToStaticMarkup(
			createElement(() => {
				const rendered = ModelsWorkbench({
					tab: "providers",
					data: portZeroData,
					globalDrafts: unboundDrafts,
					projectDrafts: {},
					busy: false,
					refreshingProviders: false,
					onChangeField: (scope, key, draft) => changes4.push({ scope, key, draft }),
					onRefreshProviders: vi.fn(),
				});
				tree4 = rendered;
				return rendered;
			}),
		);
		const els4 = collectElements(tree4);
		// Password input MUST be disabled while endpoint is invalid (port 0)
		const pw4 = els4.find(
			(el) =>
				el.type === "input" &&
				(el.props as Record<string, unknown>)["aria-label"] === "Proxy 1 password",
		);
		expect(pw4).toBeDefined();
		if (!pw4) return;
		expect((pw4.props as Record<string, unknown>).disabled).toBe(true);

		const addr4 = els4.find(
			(el) =>
				el.type === "input" &&
				(el.props as Record<string, unknown>)["aria-label"] === "Proxy 1 address",
		);
		expect(addr4).toBeDefined();
		if (!addr4) return;
		// Pasting credentialed URL with port 0 MUST NOT write to draft
		(
			addr4.props as { onChange: (e: { target: { value: string } }) => void }
		).onChange({ target: { value: "http://alice:pw@a.invalid:0" } });
		expect(changes4.length).toBe(0);

		// Retargeting from invalid endpoint to a valid endpoint MUST drop the unbound password
		(
			addr4.props as { onChange: (e: { target: { value: string } }) => void }
		).onChange({ target: { value: "b.invalid:8123" } });
		expect(changes4.length).toBe(1);
		const firstRetarget = changes4[0];
		expect(firstRetarget).toBeDefined();
		if (!firstRetarget) return;
		const retargeted = JSON.parse(
			String((firstRetarget.draft as { input: string }).input),
		) as Record<string, unknown>[];
		expect(retargeted[0]?.url).toBe("http://b.invalid:8123");
		expect(retargeted[0]?.password).toBeUndefined();
	});
});

describe("Provider credential controls", () => {
	function renderControls(data: SettingsReadDTO, tab: "providers" | "project" = "providers") {
		const drafts: Record<string, SettingDraft> = {};
		const onChangeField = vi.fn((_scope: SettingsScope, key: string, draft: SettingDraft) => {
			drafts[key] = draft;
		});
		function render() {
			let controls: ReactElement[] = [];
			function Capture() {
				const tree = ModelsWorkbench({
					data, tab, busy: false, refreshingProviders: false,
					globalDrafts: tab === "providers" ? drafts : {},
					projectDrafts: tab === "project" ? drafts : {},
					onChangeField, onRefreshProviders: vi.fn(),
				});
				controls = collectElements(tree);
				return tree;
			}
			const html = renderToStaticMarkup(createElement(Capture));
			const buttons = (name: string) => controls.filter(el => el.type === "button" &&
				(el.props as { children: string }).children === name)
				.map(el => el.props as { onClick: () => void });
			const input = (name: string) => controls.find(el =>
				(el.props as Record<string, unknown>)["aria-label"] === name)?.props as {
					checked?: boolean;
					onChange: (event: { target: { checked?: boolean; value?: string } }) => void;
				};
			return { html, buttons, input };
		}
		return { render, drafts, onChangeField };
	}

	it("clears, restores and replaces a saved key and clears it on switching to an environment variable", () => {
		const data = makeSettingsData({ customProviders: [{
			id: "example", base_url: "https://example.invalid", auth_source: "api_key", api_key_set: true,
		}] });
		const { render, drafts } = renderControls(data);
		const provider = () => JSON.parse((drafts["models.custom_providers"] as { input: string }).input)[0];
		render().buttons("Clear")[0]!.onClick();
		expect(provider()).toMatchObject({ api_key: "", clear_api_key: true });
		expect(render().html).toContain("Key will be cleared on save");
		render().buttons("Restore")[0]!.onClick();
		expect(provider().clear_api_key).toBe(false);
		render().buttons("Clear")[0]!.onClick();
		render().input("Provider 1 API key").onChange({ target: { value: "replacement" } });
		expect(provider()).toMatchObject({ api_key: "replacement", clear_api_key: false });
		render().input("Provider 1 key source").onChange({ target: { value: "api_key_env" } });
		expect(provider()).toMatchObject({ api_key: "", clear_api_key: true, auth_source: "api_key_env" });
		expect(render().html).toContain("Key will be cleared on save");
	});

	it("resets only saved fields in the active scope, including a gateway missing from the catalog", () => {
		const data = makeSettingsData();
		for (const id of ["openai", "anthropic", "gateway"]) {
			data.fields.push({ ...makeField(`models.providers.${id}.api_key`, "secret"),
				global_secret_set: true, project_secret_set: id === "openai" });
		}
		data.fields.push(makeField("models.providers.gateway.model_id", "string", "legacy"));
		const { render, onChangeField } = renderControls(data);
		const clears = render().buttons("Clear API key");
		expect(clears).toHaveLength(3);
		for (const button of clears) button.onClick();
		for (const id of ["openai", "anthropic", "gateway"]) {
			expect(onChangeField).toHaveBeenCalledWith("global", `models.providers.${id}.api_key`, { reset: true });
		}
		expect(render().html).toContain("Key will be cleared on save");
		onChangeField.mockClear();
		render().buttons("Remove / Reset Gateway")[0]!.onClick();
		expect(onChangeField).toHaveBeenCalledTimes(2);
		expect(onChangeField).toHaveBeenCalledWith("global", "models.providers.gateway.model_id", { reset: true });
		expect(render().html).toContain("Gateway will reset on save");
		const project = renderControls(data, "project");
		project.render().buttons("Inherit")[0]!.onClick();
		expect(project.onChangeField).toHaveBeenCalledWith("project", "models.providers.openai.api_key", { reset: true });
		expect(project.render().buttons("Remove / Reset Gateway")).toHaveLength(0);
	});

	it("updates each OAuth toggle immediately", () => {
		const data = makeSettingsData();
		const { render, onChangeField } = renderControls(data);
		for (const label of ["OpenAI", "Anthropic"]) {
			const key = `models.providers.${label.toLowerCase()}.local_oauth_enabled`;
			data.fields.push({ ...makeField(key, "boolean"), global_effective_value: true, global_value: true });
			const name = label + " local OAuth";
			expect(render().input(name).checked).toBe(true);
			render().input(name).onChange({ target: { checked: false } });
			expect(onChangeField).toHaveBeenCalledWith("global", key, { input: false });
			expect(render().input(name).checked).toBe(false);
			expect(render().html).toContain("Disabled");
			render().input(name).onChange({ target: { checked: true } });
			expect(render().input(name).checked).toBe(true);
		}
	});
});
