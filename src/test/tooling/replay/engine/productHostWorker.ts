/** Replay's product process. No recording queue or resource-scope lifetime is owned here. */
import { realpath } from "node:fs/promises";
import { AsyncLocalStorage } from "node:async_hooks";
import { startNimblingsServer, type StartNimblingsServerInput, type StartedNimblingsServer } from "../../../../server/bootstrap/start";
import { extractManagedShellEnv, ShellProcessSupervisor, type ProcessSupervisorPreparedSpawn, type ProcessSupervisorObservedChild } from "../../../../tools/shell/processSupervisor";
import type { ShellExecInput } from "../../../../tools/shell/types";
import type { ModelProviderAdapter, ModelStreamEvent } from "../../../../model";
import { createReplayFileMutationBoundary } from "./replayResourceFileBoundary";
import { resolveReplayShellCwd } from "./replayResourceRuntimeBinding";
import { createProductRpc, exportHostRequest } from "./productRpc";
import { createReplayModelFenceDiagnostics } from "./modelFenceDiagnostics";
import type { SessionDbHandle } from "../../../../storage";

let server: StartedNimblingsServer | undefined, modelSerial = 0;
const spawnContext = new AsyncLocalStorage<ProcessSupervisorPreparedSpawn>();
const replayCancellation = new AbortController();
const rpc = createProductRpc(process as unknown as Parameters<typeof createProductRpc>[0], async (method, raw) => {
	if (method === "cancel") { replayCancellation.abort(); return; }
	if (method === "start") {
		if (server) throw new Error("Replay worker already hosts a product.");
		const value = raw as { options: StartNimblingsServerInput; adapter_id: string; owned_paths: Record<string, string>; shell_cwd_root_ids: string[]; fenced_diagnostics_path?: string };
		const sessions = new Map<string, SessionDbHandle>();
		const diagnostics = value.fenced_diagnostics_path ? createReplayModelFenceDiagnostics({ path: value.fenced_diagnostics_path, product_db: id => id ? sessions.get(id) : undefined }) : undefined;
		const adapter: ModelProviderAdapter = { id: value.adapter_id, capabilities: () => ({}), async *stream(input) {
			const id = ++modelSerial;
			let cancel!: (events: ModelStreamEvent[]) => void;
			const cancelled = new Promise<ModelStreamEvent[]>(resolve => { cancel = resolve; });
			const abort = (reason: string) => {
				void rpc.call("cancel_model", { id, reason }).catch(() => {});
				cancel([{ kind: "failed", error: { code: reason === "interrupted" ? "interrupted" : "cancelled", message: `Replay model call ${reason}.`, retryable: false } }]);
			};
			const unsubscribe = input.cancellation?.onAbort(abort);
			if (input.cancellation?.aborted) abort(input.cancellation.reason ?? "cancelled");
			try {
				const events = await Promise.race([cancelled, rpc.call<ModelStreamEvent[]>("model", { id, input: { call_context: input.call_context },
					request: exportHostRequest(input.request),
					cancellation: { aborted: input.cancellation?.aborted ?? false, reason: input.cancellation?.reason },
				})]);
				for (const event of events) yield event;
			} finally { if (typeof unsubscribe === "function") unsubscribe(); }
		} };
		const workspaceRoot = await realpath(value.owned_paths.workspace!);
		const allowedRoots = await Promise.all(value.shell_cwd_root_ids.map(id => realpath(value.owned_paths[id]!)));
		class RemoteObservedSupervisor extends ShellProcessSupervisor {
			constructor() { super({ spawnObserver: { prepareSpawn() {
				const prepared = spawnContext.getStore(); if (!prepared) throw new Error("Shell observer was not prepared by its parent scope.");
				return prepared;
			} } }); }
			private async prepare<T>(input: ShellExecInput, run: (normalized: ShellExecInput) => Promise<T>, processRef?: string): Promise<T> {
				const cwd = await resolveReplayShellCwd({ cwd: input.cwd, workspace_root: workspaceRoot, allowed_roots: allowedRoots });
				const managedEnv = extractManagedShellEnv(input.env);
				// Parent validates cwd and establishes its observer before any Shell is spawned.
				const prepared = await rpc.call<{ id: number; environment: Record<string, string> }>("prepare_spawn", {
					mode: input.mode, cwd, command: input.command, process_ref: input.mode === "background" ? processRef ?? null : null,
					...(managedEnv ? { managed_env: managedEnv } : {}),
				});
				const registrations: Promise<unknown>[] = [];
				let spawned = false;
				const publish = (method: string, control: ProcessSupervisorObservedChild) => {
					const registration = rpc.call(method, method === "exited" ? prepared.id : { id: prepared.id, pid: control.pid, process_group_id: control.process_group_id, process_ref: control.process_ref }).catch(error => {
						console.error("Replay resource registration failed", error);
						void control.stop().finally(() => process.exit(1));
					});
					registrations.push(registration);
				};
				try {
					return await spawnContext.run({
						environment: prepared.environment,
						spawned(control) { spawned = true; publish("spawned", control); },
						exited(control) { publish("exited", control); },
					}, () => run({ ...input, cwd }));
				} finally {
					if (!spawned) await rpc.call("discard_spawn", prepared.id);
					await Promise.all(registrations);
				}
			}
			override runForeground(input: ShellExecInput, options: Parameters<ShellProcessSupervisor["runForeground"]>[1] = {}) { return this.prepare(input, normalized => super.runForeground(normalized, options), options.processRef); }
			override startAsync(input: ShellExecInput, options: Parameters<ShellProcessSupervisor["startAsync"]>[1]) { return this.prepare(input, normalized => super.startAsync(normalized, options), options.processRef); }
		}
		server = await startNimblingsServer({ ...value.options, liveProviderCalls: false, modelAdapters: [diagnostics?.observeAdapter(adapter) ?? adapter],
			get shellSupervisor() { return new RemoteObservedSupervisor(); },
			replayMutationBoundary: await createReplayFileMutationBoundary(value.owned_paths.workspace!),
			replayWaitForQuiescence: value.options.replayWaitForQuiescence ?? true, replayCancellationSignal: replayCancellation.signal,
			beforeSessionRuntimeStart: ({ db }) => { sessions.set(db.session.session_id, db); return rpc.call<void>("session", db.session); },
			modelCallPersistenceDecorator: base => {
				const delegate = diagnostics?.decorate(base) ?? base;
				return {
					allocateIds: allocation => delegate.allocateIds(allocation),
					writeArtifact: artifact => delegate.writeArtifact(artifact),
					...(delegate.resolveModelSelection ? { resolveModelSelection: delegate.resolveModelSelection.bind(delegate) } : {}),
					async appendEvent(event) { await delegate.appendEvent(event); await rpc.call("persist", event); },
				};
			},
		});
		return { url: server.url };
	}
	if (!server) throw new Error("Replay worker product is not started.");
	if (method === "wait") { await server.replayLifecycle!.waitForBackgroundWork(); return; }
	if (method === "unclean") { await server.replayLifecycle!.closeUncleanForRestart(); return; }
	if (method === "close") { await server.close(); return; }
	throw new Error(`Unknown worker control: ${method}`);
});
process.once("disconnect", () => { rpc.end(); process.exit(0); });
