import { spawn } from "node:child_process";

export async function openProductBrowser(url: string): Promise<void> {
	const command = browserOpenCommand(url, process.platform);
	await new Promise<void>((resolvePromise, rejectPromise) => {
		const child = spawn(command.executable, command.args, {
			detached: true,
			stdio: "ignore",
		});
		child.once("error", rejectPromise);
		child.once("spawn", () => {
			child.unref();
			resolvePromise();
		});
	});
}

export function browserOpenCommand(
	url: string,
	platform: NodeJS.Platform,
): { executable: string; args: string[] } {
	switch (platform) {
		case "darwin":
			return { executable: "/usr/bin/open", args: [url] };
		case "win32":
			return {
				executable: "rundll32.exe",
				args: ["url.dll,FileProtocolHandler", url],
			};
		default:
			return { executable: "xdg-open", args: [url] };
	}
}
