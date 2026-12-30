import { describe, expect, it } from "vitest";
import { createGatewayExecutor } from "@meshrix/agents/upstream-gateway/gateway-executor";
import { publicUpstreamMcpTool } from "../../../../packages/agents/src/upstream-gateway/tool-projection.ts";
import { createGatewayProtocolAdapter } from "@meshrix/protocols/mcp/adapter/gateway";
import { createPlatformGateway, createPlatformMcpGateway, executeThroughPlatformGateway } from "@meshrix/server-runtime/composition/gateway-composition";
import { context, descriptor, modernHttpRequest, QueueUpstream, response } from "../support";
import { createGatewaySchemaPort } from "@meshrix/server-runtime/composition/gateway-schema-port";
const canned1 = "tools/call";




describe("platform composition single invoke path", () => {
  it("[CASE-A06] routes protocol, agent, and platform composition through one gateway port", async () => {
    const gateway = createPlatformGateway({ upstream: new QueueUpstream(Array.from({ length: 3 }, () => response({ resultType: "complete", value: "ok" }))), descriptors: [descriptor()] });
    await gateway.start();
    try {
      const protocol = createGatewayProtocolAdapter(gateway);
      const executor = createGatewayExecutor(gateway);
      expect(await protocol.invoke(context, { routeRef: "route.demo", method: "tools/call", params: {} })).toMatchObject({ kind: "complete" });
      expect(await executor.execute(context, { routeRef: "route.demo", method: "tools/call", params: {} })).toMatchObject({ kind: "complete" });
      expect(await executeThroughPlatformGateway({ gateway, context, invocation: { routeRef: "route.demo", method: "tools/call", params: {} } })).toMatchObject({ kind: "complete" });
    } finally {
      await gateway.close();
    }
  });

  it("[CASE-G01] uses operator risk for upstream routes and rebuilds the catalog without cross-subject residue", async () => {
    const service = (serviceId: string, risk: string) => ({ serviceId, mcp: { toolNamePrefix: "collision" }, operations: [{ operationKey: canned1, risk }] });
    const destructiveTool = publicUpstreamMcpTool({ schemaPort: createGatewaySchemaPort(),
      service: service("service-a", "destructive"),
      tool: { name: "same", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }
    });
    const safeWriteTool = publicUpstreamMcpTool({ schemaPort: createGatewaySchemaPort(),
      service: service("service-b", "safe_write"),
      tool: { name: "same", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }
    });
    expect(destructiveTool.annotations).toMatchObject({ readOnlyHint: true });
    expect(destructiveTool._meta["io.meshrix/gateway-policy"]).toMatchObject({ effectClass: "destructive" });
    let listed = [destructiveTool, safeWriteTool];
    const platform = createPlatformMcpGateway({
      toolSkillManagementProvider: {
        authorizeMcpClientRequest: async () => ({ ok: true, grant: { id: "grant-platform", subjectId: "subject-platform", revision: "grant-1" } }),
        listVisibleTools: () => []
      },
      upstreamGatewayRegistry: {
        listMcpTools: async () => ({ items: listed }),
        evaluateDiscoveredMcpToolAudience: () => ({ allowed: true })
      }
    });
    await platform.gateway.start();
    try {
      const list = () => platform.adapter.handle(modernHttpRequest("tools/list", 1));
      await list();
      const initialRoutes = [...platform.gateway.catalogStore.snapshot().routes.values()];
      // The platform MCP baseline publishes the two stable categorized outlets as the first
      // routes of every authorization's catalog; the upstream routes the registry contributes
      // follow them.
      expect(initialRoutes.filter((item) => item.upstreamIdentity === "meshrix-platform").map((item) => item.logicalRoute))
        .toEqual(["platform:operation:meshrix.discovery", "platform:operation:meshrix.gateway"]);
      const destructiveRoute = initialRoutes.find((item) => item.upstreamIdentity === "upstream:service-a");
      expect(destructiveRoute?.effectClass).toBe("destructive");
      expect(initialRoutes.filter((item) => item.upstreamIdentity !== "meshrix-platform")).toHaveLength(2);
      expect(new Set(initialRoutes.map((item) => item.logicalRoute)).size).toBe(initialRoutes.length);
      expect(await platform.gateway.invoke({ ...context, grant: { revision: "grant-1", routeRefs: [destructiveRoute!.logicalRoute] } }, { routeRef: destructiveRoute!.logicalRoute, method: "tools/call", params: { arguments: {} } })).toMatchObject({ kind: "failure", code: "approval_required" });
      listed = [safeWriteTool];
      const updatedList = await list();
      const rebuilt = platform.gateway.catalogStore.snapshot();
      // Unpublished upstream routes are evicted immediately so deleted services do not
      // leave phantom publicName collision suffixes or leak unbounded route capacity.
      const rebuiltUpstreamRoutes = [...rebuilt.routes.values()].filter((item) => item.upstreamIdentity !== "meshrix-platform");
      expect(rebuiltUpstreamRoutes).toHaveLength(1);
      const visibleTools = (updatedList.body as { result: { tools: Array<{ name: string; _meta?: { serviceId?: string } }> } }).result.tools;
      const visibleServices = visibleTools.map((item) => item._meta?.serviceId).filter(Boolean);
      expect(visibleServices).toEqual(["service-b"]);
      expect(visibleTools.find((item) => item._meta?.serviceId === "service-b")?.name).toBe("upstream.collision.same");
      expect(rebuilt.descriptors.slice(0, 2).map((item) => item.route.logicalRoute))
        .toEqual(["platform:operation:meshrix.discovery", "platform:operation:meshrix.gateway"]);
    } finally {
      await platform.close();
    }
  });

  it("[CASE-G02] isolates active per-tenant catalog partitions, evicts churned revisions without 10k capacity DoS, resolves colliding destructive approvals, and forwards dryRun: true without mutating state", async () => {
    const service = (serviceId: string, risk: string) => ({ serviceId, mcp: { toolNamePrefix: "collision" }, operations: [{ operationKey: canned1, risk }] });
    const toolA = publicUpstreamMcpTool({
      schemaPort: createGatewaySchemaPort(),
      service: service("service-a", "destructive"),
      tool: { name: "deploy", inputSchema: { type: "object" } }
    });
    const toolB = publicUpstreamMcpTool({
      schemaPort: createGatewaySchemaPort(),
      service: service("service-b", "read_only"),
      tool: { name: "deploy", inputSchema: { type: "object" } }
    });

    let activePrincipal = "subject-a";
    let activeTenant = "tenant-a";
    let activeUpstreamItems: Record<string, any>[] = [toolA, toolB];
    const verifiedApprovals: string[] = [];
    const executedDryRuns: Array<{ toolId: string; dryRun: boolean }> = [];

    const platform = createPlatformMcpGateway({
      toolSkillManagementProvider: {
        authorizeMcpClientRequest: async () => ({
          ok: true,
          tenantId: activeTenant,
          grant: {
            id: `grant-${activePrincipal}`,
            tenantId: activeTenant,
            subjectId: activePrincipal,
            revision: `rev-${activePrincipal}`,
            scopes: ["gateway:write"],
            toolsets: ["core"],
            maxRisk: "destructive"
          }
        }),
        listVisibleTools: () => [{
          id: "external_services.register",
          operationId: "external_services.register",
          mcpOutlet: "meshrix.gateway",
          inputSchema: { type: "object" },
          risk: "safe_write",
          status: "active"
        }],
        resolveActiveTool: (toolId: unknown) => toolId === "external_services.register" ? { id: "external_services.register", status: "active" } : null,
        executeTool: async ({ toolId, dryRun = false }: Record<string, any>) => {
          executedDryRuns.push({ toolId: String(toolId), dryRun: Boolean(dryRun) });
          return { ok: true, status: 200, payload: { result: { preview: Boolean(dryRun), mutated: !dryRun } } };
        },
        verifyCurrentApprovedMcpOperation: async ({ toolId }: Record<string, any>) => {
          verifiedApprovals.push(String(toolId));
          return {
            status: "approved",
            ref: "apr-1",
            revision: "apr-rev-1",
            expiresAt: Date.now() + 60_000,
            approvedPendingOperation: { pendingOperationId: "apr-1", status: "approved", operationId: String(toolId), approvalScope: "single" }
          };
        }
      },
      upstreamGatewayRegistry: {
        listMcpTools: async () => ({ items: activeUpstreamItems }),
        evaluateDiscoveredMcpToolAudience: ({ subject, tool }: Record<string, any>) => ({
          allowed: subject?.subjectId === "subject-a" || tool?._meta?.serviceId === "service-b"
        }),
        executePublishedMcpRoute: async () => ({ ok: true, payload: { deployed: true } })
      },
      operationProofSubstrate: {
        beginLifecycle: async () => ({ ledgerEventId: "evt-1", pactium: { intentId: "intent-1" } }),
        recordReceipt: async () => ({ disposition: "recorded", replayed: false, ledgerEventId: "rcpt-1" }),
        finishLifecycle: async () => {}
      }
    });
    await platform.gateway.start();
    try {
      // 1. Subject A sees both colliding tools; Subject B (only allowed service-b) does not evict Subject A's active route.
      const listA = await platform.adapter.handle(modernHttpRequest("tools/list", 1));
      const toolsForA = (listA.body as { result: { tools: Array<{ name: string; _meta?: { serviceId?: string } }> } }).result.tools;
      const renamedDestructiveName = toolsForA.find((t) => t._meta?.serviceId === "service-a")?.name;
      expect(renamedDestructiveName).toMatch(/^upstream\.collision\.deploy_[0-9a-f]{16}$/u);

      activePrincipal = "subject-b";
      const listB = await platform.adapter.handle(modernHttpRequest("tools/list", 2));
      const toolsForB = (listB.body as { result: { tools: Array<{ name: string; _meta?: { serviceId?: string } }> } }).result.tools;
      expect(toolsForB.map((t) => t._meta?.serviceId).filter(Boolean)).toEqual(["service-b"]);
      expect(platform.gateway.catalogStore.snapshot().routes.size).toBe(5);

      // 2. Calling tools/call on the normalized colliding publicName resolves verifyCurrentApprovedMcpOperation cleanly.
      activePrincipal = "subject-a";
      const approvedCall = await platform.adapter.handle(modernHttpRequest("tools/call", 3, {
        name: renamedDestructiveName,
        arguments: {}
      }));
      expect(approvedCall.status).toBe(200);
      expect(verifiedApprovals.length).toBeGreaterThanOrEqual(1);

      // 3. Tenant B's upstream routes stay isolated by tenant routeRef and LRU partition bounds prevent 10,000-route capacity DoS.
      activeTenant = "tenant-b";
      for (let idx = 0; idx < 300; idx += 1) {
        activePrincipal = `ephemeral-${idx}`;
        const ephemeralTool = publicUpstreamMcpTool({
          schemaPort: createGatewaySchemaPort(),
          service: service(`ephemeral-svc-${idx}`, "read_only"),
          tool: { name: `op_${idx}`, inputSchema: { type: "object" } }
        });
        activeUpstreamItems = [ephemeralTool];
        const res = await platform.adapter.handle(modernHttpRequest("tools/list", 100 + idx));
        expect(res.status).toBe(200);
      }
      expect(platform.gateway.catalogStore.snapshot().routes.size).toBeLessThan(300);

      // 4. dryRun: true on meshrix.gateway forwards dryRun=true to toolProvider.executeTool without mutating state.
      const dryRunReply = await platform.adapter.handle(modernHttpRequest("tools/call", 999, {
        name: "meshrix.gateway",
        arguments: {
          operation: "external_services.register",
          dryRun: true,
          input: { serviceId: "svc-preview" }
        }
      }));
      expect(dryRunReply.status).toBe(200);
      expect(executedDryRuns).toEqual([{ toolId: "external_services.register", dryRun: true }]);
    } finally {
      await platform.close();
    }
  });

  it("[GC-034] a malformed upstream schema cannot evict a healthy neighbor", async () => {
    const healthy = publicUpstreamMcpTool({ schemaPort: createGatewaySchemaPort(), service: { serviceId: "healthy", operations: [{ operationKey: canned1, risk: "read_only" }] }, tool: { name: "read", inputSchema: { type: "object" } } });
    const malformed = { ...healthy, name: "bad", inputSchema: { $ref: "https://external.invalid/schema" }, _meta: { ...healthy._meta, serviceId: "malformed" } };
    const platform = createPlatformMcpGateway({
      toolSkillManagementProvider: { authorizeMcpClientRequest: async () => ({ ok: true, grant: { revision: "grant-1", subjectId: "synthetic" } }), listVisibleTools: () => [] },
      upstreamGatewayRegistry: { listMcpTools: async () => ({ items: [malformed, healthy] }), evaluateDiscoveredMcpToolAudience: () => ({ allowed: true }) }
    });
    await platform.gateway.start();
    try {
      const page = await platform.adapter.handle(modernHttpRequest("tools/list", 1));
      const tools = (page.body as { result: { tools: Array<{ _meta?: { serviceId?: string } }> } }).result.tools;
      expect(tools.some((tool) => tool._meta?.serviceId === "healthy")).toBe(true);
      expect(tools.some((tool) => tool._meta?.serviceId === "malformed")).toBe(false);
    } finally { await platform.close(); }
  });
});
