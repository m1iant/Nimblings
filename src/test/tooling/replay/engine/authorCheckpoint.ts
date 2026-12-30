/** Author convenience only. Strict Replay never imports an on-disk checkpoint. */
import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveGlobalNimblingsPaths } from "../../../../config";
import { stableJson } from "../../../../storage";
import { runtimeReferences } from "./runtimeReferenceManifest";
import { scenarioResponseProvenance } from "./responseProvenance";
import type { ReplayResourceRuntimeBinding } from "./replayResourceRuntimeBinding";
import type { LoadedScenarioInput } from "./scenarioInput";
import { AuthorCheckpointError, checkpointProgress, assertAuthorCheckpointLedgerQuiet, forkAuthorCheckpointLedger, type AuthorCheckpointState, type AuthorCheckpointTakeover } from "./authorCheckpointState";
export { AuthorCheckpointError, type AuthorCheckpointOption, type AuthorCheckpointState } from "./authorCheckpointState";

type Fingerprints = { product_sha256: string; tooling_sha256: string; environment_sha256: string };
type FileEntry = { sha256: string; kind: "file" | "symlink"; mode: number };
export type AuthorCheckpointManifest = Fingerprints & {
	schema_version: 1; scenario_id: string; source_run_id: string; session_id: string;
	consumed_responses: number; consumed_entry_ids: string[]; scenario_sha256: string;
	response_prefix_sha256: string; input_prefix_sha256: string;
	input_prefix: Record<string, unknown>; files: Record<string, FileEntry>;
	/** Only explicit author test hosts may attach these before ordinary recovery. */
	takeovers: AuthorCheckpointTakeover[];
	tool_ports?: number[];
	original_roots: { workspace: string; session: string; tmpdir: string; home: string };
	/** Captured while source roots exist; comparison evidence only. */
	original_realpaths?: { workspace: string; session: string; tmpdir: string; home: string };
};
type Isolation = { global_config_path: string; skill_user_home: string };
const sourceRoot = fileURLToPath(new URL("../../../../../", import.meta.url));
const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const json = (value: unknown): string => stableJson(JSON.parse(JSON.stringify(value)));
const digest = (value: unknown) => hash(json(value));
const refuse = (code: string, message: string): never => { throw new AuthorCheckpointError(code, `${message}; create a fresh checkpoint from the start`); };
const inside = (root: string, path: string) => { const r = relative(root, path); return !r || r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r); };
function normalized(path: string): string {
	if (existsSync(path)) return realpathSync(path);
	const parent = dirname(resolve(path));
	return parent === resolve(path) ? parent : join(normalized(parent), relative(parent, resolve(path)));
}
function treeDigest(root: string, skip: (name: string) => boolean = () => false): string {
	const h = createHash("sha256");
	const seen = new Set<string>();
	const visit = (path: string, name: string) => {
		if (skip(name) || !existsSync(path)) return;
		const real = realpathSync(path), stat = lstatSync(real);
		if (stat.isDirectory()) {
			if (seen.has(real)) return;
			seen.add(real);
			for (const child of readdirSync(real).sort()) visit(join(real, child), name ? `${name}/${child}` : child);
		} else if (stat.isFile()) { h.update(name); h.update("\0"); h.update(readFileSync(real)); h.update("\0"); }
	};
	visit(root, ""); return h.digest("hex");
}
function fingerprints(isolation?: Isolation): Fingerprints {
	const userHome = isolation?.skill_user_home ?? homedir();
	const globalPaths = resolveGlobalNimblingsPaths(
		isolation?.skill_user_home ? { userHome: isolation.skill_user_home } : {},
	);
	const config = isolation?.global_config_path ?? globalPaths.configFile;
	return {
		product_sha256: treeDigest(join(sourceRoot, "src"), name => name === "test" || name.startsWith("test/")),
		tooling_sha256: digest([treeDigest(join(sourceRoot, "src/test/tooling")), treeDigest(join(sourceRoot, "scripts")),
			...["package.json", "bun.lock", "tsconfig.json"].map(name => hash(readFileSync(join(sourceRoot, name))))]),
		environment_sha256: digest({ bun: process.versions.bun, arch: process.arch,
			config: existsSync(config) ? hash(readFileSync(config)) : null,
			skills: [globalPaths.skillsDir, join(userHome, ".agents/skills"), join(userHome, ".codex/skills")].map(path => treeDigest(path)) }),
	};
}
function assertLocation(directory: string, binding: ReplayResourceRuntimeBinding, artifactDirectory: string) {
	const path = normalized(directory);
	for (const root of [...Object.values(binding.owned_paths), artifactDirectory]) {
		const owned = normalized(root);
		if (inside(owned, path) || inside(path, owned)) refuse("checkpoint_path_invalid", "The checkpoint and run directories must not contain each other");
	}
	return path;
}
function prefix(input: LoadedScenarioInput, state: AuthorCheckpointState, ids: string[]) {
	const count = state.actions.executed.length;
	const completed = input.scenario.actions.slice(0, count);
	if (json(completed.map(a => a.action_id)) !== json(state.actions.executed)) refuse("checkpoint_prefix_mismatch", "The scenario action prefix changed");
	const pending = state.actions.current_action_id ? input.scenario.actions[count] : undefined;
	if (state.actions.current_action_id && pending?.action_id !== state.actions.current_action_id) refuse("checkpoint_prefix_mismatch", "The checkpoint active action changed");
	const actions = pending ? [...completed, pending] : completed;
	const used = new Set([...ids, ...actions.flatMap(a => a.message_entry_id ? [a.message_entry_id] : [])]);
	return {
		header: Object.fromEntries(Object.entries(input.scenario).filter(([key]) => !["actions", "actors", "channels", "graph_bindings", "lifecycle_controls"].includes(key))),
		actions, actors: input.scenario.actors, channels: input.scenario.channels, graph_bindings: input.scenario.graph_bindings,
		lifecycle_controls: input.scenario.lifecycle_controls.filter(c => state.actions.executed.includes(c.after_action_id)),
		entries: input.conversation.filter(entry => used.has(entry.entry_id)),
		references: runtimeReferences(input).bindings,
		provenance: scenarioResponseProvenance(input) ?? null,
	};
}
/** Only declaration-list suffixes can grow; used actions/replies and all nested values are exact. */
function extendsPrefix(prior: Record<string, unknown>, current: Record<string, unknown>): boolean {
	return Object.entries(prior).every(([key, value]) => {
		const next = current[key];
		if (key === "provenance" && value && next) {
			const old = value as { responses: unknown[] }, now = next as { responses: unknown[] };
			return json({ ...old, responses: [] }) === json({ ...now, responses: [] }) && json(old.responses) === json(now.responses.slice(0, old.responses.length));
		}
		if (["actors", "channels", "graph_bindings", "references"].includes(key)) {
			if (Array.isArray(value)) return Array.isArray(next) && json(value) === json(next.slice(0, value.length));
		}
		return json(value) === json(next);
	});
}
function responseHash(input: LoadedScenarioInput, ids: string[]) {
	return digest(ids.map(id => input.conversation.find(entry => entry.entry_id === id) ?? refuse("checkpoint_prefix_mismatch", "A consumed response is missing")));
}
function vacuum(source: string, destination: string) {
	const db = new Database(source, { readonly: true });
	try { db.run("VACUUM INTO ?", [destination]); } finally { db.close(); }
}
function copyTree(source: string, destination: string, workspace = false, resourceRebind?: { old_tmpdir: string; new_tmpdir: string; preserved: string[] }, raw = false) {
	mkdirSync(destination, { recursive: true });
	const copy = (from: string, to: string) => {
		const stat = lstatSync(from);
		if (stat.isSymbolicLink()) {
			const target = realpathSync(from);
			if (!inside(realpathSync(source), target)) refuse("checkpoint_path_invalid", `The checkpoint contains an external link ${relative(source, from)}`);
			symlinkSync(relative(dirname(to), join(destination, relative(realpathSync(source), target))), to);
		} else if (stat.isDirectory()) {
			mkdirSync(to, { recursive: true });
			for (const name of readdirSync(from)) {
				if (workspace && from === source && name === ".git" || !raw && /\.sqlite(?:-(?:wal|shm)|\.lock(?:-journal)?)$/.test(name)) continue;
				copy(join(from, name), join(to, name));
			}
			chmodSync(to, stat.mode & 0o777);
		} else if (stat.isFile()) {
			if (existsSync(to)) {
				const target = lstatSync(to);
				if (!target.isFile() || target.isSymbolicLink()) refuse("checkpoint_path_invalid", "The restore target already contains a non-regular file");
				const saved = readFileSync(from), fresh = readFileSync(to);
				if (saved.equals(fresh) && (stat.mode & 0o777) === (target.mode & 0o777)) return;
				// The sandbox backend provisions an immutable, run-owned browser runtime.
				// Keep its fresh confinement root, proving all other bundle bytes exact.
				const path = relative(source, from);
				if (resourceRebind && path === "node_modules/playwright-core/lib/coreBundle.js") {
					const old = `const replayOwnedTmpdir = ${JSON.stringify(resourceRebind.old_tmpdir)};`;
					const next = `const replayOwnedTmpdir = ${JSON.stringify(resourceRebind.new_tmpdir)};`;
					const text = saved.toString("utf8");
					if (text.split(old).length === 2 && Buffer.from(text.replace(old, next)).equals(fresh) && (stat.mode & 0o777) === (target.mode & 0o777)) {
						resourceRebind.preserved.push(path); return;
					}
				}
				refuse("checkpoint_runtime_mismatch", `The restore target initial file differs: ${path}`);
			}
			if (!raw && from.endsWith(".sqlite")) vacuum(from, to); else copyFileSync(from, to);
			chmodSync(to, stat.mode & 0o777);
		} else refuse("checkpoint_path_invalid", "Checkpoints do not support live sockets or other special files");
	};
	for (const name of readdirSync(source)) {
		if (workspace && name === ".git" || !raw && /\.sqlite(?:-(?:wal|shm)|\.lock(?:-journal)?)$/.test(name)) continue;
		copy(join(source, name), join(destination, name));
	}
}
function inventory(root: string): Record<string, FileEntry> {
	const files: Record<string, FileEntry> = {};
	const visit = (path: string) => {
		const stat = lstatSync(path), name = relative(root, path);
		if (name === "manifest.json") return;
		if (stat.isDirectory()) for (const child of readdirSync(path).sort()) visit(join(path, child));
		else if (stat.isFile() || stat.isSymbolicLink()) files[name] = { sha256: hash(stat.isSymbolicLink() ? readlinkSync(path) : readFileSync(path)), kind: stat.isSymbolicLink() ? "symlink" : "file", mode: stat.mode & 0o777 };
		else refuse("checkpoint_invalid", "The checkpoint contains a special file");
	};
	visit(root); return files;
}
export const CHECKPOINT_SCRATCH_STAGING_DIR = "checkpoint-scratch";

function unlockTreeForRemoval(root: string) {
	if (!existsSync(root)) return;
	const walk = (target: string) => {
		const stat = lstatSync(target);
		if (!stat.isDirectory() || stat.isSymbolicLink()) return;
		chmodSync(target, 0o700);
		for (const name of readdirSync(target)) walk(join(target, name));
	};
	walk(root);
}

export function saveAuthorCheckpoint(input: {
	directory: string; binding: ReplayResourceRuntimeBinding; artifact_directory: string; scenario: LoadedScenarioInput;
	state: AuthorCheckpointState; ledger_path: string; run_id: string; session_id: string; n: number; isolation?: Isolation;
}): AuthorCheckpointManifest {
	const directory = assertLocation(input.directory, input.binding, input.artifact_directory);
	if (existsSync(directory)) refuse("checkpoint_exists", "The checkpoint already exists and cannot be overwritten");
	assertAuthorCheckpointLedgerQuiet(input.ledger_path);
	for (const name of input.state.takeovers?.length ? [] : readdirSync(join(input.binding.owned_paths.session, "sessions")).filter(name => name.endsWith(".sqlite"))) {
		const db = new Database(join(input.binding.owned_paths.session, "sessions", name), { readonly: true });
		try { if (db.query("SELECT 1 FROM session_runtime_epochs WHERE ended_event_seq IS NULL").get()) refuse("checkpoint_close_unproven", `Session ${name} did not close every epoch during normal shutdown`); }
		finally { db.close(); }
	}
	const progress = checkpointProgress(input.ledger_path);
	if (progress.length !== input.n) refuse("checkpoint_response_count_mismatch", "The consumed response count differs from checkpoint N");
	const staging = `${directory}.partial-${randomUUID()}`;
	mkdirSync(dirname(directory), { recursive: true });
	mkdirSync(staging);
	try {
		copyTree(input.binding.owned_paths.workspace, join(staging, "workspace"), true);
		copyTree(input.binding.owned_paths.session, join(staging, "session"));
		const scratchSource = join(input.binding.owned_paths.tmpdir, "nimblings-scratch");
		if (input.state.takeovers?.length && existsSync(scratchSource)) {
			copyTree(scratchSource, join(staging, "tmpdir", "nimblings-scratch"), false, undefined, true);
		}
		vacuum(input.ledger_path, join(staging, "replay-ledger.sqlite"));
		mkdirSync(join(staging, "input"));
		writeFileSync(join(staging, "input/scenario.json"), stableJson(input.scenario.scenario));
		writeFileSync(join(staging, "input/conversation.jsonl"), input.scenario.conversation.map(row => stableJson(row)).join("\n"));
		writeFileSync(join(staging, "input/runtime-references.json"), stableJson(runtimeReferences(input.scenario)));
		writeFileSync(join(staging, "input/response-provenance.json"), stableJson(scenarioResponseProvenance(input.scenario) ?? null));
		writeFileSync(join(staging, "tool-state.json"), JSON.stringify(input.state));
		const ids = progress.map(row => row.entry_id), inputPrefix = prefix(input.scenario, input.state, ids);
		const manifest: AuthorCheckpointManifest = { schema_version: 1, scenario_id: input.scenario.scenario.scenario_id,
			source_run_id: input.run_id, session_id: input.session_id, consumed_responses: input.n, consumed_entry_ids: ids,
			scenario_sha256: digest(input.scenario.scenario), response_prefix_sha256: responseHash(input.scenario, ids),
			input_prefix_sha256: digest(inputPrefix), input_prefix: inputPrefix, takeovers: input.state.takeovers ?? [],
			...(input.state.takeovers?.length ? { tool_ports: Object.entries(input.binding.tool_environment).filter(([key]) => /^NIMBLINGS_REPLAY_PORT(?:_\d+)?$/.test(key))
				.sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true })).map(([, value]) => Number(value)) } : {}),
			original_roots: { workspace: input.binding.owned_paths.workspace, session: input.binding.owned_paths.session, tmpdir: input.binding.owned_paths.tmpdir, home: input.binding.owned_paths.home },
			original_realpaths: { workspace: realpathSync(input.binding.owned_paths.workspace), session: realpathSync(input.binding.owned_paths.session), tmpdir: realpathSync(input.binding.owned_paths.tmpdir), home: realpathSync(input.binding.owned_paths.home) },
			...fingerprints(input.isolation), files: inventory(staging) };
		writeFileSync(join(staging, "manifest.json"), JSON.stringify(manifest, null, 2), { mode: 0o600 });
		renameSync(staging, directory);
		return manifest;
	} finally { if (existsSync(staging)) { unlockTreeForRemoval(staging); rmSync(staging, { recursive: true, force: true }); } }
}
function relocateArtifacts(path: string, original: AuthorCheckpointManifest["original_roots"], roots: { workspace: string; session: string }) {
	const old = { workspace: normalized(original.workspace), session: normalized(original.session) };
	const db = new Database(path);
	try {
		const blobs = db.query("SELECT artifact_id,storage_path FROM artifacts WHERE storage_kind='file'").all() as { artifact_id: string; storage_path: string }[];
		if (!blobs.length) return;
		const trigger = db.query("SELECT sql FROM sqlite_master WHERE name='artifacts_no_update' AND type='trigger'").get() as { sql: string };
		db.exec("BEGIN IMMEDIATE; DROP TRIGGER artifacts_no_update");
		for (const blob of blobs) {
			const key = (["session", "workspace"] as const).find(key => inside(old[key], normalized(blob.storage_path)));
			if (!key) refuse("checkpoint_path_invalid", "The Artifact storage path is outside the source checkpoint workspace");
			const moved = join(roots[key!], relative(old[key!], normalized(blob.storage_path)));
			if (!existsSync(moved)) refuse("checkpoint_invalid", "The checkpoint is missing an Artifact file");
			db.query("UPDATE artifacts SET storage_path=? WHERE artifact_id=?").run(moved, blob.artifact_id);
		}
		db.exec(trigger.sql); db.exec("COMMIT");
	} catch (error) { if (db.inTransaction) db.exec("ROLLBACK"); throw error; }
	finally { db.close(); }
}
export function loadAuthorCheckpoint(input: {
	directory: string; binding: ReplayResourceRuntimeBinding; artifact_directory: string; scenario: LoadedScenarioInput;
	ledger_path: string; run_id: string; isolation?: Isolation;
}): { manifest: AuthorCheckpointManifest; state: AuthorCheckpointState } {
	const directory = assertLocation(input.directory, input.binding, input.artifact_directory);
	const manifest = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8")) as AuthorCheckpointManifest;
	if (manifest.schema_version !== 1 || manifest.scenario_id !== input.scenario.scenario.scenario_id || !Array.isArray(manifest.takeovers)) refuse("checkpoint_invalid", "The checkpoint type or scenario differs");
	const current = fingerprints(input.isolation);
	for (const key of Object.keys(current) as (keyof Fingerprints)[]) {
		if (manifest[key] !== current[key]) refuse(`checkpoint_${key}_mismatch`, `${key} changed`);
	}
	if (json(manifest.files) !== json(inventory(directory))) refuse("checkpoint_integrity_mismatch", "The checkpoint file digest or mode changed");
	const state = JSON.parse(readFileSync(join(directory, "tool-state.json"), "utf8")) as AuthorCheckpointState;
	if (json(state.takeovers ?? []) !== json(manifest.takeovers)) refuse("checkpoint_integrity_mismatch", "Checkpoint takeovers differ from the frozen state");
	if (responseHash(input.scenario, manifest.consumed_entry_ids) !== manifest.response_prefix_sha256) refuse("checkpoint_prefix_mismatch", "The consumed response prefix hash changed");
	const currentPrefix = prefix(input.scenario, state, manifest.consumed_entry_ids);
	if (digest(manifest.input_prefix) !== manifest.input_prefix_sha256 || !extendsPrefix(manifest.input_prefix, currentPrefix)) {
		const fields = Object.keys(manifest.input_prefix).filter(key => !extendsPrefix({ [key]: manifest.input_prefix[key] }, { [key]: currentPrefix[key as keyof typeof currentPrefix] }));
		writeFileSync(join(input.artifact_directory, "checkpoint-prefix-difference.json"), JSON.stringify({ prior: manifest.input_prefix, current: currentPrefix }, null, 2));
		refuse("checkpoint_prefix_mismatch", `The scenario/provenance/reference prefix hash changed (${fields.join(",")})`);
	}
	if (state.actions.pending_captain_previews.length) refuse("checkpoint_invalid", "The checkpoint has unfinished previews");
	const savedScratch = join(directory, "tmpdir", "nimblings-scratch");
	const needsManagedScratch = manifest.takeovers.some(
		item => item.kind === "shell" && Boolean(
			item.input.env?.NIMBLINGS_SCRATCH_DIR ||
			item.input.env?.NIMBLINGS_RUN_DIR ||
			item.environment.NIMBLINGS_SCRATCH_DIR ||
			item.environment.NIMBLINGS_RUN_DIR,
		),
	);
	if (needsManagedScratch && !existsSync(savedScratch)) {
		refuse("checkpoint_invalid", "The checkpoint is missing saved managed temporary directories required for Shell takeover");
	}
	const resourceRebind = { old_tmpdir: manifest.original_roots.tmpdir, new_tmpdir: input.binding.owned_paths.tmpdir, preserved: [] as string[] };
	copyTree(join(directory, "workspace"), input.binding.owned_paths.workspace, true, resourceRebind);
	copyTree(join(directory, "session"), input.binding.owned_paths.session);
	if (existsSync(savedScratch)) {
		copyTree(savedScratch, join(input.binding.owned_paths.tmpdir, CHECKPOINT_SCRATCH_STAGING_DIR), false, undefined, true);
	}
	for (const name of readdirSync(join(input.binding.owned_paths.session, "sessions")).filter(name => name.endsWith(".sqlite"))) {
		relocateArtifacts(join(input.binding.owned_paths.session, "sessions", name), manifest.original_roots, input.binding.owned_paths);
	}
	const sourceRun = forkAuthorCheckpointLedger({ source: join(directory, "replay-ledger.sqlite"), destination: input.ledger_path, run_id: input.run_id, scenario: input.scenario });
	writeFileSync(join(input.artifact_directory, "checkpoint-source-requests.json"), JSON.stringify({ source_run_id: sourceRun, requests: state.requests }));
	writeFileSync(join(input.artifact_directory, "checkpoint-lineage.json"), JSON.stringify({ source_run_id: sourceRun, consumed_responses: manifest.consumed_responses, original_roots: manifest.original_roots, ...(manifest.original_realpaths ? { original_realpaths: manifest.original_realpaths } : {}), preserved_runtime_files: resourceRebind.preserved }));
	const roots = Object.entries(manifest.original_roots).flatMap(([key, old]) => {
		const next = input.binding.owned_paths[key as keyof typeof input.binding.owned_paths];
		return [[normalized(old), normalized(next)], [old, next]] as const;
	}).sort(([a], [b]) => b.length - a.length);
	const relocate = (text: string) => roots.reduce((value, [old, next]) => value.split(old).join(next), text);
	state.takeovers = manifest.takeovers.map(item => item.kind !== "shell" ? item : { ...item,
		input: { ...item.input, command: relocate(item.input.command), ...(item.input.cwd ? { cwd: relocate(item.input.cwd) } : {}),
			...(item.input.env ? { env: Object.fromEntries(Object.entries(item.input.env).map(([key, value]) => [key, relocate(value)])) } : {}) },
		environment: Object.fromEntries(Object.entries(item.environment).map(([key, value]) => [key, relocate(value)])) });
	return { manifest, state };
}
