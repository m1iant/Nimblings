import { createHash, randomUUID } from "node:crypto";
import { ensureNimblingsGitignore } from "./nimblingsGitignore";
import { lstat, mkdir, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import { sortedJson } from "../core";
import {
	teammateIconMeaning,
	teammateIconMeaningError,
	displayedTeammateIcon,
	pickTeammateIcon,
} from "../teammateIcons";
import {
	type TeammateDefaultAbilityRequest,
	type TeammateDefinition,
	type TeammateDefinitionDraft,
	teammateNameKey,
	buildTeammateDefinition,
} from "./teammateDefinition";
import {
	definitionToDraft,
	formatTeammateDefinitionFile,
	parseTeammateDefinitionFile,
} from "./teammateDefinitionFile";
import type { ConfigDiagnostic } from "./configDiagnostic";
import { validateTeammateDefaultAbilityRequestForWrite } from "./teammateAbilityRequest";

export type TeammateRegistrySnapshot = {
	projectRoot: string;
	teammateRoot: string;
	teammates: TeammateDefinition[];
	byId: Map<string, TeammateDefinition>;
	diagnostics: ConfigDiagnostic[];
	snapshotHash: string;
	loadedAt: string;
};

export type TeammateMutationOperation =
	| "create"
	| "update"
	| "delete"
	| "refresh";

export type TeammateMutationContext = {
	projectRoot: string;
	sessionId?: string;
	clientCommandId?: string;
	requestedBy?: {
		actorId: string;
		conversationId?: string;
		turnId?: string;
	};
};

export type TeammateCreateInput = Omit<TeammateDefinitionDraft, "id"> & {
	id?: string;
	projectRoot: string;
	/** Without ui.icon the registry picks an avatar of this meaning that no other Teammate shows. */
	iconMeaning?: string;
};

export type TeammateUpdateInput = {
	projectRoot: string;
	id: string;
	patch: Partial<
		Omit<TeammateDefinitionDraft, "id" | "sourcePath" | "projectRoot" | "maxTurns" | "defaultAbilityRequest">
	> & {
		/** Omitted preserves the authored limit; null restores inheritance. */
		maxTurns?: number | null;
		/** Omitted preserves the authored request; null removes it (the Teammate inherits every ability). */
		defaultAbilityRequest?: TeammateDefaultAbilityRequest | null;
		/** Changes only ui.color ("" removes it) and keeps the avatar; ui replaces the whole object. */
		uiColor?: string;
		/** Keeps the current avatar when it has this meaning and no other Teammate shows it; otherwise picks one. */
		iconMeaning?: string;
	};
};

export type TeammateDeleteInput = {
	projectRoot: string;
	id: string;
};

export type TeammateRefreshInput = {
	projectRoot: string;
	mode: "read_only_diagnostics" | "mutating";
};

export type ResolveTeammateRefsInput = {
	projectRoot: string;
	refs: readonly { teammateId: string }[];
};

export type ResolvedTeammateRef = {
	teammateId: string;
	definitionHash: string;
	displayName?: string;
	description?: string;
};

export type ResolveTeammateRefsResult =
	| { ok: true; refs: ResolvedTeammateRef[]; diagnostics: ConfigDiagnostic[] }
	| { ok: false; diagnostics: ConfigDiagnostic[] };

export type TeammateRegistry = {
	load(projectRoot: string): Promise<TeammateRegistrySnapshot>;
	refresh(
		input: TeammateRefreshInput,
		ctx: TeammateMutationContext,
	): Promise<TeammateRegistrySnapshot>;
	list(projectRoot: string): Promise<TeammateDefinition[]>;
	get(projectRoot: string, id: string): Promise<TeammateDefinition | null>;
	create(
		input: TeammateCreateInput,
		ctx: TeammateMutationContext,
	): Promise<TeammateDefinition>;
	update(
		input: TeammateUpdateInput,
		ctx: TeammateMutationContext,
	): Promise<TeammateDefinition>;
	delete(
		input: TeammateDeleteInput,
		ctx: TeammateMutationContext,
	): Promise<void>;
	resolveRefs(
		input: ResolveTeammateRefsInput,
	): Promise<ResolveTeammateRefsResult>;
};

// Registry instances from different Sessions share a project configuration root.
const teammateMutations = new Map<string, Promise<void>>();

export type CreateTeammateRegistryInput = {
	teammateRoot?: (projectRoot: string) => string;
	now?: () => string;
};

export function createTeammateRegistry(
	input: CreateTeammateRegistryInput = {},
): TeammateRegistry {
	return new FileBackedTeammateRegistry(input);
}

class FileBackedTeammateRegistry implements TeammateRegistry {
	constructor(private readonly input: CreateTeammateRegistryInput) {}

	async load(projectRoot: string): Promise<TeammateRegistrySnapshot> {
		const root = this.teammateRoot(projectRoot);
		const diagnostics: ConfigDiagnostic[] = [];
		const byId = await this.loadLayer(projectRoot, root, diagnostics);
		if (!this.input.teammateRoot) {
			const local = await this.loadLayer(projectRoot, `${root}.local`, diagnostics);
			for (const [id, definition] of local) byId.set(id, definition);
		}
		const activeTeammates = [...byId.values()].sort((left, right) =>
			left.id.localeCompare(right.id),
		);
		const byName = new Map<string, TeammateDefinition>();
		for (const teammate of activeTeammates) {
			const key = teammateNameKey(teammate.name);
			const existing = byName.get(key);
			if (existing) {
				diagnostics.push({
					code: "teammate.name.duplicate",
					message: `Teammate name "${teammate.name}" is also used by ${existing.id}. Rename one of these Teammates.`,
					path: teammate.sourcePath,
					teammate_id: teammate.id,
				});
			} else byName.set(key, teammate);
		}
		return {
			projectRoot: resolve(projectRoot),
			teammateRoot: root,
			teammates: activeTeammates,
			byId,
			diagnostics,
			snapshotHash: snapshotHash(activeTeammates, diagnostics),
			loadedAt: this.input.now?.() ?? new Date().toISOString(),
		};
	}

	private async loadLayer(projectRoot: string, root: string, diagnostics: ConfigDiagnostic[]) {
		const teammates: TeammateDefinition[] = [];
		let entries: string[];
		try {
			if (!(await lstat(root)).isDirectory()) throw new Error("Unsafe teammate directory.");
			entries = (await readdir(root, { withFileTypes: true }))
				.filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
				.map((entry) => entry.name)
				.sort((left, right) => left.localeCompare(right));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			return new Map<string, TeammateDefinition>();
		}

		for (const entry of entries) {
			const filePath = join(root, entry);
			const parsed = parseTeammateDefinitionFile({
				projectRoot,
				filePath,
				text: await readFile(filePath, "utf8"),
			});
			diagnostics.push(...parsed.diagnostics);
			if (parsed.ok) teammates.push(parsed.definition);
		}

		const byId = new Map<string, TeammateDefinition>();
		for (const teammate of teammates) {
			if (byId.has(teammate.id)) {
				diagnostics.push({
					code: "teammate.id.duplicate",
					message: `Duplicate Teammate id: ${teammate.id}`,
					path: teammate.sourcePath,
					teammate_id: teammate.id,
				});
				continue;
			}
			byId.set(teammate.id, teammate);
		}
		return byId;
	}

	async list(projectRoot: string): Promise<TeammateDefinition[]> {
		return (await this.load(projectRoot)).teammates;
	}

	async get(
		projectRoot: string,
		id: string,
	): Promise<TeammateDefinition | null> {
		return (await this.load(projectRoot)).byId.get(id) ?? null;
	}

	async create(
		input: TeammateCreateInput,
		ctx: TeammateMutationContext,
	): Promise<TeammateDefinition> {
		return serializeTeammateMutation(this.teammateRoot(input.projectRoot), () =>
			this.createUnlocked(input, ctx),
		);
	}

	private async createUnlocked(
		input: TeammateCreateInput,
		ctx: TeammateMutationContext,
	): Promise<TeammateDefinition> {
		const id = input.id?.trim() ?? generatedTeammateId(input.projectRoot, ctx);
		const filePath = this.teammatePath(input.projectRoot, id);
		const { iconMeaning, ...draft } = input;
		assertIconMeaning(iconMeaning);
		// Picked inside the serialized mutation, so a create that runs next sees this avatar as shown.
		const before = await this.load(input.projectRoot);
		// A retried request (lost response) keeps the avatar its first attempt saved, even if
		// Teammates created since then changed which avatars are free.
		const retried = input.id === undefined && ctx.clientCommandId ? before.byId.get(id)?.ui?.icon : undefined;
		const validated = buildTeammateDefinition({
			...draft,
			id,
			sourcePath: filePath,
			ui: {
				...draft.ui,
				icon: draft.ui?.icon || retried || pickTeammateIcon({ teammateId: id, meaning: iconMeaning, used: shownIcons(before, id) }),
			},
		});
		if (!validated.ok)
			throw registryErrorFromDiagnostics(validated.diagnostics);
		const existing = before.byId.get(validated.definition.id);
		if (existing) {
			// An omitted ID is derived from the original request scope. A lost
			// response can be retried after a restart without creating a second file.
			if (input.id === undefined && ctx.clientCommandId) {
				if (existing.definitionHash === validated.definition.definitionHash)
					return existing;
				throw registryError("teammate.create_request_conflict", existing.id);
			}
			throw registryError("teammate.id.duplicate", existing.id);
		}
		assertWritableTeammateAbilityRequest(validated.definition);
		assertUniqueTeammateName(before, validated.definition);
		await this.writeTeammateFile(
			filePath,
			formatTeammateDefinitionFile({ definition: validated.definition }),
			true,
		);
		return validated.definition;
	}

	async update(
		input: TeammateUpdateInput,
		ctx: TeammateMutationContext,
	): Promise<TeammateDefinition> {
		return serializeTeammateMutation(this.teammateRoot(input.projectRoot), () =>
			this.updateUnlocked(input, ctx),
		);
	}

	private async updateUnlocked(
		input: TeammateUpdateInput,
		_ctx: TeammateMutationContext,
	): Promise<TeammateDefinition> {
		assertIconMeaning(input.patch.iconMeaning);
		const before = await this.load(input.projectRoot);
		const existing = before.byId.get(input.id);
		if (!existing) throw registryError("teammate.not_found", input.id);
		const { uiColor: ignoredUiColor, iconMeaning: ignoredIconMeaning, ...patch } = input.patch;
		const nextDraft = {
			...definitionToDraft(existing),
			...patch,
			ui: nextTeammateUi(before, existing, input.patch),
			maxTurns: input.patch.maxTurns === null
				? undefined
				: input.patch.maxTurns ?? existing.maxTurns,
			defaultAbilityRequest: input.patch.defaultAbilityRequest === null
				? undefined
				: input.patch.defaultAbilityRequest ?? existing.defaultAbilityRequest,
			id: existing.id,
			projectRoot: input.projectRoot,
			sourcePath: existing.sourcePath,
		};
		const validated = buildTeammateDefinition(nextDraft);
		if (!validated.ok)
			throw registryErrorFromDiagnostics(validated.diagnostics);
		assertWritableTeammateAbilityRequest(validated.definition);
		assertUniqueTeammateName(before, validated.definition);
		await this.writeTeammateFile(
			existing.sourcePath,
			formatTeammateDefinitionFile({ definition: validated.definition }),
		);
		const updated = (await this.load(input.projectRoot)).byId.get(input.id);
		if (!updated) throw registryError("teammate.update_failed", input.id);
		return updated;
	}

	async delete(
		input: { projectRoot: string; id: string },
		ctx: TeammateMutationContext,
	): Promise<void> {
		return serializeTeammateMutation(this.teammateRoot(input.projectRoot), () =>
			this.deleteUnlocked(input, ctx),
		);
	}

	private async deleteUnlocked(
		input: { projectRoot: string; id: string },
		_ctx: TeammateMutationContext,
	): Promise<void> {
		const before = await this.load(input.projectRoot);
		const existing = before.byId.get(input.id);
		if (!existing) throw registryError("teammate.not_found", input.id);
		await this.checkExistingFile(existing.sourcePath);
		await unlink(existing.sourcePath);
	}

	async refresh(
		input: { projectRoot: string; mode: "read_only_diagnostics" | "mutating" },
		_ctx: TeammateMutationContext,
	): Promise<TeammateRegistrySnapshot> {
		return this.load(input.projectRoot);
	}

	async resolveRefs(input: {
		projectRoot: string;
		refs: readonly { teammateId: string }[];
	}): Promise<ResolveTeammateRefsResult> {
		const snapshot = await this.load(input.projectRoot);
		const diagnostics: ConfigDiagnostic[] = [...snapshot.diagnostics];
		const refs = input.refs.flatMap((ref) => {
			const teammate = snapshot.byId.get(ref.teammateId);
			if (!teammate) {
				diagnostics.push({
					code: "teammate.ref.not_found",
					message: `Teammate not found: ${ref.teammateId}`,
					teammate_id: ref.teammateId,
				});
				return [];
			}
			return [
				{
					teammateId: teammate.id,
					definitionHash: teammate.definitionHash,
					displayName: teammate.name,
					description: teammate.description,
				},
			];
		});
		const hasErrors = diagnostics.some((diagnostic) =>
			diagnostic.code.endsWith("not_found"),
		);
		return hasErrors
			? { ok: false, diagnostics }
			: { ok: true, refs, diagnostics };
	}

	private async writeTeammateFile(path: string, text: string, creating = false): Promise<void> {
		if (!this.input.teammateRoot) ensureNimblingsGitignore(dirname(dirname(path)));
		await mkdir(dirname(path), { recursive: true });
		if (!(await lstat(dirname(path))).isDirectory()) throw new Error("Unsafe teammate directory.");
		if (!creating) await this.checkExistingFile(path);
		await writeFile(path, text, { encoding: "utf8", flag: creating ? "wx" : "w" });
	}

	private async checkExistingFile(path: string) {
		if (!this.input.teammateRoot && !(await lstat(dirname(dirname(path)))).isDirectory()) {
			throw new Error("Unsafe .nimblings directory.");
		}
		const info = await lstat(path);
		if (!(await lstat(dirname(path))).isDirectory() || !info.isFile() || info.nlink !== 1) {
			throw new Error("Unsafe teammate file.");
		}
	}

	private teammateRoot(projectRoot: string): string {
		return resolve(
			this.input.teammateRoot?.(projectRoot) ??
				join(projectRoot, ".nimblings", "teammates"),
		);
	}

	private teammatePath(projectRoot: string, id: string): string {
		return join(this.teammateRoot(projectRoot), `${id}.md`);
	}

}

/** Avatars other Teammates are shown with now: the set teammate.list lists, and what it displays. */
function shownIcons(snapshot: TeammateRegistrySnapshot, exceptId: string): Set<string> {
	return new Set(snapshot.teammates.flatMap((teammate) =>
		teammate.id === exceptId ? [] : [displayedTeammateIcon(teammate.id, teammate.ui?.icon)],
	));
}

function assertIconMeaning(meaning: string | undefined): void {
	const message = meaning === undefined ? undefined : teammateIconMeaningError(meaning);
	if (message) throw registryErrorFromDiagnostics([{ code: "teammate.ui.icon_meaning_invalid", message }]);
}

/** An update that names no avatar keeps the one the Teammate is shown with; the Teammate's own avatar is not "used". */
function nextTeammateUi(
	snapshot: TeammateRegistrySnapshot,
	existing: TeammateDefinition,
	patch: TeammateUpdateInput["patch"],
): TeammateDefinitionDraft["ui"] {
	const ui = { ...(patch.ui !== undefined ? patch.ui : existing.ui) };
	if (patch.uiColor) ui.color = patch.uiColor;
	else if (patch.uiColor === "") delete ui.color;
	const current = patch.ui !== undefined ? patch.ui?.icon : displayedTeammateIcon(existing.id, existing.ui?.icon);
	const used = shownIcons(snapshot, existing.id);
	const keep = current && (patch.iconMeaning === undefined ||
		(teammateIconMeaning(current) === patch.iconMeaning && !used.has(current)));
	ui.icon = keep ? current : pickTeammateIcon({ teammateId: existing.id, meaning: patch.iconMeaning, used });
	return ui;
}

function generatedTeammateId(
	projectRoot: string,
	ctx: TeammateMutationContext,
): string {
	if (!ctx.clientCommandId) return `teammate_${randomUUID().replaceAll("-", "")}`;
	const scope = sortedJson([
		resolve(projectRoot), ctx.sessionId ?? "", ctx.clientCommandId,
	]);
	return `teammate_${createHash("sha256").update(scope).digest("hex").slice(0, 32)}`;
}

function assertUniqueTeammateName(
	snapshot: TeammateRegistrySnapshot,
	next: TeammateDefinition,
): void {
	if (snapshot.teammates.some((teammate) =>
		teammate.id !== next.id && teammateNameKey(teammate.name) === teammateNameKey(next.name),
	)) {
		throw registryErrorFromDiagnostics([
			{
				code: "teammate.name.duplicate",
				message: `A Teammate named "${next.name}" already exists. Choose a unique name.`,
			},
		]);
	}
}

async function serializeTeammateMutation<T>(
	root: string,
	mutate: () => Promise<T>,
): Promise<T> {
	const previous = teammateMutations.get(root) ?? Promise.resolve();
	let release!: () => void;
	const current = new Promise<void>((resolve) => {
		release = resolve;
	});
	teammateMutations.set(root, current);
	await previous;
	try {
		return await mutate();
	} finally {
		release();
		if (teammateMutations.get(root) === current) teammateMutations.delete(root);
	}
}

function snapshotHash(
	teammates: readonly TeammateDefinition[],
	diagnostics: readonly ConfigDiagnostic[],
): string {
	return createHash("sha256")
		.update(
			sortedJson({
				teammates: teammates.map((teammate) => ({
					id: teammate.id,
					definitionHash: teammate.definitionHash,
				})),
				diagnostics,
			}),
		)
		.digest("hex");
}

function registryError(code: string, teammateId: string): Error {
	const error = new Error(`${code}: ${teammateId}`);
	error.name = code;
	return error;
}

function registryErrorFromDiagnostics(
	diagnostics: readonly ConfigDiagnostic[],
): Error {
	const first = diagnostics[0];
	const error = new Error(
		first?.message ?? "Teammate registry validation failed.",
	);
	error.name = first?.code ?? "teammate.validation_failed";
	return error;
}

function assertWritableTeammateAbilityRequest(definition: TeammateDefinition): void {
	const result = validateTeammateDefaultAbilityRequestForWrite(definition.defaultAbilityRequest);
	if (!result.ok)
		throw registryErrorFromDiagnostics([{
			code: "teammate.default_ability_request.invalid",
			message: result.message,
			path: definition.sourcePath,
			teammate_id: definition.id,
		}]);
}
