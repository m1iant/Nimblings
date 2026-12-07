import { createContext, useCallback, useContext, useMemo, type ReactNode } from "react";
import type { SessionPageDTO, TeammateSummaryDTO } from "../server";
import { useReadQuery } from "./data/readQuery";
import { qk } from "./data/queryKeys";
import { CAPTAIN_AVATAR_IDS, NIMBLING_AVATAR_IDS, TEAMMATE_AVATAR_IDS, captainAvatarId, teammateAvatarId, nimblingAvatarId, type AvatarId } from "./components/identityAvatarPolicy";
import "./identity-avatar.css";

const sheetColumns = 4;
const teammateSheets = [
	new URL("./assets/teammateAvatars/sheets/01.png", import.meta.url).href,
	new URL("./assets/teammateAvatars/sheets/02.png", import.meta.url).href,
	new URL("./assets/teammateAvatars/sheets/03.png", import.meta.url).href,
];
const nimblingSheet = new URL("./assets/nimblingAvatars/nimbling-avatars.png", import.meta.url).href;
const captainSheet = new URL("./assets/captainAvatars/felt-navigators.png", import.meta.url).href;
const AgentAvatarContext = createContext<{
	sessionId: string;
	captainConversationId?: string;
	avatarIds?: SessionPageDTO["conversation_avatar_ids"];
} | undefined>(undefined);

const TeammatesContext = createContext<{
	teammates: ReadonlyMap<string, TeammateSummaryDTO>;
	loaded: boolean;
}>({ teammates: new Map(), loaded: false });

/** One registry subscription for all identity marks in a workspace, including Graph nodes. */
export function IdentityAvatarProvider(props: {
	sessionId: string;
	captainConversationId?: string;
	avatarIds?: SessionPageDTO["conversation_avatar_ids"];
	children?: ReactNode;
}) {
	const avatars = useMemo(() => ({
		sessionId: props.sessionId,
		captainConversationId: props.captainConversationId,
		avatarIds: props.avatarIds,
	}), [props.sessionId, props.captainConversationId, props.avatarIds]);
	const query = useReadQuery(qk.teammates(props.sessionId), ({ readClient }) => readClient.teammates(props.sessionId));
	const data = query.displayData;
	// A later read can become pending again; keep the fallback once this registry has answered or failed.
	const loaded = query.isFetched;
	const value = useMemo(() => ({ loaded, teammates: new Map(data?.status === "ok" && data.session_id === props.sessionId
		? data.teammates.map(teammate => [teammate.teammate_id, teammate] as const) : []) }), [data, props.sessionId, loaded]);
	return <TeammatesContext.Provider value={value}>
		<AgentAvatarContext.Provider value={avatars}>{props.children}</AgentAvatarContext.Provider>
	</TeammatesContext.Provider>;
}

export function useAgentAvatarPreferences() {
	return useContext(AgentAvatarContext);
}

export function IdentityAvatar(props: {
	captainSessionId?: string;
	teammateId?: string;
	icon?: string;
	/** The immutable, randomly generated ID assigned when a Nimbling's Conversation is created. */
	nimblingConversationId?: string;
	/** The name hovering shows, where the caller knows it better than the registry (a Nimbling's own label). */
	name?: string;
	className?: string;
}) {
	const { teammates: teammates, loaded } = useContext(TeammatesContext);
	const avatars = useAgentAvatarPreferences();
	if (props.captainSessionId) {
		const selected = avatars?.sessionId === props.captainSessionId && avatars.captainConversationId
			? avatars.avatarIds?.[avatars.captainConversationId] : undefined;
		return <AvatarImage id={selected ?? captainAvatarId(props.captainSessionId)} className={props.className} name={props.name ?? "Captain"} />;
	}
	const teammate = props.teammateId ? teammates.get(props.teammateId) : undefined;
	if (props.teammateId && !teammate && !props.icon && !loaded) {
		return <span className={`identity-avatar identity-avatar-placeholder${props.className ? ` ${props.className}` : ""}`} aria-hidden="true" />;
	}
	const id = props.teammateId ? teammateAvatarId(props.teammateId, props.icon ?? teammate?.ui?.icon)
		: props.nimblingConversationId ? avatars?.avatarIds?.[props.nimblingConversationId] ?? nimblingAvatarId(props.nimblingConversationId) : undefined;
	// Hovering the icon names who it stands for.
	const name = props.name ?? (props.teammateId ? teammate?.name : props.nimblingConversationId ? "Nimbling" : undefined);
	return id ? <AvatarImage id={id} className={props.className} name={name} /> : null;
}

export function AvatarImage({ id, className, name }: { id: AvatarId; className?: string; name?: string }) {
	const captainIndex = CAPTAIN_AVATAR_IDS.indexOf(id);
	const nimblingIndex = NIMBLING_AVATAR_IDS.findIndex(avatar => avatar === id);
	const cellsPerSheet = sheetColumns * sheetColumns;
	// The artwork follows the catalog order from left to right, then top to bottom.
	const index = captainIndex >= 0 ? captainIndex : nimblingIndex >= 0 ? nimblingIndex : TEAMMATE_AVATAR_IDS.indexOf(id);
	const source = captainIndex >= 0 ? captainSheet : nimblingIndex >= 0 ? nimblingSheet : teammateSheets[Math.floor(index / cellsPerSheet)];
	const cell = index % cellsPerSheet;
	const column = cell % sheetColumns;
	const row = Math.floor(cell / sheetColumns);
	return (
		<span className={`identity-avatar${className ? ` ${className}` : ""}`} data-avatar-id={id} title={name} aria-hidden="true">
			<img className="identity-avatar-sheet" src={source} alt="" draggable={false} decoding="async"
				style={{ left: `${-column * 100}%`, top: `${-row * 100}%` }} />
		</span>
	);
}

/** A Teammate's current name, or undefined until the registry has it. */
export function useTeammateName(teammateId: string | undefined): string | undefined {
	const { teammates: teammates } = useContext(TeammatesContext);
	return teammateId ? teammates.get(teammateId)?.name : undefined;
}

/** A standalone portrait for embedding in a downloaded Graph SVG. */
export function useTeammateAvatarSource(): (teammateId: string) => string {
	const { teammates: teammates } = useContext(TeammatesContext);
	return useCallback((teammateId: string) => {
		const id = teammateAvatarId(teammateId, teammates.get(teammateId)?.ui?.icon);
		return new URL(`./assets/teammateAvatars/ui/${id}.webp`, import.meta.url).href;
	}, [teammates]);
}
