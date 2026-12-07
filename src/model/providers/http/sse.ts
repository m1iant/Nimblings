import { ProviderRequestLifetime, readResponseBytes, ProviderStreamProtocolError } from "./requestLifetime";

export async function* readProviderSseJsonEvents(body: ReadableStream<Uint8Array> | null, lifetime: ProviderRequestLifetime): AsyncIterable<unknown | "[DONE]"> {
	const decoder = new TextDecoder();
	let buffer = "";
	for await (const bytes of readResponseBytes(body, lifetime)) {
		buffer += decoder.decode(bytes, { stream: true });
		const records = buffer.split(/\r?\n\r?\n/g);
		buffer = records.pop() ?? "";
		for (const record of records) yield parseSseRecord(record);
	}
	buffer += decoder.decode();
	if (buffer.trim()) {
		try { yield parseSseRecord(buffer); }
		catch (error) {
			if (!(error instanceof ProviderStreamProtocolError)) throw error;
			throw new Error("Provider stream ended within an incomplete SSE record.");
		}
	}
}

function parseSseRecord(record: string): unknown | "[DONE]" {
	const data = record.split(/\r?\n/g).filter((line) => line.startsWith("data:"))
		.map((line) => line.slice("data:".length).trimStart()).join("\n").trim();
	if (data === "[DONE]") return "[DONE]";
	try { return data ? JSON.parse(data) as unknown : {}; }
	catch (error) { throw new ProviderStreamProtocolError(error instanceof Error ? error.message : "Invalid provider SSE JSON."); }
}
