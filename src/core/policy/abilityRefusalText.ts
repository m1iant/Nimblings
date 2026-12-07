import { matchesFilePathPatternSet } from "./patternMatching";
import type { EffectiveAbilityPolicy, PatternSet } from "./abilityPolicy";

export function refusalList(values: readonly string[]): string {
	const first = values.slice(0, 8).join(", ");
	return values.length > 8 ? `${first}, and ${values.length - 8} more` : first || "none";
}

/** Show the effective allow patterns together with exclusions, without claiming every pattern is usable. */
export function allowedPatterns(patterns: PatternSet | undefined, disabled = false): string {
	if (disabled || patterns?.deny?.includes("*") || (Array.isArray(patterns?.allow) && patterns.allow.length === 0)) return "none";
	const allow = patterns?.allow === undefined || patterns.allow === "*" ? ["*"] : [...patterns.allow];
	return refusalList([...allow, ...(patterns?.deny ?? []).map(pattern => `except ${pattern}`)]);
}

type RefusalContext = { effectivePolicy: EffectiveAbilityPolicy; nodeRunId?: string; refusalContext?: string };

/** Context names describe the current Turn, never the policy layer that rejected the call. */
export function refusalSource(ctx: RefusalContext): string {
	return ctx.nodeRunId ? "this node" : ctx.refusalContext ?? "this conversation";
}

export function abilityRefusal(ctx: RefusalContext, action: string, label: string, patterns: PatternSet | undefined, disabled = false, deniedPatterns: readonly string[] = []): string {
	const source = refusalSource(ctx), allowed = allowedPatterns(patterns, disabled);
	if (deniedPatterns.length) return `Not run: ${source} does not allow you to ${action} because it matches forbidden ${label}: ${refusalList(deniedPatterns)}. Use a different target, or say what you could not do.`;
	return `Not run: ${source} does not allow you to ${action}. ${allowed === "none" ? "Do it another way or say what is missing." : `Allowed ${label} here: ${allowed}.`}`;
}

export function refusalWithAdvice(ctx: RefusalContext, action: string, advice: string): string {
	const source = refusalSource(ctx);
	return `Not run: ${source} does not allow you to ${action}. ${advice}`;
}

export function filePathRefusal(ctx: RefusalContext, action: "read" | "write" | "delete", path: string, deniedPatterns: readonly string[] = ctx.effectivePolicy.files[action]?.deny?.filter(pattern => matchesFilePathPatternSet({ allow: [pattern] }, path)) ?? []): string {
	if (deniedPatterns.length) return abilityRefusal(ctx, `${action} ${path}`, `${action} paths`, ctx.effectivePolicy.files[action], false, deniedPatterns);
	const allowed = allowedPatterns(ctx.effectivePolicy.files[action]);
	return refusalWithAdvice(ctx, `${action} ${path}`, `Allowed ${action} paths here: ${allowed}${allowed === "none" ? "; do it another way or say what is missing" : ""}.`);
}
