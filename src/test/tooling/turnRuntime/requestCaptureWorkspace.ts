import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

const marker = ".turn-request-workspace.json";
const ordinals = new Map<string, number>();

/** The runner resets only its own directory, after the previous worker and fixture writers have exited. */
export function resetCaptureWorkspace(directory: string, scene: string): void {
	if (!isAbsolute(directory)) throw new Error("Capture workspace must be absolute");
	const root = resolve(directory), ownership = JSON.stringify({ format: 1, workspace: root, scene });
	if (existsSync(root)) {
		if (!lstatSync(root).isDirectory() || lstatSync(root).isSymbolicLink()) throw new Error(`Not a capture directory: ${root}`);
		if (readdirSync(root).length && (!existsSync(join(root, marker)) || readFileSync(join(root, marker), "utf8") !== ownership)) {
			throw new Error(`Refusing to clear an unowned capture workspace: ${root}`);
		}
		rmSync(root, { recursive: true });
	}
	mkdirSync(root, { recursive: true });
	writeFileSync(join(root, marker), ownership);
	for (const key of ordinals.keys()) if (key.startsWith(root + "\0")) ordinals.delete(key);
}

/** Opt-in fixture allocation; neither capture-only observers nor ordinary tests change their mkdtemp behavior. */
export function requestCaptureDirectory(kind: "session" | "restart"): string | undefined {
	const encoded = process.env.NIMBLINGS_TURN_REQUEST_CAPTURE;
	if (!encoded) return undefined;
	const config = JSON.parse(encoded) as { workspace_root?: string };
	if (config.workspace_root === undefined) return undefined;
	if (!isAbsolute(config.workspace_root)) throw new Error("Capture workspace must be absolute");
	const root = resolve(config.workspace_root), key = `${root}\0${kind}`, ordinal = (ordinals.get(key) ?? 0) + 1;
	const directory = join(root, `${kind}-${ordinal}`);
	// Existing state is an error: only the runner owns resetting a whole run.
	mkdirSync(directory);
	ordinals.set(key, ordinal);
	return directory;
}
