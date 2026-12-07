import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";
import { appServerForwardPlugin } from "./src/launcher/appServerForward.ts";
import { shikiGrammarAssets } from "./scripts/shikiGrammarAssets.ts";

export default defineConfig(({ mode }) => {
	const env = loadEnv(mode, process.cwd(), "");
	const appServerUrl = env.NIMBLINGS_APP_SERVER_URL;

	return {
		plugins: [
			react(),
			shikiGrammarAssets(),
			...(appServerUrl ? [appServerForwardPlugin({ target: appServerUrl, prefixes: ["/workspace", "/settings", "/sessions"], keepHost: ["/workspace", "/settings"] })] : []),
		],
		server: {
			host: "127.0.0.1",
			port: 5173,
		},
		build: {
			outDir: "dist/web",
			emptyOutDir: true,
			license: { fileName: "THIRD_PARTY_LICENSES.md" },
			rolldownOptions: {
				output: {
					codeSplitting: {
						groups: [
							{ name: "react", test: /[/\\]node_modules[/\\](react|react-dom|scheduler)[/\\]/ },
							{ name: "validation", test: /[/\\]node_modules[/\\]zod[/\\]/ },
						],
					},
				},
			},
		},
	};
});
