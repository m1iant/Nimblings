import type { ScratchDirectoryManager, ShellBackgroundWhat, ShellHandbackCapability } from "../../tools";

import {
	createRealShellToolHandlers,
	ShellProcessSupervisor,
	type ToolExecutionContext,
	type ToolRuntimeCapabilityInput,
} from "../../tools";
import type { AppServerContext } from "../bootstrap/contextTypes";

export function defaultManagedAsyncRealShellCapability(
	shellSupervisor: ShellProcessSupervisor,
	defaultCwd?: string,
	backgroundDenial?: (context: ToolExecutionContext, what?: ShellBackgroundWhat) => { code: string; message: string } | undefined,
	handback?: ShellHandbackCapability,
	scratchManager?: ScratchDirectoryManager,
): ToolRuntimeCapabilityInput {
	return {
		capability_id: "runtime.shell.default_real",
		display_name: "Default real shell",
		phase: "phase2",
		handlers: createRealShellToolHandlers({
			supervisor: shellSupervisor,
			defaultCwd,
			...(backgroundDenial ? { backgroundDenial } : {}),
			...(handback ? { handback } : {}),
			...(scratchManager ? { scratchManager } : {}),
		}),
	};
}

export function shellProcessController(
	shellSupervisor: ShellProcessSupervisor,
): NonNullable<AppServerContext["shellProcessController"]> {
	return {
		snapshot: (processRef) => shellSupervisor.snapshot(processRef),
		heldProcessRefs: () => shellSupervisor.listHeldProcessRefs(),
		hasTerminalStopReceipt: (processRef) => shellSupervisor.hasTerminalStopReceipt(processRef),
		stop: ({ processRef, signal }) =>
			shellSupervisor.stop(processRef, (signal ?? "SIGTERM") as NodeJS.Signals),
	};
}
