import { resolveNimblingsHome } from "../../config";
import { lstat, readlink } from "node:fs/promises";
import { parse, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { isSupportedFilePathPattern, type PathPatternPolicy } from "../../core";

/**
 * File path rules of an ability policy (files.read / write / delete). A relative pattern is read from the default
 * working directory: `docs/**` is everything under <defaultCwd>/docs. The same rules decide which file tools Captain
 * lists and whether a call may touch a path, whoever makes the call.
 */
export type FilePolicyBase = Readonly<{ defaultCwd: string }>;

export function fileActionPolicyAdmitsAnyTarget(
	policy: PathPatternPolicy | undefined,
	fileSystem: FilePolicyBase,
): boolean {
	const normalized = normalizeFileActionPolicy(policy, fileSystem);
	if (!normalized.valid) return false;
	if (normalized.allowAll) {
		return !normalized.denyBranches.some(
			fileConstraintCoversAbsoluteDomain,
		);
	}
	if (normalized.allowBranches.length === 0) return false;
	return normalized.allowBranches.some(
		(allowed) =>
			!normalized.denyBranches.some((denied) =>
				fileConstraintContains(denied, allowed),
			),
	);
}

type FilePolicyConstraint = Readonly<{
	exact?: string;
	prefix?: string;
	suffix?: string;
	globallyAbsolute?: true;
}>;

type NormalizedFileActionPolicy =
	| Readonly<{ valid: false }>
	| Readonly<{
			valid: true;
			allowAll: boolean;
			allowBranches: readonly FilePolicyConstraint[];
			denyBranches: readonly FilePolicyConstraint[];
	  }>;

function normalizeFileActionPolicy(
	policy: PathPatternPolicy | undefined,
	fileSystem: FilePolicyBase,
): NormalizedFileActionPolicy {
	if (!policy) {
		return {
			valid: true,
			allowAll: true,
			allowBranches: [],
			denyBranches: [],
		};
	}
	const finiteAllow =
		policy.allow === undefined || policy.allow === "*" ? [] : policy.allow;
	const allowAll = policy.allow === undefined || policy.allow === "*";
	const allowBranches = normalizeFilePolicyPatterns(
		finiteAllow,
		fileSystem,
	);
	const denyBranches = normalizeFilePolicyPatterns(
		policy.deny ?? [],
		fileSystem,
	);
	if (!allowBranches || !denyBranches) return { valid: false };
	return {
		valid: true,
		allowAll,
		allowBranches,
		denyBranches,
	};
}

function normalizeFilePolicyPatterns(
	patterns: readonly string[],
	fileSystem: FilePolicyBase,
): readonly FilePolicyConstraint[] | undefined {
	const branches: FilePolicyConstraint[] = [];
	for (const pattern of patterns) {
		const normalized = normalizeFilePolicyPattern(pattern, fileSystem);
		if (!normalized) return undefined;
		branches.push(...normalized);
	}
	return branches;
}

function normalizeFilePolicyPattern(
	pattern: string,
	fileSystem: FilePolicyBase,
): readonly FilePolicyConstraint[] | undefined {
	if (!isSupportedFilePathPattern(pattern)) return undefined;
	if (pattern === "*") return [{ globallyAbsolute: true }];
	const normalized = pattern.endsWith("/**") ? pattern.slice(0, -1) : pattern;
	const absolute = isAbsolute(pattern);
	const branches: FilePolicyConstraint[] = [];
	if (normalized.endsWith("*")) {
		const prefix = normalized.slice(0, -1);
		branches.push({
			prefix: absolute
				? prefix
				: resolveRelativePolicyPrefix(fileSystem.defaultCwd, prefix),
		});
	}
	if (normalized.startsWith("*")) {
		const suffix = normalized.slice(1);
		branches.push(
			absolute
				? { suffix }
				: {
						prefix: defaultDescendantPrefix(fileSystem.defaultCwd),
						suffix,
					},
		);
	}
	return branches.length > 0
		? branches
		: [
				{
					exact: absolute
						? normalized
						: resolve(fileSystem.defaultCwd, normalized),
				},
			];
}

function resolveRelativePolicyPrefix(
	defaultCwd: string,
	prefix: string,
): string {
	const preserveTrailingSeparator =
		prefix.endsWith("/") || prefix.endsWith("\\");
	const absolute = resolve(defaultCwd, prefix);
	return preserveTrailingSeparator && !absolute.endsWith(sep)
		? `${absolute}${sep}`
		: absolute;
}

function defaultDescendantPrefix(defaultCwd: string): string {
	const absolute = resolve(defaultCwd);
	return absolute.endsWith(sep) ? absolute : `${absolute}${sep}`;
}

function fileConstraintMatches(
	constraint: FilePolicyConstraint,
	absolutePath: string,
): boolean {
	if (constraint.globallyAbsolute) return isAbsolute(absolutePath);
	if (constraint.exact !== undefined) return constraint.exact === absolutePath;
	return (
		(constraint.prefix === undefined ||
			absolutePath.startsWith(constraint.prefix)) &&
		(constraint.suffix === undefined ||
			absolutePath.endsWith(constraint.suffix))
	);
}

function fileConstraintContains(
	base: FilePolicyConstraint,
	requested: FilePolicyConstraint,
): boolean {
	if (base.globallyAbsolute) return true;
	if (requested.exact !== undefined) {
		return fileConstraintMatches(base, requested.exact);
	}
	if (base.exact !== undefined) return false;
	if (
		base.prefix !== undefined &&
		(requested.prefix === undefined ||
			!requested.prefix.startsWith(base.prefix))
	) {
		return false;
	}
	if (
		base.suffix !== undefined &&
		(requested.suffix === undefined || !requested.suffix.endsWith(base.suffix))
	) {
		return false;
	}
	return true;
}

function fileConstraintCoversAbsoluteDomain(
	constraint: FilePolicyConstraint,
): boolean {
	return (
		constraint.globallyAbsolute === true ||
		(constraint.prefix === sep && constraint.suffix === undefined)
	);
}

/**
 * Whether every path the requested pattern can match is matched by the base pattern, read from one shared default
 * working directory (both relative patterns resolve against the same one, whatever it is). A relative pattern and an
 * absolute one are only compared where that answer does not depend on the directory, so `gallery/**` contains
 * `gallery/index.html` and `*` contains everything, while `/srv/**` never contains a relative pattern.
 */
export function filePathPatternContains(base: string, requested: string): boolean {
	const fileSystem = { defaultCwd: `${sep}__policy_default_cwd__` };
	const baseBranches = normalizeFilePolicyPattern(base, fileSystem);
	const requestedBranches = normalizeFilePolicyPattern(requested, fileSystem);
	if (!baseBranches || !requestedBranches) return false;
	const relativeOnly = !isAbsolute(requested) && isAbsolute(base) && base !== "*";
	if (relativeOnly && !baseBranches.some(fileConstraintCoversAbsoluteDomain)) return false;
	return requestedBranches.every((branch) =>
		baseBranches.some((candidate) => fileConstraintContains(candidate, branch)),
	);
}

/** The exact deny patterns matching the lexical target, in the same coordinates as admission. */
export function fileActionPolicyDeniedPatterns(policy: PathPatternPolicy | undefined, absolutePath: string, fileSystem: FilePolicyBase): readonly string[] {
	return policy?.deny?.filter(pattern => normalizeFilePolicyPattern(pattern, fileSystem)?.some(branch => fileConstraintMatches(branch, absolutePath))) ?? [];
}

export function fileActionPolicyAllowsPath(
	policy: PathPatternPolicy | undefined,
	absolutePath: string,
	fileSystem: FilePolicyBase,
): boolean {
	const normalized = normalizeFileActionPolicy(policy, fileSystem);
	if (!normalized.valid) return false;
	if (
		normalized.denyBranches.some((branch) =>
			fileConstraintMatches(branch, absolutePath),
		)
	) {
		return false;
	}
	if (normalized.allowAll) return true;
	return normalized.allowBranches.some((branch) =>
		fileConstraintMatches(branch, absolutePath),
	);
}


/**
 * Whether a call may touch this path: both the path as written and the file it reaches through symbolic links must be
 * allowed, the second read against the real default working directory (so docs/link -> ../secrets is refused when
 * only docs/** may be used).
 */
export async function fileActionPolicyAllowsRealPath(
	policy: PathPatternPolicy | undefined,
	absolutePath: string,
	fileSystem: FilePolicyBase,
): Promise<boolean> {
	if (!fileActionPolicyAllowsPath(policy, absolutePath, fileSystem))
		return false;
	const [real, realCwd] = await Promise.all([
		realTarget(absolutePath),
		realTarget(resolve(fileSystem.defaultCwd)),
	]);
	return fileActionPolicyAllowsPath(policy, real, { defaultCwd: realCwd });
}

/**
 * Whether every file under this directory may be read, so a search there reads nothing it may not: no deny branch
 * reaches into it, and an allow branch (all, or a folder prefix) covers it whole.
 */
export async function fileActionPolicyCoversDirectory(
	policy: PathPatternPolicy | undefined,
	absoluteDirectory: string,
	fileSystem: FilePolicyBase,
): Promise<boolean> {
	const covers = (directory: string, base: FilePolicyBase) => {
		const normalized = normalizeFileActionPolicy(policy, base);
		if (!normalized.valid) return false;
		const inside = directory.endsWith(sep) ? directory : `${directory}${sep}`;
		// A deny branch reaches the directory when some file under it can match: an exact file inside it, or a prefix
		// (with or without a suffix) that overlaps it.
		const reaches = (branch: FilePolicyConstraint) =>
			branch.globallyAbsolute === true ||
			(branch.exact !== undefined && branch.exact.startsWith(inside)) ||
			(branch.exact === undefined && (branch.prefix === undefined || branch.prefix.startsWith(inside) || inside.startsWith(branch.prefix)));
		if (normalized.denyBranches.some(reaches)) return false;
		if (normalized.allowAll) return true;
		return normalized.allowBranches.some((branch) =>
			branch.globallyAbsolute === true || (branch.suffix === undefined && branch.prefix !== undefined && inside.startsWith(branch.prefix)));
	};
	if (!covers(absoluteDirectory, fileSystem)) return false;
	const [real, realCwd] = await Promise.all([
		realTarget(absoluteDirectory),
		realTarget(resolve(fileSystem.defaultCwd)),
	]);
	return covers(real, { defaultCwd: realCwd });
}

/**
 * The path the file system reaches, walked one name at a time as the OS does: a symbolic link is replaced by its
 * target text before any ".." after it is applied, and a link whose target does not exist yet is still followed,
 * since writing through it creates the target. Names past the first missing one are taken as written.
 */
export async function realTarget(
	path: string,
	stopAtControl = false,
): Promise<string> {
	const queue = path
		.slice(parse(path).root.length)
		.split(sep)
		.filter((part) => part !== "");
	let current = parse(path).root;
	let hops = 0;
	let missing = false;
	while (queue.length) {
		const part = queue.shift()!;
		if (part === ".") continue;
		if (part === "..") {
			current = dirname(current);
			continue;
		}
		const candidate = join(current, part);
		if (stopAtControl && hasControlSegment(part)) return candidate;
		if (!missing) {
			try {
				const info = await lstat(candidate);
				if (info.isSymbolicLink()) {
					if (++hops > 40) throw new Error("Too many symbolic links.");
					const target = await readlink(candidate);
					if (isAbsolute(target)) current = parse(target).root;
					queue.unshift(...target.slice(parse(target).root.length).split(sep).filter((piece) => piece !== ""));
					continue;
				}
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				missing = true;
			}
		}
		current = candidate;
	}
	return current;
}

export function hasControlSegment(path: string): boolean {
	return /(?:^|[\\/])\.nimblings(?:[\\/]|$)/i.test(path);
}

export async function targetsControlDirectory(path: string): Promise<boolean> {
	if (hasControlSegment(path)) return true;
	try {
		return hasControlSegment(await realTarget(path, true));
	} catch {
		return true;
	}
}

export async function targetsRuntimeStorage(path: string): Promise<boolean> {
	const home = resolveNimblingsHome();
	const sensitive = (target: string, root: string) =>
		["workspaces", "locks", "credentials.json", "attachment-sweep-status.json"].some(name => {
			const blocked = join(root, name).toLowerCase();
			return target.toLowerCase() === blocked || target.toLowerCase().startsWith(blocked + sep);
		});
	if (sensitive(path, home)) return true;
	try {
		const [actual, root] = await Promise.all([realTarget(path), realTarget(home)]);
		return sensitive(actual, root);
	} catch { return true; }
}
