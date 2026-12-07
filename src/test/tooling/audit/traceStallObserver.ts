import { execFile } from "node:child_process";
import { mkdir, realpath, stat, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const lsofExecutable = process.platform === "darwin" ? "/usr/sbin/lsof" : "lsof";
export type OpenTrace = { pid: number; fd: string; path: string; size: number; identity: string };

/** One report per continuous unchanged/open interval; progress or closure rearms it. */
export class TraceStallDetector {
	private files = new Map<string, { file: OpenTrace; since: number; reported: boolean }>();
	observe(open: OpenTrace[], now: number): OpenTrace[] {
		const current = new Set<string>();
		const stalled: OpenTrace[] = [];
		for (const file of open) {
			const key = `${file.pid}:${file.fd}:${file.path}`;
			current.add(key);
			let state = this.files.get(key);
			if (!state || state.file.size !== file.size || state.file.identity !== file.identity) {
				state = { file, since: now, reported: false };
				this.files.set(key, state);
			}
			if (!state.reported && now - state.since >= 20_000) {
				state.reported = true;
				stalled.push(file);
			}
		}
		for (const key of this.files.keys()) if (!current.has(key)) this.files.delete(key);
		return stalled;
	}
}

function isTraceArchive(path: string): boolean {
	return basename(path) === "trace.zip" || /(?:^|\/)\.playwright-artifacts-[^/]+\/.*\.zip$/.test(path);
}

export function isRunTrace(outputDir: string, path: string): boolean {
	const rel = relative(outputDir, path);
	return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
		&& isTraceArchive(rel);
}

export function playwrightWorkerPids(ps: string, rootPid: number): number[] {
	const rows = ps.split("\n").flatMap(line => {
		const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
		return match ? [{ pid: Number(match[1]), parent: Number(match[2]), command: match[3] }] : [];
	});
	const descendants = new Set([rootPid]);
	for (let changed = true; changed;) {
		changed = false;
		for (const row of rows) if (descendants.has(row.parent) && !descendants.has(row.pid)) {
			descendants.add(row.pid);
			changed = true;
		}
	}
	return rows.filter(row => descendants.has(row.pid)
		&& /(?:^|\s)\S*playwright\/lib\/worker\/workerProcessEntry\.js(?:\s|$)/.test(row.command))
		.map(row => row.pid);
}

/** Runs in the profile parent, never in the observed worker. Diagnostic failures do not affect tests. */
export function startTraceStallObserver(input: {
 runnerPid: number; outputDir: string; evidenceDir: string;
 onRunnerMissing?: () => void;
 readProcessList?: () => Promise<string>;
}) {
	const detector = new TraceStallDetector();
	let stopped = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let wake: (() => void) | undefined;
	let incidents = 0;
	let errors = 0;
 let missingSnapshots = 0, missingReported = false;
 let waiting = "starting", waitingSince = performance.now();
 const status = () => ({ waiting, elapsed_ms: Math.round(performance.now() - waitingSince) });
 const wait = async <T>(label: string, work: () => Promise<T>): Promise<T> => {
  waiting = label; waitingSince = performance.now();
  try { return await work(); }
  finally {
   if (stopped) console.info(`[trace-stall-reminder] wait-finished ${JSON.stringify(status())}`);
   waiting = "between awaits"; waitingSince = performance.now();
  }
 };
 const heartbeat = setInterval(() => console.info(`[trace-stall-reminder] heartbeat ${JSON.stringify(status())}`), 30_000);
 heartbeat.unref?.();
	const command = async (file: string, args: string[]) => {
		try { return (await wait(`${file} ${args.join(" ")}`, () => exec(file, args, { timeout: 10_000, maxBuffer: 8 * 1024 * 1024 }))).stdout; }
		catch (error) {
			// lsof returns 1 when no matching process/file remains; preserve any output.
			if (file === lsofExecutable && (error as { code?: number }).code === 1)
				return String((error as { stdout?: string }).stdout ?? "");
			throw error;
		}
	};
	const running = (async () => {
		while (!stopped) {
			try {
				const ps = input.readProcessList ? await wait("readProcessList", input.readProcessList)
     : await command("/bin/ps", ["-ww", "-axo", "pid=,ppid=,command="]);
    const present = ps.split("\n").some(line => Number(/^\s*(\d+)\s/.exec(line)?.[1]) === input.runnerPid);
    missingSnapshots = present ? 0 : missingSnapshots + 1;
    if (missingSnapshots >= 2 && !missingReported) {
     missingReported = true;
     input.onRunnerMissing?.();
    }
				const pids = playwrightWorkerPids(ps, input.runnerPid);
				const open: OpenTrace[] = [];
				if (pids.length) {
					const outputDir = await wait(`realpath ${input.outputDir}`, () => realpath(input.outputDir)).catch(() => resolve(input.outputDir));
					const lsof = await command(lsofExecutable, ["-nP", "-a", "-p", pids.join(","), "-F", "pfn"]);
					let pid = 0, fd = "";
					for (const line of lsof.split("\n")) {
						if (line.startsWith("p")) pid = Number(line.slice(1));
						if (line.startsWith("f")) fd = line.slice(1);
						if (!line.startsWith("n") || !/^\d/.test(fd)) continue;
						const openPath = line.slice(1);
						if (!isTraceArchive(openPath)) continue;
						const path = await wait(`realpath ${openPath}`, () => realpath(openPath)).catch(() => "");
						if (!path || !isRunTrace(outputDir, path)) continue;
						const info = await wait(`stat ${path}`, () => stat(path)).catch(() => undefined);
						if (info?.isFile()) open.push({ pid, fd, path, size: info.size, identity: `${info.dev}:${info.ino}` });
					}
				}
				for (const file of detector.observe(open, performance.now())) {
					const dir = join(input.evidenceDir, `stall-${++incidents}-pid-${file.pid}`);
					await wait(`mkdir ${dir}`, () => mkdir(dir, { recursive: true }));
					await wait(`write ${dir}/incident.json`, () => writeFile(join(dir, "incident.json"), JSON.stringify(file, null, 2)));
					for (const [name, executable, args] of [
						["lsof", lsofExecutable, ["-nP", "-p", String(file.pid)]],
						["ps", "/bin/ps", ["-ww", "-p", String(file.pid), "-o", "pid,ppid,state,%cpu,%mem,etime,command"]],
						...(process.platform === "darwin"
							? [["sample", "/usr/bin/sample", [String(file.pid), "3"]] as const]
							: []),
					] as const) {
						try {
       const output = await command(executable, [...args]);
       await wait(`write ${dir}/${name}.txt`, () => writeFile(join(dir, `${name}.txt`), output));
      }
						catch (error) { errors++; await wait(`write ${dir}/${name}.txt`, () => writeFile(join(dir, `${name}.txt`), String(error))); }
					}
					console.info(`[trace-stall-reminder] pid=${file.pid} unchanged ZIP=${file.path} evidence=${dir}`);
				}
			} catch (error) { errors++; console.warn(`[trace-stall-reminder] ${String(error)}`); }
			if (!stopped) await wait("poll sleep", () => new Promise<void>(done => { wake = done; timer = setTimeout(done, 1_000); }));
		}
	})();
 const stop = async () => {
  console.info(`[trace-stall-reminder] stop-enter ${JSON.stringify(status())}`);
		stopped = true;
		clearTimeout(timer);
  clearInterval(heartbeat);
		wake?.();
		await running;
		console.info(`[trace-stall-reminder] stalls=${incidents} errors=${errors} evidence=${input.evidenceDir}`);
	};
 return Object.assign(stop, { status });
}
