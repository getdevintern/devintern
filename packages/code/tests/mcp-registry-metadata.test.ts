import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";

// The MCP Registry accepts server.json only when its name matches `mcpName`
// in the published package.json and it points at this npm package. The
// release workflow stamps the versions, so only identity is checked here.
const root = join(import.meta.dir, "..");

interface RegistryPackage {
  registryType: string;
  identifier: string;
  transport: { type: string };
  packageArguments?: Array<{ type: string; value?: string }>;
}

interface ServerJson {
  name: string;
  description: string;
  packages: RegistryPackage[];
}

function readJson<T>(file: string): T {
  return JSON.parse(readFileSync(join(root, file), "utf8")) as T;
}

describe("MCP Registry metadata", () => {
  const pkg = readJson<{ name: string; mcpName?: string }>("package.json");
  const server = readJson<ServerJson>("server.json");

  test("server.json name matches package.json mcpName", () => {
    expect(pkg.mcpName).toBe(server.name);
  });

  test("the npm package runs `devintern mcp` over stdio", () => {
    expect(server.packages).toHaveLength(1);
    const [entry] = server.packages;
    expect(entry.registryType).toBe("npm");
    expect(entry.identifier).toBe(pkg.name);
    expect(entry.transport.type).toBe("stdio");
    expect(entry.packageArguments).toEqual([{ type: "positional", value: "mcp" }]);
  });

  test("description fits the registry's 100-character limit", () => {
    expect(server.description.length).toBeGreaterThan(0);
    expect(server.description.length).toBeLessThanOrEqual(100);
  });
});
