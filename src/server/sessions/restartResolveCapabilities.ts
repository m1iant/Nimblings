import { createRestartResolveToolHandlers, type ToolRuntimeCapabilityInput } from "../../tools";
import { resolveRestartReport } from "../../storage";
import type { AppServerContext } from "../bootstrap/contextTypes";
import { readTeammateNames } from "../settings/teammateNames";
import { wakeAfterHandBack } from "./reopenHandbackCommands";
export function defaultRestartResolveCapability(context: () => AppServerContext): ToolRuntimeCapabilityInput {
    return { capability_id: 'runtime.restart_resolve', display_name: 'Resolve reopen report', phase: 'phase2', handlers: createRestartResolveToolHandlers(async (input, tool) => {
            const app = context();
            const outcome = resolveRestartReport(app.db, input, { turn_id: tool.provenance.turn_id ?? '', tool_invocation_id: tool.tool_invocation_id, at: app.now?.() ?? new Date().toISOString(), teammate_names: await readTeammateNames(app) });
            // Dispatch after commit; awaiting Captain's serialized queue inside its own tool would deadlock.
            for (const action of outcome.actions)
                void wakeAfterHandBack(app, action).catch(error => console.error('[nimblings] Report resolution dispatch failed after commit:', error));
            return outcome.result;
        }) };
}
