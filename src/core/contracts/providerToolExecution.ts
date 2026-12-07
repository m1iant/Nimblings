export type OpenAiHostedWebSearchFilters = Readonly<{
	allowed_domains?: readonly string[];
}>;

/**
 * A model-visible ability executed by the provider inside the current
 * ModelCall. It is deliberately distinct from a client function tool, which
 * must return a Nimblings ToolInvocation result before the model can continue.
 */
export type ProviderToolExecution = Readonly<{
	kind: "provider_hosted";
	provider_id: "openai";
	tool_type: "web_search";
	external_web_access: boolean;
	filters?: OpenAiHostedWebSearchFilters;
}>;
