import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { join } from "node:path";

export type JavaHttpServerEvidenceInput = {
	workspaceDir: string;
	port?: number;
	pageText?: string;
	logRequests?: boolean;
	timeoutMs?: number;
	commandRunner?: JavaHttpServerCommandRunner;
	javaHome?: string | null;
};

export type JavaHttpServerCommandEvidence = {
	command: string[];
	exit_code: number | null;
	signal: string | null;
	stdout: string;
	stderr: string;
};

export type JavaHttpServerCommandRunner = (
	command: string[],
	input: { cwd: string; timeoutMs: number },
) => Promise<JavaHttpServerCommandEvidence>;

export type JavaHttpServerToolchainPreflightBlocker = {
	code: "javac_missing" | "java_missing" | "javac_unusable" | "java_unusable";
	message: string;
};

export type JavaHttpServerToolchainSource = "path" | "java_home";

export type JavaHttpServerToolchainExecutables = {
	source: JavaHttpServerToolchainSource;
	java_home: string | null;
	javac: string;
	java: string;
};

export type JavaHttpServerToolchainPreflightAttempt = {
	source: JavaHttpServerToolchainSource;
	java_home: string | null;
	executables: JavaHttpServerToolchainExecutables;
	status: "ready" | "blocked";
	commands: {
		javac: JavaHttpServerCommandEvidence;
		java: JavaHttpServerCommandEvidence;
	};
	blockers: JavaHttpServerToolchainPreflightBlocker[];
};

export type JavaHttpServerToolchainPreflight = {
	status: "ready" | "blocked";
	executables: JavaHttpServerToolchainExecutables | null;
	attempts: JavaHttpServerToolchainPreflightAttempt[];
	commands: {
		javac: JavaHttpServerCommandEvidence;
		java: JavaHttpServerCommandEvidence;
	};
	blockers: JavaHttpServerToolchainPreflightBlocker[];
};

export type JavaHttpServerEvidence = {
	workspace_dir: string;
	cloud_md_path: string;
	source_path: string;
	class_file_path: string;
	toolchain: JavaHttpServerToolchainPreflight;
	port: number;
	url: string;
	compile: JavaHttpServerCommandEvidence;
	probe: {
		status_code: number;
		body: string;
	};
	server: {
		pid?: number;
		stdout: string;
		stderr: string;
		stopped: boolean;
		stop_signal: "SIGTERM" | "SIGKILL" | "already_exited";
		stop_command: JavaHttpServerCommandEvidence | null;
	};
};

export function javaHttpServerShellCommand(port: number): string {
	return [
		"set -e",
		javaHttpServerSetupShellCommand(),
		`export PORT=${port}`,
		'java SimpleHttpServer "$PORT" > server.log 2>&1 &',
		"PID=$!",
		'cleanup() { kill -TERM "$PID" 2>/dev/null || true; wait "$PID" 2>/dev/null || true; echo JAVA_HTTP_SERVER_CLEANUP_OK > cleanup.log; }',
		"trap cleanup EXIT",
		"cat > .nimblings-java-http-probe.cjs <<'EOF_NODE'",
		javaHttpProbeScript(),
		"EOF_NODE",
		"node .nimblings-java-http-probe.cjs",
		"test -f response.html",
		"grep -q 'Nimblings Java ShellNode runtime' response.html",
		'i=0; while [ "$i" -lt 100 ]; do grep -q "request GET /" server.log && break; sleep 0.05; i=$((i + 1)); done',
		'grep -q "request GET /" server.log',
		"test -f SimpleHttpServer.class",
		"echo JAVA_HTTP_SERVER_RUNTIME_OK",
	].join("\n");
}

export function javaHttpServerSetupShellCommand(): string {
	return [
		"cat > nimblings.md <<'EOF_NIMBLINGS'",
		"# Test project context",
		"",
		"Create and verify a tiny Java HTTP server through Flow ShellNode.",
		"EOF_NIMBLINGS",
		"cat > SimpleHttpServer.java <<'EOF_JAVA'",
		javaServerSource({
			pageText: "Nimblings Java ShellNode runtime",
			logRequests: true,
		}).trimEnd(),
		"EOF_JAVA",
		"javac SimpleHttpServer.java",
		"test -f SimpleHttpServer.class",
		"echo JAVA_HTTP_SERVER_COMPILED",
	].join("\n");
}

export function javaHttpServerProbeShellCommand(port: number): string {
	return [
		"set -e",
		`export PORT=${port}`,
		"cat > .nimblings-java-http-probe.cjs <<'EOF_NODE'",
		javaHttpProbeScript(),
		"EOF_NODE",
		"node .nimblings-java-http-probe.cjs",
		"test -f response.html",
		"grep -q 'Nimblings Java ShellNode runtime' response.html",
		"echo JAVA_HTTP_SERVER_PROBE_OK",
	].join("\n");
}

export async function preflightJavaHttpServerToolchain(
	input: {
		cwd?: string;
		timeoutMs?: number;
		commandRunner?: JavaHttpServerCommandRunner;
		javaHome?: string | null;
	} = {},
): Promise<JavaHttpServerToolchainPreflight> {
	const timeoutMs = input.timeoutMs ?? 5000;
	const cwd = input.cwd ?? process.cwd();
	const commandRunner = input.commandRunner ?? runCommand;
	const pathAttempt = await runToolchainPreflightAttempt(
		commandRunner,
		pathToolchainExecutables(),
		{
			cwd,
			timeoutMs,
		},
	);
	const attempts = [pathAttempt];
	if (pathAttempt.status === "ready") {
		return readyToolchainPreflight(pathAttempt, attempts);
	}

	const javaHomeExecutables = javaHomeToolchainExecutables(input.javaHome);
	if (javaHomeExecutables === null) {
		return blockedToolchainPreflight(pathAttempt, attempts);
	}

	const javaHomeAttempt = await runToolchainPreflightAttempt(
		commandRunner,
		javaHomeExecutables,
		{ cwd, timeoutMs },
	);
	attempts.push(javaHomeAttempt);
	if (javaHomeAttempt.status === "ready") {
		return readyToolchainPreflight(javaHomeAttempt, attempts);
	}
	return blockedToolchainPreflight(javaHomeAttempt, attempts);
}

export async function runJavaHttpServerEvidence(
	input: JavaHttpServerEvidenceInput,
): Promise<JavaHttpServerEvidence> {
	const timeoutMs = input.timeoutMs ?? 5000;
	const commandRunner = input.commandRunner ?? runCommand;
	const toolchain = await preflightJavaHttpServerToolchain({
		timeoutMs,
		commandRunner,
		javaHome: input.javaHome,
	});
	if (toolchain.status !== "ready") {
		throw new Error(
			`Java HTTP server evidence toolchain preflight blocked: ${toolchain.blockers.map((blocker) => blocker.code).join(", ")}.`,
		);
	}
	if (toolchain.executables === null) {
		throw new Error(
			"Java HTTP server evidence preflight did not select a toolchain.",
		);
	}
	const port = input.port ?? (await findFreePort());
	const pageText = input.pageText ?? "Nimblings Java HTTP server";
	mkdirSync(input.workspaceDir, { recursive: true });

	const projectInstructionsPath = join(input.workspaceDir, "nimblings.md");
	const sourcePath = join(input.workspaceDir, "SimpleHttpServer.java");
	const classFilePath = join(input.workspaceDir, "SimpleHttpServer.class");
	const logRequests = input.logRequests ?? true;
	writeFileSync(
		projectInstructionsPath,
		"# Test project context\n\nCreate and verify a tiny Java HTTP server.\n",
	);
	writeFileSync(sourcePath, javaServerSource({ pageText, logRequests }));

	const compile = await commandRunner(
		[toolchain.executables.javac, "SimpleHttpServer.java"],
		{
			cwd: input.workspaceDir,
			timeoutMs,
		},
	);
	if (compile.exit_code !== 0) {
		throw new Error(`javac failed: ${compile.stderr || compile.stdout}`);
	}

	const server = spawn(
		toolchain.executables.java,
		["SimpleHttpServer", String(port)],
		{
			cwd: input.workspaceDir,
		},
	);
	const output = captureProcessOutput(server);
	try {
		const probe = await waitForHttpOk(`http://127.0.0.1:${port}/`, timeoutMs);
		await httpGet(`http://127.0.0.1:${port}/`);
		if (logRequests) {
			await waitForOutputText(output.stdout, "request GET /", timeoutMs);
		}
		const stop = await stopProcess(server, timeoutMs, commandRunner);
		return {
			workspace_dir: input.workspaceDir,
			cloud_md_path: projectInstructionsPath,
			source_path: sourcePath,
			class_file_path: classFilePath,
			toolchain,
			port,
			url: `http://127.0.0.1:${port}/`,
			compile,
			probe,
			server: {
				pid: server.pid,
				stdout: output.stdout(),
				stderr: output.stderr(),
				stopped: stop.stopped,
				stop_signal: stop.signal,
				stop_command: stop.command,
			},
		};
	} catch (error) {
		await stopProcess(server, timeoutMs, commandRunner).catch(() => undefined);
		throw error;
	}
}

function javaServerSource(input: {
	pageText: string;
	logRequests: boolean;
}): string {
	const escapedPageText = JSON.stringify(input.pageText);
	const logLine = input.logRequests
		? 'System.out.println("request " + exchange.getRequestMethod() + " " + exchange.getRequestURI().getPath());'
		: "";
	return `import com.sun.net.httpserver.HttpServer;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;

public class SimpleHttpServer {
  public static void main(String[] args) throws Exception {
    int port = Integer.parseInt(args[0]);
    HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", port), 0);
    server.createContext("/", exchange -> {
      ${logLine}
      String body = "<!doctype html><html><body><h1>" + ${escapedPageText} + "</h1></body></html>";
      byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
      exchange.getResponseHeaders().add("Content-Type", "text/html; charset=utf-8");
      exchange.sendResponseHeaders(200, bytes.length);
      exchange.getResponseBody().write(bytes);
      exchange.close();
    });
    server.start();
    System.out.println("READY " + port);
  }
}
`;
}

function captureProcessOutput(process: ChildProcessWithoutNullStreams): {
	stdout: () => string;
	stderr: () => string;
} {
	const stdout: string[] = [];
	const stderr: string[] = [];
	process.stdout.setEncoding("utf8");
	process.stderr.setEncoding("utf8");
	process.stdout.on("data", (chunk) => stdout.push(String(chunk)));
	process.stderr.on("data", (chunk) => stderr.push(String(chunk)));
	return {
		stdout: () => stdout.join(""),
		stderr: () => stderr.join(""),
	};
}

async function runCommand(
	command: string[],
	input: { cwd: string; timeoutMs: number },
): Promise<JavaHttpServerCommandEvidence> {
	return new Promise((resolve, reject) => {
		const child = spawn(command[0] as string, command.slice(1), {
			cwd: input.cwd,
		});
		const output = captureProcessOutput(child);
		const timeout = setTimeout(() => {
			child.kill("SIGKILL");
		}, input.timeoutMs);
		child.on("error", (error) => {
			clearTimeout(timeout);
			reject(error);
		});
		child.on("exit", (exitCode, signal) => {
			clearTimeout(timeout);
			resolve({
				command,
				exit_code: exitCode,
				signal,
				stdout: output.stdout(),
				stderr: output.stderr(),
			});
		});
	});
}

async function runToolchainCommand(
	commandRunner: JavaHttpServerCommandRunner,
	command: string[],
	input: { cwd: string; timeoutMs: number },
): Promise<JavaHttpServerCommandEvidence> {
	try {
		return await commandRunner(command, input);
	} catch (error) {
		return {
			command,
			exit_code: null,
			signal: null,
			stdout: "",
			stderr: error instanceof Error ? error.message : String(error),
		};
	}
}

async function runToolchainPreflightAttempt(
	commandRunner: JavaHttpServerCommandRunner,
	executables: JavaHttpServerToolchainExecutables,
	input: { cwd: string; timeoutMs: number },
): Promise<JavaHttpServerToolchainPreflightAttempt> {
	const javac = await runToolchainCommand(
		commandRunner,
		[executables.javac, "-version"],
		input,
	);
	const java = await runToolchainCommand(
		commandRunner,
		[executables.java, "-version"],
		input,
	);
	const blockers = [
		...toolchainBlockers("javac", javac, executables),
		...toolchainBlockers("java", java, executables),
	];
	return {
		source: executables.source,
		java_home: executables.java_home,
		executables,
		status: blockers.length === 0 ? "ready" : "blocked",
		commands: { javac, java },
		blockers,
	};
}

function pathToolchainExecutables(): JavaHttpServerToolchainExecutables {
	return {
		source: "path",
		java_home: null,
		javac: "javac",
		java: "java",
	};
}

function javaHomeToolchainExecutables(
	javaHomeInput: string | null | undefined,
): JavaHttpServerToolchainExecutables | null {
	const javaHome = (
		javaHomeInput === null ? "" : (javaHomeInput ?? process.env.JAVA_HOME ?? "")
	).trim();
	if (javaHome === "") return null;
	return {
		source: "java_home",
		java_home: javaHome,
		javac: join(javaHome, "bin", executableName("javac")),
		java: join(javaHome, "bin", executableName("java")),
	};
}

function executableName(tool: "javac" | "java"): string {
	return process.platform === "win32" ? `${tool}.exe` : tool;
}

function readyToolchainPreflight(
	attempt: JavaHttpServerToolchainPreflightAttempt,
	attempts: JavaHttpServerToolchainPreflightAttempt[],
): JavaHttpServerToolchainPreflight {
	return {
		status: "ready",
		executables: attempt.executables,
		attempts,
		commands: attempt.commands,
		blockers: [],
	};
}

function blockedToolchainPreflight(
	attempt: JavaHttpServerToolchainPreflightAttempt,
	attempts: JavaHttpServerToolchainPreflightAttempt[],
): JavaHttpServerToolchainPreflight {
	return {
		status: "blocked",
		executables: null,
		attempts,
		commands: attempt.commands,
		blockers: attempt.blockers,
	};
}

function toolchainBlockers(
	tool: "javac" | "java",
	evidence: JavaHttpServerCommandEvidence,
	executables: JavaHttpServerToolchainExecutables,
): JavaHttpServerToolchainPreflightBlocker[] {
	if (evidence.exit_code === 0) return [];
	const output = evidence.stderr || evidence.stdout;
	const sourceDescription =
		executables.source === "java_home"
			? `${tool} from JAVA_HOME (${executables[tool]})`
			: `${tool} on PATH`;
	if (evidence.exit_code === null) {
		return [
			{
				code: `${tool}_missing`,
				message: `Java HTTP server evidence requires ${sourceDescription}: ${output}`,
			},
		];
	}
	return [
		{
			code: `${tool}_unusable`,
			message: `Java HTTP server evidence ${sourceDescription} preflight failed with exit code ${evidence.exit_code}: ${output}`,
		},
	];
}

async function waitForHttpOk(
	url: string,
	timeoutMs: number,
): Promise<{ status_code: number; body: string }> {
	const startedAt = Date.now();
	let lastError: unknown;
	while (Date.now() - startedAt < timeoutMs) {
		try {
			const response = await httpGet(url);
			if (response.status_code === 200) return response;
		} catch (error) {
			lastError = error;
		}
		await delay(50);
	}
	throw new Error(
		`Timed out waiting for HTTP 200 from ${url}: ${
			lastError instanceof Error ? lastError.message : String(lastError)
		}`,
	);
}

function httpGet(url: string): Promise<{ status_code: number; body: string }> {
	return new Promise((resolve, reject) => {
		const req = request(url, (res) => {
			const chunks: Buffer[] = [];
			res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
			res.on("end", () => {
				resolve({
					status_code: res.statusCode ?? 0,
					body: Buffer.concat(chunks).toString("utf8"),
				});
			});
		});
		req.on("error", reject);
		req.end();
	});
}

function stopProcess(
	childProcess: ChildProcessWithoutNullStreams,
	timeoutMs: number,
	commandRunner: JavaHttpServerCommandRunner,
): Promise<{
	stopped: boolean;
	signal: "SIGTERM" | "SIGKILL" | "already_exited";
	command: JavaHttpServerCommandEvidence | null;
}> {
	if (childProcess.exitCode !== null || childProcess.signalCode !== null) {
		return Promise.resolve({
			stopped: true,
			signal: "already_exited",
			command: null,
		});
	}
	return stopProcessWithKillCommand(childProcess, timeoutMs, commandRunner);
}

async function stopProcessWithKillCommand(
	childProcess: ChildProcessWithoutNullStreams,
	timeoutMs: number,
	commandRunner: JavaHttpServerCommandRunner,
): Promise<{
	stopped: boolean;
	signal: "SIGTERM" | "SIGKILL";
	command: JavaHttpServerCommandEvidence | null;
}> {
	const pid = childProcess.pid;
	if (pid === undefined) {
		childProcess.kill("SIGTERM");
		const stopped = await waitForProcessExit(
			childProcess,
			Math.min(timeoutMs, 1000),
		);
		if (stopped) return { stopped: true, signal: "SIGTERM", command: null };
		childProcess.kill("SIGKILL");
		await waitForProcessExit(childProcess, Math.min(timeoutMs, 1000));
		return { stopped: true, signal: "SIGKILL", command: null };
	}

	const termCommand = await commandRunner(["kill", "-TERM", String(pid)], {
		cwd: process.cwd(),
		timeoutMs: Math.min(timeoutMs, 1000),
	});
	const termStopped = await waitForProcessExit(
		childProcess,
		Math.min(timeoutMs, 1000),
	);
	if (termStopped) {
		return { stopped: true, signal: "SIGTERM", command: termCommand };
	}

	const killCommand = await commandRunner(["kill", "-KILL", String(pid)], {
		cwd: process.cwd(),
		timeoutMs: Math.min(timeoutMs, 1000),
	});
	await waitForProcessExit(childProcess, Math.min(timeoutMs, 1000));
	return { stopped: true, signal: "SIGKILL", command: killCommand };
}

export function findFreePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.on("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			if (!address || typeof address === "string") {
				server.close(() => reject(new Error("Failed to allocate a TCP port.")));
				return;
			}
			const port = address.port;
			server.close(() => resolve(port));
		});
	});
}

function javaHttpProbeScript(): string {
	return [
		'const fs = require("node:fs");',
		'const http = require("node:http");',
		"const port = Number(process.env.PORT);",
		"function wait(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }",
		"function get() {",
		"  return new Promise((resolve, reject) => {",
		"    const req = http.request({ host: '127.0.0.1', port, path: '/', method: 'GET' }, (res) => {",
		"      const chunks = [];",
		"      res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));",
		"      res.on('end', () => resolve({ statusCode: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf8') }));",
		"    });",
		"    req.on('error', reject);",
		"    req.end();",
		"  });",
		"}",
		"(async () => {",
		"  let response;",
		"  for (let attempt = 0; attempt < 100; attempt += 1) {",
		"    try {",
		"      response = await get();",
		"      if (response.statusCode === 200) break;",
		"    } catch (_error) {}",
		"    await wait(50);",
		"  }",
		"  if (!response || response.statusCode !== 200) throw new Error('HTTP probe did not return 200.');",
		"  if (!response.body.includes('Nimblings Java ShellNode runtime')) throw new Error('Unexpected HTTP response body.');",
		"  fs.writeFileSync('response.html', response.body);",
		"  await get();",
		"})().catch((error) => { console.error(error && error.stack ? error.stack : error); process.exit(1); });",
	].join("\n");
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForOutputText(
	readOutput: () => string,
	text: string,
	timeoutMs: number,
): Promise<void> {
	const startedAt = Date.now();
	while (Date.now() - startedAt < timeoutMs) {
		if (readOutput().includes(text)) return;
		await delay(25);
	}
	throw new Error(`Timed out waiting for process output containing ${text}.`);
}

function waitForProcessExit(
	childProcess: ChildProcessWithoutNullStreams,
	timeoutMs: number,
): Promise<boolean> {
	if (childProcess.exitCode !== null || childProcess.signalCode !== null) {
		return Promise.resolve(true);
	}
	return new Promise((resolve) => {
		const timeout = setTimeout(() => {
			childProcess.off("exit", onExit);
			resolve(false);
		}, timeoutMs);
		const onExit = () => {
			clearTimeout(timeout);
			resolve(true);
		};
		childProcess.once("exit", onExit);
	});
}
