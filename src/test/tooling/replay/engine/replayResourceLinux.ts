import { accessSync, constants } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { createServer } from "node:net";

import {
	ReplayResourceObservationError,
	type ReplayResourceObserver,
	type ReplayResourceProcessRoot,
	type ReplayResourceRawProcess,
	type ReplayResourceRawSnapshot,
} from "./replayResourceContract";
import {
	filterLsofSnapshot,
	lsofCapabilityReport,
	parseLsofFieldOutput,
	runLsofCommand,
	runLsofWithOneRetry,
} from "./replayResourceLsof";

const lsofPath = "/usr/bin/lsof";

export function canObserveLinuxReplayResources(): boolean {
	if (process.platform !== "linux") return false;
	try {
		accessSync(lsofPath, constants.X_OK);
		accessSync("/proc/self/stat", constants.R_OK);
		return true;
	} catch {
		return false;
	}
}

export function linuxReplayResourceCapabilityReport() {
	return lsofCapabilityReport("linux_lsof_snapshot");
}

export class LinuxReplayResourceObserver implements ReplayResourceObserver {
	capabilityReport() {
		return linuxReplayResourceCapabilityReport();
	}

	async snapshot(roots: readonly ReplayResourceProcessRoot[]): Promise<ReplayResourceRawSnapshot> {
		if (roots.length === 0) return { processes: [], files: [], sockets: [] };
		return runLsofWithOneRetry(async () => {
			// Looking up the process tree before lsof also includes children that changed groups.
			const entries = await readdir("/proc");
			const processes = (await Promise.all(entries.filter(isPid).map(readProcess)))
				.filter((entry): entry is ReplayResourceRawProcess => entry !== undefined);
			const scope = filterLsofSnapshot({ processes, files: [], sockets: [] }, roots);
			if (scope.processes.length === 0) return scope;
			const pids = scope.processes.map(({ pid }) => pid).join(",");
			const output = await runLsofCommand(lsofPath, ["-nP", "-F0pcgRfatnT", `-p${pids}`], true, true);
			if (/(?:^|\0)\n?fNOFD\0/u.test(output)) {
				throw new ReplayResourceObservationError("command_exit_status");
			}
			const observations = parseLsofFieldOutput(output);
			return { processes: scope.processes, files: observations.files, sockets: observations.sockets };
		});
	}

	isPortReleased(host: string, port: number): Promise<boolean> {
		// A bind checks the actual endpoint even when lsof cannot inspect another user's processes.
		return new Promise((resolve, reject) => {
			const server = createServer();
			server.once("error", (error: NodeJS.ErrnoException) => {
				if (error.code === "EADDRINUSE") resolve(false);
				else reject(new ReplayResourceObservationError("command_exit_status"));
			});
			server.listen({ host, port, exclusive: true }, () => {
				server.close((error) => {
					if (error) reject(new ReplayResourceObservationError("command_exit_status"));
					else resolve(true);
				});
			});
		});
	}
}

function isPid(value: string): boolean {
	return /^[1-9][0-9]*$/u.test(value);
}

async function readProcess(pid: string): Promise<ReplayResourceRawProcess | undefined> {
	let stat: string;
	try {
		stat = await readFile(`/proc/${pid}/stat`, "utf8");
	} catch (error) {
		// A process may exit between enumeration and reading its stat file.
		if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ESRCH") return;
		throw new ReplayResourceObservationError("command_exit_status");
	}
	const open = stat.indexOf("(");
	const close = stat.lastIndexOf(")");
	const [state, parent, group] = stat.slice(close + 2).split(" ");
	if (open < 0 || close <= open || !state || parent === undefined || group === undefined || !/^\d+$/u.test(group)) {
		throw new ReplayResourceObservationError("command_exit_status");
	}
	if (state === "Z" || state === "X") return;
	return {
		pid: Number(pid),
		parent_pid: isPid(parent) ? Number(parent) : null,
		process_group_id: isPid(group) ? Number(group) : null,
		command: stat.slice(open + 1, close).slice(0, 128),
	};
}
