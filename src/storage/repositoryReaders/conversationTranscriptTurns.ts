import type {
	StorageTransaction,
	StorageReader,
} from "../types";
import {
	readConversationTurnAtEventSync,
} from "./conversationHistoryAtEvent";
import {
	ConversationReadInputError,
	type ConversationTurnRow,
	type ConversationTurnSqlRow,
	type NormalizedTranscriptOptions,
	readConversationTurnSync,
	turnFromRow,
	turnSelectSql,
} from "./conversations";

const MAX_RETRY_CHAIN_LENGTH = 64;

export function readBaseTurnPage(
	tx: StorageReader,
	conversationId: string,
	options: NormalizedTranscriptOptions,
): { rows: Array<{ turn_id: string; turn_ordinal: number }>; hasMore: boolean } {
	const clauses = ["conversation_id=?"];
	if (options.paging_mode === "base") clauses.push("retry_of_turn_id IS NULL");
	const params: Array<string | number> = [conversationId];
	if (options.before_turn_ordinal !== undefined) {
		clauses.push("turn_ordinal < ?");
		params.push(options.before_turn_ordinal);
	}
	if (options.from_turn_ordinal !== undefined) {
		clauses.push("turn_ordinal >= ?");
		params.push(options.from_turn_ordinal);
	}
	if (options.node_run_id) {
		clauses.push("node_run_id=?");
		params.push(options.node_run_id);
	}
	if (options.through_event_seq !== undefined) {
		clauses.push(`EXISTS (
			SELECT 1 FROM events admitted
			WHERE admitted.subject_kind='turn'
			  AND admitted.subject_id=turns.turn_id
			  AND admitted.event_type='turn.ready'
			  AND admitted.event_seq<=?
		)`);
		params.push(options.through_event_seq);
	}
	params.push(options.turn_limit + 1);
	const rows = tx.sqlite
		.prepare(`
			SELECT turn_id, turn_ordinal FROM turns
			WHERE ${clauses.join(" AND ")}
			ORDER BY turn_ordinal DESC LIMIT ?
		`)
		.all(...params) as Array<{ turn_id: string; turn_ordinal: number }>;
	return { rows, hasMore: rows.length > options.turn_limit };
}

/** Seek only the selected Turns; ancestry contributes labels, never extra page bodies. */
export function readActualTurnPage(
	tx: StorageReader,
	conversationId: string,
	selected: Array<{ turn_id: string; turn_ordinal: number }>,
	throughEventSeq?: number,
): ChainTurn[] {
	if (selected.length === 0) return [];
	const placeholders = selected.map(() => "?").join(",");
	const rows = tx.sqlite.prepare(`
		WITH RECURSIVE lineage(selected_turn_id, ancestor_turn_id, parent_turn_id, depth) AS (
			SELECT turn_id, turn_id, retry_of_turn_id, 0 FROM turns
			WHERE conversation_id=? AND turn_id IN (${placeholders})
			UNION ALL
			SELECT lineage.selected_turn_id, parent.turn_id,
			       parent.retry_of_turn_id, lineage.depth + 1
			FROM lineage JOIN turns parent
			  ON parent.turn_id=lineage.parent_turn_id AND parent.conversation_id=?
			WHERE lineage.depth < ${MAX_RETRY_CHAIN_LENGTH}
		)
		${turnSelectSql("lineage.ancestor_turn_id AS retry_captain_turn_id, lineage.depth AS retry_ordinal, lineage.parent_turn_id AS lineage_parent_turn_id,")}
		JOIN lineage ON lineage.selected_turn_id=turn_row.turn_id
		WHERE lineage.parent_turn_id IS NULL OR lineage.depth >= ${MAX_RETRY_CHAIN_LENGTH}
		ORDER BY turn_row.turn_ordinal
	`).all(conversationId, ...selected.map((row) => row.turn_id), conversationId) as Array<
		ChainTurnSqlRow & { lineage_parent_turn_id: string | null }
	>;
	if (rows.length !== selected.length) throw new Error("retry_chain_broken: conversation page");
	return rows.map((row) => {
		if (row.lineage_parent_turn_id || row.retry_ordinal >= MAX_RETRY_CHAIN_LENGTH) {
			throw new ConversationReadInputError("retry_chain_too_long",
				`Retry chain exceeds the public bound of ${MAX_RETRY_CHAIN_LENGTH}.`);
		}
		const turn = throughEventSeq === undefined ? turnFromRow(row)
			: readConversationTurnAtEventSync(tx, row.turn_id, throughEventSeq);
		if (!turn) throw new Error(`conversation_page_turn_missing: ${row.turn_id}`);
		return { turn, retry_captain_turn_id: row.retry_captain_turn_id,
			retry_ordinal: row.retry_ordinal };
	});
}

export function readRetryChains(
	tx: StorageReader,
	conversationId: string,
	baseTurnIds: string[],
	throughEventSeq?: number,
): ChainTurn[] {
	if (baseTurnIds.length === 0) return [];
	const placeholders = baseTurnIds.map(() => "?").join(",");
	if (throughEventSeq !== undefined) {
		const historicalRows = tx.sqlite
			.prepare(`
				WITH RECURSIVE selected(turn_id, retry_captain_turn_id, retry_ordinal) AS (
				  SELECT base.turn_id, base.turn_id, 0 FROM turns base
				  WHERE base.conversation_id=? AND base.turn_id IN (${placeholders})
				    AND EXISTS (
				      SELECT 1 FROM events admitted
				      WHERE admitted.subject_kind='turn'
				        AND admitted.subject_id=base.turn_id
				        AND admitted.event_type='turn.ready'
				        AND admitted.event_seq<=?
				    )
				  UNION ALL
				  SELECT retry.turn_id, selected.retry_captain_turn_id,
				         selected.retry_ordinal + 1
				  FROM turns retry JOIN selected
				    ON retry.retry_of_turn_id=selected.turn_id
				  WHERE retry.conversation_id=?
				    AND EXISTS (
				      SELECT 1 FROM events admitted
				      WHERE admitted.subject_kind='turn'
				        AND admitted.subject_id=retry.turn_id
				        AND admitted.event_type='turn.ready'
				        AND admitted.event_seq<=?
				    )
				    AND selected.retry_ordinal < ${MAX_RETRY_CHAIN_LENGTH}
				)
				SELECT selected.turn_id, selected.retry_captain_turn_id,
				       selected.retry_ordinal, turn_row.turn_ordinal
				FROM selected JOIN turns turn_row ON turn_row.turn_id=selected.turn_id
				ORDER BY turn_row.turn_ordinal
			`)
			.all(
				conversationId,
				...baseTurnIds,
				throughEventSeq,
				conversationId,
				throughEventSeq,
			) as Array<{
			turn_id: string;
			retry_captain_turn_id: string;
			retry_ordinal: number;
			turn_ordinal: number;
		}>;
		if (historicalRows.some((row) => row.retry_ordinal >= MAX_RETRY_CHAIN_LENGTH)) {
			throw new ConversationReadInputError(
				"retry_chain_too_long",
				`Retry chain exceeds the public bound of ${MAX_RETRY_CHAIN_LENGTH}.`,
			);
		}
		return historicalRows.map((row) => {
			const turn = readConversationTurnAtEventSync(
				tx,
				row.turn_id,
				throughEventSeq,
			);
			if (!turn) throw new Error(`retry_chain_history_missing: ${row.turn_id}`);
			return {
				turn,
				retry_captain_turn_id: row.retry_captain_turn_id,
				retry_ordinal: row.retry_ordinal,
			};
		});
	}
	const params: Array<string | number> = [conversationId, ...baseTurnIds, conversationId];
	const rows = tx.sqlite
		.prepare(`
			WITH RECURSIVE selected(turn_id, retry_captain_turn_id, retry_ordinal) AS (
			  SELECT turn_id, turn_id, 0 FROM turns
			  WHERE conversation_id=? AND turn_id IN (${placeholders})
			  UNION ALL
			  SELECT retry.turn_id, selected.retry_captain_turn_id,
			         selected.retry_ordinal + 1
			  FROM turns retry JOIN selected
			    ON retry.retry_of_turn_id=selected.turn_id
			  WHERE retry.conversation_id=?
			    AND selected.retry_ordinal < ${MAX_RETRY_CHAIN_LENGTH}
			)
			${turnSelectSql("selected.retry_captain_turn_id, selected.retry_ordinal,")}
			JOIN selected ON selected.turn_id=turn_row.turn_id
			ORDER BY turn_row.turn_ordinal
		`)
		.all(...params) as ChainTurnSqlRow[];
	if (rows.some((row) => row.retry_ordinal >= MAX_RETRY_CHAIN_LENGTH)) {
		throw new ConversationReadInputError(
			"retry_chain_too_long",
			`Retry chain exceeds the public bound of ${MAX_RETRY_CHAIN_LENGTH}.`,
		);
	}
	return rows.map((row) => ({
		turn: turnFromRow(row),
		retry_captain_turn_id: row.retry_captain_turn_id,
		retry_ordinal: row.retry_ordinal,
	}));
}

export function readChainForTurn(
	tx: StorageReader,
	turn: ConversationTurnRow,
	throughEventSeq?: number,
): ChainTurn[] {
	let root = turn;
	let depth = 0;
	while (root.retry_of_turn_id) {
		const parent = readConversationTurnSync(
			tx,
			root.retry_of_turn_id,
			throughEventSeq,
		);
		if (!parent || parent.conversation_id !== turn.conversation_id) {
			throw new Error(`retry_chain_broken: ${turn.turn_id}`);
		}
		root = parent;
		depth += 1;
		if (depth >= MAX_RETRY_CHAIN_LENGTH) {
			throw new ConversationReadInputError(
				"retry_chain_too_long",
				`Retry chain exceeds the public bound of ${MAX_RETRY_CHAIN_LENGTH}.`,
			);
		}
	}
	return readRetryChains(
		tx,
		turn.conversation_id,
		[root.turn_id],
		throughEventSeq,
	);
}

type ChainTurn = {
	turn: ConversationTurnRow;
	retry_captain_turn_id: string;
	retry_ordinal: number;
};

type ChainTurnSqlRow = ConversationTurnSqlRow & {
	retry_captain_turn_id: string;
	retry_ordinal: number;
};
