import {
	closeSync,
	constants,
	existsSync,
	fchmodSync,
	fstatSync,
	fsyncSync,
	lstatSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	resolveGlobalNimblingsPaths,
	validateCredentialsStoreRecord,
} from "../../../../config";

/** Standalone CLI only. Keep the caller's configuration and skills visible to
 * authoring, checkpoints and child hosts without registering temporary projects
 * in the caller's workspace index. Never link the workspace store; only copy
 * global credentials (0600, via O_NOFOLLOW) when explicitly requested by live authoring. */
export async function withReplayCliHome<T>(
	run: () => Promise<T>,
	options: { includeCredentials?: boolean } = {},
): Promise<T> {
	const previous = process.env.NIMBLINGS_HOME;
	const caller = resolveGlobalNimblingsPaths();
	const home = mkdtempSync(join(tmpdir(), "nimblings-replay-home-"));
	const cleanup = () => rmSync(home, { recursive: true, force: true });
	process.once("exit", cleanup);
	try {
		const local = resolveGlobalNimblingsPaths({ nimblingsHome: home });
		if (existsSync(caller.configFile)) symlinkSync(caller.configFile, local.configFile, "file");
		if (existsSync(caller.skillsDir)) symlinkSync(caller.skillsDir, local.skillsDir, "dir");
		if (options.includeCredentials) {
			copyGlobalCredentialsSafe(caller.credentialsFile, local.credentialsFile);
		}
		process.env.NIMBLINGS_HOME = home;
		return await run();
	} finally {
		if (previous === undefined) delete process.env.NIMBLINGS_HOME;
		else process.env.NIMBLINGS_HOME = previous;
		process.removeListener("exit", cleanup);
		cleanup();
	}
}

function copyGlobalCredentialsSafe(sourcePath: string, targetPath: string): void {
	try {
		const preStat = lstatSync(sourcePath);
		if (preStat.isSymbolicLink() || !preStat.isFile()) return;
	} catch {
		return;
	}
	let srcFd: number;
	try {
		srcFd = openSync(
			sourcePath,
			constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0),
		);
	} catch {
		return;
	}
	let raw: string;
	try {
		const stat = fstatSync(srcFd);
		if (!stat.isFile()) return;
		if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
			console.error(
				`Warning: skipping global credentials copy from ${sourcePath} because permissions (${(stat.mode & 0o777).toString(8)}) allow group/other access; run chmod 600.`,
			);
			return;
		}
		raw = readFileSync(srcFd, "utf8");
	} finally {
		closeSync(srcFd);
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return;
	}
	const validated = validateCredentialsStoreRecord(parsed);
	if (!validated?.global) return;

	const globalOnly = { version: 1 as const, global: validated.global };
	const dstFd = openSync(
		targetPath,
		constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
		0o600,
	);
	try {
		writeFileSync(dstFd, `${JSON.stringify(globalOnly, null, 2)}\n`, "utf8");
		fchmodSync(dstFd, 0o600);
		fsyncSync(dstFd);
	} finally {
		closeSync(dstFd);
	}
}
