import {
	CODEX_CHATGPT_BACKEND_BASE_URL,
	resolveCodexChatGptAuth,
} from "../../../model";

export type LlmAuthSmokeProvider = "codex" | "claude-code";

export type LlmAuthSmokeCommand = {
	provider: LlmAuthSmokeProvider;
	model: string;
	prompt: string;
	max_output_tokens: number;
	allow_live_provider_call: boolean;
	dry_run?: boolean;
};

export type LlmAuthSmokeResult = {
	provider: LlmAuthSmokeProvider;
	status: "ready" | "completed";
	model: string;
	auth: Record<string, unknown>;
	text?: string;
};




const DEFAULT_PROMPTS: Record<LlmAuthSmokeProvider, string> = {
	codex: "Reply with exactly: nimblings codex auth ok",
	"claude-code": "Reply with exactly: nimblings claude auth ok",
};

const DEFAULT_MODELS: Record<LlmAuthSmokeProvider, string> = {
	codex: "gpt-5.4",
	"claude-code": "claude-sonnet-4-6",
};

export async function runLlmAuthSmoke(
	command: LlmAuthSmokeCommand,
): Promise<LlmAuthSmokeResult> {
	if (!command.allow_live_provider_call && !command.dry_run) {
		throw new Error(
			"LLM auth smoke requires --allow-live-provider-call for live requests.",
		);
	}
	if (command.provider === "codex") return runCodexAuthSmoke(command);
	return runClaudeCodeAuthSmoke(command);
}

export function parseLlmAuthSmokeCommand(
	argv: readonly string[],
): LlmAuthSmokeCommand {
	let provider: LlmAuthSmokeProvider | undefined;
	let model: string | undefined;
	let prompt: string | undefined;
	let maxOutputTokens = 64;
	let allowLiveProviderCall = false;
	let dryRun = false;
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === "--provider") {
			provider = parseProvider(readOptionValue(argv, index, arg));
			index += 1;
			continue;
		}
		if (arg === "--model") {
			model = readOptionValue(argv, index, arg);
			index += 1;
			continue;
		}
		if (arg === "--prompt") {
			prompt = readOptionValue(argv, index, arg);
			index += 1;
			continue;
		}
		if (arg === "--max-output-tokens") {
			maxOutputTokens = parsePositiveInteger(
				readOptionValue(argv, index, arg),
				arg,
			);
			index += 1;
			continue;
		}
		if (arg === "--allow-live-provider-call") {
			allowLiveProviderCall = true;
			continue;
		}
		if (arg === "--dry-run") {
			dryRun = true;
			continue;
		}
		throw new Error(`Unknown LLM auth smoke option: ${arg}`);
	}
	if (!provider) {
		throw new Error("LLM auth smoke requires --provider codex|claude-code.");
	}
	return {
		provider,
		model: model ?? DEFAULT_MODELS[provider],
		prompt: prompt ?? DEFAULT_PROMPTS[provider],
		max_output_tokens: maxOutputTokens,
		allow_live_provider_call: allowLiveProviderCall,
		...(dryRun ? { dry_run: true } : {}),
	};
}

async function runCodexAuthSmoke(
	command: LlmAuthSmokeCommand,
): Promise<LlmAuthSmokeResult> {
	const resolved = await resolveCodexChatGptAuth();
	if (!resolved.ok) {
		throw new Error(
			`${resolved.message} ${resolved.recoveryHint ?? ""}`.trim(),
		);
	}
	const auth = {
		source: "codex_chatgpt_auth_json",
		codex_home: resolved.auth.codexHome,
		auth_file_path: resolved.auth.authFilePath,
		account_id_present: Boolean(resolved.auth.accountId),
		is_fedramp_account: resolved.auth.isFedrampAccount,
		refreshed: resolved.auth.refreshed,
	};
	if (command.dry_run) {
		return {
			provider: command.provider,
			status: "ready",
			model: command.model,
			auth,
		};
	}

	const headers: Record<string, string> = {
		authorization: `Bearer ${resolved.auth.accessToken}`,
		"content-type": "application/json",
		accept: "text/event-stream",
	};
	if (resolved.auth.accountId) {
		headers["ChatGPT-Account-ID"] = resolved.auth.accountId;
	}
	if (resolved.auth.isFedrampAccount) {
		headers["X-OpenAI-Fedramp"] = "true";
	}
	const response = await fetch(`${CODEX_CHATGPT_BACKEND_BASE_URL}/responses`, {
		method: "POST",
		headers,
		body: JSON.stringify({
			model: command.model,
			instructions:
				"You are a concise smoke-test assistant. Follow the user request exactly.",
			input: [{ role: "user", content: command.prompt }],
			store: false,
			stream: true,
		}),
	});
	await requireOkResponse(response, "Codex ChatGPT Responses API");
	return {
		provider: command.provider,
		status: "completed",
		model: command.model,
		auth,
		text: await collectOpenAiResponseText(response.body),
	};
}

async function runClaudeCodeAuthSmoke(
	command: LlmAuthSmokeCommand,
): Promise<LlmAuthSmokeResult> {
	if (command.dry_run) {
		return {
			provider: command.provider,
			status: "ready",
			model: command.model,
			auth: {
				source: "claude_code_oauth",
				available: false,
				reason:
					"Claude Code OAuth smoke is disabled in the standalone Nimblings project.",
			},
		};
	}
	throw new Error(
		"Claude Code OAuth smoke is disabled in the standalone Nimblings project. Use --provider codex or add a Nimblings-owned Claude adapter.",
	);
}

async function requireOkResponse(
	response: Response,
	label: string,
): Promise<void> {
	if (response.ok) return;
	const body = await response.text();
	throw new Error(`${label} returned HTTP ${response.status}: ${body}`);
}

async function collectOpenAiResponseText(
	body: ReadableStream<Uint8Array> | null,
): Promise<string> {
	let text = "";
	for await (const event of readSseJsonEvents(body)) {
		if (event === "[DONE]" || !isRecord(event)) continue;
		if (
			event.type === "response.output_text.delta" &&
			typeof event.delta === "string"
		) {
			text += event.delta;
		}
	}
	return text;
}


async function* readSseJsonEvents(
	body: ReadableStream<Uint8Array> | null,
): AsyncIterable<unknown | "[DONE]"> {
	if (!body) return;
	const decoder = new TextDecoder();
	const reader = body.getReader();
	let buffer = "";
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			const records = buffer.split(/\r?\n\r?\n/g);
			buffer = records.pop() ?? "";
			for (const record of records) yield parseSseRecord(record);
		}
		buffer += decoder.decode();
		if (buffer.trim()) yield parseSseRecord(buffer);
	} finally {
		reader.releaseLock();
	}
}

function parseSseRecord(record: string): unknown | "[DONE]" {
	const data = record
		.split(/\r?\n/g)
		.filter((line) => line.startsWith("data:"))
		.map((line) => line.slice("data:".length).trimStart())
		.join("\n")
		.trim();
	if (data === "[DONE]") return "[DONE]";
	if (!data) return {};
	return JSON.parse(data) as unknown;
}

function readOptionValue(
	argv: readonly string[],
	index: number,
	option: string,
): string {
	const value = argv[index + 1];
	if (!value?.trim() || value.startsWith("--")) {
		throw new Error(`LLM auth smoke requires a value for ${option}.`);
	}
	return value;
}

function parseProvider(value: string): LlmAuthSmokeProvider {
	if (value === "codex" || value === "claude-code") return value;
	throw new Error("LLM auth smoke --provider must be codex or claude-code.");
}

function parsePositiveInteger(value: string, option: string): number {
	const parsed = Number(value);
	if (!Number.isInteger(parsed) || parsed <= 0) {
		throw new Error(`LLM auth smoke ${option} must be a positive integer.`);
	}
	return parsed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function main() {
	const result = await runLlmAuthSmoke(
		parseLlmAuthSmokeCommand(process.argv.slice(2)),
	);
	process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (process.argv[1]?.endsWith("llm-auth-smoke.ts")) {
	main().catch((error) => {
		process.stderr.write(
			`${error instanceof Error ? error.message : String(error)}\n`,
		);
		process.exitCode = 1;
	});
}
