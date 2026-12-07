import { isAbsolute, relative, resolve, sep } from "node:path";

const SAFE_COMPONENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function validateReplayIdentifier(value: string, label: string): string {
	if (
		!value ||
		value === "." ||
		value === ".." ||
		!SAFE_COMPONENT.test(value) ||
		value.includes("/") ||
		value.includes("\\")
	) {
		throw new Error(
			`Replay ${label} must be a safe single component without traversal or separators.`,
		);
	}
	return value;
}

export function resolveReplayPathWithin(
	root: string,
	relativePath: string,
	label: string,
): string {
	if (!isAbsolute(root)) {
		throw new Error(`Replay ${label} root must be absolute.`);
	}
	if (!relativePath || isAbsolute(relativePath) || relativePath.includes("\\")) {
		throw new Error(`Replay ${label} must be a non-empty relative path.`);
	}
	const rootPath = resolve(root);
	const targetPath = resolve(rootPath, relativePath);
	const fromCaptain = relative(rootPath, targetPath);
	if (
		fromCaptain === ".." ||
		fromCaptain.startsWith(`..${sep}`) ||
		isAbsolute(fromCaptain)
	) {
		throw new Error(`Replay ${label} escapes its configured root.`);
	}
	return targetPath;
}

export function resolveReplayComponentPath(
	root: string,
	components: readonly { value: string; label: string }[],
): string {
	if (!isAbsolute(root)) {
		throw new Error("Replay component root must be absolute.");
	}
	let path = resolve(root);
	for (const component of components) {
		path = resolve(
			path,
			validateReplayIdentifier(component.value, component.label),
		);
	}
	const relativePath = relative(resolve(root), path);
	if (
		relativePath === ".." ||
		relativePath.startsWith(`..${sep}`) ||
		isAbsolute(relativePath)
	) {
		throw new Error("Replay component path escapes its configured root.");
	}
	return path;
}
