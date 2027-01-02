import { randomUUID } from "node:crypto";
import { trashPaths } from "../trashPaths";
import {
	closeSync,
	existsSync,
	fsyncSync,
	linkSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
	ConversationInputError,
	idSchema,
	conversationInputText,
	parseStoredConversationInput,
	parseTransportConversationInput,
	type TransportConversationInput,
} from "../../core";
import {
	readCommandDetailFactsSync,
	type CommandDetailFacts,
} from "../commands/acceptedMessageCommandFactReader";
import type {
	CommandRequest,
	SubmitCommandResult,
} from "../commands/commandTypes";
import { submitConversationInputCommand } from "../conversations/conversationInputAdmission";
import { ensureCaptainActorConversation } from "../agents/actorWriter";
import {
	cancelInputDelivery,
	readInputDeliverySync,
	type InputDeliveryState,
} from "../commands/inputDelivery";
import {
	pinStagedInputUpload,
	storedPartForUpload,
	pruneWorkspaceStagedInputUploads,
	releaseInputUploadCache,
	stageInputImageUpload,
} from "../commands/inputUploadStaging";
import {
	assertNoCaseVariantCollision,
	createSessionDbHandle,
	lookupSessionDbRef,
	resolveSessionDbRef,
} from "./sessionDb";
import {
	enableWriteAheadLogging,
	openSqliteDatabase,
} from "../sqlite/connection";
import {
	installOrValidateSchema,
	SessionSchemaRejectedError,
	validateSchema,
} from "../sqlite/schema/schemaInstaller";
import {
	acquireSessionLifetimeLock,
	type SessionLifetimeLock,
} from "../sqlite/sessionLifetimeLock";
import type { SessionDbHandle, SessionDbRef } from "../types";
import { fsyncDirectory, sha256Hex } from "../utils";
import {
	createWorkspaceSessionCatalog,
	type WorkspaceSessionStorageOptions,
} from "./workspaceSessionCatalog";

type CaptainInputRequest = Extract<
	CommandRequest,
	{ command_type: "captain.send_message" }
>;
export type DraftSessionSubmitResult = {
	result: SubmitCommandResult;
	db?: SessionDbHandle;
	command_facts?: CommandDetailFacts;
	published: boolean;
	/** This call created the Session from its first input; the title it holds until a generated one replaces it. */
	initial_title?: string;
};
export type DraftSessionDeliveryResult = {
	state: InputDeliveryState;
	command_facts?: CommandDetailFacts;
	db?: SessionDbHandle;
};
export type DraftSessionAdmissionOptions = WorkspaceSessionStorageOptions & {
	/** An observer may fail after durable acceptance; recovery must retain that accepted private file. */
	beforePublish?: (session: SessionDbRef) => void;
};

export function createDraftSessionAdmission(
	options: DraftSessionAdmissionOptions,
) {
	pruneWorkspaceStagedInputUploads(options.project_root);
	const owned = new Map<string, SessionDbHandle>();
	const uploadScopes = new Map<string, SessionDbRef>();
	const getOpenDb = (id: string) => options.getOpenDb?.(id) ?? owned.get(id);
	const catalog = createWorkspaceSessionCatalog({ ...options, getOpenDb });
	const ref = (id: string) => {
		const session = resolveSessionDbRef({ ...options, session_id: id });
		assertNoCaseVariantCollision(session.db_path);
		return session;
	};
	function facts(
		db: SessionDbHandle,
		state: InputDeliveryState,
	): CommandDetailFacts | undefined {
		return state.status === "found"
			? (db.transaction((tx) =>
					readCommandDetailFactsSync(tx, state.command.command_id, {
						kind: "current_latest",
					}),
				) ?? undefined)
			: undefined;
	}
	function retain(db: SessionDbHandle): void {
		if (options.getOpenDb?.(db.session.session_id) !== db)
			owned.set(db.session.session_id, db);
	}
	function openTarget(
		session: SessionDbRef,
		keep: boolean,
		operation: (
			db: SessionDbHandle | undefined,
			lock: SessionLifetimeLock | undefined,
		) => DraftSessionSubmitResult | DraftSessionDeliveryResult,
	): DraftSessionSubmitResult | DraftSessionDeliveryResult {
		assertNoCaseVariantCollision(session.db_path);
		const existing = getOpenDb(session.session_id);
		if (existing) return operation(existing, undefined);
		mkdirSync(dirname(session.db_path), { recursive: true, mode: 0o700 });
		let lock: SessionLifetimeLock | undefined = acquireSessionLifetimeLock(
			session.db_path,
		);
		let db: SessionDbHandle | undefined;
		try {
			const candidate = candidatePath(session);
			if (!existsSync(session.db_path) && existsSync(candidate)) {
				const accepted = readAcceptedCandidate(session, candidate);
				if (accepted) publish(session, candidate);
				else trashCandidate(session);
			}
			if (existsSync(session.db_path)) {
				if (existsSync(candidate)) {
					const published = statSync(session.db_path),
						prepared = statSync(candidate);
					if (published.dev !== prepared.dev || published.ino !== prepared.ino)
						throw new Error(
							"Draft publication conflicts with an existing Session file.",
						);
					cleanupPublishedCandidate(session);
				}
				cleanupRenamedPublishedCandidates(session);
				db = openPublished(session, lock);
				lock = undefined;
			}
			const result = operation(db, lock);
			if (result.db && result.db !== db) {
				db = result.db;
				lock = undefined;
			}
			if (
				db &&
				keep &&
				"result" in result &&
				(result.result.kind === "accepted" ||
					result.result.kind === "idempotent")
			) {
				retain(db);
				db = undefined;
			} else if (db && result.db === db) {
				delete result.db;
			}
			return result;
		} finally {
			db?.close();
			lock?.release();
		}
	}
	function publish(session: SessionDbRef, candidate: string): void {
		fsyncFile(candidate);
		fsyncDirectory(dirname(candidate));
		fsyncDirectory(dirname(dirname(candidate)));
		fsyncDirectory(dirname(session.db_path));
		options.beforePublish?.(session);
		assertNoCaseVariantCollision(session.db_path);
		linkSync(candidate, session.db_path);
		fsyncDirectory(dirname(session.db_path));
		// The final hardlink is durable before the private alias is removed.
		cleanupPublishedCandidate(session);
	}
	function submitToPublishedSession(
		existing: SessionDbHandle,
		request: CaptainInputRequest,
		contentValue: TransportConversationInput,
	): DraftSessionSubmitResult {
		const result = submitConversationInputCommand(
			existing,
			request,
			contentValue,
		);
		return {
			result,
			db: existing,
			published: true,
			...acceptedFacts(existing, result),
		};
	}
	function prepareAndPublishFirstInput(
		session: SessionDbRef,
		lock: SessionLifetimeLock | undefined,
		request: CaptainInputRequest,
		contentValue: TransportConversationInput,
	): DraftSessionSubmitResult {
		let content: TransportConversationInput;
		try {
			content = validateUnacceptedContent(session, contentValue);
		} catch (error) {
			if (error instanceof ConversationInputError)
				return {
					result: {
						kind: "rejected",
						code: error.code,
						message: error.message,
					},
					published: false,
				};
			throw error;
		}
		if (!lock)
			throw new Error("Draft publication lacks target ownership.");
		const candidate = candidatePath(session);
		mkdirSync(dirname(candidate), { recursive: true });
		const privateDb = openPrivateCandidate(session, candidate);
		const fallbackTitle = initialTitle(content);
		let result: SubmitCommandResult;
		try {
			if (!privateDb.transactionImmediate)
				throw new Error(
					"Draft admission requires an immediate transaction.",
				);
			result = privateDb.transactionImmediate(() => {
				ensureCaptainActorConversation(privateDb, {
					title: fallbackTitle,
				});
				importDraftFences(privateDb, session);
				const accepted = submitConversationInputCommand(
					privateDb,
					request,
					content,
				);
				if (
					accepted.kind !== "accepted" &&
					accepted.kind !== "idempotent"
				)
					throw new RejectedPreparation(accepted);
				return accepted;
			});
		} catch (error) {
			privateDb.close();
			// A post-commit hook failure still owns durable accepted input.
			if (!readAcceptedCandidate(session, candidate))
				trashCandidate(session);
			if (error instanceof RejectedPreparation)
				return { result: error.result, published: false };
			throw error;
		}
		privateDb.close();
		publish(session, candidate);
		const db = openPublished(session, lock);
		try {
			return {
				result,
				db,
				published: true,
				initial_title: fallbackTitle,
				...acceptedFacts(db, result),
			};
		} catch (error) {
			db.close();
			throw error;
		}
	}
	return {
		takeSessionDb(sessionId: string): SessionDbHandle | undefined {
			const db = owned.get(sessionId);
			owned.delete(sessionId);
			return db;
		},
		uploadOwner(sessionId: string) {
			const session = ref(sessionId);
			uploadScopes.set(sessionId, session);
			return session;
		},
		stageImage(
			sessionId: string,
			body: AsyncIterable<Uint8Array>,
			stageOptions: Parameters<typeof stageInputImageUpload>[2] = {},
		) {
			const session = ref(sessionId);
			uploadScopes.set(sessionId, session);
			return stageInputImageUpload(session, body, stageOptions);
		},
		submit(input: {
			session_id: string;
			request: CaptainInputRequest;
			content: TransportConversationInput;
		}): DraftSessionSubmitResult {
			const session = ref(input.session_id);
			uploadScopes.set(input.session_id, session);
			assertCaptainIdentity(
				input.request.conversation_id,
				input.request.client_command_id,
			);
			const request = input.request;
			const result = openTarget(
				session,
				true,
				(existing, lock): DraftSessionSubmitResult => {
					if (
						readFence(
							session,
							request.conversation_id,
							request.client_command_id,
						)
					)
						return {
							result: {
								kind: "rejected",
								code: "input_delivery_cancelled",
								message: "This undelivered input was cancelled.",
							},
							published: Boolean(existing),
							...(existing ? { db: existing } : {}),
						};
					if (existing)
						return submitToPublishedSession(existing, request, input.content);
					return prepareAndPublishFirstInput(session, lock, request, input.content);
				},
			) as DraftSessionSubmitResult;
			return result;
		},
		delivery(
			sessionId: string,
			conversationId: string,
			clientId: string,
			input: { cancel?: boolean } = {},
		): DraftSessionDeliveryResult {
			if (
				!idSchema.safeParse(conversationId).success ||
				conversationId.length > 256 ||
				!clientId.trim() ||
				clientId.length > 2048
			)
				throw new Error(
					"Exact conversation and client command identities are required.",
				);
			const session = input.cancel ? ref(sessionId) : lookupSessionDbRef({ ...options, session_id: sessionId });
			if (!session) return conversationId === "conversation_captain"
				? { state: { status: "not_found", snapshot_event_seq: 0 } }
				: { state: { status: "conversation_not_found" } };
			if (!input.cancel) assertNoCaseVariantCollision(session.db_path);
			const open = getOpenDb(sessionId);
			if (!open && !existsSync(session.db_path)) {
				if (conversationId !== "conversation_captain")
					return { state: { status: "conversation_not_found" } };
				if (!input.cancel && !existsSync(candidatePath(session)))
					return {
						state: {
							status: readFence(session, conversationId, clientId)
								? "cancelled"
								: "not_found",
							snapshot_event_seq: 0,
						},
					};
			}
			if (!input.cancel && !open && existsSync(session.db_path)) {
				return (
					catalog.read(sessionId, (tx) => {
						const state = readInputDeliverySync(tx, conversationId, clientId);
						return {
							state,
							...(state.status === "found"
								? {
										command_facts:
											readCommandDetailFactsSync(
												tx,
												state.command.command_id,
												{ kind: "current_latest" },
											) ?? undefined,
									}
								: {}),
						};
					}) ?? { state: { status: "not_found", snapshot_event_seq: 0 } }
				);
			}
			return openTarget(session, false, (db): DraftSessionDeliveryResult => {
				if (db) {
					const state = input.cancel
						? cancelInputDelivery(db, conversationId, clientId)
						: db.transaction((tx) =>
								readInputDeliverySync(tx, conversationId, clientId),
							);
					return { state, command_facts: facts(db, state) };
				}
				if (input.cancel) writeFence(session, conversationId, clientId);
				return {
					state: {
						status: readFence(session, conversationId, clientId)
							? "cancelled"
							: "not_found",
						snapshot_event_seq: 0,
					},
				};
			}) as DraftSessionDeliveryResult;
		},
		dispose() {
			for (const db of owned.values()) db.close();
			owned.clear();
			for (const scope of uploadScopes.values()) releaseInputUploadCache(scope);
			uploadScopes.clear();
		},
	};
}

function acceptedFacts(
	db: SessionDbHandle,
	result: SubmitCommandResult,
): { command_facts?: CommandDetailFacts } {
	if (result.kind !== "accepted" && result.kind !== "idempotent") return {};
	return {
		command_facts:
			db.transaction((tx) =>
				readCommandDetailFactsSync(tx, result.command.command_id, {
					kind: "current_latest",
				}),
			) ?? undefined,
	};
}
class RejectedPreparation extends Error {
	constructor(readonly result: SubmitCommandResult) {
		super("Draft input was not accepted.");
	}
}
function candidatePath(session: SessionDbRef): string {
	return join(
		dirname(session.db_path),
		".draft-admission",
		session.session_id,
		"accepted.sqlite",
	);
}
function readAcceptedCandidate(session: SessionDbRef, path: string): boolean {
	const sqlite = openSqliteDatabase(path, { journal_mode: "unchanged" });
	try {
		if (
			!sqlite
				.prepare("SELECT 1 FROM sqlite_master WHERE type='table' LIMIT 1")
				.get()
		)
			return false;
		try {
			validateSchema(sqlite, session.session_id);
		} catch (error) {
			// A candidate left by another version of the product is not accepted input this version can publish: it is dropped.
			if (error instanceof SessionSchemaRejectedError) return false;
			throw error;
		}
		return Boolean(
			sqlite
				.prepare(
					"SELECT 1 FROM commands command JOIN conversation_items item ON item.item_id=command.input_item_id WHERE command.command_type='captain.send_message' LIMIT 1",
				)
				.get(),
		);
	} finally {
		sqlite.close();
	}
}
function openPrivateCandidate(
	session: SessionDbRef,
	path: string,
): SessionDbHandle {
	assertNoCaseVariantCollision(session.db_path);
	const sqlite = openSqliteDatabase(path, { journal_mode: "unchanged" });
	try {
		sqlite.exec("PRAGMA journal_mode = DELETE");
		sqlite.exec("PRAGMA synchronous = FULL");
		installOrValidateSchema(sqlite, session.session_id);
		return createSessionDbHandle(sqlite, session);
	} catch (error) {
		sqlite.close();
		throw error;
	}
}
function openPublished(
	session: SessionDbRef,
	lock: SessionLifetimeLock,
): SessionDbHandle {
	assertNoCaseVariantCollision(session.db_path);
	const sqlite = openSqliteDatabase(session.db_path, {
		journal_mode: "unchanged",
	});
	try {
		validateSchema(sqlite, session.session_id);
		enableWriteAheadLogging(sqlite);
		return createSessionDbHandle(sqlite, session, lock);
	} catch (error) {
		sqlite.close();
		throw error;
	}
}
function trashCandidate(session: SessionDbRef): void {
	const directory = dirname(candidatePath(session));
	if (!existsSync(directory)) return;
	const renamed = `${directory}-${randomUUID()}`;
	renameSync(directory, renamed);
	try {
		trashPaths([renamed]);
	} catch (error) {
		// Preserve the known recovery path if Trash could not remove the alias.
		try {
			renameSync(renamed, directory);
		} catch (restoreError) {
			throw new AggregateError(
				[error, restoreError],
				"Could not restore the draft candidate directory.",
			);
		}
		throw error;
	}
}
function removePublishedDraftDir(
	session: SessionDbRef,
	directory: string,
): void {
	const candidate = join(directory, "accepted.sqlite");
	if (existsSync(candidate)) {
		const published = statSync(session.db_path);
		const prepared = statSync(candidate);
		if (published.dev !== prepared.dev || published.ino !== prepared.ino)
			throw new Error(
				"Draft publication conflicts with an existing Session file.",
			);
	}
	rmSync(directory, { recursive: true, force: true });
}
function removePublishedCandidate(session: SessionDbRef): void {
	const directory = dirname(candidatePath(session));
	if (!existsSync(directory)) return;
	const renamed = `${directory}-${randomUUID()}`;
	renameSync(directory, renamed);
	try {
		removePublishedDraftDir(session, renamed);
	} catch (error) {
		// Preserve the known recovery path if removal could not clean the alias.
		try {
			renameSync(renamed, directory);
		} catch (restoreError) {
			throw new AggregateError(
				[error, restoreError],
				"Could not restore the draft candidate directory.",
			);
		}
		throw error;
	}
}
function cleanupPublishedCandidate(session: SessionDbRef): void {
	try {
		removePublishedCandidate(session);
	} catch {
		console.error("[nimblings] Failed to clean published draft candidate");
	}
}
function cleanupRenamedPublishedCandidates(session: SessionDbRef): void {
	const directory = dirname(dirname(candidatePath(session)));
	if (!existsSync(directory)) return;
	try {
		const published = statSync(session.db_path);
		const prefix = `${session.session_id}-`;
		for (const entry of readdirSync(directory, { withFileTypes: true })) {
			const suffix = entry.name.slice(prefix.length);
			if (
				!entry.isDirectory() ||
				!entry.name.startsWith(prefix) ||
				suffix.length !== 36 ||
				!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(suffix)
			) continue;
			const renamed = join(directory, entry.name);
			try {
				const candidate = join(renamed, "accepted.sqlite");
				if (!existsSync(candidate)) continue;
				const prepared = statSync(candidate);
				if (published.dev === prepared.dev && published.ino === prepared.ino)
					rmSync(renamed, { recursive: true, force: true });
			} catch {
				console.error("[nimblings] Failed to clean renamed published draft candidate");
			}
		}
	} catch {
		console.error("[nimblings] Failed to scan renamed published draft candidates");
	}
}
function validateUnacceptedContent(
	session: SessionDbRef,
	value: TransportConversationInput,
): TransportConversationInput {
	const content = parseTransportConversationInput(value);
	const pins: ReturnType<typeof pinStagedInputUpload>[] = [];
	try {
		parseStoredConversationInput({
			parts: content.parts.map((part) => {
				if (part.type === "text") return part;
				if (part.type === "restart_report") throw new Error("A new Session has no reopen report to attach.");
				const pin = pinStagedInputUpload(
					session,
					part.artifact_id,
					part.upload_token,
				);
				pins.push(pin);
				return storedPartForUpload(pin, part);
			}),
		});
		return content;
	} finally {
		for (const pin of pins) pin.release(false);
	}
}
/** The Session title until a generated one replaces it: the first input's first 80 characters. */
function initialTitle(content: TransportConversationInput): string {
	const text = conversationInputText(content.parts)
		.replace(/\s+/gu, " ")
		.trim();
	return text ? Array.from(text).slice(0, 80).join("") : "Image conversation";
}
function assertCaptainIdentity(conversationId: string, clientId: string): void {
	if (
		conversationId !== "conversation_captain" ||
		!clientId.trim() ||
		clientId.length > 2048
	)
		throw new Error(
			"Draft admission requires the reserved Captain conversation and an exact client command identity.",
		);
}
function fencePath(session: SessionDbRef, clientId: string): string {
	return join(
		dirname(session.db_path),
		".draft-delivery",
		session.session_id,
		`${sha256Hex(new TextEncoder().encode(clientId))}.json`,
	);
}
function readFence(
	session: SessionDbRef,
	conversationId: string,
	clientId: string,
): boolean {
	const path = fencePath(session, clientId);
	if (!existsSync(path)) return false;
	const value = JSON.parse(readFileSync(path, "utf8"));
	if (
		value.session_id !== session.session_id ||
		value.conversation_id !== conversationId ||
		value.client_command_id !== clientId
	)
		throw new Error("Draft cancellation fence identity mismatch.");
	return true;
}
function writeFence(
	session: SessionDbRef,
	conversationId: string,
	clientId: string,
): void {
	if (readFence(session, conversationId, clientId)) return;
	const path = fencePath(session, clientId);
	mkdirSync(dirname(path), { recursive: true });
	const pending = `${path}.${randomUUID()}.tmp`;
	const fd = openSync(pending, "wx", 0o600);
	try {
		writeFileSync(
			fd,
			JSON.stringify({
				session_id: session.session_id,
				conversation_id: conversationId,
				client_command_id: clientId,
			}),
		);
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	linkSync(pending, path);
	fsyncDirectory(dirname(path));
	fsyncDirectory(dirname(dirname(path)));
	fsyncDirectory(dirname(session.db_path));
	try {
		trashPaths([pending]);
	} catch (error) {
		console.error(
			"[nimblings] Failed to clean published draft cancellation fence temporary file",
			pending,
			error,
		);
	}
}
function importDraftFences(db: SessionDbHandle, session: SessionDbRef): void {
	const directory = dirname(fencePath(session, "scope"));
	if (!existsSync(directory)) return;
	for (const name of readdirSync(directory)) {
		if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
		const value = JSON.parse(readFileSync(join(directory, name), "utf8"));
		assertCaptainIdentity(value.conversation_id, value.client_command_id);
		if (readFence(session, value.conversation_id, value.client_command_id))
			cancelInputDelivery(db, value.conversation_id, value.client_command_id);
	}
}
function fsyncFile(path: string): void {
	if (!lstatSync(path).isFile())
		throw new Error("Draft publication requires a regular database file.");
	const fd = openSync(path, "r");
	try {
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}
