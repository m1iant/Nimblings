/** Closed HTTP error taxonomy. Only fixed messages declared here may cross the boundary. */
export class AppServerPublicSafeHttpError extends Error {
	readonly publicCode: "timeline_materialization_failed";

	private constructor(
		publicCode: "timeline_materialization_failed",
		message: string,
		cause: unknown,
	) {
		super(message, { cause });
		this.name = "AppServerPublicSafeHttpError";
		this.publicCode = publicCode;
	}

	static timelineMaterialization(cause: unknown): AppServerPublicSafeHttpError {
		return new AppServerPublicSafeHttpError(
			"timeline_materialization_failed",
			"Timeline materialization failed.",
			cause,
		);
	}
}

export function appServerPublicSafeHttpMessage(
	error: unknown,
): string | undefined {
	if (!(error instanceof AppServerPublicSafeHttpError)) return undefined;
	switch (error.publicCode) {
		case "timeline_materialization_failed":
			return "Timeline materialization failed.";
	}
}

/**
 * The reason, in words for the person, when the request failed because the Session's database cannot be opened by this product (another
 * schema version): it is the one open failure a person can act on (create a new Session), so it is answered as such and not as a
 * generic server error.
 */
export function appServerSessionSchemaRejection(error: unknown): string | undefined {
	if (!(error instanceof Error)) return undefined;
	const { code, reason } = error as Error & { code?: unknown; reason?: unknown };
	return code === "session_schema_rejected" && typeof reason === "string" ? reason : undefined;
}
