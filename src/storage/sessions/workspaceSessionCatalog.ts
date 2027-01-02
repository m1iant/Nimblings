import { existsSync, lstatSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { updateConversationTitle } from "../conversations/conversationWriter";
import { countOpenReopenReportItemsSync } from "../reopening/reopenReportReader";
import {
	createSessionDbHandle,
	DURABLE_SESSION_ID_PATTERN,
	openSessionDbSync,
	lookupSessionDbRef,
} from "./sessionDb";
import { openReadonlySqliteDatabase } from "../sqlite/connection";
import { SessionSchemaRejectedError, validateSchema } from "../sqlite/schema/schemaInstaller";
import type { SessionDbHandle, StorageTransaction, StorageReader } from "../types";

export type WorkspaceSessionStorageOptions = {
	project_root: string;
	state_dir?: string;
	allowWalSidecars?: boolean;
	getOpenDb?: (sessionId: string) => SessionDbHandle | undefined;
};
export type WorkspaceSessionSummary = {
	session_id: string;
	title: string;
	session_status: "open" | "needs_recovery";
	captain_conversation_id?: string;
	captain_conversation_title?: string;
	updated_at: string;
	conversation_count: number;
	flow_run_count: number;
	active_flow_run_count: number;
	needs_recovery_flow_run_count: number;
	interrupted_flow_run_count: number;
	/** Null when no already-loaded Session handle is available; never open one for this count. */
	reopen_report_open_item_count: number | null;
	/**
	 * Set only on a Session whose database this product cannot open (its schema differs from the current schema): why, in words
	 * for the person. The row lists the Session so it does not look lost, and it cannot be opened; history counts are zero and the report count is unknown.
	 */
	unopenable_reason?: string;
};

export function createWorkspaceSessionCatalog(
	options: WorkspaceSessionStorageOptions,
) {
	function read<T>(
		sessionId: string,
		reader: (tx: StorageTransaction, alreadyLoaded: boolean) => T,
	): T | undefined {
		const session = lookupSessionDbRef({ ...options, session_id: sessionId });
		const opened = options.getOpenDb?.(sessionId);
		if (opened) return opened.transaction(tx => reader(tx, true));
		if (!session || !existsSync(session.db_path)) return undefined;
		const stat = lstatSync(session.db_path);
		if (!stat.isFile() || stat.isSymbolicLink())
			throw new Error("Session catalog requires a normalized regular file.");
		const sqlite = openReadonlySqliteDatabase(session.db_path, options.allowWalSidecars);
		const db = createSessionDbHandle(sqlite, session);
		try {
			return db.transaction(tx => {
				validateSchema(sqlite, sessionId);
				return reader(tx, false);
			});
		} finally {
			db.close();
		}
	}
	return {
		read,
		list(): WorkspaceSessionSummary[] {
			const ref = lookupSessionDbRef({ ...options, session_id: "catalog" });
			if (!ref) return [];
			const directory = dirname(ref.db_path);
			if (!existsSync(directory)) return [];
			return readdirSync(directory)
				.filter(
					(name) =>
						name.endsWith(".sqlite") &&
						DURABLE_SESSION_ID_PATTERN.test(name.slice(0, -7)) &&
						lstatSync(join(directory, name)).isFile(),
				)
				.flatMap((name) => {
					// A database with a different schema is not history this product can read. It is listed as a row that
					// cannot be opened and says why, so the Session does not look lost; it does not fail the whole listing.
					let value: WorkspaceSessionSummary | undefined;
					try {
						value = read(name.slice(0, -7), readWorkspaceSessionSummarySync);
					} catch (error) {
						if (error instanceof SessionSchemaRejectedError) return [unopenableSummary(name.slice(0, -7), join(directory, name), error.reason)];
						throw error;
					}
					return value ? [value] : [];
				})
				.sort(
					(a, b) =>
						b.updated_at.localeCompare(a.updated_at) ||
						a.session_id.localeCompare(b.session_id),
				);
		},
		rename(
			sessionId: string,
			title: string,
		): WorkspaceSessionSummary | undefined {
			const name = title.trim();
			if (!name || name.length > 200)
				throw new Error("Session name must contain 1–200 characters.");
			const session = lookupSessionDbRef({ ...options, session_id: sessionId });
			const current = options.getOpenDb?.(sessionId);
			if (!current && (!session || !existsSync(session.db_path))) return undefined;
			const db =
				current ??
				openSessionDbSync({
					...options,
					session_id: sessionId,
					create_if_missing: false,
				}).db;
			try {
				const summary = db.transaction(tx => readWorkspaceSessionSummarySync(tx, !!current));
				if (!summary.captain_conversation_id)
					throw new Error("Session has no Captain Conversation to rename.");
				updateConversationTitle(db, summary.captain_conversation_id, name);
				return db.transaction(tx => readWorkspaceSessionSummarySync(tx, !!current));
			} finally {
				if (!current) db.close();
			}
		},
	};
}

function unopenableSummary(sessionId: string, path: string, reason: string): WorkspaceSessionSummary {
	return {
		session_id: sessionId,
		title: `Session ${sessionId}`,
		session_status: "open",
		updated_at: lstatSync(path).mtime.toISOString(),
		conversation_count: 0,
		flow_run_count: 0,
		active_flow_run_count: 0,
		needs_recovery_flow_run_count: 0,
		interrupted_flow_run_count: 0,
		reopen_report_open_item_count: null,
		unopenable_reason: reason,
	};
}

export function readWorkspaceSessionSummarySync(
	tx: StorageReader,
	alreadyLoaded: boolean,
): WorkspaceSessionSummary {
	const captainConversation = tx.sqlite
		.prepare(`SELECT conversation.conversation_id,conversation.title
		FROM conversations conversation JOIN actors actor ON actor.actor_id=conversation.owner_actor_id
		WHERE actor.actor_kind='captain' ORDER BY conversation.created_at DESC,conversation.conversation_id DESC LIMIT 1`)
		.get() as { conversation_id: string; title: string } | undefined;
	const conversations = tx.sqlite
		.prepare(
			"SELECT COUNT(*) AS count,MAX(COALESCE(closed_at,created_at)) AS updated_at FROM conversations",
		)
		.get() as { count: number; updated_at: string | null };
	const flowRuns = tx.sqlite
		.prepare(`SELECT COUNT(*) AS count,
		COALESCE(SUM(status NOT IN ('succeeded','failed','cancelled','interrupted')),0) AS active,
		COALESCE(SUM(status='interrupted'),0) AS interrupted,
		MAX(COALESCE(terminal_at,started_at,created_at)) AS updated_at FROM flow_runs`)
		.get() as {
		count: number;
		active: number;
		interrupted: number;
		updated_at: string | null;
	};
	const metadata = tx.sqlite
		.prepare("SELECT created_at FROM storage_metadata")
		.get() as { created_at: string };
	const event = tx.sqlite
		.prepare("SELECT occurred_at FROM events ORDER BY event_seq DESC LIMIT 1")
		.get() as { occurred_at: string } | undefined;
	const updated =
		[
			metadata.created_at,
			event?.occurred_at ?? "",
			conversations.updated_at ?? "",
			flowRuns.updated_at ?? "",
		]
			.sort()
			.at(-1) ?? "1970-01-01T00:00:00.000Z";
	return {
		session_id: tx.session.session_id,
		title: captainConversation?.title ?? `Session ${tx.session.session_id}`,
		session_status:
			flowRuns.interrupted ? "needs_recovery" : "open",
		...(captainConversation
			? {
					captain_conversation_id: captainConversation.conversation_id,
					captain_conversation_title: captainConversation.title,
				}
			: {}),
		updated_at: updated,
		conversation_count: conversations.count,
		flow_run_count: flowRuns.count,
		active_flow_run_count: flowRuns.active,
		needs_recovery_flow_run_count: 0,
		interrupted_flow_run_count: flowRuns.interrupted,
		reopen_report_open_item_count: alreadyLoaded ? countOpenReopenReportItemsSync(tx) : null,
	};
}
