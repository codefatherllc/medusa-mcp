#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { ConfigError, loadStdioConfig } from "./config.js";
import { loginMedusa } from "./medusa-auth.js";
import { createShopClient } from "./shop/client.js";
import { SHOP_TOOLS, type ShopTool } from "./shop/registry.js";

function usage(): string {
    const commands = SHOP_TOOLS.map((tool) => `  ${tool.command.padEnd(16)} ${tool.description.split(/(?<=\.)\s/)[0]}`).join("\n");
    return `Usage: medusa-shop <command> ['<json input>']

Commands (same inputs as the MCP shop_* tools; write commands preview unless "apply": true):
${commands}

Environment: MEDUSA_BACKEND_URL, MEDUSA_USERNAME, MEDUSA_PASSWORD. SHOP_VERBOSE=1 logs each API call to stderr.

Examples:
  medusa-shop overview '{"days":30}'
  medusa-shop find-products '{"brand":"umyjwoz","issue":"missing_description"}'
  medusa-shop set-stock '{"changes":[{"sku":"ABC-1","adjust":12}],"apply":true}'
  medusa-shop list-orders '{"view":"to_fulfill"}'`;
}

export function findCommand(name: string): ShopTool | undefined {
    return SHOP_TOOLS.find((tool) => tool.command === name || tool.name === name);
}

export function parseInput(tool: ShopTool, raw: string | undefined): unknown {
    let json: unknown = {};
    if (raw) {
        try {
            json = JSON.parse(raw);
        } catch {
            throw new ConfigError(`Input must be JSON, e.g. '{"brand":"umyjwoz"}'.`);
        }
    }
    const parsed = z.object(tool.shape).strict().safeParse(json);
    if (!parsed.success) throw new ConfigError(`Invalid input for ${tool.command}: ${z.prettifyError(parsed.error)}`);
    return parsed.data;
}

async function main(argv: string[]): Promise<void> {
    const [command, raw] = argv;
    if (!command || ["help", "--help", "-h"].includes(command)) {
        console.log(usage());
        return;
    }
    const tool = findCommand(command);
    if (!tool) throw new ConfigError(`Unknown command "${command}".\n\n${usage()}`);
    const input = parseInput(tool, raw);
    const config = loadStdioConfig(process.env);
    const token = await loginMedusa(config.medusaUrl, config.username, config.password);
    const verbose = !!process.env.SHOP_VERBOSE;
    const client = createShopClient({ baseUrl: config.medusaUrl, publishableKey: config.publishableKey }, token, (method, path, status, ms) => {
        if (verbose) console.error(`${method} ${path} ${status} ${ms}ms`);
    });
    console.log(JSON.stringify(await tool.run(client, input as never), null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
    main(process.argv.slice(2)).catch((error: unknown) => {
        console.error(error instanceof Error ? error.message : error);
        process.exit(1);
    });
}
