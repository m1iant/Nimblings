import { LOADED_SKILL_PROMPT } from "../../prompts";
import type { LoadProjectSkillCaptainConfigResult } from "../../config";

import type { LoadedSkillFragmentSnapshot } from "../../modelContext";
import {
	buildSkillRuntimeCatalog,
	type SkillCatalogSnapshot,
	type SkillRuntimeCatalog,
	renderSkillSummaries,
} from "../../skills";
import {
	createSkillLoadToolHandlers,
	createSkillResourceReadToolHandlers,
	createToolRuntimeManifest,
	type ToolRegistryUpdateResult,
	type ToolRuntimeCapabilityInput,
	type ToolRuntimeCapabilityRecord,
	type ToolRuntimeManifest,
} from "../../tools";
import type { AppServerContext } from "../bootstrap/contextTypes";
import { createAppServerContextWithoutCaptain, type CreateAppServerContextWithoutCaptainInput } from "../bootstrap/createAppServerContext";
import type { StorageReader } from "../../storage";


export type CreateConfiguredSkillAppServerContextInput =
	CreateAppServerContextWithoutCaptainInput & {
		projectRoot: string;
		skillCatalogNow?: () => string;
		/** Host-owned resolved snapshot; keeps unsaved/unapplied file edits out of new Sessions. */
		skillCaptainConfig: LoadProjectSkillCaptainConfigResult;
	};

type ConfiguredSkillRuntimeCatalog = Awaited<
	ReturnType<typeof buildSkillRuntimeCatalog>
>;

export type RefreshConfiguredSkillCatalogResult = {
	status: "refreshed";
	catalog_record: ConfiguredSkillCatalogRecord;
	registry_update: ToolRegistryUpdateResult;
};

export type ConfiguredSkillCatalogRecord = {
	status: "current";
	catalog_id: string;
};

export type ConfiguredSkillAppServerContext = AppServerContext & {
	skillCatalogRecord: ConfiguredSkillCatalogRecord;
	readCurrentSkillCatalogSnapshot(): SkillCatalogSnapshot;
	refreshSkillCatalog(): Promise<RefreshConfiguredSkillCatalogResult>;
};

type ConfiguredSkillEnvironment = Pick<CreateConfiguredSkillAppServerContextInput,
  "db" | "projectRoot" | "skillCatalogNow" | "skillCaptainConfig" | "now">;

/** Load one catalog and use it for Captain, AINodes and delegated Agents. */
export async function createConfiguredSkillContextFactory(
  environment: ConfiguredSkillEnvironment,
): Promise<(input: CreateAppServerContextWithoutCaptainInput) => ConfiguredSkillAppServerContext> {
	const runtimeCatalogRef = {
		current: await buildConfiguredSkillRuntimeCatalog(environment),
	};
	const skillCatalogRecord = currentSkillCatalogRecord(
		runtimeCatalogRef.current,
	);
	return (input) => {
	const configuredContextRef: { current?: ConfiguredSkillAppServerContext } =
		{};
	const configuredContext = createAppServerContextWithoutCaptain({
		...input,
		extraCapabilities: [
			configuredSkillCapability(runtimeCatalogRef.current),
			...(input.extraCapabilities ?? []),
		],
		skillCandidateProvider:
			input.skillCandidateProvider ??
			(({ effectivePolicy }) =>
				renderSkillSummaries({
					catalog: runtimeCatalogRef.current.catalog,
					policy: effectivePolicy.skills.skillNames,
				}).summaries),
		loadedSkillFragmentProvider:
			input.loadedSkillFragmentProvider ??
			createCurrentConfiguredSkillFragmentProvider(
				input.db,
				() => runtimeCatalogRef.current,
			),
		agentSkillCandidateProvider:
			input.agentSkillCandidateProvider ??
			(({ effectivePolicy }) =>
				renderSkillSummaries({
					catalog: runtimeCatalogRef.current.catalog,
					policy: effectivePolicy.skills.skillNames,
				}).summaries),
		agentLoadedSkillFragmentProvider:
			input.agentLoadedSkillFragmentProvider ??
			createCurrentConfiguredSkillFragmentProvider(
				input.db,
				() => runtimeCatalogRef.current,
			),
	});
	configuredContextRef.current = Object.assign<AppServerContext, Pick<ConfiguredSkillAppServerContext, "skillCatalogRecord" | "readCurrentSkillCatalogSnapshot" | "refreshSkillCatalog">>(configuredContext, {
		skillCatalogRecord,
		readCurrentSkillCatalogSnapshot: () => runtimeCatalogRef.current.snapshot,
		async refreshSkillCatalog() {
			const context = configuredContextRef.current;
			if (!context) {
				throw new Error("Configured Skill AppServer context is not ready.");
			}
			const nextCatalog = await buildConfiguredSkillRuntimeCatalog(environment);
			const catalogRecord = currentSkillCatalogRecord(nextCatalog);
			runtimeCatalogRef.current = nextCatalog;
			const registryUpdate =
				context.toolInvocationService?.replaceHandlersBySource({
					source_component: "skills",
					handlers: configuredSkillHandlers(nextCatalog),
					runtime_capability_id: "runtime.skills.configured",
				}) ?? emptySkillRegistryUpdate();
			syncConfiguredSkillRuntimeManifest(context, nextCatalog);
			context.skillCatalogRecord = catalogRecord;
			return {
				status: "refreshed",
				catalog_record: catalogRecord,
				registry_update: registryUpdate,
			};
		},
	});
	return configuredContextRef.current;
	};
}


function currentSkillCatalogRecord(
	catalog: ConfiguredSkillRuntimeCatalog,
): ConfiguredSkillCatalogRecord {
	return { status: "current", catalog_id: catalog.snapshot.catalog_id };
}

async function buildConfiguredSkillRuntimeCatalog(
	input: ConfiguredSkillEnvironment,
): Promise<ConfiguredSkillRuntimeCatalog> {
	const captainConfig = input.skillCaptainConfig;
	return buildSkillRuntimeCatalog({
		roots: captainConfig.skills.roots,
		now: input.skillCatalogNow ?? input.now,
		source: {
			project_root: captainConfig.source.projectRoot,
			config_path: captainConfig.source.configPath,
			found: captainConfig.source.found,
		},
		configDiagnostics: captainConfig.diagnostics,
	});
}

function configuredSkillCapability(
	runtimeCatalog: ConfiguredSkillRuntimeCatalog,
): ToolRuntimeCapabilityInput {
	return {
		capability_id: "runtime.skills.configured",
		display_name: "Configured Skill tools",
		phase: "phase2",
		handlers: configuredSkillHandlers(runtimeCatalog),
	};
}

function configuredSkillHandlers(
	runtimeCatalog: ConfiguredSkillRuntimeCatalog,
): NonNullable<ToolRuntimeCapabilityInput["handlers"]> {
	return [
		...createSkillLoadToolHandlers({
			loadSkill: runtimeCatalog.loadSkill,
		}),
		...createSkillResourceReadToolHandlers({
			readSkillResource: runtimeCatalog.readSkillResource,
		}),
	];
}

function syncConfiguredSkillRuntimeManifest(
	context: AppServerContext,
	runtimeCatalog: ConfiguredSkillRuntimeCatalog,
): void {
	const manifest = context.toolRuntimeManifest;
	if (!manifest) return;
	const generatedAt = runtimeCatalog.snapshot.built_at || manifest.generated_at;
	const capability = createToolRuntimeManifest({
		capabilities: [configuredSkillCapability(runtimeCatalog)],
		now: () => generatedAt,
	}).manifest.capabilities[0];
	if (!capability) return;
	context.toolRuntimeManifest = replaceRuntimeManifestCapability(
		manifest,
		capability,
		generatedAt,
	);
}

function replaceRuntimeManifestCapability(
	manifest: ToolRuntimeManifest,
	capability: ToolRuntimeCapabilityRecord,
	generatedAt: string,
): ToolRuntimeManifest {
	const capabilities = manifest.capabilities.some(
		(row) => row.capability_id === capability.capability_id,
	)
		? manifest.capabilities.map((row) =>
				row.capability_id === capability.capability_id ? capability : row,
			)
		: [...manifest.capabilities, capability];
	const runtimeCapabilityIdByToolId: Record<string, string> = {};
	for (const row of capabilities) {
		for (const toolId of row.tool_ids) {
			runtimeCapabilityIdByToolId[toolId] = row.capability_id;
		}
	}
	return {
		...manifest,
		generated_at: generatedAt,
		capabilities,
		tool_ids: Object.keys(runtimeCapabilityIdByToolId).sort(),
		runtime_capability_id_by_tool_id: runtimeCapabilityIdByToolId,
		handler_count: capabilities.reduce(
			(total, row) => total + row.handler_count,
			0,
		),
	};
}

function emptySkillRegistryUpdate(): ToolRegistryUpdateResult {
	return {
		source_component: "skills",
		removed_tool_ids: [],
		registered_tool_ids: [],
	};
}


function createCurrentConfiguredSkillFragmentProvider(
	db: StorageReader,
	currentCatalog: () => SkillRuntimeCatalog,
): (input: { conversationId?: string }) => LoadedSkillFragmentSnapshot[] {
	return (input) => {
		if (!input.conversationId) return [];
		const rows = db.sqlite
			.prepare(`
					SELECT tool.tool_invocation_id,
					       source.json_body AS source_json_body,
					       operation.terminal_at, turn_row.actor_id,
				       turn_row.turn_id, turn_row.conversation_id,
				       node.node_run_id, node.flow_run_id
				FROM tool_invocations tool
					JOIN operations operation
					  ON operation.operation_id=tool.tool_invocation_id
					JOIN conversation_items result ON result.item_id=tool.result_item_id
					JOIN conversation_items source
					  ON source.item_id=tool.source_tool_call_item_id
					JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
				JOIN turns turn_row ON turn_row.turn_id=call.turn_id
				LEFT JOIN node_runs node ON node.node_run_id=turn_row.node_run_id
				WHERE tool.tool_id='tool:skill.load'
					  AND operation.operation_status='finished'
					  AND operation.outcome='success'
					  AND source.item_kind='model_tool_call'
					  AND turn_row.conversation_id=?
				ORDER BY operation.terminal_at, tool.tool_invocation_id
			`)
			.all(input.conversationId) as Array<{
			tool_invocation_id: string;
			source_json_body: string;
			terminal_at: string;
			actor_id: string | null;
			turn_id: string;
			conversation_id: string;
			node_run_id: string | null;
			flow_run_id: string | null;
		}>;
		return rows.map((row) => {
			const persisted = unknownRecord(JSON.parse(row.source_json_body));
			const argumentsJson = unknownRecord(persisted.arguments_json);
			const name = optionalString(argumentsJson.name);
			if (!name) {
				throw new Error(
					`fresh_skill_load_call_missing_name: ${row.tool_invocation_id}`,
				);
			}
			const loaded = currentCatalog().loadSkill({ name });
			if (!loaded.ok) {
				throw new Error(
					`current_skill_resolution_failed: ${name}: ${loaded.message}`,
				);
			}
			return {
				name: loaded.name,
				content_hash: loaded.content_hash,
				title: LOADED_SKILL_PROMPT({ name: loaded.name, text: "" }).title,
				text: loaded.instructions,
				skill_revision_id: loaded.skill_revision_id,
				loaded_at: row.terminal_at,
				provenance: {
					...(row.actor_id ? { actor_id: row.actor_id } : {}),
					conversation_id: row.conversation_id,
					turn_id: row.turn_id,
					...(row.flow_run_id ? { flow_run_id: row.flow_run_id } : {}),
					...(row.node_run_id ? { node_run_id: row.node_run_id } : {}),
					tool_invocation_id: row.tool_invocation_id,
				},
			};
		});
	};
}

function unknownRecord(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function optionalString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}
