/** Small RFC 4180 reader: retain whitespace, empty values, quotes and embedded newlines. */
export function parseCsv(text: string): Record<string, string>[] {
	const records: string[][] = []; let record: string[] = [], field = "", quoted = false;
	for (let i = 0; i < text.length; i++) {
		const c = text[i]!;
		if (c === '"') {
			if (quoted && text[i + 1] === '"') { field += '"'; i++; }
			else quoted = !quoted;
		} else if (!quoted && (c === "," || c === "\n" || c === "\r")) {
			record.push(field); field = "";
			if (c !== ",") { records.push(record); record = []; if (c === "\r" && text[i + 1] === "\n") i++; }
		} else field += c;
	}
	if (quoted) throw new Error("Unclosed CSV field.");
	if (field || record.length) { record.push(field); records.push(record); }
	const header = records.shift();
	if (!header?.length || new Set(header).size !== header.length) throw new Error("Missing or duplicate CSV header.");
	return records.filter(row => row.some(value => value !== "")).map(row => {
		if (row.length !== header.length) throw new Error("CSV column count mismatch.");
		return Object.fromEntries(header.map((name, i) => [name, row[i]!]));
	});
}

export function writeCsv(header: readonly string[], rows: readonly (readonly string[])[]): string {
	const quote = (value: string) => /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
	return [header, ...rows].map(row => row.map(quote).join(",")).join("\n") + "\n";
}
