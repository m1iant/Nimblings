import { Plus, Trash2 } from "lucide-react";
import { useRef } from "react";
import type { AuthoredMcpServer } from "../../config";

export const CONFIGURED = "[configured]";

export function McpServerEditor(props: {
	server: AuthoredMcpServer;
	disabled: boolean;
	onChange: (server: AuthoredMcpServer) => void;
	onRemove: () => void;
}) {
	const { server, disabled, onChange } = props;
	const transport = server.transport;
	return (
		<fieldset className="mcp-server-editor" disabled={disabled}>
			<legend>{server.display_name || server.server_id || "MCP server"}</legend>
			<div className="mcp-editor-heading">
				<label className="mcp-enabled">
					<input
						type="checkbox"
						checked={server.enabled !== false}
						onChange={(event) =>
							onChange({ ...server, enabled: event.target.checked })
						}
					/>
					Enabled
				</label>
				<button
					type="button"
					className="text-button"
					aria-label={`Remove ${server.display_name || server.server_id}`}
					onClick={props.onRemove}
				>
					<Trash2 size={14} />
					Remove
				</button>
			</div>
			<div className="mcp-editor-grid">
				<label>
					Name
					<input
						value={server.display_name ?? ""}
						onChange={(event) =>
							onChange({
								...server,
								display_name: event.target.value || undefined,
							})
						}
					/>
				</label>
				<label>
					Server ID
					<input
						spellCheck={false}
						value={server.server_id}
						onChange={(event) =>
							onChange({ ...server, server_id: event.target.value })
						}
					/>
				</label>
				<label>
					Connection
					<select
						value={transport.kind}
						onChange={(event) =>
							onChange({
								...server,
								transport:
									event.target.value === "stdio"
										? { kind: "stdio", command: "npx", args: [], cwd: "." }
										: {
												kind: "streamable_http",
												url: "http://127.0.0.1:3000/mcp",
											},
							})
						}
					>
						<option value="stdio">Local command (stdio)</option>
						<option value="streamable_http">Streamable HTTP</option>
					</select>
				</label>
				{transport.kind === "stdio" ? (
					<>
						<label>
							Command
							<input
								spellCheck={false}
								value={transport.command}
								onChange={(event) =>
									onChange({
										...server,
										transport: { ...transport, command: event.target.value },
									})
								}
							/>
						</label>
						<label className="mcp-full-width">
							Arguments <span className="muted">one per line</span>
							<textarea
								rows={3}
								spellCheck={false}
								value={(transport.args ?? []).join("\n")}
								onChange={(event) =>
									onChange({
										...server,
										transport: {
											...transport,
											args: event.target.value
												? event.target.value.split("\n")
												: [],
										},
									})
								}
							/>
						</label>
						<label className="mcp-full-width">
							Working directory
							<input
								spellCheck={false}
								placeholder="Project folder"
								value={transport.cwd ?? ""}
								onChange={(event) =>
									onChange({
										...server,
										transport: {
											...transport,
											cwd: event.target.value || undefined,
										},
									})
								}
							/>
						</label>
					</>
				) : (
					<label className="mcp-full-width">
						Server URL
						<input
							type="url"
							spellCheck={false}
							value={transport.url}
							onChange={(event) =>
								onChange({
									...server,
									transport: { ...transport, url: event.target.value },
								})
							}
						/>
					</label>
				)}
			</div>
			<details className="mcp-advanced">
				<summary>Environment, credentials and tool access</summary>
				<McpSecretFields
					title={
						transport.kind === "stdio"
							? "Environment variables"
							: "HTTP headers"
					}
					values={
						transport.kind === "stdio" ? transport.env : transport.headers
					}
					onChange={(values) =>
						onChange({
							...server,
							transport:
								transport.kind === "stdio"
									? { ...transport, env: values }
									: { ...transport, headers: values },
						})
					}
				/>
				<div className="mcp-editor-grid">
					<label>
						Allowed tools{" "}
						<span className="muted">one name per line; blank allows all</span>
						<textarea
							rows={2}
							value={(server.tool_allow ?? []).join("\n")}
							onChange={(event) =>
								onChange({ ...server, tool_allow: lines(event.target.value) })
							}
						/>
					</label>
					<label>
						Blocked tools <span className="muted">one name per line</span>
						<textarea
							rows={2}
							value={(server.tool_deny ?? []).join("\n")}
							onChange={(event) =>
								onChange({ ...server, tool_deny: lines(event.target.value) })
							}
						/>
					</label>
				</div>
			</details>
		</fieldset>
	);
}

function lines(value: string): string[] | undefined {
	const result = value
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
	return result.length ? result : undefined;
}

function McpSecretFields(props: {
	title: string;
	values?: Record<string, string>;
	onChange: (values: Record<string, string>) => void;
}) {
	const entries = Object.entries(props.values ?? {});
	const rowKeys = useRef<string[]>([]);
	rowKeys.current.length = Math.min(rowKeys.current.length, entries.length);
	while (rowKeys.current.length < entries.length)
		rowKeys.current.push(crypto.randomUUID());
	return (
		<div className="mcp-secret-fields">
			<h4>{props.title}</h4>
			{entries.map(([key, value], index) => (
				<div className="mcp-secret-row" key={rowKeys.current[index]}>
					<input
						aria-label={`${props.title} name ${index + 1}`}
						spellCheck={false}
						value={key}
						onChange={(event) => {
							if (
								event.target.value !== key &&
								Object.hasOwn(props.values ?? {}, event.target.value)
							)
								return;
							props.onChange(
								Object.fromEntries(
									entries.map(([name, secret], i) => [
										i === index ? event.target.value : name,
										secret,
									]),
								),
							);
						}}
					/>
					<input
						aria-label={`${props.title} value ${index + 1}`}
						type="password"
						autoComplete="off"
						value={value === CONFIGURED ? "" : value}
						placeholder={
							value === CONFIGURED ? "Saved · enter to replace" : "Enter value"
						}
						onChange={(event) =>
							props.onChange({ ...props.values, [key]: event.target.value })
						}
					/>
					<button
						type="button"
						className="text-button"
						aria-label={`Remove ${props.title} ${key}`}
						onClick={() => {
							rowKeys.current.splice(index, 1);
							props.onChange(
								Object.fromEntries(entries.filter(([name]) => name !== key)),
							);
						}}
					>
						<Trash2 size={14} />
					</button>
				</div>
			))}
			<button
				type="button"
				className="text-button"
				onClick={() => {
					let name = "KEY";
					for (let index = 2; Object.hasOwn(props.values ?? {}, name); index++)
						name = `KEY_${index}`;
					props.onChange({ ...props.values, [name]: "" });
				}}
			>
				<Plus size={14} />
				Add value
			</button>
		</div>
	);
}
