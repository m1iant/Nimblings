import { lstatSync, readFileSync } from "node:fs";
import { writeAtomicJsonSidecar } from "./atomicJsonSidecar";
import { isNormalizedArtifactId } from "../operations/artifactIdentityPolicy";

function readIds(path: string): Set<string> {
	const stat = lstatSync(path, { throwIfNoEntry: false });
	if (!stat) return new Set();
	if (!stat.isFile() || stat.nlink !== 1) throw new Error("Unsafe deletion record.");
	const { version, artifact_ids: ids } = JSON.parse(readFileSync(path, "utf8"));
	if (version !== 1 || !Array.isArray(ids) || !ids.every(id => typeof id === "string" && isNormalizedArtifactId(id)))
		throw new Error("Invalid deletion record.");
	return new Set(ids);
}

export function artifactUnavailableReason(dbPath: string, id: string): "deleted" | "missing" {
	try { return readIds(dbPath + ".deleted-artifacts.json").has(id) ? "deleted" : "missing"; }
	catch { return "missing"; }
}

// Publish under the Session lock before unlinking. Live files take precedence.
export function recordArtifactDeletions(dbPath: string, targets: string[]) {
	const path = dbPath + ".deleted-artifacts.json";
	const ids = readIds(path);
	const count = ids.size;
	for (const id of targets) ids.add(id);
	if (ids.size !== count) writeAtomicJsonSidecar(path, { version: 1, artifact_ids: [...ids] });
}
