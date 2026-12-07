/** One provider reasoning item as stored and replayed by Nimblings. */
export type ReasoningItemSnapshot = {
	/** Provider item id (OpenAI `rs_…`); replayed verbatim with the encrypted content. */
	item_id: string;
	summary: string[];
	encrypted_content?: string;
	provider_id: string;
	model_id: string;
};
