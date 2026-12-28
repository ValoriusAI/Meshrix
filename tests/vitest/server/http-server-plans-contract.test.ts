import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  ENVELOPE_DOMAINS,
  PACTIUM_SIGNATURE_ALGORITHM,
  computeMerkleTreeRoot,
  ledgerLeafHash,
  verifyQuorumEnvelope,
  type EligibleSigner
} from "pactium";

import { createMeshrixPactiumRuntime } from "@meshrix/foundation/checkpoint/tree/pactium-runtime";
import {
  createGovernedPlanService,
  type GovernedPlanService
} from "@meshrix/server-runtime/plans/governed-plan-service";
import { createHttpServerRequestHandler } from "../../../apps/server/runtime/http-server-routes.ts";
import { createGovernedPlansRequestGuard } from "../../../apps/server/runtime/http-server-plans.ts";

class CapturedResponse extends EventEmitter {
  readonly headers: Record<string, unknown> = {};
  readonly chunks: Buffer[] = [];
  statusCode = 200;
  headersSent = false;

  setHeader(name: string, value: unknown): void {
    this.headers[name.toLowerCase()] = value;
  }

  getHeader(name: string): unknown {
    return this.headers[name.toLowerCase()];
  }

  writeHead(statusCode: number, headers: Record<string, unknown> = {}): void {
    this.statusCode = statusCode;
    this.headersSent = true;
    for (const [name, value] of Object.entries(headers)) this.setHeader(name, value);
  }

  write(chunk: unknown): void {
    if (chunk !== undefined && chunk !== null) {
      this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    }
  }

  end(chunk?: unknown): void {
    if (chunk !== undefined && chunk !== null) this.write(chunk);
    this.emit("finish");
  }
}

function createPlansHandler(
  governedPlanService: GovernedPlanService,
  overrides: Record<string, unknown> = {}
) {
  return createHttpServerRequestHandler({
    activeApiOperations: [],
    consoleAuth: {
      getSessionFromRequest: () => null
    },
    controllers: {},
    distPath: "",
    getDiscoveryState: () => ({}),
    getListenUrl: () => "https://gateway.example.test",
    getOperationPermissionPlatform: () => null,
    governedPlanService,
    lifecycle: {
      beginRequest: () => new AbortController(),
      endRequest: vi.fn(),
      getInFlightCount: () => 1,
      markSocketActive: vi.fn(),
      markSocketIdle: vi.fn()
    },
    operationAuditStore: null,
    operationConcurrencyScope: "plans-contract-test",
    proxyApiRequest: vi.fn(),
    rateLimits: { windowMs: 60_000 },
    registeredCoreProvider: {
      findHttpRouteTemplate: () => "",
      findProxyRegisteredApiRequest: () => null,
      dispatchRegisteredHttpOperation: async () => false
    },
    runtimeLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    securityPermissions: {
      authorizeOperation: vi.fn(async () => ({ ok: true })),
      verifyProcessIdentity: vi.fn(async () => ({ ok: true }))
    },
    subjectRateLimiter: { shouldAllow: () => ({ allowed: true }) },
    tenantRateLimiter: { shouldAllow: () => ({ allowed: true }) },
    toolSkillManagementProvider: {},
    platformMcpGatewayAdapter: null,
    upstreamGatewayRegistryForMcp: null,
    ipRateLimiter: { shouldAllow: () => ({ allowed: true }) },
    ...overrides
  });
}

async function invoke(
  handler: ReturnType<typeof createPlansHandler>,
  method: string,
  urlPath: string,
  options: {
    headers?: Record<string, string | string[]>;
    body?: Record<string, unknown>;
  } = {}
) {
  const encodedBody = options.body !== undefined ? JSON.stringify(options.body) : "";
  const request: any = Readable.from(encodedBody ? [Buffer.from(encodedBody)] : []);
  request.method = method;
  request.url = urlPath;
  request.headers = {
    accept: "application/json",
    ...(encodedBody
      ? {
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(encodedBody))
        }
      : {}),
    ...(options.headers || {})
  };
  request.socket = { remoteAddress: "127.0.0.1", encrypted: false };
  const response = new CapturedResponse();
  await handler(request, response);
  const raw = Buffer.concat(response.chunks).toString("utf8");
  return {
    status: response.statusCode,
    headers: response.headers,
    body: raw ? (JSON.parse(raw) as Record<string, any>) : undefined
  };
}

describe("governed /api/plans single authoritative Pactium plan-tree projection (A4)", () => {
  it("fails closed on missing/invalid bearer tokens, enforces per-account 1..N plan scoping, and emits verifiable Pactium v1 proofs that survive restart", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "meshrix-plans-contract-"));
    const deterministicSeed = new Uint8Array(32).fill(0x37);

    let runtime = createMeshrixPactiumRuntime({ dataDir: tmpDir });
    let service = createGovernedPlanService({
      userDataPath: tmpDir,
      pactiumRuntime: runtime,
      runtimeOptions: { planAuthoritySeed: deterministicSeed }
    });
    let handler = createPlansHandler(service);

    try {
      // 1. Unauthenticated requests must fail closed with 401.
      const unauthList = await invoke(handler, "GET", "/api/plans");
      expect(unauthList.status).toBe(401);
      expect(unauthList.body?.ok).toBe(false);
      expect(unauthList.headers["cache-control"]).toBe("no-store");

      const unauthGet = await invoke(handler, "GET", "/api/plans/plan-alpha");
      expect(unauthGet.status).toBe(401);

      const unauthPost = await invoke(handler, "POST", "/api/plans", {
        body: { planId: "plan-alpha", title: "Should Fail" }
      });
      expect(unauthPost.status).toBe(401);

      // Invalid / malformed bearer token must fail closed with 401.
      const invalidFixture = "invalid-token";
      const badToken = await invoke(handler, "GET", "/api/plans", {
        headers: { authorization: `Bearer ${invalidFixture}` }
      });
      expect(badToken.status).toBe(401);

      const badScheme = await invoke(handler, "GET", "/api/plans", {
        headers: { authorization: "Basic dXNlcjpwYXNz" }
      });
      expect(badScheme.status).toBe(401);

      // 2. Provision operator token + two scoped account tokens.
      const operatorToken = await service.issueAccessToken({
        accountId: "ops-admin",
        accountLabel: "Operator",
        allowedPlanIds: ["*"],
        canWrite: true,
        canManageTokens: true
      });

      const createPlanA = await invoke(handler, "POST", "/api/plans", {
        headers: { authorization: `Bearer ${operatorToken.bearerToken}` },
        body: {
          planId: "plan-alpha",
          title: "Alpha Roadmap",
          description: "Primary track",
          status: "active",
          tasks: [
            { id: "t1", title: "Mount /api/plans", status: "done" },
            { id: "t2", title: "Verify Pactium head", status: "in_progress" }
          ]
        }
      });
      expect(createPlanA.status).toBe(201);
      expect(createPlanA.body?.singleAuthoritativeLedger).toBe("meshrix");
      expect(createPlanA.body?.pactiumHead?.seq).toBe(1);

      const createPlanB = await invoke(handler, "POST", "/api/plans", {
        headers: { authorization: `Bearer ${operatorToken.bearerToken}` },
        body: {
          planId: "plan-beta",
          title: "Beta Delivery",
          tasks: [{ id: "b1", title: "Ship release", status: "open" }]
        }
      });
      expect(createPlanB.status).toBe(201);

      const createPlanGamma = await invoke(handler, "POST", "/api/plans", {
        headers: { authorization: `Bearer ${operatorToken.bearerToken}` },
        body: {
          planId: "plan-gamma",
          title: "Gamma Private",
          tasks: [{ id: "g1", title: "Restricted task", status: "open" }]
        }
      });
      expect(createPlanGamma.status).toBe(201);

      // Issue Token A scoped strictly to ["plan-alpha", "plan-beta"] (read-only) via HTTP endpoint.
      const tokenAResp = await invoke(handler, "POST", "/api/plans/tokens", {
        headers: { authorization: `Bearer ${operatorToken.bearerToken}` },
        body: {
          accountId: "acct-alpha",
          accountLabel: "Alpha Team",
          allowedPlanIds: ["plan-alpha", "plan-beta"],
          canWrite: false
        }
      });
      expect(tokenAResp.status).toBe(201);
      const tokenA = String(tokenAResp.body?.bearerToken || "");
      const tokenAId = String(tokenAResp.body?.tokenId || "");
      expect(tokenA.startsWith("mxpl1.")).toBe(true);

      // Issue Token B scoped strictly to ["plan-gamma"] (read+write).
      const tokenBResp = await invoke(handler, "POST", "/api/plans/tokens", {
        headers: { authorization: `Bearer ${operatorToken.bearerToken}` },
        body: {
          accountId: "acct-gamma",
          accountLabel: "Gamma Writer",
          allowedPlanIds: ["plan-gamma"],
          canWrite: true
        }
      });
      expect(tokenBResp.status).toBe(201);
      const tokenB = String(tokenBResp.body?.bearerToken || "");

      // 3. Enforce A4 account scoping on GET /api/plans and GET /api/plans/:planId.
      const listA = await invoke(handler, "GET", "/api/plans", {
        headers: { authorization: `Bearer ${tokenA}` }
      });
      expect(listA.status).toBe(200);
      expect(listA.body?.singleAuthoritativeLedger).toBe("meshrix");
      expect(listA.body?.count).toBe(2);
      expect(listA.body?.plans.map((p: any) => p.planId)).toEqual(["plan-alpha", "plan-beta"]);

      // Token A must NOT see plan-gamma or nonexistent plans (403 fail closed).
      const deniedGamma = await invoke(handler, "GET", "/api/plans/plan-gamma", {
        headers: { authorization: `Bearer ${tokenA}` }
      });
      expect(deniedGamma.status).toBe(403);
      expect(deniedGamma.body?.error?.code).toBe("plan_access_denied");

      const deniedUnknown = await invoke(handler, "GET", "/api/plans/plan-does-not-exist", {
        headers: { authorization: `Bearer ${tokenA}` }
      });
      expect(deniedUnknown.status).toBe(403);

      // Token A is read-only: POST /api/plans must fail closed with 403.
      const deniedWrite = await invoke(handler, "POST", "/api/plans", {
        headers: { authorization: `Bearer ${tokenA}` },
        body: { planId: "plan-alpha", title: "Unauthorized Edit" }
      });
      expect(deniedWrite.status).toBe(403);
      expect(deniedWrite.body?.error?.code).toBe("plan_write_denied");

      // Token B can update plan-gamma (seq 1 -> 2), but cannot write plan-alpha (403).
      const crossPlanWrite = await invoke(handler, "POST", "/api/plans", {
        headers: { authorization: `Bearer ${tokenB}` },
        body: { planId: "plan-alpha", title: "Cross-Scope Write" }
      });
      expect(crossPlanWrite.status).toBe(403);

      const updateGamma = await invoke(handler, "POST", "/api/plans", {
        headers: { authorization: `Bearer ${tokenB}` },
        body: {
          planId: "plan-gamma",
          title: "Gamma Private v2",
          tasks: [
            { id: "g1", title: "Restricted task", status: "done" },
            { id: "g2", title: "Second task", status: "open" }
          ]
        }
      });
      expect(updateGamma.status).toBe(200);
      expect(updateGamma.body?.pactiumHead?.seq).toBe(2);
      expect(updateGamma.body?.pactiumHead?.prevStateRoot).toBe(
        createPlanGamma.body?.pactiumHead?.stateRoot
      );

      // 4. Verify Pactium v1 RFC 6962 Merkle root + ML-DSA-87 SignedEnvelope on GET /api/plans/plan-alpha.
      const getAlpha = await invoke(handler, "GET", "/api/plans/plan-alpha", {
        headers: { authorization: `Bearer ${tokenA}` }
      });
      expect(getAlpha.status).toBe(200);
      expect(getAlpha.body?.planId).toBe("plan-alpha");
      expect(getAlpha.body?.tasks).toHaveLength(2);

      const head = getAlpha.body?.pactiumHead;
      const computedLeaves = getAlpha.body?.tasks.map((t: unknown) => ledgerLeafHash(t));
      expect(head.leafHashes).toEqual(computedLeaves);
      expect(computeMerkleTreeRoot(head.leafHashes)).toBe(head.root);
      expect(head.stateRoot).toBe(head.root);

      const eligibleSigners: EligibleSigner[] = getAlpha.body?.trustedSigners.map((s: any) => ({
        keyId: s.keyId,
        alg: PACTIUM_SIGNATURE_ALGORITHM,
        pubkey: s.publicKeyB64,
        roles: s.roles
      }));
      const verified = verifyQuorumEnvelope(
        head.envelope,
        { mode: "single", minSigners: 1, eligibleSigners },
        { domain: ENVELOPE_DOMAINS.ledgerHead }
      );
      expect(verified.ok).toBe(true);

      // Tampering with root must fail verification.
      const tamperedEnvelope = {
        ...head.envelope,
        root: "sha256:0000000000000000000000000000000000000000000000000000000000000000"
      };
      const tamperedCheck = verifyQuorumEnvelope(
        tamperedEnvelope,
        { mode: "single", minSigners: 1, eligibleSigners },
        { domain: ENVELOPE_DOMAINS.ledgerHead }
      );
      expect(tamperedCheck.ok).toBe(false);

      // 5. Token list never exposes secrets; revocation immediately invalidates Token A.
      const listedTokens = await invoke(handler, "GET", "/api/plans/tokens", {
        headers: { authorization: `Bearer ${operatorToken.bearerToken}` }
      });
      expect(listedTokens.status).toBe(200);
      expect(JSON.stringify(listedTokens.body)).not.toContain(tokenA);
      expect(JSON.stringify(listedTokens.body)).not.toContain(operatorToken.bearerToken);

      const revokeA = await invoke(handler, "DELETE", `/api/plans/tokens/${tokenAId}`, {
        headers: { authorization: `Bearer ${operatorToken.bearerToken}` }
      });
      expect(revokeA.status).toBe(200);

      const afterRevoke = await invoke(handler, "GET", "/api/plans", {
        headers: { authorization: `Bearer ${tokenA}` }
      });
      expect(afterRevoke.status).toBe(401);

      // 6. Restart durability: reopen runtime + service on same dataDir and verify seq/root/tokens persist.
      await service.close();
      await runtime.close();

      runtime = createMeshrixPactiumRuntime({ dataDir: tmpDir });
      service = createGovernedPlanService({
        userDataPath: tmpDir,
        pactiumRuntime: runtime,
        runtimeOptions: { planAuthoritySeed: deterministicSeed }
      });
      handler = createPlansHandler(service);

      const afterRestart = await invoke(handler, "GET", "/api/plans/plan-gamma", {
        headers: { authorization: `Bearer ${tokenB}` }
      });
      expect(afterRestart.status).toBe(200);
      expect(afterRestart.body?.pactiumHead?.seq).toBe(2);
      expect(afterRestart.body?.pactiumHead?.stateRoot).toBe(
        updateGamma.body?.pactiumHead?.stateRoot
      );
      expect(afterRestart.body?.title).toBe("Gamma Private v2");

      // Revoked Token A remains revoked after restart.
      const stillRevoked = await invoke(handler, "GET", "/api/plans", {
        headers: { authorization: `Bearer ${tokenA}` }
      });
      expect(stillRevoked.status).toBe(401);
    } finally {
      await service.close();
      await runtime.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("verifies bearer tokens via O(1) tokenHash lookup and lists plans from lightweight plan-summary records without loading full task arrays", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "meshrix-plans-index-perf-"));
    const runtime = createMeshrixPactiumRuntime({ dataDir: tmpDir });
    const readKeys: Array<{ scope: string; key: string }> = [];
    const baseStorage = runtime.storage;
    const spiedStorage = {
      ...baseStorage,
      async getProtocolObject(scope: string, key: string, fallback?: unknown) {
        readKeys.push({ scope, key });
        return baseStorage.getProtocolObject(scope, key, fallback);
      }
    };
    const service = createGovernedPlanService({
      userDataPath: tmpDir,
      pactiumRuntime: { storage: spiedStorage },
      runtimeOptions: { planAuthoritySeed: new Uint8Array(32).fill(0x41) }
    });

    try {
      const issued = await service.issueAccessToken({
        accountId: "acct-perf",
        allowedPlanIds: ["*"],
        canWrite: true
      });
      for (let i = 0; i < 5; i += 1) {
        await service.upsertPlan({
          planId: `plan-perf-${i}`,
          title: `Perf Plan ${i}`,
          tasks: Array.from({ length: 20 }, (_, t) => ({
            id: `t-${i}-${t}`,
            title: `Task ${t}`,
            status: "open"
          }))
        });
      }

      // 1. verifyBearerToken must do O(1) token-hash:<sha256> lookup without reading the full `tokens` array.
      readKeys.length = 0;
      const principal = await service.verifyBearerToken(issued.bearerToken);
      expect(principal?.tokenId).toBe(issued.tokenId);
      expect(readKeys.some((r) => r.scope === "meshrix:plan-access" && r.key === "tokens")).toBe(false);
      expect(readKeys.some((r) => r.scope === "meshrix:plan-access" && r.key.startsWith("token-hash:sha256:"))).toBe(true);

      // 2. listPlansForPrincipal must read `plan-summary:<id>` and NEVER load full `plan:<id>` payloads.
      readKeys.length = 0;
      const listed = await service.listPlansForPrincipal(principal!);
      expect(listed.count).toBe(5);
      expect(listed.plans[0]?.taskCount).toBe(20);
      expect(readKeys.some((r) => r.scope === "meshrix:governed-plans" && r.key.startsWith("plan:"))).toBe(false);
      expect(readKeys.filter((r) => r.scope === "meshrix:governed-plans" && r.key.startsWith("plan-summary:"))).toHaveLength(5);
    } finally {
      await service.close();
      await runtime.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports minimal plan creation, non-destructive partial POST and PATCH merges, and token ttl/access/null-expiry shorthands (J02, J03, J12)", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "meshrix-plans-ergonomics-"));
    const runtime = createMeshrixPactiumRuntime({ dataDir: tmpDir });
    const service = createGovernedPlanService({
      userDataPath: tmpDir,
      pactiumRuntime: runtime,
      runtimeOptions: { planAuthoritySeed: new Uint8Array(32).fill(0x52) }
    });
    const handler = createPlansHandler(service);

    try {
      const admin = await service.issueAccessToken({
        accountId: "acct-admin",
        allowedPlanIds: ["*"],
        canWrite: true,
        canManageTokens: true
      });
      const adminHeaders = { authorization: `Bearer ${admin.bearerToken}` };

      // J12: planId + access + ttl shorthands and explicit null expiresAt
      const issuedWithNull = await invoke(handler, "POST", "/api/plans/tokens", {
        headers: adminHeaders,
        body: {
          accountId: "acct-null-exp",
          planId: "plan-scoped-1",
          access: "read",
          expiresAt: null
        }
      });
      expect(issuedWithNull.status).toBe(201);
      expect(issuedWithNull.body?.expiresAt).toBeNull();
      expect(issuedWithNull.body?.allowedPlanIds).toEqual(["plan-scoped-1"]);
      expect(issuedWithNull.body?.canWrite).toBe(false);

      const issuedWithTtl = await invoke(handler, "POST", "/api/plans/tokens", {
        headers: adminHeaders,
        body: {
          accountId: "acct-ttl",
          planId: "plan-scoped-1",
          access: "write",
          ttl: "7d"
        }
      });
      expect(issuedWithTtl.status).toBe(201);
      expect(typeof issuedWithTtl.body?.expiresAt).toBe("string");
      expect(Date.parse(issuedWithTtl.body?.expiresAt)).toBeGreaterThan(Date.now());
      expect(issuedWithTtl.body?.canWrite).toBe(true);
      expect(issuedWithTtl.body?.canManageTokens).toBe(false);

      // J02: minimal {title, tasks: ["..."]} auto-allocates planId and task IDs for wildcard principal
      const created = await invoke(handler, "POST", "/api/plans", {
        headers: adminHeaders,
        body: {
          title: "Release",
          tasks: ["Build", "Verify"]
        }
      });
      expect(created.status).toBe(201);
      const generatedPlanId = String(created.body?.planId || "");
      expect(generatedPlanId.length).toBeGreaterThan(0);
      expect(created.body?.tasks).toHaveLength(2);
      expect(created.body?.tasks[0]?.title).toBe("Build");
      expect(created.body?.tasks[1]?.title).toBe("Verify");

      // Scoped token MUST still specify an explicit planId
      const scopedNoId = await invoke(handler, "POST", "/api/plans", {
        headers: { authorization: `Bearer ${issuedWithTtl.body?.bearerToken}` },
        body: { title: "Unauthorized implicit plan", tasks: ["x"] }
      });
      expect(scopedNoId.status).toBe(400);

      // J03: partial POST omitting tasks does NOT wipe existing tasks
      const partialPost = await invoke(handler, "POST", "/api/plans", {
        headers: adminHeaders,
        body: { planId: generatedPlanId, title: "Release 1.1" }
      });
      expect(partialPost.status).toBe(200);
      expect(partialPost.body?.title).toBe("Release 1.1");
      expect(partialPost.body?.tasks).toHaveLength(2);

      // J03: PATCH supports non-destructive addTasks and completeTasks
      const firstTaskId = created.body?.tasks[0]?.id;
      const patched = await invoke(handler, "PATCH", `/api/plans/${encodeURIComponent(generatedPlanId)}`, {
        headers: adminHeaders,
        body: {
          addTasks: ["Publish"],
          completeTasks: [firstTaskId]
        }
      });
      expect(patched.status).toBe(200);
      expect(patched.body?.title).toBe("Release 1.1");
      expect(patched.body?.tasks).toHaveLength(3);
      expect(patched.body?.tasks[0]?.status).toBe("completed");
      expect(patched.body?.tasks[2]?.title).toBe("Publish");
    } finally {
      await service.close();
      await runtime.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces default-deny on all /api/plans* variants, 1 MiB body cap (413), anti-replay timestamp/nonce, trusted cf-connecting-ip, and per-IP/invalid-auth/per-token burst limits", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "meshrix-plans-security-"));
    const runtime = createMeshrixPactiumRuntime({ dataDir: tmpDir });
    const service = createGovernedPlanService({
      userDataPath: tmpDir,
      pactiumRuntime: runtime,
      runtimeOptions: { planAuthoritySeed: new Uint8Array(32).fill(0x63) }
    });
    const prevTrusted = process.env.MESHRIX_TRUSTED_PROXIES;
    process.env.MESHRIX_TRUSTED_PROXIES = "127.0.0.1,::1,172.16.0.0/12";

    try {
      const handler = createPlansHandler(service);

      // 1. Default-deny across trailing slash, v1, tokens, and deep subpaths
      for (const p of [
        "/api/plans/",
        "/api/plans/tokens",
        "/api/plans/tokens/tok_x",
        "/api/v1/plans",
        "/api/v1/plans/alpha/extra"
      ]) {
        const res = await invoke(handler, "GET", p);
        expect(res.status, p).toBe(401);
        expect(res.headers["cache-control"]).toBe("no-store");
      }

      const writer = await service.issueAccessToken({
        accountId: "acct-sec",
        allowedPlanIds: ["plan-sec"],
        canWrite: true
      });
      const authHeaders = { authorization: `Bearer ${writer.bearerToken}` };

      // 2. Hard 1 MiB (1_048_576 bytes) streamed body cap returns 413 before buffering
      const oversizedPayload = JSON.stringify({
        planId: "plan-sec",
        title: "Oversized",
        description: "a".repeat(1_048_576 + 128)
      });
      const reqLarge: any = Readable.from([Buffer.from(oversizedPayload)]);
      reqLarge.method = "POST";
      reqLarge.url = "/api/plans";
      reqLarge.headers = {
        accept: "application/json",
        "content-type": "application/json",
        "content-length": String(Buffer.byteLength(oversizedPayload)),
        ...authHeaders
      };
      reqLarge.socket = { remoteAddress: "127.0.0.1", encrypted: false };
      const resLarge = new CapturedResponse();
      await handler(reqLarge, resLarge);
      expect(resLarge.statusCode).toBe(413);

      // Also verify streamed oversized body WITHOUT Content-Length header returns 413
      const chunk = Buffer.alloc(512 * 1024, 0x61);
      const reqStreamLarge: any = Readable.from([chunk, chunk, Buffer.alloc(1024, 0x62)]);
      reqStreamLarge.method = "POST";
      reqStreamLarge.url = "/api/plans";
      reqStreamLarge.headers = {
        accept: "application/json",
        "content-type": "application/json",
        ...authHeaders
      };
      reqStreamLarge.socket = { remoteAddress: "127.0.0.1", encrypted: false };
      const resStreamLarge = new CapturedResponse();
      await handler(reqStreamLarge, resStreamLarge);
      expect(resStreamLarge.statusCode).toBe(413);

      // 3. Anti-replay timestamp skew + nonce replay rejection
      const nowSec = String(Math.floor(Date.now() / 1000));
      const staleSec = String(Math.floor((Date.now() - 600_000) / 1000));
      const futureSec = String(Math.floor((Date.now() + 600_000) / 1000));
      expect((await invoke(handler, "GET", "/api/plans", {
        headers: { ...authHeaders, "x-meshrix-timestamp": nowSec, "x-meshrix-nonce": "nonce-valid-00000001" }
      })).status).toBe(200);
      const replayRes = await invoke(handler, "GET", "/api/plans", {
        headers: { ...authHeaders, "x-meshrix-timestamp": nowSec, "x-meshrix-nonce": "nonce-valid-00000001" }
      });
      expect(replayRes.status).toBe(409);
      expect(replayRes.body?.error?.code).toBe("plans_nonce_replayed");
      expect((await invoke(handler, "GET", "/api/plans", {
        headers: { ...authHeaders, "x-meshrix-timestamp": staleSec }
      })).status).toBe(401);
      expect((await invoke(handler, "GET", "/api/plans", {
        headers: { ...authHeaders, "x-meshrix-timestamp": futureSec }
      })).status).toBe(401);
      expect((await invoke(handler, "GET", "/api/plans", {
        headers: { ...authHeaders, "x-meshrix-timestamp": "not-a-time" }
      })).status).toBe(401);
      expect((await invoke(handler, "GET", "/api/plans", {
        headers: { ...authHeaders, "x-meshrix-nonce": "short" }
      })).status).toBe(400);

      // 4. Steeper invalid-auth rate limit per IP (default 20/min) returns 429 + Retry-After
      const prevAuthFailLimit = process.env.MESHRIX_PLANS_RATE_LIMIT_AUTH_FAIL_IP_PER_MINUTE;
      process.env.MESHRIX_PLANS_RATE_LIMIT_AUTH_FAIL_IP_PER_MINUTE = "3";
      try {
        const strictHandler = createPlansHandler(service);
        for (let i = 0; i < 3; i += 1) {
          const res = await invoke(strictHandler, "GET", "/api/plans", {
            headers: {
              authorization: "Bearer invalid-token",
              "cf-connecting-ip": "203.0.113.50"
            }
          });
          expect(res.status).toBe(401);
        }
        const limited = await invoke(strictHandler, "GET", "/api/plans", {
          headers: {
            authorization: "Bearer invalid-token",
            "cf-connecting-ip": "203.0.113.50"
          }
        });
        expect(limited.status).toBe(429);
        expect(Number(limited.headers["retry-after"])).toBeGreaterThanOrEqual(1);

        // Distinct trusted client IP through CIDR peer is not blocked by 203.0.113.50's bucket
        const reqOtherIp: any = Readable.from([]);
        reqOtherIp.method = "GET";
        reqOtherIp.url = "/api/plans";
        reqOtherIp.headers = {
          accept: "application/json",
          "cf-connecting-ip": "203.0.113.51",
          ...authHeaders
        };
        reqOtherIp.socket = { remoteAddress: "172.18.0.1", encrypted: false };
        const resOtherIp = new CapturedResponse();
        await strictHandler(reqOtherIp, resOtherIp);
        expect(resOtherIp.statusCode).toBe(200);
      } finally {
        if (prevAuthFailLimit === undefined) delete process.env.MESHRIX_PLANS_RATE_LIMIT_AUTH_FAIL_IP_PER_MINUTE;
        else process.env.MESHRIX_PLANS_RATE_LIMIT_AUTH_FAIL_IP_PER_MINUTE = prevAuthFailLimit;
      }

      // 5. Spoofed cf-connecting-ip from untrusted peer cannot evade per-IP rate limiting
      const guard = createGovernedPlansRequestGuard({ perIpLimit: 2, perTokenLimit: 100, perIpAuthFailLimit: 2 });
      const invokeFrom = async (remoteAddress: string, cfIp: string) => {
        const req: any = Readable.from([]);
        req.method = "GET";
        req.url = "/api/plans";
        req.headers = { accept: "application/json", "cf-connecting-ip": cfIp, ...authHeaders };
        req.socket = { remoteAddress, encrypted: false };
        const res = new CapturedResponse();
        const { handleGovernedPlansRequest } = await import("../../../apps/server/runtime/http-server-plans.ts");
        await handleGovernedPlansRequest({
          request: req,
          response: res,
          requestBody: Buffer.alloc(0),
          method: "GET",
          url: new URL("/api/plans", "http://127.0.0.1"),
          consoleAuth: { getSessionFromRequest: () => null },
          operationPermissionPlatform: null,
          governedPlanService: service,
          plansGuard: guard
        });
        return res.statusCode;
      };
      expect(await invokeFrom("198.51.100.99", "203.0.113.1")).toBe(200);
      expect(await invokeFrom("198.51.100.99", "203.0.113.2")).toBe(200);
      expect(await invokeFrom("198.51.100.99", "203.0.113.3")).toBe(429);

      // 6. Per-token burst limit applies across distinct IPs
      const tokGuard = createGovernedPlansRequestGuard({ perIpLimit: 100, perTokenLimit: 2, perIpAuthFailLimit: 10 });
      const invokeWithGuard = async (cfIp: string) => {
        const req: any = Readable.from([]);
        req.method = "GET";
        req.url = "/api/plans";
        req.headers = { accept: "application/json", "cf-connecting-ip": cfIp, ...authHeaders };
        req.socket = { remoteAddress: "127.0.0.1", encrypted: false };
        const res = new CapturedResponse();
        const { handleGovernedPlansRequest } = await import("../../../apps/server/runtime/http-server-plans.ts");
        await handleGovernedPlansRequest({
          request: req,
          response: res,
          requestBody: Buffer.alloc(0),
          method: "GET",
          url: new URL("/api/plans", "http://127.0.0.1"),
          consoleAuth: { getSessionFromRequest: () => null },
          operationPermissionPlatform: null,
          governedPlanService: service,
          plansGuard: tokGuard
        });
        return res.statusCode;
      };
      expect(await invokeWithGuard("203.0.113.10")).toBe(200);
      expect(await invokeWithGuard("203.0.113.11")).toBe(200);
      expect(await invokeWithGuard("203.0.113.12")).toBe(429);
    } finally {
      if (prevTrusted === undefined) delete process.env.MESHRIX_TRUSTED_PROXIES;
      else process.env.MESHRIX_TRUSTED_PROXIES = prevTrusted;
      await service.close();
      await runtime.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
