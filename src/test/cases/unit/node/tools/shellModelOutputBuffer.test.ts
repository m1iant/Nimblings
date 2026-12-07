import { describe, expect, it } from "vitest";
import { ShellModelOutputBuffer } from "../../../../../tools/shell/modelOutputBuffer";

const source = (text: string) => text.replace(/\n\.\.\.\[truncated \d+ byte\(s\)\]\.\.\.\n/g, "");

describe("model shell output limits", () => {
	it("checkpoint keeps bounded UTF-8 stream positions and appends without replaying old chunks", () => {
		const uninterrupted = new ShellModelOutputBuffer(30, { max_stdout_bytes: 17, max_stderr_bytes: 9 });
		uninterrupted.push("stdout", "かきくけこさし");
		uninterrupted.push("stderr", "error:123456789");
		const restored = ShellModelOutputBuffer.fromCheckpoint(JSON.parse(JSON.stringify(uninterrupted.checkpoint())));
		expect(restored.snapshot()).toEqual(uninterrupted.snapshot());
		for (const output of [uninterrupted, restored]) { output.push("stdout", "すせそ"); output.push("stderr", "new"); }
		expect(restored.snapshot()).toEqual(uninterrupted.snapshot());
	});

	it("honors the 14,000-byte stdout request even when the default stderr allowance is larger", () => {
		const output = new ShellModelOutputBuffer(40 * 1024, { max_stdout_bytes: 14_000, max_stderr_bytes: 64 * 1024 });
		output.push("stdout", `${"a".repeat(66_687)}END!!`);
		const result = output.snapshot();
		expect(result).toMatchObject({ bytes: 66_692, truncated: true });
		expect(Buffer.byteLength(source(result.text))).toBe(14_000);
		expect(result.text).toContain("END!!");
	});

	it("bounds streams independently without discarding the other stream, preserving their arrival order", () => {
		const output = new ShellModelOutputBuffer(100, { max_stdout_bytes: 6, max_stderr_bytes: 4 });
		output.push("stdout", "abcde");
		output.push("stderr", "12345");
		output.push("stdout", "fghij");
		output.push("stderr", "67890");
		expect(source(output.snapshot().text)).toBe("abc12hij90");
		expect(output.snapshot().bytes).toBe(20);
	});

	it("also applies the combined head/tail ceiling", () => {
		const output = new ShellModelOutputBuffer(8, { max_stdout_bytes: 20, max_stderr_bytes: 20 });
		output.push("stdout", "abcdef");
		output.push("stderr", "123456");
		expect(source(output.snapshot().text)).toBe("abcd3456");
	});

	it("keeps UTF-8 boundaries and stable snapshots as a tail advances", () => {
		const output = new ShellModelOutputBuffer(100, { max_stdout_bytes: 9, max_stderr_bytes: 9 });
		output.push("stdout", "かきくけこ");
		expect(source(output.snapshot().text)).toBe("かこ");
		output.push("stdout", "さし");
		expect(source(output.snapshot().text)).toBe("かし");
		expect(output.snapshot().text).not.toContain("\uFFFD");
		expect(output.snapshot()).toEqual(output.snapshot());
	});

	it("keeps bounded heads/tails after many tiny chunks and a later oversized chunk", () => {
		const output = new ShellModelOutputBuffer(40 * 1024, { max_stdout_bytes: 14000, max_stderr_bytes: 200 });
		for (let i = 0; i < 100_000; i++) output.push("stdout", String(i % 10));
		expect(source(output.snapshot().text)).toBe("0123456789".repeat(1400));
		output.push("stderr", "e".repeat(10000));
		output.push("stdout", "z".repeat(100000));
		expect(source(output.snapshot().text)).toBe("0123456789".repeat(700) + "e".repeat(200) + "z".repeat(7000));
		expect(output.snapshot().bytes).toBe(210000);
	});

	it("retains the same UTF-8 head/tail regardless of stream chunk boundaries", () => {
		const text = "かabc😀defき".repeat(20);
		for (const limit of [0, 1, 2, 3, 4, 5, 9, 20, 100]) {
			const bulk = new ShellModelOutputBuffer(200, { max_stdout_bytes: limit, max_stderr_bytes: 0 });
			const chunks = new ShellModelOutputBuffer(200, { max_stdout_bytes: limit, max_stderr_bytes: 0 });
			bulk.push("stdout", text);
			for (const character of text) chunks.push("stdout", character);
			expect(chunks.snapshot()).toEqual(bulk.snapshot());
		}
	});
});
