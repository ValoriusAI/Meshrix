import fs from "node:fs";
import { Server } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it, vi } from "vitest";
import { SelfMaintenanceRuntime } from "../../plugins/agents/meshrix-self-maintenance/internal/runtime.mjs";
import {
  DirectModelGatewayClient,
  GovernedMeshrixOperationClient
} from "../../plugins/agents/meshrix-self-maintenance/internal/http-clients.mjs";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const pluginRoot = path.join(repositoryRoot, "plugins/agents/meshrix-self-maintenance");

function read(relativePath: string): string {
  return fs.readFileSync(path.join(pluginRoot, relativePath), "utf8");
}

describe("Agent self-maintenance directionality", () => {
  it("exposes no inbound control surface and stays inert without local configuration", async () => {
    const schema = JSON.parse(read("contracts/local-config.schema.json"));
    const manifest = JSON.parse(read("plugin.json"));

    expect(schema.additionalProperties).toBe(false);
    for (const key of ["listener", "server", "socket", "port", "controlChannel"]) {
      expect(schema.properties).not.toHaveProperty(key);
    }
    expect(manifest.types).toEqual(["client-peer-plugin"]);
    expect(manifest.integration).toMatchObject({ operations: [], toolsets: [], mountNames: [] });
    const storageRoot = fs.mkdtempSync(path.join(tmpdir(), "meshrix-maintenance-"));
    const listen = vi.spyOn(Server.prototype, "listen").mockImplementation(() => {
      throw new Error("unexpected inbound listener");
    });
    try {
      const fetchImpl = vi.fn();
      const runtime = new SelfMaintenanceRuntime({
        storageRoot, configPath: path.join(storageRoot, "missing.json"), fetchImpl
      });
      try {
        await runtime.start();
      } finally {
        await runtime.close();
      }
      expect(listen).not.toHaveBeenCalled();
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      listen.mockRestore();
      fs.rmSync(storageRoot, { recursive: true, force: true });
    }
  });

  it("calls the standalone model service directly and Meshrix only through governed execution", async () => {
    const fetchImpl = vi.fn<(url: string, init: { method: string; headers: Record<string, string> }) => Promise<Response>>()
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: "{}" } }] }))
      .mockResolvedValueOnce(Response.json({ result: { ok: true } }));
    const credentialStore = { resolve: async (ref: string) => ({ token: ref }) };
    const model = new DirectModelGatewayClient({
      endpoint: "https://model.invalid", credentialStore, credentialRef: "model", fetchImpl
    });
    const meshrix = new GovernedMeshrixOperationClient({
      endpoint: "https://meshrix.invalid", credentialStore, credentialRef: "meshrix", fetchImpl
    });
    await model.propose({ runId: "run", strategyKind: "maintenance", operationIds: ["system.health"] });
    await meshrix.execute({ operationId: "system.health", input: {} }, "run");
    expect(fetchImpl.mock.calls.map(([url, init]) => [url, init.method, init.headers.authorization])).toEqual([
      ["https://model.invalid/v1/chat/completions", "POST", "Bearer model"],
      ["https://meshrix.invalid/api/operation-permission/v1/execute", "POST", "Bearer meshrix"]
    ]);
  });
});
