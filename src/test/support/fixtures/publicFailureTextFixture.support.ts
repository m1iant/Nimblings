import { USER_VISIBLE_RUNTIME_TEXT_MAX_CHARS } from "../../../core";

export type PublicFailureTextAdversary = {
	text: string;
	privateValues: readonly string[];
		credentialValues: Readonly<{
		openAiApiKey: string;
		clientSecret: string;
		awsSecretAccessKey: string;
		refreshToken: string;
		dbPassword: string;
		proxyAuthorization: string;
		sessionCookie: string;
		serviceCredential: string;
		signingKey: string;
	}>;
	rawPaths: readonly string[];
	safeMarker: string;
};

/**
 * One credential- and path-heavy persisted-failure corpus reused by Storage, direct DTO, and
 * HTTP production-writer tests. Every exit shows it as recorded: nothing is masked or
 * shortened, only cut by the display budget, with lone surrogates replaced.
 */
export function publicFailureTextAdversary(input: {
	prefix: string;
	projectRoot: string;
	dbPath: string;
}): PublicFailureTextAdversary {
	const secrets = {
		bearer: `${input.prefix}_BEARER_PRIVATE`,
		authorization: `${input.prefix}_AUTHORIZATION_PRIVATE`,
		cookie: `${input.prefix}_COOKIE_PRIVATE`,
		xApiKey: `${input.prefix}_X_API_KEY_PRIVATE`,
		inline: `${input.prefix}_INLINE_SECRET_PRIVATE`,
		openAiApiKey: `${input.prefix}_OPENAI_API_KEY_PRIVATE`,
		clientSecret: `${input.prefix}_CLIENT_SECRET_PRIVATE`,
		awsSecretAccessKey: `${input.prefix}_AWS_SECRET_ACCESS_KEY_PRIVATE`,
			refreshToken: `${input.prefix}_REFRESH_TOKEN_PRIVATE`,
			dbPassword: `${input.prefix}_DB_PASSWORD_PRIVATE`,
			proxyAuthorization: `${input.prefix}_PROXY_AUTHORIZATION_PRIVATE`,
			sessionCookie: `${input.prefix}_SESSION_COOKIE_PRIVATE`,
			serviceCredential: `${input.prefix}_SERVICE_CREDENTIAL_PRIVATE`,
			signingKey: `${input.prefix}_SIGNING_KEY_PRIVATE`,
		urlUser: `${input.prefix}_URL_USER_PRIVATE`,
		urlPassword: `${input.prefix}_URL_PASSWORD_PRIVATE`,
		urlToken: `${input.prefix}_URL_TOKEN_PRIVATE`,
		malformedUrl: `${input.prefix}_MALFORMED_URL_PRIVATE`,
		nativePath: `${input.prefix}_NATIVE_PATH_PRIVATE`,
		overBudgetTail: `${input.prefix}_OVER_BUDGET_TAIL_PRIVATE`,
	} as const;
	const privateValues = Object.values(secrets);
	const projectPath = `${input.projectRoot}/src/private/model.ts`;
	const nativePath = `/Users/private/${secrets.nativePath}/runtime.log`;
	const safeMarker = `${input.prefix}_SAFE_STATUS_MARKER`;
	const text = [
		`Failure ${safeMarker}`,
		`Bearer ${secrets.bearer}`,
		`Authorization: Basic ${secrets.authorization}`,
		`Cookie: session=${secrets.cookie}`,
		`X-Api-Key: ${secrets.xApiKey}`,
		`secret=${secrets.inline}`,
		`OPENAI_API_KEY=${secrets.openAiApiKey}`,
		`client_secret=${secrets.clientSecret}`,
		`client-secret=${secrets.clientSecret}`,
		`AWS_SECRET_ACCESS_KEY=${secrets.awsSecretAccessKey}`,
		`refresh_token=${secrets.refreshToken}`,
			`refresh-token=${secrets.refreshToken}`,
			`dbPassword=${secrets.dbPassword}`,
			`proxyAuthorization: ${secrets.proxyAuthorization}`,
			`"sessionCookie":"${secrets.sessionCookie}"`,
			`'serviceCredential'='${secrets.serviceCredential}'`,
			`AWSSecretAccessKey=${secrets.signingKey}`,
			`Provider URL https://${secrets.urlUser}:${secrets.urlPassword}@provider.example/fail?access_token=${secrets.urlToken}&dbPassword=${secrets.dbPassword}&safe=visible`,
			"Safe fields monkey=visible keyboard=visible keynote=visible tokenize=visible passwordless=visible",
		`Malformed https://bad%zz.example/${secrets.malformedUrl}`,
		`Project ${projectPath}`,
		`Database ${input.dbPath}`,
		`Native ${nativePath}`,
		`Lone high surrogate: ${String.fromCharCode(0xd800)}`,
		`Lone low surrogate: ${String.fromCharCode(0xdc00)}`,
		// Repeated astral characters force the 16K boundary to preserve complete UTF-16 pairs.
		"\u{1f680}".repeat((USER_VISIBLE_RUNTIME_TEXT_MAX_CHARS + 1_000) / 2),
		secrets.overBudgetTail,
	].join("\n");
	return {
		text,
		privateValues,
		credentialValues: {
			openAiApiKey: secrets.openAiApiKey,
			clientSecret: secrets.clientSecret,
			awsSecretAccessKey: secrets.awsSecretAccessKey,
				refreshToken: secrets.refreshToken,
				dbPassword: secrets.dbPassword,
				proxyAuthorization: secrets.proxyAuthorization,
				sessionCookie: secrets.sessionCookie,
				serviceCredential: secrets.serviceCredential,
				signingKey: secrets.signingKey,
		},
		rawPaths: [projectPath, input.dbPath, nativePath],
		safeMarker,
	};
}

export function expectPublicRuntimeValueAsRecorded(
	value: unknown,
	adversary: PublicFailureTextAdversary,
): void {
	expectPublicFailureTextAsRecorded(JSON.stringify(value), adversary);
	visitPublicStrings(value, (text, path) => {
		if (text.length > USER_VISIBLE_RUNTIME_TEXT_MAX_CHARS) {
			throw new Error(
				`Public runtime text at ${path} exceeded ${USER_VISIBLE_RUNTIME_TEXT_MAX_CHARS} characters.`,
			);
		}
		assertValidUtf16(text);
	});
}

export function assertValidUtf16(text: string): void {
	for (let index = 0; index < text.length; index += 1) {
		const unit = text.charCodeAt(index);
		if (unit >= 0xd800 && unit <= 0xdbff) {
			const next = text.charCodeAt(index + 1);
			if (!(next >= 0xdc00 && next <= 0xdfff)) {
				throw new Error("Public runtime text ends with an unpaired high surrogate.");
			}
			index += 1;
			continue;
		}
		if (unit >= 0xdc00 && unit <= 0xdfff) {
			throw new Error("Public runtime text contains an unpaired low surrogate.");
		}
	}
}

function visitPublicStrings(
	value: unknown,
	visit: (text: string, path: string) => void,
	path = "$",
): void {
	if (typeof value === "string") {
		visit(value, path);
		return;
	}
	if (!value || typeof value !== "object") return;
	if (Array.isArray(value)) {
		for (const [index, item] of value.entries())
			visitPublicStrings(item, visit, `${path}[${index}]`);
		return;
	}
	for (const [key, item] of Object.entries(value)) {
		visit(key, `${path}.[key:${key}]`);
		visitPublicStrings(item, visit, `${path}.${key}`);
	}
}

/** The credential lines at the start of the corpus appear unmasked wherever the failure is shown. */
export function expectPublicFailureTextAsRecorded(
	serialized: string,
	adversary: PublicFailureTextAdversary,
): void {
	const [bearer, authorization] = adversary.privateValues;
	for (const recorded of [`Bearer ${bearer}`, `Authorization: Basic ${authorization}`]) {
		if (!serialized.includes(recorded)) {
			throw new Error(`Public failure text does not show the recorded "${recorded}".`);
		}
	}
	if (serialized.includes("[redacted]")) {
		throw new Error("Public failure text was masked.");
	}
}
