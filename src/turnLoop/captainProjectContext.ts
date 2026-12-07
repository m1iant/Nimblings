export type CaptainProjectContext = {
	title?: string;
	text: string;
};

type CaptainProjectContextInput = {
	sessionId: string;
	projectRoot: string;
	messageText: string;
	requestedBy: {
		actorId: string;
		conversationId?: string;
		turnId?: string;
	};
	modelCallId?: string;
};

export type CaptainProjectContextProvider = (
	input: CaptainProjectContextInput,
) =>
	| CaptainProjectContext
	| string
	| undefined
	| Promise<CaptainProjectContext | string | undefined>;
