export function isWorkspacePathWithin(path: string | undefined, from: string) {
	return path === from || !!path?.startsWith(`${from}/`);
}

export function topLevelPaths(paths: Iterable<string>) {
	const unique = new Set(paths);
	return [...unique].filter(path => {
		for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) {
			if (unique.has(path.slice(0, i))) return false;
		}
		return true;
	});
}
