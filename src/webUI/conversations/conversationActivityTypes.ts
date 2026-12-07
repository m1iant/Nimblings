


export type ActivityPresentation = {
	label: string;
	detail?: string;
	animated: boolean;
	kind?: "thinking";
	/** The model's readable reasoning summary while it thinks, or held for a moment after. */
	summary?: ThinkingSummary;
};

/** A reasoning summary as shown: its bold heading, if any, and the newest part of its text. */
export type ThinkingSummary = { title?: string; text: string; truncated: boolean };

/** The summary the row last showed, kept so it does not vanish the moment the model moves on. */
export type HeldThinking = {
	turn_id: string;
	model_call_id?: string;
	summary: ThinkingSummary;
	last_shown_at: number;
	/** Server time of the summary's latest chunk, to tell whether reply text or a tool came after it. */
	summary_sent_at?: number;
};
