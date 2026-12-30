import { AsyncLocalStorage } from "node:async_hooks";
const directories = new AsyncLocalStorage<{
	NIMBLINGS_RUN_DIR: string;
	NIMBLINGS_SCRATCH_DIR: string;
}>();
export function withNodeDirectories<T>(
	run: string,
	scratch: string,
	execute: () => T,
): T {
	return directories.run(
		{ NIMBLINGS_RUN_DIR: run, NIMBLINGS_SCRATCH_DIR: scratch },
		execute,
	);
}
/** Read the Node binary and its restricted environment when starting each child. */
export function nodeChildProcessOptions() {
	return {
		nodeBinary: process.env.NIMBLINGS_NODE_BINARY ?? "node",
		env: { PATH: process.env.PATH, ...directories.getStore() },
	};
}
