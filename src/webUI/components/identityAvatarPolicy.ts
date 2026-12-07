import { CAPTAIN_ICON_IDS, NIMBLING_ICON_IDS, TEAMMATE_ICON_IDS, assignedCaptainIcon, assignedNimblingIcon, displayedTeammateIcon } from "../../teammateIcons";
export const CAPTAIN_AVATAR_IDS = CAPTAIN_ICON_IDS;
export const NIMBLING_AVATAR_IDS = NIMBLING_ICON_IDS;
export const TEAMMATE_AVATAR_IDS = TEAMMATE_ICON_IDS;
export type AvatarId = typeof TEAMMATE_AVATAR_IDS[number];

export function teammateAvatarId(teammateId: string, configuredIcon?: string): typeof TEAMMATE_AVATAR_IDS[number] {
	return displayedTeammateIcon(teammateId, configuredIcon);
}

export function nimblingAvatarId(conversationId: string): typeof NIMBLING_AVATAR_IDS[number] {
	return assignedNimblingIcon(conversationId);
}

export function captainAvatarId(sessionId: string): string {
	return assignedCaptainIcon(sessionId);
}
