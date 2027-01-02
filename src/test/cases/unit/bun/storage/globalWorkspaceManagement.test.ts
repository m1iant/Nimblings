import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { ensureWorkspaceStoragePaths } from "../../../../../config";
import { readWorkspaceIndex } from "../../../../../config/workspaceIndex";
import { readCredentialsFileSync, writeCredentialsFileAtomic } from "../../../../../config/credentialsStore";
import { deleteWorkspaceCredentials, deleteGlobalWorkspaceData, inspectGlobalWorkspaces } from "../../../../../storage/maintenance/globalWorkspaceManagement";
import { deletePersistedSession } from "../../../../../storage/sessions/deletePersistedSession";
import { openSessionDbSync } from "../../../../../storage/sessions/sessionDb";
import { acquireSessionLifetimeLock } from "../../../../../storage/sqlite/sessionLifetimeLock";

function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "manage-global-"));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	const project_root = join(dir, "project");
	mkdirSync(project_root);
	const nimblingsHome = join(dir, "home");
	const paths = ensureWorkspaceStoragePaths(project_root, { nimblingsHome });
	mkdirSync(paths.sessionsDir, { recursive: true });
	const workspace_id = paths.workspaceId;
	const orphan = "ws_aaaaaaaaaaaaaaaa";
	const credentials = join(nimblingsHome, "credentials.json");
	const block = { providers: { example: "private-key" } };
	writeCredentialsFileAtomic(credentials, { version: 1, workspaces: { [workspace_id]: block, [orphan]: block } });
	const target = { nimblingsHome, workspace_id };
	return { target, paths, project_root, credentials, orphan };
}

it("merges missing projects, unindexed directories, persisted sessions and orphan credentials without exposing secrets", () => {
	const { target, paths, project_root, orphan } = fixture();
	const { nimblingsHome } = target;
	const missing = ensureWorkspaceStoragePaths(project_root + "-missing", { nimblingsHome });
	const unindexed = "ws_bbbbbbbbbbbbbbbb";
	mkdirSync(join(nimblingsHome, "workspaces", unindexed));
	openSessionDbSync({ project_root, session_id: "new", state_dir: paths.sessionsDir }).db.close();
	writeFileSync(join(paths.sessionsDir, "old.sqlite"), "unsupported");
	const report = inspectGlobalWorkspaces({ nimblingsHome, statfs: () => ({ bavail: 5, bsize: 10 }) });
	expect(report.free_disk_bytes).toBe(50);
	expect(JSON.stringify(report)).not.toContain("private-key");
	const byId = Object.fromEntries(report.workspaces.map(w => [w.workspace_id, w]));
	expect(byId[target.workspace_id]).toMatchObject({ project_exists: true, has_credentials: true, session_count: 2, unopenable_session_count: 1 });
	expect(byId[missing.workspaceId]).toMatchObject({ indexed: true, project_exists: false });
	expect(byId[unindexed]).toMatchObject({ indexed: false, has_data_dir: true });
	expect(byId[orphan]).toMatchObject({ has_credentials: true, has_data_dir: false, indexed: false });
	expect(deletePersistedSession({ ...target, session_id: "old" }).status).toBe("ok");
	expect(existsSync(join(paths.sessionsDir, "old.sqlite"))).toBe(false);
	expect(deleteWorkspaceCredentials({ nimblingsHome, workspace_id: orphan }).status).toBe("ok");
	expect(inspectGlobalWorkspaces(target).workspaces).toHaveLength(3);
});

it("releases earlier locks on contention and removes only the selected workspace and credentials", () => {
	const { target, paths, credentials, orphan } = fixture();
	const first = join(paths.sessionsDir, "a.sqlite");
	const last = join(paths.sessionsDir, "z.sqlite");
	for (const file of [first, last]) writeFileSync(file, "legacy");
	const workspaceLock = acquireSessionLifetimeLock(paths.workspaceDir);
	try { expect(deleteGlobalWorkspaceData(target).status).toBe("in_use"); }
	finally { workspaceLock.release(); }
	const lock = acquireSessionLifetimeLock(last);
	const remove = () => deleteGlobalWorkspaceData({ ...target, delete_credentials: true });
	try {
		expect(inspectGlobalWorkspaces(target).workspaces.find(w => w.workspace_id === target.workspace_id)?.active_lock).toBe(true);
		expect(remove().status).toBe("in_use");
		acquireSessionLifetimeLock(first).release();
		expect(existsSync(first)).toBe(true);
		expect(readCredentialsFileSync(credentials).value?.workspaces?.[target.workspace_id]).toBeDefined();
		expect(Object.values(readWorkspaceIndex(target.nimblingsHome).workspaces)).toContain(target.workspace_id);
	} finally { lock.release(); }
	expect(remove()).toMatchObject({ status: "ok", credentials_removed: true, freed_bytes: expect.any(Number) });
	expect(existsSync(paths.workspaceDir)).toBe(false);
	expect(readWorkspaceIndex(target.nimblingsHome).workspaces).toEqual({});
	expect(Object.keys(readCredentialsFileSync(credentials).value!.workspaces!)).toEqual([orphan]);
	expect(remove().status).toBe("not_found");
});

it("rejects invalid IDs and linked workspace roots", () => {
	const { target, paths, project_root } = fixture();
	rmSync(paths.workspaceDir, { recursive: true });
	symlinkSync(project_root, paths.workspaceDir);
	expect(() => deleteGlobalWorkspaceData(target)).toThrow();
	expect(() => deleteGlobalWorkspaceData({ ...target, workspace_id: ".." })).toThrow();
	expect(existsSync(project_root)).toBe(true);
});
