const SOURCE_LANGUAGE_BY_EXTENSION: Readonly<Record<string, string>> = {
	py: "python",
	ts: "typescript",
	tsx: "tsx",
	js: "javascript",
	jsx: "jsx",
	json: "json",
	md: "markdown",
	markdown: "markdown",
	css: "css",
	scss: "scss",
	html: "html",
	htm: "html",
	xml: "xml",
	yaml: "yaml",
	yml: "yaml",
	toml: "toml",
	sh: "shellscript",
	bash: "shellscript",
	zsh: "shellscript",
	sql: "sql",
	go: "go",
	rs: "rust",
	java: "java",
	c: "c",
	h: "c",
	cpp: "cpp",
	hpp: "cpp",
};

export function sourceLanguageFromPath(path: string | undefined): string {
	const fileName = path?.split(/[\\/]/).at(-1)?.toLowerCase();
	const extension = fileName?.includes(".")
		? fileName.split(".").at(-1)
		: undefined;
	return extension
		? (SOURCE_LANGUAGE_BY_EXTENSION[extension] ?? "text")
		: "text";
}
