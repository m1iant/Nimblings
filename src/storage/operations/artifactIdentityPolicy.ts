import { ensureWorkspaceStoragePaths, lookupWorkspaceStoragePaths } from "../../config";
import { isAbsolute, join, relative, resolve } from "node:path";

export const ARTIFACT_ID_MAX_LENGTH = 256;

const normalizedArtifactIdPattern =
	/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u;

export function isNormalizedArtifactId(artifactId: string): boolean {
	return normalizedArtifactIdPattern.test(artifactId);
}

export function assertNormalizedArtifactId(artifactId: string): void {
	if (!isNormalizedArtifactId(artifactId)) {
		throw new Error(
			`Artifact id must match the normalized ${ARTIFACT_ID_MAX_LENGTH}-character identity policy.`,
		);
	}
}

export function resolveNormalizedArtifactStoragePath(
	projectRoot: string,
	sessionId: string,
	artifactId: string,
): string {
	assertNormalizedArtifactId(artifactId);
	return artifactPath(ensureWorkspaceStoragePaths(projectRoot).sessionArtifactsDir(sessionId), artifactId);
}

export function lookupNormalizedArtifactStoragePath(
	projectRoot: string,
	sessionId: string,
	artifactId: string,
): string | undefined {
	assertNormalizedArtifactId(artifactId);
	const paths = lookupWorkspaceStoragePaths(projectRoot);
	return paths && artifactPath(paths.sessionArtifactsDir(sessionId), artifactId);
}

export function artifactPath(artifactRoot: string, artifactId: string): string {
	const shard = artifactId.replace(/^artifact_/, "").slice(0, 2) || "00";
	const candidate = resolve(
		join(artifactRoot, shard, `${artifactId}.artifact`),
	);
	const descendant = relative(artifactRoot, candidate);
	if (!descendant || descendant.startsWith("..") || isAbsolute(descendant)) {
		throw new Error("Artifact storage coordinate escaped its normalized root.");
	}
	return candidate;
}
