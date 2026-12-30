import { Plus, RotateCcw } from "lucide-react";
import { useRef } from "react";
import type { AuthoredMcpServer } from "../../config";
import type {
	SettingsFieldDTO,
	SettingsScope,
} from "../../server";
import type { SettingDraft } from "./settingsDraft";
import "./settings-mcp.css";
import { CONFIGURED, McpServerEditor } from "./mcpServerEditor";

function parseMcpEditorValue(value: unknown): AuthoredMcpServer[] {
	if (typeof value !== "string" || !value) return [];
	try {
		const parsed: unknown = JSON.parse(value);
		return Array.isArray(parsed) ? (parsed as AuthoredMcpServer[]) : [];
	} catch {
		return [];
	}
}

export function McpSettingsField(props: {
	field: SettingsFieldDTO;
	scope: SettingsScope;
	draft?: SettingDraft;
	disabled: boolean;
	onChange: (draft: SettingDraft) => void;
}) {
	const { field, scope, draft } = props;
	const scoped = scope === "global" ? field.global_value : field.project_value;
	const inherited =
		scope === "global"
			? field.global_inherited_value
			: field.project_inherited_value;
	const teamSeed = parseMcpEditorValue(
		scope === "project" ? field.global_effective_value : field.global_inherited_value,
	);
	const effective =
		scope === "global"
			? field.global_effective_value
			: field.project_local_override
				? field.global_effective_value
				: field.effective_value;
	const overridden = draft ? "input" in draft : scoped !== undefined;
	const inheriting = scope === "project" && !overridden;
	const servers = parseMcpEditorValue(
		draft
			? "input" in draft
				? draft.input
				: inherited
			: (scoped ?? effective),
	);
	const rowKeys = useRef<string[]>([]);
	rowKeys.current.length = Math.min(rowKeys.current.length, servers.length);
	while (rowKeys.current.length < servers.length)
		rowKeys.current.push(crypto.randomUUID());
	const update = (next: AuthoredMcpServer[]) =>
		props.onChange({ input: JSON.stringify(next) });
	const edit = (index: number, next: AuthoredMcpServer) =>
		update(servers.map((server, i) => (i === index ? next : server)));
	const add = (godot: boolean) => {
		const base = godot ? "godot" : "server";
		let id = base;
		for (
			let index = 2;
			servers.some((server) => server.server_id === id);
			index++
		)
			id = `${base}_${index}`;
		update([
			...servers,
			{
				server_id: id,
				display_name: godot ? "Godot" : "New MCP server",
				enabled: true,
				transport: {
					kind: "stdio",
					command: "npx",
					args: godot ? ["-y", "@satelliteoflove/godot-mcp"] : [],
					cwd: ".",
				},
			},
		]);
	};
	return (
		<section
			className={`settings-mcp${draft ? " is-modified" : ""}`}
			data-setting-key={field.key}
			aria-label="MCP servers"
		>
			<header className="mcp-list-header">
				<div>
					<h3>
						MCP servers{" "}
						<span className="settings-source">
							{draft
								? "Unsaved"
								: inheriting
									? field.project_local_override
										? "Local"
										: "Inherit"
									: scope === "global"
										? "Global"
										: "Project"}
						</span>
					</h3>
					<p>
						Connect tools your agents can use. Save your changes, then Apply to
						connect.
						{scope === "project" && field.project_local_override
							? " Effective servers are currently overridden by .nimblings/project.local.json."
							: ""}
					</p>
				</div>
				{scope === "project" ? (
					<select
						aria-label="MCP servers source"
						value={inheriting ? "inherit" : "override"}
						disabled={props.disabled}
						onChange={(event) => {
							if (event.target.value === "inherit")
								props.onChange({ reset: true });
							else
								update(
									teamSeed.map((server) => {
										// Credentials belong to their saved scope. A new override needs
										// replacement values instead of a marker for another scope, and
										// must never copy personal servers from project.local.json.
										const transport = server.transport;
										const clean = (
											values: Record<string, string> | undefined,
										) =>
											values &&
											Object.fromEntries(
												Object.entries(values).map(([key, value]) => [
													key,
													value === CONFIGURED ? "" : value,
												]),
											);
										return {
											...server,
											transport:
												transport.kind === "stdio"
													? { ...transport, env: clean(transport.env) }
													: { ...transport, headers: clean(transport.headers) },
										};
									}),
								);
						}}
					>
						<option value="inherit">Inherit ({parseMcpEditorValue(inherited).map((server) => server.display_name || server.server_id).join(" · ") || "No MCP servers configured"})</option>
						<option value="override">Override in Project</option>
					</select>
				) : null}
			</header>
			{inheriting ? (
				<p className="settings-inherited-value">
					{field.project_local_override && draft && !("input" in draft)
						? "Effective from project.local.json: "
						: "Inherited from Global: "}
					{servers.length
						? servers
								.map((server) => server.display_name || server.server_id)
								.join(" · ")
						: "No MCP servers configured"}
				</p>
			) : null}
			{!servers.length ? (
				<p className="muted">No MCP servers configured.</p>
			) : null}
			{servers.map((server, index) => (
				<McpServerEditor
					key={rowKeys.current[index]}
					server={server}
					disabled={props.disabled || inheriting}
					onChange={(next) => edit(index, next)}
					onRemove={() => {
						rowKeys.current.splice(index, 1);
						update(servers.filter((_, i) => i !== index));
					}}
				/>
			))}
			{!inheriting ? (
				<div className="mcp-actions">
					<button
						type="button"
						className="text-button"
						disabled={props.disabled || servers.length >= 32}
						onClick={() => add(false)}
					>
						<Plus size={14} /> Add server
					</button>
					<button
						type="button"
						className="text-button"
						disabled={props.disabled || servers.length >= 32}
						onClick={() => add(true)}
					>
						Add Godot
					</button>
					<button
						type="button"
						className="settings-reset"
						disabled={props.disabled || !overridden}
						onClick={() => props.onChange({ reset: true })}
					>
						<RotateCcw size={13} /> {scope === "project" ? "Inherit" : "Reset"}
					</button>
				</div>
			) : null}
			<p className="settings-bottom-note">
				The Godot connection needs the Godot MCP addon enabled in your open
				project. When copying a server to another scope, enter its credentials
				again.
			</p>
		</section>
	);
}
