import type { AppServerRequest } from "./runtime";
import { buildExtendedAction } from "./extendedActionRequest";

/** Offline and browser transports consume the same source-resolved command plan. */
export async function executeExtendedAction(input: Omit<Parameters<typeof buildExtendedAction>[0], "read"> & {
 request(request: AppServerRequest): Promise<unknown>;
 signal_process(processRef: string, signal: NodeJS.Signals): Promise<void>;
}): Promise<Record<string, unknown>> {
 const plan = await buildExtendedAction({ ...input, read: input.request });
 if (plan.kind === "request") return await input.request(plan.request) as Record<string, unknown>;
 await input.signal_process(plan.process_ref, plan.signal);
 return plan.result;
}
