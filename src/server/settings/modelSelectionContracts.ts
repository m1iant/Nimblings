/** Current process configuration for future calls, never a historical ModelCall fact.
 * Teammate overrides are resolved from the current definition at read time. */
export type ModelSelectionDTO = {
	status: "available" | "unavailable";
	source: "current_configuration";
	scope: "captain" | "agent" | "flow" | "nimbling";
	provider_id: string | null;
	model_id: string | null;
	reasoning_effort: string | null;
	effort_source:
		| "conversation"
		| "teammate"
		| "role_configuration"
		| "provider_configuration"
		| "provider_default"
		| "unavailable";
	teammate_id?: string;
	unavailable_reason?: string;
	/** Current exact execution override; omitted for definition/global configuration. */
	control?: {
		session_id: string;
		conversation_id: string;
		revision: number;
		model_id: string | null;
		reasoning_effort: string | null;
		inherited: { provider_id: string | null; model_id: string | null; reasoning_effort: string | null; effort_source: ModelSelectionDTO["effort_source"] };
		editable: boolean;
		unavailable_reason?: string;
	};
};

/** Captured when the runtime is built; saving config files cannot replace it. */
export type RuntimeModelSelections = Readonly<
	Partial<Record<ModelSelectionDTO["scope"], Readonly<ModelSelectionDTO>>>
>;
