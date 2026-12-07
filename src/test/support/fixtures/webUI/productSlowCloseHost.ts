// Child process for vite-sigterm-ownership.test.ts: the real product launcher pieces (real Vite Web server, real AppServer) with an
// AppServer close that stays busy for a while, and the same one-shot SIGTERM -> product.close() -> exit(code) shape as src/launcher/app.ts.
import { startNimblingsProduct } from "../../../../launcher/app";

const [workspaceRoot, delayMsText] = process.argv.slice(2);
const product = await startNimblingsProduct({ workspaceRoot: workspaceRoot!, appPort: 0, webPort: 0 });
const originalClose = product.appServer.close.bind(product.appServer);
product.appServer.close = async () => {
	console.log("APPSERVER_CLOSE_START");
	await new Promise((resolve) => setTimeout(resolve, Number(delayMsText)));
	await originalClose();
	console.log("APPSERVER_CLOSE_DONE");
};
process.once("SIGTERM", () => {
	product.close().then(
		() => process.exit(0),
		(error) => {
			console.error(error);
			process.exit(1);
		},
	);
});
console.log("READY");
