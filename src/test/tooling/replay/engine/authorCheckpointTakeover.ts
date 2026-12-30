/** Explicit author-only test capabilities. No provider, route or normal startup imports these. */
import {
	chmodSync,
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	realpathSync,
	rmdirSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import type { SessionDbHandle } from "../../../../storage";
import type { AppServerContext } from "../../../../server/bootstrap/contextTypes";
import { ShellProcessSupervisor } from "../../../../tools/shell/processSupervisor";
import {
	invocationScratchScopeKey,
	nodeRunScratchScopeKey,
	scopeDirectorySegment,
	turnScratchScopeKey,
	type ManagedScratchScope,
	type ScratchDirectoryManager,
	type ScratchScopeKey,
} from "../../../../tools/scratch/scratchDirectoryManager";
import type { StartupRecoveryResult } from "../../../../storage/sessions/startupRecovery";
import { CHECKPOINT_SCRATCH_STAGING_DIR } from "./authorCheckpoint";
import { AuthorCheckpointError, assertAuthorCheckpointQuiet, type AuthorCheckpointTakeover, type AuthorCheckpointClaims } from "./authorCheckpointState";

function unlockTree(root: string) {
	if (!existsSync(root)) return;
	const walk = (target: string) => {
		const stat = lstatSync(target);
		if (!stat.isDirectory() || stat.isSymbolicLink()) return;
		chmodSync(target, 0o700);
		for (const name of readdirSync(target)) walk(join(target, name));
	};
	walk(root);
}

function copyDirectoryContents(source: string, destination: string, collectedDirs?: string[]) {
	if (!existsSync(source)) return;
	const sourceReal = realpathSync(source);
	const copyEntry = (from: string, to: string) => {
		const stat = lstatSync(from);
		if (stat.isSymbolicLink()) {
			const target = realpathSync(from);
			const rel = relative(sourceReal, target);
			if (rel.startsWith("..") || isAbsolute(rel)) {
				throw new Error(`Checkpoint scratch directory contains an external link: ${relative(source, from)}`);
			}
			symlinkSync(relative(dirname(to), join(destination, rel)), to);
		} else if (stat.isDirectory()) {
			mkdirSync(to, { recursive: true, mode: 0o700 });
			collectedDirs?.push(to);
			for (const name of readdirSync(from)) copyEntry(join(from, name), join(to, name));
			chmodSync(to, stat.mode & 0o777);
		} else if (stat.isFile()) {
			copyFileSync(from, to);
			chmodSync(to, stat.mode & 0o777);
		} else {
			throw new Error(`Checkpoint scratch directory contains a special file: ${relative(source, from)}`);
		}
	};
	for (const name of readdirSync(source)) copyEntry(join(source, name), join(destination, name));
}

function restoreStagedScope(
	scratchManager: ScratchDirectoryManager,
	scopeKey: ScratchScopeKey,
	stagedScopeDir: string,
): ManagedScratchScope {
	const scope = scratchManager.ensureScope(scopeKey);
	copyDirectoryContents(join(stagedScopeDir, "scratch"), scope.scratchDir);
	copyDirectoryContents(join(stagedScopeDir, "spill"), scope.spillDir);
	if (scope.runDir && existsSync(join(stagedScopeDir, "run"))) {
		const inboxDirs: string[] = [];
		copyDirectoryContents(join(stagedScopeDir, "run", "in"), join(scope.runDir, "in"), inboxDirs);
		if (existsSync(join(stagedScopeDir, "run", "in"))) {
			scratchManager.protectInbox(scopeKey, inboxDirs);
		}
		copyDirectoryContents(join(stagedScopeDir, "run", "out"), join(scope.runDir, "out"));
	}
	return scope;
}

const TERMINAL_TURN_STATUSES = new Set(["completed", "failed", "cancelled", "interrupted"]);
const TERMINAL_NODE_RUN_STATUSES = new Set(["succeeded", "failed", "cancelled", "interrupted"]);

function resolveShellScopeOwner(
	db: SessionDbHandle,
	toolInvocationId: string,
	claimedTurnIds: ReadonlySet<string>,
): { scopeKey: ScratchScopeKey; ownerEnded: boolean } {
	const row = db.sqlite.prepare(
		`SELECT COALESCE(ti.direct_node_run_id, t.node_run_id) AS node_run_id,
		        nr.status AS node_run_status,
		        COALESCE(ti.direct_turn_id, mc.turn_id) AS turn_id,
		        t.status AS turn_status
		   FROM tool_invocations ti
		   LEFT JOIN model_calls mc ON mc.model_call_id = ti.source_model_call_id
		   LEFT JOIN turns t ON t.turn_id = COALESCE(ti.direct_turn_id, mc.turn_id)
		   LEFT JOIN node_runs nr ON nr.node_run_id = COALESCE(ti.direct_node_run_id, t.node_run_id)
		  WHERE ti.tool_invocation_id = ?`,
	).get(toolInvocationId) as
		| {
				node_run_id: string | null;
				node_run_status: string | null;
				turn_id: string | null;
				turn_status: string | null;
		  }
		| undefined;
	if (row?.node_run_id) {
		return {
			scopeKey: nodeRunScratchScopeKey(row.node_run_id),
			ownerEnded: row.node_run_status !== null && TERMINAL_NODE_RUN_STATUSES.has(row.node_run_status),
		};
	}
	if (row?.turn_id) {
		return {
			scopeKey: turnScratchScopeKey(row.turn_id),
			ownerEnded:
				!claimedTurnIds.has(row.turn_id) &&
				row.turn_status !== null &&
				TERMINAL_TURN_STATUSES.has(row.turn_status),
		};
	}
	return {
		scopeKey: invocationScratchScopeKey(toolInvocationId),
		ownerEnded: true,
	};
}

function removeEmptyDirectoriesUpTo(startDir: string, stopRoot: string) {
	let current = startDir;
	while (existsSync(current)) {
		try {
			if (readdirSync(current).length > 0) break;
			rmdirSync(current);
		} catch {
			break;
		}
		if (current === stopRoot) break;
		const parent = dirname(current);
		if (parent === current) break;
		current = parent;
	}
}

function resolveStagedScopeFromEnvPath(
	stagingRoot: string,
	baseDir: string,
	managedPath: string,
	expectedLeaf: "scratch" | "run",
): string | undefined {
	const baseCandidates = [baseDir];
	if (existsSync(baseDir)) {
		const realBase = realpathSync(baseDir);
		if (realBase !== baseDir) baseCandidates.push(realBase);
	}
	for (const candidateBase of baseCandidates) {
		const rel = relative(candidateBase, managedPath);
		if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) continue;
		const [namespace, scopeSegment, leaf] = rel.split(sep);
		if (!namespace || !scopeSegment || leaf !== expectedLeaf || rel.split(sep).length !== 3) continue;
		const staged = join(stagingRoot, namespace, scopeSegment);
		if (existsSync(staged) && lstatSync(staged).isDirectory()) return staged;
	}
	return undefined;
}

function findStagedScopeByKey(stagingRoot: string, scopeKey: ScratchScopeKey): string | undefined {
	if (!existsSync(stagingRoot)) return undefined;
	const segment = scopeDirectorySegment(scopeKey);
	for (const namespace of readdirSync(stagingRoot)) {
		const candidate = join(stagingRoot, namespace, segment);
		if (existsSync(candidate) && lstatSync(candidate).isDirectory()) return candidate;
	}
	return undefined;
}

function rebindManagedShellTakeover(
	item: Extract<AuthorCheckpointTakeover, { kind: "shell" }>,
	replacements: ReadonlyArray<readonly [string, string]>,
): Extract<AuthorCheckpointTakeover, { kind: "shell" }> {
	const sorted = [...replacements]
		.filter(([oldPath, nextPath]) => oldPath.length > 0 && oldPath !== nextPath)
		.sort(([a], [b]) => b.length - a.length);
	if (!sorted.length) return item;
	const replaceAll = (text: string) => sorted.reduce((value, [oldPath, nextPath]) => value.split(oldPath).join(nextPath), text);
	return {
		...item,
		input: {
			...item.input,
			command: replaceAll(item.input.command),
			...(item.input.cwd ? { cwd: replaceAll(item.input.cwd) } : {}),
			...(item.input.env
				? { env: Object.fromEntries(Object.entries(item.input.env).map(([key, value]) => [key, replaceAll(value)])) }
				: {}),
		},
		environment: Object.fromEntries(Object.entries(item.environment).map(([key, value]) => [key, replaceAll(value)])),
	};
}

export function checkpointTakeoverClaims(items: readonly AuthorCheckpointTakeover[], sessionId: string): AuthorCheckpointClaims {
	const own = items.filter(item => item.session_id === sessionId);
	return { process_refs: new Set(own.flatMap(item => item.kind === "shell" ? [item.process_ref] : [])),
		turn_ids: new Set(own.flatMap(item => item.kind !== "shell" ? [item.turn_id] : [])) };
}

export async function freezeAuthorCheckpointTakeovers(input: {
	dbs: readonly SessionDbHandle[]; supervisors: readonly ShellProcessSupervisor[]; parked_turn_ids: ReadonlySet<string>;
}): Promise<AuthorCheckpointTakeover[]> {
	const result: AuthorCheckpointTakeover[] = [];
	for (const db of input.dbs) {
		const shells = db.sqlite.prepare("SELECT s.process_ref,s.origin_tool_invocation_id FROM shell_processes s JOIN operations o ON o.operation_id=s.process_ref WHERE o.operation_status NOT IN ('finished','crashed')").all() as { process_ref: string; origin_tool_invocation_id: string }[];
		for (const row of shells) {
			const owner = input.supervisors.find(supervisor => ["running", "ready"].includes(supervisor.snapshot(row.process_ref)?.status ?? ""));
			if (!owner) throw new AuthorCheckpointError("checkpoint_takeover_unowned", `The Shell is not owned by this test host: ${row.process_ref}; ${JSON.stringify(input.supervisors.map(s => s.listHeldProcessRefs().map(ref => s.snapshot(ref))))}`);
			result.push({ ...await owner.freezeForCheckpoint(row.process_ref), session_id: db.session.session_id, tool_invocation_id: row.origin_tool_invocation_id });
		}
		const turns = db.sqlite.prepare(`SELECT t.turn_id,t.actor_id,t.conversation_id,a.actor_kind,s.agent_spawn_id
		 FROM turns t JOIN actors a ON a.actor_id=t.actor_id LEFT JOIN agent_spawns s ON s.child_turn_id=t.turn_id
		 WHERE t.status NOT IN ('completed','failed','cancelled','interrupted')`).all() as { turn_id: string; actor_id: string; conversation_id: string; actor_kind: string; agent_spawn_id: string | null }[];
		for (const turn of turns) {
			if (!input.parked_turn_ids.has(turn.turn_id)) throw new AuthorCheckpointError("checkpoint_turn_active", `The turn is not between model calls: ${turn.turn_id}`);
			if (!db.sqlite.prepare("SELECT 1 FROM model_calls WHERE turn_id=? LIMIT 1").get(turn.turn_id)) throw new AuthorCheckpointError("checkpoint_turn_active", "The background turn has not completed its first model call");
			if (turn.actor_kind !== "captain" && (!turn.agent_spawn_id || !db.sqlite.prepare("SELECT 1 FROM agent_spawns WHERE agent_spawn_id=? AND mode='background'").get(turn.agent_spawn_id)))
				throw new AuthorCheckpointError("checkpoint_turn_active", "Takeover supports Captain between model calls and background Agents, not foreground Agents");
			result.push({ kind: turn.actor_kind === "captain" ? "captain" : "agent", session_id: db.session.session_id,
				turn_id: turn.turn_id, actor_id: turn.actor_id, conversation_id: turn.conversation_id,
				...(turn.agent_spawn_id ? { agent_spawn_id: turn.agent_spawn_id } : {}) });
		}
		assertAuthorCheckpointQuiet(db, checkpointTakeoverClaims(result, db.session.session_id));
	}
	return result;
}

/** Runs only through StartNimblingsServerInput.testCheckpointTakeover, before ordinary recovery. */
export async function reattachAuthorCheckpointTakeovers(input: {
	sessionId: string; db: SessionDbHandle; context: AppServerContext; items: readonly AuthorCheckpointTakeover[];
}): Promise<StartupRecoveryResult | undefined> {
	const items = input.items.filter(item => item.session_id === input.sessionId);
	if (!items.length) return undefined;
	const claims = checkpointTakeoverClaims(items, input.sessionId);
	// This is a complete capability claim: every other live/owed fact still fails the normal checker.
	assertAuthorCheckpointQuiet(input.db, claims);
	const epochs = input.db.sqlite.prepare("SELECT close_started_event_seq FROM session_runtime_epochs WHERE ended_event_seq IS NULL").all() as { close_started_event_seq: number | null }[];
	if (epochs.length !== 1 || epochs[0]!.close_started_event_seq !== null) throw new Error("Checkpoint continuation requires one still-open, non-closing source epoch.");
	const supervisor = input.context.shellProcessSnapshotSource;
	if (!(supervisor instanceof ShellProcessSupervisor)) throw new Error("Test checkpoint requires the exact native Shell supervisor.");
	const scratchManager = input.context.scratchManager;
	const stagingRoot = scratchManager ? join(dirname(scratchManager.baseDir), CHECKPOINT_SCRATCH_STAGING_DIR) : undefined;
	const restoredScopes = new Map<ScratchScopeKey, ManagedScratchScope>();
	const endedScopesToFinalize = new Set<ScratchScopeKey>();
	const consumedStagedScopeDirs = new Set<string>();
	for (const item of items) {
		if (item.kind === "shell") {
			for (const [pid, target] of [[item.previous_pid, "process"], [-item.previous_pid, "process group"]] as const) {
				try { process.kill(pid, 0); throw new Error(`Checkpoint source ${target} is still alive; takeover refused.`); }
				catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
			}
			const source = input.db.sqlite.prepare("SELECT origin_tool_invocation_id FROM shell_processes WHERE process_ref=?").get(item.process_ref) as { origin_tool_invocation_id: string } | undefined;
			if (source?.origin_tool_invocation_id !== item.tool_invocation_id) throw new Error("Checkpoint Shell ownership changed.");
			const oldScratchPaths = new Set([item.input.env?.NIMBLINGS_SCRATCH_DIR, item.environment.NIMBLINGS_SCRATCH_DIR].filter((v): v is string => Boolean(v)));
			const oldRunPaths = new Set([item.input.env?.NIMBLINGS_RUN_DIR, item.environment.NIMBLINGS_RUN_DIR].filter((v): v is string => Boolean(v)));
			const hasManagedTempEnv = oldScratchPaths.size > 0 || oldRunPaths.size > 0;
			let rebound = item;
			let spillOptions:
				| { spillDir: string; fileId: string; verifySpillDir: () => boolean }
				| undefined;
			let acquireBackgroundPin: (() => () => void) | undefined;
			if (hasManagedTempEnv) {
				if (!scratchManager || !stagingRoot) {
					throw new Error("Checkpoint Shell takeover requires an active ScratchDirectoryManager to restore managed temporary directories.");
				}
				const { scopeKey, ownerEnded } = resolveShellScopeOwner(input.db, item.tool_invocation_id, claims.turn_ids);
				let scope = restoredScopes.get(scopeKey);
				if (!scope) {
					let stagedScopeDir: string | undefined;
					for (const oldPath of oldScratchPaths) {
						stagedScopeDir ??= resolveStagedScopeFromEnvPath(stagingRoot, scratchManager.baseDir, oldPath, "scratch");
					}
					for (const oldPath of oldRunPaths) {
						stagedScopeDir ??= resolveStagedScopeFromEnvPath(stagingRoot, scratchManager.baseDir, oldPath, "run");
					}
					stagedScopeDir ??= findStagedScopeByKey(stagingRoot, scopeKey);
					if (!stagedScopeDir) {
						throw new Error(`Checkpoint is missing the saved managed scratch directory for Shell takeover (${item.process_ref}).`);
					}
					scope = restoreStagedScope(scratchManager, scopeKey, stagedScopeDir);
					restoredScopes.set(scopeKey, scope);
					consumedStagedScopeDirs.add(stagedScopeDir);
				}
				if (ownerEnded) {
					endedScopesToFinalize.add(scopeKey);
				}
				const canonicalScratch = realpathSync(scope.scratchDir);
				const replacements: Array<readonly [string, string]> = [];
				for (const oldPath of oldScratchPaths) {
					replacements.push([oldPath, canonicalScratch]);
				}
				if (oldRunPaths.size > 0) {
					if (!scope.runDir) {
						throw new Error(`Checkpoint Shell takeover requires a NodeRun directory for ${item.process_ref}.`);
					}
					const canonicalRun = realpathSync(scope.runDir);
					for (const oldPath of oldRunPaths) {
						replacements.push([oldPath, canonicalRun]);
					}
				}
				rebound = rebindManagedShellTakeover(item, replacements);
				spillOptions = {
					spillDir: scope.spillDir,
					fileId: item.process_ref,
					verifySpillDir: () => scratchManager.verifySpillDirectory(scopeKey),
				};
				acquireBackgroundPin = () => scratchManager.pin(scopeKey, item.process_ref);
			}
			const started = await supervisor.startAsync(rebound.input, {
				processRef: rebound.process_ref,
				testCheckpoint: rebound,
				spill: spillOptions,
				acquireBackgroundPin,
			});
			if (!["running", "ready"].includes(started.status)) throw new Error(`Checkpoint Shell did not restart: ${item.process_ref}: ${started.error?.message}`);
		} else {
			const turn = input.db.sqlite.prepare("SELECT actor_id,conversation_id FROM turns WHERE turn_id=?").get(item.turn_id) as { actor_id: string; conversation_id: string } | undefined;
			if (turn?.actor_id !== item.actor_id || turn.conversation_id !== item.conversation_id) throw new Error("Checkpoint Turn ownership changed.");
			if (item.kind === "agent" && !input.db.sqlite.prepare("SELECT 1 FROM agent_spawns WHERE agent_spawn_id=? AND child_turn_id=? AND mode='background'").get(item.agent_spawn_id!, item.turn_id)) throw new Error("Checkpoint background Agent spawn ownership changed.");
			if (scratchManager && stagingRoot) {
				const scopeKey = turnScratchScopeKey(item.turn_id);
				if (!restoredScopes.has(scopeKey)) {
					const stagedScopeDir = findStagedScopeByKey(stagingRoot, scopeKey);
					if (stagedScopeDir) {
						restoredScopes.set(scopeKey, restoreStagedScope(scratchManager, scopeKey, stagedScopeDir));
						consumedStagedScopeDirs.add(stagedScopeDir);
					}
				}
			}
		}
	}
	if (scratchManager) {
		for (const scopeKey of endedScopesToFinalize) {
			scratchManager.endScope(scopeKey);
		}
	}
	if (stagingRoot) {
		for (const stagedScopeDir of consumedStagedScopeDirs) {
			if (!existsSync(stagedScopeDir)) continue;
			unlockTree(stagedScopeDir);
			rmSync(stagedScopeDir, { recursive: true, force: true });
			removeEmptyDirectoriesUpTo(dirname(stagedScopeDir), stagingRoot);
		}
	}
	return { observedAt: new Date().toISOString(), crashedOperationIds: [], interruptedTurnIds: [], interruptedNodeRunIds: [],
		interruptedFlowRunIds: [], captainTurnIds: items.flatMap(item => item.kind === "captain" ? [item.turn_id] : []),
		agentTurnIds: items.flatMap(item => item.kind === "agent" ? [item.turn_id] : []), flowRunIds: [], waitingInputRequestIds: [], removedArtifactStagingPaths: [] };
}
