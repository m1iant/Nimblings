import { IdentityAvatar } from "../identityAvatar";
import type { GraphVisualNodeDTO } from "../../graphCanvas";
import { useReadQuery } from "../data/readQuery";
import { qk } from "../data/queryKeys";

/** The binding comes from this viewed revision; its name is the current definition. */
export function AINodeTeammate(props: {
	sessionId: string;
	node?: GraphVisualNodeDTO;
	compact?: boolean;
}) {
	const teammateId = props.node?.scope_refs.find(
		(ref) => ref.kind === "teammate",
	)?.teammate_id;
	const teammates = useReadQuery(
		qk.teammates(props.sessionId),
		({ readClient }) => readClient.teammates(props.sessionId),
		{ enabled: Boolean(teammateId) },
	);
	const data = teammates.displayData;
	const name =
		data?.status === "ok" && data.session_id === props.sessionId
			? data.teammates.find(
					(teammate) => teammate.teammate_id === teammateId,
				)?.name
			: undefined;
	const value = !props.node
		? "Unavailable"
		: !teammateId
			? "Node-specific agent"
			: (name ??
				(teammates.isLoading ? "Loading…" : "Definition unavailable"));
	return props.compact ? (
		<span className="ai-node-teammate">
			<span className="muted ai-node-teammate-label">{teammateId ? "Teammate" : "Agent"}</span>
			<IdentityAvatar teammateId={teammateId} />
			<span className="ai-node-teammate-name" title={value}>{value}</span>
		</span>
	) : (
		<div className="detail-item ai-node-teammate">
			<span>{teammateId ? "Teammate" : "Agent"}</span>
			<strong>
				<IdentityAvatar teammateId={teammateId} />
				<span className="ai-node-teammate-name" title={value}>{value}</span>
			</strong>
		</div>
	);
}
