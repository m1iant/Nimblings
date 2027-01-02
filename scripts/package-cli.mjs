import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const stage = "dist/npm";
rmSync(stage, { recursive: true, force: true });
const files = execFileSync("git", [
	"ls-files", "-z", "--", "src", "graphTemplates", "LICENSE", "THIRD_PARTY_NOTICES.md",
	"scripts/nimblings", "scripts/nimblings.ts", "scripts/with-localhost-no-proxy.sh",
	":!src/test", ":!src/webUI",
], { encoding: "utf8" }).split("\0").filter(Boolean);
readFileSync("dist/web/index.html");
for (const path of readdirSync("dist/web", { recursive: true, withFileTypes: true })) {
	if (path.isFile()) files.push(join(path.parentPath, path.name));
}
for (const file of files) {
	if (!/^(LICENSE|THIRD_PARTY_NOTICES\.md|scripts\/(nimblings(\.ts)?|with-localhost-no-proxy\.sh)|graphTemplates\/[\w-]+\.yaml|src\/.+\.(ts|tsx|cjs)|src\/teammateIcons\/teammate-icons\.json|dist\/web\/THIRD_PARTY_LICENSES\.md|dist\/web\/.+\.(html|css|js|svg|ico|png|webp|woff2?|wasm|json))$/.test(file)) {
		if (file === "src/prompts/README.md") continue;
		throw new Error("Review unexpected package file: " + file);
	}
	const target = join(stage, file);
	mkdirSync(dirname(target), { recursive: true });
	copyFileSync(file, target);
}

const dependencies = { bun: "1.3.14" };
for (const name of [
	"@cwasm/webp", "@hpcc-js/wasm-graphviz", "@modelcontextprotocol/sdk", "@playwright/test",
	"diff", "ignore", "jpeg-js", "picomatch", "re2js", "typescript", "yaml", "zod",
]) {
	const version = pkg.dependencies[name] ?? pkg.devDependencies[name];
	if (!version) throw new Error("Missing dependency: " + name);
	dependencies[name] = version;
}
const { name, version, description, license, type } = pkg;
writeFileSync(join(stage, "package.json"), JSON.stringify({
	name, version, description, license, type,
	repository: { type: "git", url: "git+https://github.com/m1iant/Nimblings.git" },
	bin: { nimblings: "scripts/nimblings" },
	engines: { node: ">=22.14" },
	os: ["linux", "darwin"],
	dependencies,
}, null, 2) + "\n");
writeFileSync(join(stage, "README.md"), `# Nimblings

${description}

On Linux or macOS with Node.js 22.14 or newer, run \`npm install -g nimblings\`.
Run \`nimblings\` in your workspace, or use \`nimblings --no-open\` on a server.
The package installs Bun and includes the built WebUI. Development mode requires a source checkout.

## Model proxies

Open **Settings → Models & providers → Network Proxies** to add an HTTP,
HTTPS, SOCKS5, or SOCKS5H proxy. Set **Global Default Proxy** for providers
that inherit it, or choose a different proxy for one provider. For example,
select **Direct** for a local model to bypass proxies.

The system default uses the proxy environment inherited at launch.
\`nimblings --no-proxy\` clears those environment variables for one run.
Proxies saved explicitly in Nimblings still apply.

[Documentation](https://github.com/m1iant/Nimblings#readme)
`);
