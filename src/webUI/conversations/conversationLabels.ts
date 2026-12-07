import type {
	ActorElementPageDTO,
	ConversationPageDTO,
	ElementPageBodyDTO,
	CaptainPageDTO,
} from "../../server";

function displayActorKind(actorKind: string): string {
	const labels: Record<string, string> = {
		captain: "Captain agent",
		flow: "FlowRun agent",
		ordinary: "Ordinary agent",
		teammate: "Teammate agent",
		nimbling: "Nimbling",
		child: "Agent",
		subagent: "Agent",
	};
	return labels[actorKind] ?? "Agent";
}

/** Numbered Nimbling titles already saved in a Session use the same casing in the WebUI. */
export function displayNimblingName(name: string): string {
	return name.replace(/^nimbling(?=$| [0-9]+$)/u, "Nimbling");
}

function aiNodeComposerPlaceholder(): string {
	return "Send guidance to this AINode";
}

function isConversationBody(
	body: ElementPageBodyDTO,
): body is ConversationPageDTO {
	return (
		"status" in body &&
		body.status === "ok" &&
		"kind" in body &&
		body.kind === "conversation"
	);
}

function isActorBody(body: ElementPageBodyDTO): body is ActorElementPageDTO {
	return "kind" in body && body.kind === "actor";
}

function isCaptainBody(body: ElementPageBodyDTO): body is CaptainPageDTO {
	return "kind" in body && body.kind === "captain_agent";
}

export {
	aiNodeComposerPlaceholder,
	displayActorKind,
	isActorBody,
	isConversationBody,
	isCaptainBody,
};
