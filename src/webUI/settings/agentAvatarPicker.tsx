import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AvatarImage, useAgentAvatarPreferences } from "../identityAvatar";
import { CAPTAIN_AVATAR_IDS, NIMBLING_AVATAR_IDS, captainAvatarId, nimblingAvatarId } from "../components/identityAvatarPolicy";
import { qk } from "../data/queryKeys";
import { DEFAULT_MUTATION_TIMEOUT_MS } from "../data/readClient";
import { invalidateReadQueries } from "../data/readInvalidation";

export function AgentAvatarPicker({ sessionId, conversationId, kind }: {
	sessionId: string;
	conversationId: string;
	kind: "captain" | "nimbling";
}) {
	const avatars = useAgentAvatarPreferences();
	const queryClient = useQueryClient();
	const selection = useMutation({
		mutationFn: async (avatarId: string | null) => {
			const response = await fetch(`/sessions/${encodeURIComponent(sessionId)}/conversations/${encodeURIComponent(conversationId)}/avatar`, {
				method: "PATCH",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ avatar_id: avatarId }),
				signal: AbortSignal.timeout(DEFAULT_MUTATION_TIMEOUT_MS),
			});
			if (!response.ok) {
				const error = await response.json().catch(() => undefined);
				throw new Error(typeof error?.message === "string" ? error.message : "Could not save the avatar. Try again.");
			}
		},
		onSettled: () => invalidateReadQueries(queryClient, { queryKey: qk.session(sessionId), exact: true }),
	});
	const avatarId = avatars?.avatarIds?.[conversationId];
	const automatic = kind === "nimbling" ? nimblingAvatarId(conversationId) : captainAvatarId(sessionId);
	const options = kind === "nimbling" ? NIMBLING_AVATAR_IDS : CAPTAIN_AVATAR_IDS;
	return (
		<details className="agent-avatar-picker">
			<summary><AvatarImage id={avatarId ?? automatic} /> Avatar</summary>
			<div className="agent-avatar-options" role="group" aria-label={kind === "nimbling" ? "Nimbling avatar" : "Captain avatar"}>
				{options.map((id, index) => (
					<button key={id} type="button" aria-label={`Portrait ${index + 1}`}
						aria-pressed={avatarId === id} disabled={selection.isPending} onClick={() => selection.mutate(id)}>
						<AvatarImage id={id} />
					</button>
				))}
			</div>
			<button type="button" className="text-button" aria-pressed={avatarId === undefined} disabled={selection.isPending}
				onClick={() => selection.mutate(null)}>Automatic</button>
			{selection.isError ? <div role="alert">{selection.error.message}</div> : null}
		</details>
	);
}
