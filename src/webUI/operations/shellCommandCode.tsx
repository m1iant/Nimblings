import { useEffect, useMemo, useState } from "react";
import { type HighlightResult, highlightMessageCode, plainMessageCode } from "../components/messageCodeHighlighter";

type CodePart = { text: string; language: "shellscript" | "python" };

/** Preserve the exact command while coloring embedded Python separately from its shell wrapper. */
export function ShellCommandCode(props: { command: string }) {
	const parts = useMemo(() => shellCommandParts(props.command), [props.command]);
	const [colors, setColors] = useState(() => parts.map((part) => plainMessageCode(part.text)));
	useEffect(() => {
		let active = true;
		setColors(parts.map((part) => plainMessageCode(part.text)));
		if (props.command.length > 64_000) return () => { active = false; };
		parts.forEach((part, index) => {
			const publish = (value: HighlightResult) => {
				if (active) setColors((current) => current.map((item, at) => at === index ? value : item));
			};
			const immediate = highlightMessageCode(part.text, part.language, publish);
			if (immediate) publish(immediate);
		});
		return () => { active = false; };
	}, [parts, props.command]);
	return <pre className="shell-command-code" data-shell-command="true"><code>{parts.map((part, index) => {
		const result = colors[index];
		if (!result || result.tokens.map((line) => line.map((token) => token.content).join("")).join("\n") !== part.text)
			return <span key={index}>{part.text}</span>;
		return <span key={index} data-language={part.language}>{result.tokens.map((line, lineIndex) => <span key={lineIndex}>{line.map((token, tokenIndex) => <span key={tokenIndex} style={{ ...token.htmlStyle, color: token.color?.split(";")[0] ?? token.htmlStyle?.color, backgroundColor: token.bgColor?.split(";")[0] ?? token.htmlStyle?.backgroundColor }}>{token.content}</span>)}{lineIndex < result.tokens.length - 1 ? "\n" : null}</span>)}</span>;
	})}</code></pre>;
}

function shellCommandParts(command: string): CodePart[] {
	const lines = command.split("\n");
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index] ?? "";
		if (!/\bpython(?:3(?:\.\d+)?)?\b/.test(line)) continue;
		const marker = line.match(/<<-?\s*['"]?([A-Za-z_][A-Za-z_0-9]*)['"]?\s*(?:#.*)?$/)?.[1];
		if (!marker) continue;
		const end = lines.findIndex((candidate, at) => at > index && candidate.trim() === marker);
		if (end === index + 1 || (end < 0 && index + 1 >= lines.length)) continue;
		if (end < 0) return [
			{ text: `${lines.slice(0, index + 1).join("\n")}\n`, language: "shellscript" },
			{ text: lines.slice(index + 1).join("\n"), language: "python" },
		];
		return [
			{ text: `${lines.slice(0, index + 1).join("\n")}\n`, language: "shellscript" },
			{ text: lines.slice(index + 1, end).join("\n"), language: "python" },
			{ text: `\n${lines.slice(end).join("\n")}`, language: "shellscript" },
		];
	}
	const inline = /\bpython(?:3(?:\.\d+)?)?\s+-c\s+(['"])([\s\S]*?)\1(?=\s*(?:$|[;&|]))/.exec(command);
	if (inline?.[2]) {
		const scriptStart = (inline.index ?? 0) + inline[0].indexOf(inline[2]);
		const scriptEnd = scriptStart + inline[2].length;
		return [
			{ text: command.slice(0, scriptStart), language: "shellscript" },
			{ text: inline[2], language: "python" },
			{ text: command.slice(scriptEnd), language: "shellscript" },
		];
	}
	return [{ text: command, language: "shellscript" }];
}
