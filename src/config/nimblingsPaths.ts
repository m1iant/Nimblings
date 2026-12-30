import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
	assertValidWorkspaceId,
	ensureWorkspaceId,
	lookupWorkspaceId,
	workspaceIndexFilePath,
} from "./workspaceIndex";

export type NimblingsHomeOptions = {
	nimblingsHome?: string;
	userHome?: string;
	env?: NodeJS.ProcessEnv;
};

export type GlobalNimblingsPaths = {
	home: string;
	configFile: string;
	credentialsFile: string;
	skillsDir: string;
	workspacesDir: string;
	workspaceIndexFile: string;
};

export type ProjectControlPaths = {
	projectRoot: string;
	controlDir: string;
	gitignoreFile: string;
	projectConfigFile: string;
	projectLocalConfigFile: string;
	graphTemplatesDir: string;
	graphTemplatesLocalDir: string;
	teammatesDir: string;
	teammatesLocalDir: string;
	skillsDir: string;
	skillsLocalDir: string;
};

export type WorkspaceStoragePaths = {
	workspaceId: string;
	workspaceDir: string;
	sessionsDir: string;
	artifactsDir: string;
	inputUploadsDir: string;
	playwrightFile: string;
	sessionArtifactsDir: (sessionId: string) => string;
};

const SESSION_ID_SEGMENT_PATTERN = /^[a-z0-9][a-z0-9_.-]*$/u;

/**
 * Resolves the user-level Nimblings home directory on each call (never cached
 * at module load). Explicit options override NIMBLINGS_HOME, which overrides
 * ~/.nimblings.
 */
export function resolveNimblingsHome(options: NimblingsHomeOptions = {}): string {
	const explicitHome = options.nimblingsHome?.trim();
	if (explicitHome) return resolve(explicitHome);
	const explicitUserHome = options.userHome?.trim();
	if (explicitUserHome) return resolve(explicitUserHome, ".nimblings");
	const env = options.env ?? process.env;
	const envHome = env.NIMBLINGS_HOME?.trim();
	if (envHome) return resolve(envHome);
	return resolve(homedir(), ".nimblings");
}

/** Pure path computation for user-level files under ~/.nimblings/. */
export function resolveGlobalNimblingsPaths(
	options: NimblingsHomeOptions = {},
): GlobalNimblingsPaths {
	const home = resolveNimblingsHome(options);
	return {
		home,
		configFile: join(home, "config.json"),
		credentialsFile: join(home, "credentials.json"),
		skillsDir: join(home, "skills"),
		workspacesDir: join(home, "workspaces"),
		workspaceIndexFile: workspaceIndexFilePath(home),
	};
}

/** Pure path computation for project-scoped control files under <project>/.nimblings/. */
export function resolveProjectControlPaths(
	projectRoot: string,
): ProjectControlPaths {
	const root = resolve(projectRoot);
	const controlDir = join(root, ".nimblings");
	return {
		projectRoot: root,
		controlDir,
		gitignoreFile: join(controlDir, ".gitignore"),
		projectConfigFile: join(controlDir, "project.json"),
		projectLocalConfigFile: join(controlDir, "project.local.json"),
		graphTemplatesDir: join(controlDir, "graphTemplates"),
		graphTemplatesLocalDir: join(controlDir, "graphTemplates.local"),
		teammatesDir: join(controlDir, "teammates"),
		teammatesLocalDir: join(controlDir, "teammates.local"),
		skillsDir: join(controlDir, "skills"),
		skillsLocalDir: join(controlDir, "skills.local"),
	};
}

/** Pure path computation for a known workspace_id under ~/.nimblings/workspaces/<id>/. */
export function resolveWorkspaceStoragePathsForId(
	workspaceId: string,
	options: NimblingsHomeOptions = {},
): WorkspaceStoragePaths {
	assertValidWorkspaceId(workspaceId);
	const globalPaths = resolveGlobalNimblingsPaths(options);
	const workspaceDir = assertContained(
		globalPaths.workspacesDir,
		join(globalPaths.workspacesDir, workspaceId),
		"Workspace storage directory escaped workspaces root.",
	);
	const artifactsDir = join(workspaceDir, "artifacts");
	return {
		workspaceId,
		workspaceDir,
		sessionsDir: join(workspaceDir, "sessions"),
		artifactsDir,
		inputUploadsDir: join(workspaceDir, "input-uploads"),
		playwrightFile: join(workspaceDir, "playwright.json"),
		sessionArtifactsDir(sessionId: string): string {
			if (!SESSION_ID_SEGMENT_PATTERN.test(sessionId)) {
				throw new Error(
					`Session ID ${JSON.stringify(sessionId)} is invalid for artifact storage path.`,
				);
			}
			return assertContained(
				artifactsDir,
				join(artifactsDir, sessionId),
				"Session artifact directory escaped workspace artifacts root.",
			);
		},
	};
}

/** Read-only workspace storage lookup; creates no files or directories. */
export function lookupWorkspaceStoragePaths(
	projectRoot: string,
	options: NimblingsHomeOptions = {},
): WorkspaceStoragePaths | undefined {
	const nimblingsHome = resolveNimblingsHome(options);
	const workspaceId = lookupWorkspaceId({ projectRoot, nimblingsHome });
	if (!workspaceId) return undefined;
	return resolveWorkspaceStoragePathsForId(workspaceId, { nimblingsHome });
}

/**
 * Ensures projectRoot has a registered workspace_id in workspaces/index.json
 * and returns its user-level runtime storage paths without eagerly creating
 * unused subdirectories.
 */
export function ensureWorkspaceStoragePaths(
	projectRoot: string,
	options: NimblingsHomeOptions = {},
): WorkspaceStoragePaths {
	const nimblingsHome = resolveNimblingsHome(options);
	const workspaceId = ensureWorkspaceId({ projectRoot, nimblingsHome });
	return resolveWorkspaceStoragePathsForId(workspaceId, { nimblingsHome });
}

function assertContained(root: string, candidate: string, message: string): string {
	const resolvedRoot = resolve(root);
	const resolvedCandidate = resolve(candidate);
	const rel = relative(resolvedRoot, resolvedCandidate);
	if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
		throw new Error(message);
	}
	return resolvedCandidate;
}
