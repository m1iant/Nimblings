/** Fail at the missing runtime coordinate instead of weakening an execution assertion. */
export function requiredInterruptValue<T>(value: T | null | undefined): T {
	if (value === undefined || value === null)
		throw new Error("Missing Interrupt runtime fixture value.");
	return value;
}
