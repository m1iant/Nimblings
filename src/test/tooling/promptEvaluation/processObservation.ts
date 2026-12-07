import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
	ShellProcessSupervisor,
	ProcessSupervisorObservedChild,
} from "../../../tools/shell/processSupervisor";

/** Preserves Shell input.env while using the product supervisor's observer seam. */
export function createObservedSupervisor(
	Supervisor: typeof ShellProcessSupervisor,
	spawned: (child: ProcessSupervisorObservedChild) => void,
) {
	const environments = new AsyncLocalStorage<
		Record<string, string> | undefined
	>();
	class ObservedSupervisor extends Supervisor {
		override runForeground(
			...args: Parameters<ShellProcessSupervisor["runForeground"]>
		) {
			return environments.run(args[0].env, () => super.runForeground(...args));
		}
		override startAsync(...args: Parameters<ShellProcessSupervisor["startAsync"]>) {
			return environments.run(args[0].env, () => super.startAsync(...args));
		}
	}
	return new ObservedSupervisor({
		spawnObserver: {
			prepareSpawn() {
				return {
					environment: {
						...Object.fromEntries(
							Object.entries(process.env).filter(
								(pair): pair is [string, string] => pair[1] !== undefined,
							),
						),
						...environments.getStore(),
					},
					spawned,
				};
			},
		},
	});
}

/** The child runner's existing binary override executes the same Node binary. */
export function observeTypeScriptChildren(artifactRoot: string, prefix = "") {
	const previous = process.env.NIMBLINGS_NODE_BINARY;
	const nodeBinary = previous ?? Bun.which("node");
	if (!nodeBinary)
		throw new Error(
			"Actual Node binary is required for the product TypeScript runtime.",
		);
	const pidFile = join(artifactRoot, `${prefix}typescript-processes.txt`);
	const wrapper = join(artifactRoot, `${prefix}typescript-node.sh`);
	const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
	writeFileSync(
		wrapper,
		`#!/bin/sh\nprintf '%s\\n' "$$" >> ${quote(pidFile)}\nexec ${quote(nodeBinary)} "$@"\n`,
		{ mode: 0o755 },
	);
	process.env.NIMBLINGS_NODE_BINARY = wrapper;
	const pids = () =>
		existsSync(pidFile)
			? [
					...new Set(
						readFileSync(pidFile, "utf8")
							.trim()
							.split("\n")
							.map(Number)
							.filter((pid) => Number.isSafeInteger(pid) && pid > 0),
					),
				]
			: [];
	const ownedAndAlive = (pid: number) => {
		try {
			return (
				Number(
					execFileSync("/bin/ps", ["-o", "ppid=", "-p", String(pid)], {
						encoding: "utf8",
						stdio: ["ignore", "pipe", "ignore"],
					}).trim(),
				) === process.pid
			);
		} catch {
			return false;
		}
	};
	return {
		snapshot() {
			return pids().map((pid) => ({
				pid,
				parent_pid: process.pid,
				alive: ownedAndAlive(pid),
			}));
		},
		async stop() {
			for (const pid of pids()) {
				if (!ownedAndAlive(pid)) continue;
				try {
					process.kill(pid, "SIGKILL");
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
				}
			}
			for (let step = 0; step < 30 && pids().some(ownedAndAlive); step += 1)
				await new Promise((done) => setTimeout(done, 10));
		},
		restore() {
			if (previous === undefined) delete process.env.NIMBLINGS_NODE_BINARY;
			else process.env.NIMBLINGS_NODE_BINARY = previous;
		},
	};
}
