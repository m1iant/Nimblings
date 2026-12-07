import { StringDecoder } from "node:string_decoder";

import {
	AnsiEscapeStripper,
	SHELL_CONSOLE_OUTPUT_BYTES,
	ShellConsoleOutputBuffer,
} from "../../core";
import type { ShellOutputChunkSink, ShellOutputStreamName } from "./types";

/**
 * Routes one process's output. Every decoded chunk of either stream gets the
 * next number of a single sequence, goes to the console buffer and the live
 * sink with its color codes, and reaches the plain-text buffers (what the
 * model and readiness checks read) with escape sequences removed.
 */
export class ShellOutputRouter {
	readonly console: ShellConsoleOutputBuffer;
	private readonly decoders = {
		stdout: new StringDecoder("utf8"),
		stderr: new StringDecoder("utf8"),
	};
	private readonly strippers = {
		stdout: new AnsiEscapeStripper(),
		stderr: new AnsiEscapeStripper(),
	};
	private sequence = 0;

	constructor(
		private readonly input: {
			processRef?: string;
			sink?: ShellOutputChunkSink;
			plain: (stream: ShellOutputStreamName, text: string) => void;
			consoleBytes?: number;
			checkpoint?: import("../../core").ShellConsoleOutputState;
		},
	) {
		this.console = new ShellConsoleOutputBuffer(
			input.consoleBytes ?? SHELL_CONSOLE_OUTPUT_BYTES,
			input.checkpoint,
		);
		this.sequence = input.checkpoint?.next_sequence ?? 0;
	}

	push(stream: ShellOutputStreamName, chunk: Buffer | string): void {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
		this.route(stream, this.decoders[stream].write(buffer));
	}

	flush(): void {
		for (const stream of ["stdout", "stderr"] as const) {
			this.route(stream, this.decoders[stream].end());
			this.strippers[stream].flush();
		}
	}

	private route(stream: ShellOutputStreamName, text: string): void {
		if (text.length === 0) return;
		const sequence = this.sequence++;
		this.console.push(text, sequence);
		if (this.input.sink && this.input.processRef) {
			this.input.sink({
				process_ref: this.input.processRef,
				stream,
				sequence,
				text,
				bytes: Buffer.byteLength(text, "utf8"),
			});
		}
		const plain = this.strippers[stream].push(text);
		if (plain.length > 0) this.input.plain(stream, plain);
	}
}
