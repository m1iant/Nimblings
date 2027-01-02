import { ensureWorkspaceStoragePaths } from "../../../../../config";
import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	linkSync,
	symlinkSync,
	utimesSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	writeFileSync,
	renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { TransportConversationInput } from "../../../../../core";
import {
	createDraftSessionAdmission,
	type DraftSessionAdmissionOptions,
} from "../../../../../storage/sessions/draftSessionAdmission";
import { createWorkspaceSessionCatalog } from "../../../../../storage/sessions/workspaceSessionCatalog";
import { cleanupOrphanDraftHelpers, recoverSessionStartup } from "../../../../../storage/sessions/startupRecovery";
import {
	openSessionDbSync,
	resolveSessionDbRef,
	SessionPathIdentityError,
} from "../../../../../storage/sessions/sessionDb";
import { readAcceptedInputContentSync } from "../../../../../storage/commands/acceptedInputContent";
import { submitConversationInputCommand } from "../../../../../storage/conversations/conversationInputAdmission";
import {
	pinStagedInputUpload, discardUnpinnedImage,
	stageInputImageUpload,
	INPUT_UPLOAD_LIMITS,
	cleanupStagedInputUploads,
	pruneStagedInputUploads,
	pruneWorkspaceStagedInputUploads,
	type StagedInputUpload,
} from "../../../../../storage/commands/inputUploadStaging";
import type { SessionDbHandle } from "../../../../../storage/types";
import { ORDERED_INPUT_PNG } from "../../../../support/fixtures/orderedInput.support";
import { testTime } from "../../../../support/common/testTime";

const cleanupFailure = vi.hoisted(() => ({ match: undefined as RegExp | undefined }));
vi.mock("node:child_process", async original => {
	const childProcess = await original<typeof import("node:child_process")>();
	return { ...childProcess, execFileSync: (...args: Parameters<typeof childProcess.execFileSync>) => {
		if (args[0] === "/usr/bin/trash")
			throw new Error("Unexpected system Trash");
		return childProcess.execFileSync(...args);
	} };
});
vi.mock("node:fs", async original => {
	const fs = await original<typeof import("node:fs")>();
	return { ...fs, rmSync: (...args: Parameters<typeof fs.rmSync>) => {
		const target = String(args[0]);
		if (cleanupFailure.match?.test(target))
			throw new Error("Injected cleanup removal failure");
		return fs.rmSync(...args);
	} };
});

const root = mkdtempSync(join(tmpdir(), "nimblings-workspace-lifecycle-"));
const services: ReturnType<typeof createDraftSessionAdmission>[] = [];
const handles: SessionDbHandle[] = [];
let sequence = 0;
console.info(`Owned workspace lifecycle fixture: ${root}`);
afterEach(() => {
	cleanupFailure.match = undefined;
	for (const service of services.splice(0)) service.dispose();
	for (const db of handles.splice(0)) db.close();
	vi.restoreAllMocks();
});
afterAll(() => {
	console.info(
		`Workspace lifecycle cleanup: ${execFileSync("du", ["-sk", root], { encoding: "utf8" }).trim()}`,
	);
	rmSync(root, { recursive: true, force: true });
	expect(existsSync(root)).toBe(false);
});
function workspace() {
	const path = join(root, `workspace_${++sequence}`);
	mkdirSync(path);
	return path;
}
function service(
	projectRoot: string,
	extra: Partial<DraftSessionAdmissionOptions> = {},
) {
	const value = createDraftSessionAdmission({ project_root: projectRoot, ...extra });
	services.push(value);
	return value;
}
function message(text = "First accepted task"): TransportConversationInput {
	return { parts: [{ type: "text", text }] };
}
function request(clientCommandId = "first") {
	return {
		command_type: "captain.send_message" as const,
		conversation_id: "conversation_captain",
		client_command_id: clientCommandId,
		input: { text: "Transport content is authoritative" },
	};
}
function image(
	upload: StagedInputUpload,
): TransportConversationInput["parts"][number] {
	return {
		type: "image",
		artifact_id: upload.artifact_id,
		upload_token: upload.upload_token,
		detail: "auto",
	};
}
function bytes() {
	return (async function* () {
		yield ORDERED_INPUT_PNG;
	})();
}
function path(projectRoot: string, id = "draft") {
	return resolveSessionDbRef({ project_root: projectRoot, session_id: id }).db_path;
}
function normalizedFiles(projectRoot: string) {
	const directory = ensureWorkspaceStoragePaths(projectRoot).sessionsDir;
	return existsSync(directory)
		? readdirSync(directory).filter((name) => name.endsWith(".sqlite"))
		: [];
}
function counts(db: SessionDbHandle) {
	return {
		commands: (
			db.sqlite.prepare("SELECT COUNT(*) AS count FROM commands").get() as {
				count: number;
			}
		).count,
		items: (
			db.sqlite
				.prepare("SELECT COUNT(*) AS count FROM conversation_items")
				.get() as { count: number }
		).count,
		models: (
			db.sqlite.prepare("SELECT COUNT(*) AS count FROM model_calls").get() as {
				count: number;
			}
		).count,
		tools: (
			db.sqlite
				.prepare("SELECT COUNT(*) AS count FROM tool_invocations")
				.get() as { count: number }
		).count,
	};
}

describe("Workspace draft admission and Session history", {
	timeout: testTime(30000),
}, () => {
	it.each([false, true])("cleans only renamed candidates linked to the published Session (removal failure: %s)", (failCleanup) => {
		const projectRoot = workspace(), drafts = service(projectRoot);
		const accepted = drafts.submit({ session_id: "draft", request: request(), content: message() });
		expect(accepted.result.kind).toBe("accepted");
		expect(lstatSync(path(projectRoot)).nlink).toBe(1);
		drafts.dispose();
		const directory = join(ensureWorkspaceStoragePaths(projectRoot).sessionsDir, ".draft-admission");
		const suffix = randomUUID();
		const matching = join(directory, `draft-${suffix}`);
		const different = join(directory, `draft-${randomUUID()}`);
		const otherSession = join(directory, `draft-other-${randomUUID()}`);
		const malformed = join(directory, `draft-${"a".repeat(36)}`);
		for (const residual of [matching, different, otherSession, malformed]) {
			mkdirSync(residual, { recursive: true });
			const candidate = join(residual, "accepted.sqlite");
			if (residual === different) writeFileSync(candidate, "A different private database inode");
			else linkSync(path(projectRoot), candidate);
		}
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		if (failCleanup) cleanupFailure.match = new RegExp(suffix);
		const reopened = service(projectRoot);
		expect(reopened.submit({ session_id: "draft", request: request(), content: message() }).result.kind).toBe("idempotent");
		expect(existsSync(matching)).toBe(failCleanup);
		if (failCleanup) {
			expect(errors).toHaveBeenCalledWith(
				"[nimblings] Failed to clean renamed published draft candidate",
				matching,
				expect.objectContaining({ message: expect.stringContaining("Injected cleanup removal failure") }),
			);
			reopened.dispose();
			cleanupFailure.match = undefined;
			expect(service(projectRoot).submit({ session_id: "draft", request: request(), content: message() }).result.kind).toBe("idempotent");
			expect(existsSync(matching)).toBe(false);
		}
		for (const untouched of [different, otherSession, malformed])
			expect(existsSync(join(untouched, "accepted.sqlite"))).toBe(true);
	});

	it("keeps a durable draft cancellation when fence temporary cleanup fails", () => {
		const drafts = service(workspace());
		vi.spyOn(console, "error").mockImplementation(() => {});
		cleanupFailure.match = /\.tmp$/;
		expect(drafts.delivery("draft", "conversation_captain", "cancel-first", { cancel: true }).state.status).toBe("cancelled");
		expect(drafts.delivery("draft", "conversation_captain", "cancel-first").state.status).toBe("cancelled");
	});

	it("discards both private image files after a restart", async () => {
		const projectRoot = workspace(), drafts = service(projectRoot);
		const upload = await drafts.stageImage("draft", bytes());
		drafts.dispose();
		const root = ensureWorkspaceStoragePaths(projectRoot).inputUploadsDir;
		const scope = join(root, readdirSync(root)[0]);
		const owner = service(projectRoot).uploadOwner("draft");
		expect(readdirSync(scope)).toHaveLength(2);
		expect(discardUnpinnedImage(owner, upload.upload_token)).toBe(true);
		expect(readdirSync(scope)).toEqual([]);
	});

	it("rejects changes to staged bytes before publication", async () => {
		const projectRoot = workspace();
		const upload = await service(projectRoot).stageImage("draft", bytes());
		const root = ensureWorkspaceStoragePaths(projectRoot).inputUploadsDir;
		const staged = join(root, readdirSync(root)[0], `${upload.upload_token}.stage`);
		const pin = pinStagedInputUpload(resolveSessionDbRef({ project_root: projectRoot, session_id: "draft" }),
			upload.artifact_id, upload.upload_token);
		try {
			writeFileSync(staged, Buffer.alloc(upload.size_bytes));
			expect(() => pin.readBytes()).toThrow(/checksum/);
		} finally {
			pin.release(false);
		}
		expect(() => pin.readBytes()).toThrow(/released/);
	});

	it("keeps committed image admission and rejects consumed tokens when upload cleanup fails", async () => {
		const drafts = service(workspace());
		const staged = await drafts.stageImage("draft", bytes());
		vi.spyOn(console, "error").mockImplementation(() => {});
		cleanupFailure.match = /\/input-uploads\//;
		const accepted = drafts.submit({ session_id: "draft", request: request(), content: { parts: [image(staged)] } });
		expect(accepted.result.kind).toBe("accepted");
		if (!accepted.db) throw new Error("Missing accepted Session");
		expect(counts(accepted.db).commands).toBe(1);
		expect(discardUnpinnedImage(accepted.db, staged.upload_token)).toBe(false);
		expect(() => pinStagedInputUpload(accepted.db!, staged.artifact_id, staged.upload_token)).toThrow(/expired/);
		expect(drafts.submit({ session_id: "draft", request: request(), content: { parts: [image(staged)] } }).result.kind).toBe("idempotent");
		cleanupFailure.match = undefined;
		pruneStagedInputUploads(accepted.db);
	});

	it("retries expired workspace upload cleanup without blocking startup", async () => {
		const projectRoot = workspace(), drafts = service(projectRoot);
		await drafts.stageImage("draft", bytes());
		drafts.dispose();
		vi.spyOn(console, "error").mockImplementation(() => {});
		cleanupFailure.match = /\/input-uploads\//;
		const later = Date.now() + INPUT_UPLOAD_LIMITS.ttlMs + 1000;
		expect(pruneWorkspaceStagedInputUploads(projectRoot, later)).toEqual([]);
		cleanupFailure.match = undefined;
		expect(pruneWorkspaceStagedInputUploads(projectRoot, later)).toHaveLength(2);
	});

	it("keeps explicit upload discard strict when removal fails", async () => {
		const projectRoot = workspace(), drafts = service(projectRoot);
		await drafts.stageImage("draft", bytes());
		cleanupFailure.match = /\/input-uploads\//;
		expect(() => cleanupStagedInputUploads(resolveSessionDbRef({ project_root: projectRoot, session_id: "draft" }))).toThrow("Injected cleanup removal failure");
	});

	it("keeps committed startup recovery when orphan artifact cleanup fails and retries it", () => {
		const projectRoot = workspace(), drafts = service(projectRoot);
		const accepted = drafts.submit({ session_id: "draft", request: request(), content: message() });
		if (!accepted.db) throw new Error("Missing accepted Session");
		const directory = ensureWorkspaceStoragePaths(projectRoot).sessionArtifactsDir("draft");
		mkdirSync(directory, { recursive: true });
		const orphan = join(directory, `fixture.artifact.1.${randomUUID()}.tmp`);
		writeFileSync(orphan, "unreferenced temporary bytes");
		vi.spyOn(console, "error").mockImplementation(() => {});
		cleanupFailure.match = /\.artifact\..*\.tmp$/;
		expect(recoverSessionStartup({ db: accepted.db }).removedArtifactStagingPaths).toEqual([]);
		expect(existsSync(orphan)).toBe(true);
		cleanupFailure.match = undefined;
		expect(recoverSessionStartup({ db: accepted.db }).removedArtifactStagingPaths).toEqual([orphan]);
		expect(existsSync(orphan)).toBe(false);
	});

	it("does not create a Session for construction, history, missing receipt, staging or invalid/expired input", async () => {
		const projectRoot = workspace();
		const drafts = service(projectRoot);
		const catalog = createWorkspaceSessionCatalog({
			project_root: projectRoot,
		});
		expect(catalog.list()).toEqual([]);
		expect(
			drafts.delivery("draft", "conversation_captain", "first").state,
		).toEqual({ status: "not_found", snapshot_event_seq: 0 });
		expect(existsSync(join(projectRoot, ".nimblings"))).toBe(false);
		let now = Date.now();
		const upload = await drafts.stageImage("draft", bytes(), {
			now: () => now,
		});
		expect(normalizedFiles(projectRoot)).toEqual([]);
		expect(
			drafts.submit({
				session_id: "draft",
				request: request(),
				content: message("  "),
			}).result.kind,
		).toBe("rejected");
		now += INPUT_UPLOAD_LIMITS.ttlMs + 1;
		expect(
			drafts.submit({
				session_id: "draft",
				request: request(),
				content: { parts: [image(upload)] },
			}).result,
		).toMatchObject({ kind: "rejected", code: "INPUT_UPLOAD_EXPIRED" });
		expect(catalog.list()).toEqual([]);
		expect(normalizedFiles(projectRoot)).toEqual([]);
	});
	it("prunes an abandoned expired draft at Workspace restart while retaining another live upload for a new target", async () => {
		const projectRoot = workspace();
		const previous = service(projectRoot);
		const expired = await previous.stageImage("abandoned", bytes(), {
			now: () => Date.now() - INPUT_UPLOAD_LIMITS.ttlMs - 1000,
		});
		const live = await previous.stageImage("live", bytes());
		const stagingRoot = ensureWorkspaceStoragePaths(projectRoot).inputUploadsDir;
		const stagedPaths = readdirSync(stagingRoot).flatMap((scope) =>
			readdirSync(join(stagingRoot, scope)).map((name) =>
				join(stagingRoot, scope, name),
			),
		);
		const expiredPaths = stagedPaths.filter((file) =>
			file.includes(expired.upload_token),
		);
		const livePaths = stagedPaths.filter((file) =>
			file.includes(live.upload_token),
		);
		expect(expiredPaths).toHaveLength(2);
		expect(livePaths).toHaveLength(2);
		const liveBytes = livePaths.map((file) => readFileSync(file));
		previous.dispose();
		const restarted = service(projectRoot);
		expect(expiredPaths.every((file) => !existsSync(file))).toBe(true);
		expect(livePaths.map((file) => readFileSync(file))).toEqual(liveBytes);
		expect(normalizedFiles(projectRoot)).toEqual([]);
		expect(
			restarted.submit({
				session_id: "new_target",
				request: request(),
				content: message("A different target after restart"),
			}).result.kind,
		).toBe("accepted");
		expect(
			restarted.submit({
				session_id: "live",
				request: request(),
				content: { parts: [image(live)] },
			}).result.kind,
		).toBe("accepted");
		expect(normalizedFiles(projectRoot).sort()).toEqual([
			"live.sqlite",
			"new_target.sqlite",
		]);
	});
	it("rejects a preexisting case-variant Session before opening, staging or mutating it", () => {
		const projectRoot = workspace();
		const previous = service(projectRoot);
		expect(
			previous.submit({
				session_id: "draft",
				request: request(),
				content: message(),
			}).result.kind,
		).toBe("accepted");
		previous.dispose();
		const directory = ensureWorkspaceStoragePaths(projectRoot).sessionsDir;
		const alias = join(directory, "Draft.sqlite");
		renameSync(path(projectRoot), alias);
		const original = readFileSync(alias);
		const originalNames = readdirSync(directory).sort();
		const restarted = service(projectRoot);
		expect(() =>
			restarted.submit({
				session_id: "draft",
				request: request("second"),
				content: message("Must never be admitted"),
			}),
		).toThrow(SessionPathIdentityError);
		expect(() =>
			restarted.delivery("draft", "conversation_captain", "first"),
		).toThrow(SessionPathIdentityError);
		expect(() =>
			restarted.delivery("draft", "conversation_captain", "second", {
				cancel: true,
			}),
		).toThrow(SessionPathIdentityError);
		expect(() => restarted.stageImage("draft", bytes())).toThrow(
			SessionPathIdentityError,
		);
		expect(readdirSync(directory).sort()).toEqual(originalNames);
		expect(normalizedFiles(projectRoot)).toEqual(["Draft.sqlite"]);
		// Digest, not deep equality: comparing a whole database file byte by byte is slow.
		expect(createHash("sha256").update(readFileSync(alias)).digest("hex")).toBe(createHash("sha256").update(original).digest("hex"));
		expect(existsSync(ensureWorkspaceStoragePaths(projectRoot).inputUploadsDir)).toBe(
			false,
		);
	});
	it("publishes one accepted Captain input, transfers its held handle and reconciles duplicates after restart", () => {
		const projectRoot = workspace();
		const drafts = service(projectRoot);
		const wire = {
			session_id: "draft",
			request: request(),
			content: message(
				"  Name from the first message\nexact input stays unchanged  ",
			),
		};
		const first = drafts.submit(wire);
		expect(first.result.kind).toBe("accepted");
		if (!first.db || !first.command_facts)
			throw new Error("Missing accepted handle/facts");
		expect(first.command_facts.target).toMatchObject({
			conversation_id: "conversation_captain",
		});
		expect(counts(first.db)).toEqual({
			commands: 1,
			items: 1,
			models: 0,
			tools: 0,
		});
		expect(drafts.submit(wire).result.kind).toBe("idempotent");
		const taken = drafts.takeSessionDb("draft");
		expect(taken).toBe(first.db);
		expect(drafts.takeSessionDb("draft")).toBeUndefined();
		drafts.dispose();
		expect(counts(first.db).commands).toBe(1);
		first.db.close();
		const reopened = service(projectRoot);
		const duplicate = reopened.submit(wire);
		expect(duplicate.result.kind).toBe("idempotent");
		expect(duplicate.command_facts?.command_id).toBe(
			first.command_facts.command_id,
		);
		expect(
			reopened.submit({ ...wire, content: message("changed") }).result.kind,
		).toBe("conflict");
		expect(normalizedFiles(projectRoot)).toEqual(["draft.sqlite"]);
		expect(
			createWorkspaceSessionCatalog({ project_root: projectRoot }).list()[0]
				?.title,
		).toBe("Name from the first message exact input stays unchanged");
	});
	it("preserves ordered images, later uploads and upload work crossing promotion/restart", async () => {
		const projectRoot = workspace();
		const drafts = service(projectRoot);
		const firstImage = await drafts.stageImage("draft", bytes());
		const gate = Promise.withResolvers<void>();
		const later = drafts.stageImage(
			"draft",
			(async function* () {
				await gate.promise;
				yield ORDERED_INPUT_PNG;
			})(),
		);
		const content: TransportConversationInput = {
			parts: [
				{ type: "text", text: "Before" },
				image(firstImage),
				{ type: "text", text: "After" },
			],
		};
		const first = drafts.submit({
			session_id: "draft",
			request: request(),
			content,
		});
		if (!first.db || first.result.kind !== "accepted")
			throw new Error("Not accepted");
		const firstDb = first.db;
		recoverSessionStartup({ db: first.db });
		gate.resolve();
		const laterImage = await later;
		const wrapperImage = await stageInputImageUpload(first.db, bytes());
		const itemId = first.result.command.input_item_id;
		if (!itemId) throw new Error("Missing Item");
		expect(
			readAcceptedInputContentSync(first.db, itemId)?.parts.map(
				(part) => part.type,
			),
		).toEqual(["text", "image", "text"]);
		expect(() =>
			pinStagedInputUpload(
				firstDb,
				firstImage.artifact_id,
				firstImage.upload_token,
			),
		).toThrow(/expired/);
		drafts.dispose();
		const next = service(projectRoot);
		expect(
			next.submit({ session_id: "draft", request: request(), content }).result
				.kind,
		).toBe("idempotent");
		const second = next.submit({
			session_id: "draft",
			request: request("second"),
			content: { parts: [image(laterImage), image(wrapperImage)] },
		});
		expect(second.result.kind).toBe("accepted");
		if (!second.db) throw new Error("Missing reopened db");
		expect(counts(second.db)).toEqual({
			commands: 2,
			items: 2,
			models: 0,
			tools: 0,
		});
		expect(
			second.db.sqlite.prepare("SELECT COUNT(*) AS count FROM artifacts").get(),
		).toEqual({ count: 3 });
	});
	it("recovers durably accepted private image input before receipt lookup and returns its original identity", async () => {
		const projectRoot = workspace();
		const broken = service(projectRoot, {
			beforePublish: () => {
				throw new Error("Simulated process boundary after acceptance");
			},
		});
		const upload = await broken.stageImage("draft", bytes());
		const content = { parts: [image(upload)] };
		expect(() =>
			broken.submit({ session_id: "draft", request: request(), content }),
		).toThrow("Simulated process boundary");
		expect(existsSync(path(projectRoot))).toBe(false);
		expect(
			createWorkspaceSessionCatalog({ project_root: projectRoot }).list(),
		).toEqual([]);
		broken.dispose();
		const recovered = service(projectRoot);
		expect(
			existsSync(
				join(ensureWorkspaceStoragePaths(projectRoot).sessionsDir,
					".draft-admission",
					"draft",
					"accepted.sqlite",
				),
			),
		).toBe(true);
		const receipt = recovered.delivery("draft", "conversation_captain", "first");
		expect(receipt.state.status).toBe("found");
		expect(receipt.command_facts?.command_type).toBe("captain.send_message");
		expect(
			existsSync(
				join(ensureWorkspaceStoragePaths(projectRoot).sessionsDir, ".draft-admission", "draft"),
			),
		).toBe(false);
		const check = openSessionDbSync({
			project_root: projectRoot,
			session_id: "draft",
			create_if_missing: false,
		}).db;
		expect(counts(check).commands).toBe(1);
		check.close();
		const duplicate = recovered.submit({
			session_id: "draft",
			request: request(),
			content,
		});
		expect(duplicate.result.kind).toBe("idempotent");
		expect(duplicate.command_facts?.command_id).toBe(
			receipt.command_facts?.command_id,
		);
	});
	it("drops a left-over accepted candidate with an incompatible schema instead of failing on it", async () => {
		const projectRoot = workspace();
		const broken = service(projectRoot, {
			beforePublish: () => {
				throw new Error("Simulated process boundary after acceptance");
			},
		});
		const upload = await broken.stageImage("draft", bytes());
		expect(() =>
			broken.submit({ session_id: "draft", request: request(), content: { parts: [image(upload)] } }),
		).toThrow("Simulated process boundary");
		broken.dispose();
		const directory = join(ensureWorkspaceStoragePaths(projectRoot).sessionsDir, ".draft-admission", "draft");
		const candidate = new Database(join(directory, "accepted.sqlite"), { strict: true });
		try {
			candidate.exec("ALTER TABLE storage_metadata ADD COLUMN obsolete_marker TEXT");
		} finally { candidate.close(); }
		const recovered = service(projectRoot);
		expect(recovered.delivery("draft", "conversation_captain", "first").state.status).not.toBe("found");
		expect(existsSync(directory)).toBe(false);
		expect(existsSync(path(projectRoot))).toBe(false);
	});
	it("persists absent-input cancellation across restart and promotion, including ordinary Session admission", () => {
		const projectRoot = workspace();
		const drafts = service(projectRoot);
		expect(
			drafts.delivery("draft", "not_captain", "old", { cancel: true }).state
				.status,
		).toBe("conversation_not_found");
		expect(
			drafts.delivery("draft", "conversation_captain", "old", { cancel: true })
				.state.status,
		).toBe("cancelled");
		expect(normalizedFiles(projectRoot)).toEqual([]);
		drafts.dispose();
		const next = service(projectRoot);
		expect(
			next.submit({
				session_id: "draft",
				request: request("old"),
				content: message(),
			}).result,
		).toMatchObject({ kind: "rejected", code: "input_delivery_cancelled" });
		const replacement = next.submit({
			session_id: "draft",
			request: request("new"),
			content: message("Replacement"),
		});
		expect(replacement.result.kind).toBe("accepted");
		if (!replacement.db) throw new Error("Missing published db");
		expect(
			submitConversationInputCommand(replacement.db, request("old"), message())
				.kind,
		).toBe("rejected");
		expect(
			next.delivery("draft", "conversation_captain", "old").state.status,
		).toBe("cancelled");
		expect(next.delivery("draft", "not_captain", "old").state.status).toBe(
			"conversation_not_found",
		);
		expect(counts(replacement.db).commands).toBe(1);
	});
	it("accounts for an accepted private preparation before cancellation rather than fencing it as absent", () => {
		const projectRoot = workspace();
		const broken = service(projectRoot, {
			beforePublish: () => {
				throw new Error("Before publication");
			},
		});
		expect(() =>
			broken.submit({
				session_id: "draft",
				request: request(),
				content: message(),
			}),
		).toThrow("Before publication");
		broken.dispose();
		const recovered = service(projectRoot);
		const cancelled = recovered.delivery(
			"draft",
			"conversation_captain",
			"first",
			{ cancel: true },
		);
		expect(cancelled.state).toMatchObject({
			status: "cancelled",
			command_id: expect.any(String),
		});
		const duplicate = recovered.submit({
			session_id: "draft",
			request: request(),
			content: message(),
		});
		expect(duplicate.result).toMatchObject({
			kind: "idempotent",
			command: { status: "cancelled" },
		});
		expect(normalizedFiles(projectRoot)).toEqual(["draft.sqlite"]);
	});
	it("lists committed WAL facts without runtime/recovery, renames the actual Captain and includes title events in recency", () => {
		const projectRoot = workspace();
		const drafts = service(projectRoot);
		const accepted = drafts.submit({
			session_id: "draft",
			request: request(),
			content: message("Original title"),
		});
		if (!accepted.db) throw new Error("No accepted db");
		const db = accepted.db;
		const catalog = createWorkspaceSessionCatalog({
			project_root: projectRoot,
		});
		const before = counts(db);
		expect(catalog.list()[0]?.title).toBe("Original title");
		expect(counts(db)).toEqual(before);
		const openCatalog = createWorkspaceSessionCatalog({
			project_root: projectRoot,
			getOpenDb: (id) => (id === "draft" ? db : undefined),
		});
		const renamed = openCatalog.rename("draft", "Custom title");
		expect(renamed?.captain_conversation_title).toBe("Custom title");
		const event = db.sqlite
			.prepare(
				"SELECT COUNT(*) AS count, MAX(occurred_at) AS at FROM events WHERE event_type='conversation.title_updated'",
			)
			.get() as { count: number; at: string };
		expect(renamed?.updated_at).toBe(event.at);
		expect(event.count).toBe(1);
		openCatalog.rename("draft", "Custom title");
		expect(
			db.sqlite
				.prepare(
					"SELECT COUNT(*) AS count FROM events WHERE event_type='conversation.title_updated'",
				)
				.get(),
		).toEqual({ count: 1 });
		drafts.dispose();
		expect(catalog.rename("draft", "Closed history rename")?.title).toBe(
			"Closed history rename",
		);
		expect(catalog.rename("missing", "No creation")).toBeUndefined();
		expect(normalizedFiles(projectRoot)).toEqual(["draft.sqlite"]);
	});
	it("keeps workspace histories and staged upload identities separate", async () => {
		const left = workspace(),
			right = workspace();
		const a = service(left),
			b = service(right);
		const upload = await a.stageImage("draft", bytes());
		expect(
			b.submit({
				session_id: "draft",
				request: request(),
				content: { parts: [image(upload)] },
			}).result,
		).toMatchObject({ kind: "rejected", code: "INPUT_UPLOAD_EXPIRED" });
		expect(
			a.submit({
				session_id: "draft",
				request: request(),
				content: message("Left"),
			}).result.kind,
		).toBe("accepted");
		expect(
			b.submit({
				session_id: "draft",
				request: request(),
				content: message("Right"),
			}).result.kind,
		).toBe("accepted");
		expect(
			createWorkspaceSessionCatalog({ project_root: left })
				.list()
				.map((row) => row.title),
		).toEqual(["Left"]);
		expect(
			createWorkspaceSessionCatalog({ project_root: right })
				.list()
				.map((row) => row.title),
		).toEqual(["Right"]);
	});
});

it("keeps unregistered history reads side-effect free and isolates same-name worktrees", async () => {
	const home = join(workspace(), "home");
	vi.stubEnv("NIMBLINGS_HOME", home);
	try {
		const projects = [join(workspace(), "repo"), join(workspace(), "repo")];
		const catalog = createWorkspaceSessionCatalog({ project_root: projects[0] });
		expect(catalog.list()).toEqual([]);
		expect(catalog.read("draft", () => true)).toBeUndefined();
		expect(service(projects[0]).delivery("draft", "conversation_captain", "unknown").state.status).toBe("not_found");
		expect(() => openSessionDbSync({ project_root: projects[0], session_id: "draft", create_if_missing: false })).toThrow("does not exist");
		expect(pruneWorkspaceStagedInputUploads(projects[0])).toEqual([]);
		expect(existsSync(home)).toBe(false);
		for (const project of projects) {
			mkdirSync(project);
			const drafts = service(project);
			await drafts.stageImage("draft", bytes());
			const paths = ensureWorkspaceStoragePaths(project);
			expect(existsSync(paths.inputUploadsDir)).toBe(true);
			const result = drafts.submit({ session_id: "draft", request: request(), content: message() });
			expect(result.db?.session.db_path).toBe(join(paths.sessionsDir, "draft.sqlite"));
			expect(existsSync(join(paths.sessionsDir, "draft.sqlite.lock"))).toBe(true);
			expect(existsSync(join(project, ".nimblings"))).toBe(false);
			drafts.dispose();
		}
		expect(catalog.list()).toHaveLength(1);
		expect(ensureWorkspaceStoragePaths(projects[0]).workspaceId).not.toBe(ensureWorkspaceStoragePaths(projects[1]).workspaceId);
	} finally {
		vi.unstubAllEnvs();
	}
});

it("cleans only unowned single-link sidecars and expired delivery records", () => {
	const project = workspace();
	const dir = ensureWorkspaceStoragePaths(project).sessionsDir;
	const delivery = join(dir, ".draft-delivery");
	const mixed = join(delivery, "mixed");
	mkdirSync(mixed, { recursive: true });
	const now = Date.UTC(2026, 11, 1);
	const cutoff = new Date(now - 86_400_000);
	const old = new Date(cutoff.getTime() - 1000);
	const suffixes = ["model-selection", "deleted-artifacts", "archived-items"];
	for (const id of ["orphan", "live", "locked"]) {
		for (const suffix of suffixes) writeFileSync(join(dir, id + ".sqlite." + suffix + ".json"), "");
	}
	writeFileSync(join(dir, "live.sqlite"), "");
	writeFileSync(join(dir, "locked.sqlite.lock"), "");
	linkSync(join(dir, "live.sqlite"), join(dir, "hard.sqlite.model-selection.json"));
	symlinkSync("live.sqlite", join(dir, "linked.sqlite.archived-items.json"));
	for (const [name, date] of [["old", old], ["boundary", cutoff], ["fresh", new Date(now)]] as const) {
		const path = join(mixed, name + ".json");
		writeFileSync(path, "");
		utimesSync(path, date, date);
	}
	utimesSync(mixed, old, old);
	const outside = join(project, "outside");
	mkdirSync(outside);
	writeFileSync(join(outside, "keep"), "");
	utimesSync(join(outside, "keep"), old, old);
	symlinkSync(outside, join(delivery, "linked"));
	mkdirSync(join(delivery, "empty"));
	utimesSync(join(delivery, "empty"), old, old);
	expect(cleanupOrphanDraftHelpers(project, now)).toEqual({ sidecars: 3, deliveryFiles: 1, deliveryDirectories: 1 });
	for (const suffix of suffixes) {
		for (const id of ["orphan", "live", "locked"]) {
			expect(existsSync(join(dir, id + ".sqlite." + suffix + ".json"))).toBe(id !== "orphan");
		}
	}
	expect(existsSync(join(dir, "hard.sqlite.model-selection.json"))).toBe(true);
	expect(lstatSync(join(dir, "linked.sqlite.archived-items.json")).isSymbolicLink()).toBe(true);
	expect(readdirSync(mixed).sort()).toEqual(["boundary.json", "fresh.json"]);
	expect(existsSync(join(outside, "keep"))).toBe(true);
	expect(cleanupOrphanDraftHelpers(project, now)).toEqual({ sidecars: 0, deliveryFiles: 0, deliveryDirectories: 0 });
});
