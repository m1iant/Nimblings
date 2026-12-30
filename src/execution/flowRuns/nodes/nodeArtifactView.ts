import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readSync,
	readFileSync,
	opendirSync,
	writeFileSync,
} from "node:fs";
import { extname, join } from "node:path";
import {
	bindNodeArtifacts,
	reconcileCompletedAINodeQueues,
	type SessionDbHandle,
	readNodeInputArtifactSync,
	incomingArtifactIds,
} from "../../../storage";
import { readIncomingResults } from "./nodeIncomingResults";
import { readDurableNodeAdmissionCutoff } from "./nodeAdmission";
import {
	type ScratchDirectoryManager,
	nodeRunScratchScopeKey,
} from "../../../tools";
import type { NodeExecutionInput } from "./nodeExecutionInput";

const maxBytes = 50 * 1024 * 1024;
const maxFiles = 256;
const mime: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".pdf": "application/pdf",
	".json": "application/json",
	".txt": "text/plain",
	".md": "text/markdown",
	".csv": "text/csv",
};
function matchesInput(path: string, bytes: Uint8Array) {
	const fd = openSync(
		path,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		return readFileSync(fd).equals(Buffer.from(bytes));
	} finally {
		closeSync(fd);
	}
}
function parts(name: string) {
	const path = name.split("/");
	if (
		path.length > 32 ||
		path.some((p) => !p || p === "." || p === ".." || /[\\:\0]/u.test(p))
	)
		throw new Error("Unsafe run file name");
	return path;
}
type OutputStamp = Pick<
	import("node:fs").Stats,
	"size" | "ctimeMs" | "mtimeMs"
>;
export function assertStableRunOutput(
	before: OutputStamp,
	current: OutputStamp,
) {
	if (
		current.size !== before.size ||
		current.ctimeMs !== before.ctimeMs ||
		current.mtimeMs !== before.mtimeMs
	)
		throw new Error("Run output changed");
}

function outputs(root: string) {
	const files: { name: string; mime: string; bytes: Uint8Array }[] = [];
	let remaining = maxBytes;
	let entries = 0;
	function visit(dir: string, prefix: string) {
		const handle = opendirSync(dir);
		const names: string[] = [];
		try {
			for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
				if (++entries > 1024) throw new Error("Too many run output entries");
				names.push(entry.name);
			}
		} finally {
			handle.closeSync();
		}
		for (const leaf of names.sort()) {
			const name = prefix + leaf;
			parts(name);
			const path = join(dir, leaf);
			const stat = lstatSync(path);
			if (stat.isDirectory()) {
				visit(path, name + "/");
				continue;
			}
			if (
				!stat.isFile() ||
				stat.nlink !== 1 ||
				files.length >= maxFiles ||
				stat.size > remaining
			)
				throw new Error("Unsafe or oversized run output");
			const fd = openSync(
				path,
				constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
			);
			try {
				const check = fstatSync(fd);
				if (
					check.ino !== stat.ino ||
					check.dev !== stat.dev ||
					check.nlink !== 1 ||
					!check.isFile()
				)
					throw new Error("Run output replaced");
				assertStableRunOutput(stat, check);
				const bytes = Buffer.alloc(stat.size);
				let offset = 0;
				while (offset < bytes.length) {
					const count = readSync(
						fd,
						bytes,
						offset,
						bytes.length - offset,
						null,
					);
					if (!count) throw new Error("Run output truncated");
					offset += count;
				}
				assertStableRunOutput(stat, fstatSync(fd));
				remaining -= bytes.length;
				files.push({
					name,
					mime: mime[extname(name).toLowerCase()] ?? "application/octet-stream",
					bytes,
				});
			} finally {
				closeSync(fd);
			}
		}
	}
	visit(root, "");
	return files;
}

export function reconcileQueuedNodeArtifacts(
	db: SessionDbHandle,
	flowRunId: string,
	at: string | undefined,
	scratchManager?: ScratchDirectoryManager,
) {
	return reconcileCompletedAINodeQueues(
		db,
		flowRunId,
		at,
		(nodeRunId, graph, node) => {
			const key = nodeRunScratchScopeKey(nodeRunId);
			const incoming = readIncomingResults(
				db,
				flowRunId,
				graph,
				node,
				readDurableNodeAdmissionCutoff(db, nodeRunId),
			);
			const inputs = incomingArtifactIds(
				db,
				incoming.map((i) => i.nodeResultId),
			);
			const run = scratchManager?.lookupScope(key)?.runDir;
			return {
				unbind: bindNodeArtifacts(db, nodeRunId, {
					inputs,
					outputs:
						run && scratchManager
							? () => sealOutputs(scratchManager, key, run)
							: undefined,
				}),
				afterCommit: () => scratchManager?.endScope(key),
			};
		},
	);
}

function sealOutputs(
	manager: ScratchDirectoryManager,
	key: string,
	run: string,
) {
	if (
		!manager.verifyActiveScope(key) ||
		manager.ensureScope(key).runDir !== run
	)
		throw new Error("Run output scope changed");
	return outputs(join(run, "out"));
}

export function prepareNodeArtifacts(input: NodeExecutionInput) {
	const {
		deps: { db, scratchManager },
		nodeRunId,
	} = input;
	const inputs = incomingArtifactIds(
		db,
		input.incoming.map((i) => i.nodeResultId),
	);
	const key = nodeRunScratchScopeKey(nodeRunId);
	const run = scratchManager?.ensureScope(key).runDir;
	if (!run || !scratchManager)
		return bindNodeArtifacts(db, nodeRunId, { inputs });
	scratchManager.unprotectInbox(key);
	const inbox = join(run, "in");
	if (inputs.length > maxFiles) throw new Error("Too many incoming artifacts");
	let remaining = maxBytes;
	const used = new Set<string>();
	const directories = new Set<string>();
	for (const id of inputs) {
		const { metadata: record, bytes } = readNodeInputArtifactSync(
			db,
			id,
			remaining,
		);
		remaining -= bytes.byteLength;
		const name = record.artifact_kind.startsWith("run.output/")
			? record.artifact_kind.slice(11)
			: id + (Object.keys(mime).find((k) => mime[k] === record.mime) ?? ".bin");
		const segments = parts(name);
		let target = segments.join("/");
		for (
			let i = 1;
			[...used].some(
				(p) =>
					p === target.toLowerCase() ||
					p.startsWith(target.toLowerCase() + "/") ||
					target.toLowerCase().startsWith(p + "/"),
			);
			i++
		) {
			const dirSegments = segments.slice(0, -1);
			const leaf = segments[segments.length - 1]!;
			target =
				dirSegments.length > 0
					? `${dirSegments.join("/")}/${i}-${leaf}`
					: `${i}-${leaf}`;
		}
		used.add(target.toLowerCase());
		const path = join(inbox, target);
		let parent = inbox;
		for (const segment of parts(target).slice(0, -1)) {
			parent = join(parent, segment);
			directories.add(parent);
			try {
				mkdirSync(parent, { mode: 0o700 });
			} catch (e) {
				if (
					(e as NodeJS.ErrnoException).code !== "EEXIST" ||
					!lstatSync(parent).isDirectory()
				)
					throw e;
			}
		}
		try {
			writeFileSync(path, bytes, { flag: "wx", mode: 0o400 });
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
			const stat = lstatSync(path);
			if (
				!stat.isFile() ||
				stat.nlink !== 1 ||
				stat.size !== bytes.length ||
				!matchesInput(path, bytes)
			)
				throw new Error("Run input replaced");
		}
	}
	scratchManager.protectInbox(key, [...directories]);
	return bindNodeArtifacts(db, nodeRunId, {
		inputs,
		outputs: () => sealOutputs(scratchManager, key, run),
	});
}
