import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
	decodeMcpServersEdit,
	resolveMcpServers,
	loadProjectConfig,
	type LoadProjectConfigResult,
	configFilePaths,
	isConfigRecord,
	mergeConfigRecords,
	readLayeredConfig,
	type ConfigFileInput,
	SETTINGS_FIELDS,
	resolveDefaultSkillPaths,
} from "../../config";
import {
	type SettingsFieldDTO,
	type SettingsReadDTO,
	type SettingsScope,
	type SettingsRevisions,
	type SettingsSaveDTO,
} from "./settingsContracts";
import {
	diskRevision,
	getField,
	resolvedSettingsValues,
	safeFieldValue,
	scopeInfo,
	setField,
	validateEffective,
	validateField,
} from "./settingsFieldValues";


export function validateApply(value: unknown): SettingsRevisions {
	if (
		!isConfigRecord(value) ||
		Object.keys(value).some((key) => key !== "revisions") ||
		!isConfigRecord(value.revisions) ||
		Object.keys(value.revisions).length !== 2 ||
		!["global", "project"].every(
			(key) =>
				typeof (value.revisions as Record<string, unknown>)[key] === "string" &&
				((value.revisions as Record<string, string>)[key]?.length ?? 0) <= 128,
		)
	)
		throw new SettingsServiceError(
			400,
			"Provide the saved Global and Project revisions to apply.",
		);
	return value.revisions as SettingsRevisions;
}

export function validateSave(value: unknown): SettingsSaveDTO {
	if (
		!isConfigRecord(value) ||
		typeof value.revision !== "string" ||
		value.revision.length > 128 ||
		!Array.isArray(value.changes) ||
		value.changes.length < 1 ||
		value.changes.length > SETTINGS_FIELDS.length ||
		Object.keys(value).some((key) => key !== "revision" && key !== "changes")
	)
		throw new SettingsServiceError(
			400,
			"Provide a revision and a nonempty list of settings changes.",
		);
	const keys = new Set<string>();
	for (const change of value.changes) {
		if (
			!isConfigRecord(change) ||
			typeof change.key !== "string" ||
			keys.has(change.key) ||
			Object.keys(change).some(
				(key) => !["key", "value", "reset"].includes(key),
			) ||
			(change.reset === true
				? "value" in change
				: !("value" in change) || "reset" in change)
		)
			throw new SettingsServiceError(
				400,
				"Each settings field must occur once with a value or reset: true.",
			);
		keys.add(change.key);
	}
	return value as SettingsSaveDTO;
}


export class SettingsServiceError extends Error {
	constructor(
		readonly statusCode: 400 | 409,
		message: string,
	) {
		super(message);
	}
}
export type SettingsService = {
	read(): Promise<SettingsReadDTO>;
	save(scope: SettingsScope, input: unknown): Promise<SettingsReadDTO>;
	apply(input: unknown): Promise<SettingsReadDTO>;
	reconnectMcp?(input: unknown): Promise<SettingsReadDTO>;
};

export async function createSettingsService(
	input: ConfigFileInput & {
		userHome?: string;
		readEnv?: (name: string) => string | undefined;
		activeRevisions?: SettingsRevisions;
		readMcpRuntime?: () => NonNullable<SettingsReadDTO["mcp_runtime"]>;
		reconnectMcpRuntime?: (serverId: string, assertCurrent: () => void) => Promise<void>;
		applyRuntime?: (
			config: LoadProjectConfigResult,
			assertCurrent: () => void,
		) => Promise<void>;
	},
): Promise<SettingsService> {
	const projectRoot = resolve(input.projectRoot);
	const paths = configFilePaths(input);
	const readInput = {
		...input,
		globalConfigPath: paths.global,
		configPath: paths.project,
	};
	const initial = await readLayeredConfig(readInput);
	let activeRevisions = input.activeRevisions ?? {
		global: initial.global.revision,
		project: initial.project.revision,
	};
	let applying = false;
	const readEnv = input.readEnv ?? ((name: string) => process.env[name]);
	let writeQueue = Promise.resolve();
	async function read(): Promise<SettingsReadDTO> {
		const layers = await readLayeredConfig(readInput);
		const effective = resolvedSettingsValues(layers.value);
		const globalEffective = resolvedSettingsValues(layers.global.value ?? {});
		const defaults = resolvedSettingsValues({});
		const fields = SETTINGS_FIELDS.map((field): SettingsFieldDTO => {
			const globalValue = safeFieldValue(
				field,
				getField(layers.global.value, field.key),
			);
			const projectValue = safeFieldValue(
				field,
				getField(layers.project.value, field.key),
			);
			const effectiveValue = safeFieldValue(
				field,
				getField(effective, field.key),
			);
			const withoutGlobal = structuredClone(layers.global.value ?? {});
			setField(withoutGlobal, field.key, undefined);
			const withoutProject = structuredClone(layers.project.value ?? {});
			setField(withoutProject, field.key, undefined);
			const result: SettingsFieldDTO = {
				...field,
				source:
					getField(layers.project.value, field.key) !== undefined
						? "project"
						: getField(layers.global.value, field.key) !== undefined
							? "global"
							: "default",
				default_value: safeFieldValue(field, getField(defaults, field.key)),
				global_effective_value:
					safeFieldValue(field, getField(globalEffective, field.key)) ?? null,
				global_inherited_value:
					safeFieldValue(
						field,
						getField(resolvedSettingsValues(withoutGlobal), field.key),
					) ?? null,
				project_inherited_value:
					safeFieldValue(
						field,
						getField(
							resolvedSettingsValues(
								mergeConfigRecords(layers.global.value ?? {}, withoutProject),
							),
							field.key,
						),
					) ?? null,
				...(globalValue === undefined ? {} : { global_value: globalValue }),
				...(projectValue === undefined ? {} : { project_value: projectValue }),
				effective_value: effectiveValue ?? null,
			};
			if (field.type === "secret") {
				result.global_secret_set =
					typeof getField(layers.global.value, field.key) === "string";
				result.project_secret_set =
					typeof getField(layers.project.value, field.key) === "string";
			}
			if (field.key.endsWith("api_key_env") || field.type === "secret") {
				const provider = field.key.split(".")[2];
				const status = (config: Record<string, unknown>) => {
					const prefix = `models.providers.${provider}`;
					if (getField(config, `${prefix}.auth_source`) === "codex_chatgpt")
						return "codex_login" as const;
					const key = getField(config, `${prefix}.api_key`);
					const env = getField(config, `${prefix}.api_key_env`);
					return (typeof key === "string" && key.trim()) ||
						(typeof env === "string" && readEnv(env)?.trim())
						? ("configured" as const)
						: ("not_set" as const);
				};
				result.global_credential_status = status(globalEffective);
				result.credential_status = status(effective);
				result.project_inherited_credential_status = status(
					resolvedSettingsValues(
						mergeConfigRecords(layers.global.value ?? {}, withoutProject),
					),
				);
			}
			return result;
		});
		return {
			status: "ok",
			skill_paths: resolveDefaultSkillPaths({
				projectRoot,
				userHome: input.userHome,
			}),
			scopes: {
				global: scopeInfo(layers.global),
				project: scopeInfo(layers.project),
			},
			fields,
			...(input.readMcpRuntime ? {mcp_runtime: input.readMcpRuntime()} : {}),
			restart_required:
				activeRevisions.global !== layers.global.revision ||
				activeRevisions.project !== layers.project.revision,
			runtime: {
				state: applying
					? "applying"
					: activeRevisions.global === layers.global.revision &&
							activeRevisions.project === layers.project.revision
						? "applied"
						: "pending",
				active_revisions: { ...activeRevisions },
				apply_supported: !!input.applyRuntime,
			},
			notices: [
				...layers.diagnostics.map((d) => d.message),
				...resolveMcpServers(layers.value.mcp, projectRoot).diagnostics.map((d) => d.message),
				...(input.applyRuntime
					? []
					: ["Saved settings apply after restarting the Nimblings host."]),
			],
		};
	}
	async function save(
		scope: SettingsScope,
		raw: unknown,
	): Promise<SettingsReadDTO> {
		const request = validateSave(raw);
		const layers = await readLayeredConfig(readInput);
		if (paths.global === paths.project)
			throw new SettingsServiceError(
				400,
				"Global and Project settings must use different files.",
			);
		if (layers.global.diagnostics.length || layers.project.diagnostics.length)
			throw new SettingsServiceError(
				400,
				"Repair the malformed or unreadable configuration file before saving settings.",
			);
		if (request.revision !== layers[scope].revision)
			throw new SettingsServiceError(
				409,
				"Settings changed on disk. Reload before saving.",
			);
		const updated = structuredClone(layers[scope].value ?? {});
		for (const change of request.changes) {
			const field = SETTINGS_FIELDS.find(
				(candidate) => candidate.key === change.key,
			);
			if (!field) throw new SettingsServiceError(400, "Unknown settings field.");
			let value: unknown = change.value;
			if (change.reset !== true && field.type === "mcp_servers") {
				try { value = decodeMcpServersEdit(change.value, getField(updated, field.key)); }
				catch (error) { throw new SettingsServiceError(400, error instanceof Error ? error.message : "Invalid MCP server configuration."); }
			} else if (change.reset !== true) validateField(field, change.value, projectRoot);
			setField(
				updated,
				field.key,
				change.reset === true ? undefined : value,
			);
		}
		const merged =
			scope === "global"
				? mergeConfigRecords(updated, layers.project.value ?? {})
				: mergeConfigRecords(layers.global.value ?? {}, updated);
		if (scope === "global") validateEffective(updated, projectRoot);
		validateEffective(merged, projectRoot);
		// Validation and revision checks are complete before any target-file mutation.
		// The final checks and atomic rename run in one synchronous JS critical section.
		if (
			diskRevision(paths.global) !== layers.global.revision ||
			diskRevision(paths.project) !== layers.project.revision
		)
			throw new SettingsServiceError(
				409,
				"Settings changed on disk. Reload before saving.",
			);
		try {
			mkdirSync(dirname(paths[scope]), { recursive: true });
			const temporary = `${paths[scope]}.${randomUUID()}.tmp`;
			writeFileSync(temporary, `${JSON.stringify(updated, null, 2)}\n`, {
				encoding: "utf8",
				flag: "wx",
				mode: 0o600,
			});
			renameSync(temporary, paths[scope]);
		} catch {
			throw new SettingsServiceError(
				400,
				"Settings could not be saved. Check configuration file permissions.",
			);
		}
		return read();
	}
	return {
		read,
		save(scope, raw) {
			if (applying)
				return Promise.reject(
					new SettingsServiceError(
						409,
						"Settings are being applied. Wait before saving.",
					),
				);
			const task = writeQueue.then(() => save(scope, raw));
			writeQueue = task.then(
				() => undefined,
				() => undefined,
			);
			return task;
		},
		async reconnectMcp(raw) {
			if (applying) throw new SettingsServiceError(409, "Settings are being applied or MCP is reconnecting.");
			if (!input.reconnectMcpRuntime) throw new SettingsServiceError(400, "MCP reconnect is unavailable on this host.");
			if (!isConfigRecord(raw) || Object.keys(raw).some((key) => !["revisions", "server_id"].includes(key)) || typeof raw.server_id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(raw.server_id)) throw new SettingsServiceError(400, "Provide a valid MCP server ID and current settings revisions.");
			const revisions = validateApply({revisions: raw.revisions});
			const assertCurrent = () => {
				if (diskRevision(paths.global) !== revisions.global || diskRevision(paths.project) !== revisions.project || activeRevisions.global !== revisions.global || activeRevisions.project !== revisions.project) throw new SettingsServiceError(409, "Reload and apply saved settings before reconnecting MCP.");
			};
			applying = true;
			try {
				await writeQueue;
				assertCurrent();
				if (!input.readMcpRuntime?.().servers.some((server) => server.server_id === raw.server_id)) throw new SettingsServiceError(400, "MCP server is not configured in this runtime.");
				await input.reconnectMcpRuntime(raw.server_id, assertCurrent);
			} catch (error) {
				if (error instanceof SettingsServiceError) throw error;
				throw new SettingsServiceError(400, "MCP reconnect failed. Check the server state and configuration.");
			} finally { applying = false; }
			return read();
		},
		async apply(raw) {
			if (applying)
				throw new SettingsServiceError(409, "Settings are already being applied.");
			if (!input.applyRuntime)
				throw new SettingsServiceError(
					400,
					"Apply is unavailable on this host. Restart the host to use saved settings.",
				);
			const revisions = validateApply(raw);
			applying = true;
			try {
				await writeQueue;
				const assertCurrent = () => {
					if (
						diskRevision(paths.global) !== revisions.global ||
						diskRevision(paths.project) !== revisions.project
					)
						throw new SettingsServiceError(
							409,
							"Settings changed on disk. Reload before applying.",
						);
				};
				assertCurrent();
				const loaded = await loadProjectConfig({
					...readInput,
					userHome: input.userHome,
				});
				if (
					loaded.diagnostics.some(
						(diagnostic) =>
							!diagnostic.code.endsWith("unknown_section") &&
							!diagnostic.code.endsWith("unknown_field"),
					)
				)
					throw new SettingsServiceError(
						400,
						"The saved configuration is invalid. Repair it before applying settings.",
					);
				const layers = await readLayeredConfig(readInput);
				validateEffective(layers.value, projectRoot);
				assertCurrent();
				if (
					loaded.source.revisions?.global !== revisions.global ||
					loaded.source.revisions?.project !== revisions.project
				)
					throw new SettingsServiceError(
						409,
						"Settings changed on disk. Reload before applying.",
					);
				if (
					activeRevisions.global !== revisions.global ||
					activeRevisions.project !== revisions.project
				) {
					await input.applyRuntime(loaded, assertCurrent);
					activeRevisions = { ...revisions };
				}
			} catch (error) {
				if (error instanceof SettingsServiceError) throw error;
				throw new SettingsServiceError(
					400,
					"Settings could not be applied. The previous runtime configuration is still active.",
				);
			} finally {
				applying = false;
			}
			return read();
		},
	};
}
