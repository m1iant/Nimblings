/** A report about the exact interrupted Turn, before the input that opens its Conversation again. */
export function TURN_INTERRUPT_OPENING_TEXT(input: {
	turnId: string;
	openingKind: "message" | "resume";
	foregroundFlow: boolean;
	backgroundCommand: boolean;
	backgroundAgent: boolean;
}): string {
	const work = [
		...(input.backgroundCommand ? ["background commands"] : []),
		...(input.backgroundAgent ? ["background agents"] : []),
	];
	const background = work.length > 1 ? `${work.slice(0, -1).join(", ")} and ${work.at(-1)}` : work[0];
	const effect = input.foregroundFlow
		? `That ended its wait on graph.run but did not stop the FlowRun${background ? ` or the ${background} that Turn had started` : ""}.`
		: `That Turn ended.${background ? ` Interrupt did not stop the ${background} that Turn had started.` : ""}`;
	const results = input.foregroundFlow || background
		? " Any of that work still running continues, and its results arrive separately as runtime notices."
		: "";
	const ending = input.openingKind === "resume"
		? "The user chose to resume that request; continue it."
		: "Follow the user's current message.";
	return `[Runtime report, not a user message] The user interrupted your earlier Turn ${input.turnId}. ${effect}${results} ${ending}`;
}
