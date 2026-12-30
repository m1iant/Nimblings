import { fork } from "node:child_process";
import { Database } from "bun:sqlite";
import { createSessionDbHandle, closeSessionDb, type SessionDbHandle } from "../../../../storage";
import type { StartedNimblingsServer } from "../../../../server/bootstrap/start";
import type { AdapterStreamInput, ModelCallPersistenceEvent, ModelProviderAdapter, ModelCancellationReason } from "../../../../model";
import type { ProcessSupervisorPreparedSpawn, ProcessSupervisorObservedChild } from "../../../../tools/shell/processSupervisor";
import { createRemoteReplaySpawnObserver, type ReplayResourceRuntimeBinding } from "./replayResourceRuntimeBinding";
import { createProductRpc, importHostRequest, type exportHostRequest } from "./productRpc";

export type ProductHost = Pick<StartedNimblingsServer, "url" | "getSessionDb" | "replayLifecycle" | "close">;
type Options = NonNullable<Parameters<typeof import("../../../../server").startNimblingsServer>[0]>;
const hostIdentities = new WeakMap<object, { pid: number; runner_pid: number }>();
export function productHostIdentity(host: ProductHost) { return hostIdentities.get(host); }
const hardKills = new WeakMap<object, () => Promise<void>>();
/** Only a process-backed, parent-owned host can acquire this hard-kill capability. */
export async function hardKillProductHost(host: ProductHost): Promise<void> {
	const kill = hardKills.get(host); if (!kill) throw new Error("Hard restart requires an isolated Replay product process.");
	await kill();
}

export async function startProductHost(input: {
	options: Options; binding: ReplayResourceRuntimeBinding;
	adapter: ModelProviderAdapter;
	fenced_diagnostics_path?: string;
}): Promise<ProductHost> {
	if (input.binding.cancellation_signal.aborted) throw new Error("Cannot start a cancelled Replay product host.");
	const sessions = new Map<string, SessionDbHandle>();
	const spawns = new Map<number, {
		prepared: ProcessSupervisorPreparedSpawn;
		control?: ProcessSupervisorObservedChild;
		registration: PromiseWithResolvers<void>;
	}>();
	const cancellations = new Map<number, AbortController>();
	const observer = createRemoteReplaySpawnObserver(input.binding);
	let spawnSerial = 0, closing = false, hardKillRequested = false;
	const child = fork(new URL("./productHostWorker.ts", import.meta.url), [], {
		execPath: process.execPath, execArgv: [], stdio: ["ignore", "inherit", "inherit", "ipc"], serialization: "json",
		env: { ...process.env, TMPDIR: input.binding.owned_paths.tmpdir },
	});
	const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
		child.once("error", reject); child.once("exit", (code, signal) => resolve({ code, signal }));
	});
	// The parent owns sidecar finalization; product persistence has committed before this callback.
	const persistence = input.options.modelCallPersistenceDecorator?.({
		allocateIds() { throw new Error("Product IDs are allocated inside the host."); },
		writeArtifact() { throw new Error("Product artifacts are written inside the host."); },
		appendEvent() {},
	});
	const rpc = createProductRpc(child, async (method, raw) => {
		if (method === "session") {
			const session = raw as SessionDbHandle["session"];
			if (sessions.has(session.session_id)) throw new Error("Duplicate host Session startup gate.");
			const sqlite = new Database(session.db_path, { readonly: true, strict: true });
			sqlite.exec("PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON; PRAGMA busy_timeout=5000");
			const db = createSessionDbHandle(sqlite as unknown as SessionDbHandle["sqlite"], session);
			sessions.set(session.session_id, db);
			await input.options.beforeSessionRuntimeStart?.({ sessionId: session.session_id, db });
			return;
		}
		if (method === "model") {
			const value = raw as { id: number; input: Omit<AdapterStreamInput, "request" | "cancellation">; request: ReturnType<typeof exportHostRequest>; cancellation: { aborted: boolean; reason?: ModelCancellationReason } };
			const cancellation = new AbortController(); cancellations.set(value.id, cancellation);
			try {
				if (value.cancellation.aborted) cancellation.abort(value.cancellation.reason);
				const token = { get aborted() { return cancellation.signal.aborted; }, get reason() { return cancellation.signal.reason as ModelCancellationReason; },
					onAbort(listener: (reason: ModelCancellationReason) => void) { const callback = () => listener(cancellation.signal.reason); cancellation.signal.addEventListener("abort", callback, { once: true }); return () => cancellation.signal.removeEventListener("abort", callback); } };
				const events = [];
				for await (const event of input.adapter.stream({ ...value.input, request: importHostRequest(value.request), cancellation: token })) events.push(event);
				return events;
			} finally { cancellations.delete(value.id); }
		}
		if (method === "cancel_model") { const value = raw as { id: number; reason: string }; cancellations.get(value.id)?.abort(value.reason); return; }
		if (method === "persist") { await persistence?.appendEvent(raw as ModelCallPersistenceEvent); return; }
		if (method === "prepare_spawn") {
			if (hardKillRequested) return exited;
			const value = raw as Parameters<typeof observer.prepareSpawn>[0];
			const prepared = observer.prepareSpawn(value); const id = ++spawnSerial;
			spawns.set(id, { prepared, registration: Promise.withResolvers<void>() });
			return { id, environment: prepared.environment };
		}
		if (method === "spawned") {
			const value = raw as { id: number; pid: number; process_group_id: number | null; process_ref: string | null };
			const owned = spawns.get(value.id); if (!owned || owned.control) throw new Error("Unknown or repeated host Shell spawn.");
			const alive = () => { try { process.kill(value.process_group_id ? -value.process_group_id : value.pid, 0); return true; } catch { return false; } };
			const control: ProcessSupervisorObservedChild = { pid: value.pid, process_group_id: value.process_group_id, process_ref: value.process_ref, isTreeAlive: alive,
				async stop() {
					if (!alive()) return;
					// Resource cleanup owns the already-registered Shell group, including after host death.
					try { process.kill(value.process_group_id ? -value.process_group_id : value.pid, "SIGKILL"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
					const limit = Date.now() + 5000;
					while (alive() && Date.now() < limit) await new Promise(resolve => setTimeout(resolve, 10));
					if (alive()) throw new Error("Owned remote Shell group did not exit.");
				},
			};
			owned.prepared.spawned(control);
			owned.control = control;
			owned.registration.resolve();
			return;
		}
		if (method === "discard_spawn" || method === "exited") {
			const id = raw as number;
			const owned = spawns.get(id);
			if (owned?.control) owned.prepared.exited?.(owned.control);
			owned?.registration.resolve();
			spawns.delete(id);
			return;
		}
		throw new Error(`Unknown private host RPC: ${method}`);
	});
	const cancelProduct = () => { void rpc.call("cancel").catch(() => {}); };
	input.binding.cancellation_signal.addEventListener("abort", cancelProduct, { once: true });
	if (input.binding.cancellation_signal.aborted) cancelProduct();
	void exited.then(() => { input.binding.cancellation_signal.removeEventListener("abort", cancelProduct); rpc.end(); for (const cancellation of cancellations.values()) cancellation.abort("shutdown"); }, error => rpc.end(error));
	const closeReaders = async () => { for (const db of sessions.values()) await closeSessionDb(db); sessions.clear(); };
	const kill = async () => {
		if (!closing) {
			closing = true;
			hardKillRequested = true;
			// A prepared Shell can fork before its PID arrives over IPC. Keep the host
			// alive until the scope owns each admitted process or the spawn is discarded.
			const registered = Promise.all([...spawns.values()].map(spawn => spawn.registration.promise));
			const workerExited = await Promise.race([registered.then(() => false), exited.then(() => true)]);
			if (!workerExited && !child.kill("SIGKILL")) throw new Error("Replay host SIGKILL could not be sent.");
		}
		const result = await exited;
		await closeReaders();
		if (result.signal !== "SIGKILL") throw new Error(`Replay host did not exit by SIGKILL: ${JSON.stringify(result)}`);
	};
	const closeHost = async (method: "close" | "unclean") => {
		try {
			if (!closing) {
				closing = true;
				try { await rpc.call(method); }
				finally { if (child.connected) child.disconnect(); }
			}
			await exited;
		} finally { await exited; await closeReaders(); }
	};
	try {
		const options = input.options;
		const started = await rpc.call<{ url: string }>("start", {
			options: { workspaceRoot: options.workspaceRoot, sessionId: options.sessionId, host: options.host, port: options.port, liveProviderCalls: false,
				model: options.model, modelLimits: options.modelLimits, graphGeneratorModel: options.graphGeneratorModel,
				scratchBaseDir: options.scratchBaseDir,
				replayWaitForQuiescence: options.replayWaitForQuiescence, globalConfigPath: options.globalConfigPath, skillUserHome: options.skillUserHome },
			adapter_id: input.adapter.id, owned_paths: input.binding.owned_paths, shell_cwd_root_ids: input.binding.shell_cwd_root_ids,
			fenced_diagnostics_path: input.fenced_diagnostics_path,
		});
		const host: ProductHost = {
			url: started.url, getSessionDb: session => sessions.get(session),
			replayLifecycle: { waitForBackgroundWork: () => rpc.call<void>("wait"), closeUncleanForRestart: () => closeHost("unclean") },
			close: () => closeHost("close"),
		};
		hostIdentities.set(host, { pid: child.pid!, runner_pid: process.pid });
		hardKills.set(host, kill);
		return host;
	} catch (error) { if (!closing) { closing = true; child.kill("SIGKILL"); } await exited; await closeReaders(); throw error; }
}
