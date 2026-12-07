import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
	commandClient,
	createClientCommandId,
	type TeammateCreateCommandInput,
	type TeammateUpdateCommandInput,
} from "../data/commandClient";
import type { CommandResultDTO } from "../../core";
import { workspaceTeammateKeys, workspaceClient } from "../navigation/workspaceClient";

export type TeammateCreateDefinitionInput = Omit<
	TeammateCreateCommandInput,
	"sessionId"
>;
type TeammateUpdateDefinitionInput = Omit<
	TeammateUpdateCommandInput,
	"sessionId"
>;
type Completion = { teammate_id?: string };
function completed(result: CommandResultDTO): Completion {
	if (result.status !== "completed")
		throw new Error(
			"The change has not been confirmed. Retry the original request.",
		);
	return {
		teammate_id:
			result.result_ref?.kind === "teammate"
				? result.result_ref.teammate_id
				: undefined,
	};
}
function definition(
	input: TeammateCreateDefinitionInput | TeammateUpdateDefinitionInput,
) {
	return {
		name: input.name,
		description: input.description,
		prompt: input.prompt,
		tags: input.tags,
		ui: input.ui,
		maxTurns: input.maxTurns,
		model: input.model,
		reasoningEffort: input.reasoningEffort,
		defaultAbilityRequest: input.defaultAbilityRequest,
	};
}
function useDefinitionMutation<T>(run: (input: T) => Promise<Completion>) {
	const client = useQueryClient();
	return useMutation({
		mutationFn: run,
		onSuccess: async () => {
			await Promise.all([
				client.invalidateQueries({ queryKey: workspaceTeammateKeys.all }),
				client.invalidateQueries({
					predicate: (query) =>
						query.queryKey[0] === "read" &&
						["teammates", "teammate", "tree", "conversation", "element", "model-selection"].includes(
							String(query.queryKey[2]),
						),
				}),
			]);
		},
	});
}
export function useCreateTeammateDefinition(sessionId?: string) {
	return useDefinitionMutation((input: TeammateCreateDefinitionInput) =>
		sessionId
			? commandClient.createTeammate({ ...input, sessionId }).then(completed)
			: workspaceClient.teammateMutation({
					action: "create",
					clientCommandId: input.clientCommandId ?? createClientCommandId(),
					teammate: definition(input),
				}),
	);
}
export function useUpdateTeammateDefinition(sessionId?: string) {
	return useDefinitionMutation((input: TeammateUpdateDefinitionInput) =>
		sessionId
			? commandClient.updateTeammate({ ...input, sessionId }).then(completed)
			: workspaceClient.teammateMutation({
					action: "update",
					clientCommandId: input.clientCommandId ?? createClientCommandId(),
					teammateId: input.teammateId,
					teammate: definition(input),
				}),
	);
}
export function useDeleteTeammateDefinition(sessionId?: string) {
	return useDefinitionMutation(
		(input: { teammateId: string; clientCommandId?: string }) =>
			sessionId
				? commandClient.deleteTeammate({ ...input, sessionId }).then(completed)
				: workspaceClient.teammateMutation({
						action: "delete",
						clientCommandId: input.clientCommandId ?? createClientCommandId(),
						teammateId: input.teammateId,
					}),
	);
}
export function useRefreshTeammateDefinitions(sessionId?: string) {
	return useDefinitionMutation((ignoredInput: undefined) =>
		sessionId
			? commandClient
					.refreshTeammate({ sessionId, mode: "read_only_diagnostics" })
					.then(completed)
			: workspaceClient.teammateMutation({
					action: "refresh",
					clientCommandId: createClientCommandId(),
				}),
	);
}
