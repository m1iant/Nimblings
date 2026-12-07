import { basename } from "node:path";
import type { ShellExecInput, ShellSupervisorResult } from "../shell/types";

const COMMON_FLAGS = new Set([
	"fixed-strings",
	"ignore-case",
	"invert-match",
	"word-regexp",
	"line-regexp",
	"line-number",
	"no-filename",
	"with-filename",
	"only-matching",
	"quiet",
	"count",
	"files-with-matches",
	"text",
]);
const RG_FLAGS = new Set([
	...COMMON_FLAGS,
	"smart-case",
	"case-sensitive",
	"hidden",
	"no-ignore",
	"no-ignore-vcs",
	"no-ignore-parent",
	"no-config",
	"no-heading",
	"heading",
	"no-line-number",
	"pcre2",
	"multiline",
	"multiline-dotall",
	"json",
	"follow",
]);
const GREP_FLAGS = new Set([
	...COMMON_FLAGS,
	"extended-regexp",
	"basic-regexp",
	"recursive",
]);
const COMMON_VALUE_FLAGS = new Set([
	"regexp",
	"file",
	"max-count",
	"after-context",
	"before-context",
	"context",
	"color",
]);
const RG_VALUE_FLAGS = new Set([
	...COMMON_VALUE_FLAGS,
	"glob",
	"iglob",
	"type",
	"type-not",
	"max-depth",
	"encoding",
]);
const GREP_VALUE_FLAGS = new Set([
	...COMMON_VALUE_FLAGS,
	"include",
	"exclude",
	"exclude-dir",
]);

/** A no-match exit is meaningful only for an ordinary, completed content search. */
export function isEmptyShellSearch(
	input: ShellExecInput,
	result: ShellSupervisorResult,
): boolean {
	if (
		process.platform === "win32" ||
		input.shell === false ||
		(typeof input.shell === "string" &&
			!["sh", "bash", "dash", "zsh", "ksh"].includes(basename(input.shell))) ||
		result.mode !== "foreground" ||
		result.status !== "exited" ||
		result.exit_code !== 1 ||
		result.timed_out ||
		result.signal ||
		result.error ||
		result.stdout.truncated ||
		result.stderr.bytes !== 0 ||
		result.stderr.text !== "" ||
		result.stderr.truncated
	)
		return false;
	const words = singleCommandWords(input.command);
	const executable = words?.[0];
	// Accept the normal command names and standard absolute installation paths.
	const name =
		executable &&
		/^(?:(?:\/usr\/bin|\/bin|\/usr\/local\/bin|\/opt\/homebrew\/bin)\/)?(rg|grep)$/.exec(
			executable,
		)?.[1];
	if (!words || !name) return false;
	if (name === "grep" && (input.env?.GREP_OPTIONS ?? process.env.GREP_OPTIONS))
		return false;
	const flags = name === "rg" ? RG_FLAGS : GREP_FLAGS;
	const valueFlags = name === "rg" ? RG_VALUE_FLAGS : GREP_VALUE_FLAGS;
	const shortFlags =
		name === "rg" ? "aFivwxnNHIlocqSsPUuL" : "aEFGivwxnHhlocqrR";
	const shortValueFlags = name === "rg" ? "efgmtTABC" : "efmABC";
	let positional = false;
	let explicitPattern = false;
	let options = true;
	let noConfig = false;
	for (let index = 1; index < words.length; index += 1) {
		const word = words[index];
		if (word === undefined) return false;
		if (options && word === "--") {
			options = false;
			continue;
		}
		if (!options || !word.startsWith("-") || word === "-") {
			positional = true;
			continue;
		}
		if (word.startsWith("--")) {
			const equals = word.indexOf("=");
			const option = word.slice(2, equals < 0 ? undefined : equals);
			if (flags.has(option) && equals < 0) {
				if (option === "no-config") noConfig = true;
				continue;
			}
			if (!valueFlags.has(option)) return false;
			const value = equals < 0 ? words[++index] : word.slice(equals + 1);
			if (value === undefined) return false;
			if (option === "max-count" && !isPositiveSearchLimit(value)) return false;
			if (option === "regexp" || option === "file") explicitPattern = true;
			continue;
		}
		for (let offset = 1; offset < word.length; offset += 1) {
			const flag = word.charAt(offset);
			if (shortFlags.includes(flag)) continue;
			if (!shortValueFlags.includes(flag)) return false;
			const value =
				offset === word.length - 1 ? words[++index] : word.slice(offset + 1);
			if (value === undefined) return false;
			if (flag === "m" && !isPositiveSearchLimit(value)) return false;
			if (flag === "e" || flag === "f") explicitPattern = true;
			break;
		}
	}
	if (
		name === "rg" &&
		(input.env?.RIPGREP_CONFIG_PATH ?? process.env.RIPGREP_CONFIG_PATH) &&
		!noConfig
	)
		return false;
	return positional || explicitPattern;
}

/** Zero skips searching; only an explicit positive decimal cap gives useful exit-1 evidence. */
function isPositiveSearchLimit(value: string): boolean {
	return /^\+?\d+$/.test(value) && /[1-9]/.test(value);
}

/** Parse literal POSIX words only; any expansion, redirect or compound is unknown. */
function singleCommandWords(command: string): string[] | undefined {
	if (/[\r\n\0]/.test(command)) return undefined;
	const words: string[] = [];
	let quote: "'" | '"' | undefined;
	let word = "";
	let started = false;
	for (let index = 0; index < command.length; index += 1) {
		const char = command.charAt(index);
		if (quote === "'") {
			if (char === "'") quote = undefined;
			else word += char;
			continue;
		}
		if (char === "\\") {
			const next = command[++index];
			if (next === undefined) return undefined;
			if (quote === '"' && !'$`"\\'.includes(next)) word += "\\";
			word += next;
			started = true;
			continue;
		}
		if (char === "$" || char === "`") return undefined;
		if (quote === '"') {
			if (char === '"') quote = undefined;
			else word += char;
			continue;
		}
		if (char === "'" || char === '"') {
			quote = char;
			started = true;
			continue;
		}
		if (";&|<>(){}*?[]~#!".includes(char)) return undefined;
		if (/\s/.test(char)) {
			if (started) words.push(word);
			word = "";
			started = false;
			continue;
		}
		word += char;
		started = true;
	}
	if (quote) return undefined;
	if (started) words.push(word);
	return words;
}
