export type ModelProviderEnvReader = (envName: string) => string | undefined;
export type ModelProviderFetch = (
	input: string | URL,
	init?: RequestInit,
) => Promise<Response>;
export type ModelProviderClock = () => number;
