import { describe, expect, it } from "vitest";

import {
	AnsiEscapeStripper,
	keepColorEscapesOnly,
	ShellConsoleOutputBuffer,
	shellConsoleOutputText,
	utf8ByteLength,
} from "../../../../../core";

const RED = "\u001b[31m";
const RESET = "\u001b[0m";

describe("Shell console output", () => {
	it("keeps short output whole and counts every byte", () => {
		const buffer = new ShellConsoleOutputBuffer(64);
		buffer.push("out 1\n", 0);
		buffer.push(`${RED}err 1${RESET}\n`, 1);
		expect(buffer.snapshot()).toEqual({ text: `out 1\n${RED}err 1${RESET}\n`, bytes: 6 + utf8ByteLength(`${RED}err 1${RESET}\n`), truncated: false });
		expect(buffer.state().next_sequence).toBe(2);
	});

	it("keeps head and tail of long output with the same omission line as the model text", () => {
		const buffer = new ShellConsoleOutputBuffer(20);
		for (let index = 0; index < 10; index += 1) buffer.push(`line ${index}\n`, index);
		const shown = buffer.snapshot();
		expect(shown.truncated).toBe(true);
		expect(shown.bytes).toBe(70);
		expect(shown.text).toBe("line 0\nlin\n...[truncated 50 byte(s)]...\n 8\nline 9\n");
	});

	it("never splits a character or an escape sequence at a cut", () => {
		const buffer = new ShellConsoleOutputBuffer(16);
		buffer.push(`ab${RED}xあい`, 0);
		buffer.push(`${RED}${RED}tailあ`, 1);
		const { head, tail } = buffer.state();
		expect(head.endsWith("\u001b")).toBe(false);
		expect(tail.startsWith("[")).toBe(false);
		expect(tail.startsWith("1m")).toBe(false);
		expect(utf8ByteLength(head)).toBeLessThanOrEqual(8);
		expect(utf8ByteLength(tail)).toBeLessThanOrEqual(8);
	});

	it("retains the longest mixed-width suffix at every console tail byte boundary, including lone surrogates", () => {
		const encoder = new TextEncoder();
		for (const text of ["", "ascii", "aあ😀b", "¢あ😀", "\ud800", "\udc00", "\ude00\ud83d", "a\ud800", "\ud800\ud83d\ude00"]) {
			for (let budget = 0; budget <= encoder.encode(text).byteLength; budget += 1) {
				const buffer = new ShellConsoleOutputBuffer(2 * budget);
				buffer.push("h".repeat(2 * budget + 1));
				buffer.push(text);
				let expected = "";
				let bytes = 0;
				for (const character of Array.from(text).toReversed()) {
					const width = encoder.encode(character).byteLength;
					if (bytes + width > budget) break;
					expected = character + expected;
					bytes += width;
				}
				expect(buffer.state().tail, JSON.stringify({ text, budget })).toBe(expected);
				expect(encoder.encode(buffer.state().tail).byteLength).toBe(bytes);
				expect(buffer.state().truncated).toBe(true);
				expect(buffer.snapshot().bytes).toBe(2 * budget + 1 + encoder.encode(text).byteLength);
			}
		}
	});

	it("gives the page the same text from a snapshot plus later chunks as the server's own buffer", () => {
		const chunks = Array.from({ length: 300 }, (_, index) =>
			index % 2 === 0 ? `${RED}stderr ${index}${RESET}\n` : `stdout ${index} éあ\n`);
		const server = new ShellConsoleOutputBuffer(1024);
		let snapshotAt: ReturnType<ShellConsoleOutputBuffer["state"]> | undefined;
		chunks.forEach((chunk, sequence) => {
			server.push(chunk, sequence);
			if (sequence === 120) snapshotAt = server.state();
		});
		if (!snapshotAt) throw new Error("snapshot missing");
		const page = new ShellConsoleOutputBuffer(1024, snapshotAt);
		chunks.slice(snapshotAt.next_sequence).forEach((chunk, index) => page.push(chunk, snapshotAt!.next_sequence + index));
		expect(shellConsoleOutputText(page.state())).toEqual(shellConsoleOutputText(server.state()));
		expect(page.state()).toEqual(server.state());
	});

	it("removes escape sequences for the model even when one is split across chunks", () => {
		const stripper = new AnsiEscapeStripper();
		const out = [
			stripper.push("plain \u001b[3"),
			stripper.push("1mred\u001b"),
			stripper.push("[0m done \u001b]0;title\u0007"),
			stripper.push("end\n"),
		].join("") + stripper.flush();
		expect(out).toBe("plain red done end\n");
	});

	it("keeps only color sequences for display", () => {
		expect(keepColorEscapesOnly(`\u001b]0;title\u0007${RED}red${RESET}\u001b[2K\u001b[?25lx\u001b[3`)).toBe(`${RED}red${RESET}x`);
	});
});
