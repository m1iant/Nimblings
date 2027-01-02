import { join, resolve } from "node:path";
import { inspectCodexChatGptAuth } from "../../codexAccount";
import {
	configFilePaths,
	isConfigRecord,
	readLayeredConfig,
	resolveEffectiveModelProxyForProviderStrict,
	resolveLocalOAuthAdmission,
	type ConfigFileInput,
	type ResolvedEffectiveModelProxy,
} from "../../config";
import { createModelProxyFetch } from "../../model";
import { createCodexDictationBackend } from "./codexDictationBackend";
import {
	DICTATION_MAX_AUDIO_BYTES,
	DICTATION_TIMEOUT_MS,
	DictationServiceError,
	normalizeDictationAudioMime,
	type DictationBackend,
	type DictationFetch,
	type DictationStatusDTO,
	type DictationTranscribeResultDTO,
} from "./dictationContracts";

export type DictationTranscriptionLease = {
	release(): void;
};

export type DictationService = {
	status(): Promise<DictationStatusDTO>;
	acquireTranscriptionSlot(): Promise<DictationTranscriptionLease>;
	transcribe(input: {
		contentType?: string;
		bytes: Uint8Array;
		signal?: AbortSignal;
		lease?: DictationTranscriptionLease;
	}): Promise<DictationTranscribeResultDTO>;
};

export type CreateDictationServiceInput = {
	projectRoot: string;
	globalConfigPath?: string;
	configPath?: string;
	projectLocalConfigPath?: string;
	credentialsPath?: string;
	userHome?: string;
	readEnv?: (name: string) => string | undefined;
	fetchImpl?: DictationFetch;
	backend?: DictationBackend;
	allowHostDiscovery?: boolean;
	maxConcurrent?: number;
	timeoutMs?: number;
};

type ResolvedGlobalDictationEligibility =
	| { ok: true; proxy: ResolvedEffectiveModelProxy }
	| { ok: false; status: Extract<DictationStatusDTO, { available: false }> };

function unavailableError(
	status: Extract<DictationStatusDTO, { available: false }>,
): DictationServiceError {
	switch (status.reason) {
		case "not_admitted":
			return new DictationServiceError(
				403,
				"dictation_not_admitted",
				status.message,
			);
		case "login_required":
			return new DictationServiceError(
				401,
				"dictation_login_required",
				status.message,
			);
		case "login_expired":
			return new DictationServiceError(
				401,
				"dictation_login_expired",
				status.message,
			);
		case "proxy_invalid":
			return new DictationServiceError(
				502,
				"dictation_proxy_invalid",
				status.message,
			);
		case "config_invalid":
			return new DictationServiceError(
				503,
				"dictation_config_invalid",
				status.message,
			);
		case "offline_replay":
			return new DictationServiceError(
				503,
				"dictation_unavailable",
				status.message,
			);
	}
}

function hasGlobalConfigErrors(
	layered: Awaited<ReturnType<typeof readLayeredConfig>>,
): boolean {
	if (layered.global.diagnostics.length > 0) return true;
	if (layered.credentials.diagnostics.length > 0) return true;
	return layered.diagnostics.some(
		(diag) =>
			diag.code.startsWith("global_config.") ||
			diag.code.startsWith("credentials.") ||
			diag.code.startsWith("config_home."),
	);
}

export function createDictationService(
	input: CreateDictationServiceInput,
): DictationService {
	const projectRoot = resolve(input.projectRoot);
	const allowHostDiscovery = input.allowHostDiscovery !== false;
	const paths = configFilePaths({ ...input, projectRoot });
	const readInput: ConfigFileInput = {
		projectRoot,
		...(input.userHome ? { userHome: input.userHome } : {}),
		...(input.globalConfigPath ? { globalConfigPath: paths.global } : {}),
		...(input.configPath ? { configPath: paths.project } : {}),
		...(input.projectLocalConfigPath
			? { projectLocalConfigPath: paths.projectLocal }
			: {}),
		...(input.credentialsPath ? { credentialsPath: paths.credentials } : {}),
	};
	const rawReadEnv = input.readEnv ?? ((name: string) => process.env[name]);
	const readEnv = allowHostDiscovery ? rawReadEnv : () => undefined;
	const codexHome = input.userHome ? join(input.userHome, ".codex") : undefined;
	const backend = input.backend ?? createCodexDictationBackend();
	const maxConcurrent = Math.max(1, input.maxConcurrent ?? 2);
	const timeoutMs = Math.max(100, input.timeoutMs ?? DICTATION_TIMEOUT_MS);
	let inFlight = 0;

	async function evaluateEligibility(): Promise<ResolvedGlobalDictationEligibility> {
		if (!allowHostDiscovery) {
			return {
				ok: false,
				status: {
					status: "ok",
					available: false,
					backend: null,
					reason: "offline_replay",
					message: "Voice dictation is unavailable in offline or replay mode.",
				},
			};
		}

		if (paths.homeOverlapError) {
			return {
				ok: false,
				status: {
					status: "ok",
					available: false,
					backend: null,
					reason: "config_invalid",
					message:
						"Global configuration home overlaps the workspace and cannot authorize voice dictation.",
				},
			};
		}

		const layered = await readLayeredConfig(readInput);
		if (hasGlobalConfigErrors(layered)) {
			return {
				ok: false,
				status: {
					status: "ok",
					available: false,
					backend: null,
					reason: "config_invalid",
					message:
						"Global configuration or credentials are invalid. Fix global settings before using voice dictation.",
				},
			};
		}

		const admission = resolveLocalOAuthAdmission({
			providerId: "openai",
			globalConfig: layered.globalValue,
			effectiveConfig: layered.globalValue,
			globalConfigExists: layered.global.exists,
		});
		if (!admission.admitted) {
			return {
				ok: false,
				status: {
					status: "ok",
					available: false,
					backend: null,
					reason: "not_admitted",
					message:
						"Enable Codex (ChatGPT) in Settings -> Setup Guide to use voice dictation.",
				},
			};
		}

		const globalModels = isConfigRecord(layered.globalValue)
			? layered.globalValue.models
			: undefined;
		const proxyResult = resolveEffectiveModelProxyForProviderStrict(
			globalModels,
			"openai",
		);
		if (!proxyResult.ok) {
			return {
				ok: false,
				status: {
					status: "ok",
					available: false,
					backend: null,
					reason: "proxy_invalid",
					message:
						"Global OpenAI proxy settings are invalid. Review proxy settings before using voice dictation.",
				},
			};
		}

		const authStatus = inspectCodexChatGptAuth(codexHome ? { codexHome } : {});
		if (authStatus.status !== "ready") {
			if (authStatus.reason === "access_token_expired") {
				return {
					ok: false,
					status: {
						status: "ok",
						available: false,
						backend: null,
						reason: "login_expired",
						message:
							"Codex login has expired. Run `codex login` in your terminal to restore voice dictation.",
					},
				};
			}
			return {
				ok: false,
				status: {
					status: "ok",
					available: false,
					backend: null,
					reason: "login_required",
					message:
						"Codex login was not found. Run `codex login` in your terminal to use voice dictation.",
				},
			};
		}

		return { ok: true, proxy: proxyResult.proxy };
	}

	const activeLeases = new Set<DictationTranscriptionLease>();

	function reserveSlot(): DictationTranscriptionLease {
		if (inFlight >= maxConcurrent) {
			throw new DictationServiceError(
				429,
				"dictation_busy",
				"Another voice transcription is already in progress. Wait a moment and try again.",
			);
		}
		inFlight += 1;
		let released = false;
		const lease: DictationTranscriptionLease = {
			release() {
				if (released) return;
				released = true;
				activeLeases.delete(lease);
				inFlight = Math.max(0, inFlight - 1);
			},
		};
		activeLeases.add(lease);
		return lease;
	}

	return {
		async status(): Promise<DictationStatusDTO> {
			const eligibility = await evaluateEligibility();
			if (!eligibility.ok) return eligibility.status;
			return {
				status: "ok",
				available: true,
				backend: backend.id,
				max_audio_bytes: DICTATION_MAX_AUDIO_BYTES,
			};
		},

		async acquireTranscriptionSlot(): Promise<DictationTranscriptionLease> {
			const lease = reserveSlot();
			try {
				const eligibility = await evaluateEligibility();
				if (!eligibility.ok) {
					throw unavailableError(eligibility.status);
				}
				return lease;
			} catch (error) {
				lease.release();
				throw error;
			}
		},

		async transcribe(req): Promise<DictationTranscribeResultDTO> {
			const mime = normalizeDictationAudioMime(req.contentType);
			if (!mime) {
				throw new DictationServiceError(
					415,
					"dictation_unsupported_media_type",
					"Unsupported audio format. Supported formats: audio/webm, audio/mp4, audio/ogg, audio/wav, audio/mpeg.",
				);
			}
			if (req.bytes.byteLength === 0) {
				throw new DictationServiceError(
					400,
					"dictation_audio_empty",
					"Recorded audio is empty. Try speaking a bit longer.",
				);
			}
			if (req.bytes.byteLength > DICTATION_MAX_AUDIO_BYTES) {
				throw new DictationServiceError(
					413,
					"dictation_audio_too_large",
					"Recorded audio exceeds the 10 MiB size limit.",
				);
			}
			const ownsLease = !(req.lease && activeLeases.has(req.lease));
			const lease = ownsLease ? reserveSlot() : req.lease;
			try {
				const eligibility = await evaluateEligibility();
				if (!eligibility.ok) {
					throw unavailableError(eligibility.status);
				}

				const fetchImpl =
					input.fetchImpl ??
					createModelProxyFetch(eligibility.proxy, { readEnv });

				const combinedController = new AbortController();
				const onExternalAbort = () => {
					combinedController.abort(req.signal?.reason ?? "client_aborted");
				};
				if (req.signal) {
					if (req.signal.aborted) {
						onExternalAbort();
					} else {
						req.signal.addEventListener("abort", onExternalAbort, {
							once: true,
						});
					}
				}
				const timer = setTimeout(() => {
					combinedController.abort("dictation_timeout");
				}, timeoutMs);

				try {
					const result = await backend.transcribe({
						mime,
						bytes: req.bytes,
						signal: combinedController.signal,
						...(codexHome ? { codexHome } : {}),
						fetchImpl,
					});
					return {
						status: "ok",
						text: result.text,
						backend: backend.id,
					};
				} finally {
					clearTimeout(timer);
					req.signal?.removeEventListener("abort", onExternalAbort);
				}
			} finally {
				if (ownsLease) {
					lease?.release();
				}
			}
		},
	};
}
