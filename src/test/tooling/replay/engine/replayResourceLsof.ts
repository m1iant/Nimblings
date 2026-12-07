import { execFile } from "node:child_process";

import {
	REPLAY_RESOURCE_CONTRACT_VERSION,
	ReplayResourceObservationError,
	type ReplayResourceCapabilityReport,
	type ReplayResourceObservationFailureReason,
	type ReplayResourceProcessRoot,
	type ReplayResourceRawFile,
	type ReplayResourceRawProcess,
	type ReplayResourceRawSnapshot,
	type ReplayResourceRawSocket,
} from "./replayResourceContract";

const LSOF_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const LSOF_ATTEMPT_TIMEOUT_MS = 2_000;

type MutableLsofFile = {
	pid: number;
	fd: string;
	access: string | null;
	type: string;
	name: string;
	state: string | null;
};

export async function runLsofWithOneRetry<T>(runLsof: () => Promise<T>): Promise<T> {
	try {
		return await runLsofAttempt(runLsof);
	} catch {
		return runLsofAttempt(runLsof);
	}
}

function runLsofAttempt<T>(runLsof: () => Promise<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		let pending: Promise<T>;
		try {
			pending = runLsof();
		} catch (error) {
			reject(error);
			return;
		}
		let settled = false;
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			reject(new ReplayResourceObservationError("command_timeout"));
		}, LSOF_ATTEMPT_TIMEOUT_MS);
		void pending.then(
			(value) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolve(value);
			},
			(error: unknown) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

export function lsofCapabilityReport(adapter: Exclude<ReplayResourceCapabilityReport["adapter"], "unavailable">): ReplayResourceCapabilityReport {
	return Object.freeze({
		schema_version: REPLAY_RESOURCE_CONTRACT_VERSION,
		adapter,
		capabilities: Object.freeze({
			structured_file_mutation_boundary: "enforce",
			process_spawn_registration: "continuous",
			process_descendants: "snapshot",
			open_files: "snapshot",
			sockets: "snapshot",
			port_release_verification: "snapshot",
			workspace_manifest: "snapshot",
			protected_root_manifest: "snapshot",
			syscall_history: "unsupported",
			network_pre_packet_denial: "unsupported",
			hostile_code_confinement: "unsupported",
		}),
	});
}

export function parseLsofFieldOutput(
	output: string,
): ReplayResourceRawSnapshot {
	const processes: ReplayResourceRawProcess[] = [];
	const files: ReplayResourceRawFile[] = [];
	const sockets: ReplayResourceRawSocket[] = [];
	let currentProcess: ReplayResourceRawProcess | null = null;
	let currentFile: MutableLsofFile | null = null;

	const flushFile = () => {
		if (!currentFile || currentFile.name.length === 0) {
			currentFile = null;
			return;
		}
		if (isSocketType(currentFile.type)) {
			const socket = socketObservation(currentFile);
			if (socket) sockets.push(socket);
		} else if (currentFile.name.startsWith("/")) {
			files.push({
				pid: currentFile.pid,
				fd: currentFile.fd,
				access: currentFile.access,
				type: currentFile.type,
				path: currentFile.name,
			});
		}
		currentFile = null;
	};

	for (const rawToken of output.split("\0")) {
		const token = rawToken.replace(/^[\r\n]+/, "");
		if (token.length < 2) continue;
		const field = token[0]!;
		const value = token.slice(1);
		if (field === "p") {
			flushFile();
			const pid = parsePositiveInteger(value);
			if (pid === null) {
				currentProcess = null;
				continue;
			}
			currentProcess = {
				pid,
				parent_pid: null,
				process_group_id: null,
				command: "",
			};
			processes.push(currentProcess);
			continue;
		}
		if (!currentProcess) continue;
		if (field === "g") {
			const processGroupId = parsePositiveInteger(value);
			currentProcess = {
				...currentProcess,
				process_group_id: processGroupId,
			};
			processes[processes.length - 1] = currentProcess;
			continue;
		}
		if (field === "R") {
			const parentPid = parsePositiveInteger(value);
			currentProcess = {
				...currentProcess,
				parent_pid: parentPid,
			};
			processes[processes.length - 1] = currentProcess;
			continue;
		}
		if (field === "c") {
			currentProcess = {
				...currentProcess,
				command: bounded(value, 128),
			};
			processes[processes.length - 1] = currentProcess;
			continue;
		}
		if (field === "f") {
			flushFile();
			currentFile = {
				pid: currentProcess.pid,
				fd: bounded(value, 32),
				access: null,
				type: "",
				name: "",
				state: null,
			};
			continue;
		}
		if (!currentFile) continue;
		if (field === "a") currentFile.access = bounded(value, 8);
		else if (field === "t") currentFile.type = bounded(value, 32);
		else if (field === "n") currentFile.name = bounded(value, 4_096);
		else if (field === "T" && value.startsWith("ST=")) {
			currentFile.state = bounded(value.slice(3), 32).toUpperCase();
		}
	}
	flushFile();
	return { processes, files, sockets };
}

export function filterLsofSnapshot(
	snapshot: ReplayResourceRawSnapshot,
	roots: readonly ReplayResourceProcessRoot[],
): ReplayResourceRawSnapshot {
	const rootsByPid = new Map(roots.map((root) => [root.pid, root] as const));
	const ownedProcessGroups = new Set(
		roots
			.map((root) => root.process_group_id)
			.filter((processGroupId): processGroupId is number => processGroupId !== null),
	);
	const owned = new Set<number>();
	for (const process of snapshot.processes) {
		const exactRoot = rootsByPid.get(process.pid);
		if (
			(exactRoot &&
				(exactRoot.process_group_id === null ||
					exactRoot.process_group_id === process.process_group_id)) ||
			(process.process_group_id !== null &&
				ownedProcessGroups.has(process.process_group_id))
		) {
			owned.add(process.pid);
		}
	}
	let changed = true;
	while (changed) {
		changed = false;
		for (const process of snapshot.processes) {
			if (
				!owned.has(process.pid) &&
				process.parent_pid !== null &&
				owned.has(process.parent_pid)
			) {
				owned.add(process.pid);
				changed = true;
			}
		}
	}
	return {
		processes: snapshot.processes.filter((process) => owned.has(process.pid)),
		files: snapshot.files.filter((file) => owned.has(file.pid)),
		sockets: snapshot.sockets.filter((socket) => owned.has(socket.pid)),
	};
}

function socketObservation(
	file: MutableLsofFile,
): ReplayResourceRawSocket | null {
	const stateFromName = / \(([A-Za-z_]+)\)$/.exec(file.name)?.[1] ?? null;
	const endpointText = file.name.replace(/ \([A-Za-z_]+\)$/, "");
	const [localText, remoteText] = endpointText.split("->", 2);
	const local = parseEndpoint(localText ?? "");
	if (!local) return null;
	const remote = remoteText ? parseEndpoint(remoteText) : null;
	const state = (file.state ?? stateFromName)?.toUpperCase() ?? null;
	return {
		pid: file.pid,
		fd: file.fd,
		family: file.type,
		local_host: local.host,
		local_port: local.port,
		remote_host: remote?.host ?? null,
		remote_port: remote?.port ?? null,
		state,
		listening: state === "LISTEN",
	};
}

function parseEndpoint(value: string): { host: string; port: number } | null {
	const bracketed = /^\[([^\]]+)]:(\d+)$/.exec(value);
	if (bracketed) {
		const port = parsePort(bracketed[2]!);
		return port === null ? null : { host: bracketed[1]!, port };
	}
	const separator = value.lastIndexOf(":");
	if (separator <= 0) return null;
	const port = parsePort(value.slice(separator + 1));
	if (port === null) return null;
	return { host: value.slice(0, separator), port };
}

function parsePositiveInteger(value: string): number | null {
	if (!/^\d+$/.test(value)) return null;
	const parsed = Number(value);
	return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function parsePort(value: string): number | null {
	const parsed = parsePositiveInteger(value);
	return parsed !== null && parsed <= 65_535 ? parsed : null;
}

function isSocketType(type: string): boolean {
	return type === "IPv4" || type === "IPv6";
}

function bounded(value: string, maximum: number): string {
	return value.length <= maximum ? value : value.slice(0, maximum);
}

export function runLsofCommand(
	executable: string,
	args: readonly string[],
	scoped: boolean,
	requireCleanStderr = false,
): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(
			executable,
			args,
			{
				encoding: "utf8",
				maxBuffer: LSOF_MAX_BUFFER_BYTES,
				timeout: LSOF_ATTEMPT_TIMEOUT_MS,
				killSignal: "SIGKILL",
				env: {
					PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
					LANG: "C",
					LC_ALL: "C",
				},
			},
			(error, stdout, stderr) => {
				if (error) {
					if (scoped && error.code === 1 && stderr.length === 0) {
						resolve(stdout);
						return;
					}
					reject(
						new ReplayResourceObservationError(
							classifyLsofFailure(error),
						),
					);
					return;
				}
				if (requireCleanStderr && stderr.length > 0) {
					reject(new ReplayResourceObservationError("command_exit_status"));
					return;
				}
				resolve(stdout);
			},
		);
	});
}

export function classifyLsofFailure(
	error: Readonly<{
		code?: string | number | null;
		killed?: boolean;
		signal?: NodeJS.Signals | null;
	}>,
): ReplayResourceObservationFailureReason {
	if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
		return "command_max_buffer";
	}
	if (
		error.code === "ETIMEDOUT" ||
		(error.killed === true && error.signal === "SIGKILL")
	) {
		return "command_timeout";
	}
	if (typeof error.code === "number") return "command_exit_status";
	if (typeof error.code === "string") return "command_spawn_error";
	return "unknown";
}

