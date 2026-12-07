import type { McpClientFactory } from "../types";
import { createStdioMcpProtocolClient } from "./stdioClient";
import {
	type CreateStreamableHttpMcpClientOptions,
	createStreamableHttpMcpClient,
} from "./streamableHttpClient";

export type CreateSdkMcpClientFactoryOptions = {
	streamableHttp?: CreateStreamableHttpMcpClientOptions;
};

export function createSdkMcpClientFactory(
	options: CreateSdkMcpClientFactoryOptions = {},
): McpClientFactory {
	return {
		createClient(config) {
			switch (config.transport.kind) {
				case "stdio":
					return createStdioMcpProtocolClient(config);
				case "streamable_http":
					return createStreamableHttpMcpClient(config, options.streamableHttp);
			}
		},
	};
}
