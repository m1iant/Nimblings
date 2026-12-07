// Assembly variants that only tests use. They were cut unchanged from
// src/server/app-context.ts and src/server/captain/captainInteractions.ts.

import type { ResolvedModelRuntimeConfig } from "../../../config";
import type { ModelLimitsOverrides } from "../../../core";
import type {
	CaptainTurnServiceInput,
	CaptainProjectContext,
	CaptainProjectContextProvider,
} from "../../../turnLoop";
import {
	createRuntimeModelProviderAdapters,
	type ModelCancellationToken,
	type ModelProviderAdapter,
	type ModelProviderEnvReader,
	type ModelProviderRef,
	type ModelRecording,
	RecordedProviderAdapter,
	resolveRuntimeModelInference,
	resolveRuntimeModelRefs,
	selectModelProviderAdapter,
} from "../../../model";
import {
	createForegroundRealShellToolHandlers,
	createRealShellToolHandlers,
	ShellProcessSupervisor,
	type ShellBackgroundWhat,
	type ShellHandbackCapability,
	type ToolExecutionContext,
	type ToolRuntimeCapabilityInput,
} from "../../../tools";
import {
	createAppServerContextWithoutCaptain,
	type CreateAppServerContextWithoutCaptainInput,
} from "../../../server/bootstrap/createAppServerContext";
import { shellProcessController } from "../../../server/operations/shellCapabilities";
import type { AppServerContext } from "../../../server/bootstrap/contextTypes";
import { createShellContentDeltaPublisher } from "../../../server/live";
import { captureRuntimeModelSelection } from "../../../server/settings/modelSelection";
import { createProviderBackedCaptainGraphGeneratorAppServerContext } from "../../../server/bootstrap/createAppServerContext";
import type { CaptainRuntimeLimits } from "../../../server/captain/captainInteractions";
import { saveShellConsoleOutputsTo } from "../../../server/operations/shellConsoleOutput";
import { createShellHandbackCapability } from "../../../server/bootstrap/createAppServerContext";
import { shellBackgroundDenial } from "../../../server/operations/shellNotifyCaller";

export type CreateRecordedCaptainGraphGeneratorAppServerContextInput = Omit<
	CreateAppServerContextWithoutCaptainInput,
	"adapter" | "captainInteractionService" | "model" | "modelRetry"
> & {
	model?: ModelProviderRef;
	modelRuntimeConfig?: ResolvedModelRuntimeConfig;
	recordings: readonly ModelRecording[];
	graphGeneratorModel?: ModelProviderRef;
	projectContext?: CaptainProjectContext | string;
	projectContextProvider?: CaptainProjectContextProvider;
	recordingRequestMatchKey?: (input: CaptainTurnServiceInput) => string | undefined;
	captainRuntimeLimits?: Partial<CaptainRuntimeLimits>;
	captainContextCompactionThresholdTokens?: number;
	/** Per-model limit overrides for tests/Replay; Settings overrides arrive through modelRuntimeConfig. */
	modelLimits?: ModelLimitsOverrides;
	/** Replay-only Captain model cancellation; ordinary product contexts omit it. */
	modelCancellation?: ModelCancellationToken;
};

export function createRecordedCaptainGraphGeneratorAppServerContext(
	input: CreateRecordedCaptainGraphGeneratorAppServerContextInput,
): AppServerContext {
	const {
		graphGeneratorModel,
		modelRuntimeConfig,
		recordings,
		...providerInput
	} = input;
	const recordedProviderId =
		graphGeneratorModel?.provider_id ??
		modelRuntimeConfig?.selections.captain_graph_generator.model.provider_id ??
		"recorded";
	return createProviderBackedCaptainGraphGeneratorAppServerContext({
		...providerInput,
		modelRuntimeConfig,
		graphGeneratorModel:
			graphGeneratorModel ??
			(modelRuntimeConfig
				? undefined
				: {
						provider_id: "recorded",
						model_id: "fixture",
					}),
		modelAdapters: [
			new RecordedProviderAdapter({
				id: recordedProviderId,
				recordings,
			}),
		],
	});
}

export type CreateProviderConfiguredAppServerContextInput = Omit<
	CreateAppServerContextWithoutCaptainInput,
	"adapter" | "model" | "modelRetry"
> & {
	adapter?: ModelProviderAdapter;
	modelAdapters?: readonly ModelProviderAdapter[];
	liveProviderCalls?: boolean;
	model?: CreateAppServerContextWithoutCaptainInput["model"];
	modelRuntimeConfig: ResolvedModelRuntimeConfig;
	readEnv?: ModelProviderEnvReader;
};

export function createProviderConfiguredAppServerContext(
	input: CreateProviderConfiguredAppServerContextInput,
): AppServerContext {
	const {
		adapter,
		liveProviderCalls,
		model,
		modelAdapters,
		modelRuntimeConfig,
		readEnv,
		...contextInput
	} = input;
	const modelRefs = resolveRuntimeModelRefs({
		runtimeConfig: modelRuntimeConfig,
		flowRuntimeModel: model,
	});
	const runtimeAdapters = createRuntimeModelProviderAdapters({
		runtimeConfig: modelRuntimeConfig,
		adapters: [...(adapter ? [adapter] : []), ...(modelAdapters ?? [])],
		liveProviderCalls,
		readEnv,
	});
	const selectedAdapter = selectModelProviderAdapter(runtimeAdapters, modelRefs.flowRuntimeModel);
	const selectedAgentAdapter = selectModelProviderAdapter(runtimeAdapters, modelRefs.captainGraphGeneratorModel);
	const selectedNimblingAdapter = selectModelProviderAdapter(runtimeAdapters, modelRefs.nimblingModel);
	if (!selectedAdapter.ok) throw new Error(selectedAdapter.error.message);
	if (!selectedAgentAdapter.ok) throw new Error(selectedAgentAdapter.error.message);
	if (!selectedNimblingAdapter.ok) throw new Error(selectedNimblingAdapter.error.message);
	const context = createAppServerContextWithoutCaptain({
		...contextInput,
		model: modelRefs.flowRuntimeModel,
		inference: resolveRuntimeModelInference({ slot: "flow_runtime", model: modelRefs.flowRuntimeModel, runtimeConfig: modelRuntimeConfig }),
		agent: { model: modelRefs.captainGraphGeneratorModel, adapter: selectedAgentAdapter.adapter, inference: resolveRuntimeModelInference({ slot: "captain_graph_generator", model: modelRefs.captainGraphGeneratorModel, runtimeConfig: modelRuntimeConfig }) },
		nimbling: { model: modelRefs.nimblingModel, adapter: selectedNimblingAdapter.adapter, inference: resolveRuntimeModelInference({ slot: "nimbling_agent", model: modelRefs.nimblingModel, runtimeConfig: modelRuntimeConfig }) },
		adapter: selectedAdapter.adapter,
		modelRetry: modelRuntimeConfig.retry,
		persistProviderDebugPayloads:
			modelRuntimeConfig.debug.persistRawModelPayloads,
	});
	context.runtimeModelSelections = Object.freeze({
		agent: captureRuntimeModelSelection({ scope: "agent", model: modelRefs.captainGraphGeneratorModel, runtimeConfig: modelRuntimeConfig, customAdapters: [...(adapter ? [adapter] : []), ...(modelAdapters ?? [])] }),
		nimbling: captureRuntimeModelSelection({ scope: "nimbling", model: modelRefs.nimblingModel, runtimeConfig: modelRuntimeConfig, customAdapters: [...(adapter ? [adapter] : []), ...(modelAdapters ?? [])] }),
		flow: captureRuntimeModelSelection({
			scope: "flow", model: modelRefs.flowRuntimeModel, runtimeConfig: modelRuntimeConfig,
			customAdapters: [...(adapter ? [adapter] : []), ...(modelAdapters ?? [])],
		}),
	});
	return context;
}

export type CreateForegroundRealShellAppServerContextInput =
	CreateAppServerContextWithoutCaptainInput & {
		shellSupervisor?: ShellProcessSupervisor;
	};

export type ForegroundRealShellAppServerContext = AppServerContext & {
	shellSupervisor: ShellProcessSupervisor;
};

export function createForegroundRealShellAppServerContext(
	input: CreateForegroundRealShellAppServerContextInput,
): ForegroundRealShellAppServerContext {
	const shellSupervisor = input.shellSupervisor ?? new ShellProcessSupervisor();
	saveShellConsoleOutputsTo(shellSupervisor, input.db);
	const configuredContext = createAppServerContextWithoutCaptain({
		...input,
		shellRuntime: "disabled",
		shellConsoleSource: shellSupervisor,
		extraCapabilities: [
			foregroundRealShellCapability(shellSupervisor),
			...(input.extraCapabilities ?? []),
		],
	});
	return Object.assign(configuredContext, {
		shellSupervisor,
	});
}

export type ManagedAsyncRealShellAppServerContext = AppServerContext & {
	shellSupervisor: ShellProcessSupervisor;
};

export function createManagedAsyncRealShellAppServerContext(
	input: CreateForegroundRealShellAppServerContextInput,
): ManagedAsyncRealShellAppServerContext {
	const shellSupervisor =
		input.shellSupervisor ??
		new ShellProcessSupervisor({
			outputChunkSink: createShellContentDeltaPublisher({
				sessionId: input.sessionId,
				bus: input.serverPushBus,
				now: input.now,
			}),
		});
	const shellProcessControllerInstance =
		shellProcessController(shellSupervisor);
	saveShellConsoleOutputsTo(shellSupervisor, input.db);
	const configuredContext = createAppServerContextWithoutCaptain({
		...input,
		shellRuntime: "disabled",
		shellConsoleSource: shellSupervisor,
		shellForegroundSource: shellSupervisor,
		shellProcessController: shellProcessControllerInstance,
		shellProcessSnapshotSource: shellSupervisor,
		shellProcessNaturalExitSource: shellSupervisor,
		extraCapabilities: [
			managedAsyncRealShellCapability(shellSupervisor, undefined, (toolContext, what) => shellBackgroundDenial(input.db, toolContext, what), createShellHandbackCapability({ db: () => input.db, ...(input.shellHandbackSchedule ? { schedule: input.shellHandbackSchedule } : {}) })),
			...(input.extraCapabilities ?? []),
		],
	});
	return Object.assign(configuredContext, {
		shellSupervisor,
		shellProcessController: shellProcessControllerInstance,
		shellProcessSnapshotSource: shellSupervisor,
		shellProcessNaturalExitSource: shellSupervisor,
	});
}

function foregroundRealShellCapability(
	shellSupervisor: ShellProcessSupervisor,
	defaultCwd?: string,
): ToolRuntimeCapabilityInput {
	return {
		capability_id: "runtime.shell.real_foreground",
		display_name: "Foreground real shell",
		phase: "phase2",
		handlers: createForegroundRealShellToolHandlers({
			supervisor: shellSupervisor,
			defaultCwd,
		}),
	};
}

function managedAsyncRealShellCapability(
	shellSupervisor: ShellProcessSupervisor,
	defaultCwd?: string,
	backgroundDenial?: (context: ToolExecutionContext, what?: ShellBackgroundWhat) => { code: string; message: string } | undefined,
	handback?: ShellHandbackCapability,
): ToolRuntimeCapabilityInput {
	return {
		capability_id: "runtime.shell.real_managed_async",
		display_name: "Managed async real shell",
		phase: "phase2",
		handlers: createRealShellToolHandlers({
			supervisor: shellSupervisor,
			defaultCwd,
			...(backgroundDenial ? { backgroundDenial } : {}),
			...(handback ? { handback } : {}),
		}),
	};
}
