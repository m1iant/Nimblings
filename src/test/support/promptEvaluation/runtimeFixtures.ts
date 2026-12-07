import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { existsSync, readFileSync } from "node:fs";
import type { TeammateRegistry } from "../../../config";
import type { AnyToolHandler } from "../../../tools";
import type { EvaluationCase } from "../../tooling/promptEvaluation/caseCatalog";

/** Configures real product capabilities, scoped to the selected experiment. */
export async function createEvaluationCapabilities(input: {
	sourceRoot: string;
	workspace: string;
	artifactRoot: string;
	entry: EvaluationCase;
	model: string;
	effort: "high" | "xhigh";
}) {
	const tools = (await import(
		pathToFileURL(join(input.sourceRoot, "src/tools/index.ts")).href
	)) as typeof import("../../../tools");
	const handlers: AnyToolHandler[] = [];
	let teammateRegistry: TeammateRegistry | undefined;
	let close: (() => Promise<unknown>) | undefined;
	if (input.entry.fixture === "teammates") {
		const config = (await import(
			pathToFileURL(join(input.sourceRoot, "src/config/index.ts")).href
		)) as typeof import("../../../config");
		teammateRegistry = config.createTeammateRegistry({
			teammateRoot: () => join(input.workspace, "eval-teammates"),
		});
	}
	if (input.entry.fixture === "skills") {
		const skills = (await import(
			pathToFileURL(join(input.sourceRoot, "src/skills/index.ts")).href
		)) as typeof import("../../../skills");
		const catalog = await skills.buildSkillRuntimeCatalog({
			roots: [
				{
					root_id: "evaluation_skills",
					source: "project_config",
					absolute_path: join(input.workspace, "eval-skills"),
					precedence: 1,
					phase: "phase2",
				},
			],
		});
		handlers.push(
			...tools.createSkillLoadToolHandlers({ loadSkill: catalog.loadSkill }),
			...tools.createSkillResourceReadToolHandlers({
				readSkillResource: catalog.readSkillResource,
			}),
		);
	}
	if (input.entry.fixture === "web")
		handlers.push(
			tools.createWebFetchToolHandler(),
			tools.createWebSearchToolHandler({
				backend: (await import(pathToFileURL(join(input.sourceRoot, "src/server/settings/modelWebSearchBackend.ts")).href) as typeof import("../../../server/settings/modelWebSearchBackend")).createModelWebSearchBackend({
					adapter: (await import(pathToFileURL(join(input.sourceRoot, "src/model/index.ts")).href) as typeof import("../../../model")).createRuntimeModelProviderAdapters({
						liveProviderCalls: true,
						authSources: { openai: { type: "codex_chatgpt" } },
						runtimeConfig: { providers: { openai: { providerId: "openai", modelId: input.model, apiKeyEnv: "", authSource: "codex_chatgpt", reasoningEffort: input.effort } } } as never,
					})[0]!,
					model: { provider_id: "openai", model_id: input.model },
				}),
			}),
		);
	if (input.entry.fixture === "image")
		handlers.push(
			tools.createImageGenerationToolHandler({
				workspaceRoot: input.workspace,
				backend: tools.createConfiguredOpenAiImageBackend({
					provider: {
						providerId: "openai",
						modelId: input.model,
						apiKeyEnv: "",
						authSource: "codex_chatgpt",
						reasoningEffort: input.effort,
					},
				}),
			}),
		);
	if (input.entry.fixture === "mcp") {
		const mcp = (await import(
			pathToFileURL(join(input.sourceRoot, "src/mcp/index.ts")).href
		)) as typeof import("../../../mcp");
		const pidFile = join(input.artifactRoot, "mcp-process.txt");
		const manager = mcp.createLifecycleMcpManager({
			servers: [
				{
					server_id: "evaluation",
					enabled: true,
					transport: {
						kind: "stdio",
						command: process.execPath,
						args: [join(import.meta.dirname, "mcpServer.ts"), pidFile],
						cwd: input.workspace,
					},
					discovery: { timeout_ms: 5000 },
				},
			],
			clientFactory: mcp.createSdkMcpClientFactory(),
		});
		try {
			await manager.start();
		} catch (error) {
			await manager.stop();
			throw error;
		}
		handlers.push(
			...tools.createMcpToolHandlers({
				catalog: manager.getCatalogSnapshot(),
				executeTool: (request) => manager.executeTool(request),
			}),
		);
		close = async () => {
			const stopped = await manager.stop();
			const pid = existsSync(pidFile)
				? Number(readFileSync(pidFile, "utf8"))
				: undefined;
			let alive = false;
			if (pid) {
				try {
					process.kill(pid, 0);
					alive = true;
				} catch {
					/* Child exited. */
				}
			}
			return { ...stopped, pid, alive, listener_ports: [] };
		};
	}
	return { handlers, teammateRegistry: teammateRegistry, close };
}

export const PRODUCT_TOOL_IDS = [
	"tool:file.read",
	"tool:file.write",
	"tool:file.update",
	"tool:search.glob",
	"tool:search.grep",
	"tool:shell.exec",
	"tool:agent.spawn",
	"tool:teammate.list",
	"tool:teammate.create",
	"tool:teammate.update",
	"tool:teammate.delete",
	"tool:teammate.refresh",
	"tool:skill.load",
	"tool:skill.resource.read",
	"tool:introspection.query",
	"tool:ai_node.complete",
	"tool:ai_node.fail",
	"tool:user.input_request",
	"tool:web.search",
	"tool:web.fetch",
	"tool:image.generate",
	"tool:graph.list",
	"tool:graph.inspect",
	"tool:graph.create",
	"tool:graph.update",
	"tool:graph.restore",
] as const;
