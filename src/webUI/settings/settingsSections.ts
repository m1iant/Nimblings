import {
	Bot,
	Compass,
	Image,
	Paperclip,
	Palette,
	ShieldCheck,
	Sparkles,
	Plug,
} from "lucide-react";
import type {
	SettingsFieldDTO,
} from "../../server";
import { THEMES } from "../components/theme";

export const sections = [
	{
		id: "setup",
		title: "Setup guide",
		subtitle: "Configure your proxy and choose which detected models to add.",
		icon: Compass,
	},
	{
		id: "models",
		title: "Models & providers",
		subtitle: "Choose the models behind your agents.",
		icon: Bot,
	},
	{
		id: "images",
		title: "Image generation",
		subtitle: "Configure how your agents generate and edit images.",
		icon: Image,
	},
	{
		id: "attachments",
		title: "Attachments",
		subtitle: "Manage large session files across all workspaces.",
		icon: Paperclip,
	},
	{
		id: "skills",
		title: "Skills",
		subtitle: "Choose where Nimblings finds reusable skills.",
		icon: Sparkles,
	},
	{
		id: "runtime",
		title: "Runtime",
		subtitle: "Set execution limits and model request behavior.",
		icon: ShieldCheck,
	},
	{
		id: "mcp",
		title: "MCP servers",
		subtitle: "Connect tools and applications to your agents.",
		icon: Plug,
	},
	{
		id: "appearance",
		title: "Appearance",
		subtitle: "Choose how this browser shows Nimblings.",
		icon: Palette,
	},
] as const;

export const appearanceSearchText = ["appearance", "theme", ...THEMES.flatMap((theme) => [theme.label, theme.description])].join(" ").toLowerCase();

export type Section = (typeof sections)[number]["id"];

export function groupFields(fields: SettingsFieldDTO[]) {
	const groups = [
		{
			name: "Default agent",
			note: "Captain, ordinary Agents and Teammate defaults",
			matches: (f: SettingsFieldDTO) =>
				f.key.startsWith("models.captain_graph_generator."),
		},
		{
			name: "Default AINode",
			note: "AINodes without an assigned Teammate",
			matches: (f: SettingsFieldDTO) =>
				f.key.startsWith("models.flow_runtime."),
		},
		{
			name: "Nimbling agent",
			note: "Temporary Nimblings spawned during execution",
			matches: (f: SettingsFieldDTO) =>
				f.key.startsWith("models.nimbling_agent."),
		},
		{
			name: "Network proxies",
			note: "Reusable HTTP/HTTPS and SOCKS5 proxies for model providers (Global only)",
			matches: (f: SettingsFieldDTO) =>
				f.key === "models.proxies" ||
				f.key === "models.default_proxy_id" ||
				f.key.endsWith(".proxy_id"),
		},
		{
			name: "Provider access",
			note: "Local OAuth, API Key, and Gateway Base URL",
			matches: (f: SettingsFieldDTO) =>
				f.type === "secret" ||
				f.key.endsWith("auth_source") ||
				f.key.endsWith("base_url") ||
				f.key.endsWith("api_key_env"),
		},
		{
			name: "Provider defaults",
			note: "Fallback values for roles above; environment keys are optional",
			matches: (f: SettingsFieldDTO) =>
				f.section === "models" &&
				(f.key.startsWith("models.providers.") ||
					f.key.startsWith("models.default_")),
		},
		{
			name: "Image provider",
			matches: (f: SettingsFieldDTO) => f.section === "images",
		},
		{
			name: "Large file retention",
			matches: (f: SettingsFieldDTO) => f.section === "attachments",
		},
		{
			name: "Skill discovery",
			matches: (f: SettingsFieldDTO) => f.section === "skills",
		},
		{
			name: "Execution limits",
			matches: (f: SettingsFieldDTO) => f.section === "runtime",
		},
		{
			name: "Server configuration",
			matches: (f: SettingsFieldDTO) => f.section === "mcp",
		},
	];
	const remaining = new Set(fields);
	return groups
		.map((group) => {
			const selected = [...remaining].filter(group.matches);
			for (const field of selected) remaining.delete(field);
			return { ...group, fields: selected };
		})
		.filter((group) => group.fields.length);
}
