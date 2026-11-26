import { ConfigError, loadHttpConfig, loadStdioConfig } from "./config.js";
import { createStore } from "./auth/store.js";
import { createApp } from "./http.js";
import { loadCatalog } from "./oas.js";
import { runStdio } from "./stdio.js";

async function main(): Promise<void> {
    const catalog = loadCatalog();
    if (process.argv.includes("--stdio")) {
        return runStdio(loadStdioConfig(process.env), catalog);
    }
    const config = loadHttpConfig(process.env);
    const store = createStore(config.redisUrl);
    const server = createApp(config, store, catalog).listen(config.port, () => {
        console.log(`${config.serverName} MCP listening on :${config.port} as ${config.publicUrl}`);
    });
    process.on("SIGTERM", () => {
        server.close(() => {
            store.close().finally(() => process.exit(0));
        });
    });
}

main().catch((error: unknown) => {
    console.error(error instanceof ConfigError ? `Configuration error: ${error.message}` : error);
    process.exit(1);
});
