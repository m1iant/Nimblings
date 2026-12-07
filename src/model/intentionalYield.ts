/**
 * A durable ModelCall may intentionally stop after its started event has been
 * committed while leaving the call pending. Class construction is the only
 * authority for this boundary; consumers never inspect a thrown dependency.
 */
const durableModelCallIntentionalYieldBrand = new WeakSet<object>();

export class DurableModelCallIntentionalYieldError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "DurableModelCallIntentionalYieldError";
		durableModelCallIntentionalYieldBrand.add(this);
	}
}

export function isDurableModelCallIntentionalYieldError(
	value: unknown,
): value is DurableModelCallIntentionalYieldError {
	return (
		value !== null &&
		(typeof value === "object" || typeof value === "function") &&
		durableModelCallIntentionalYieldBrand.has(value)
	);
}
