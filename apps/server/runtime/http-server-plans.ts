import { createHash } from "node:crypto";
import { sendJson } from "#meshrix/http-utils";
import {
  isValidGovernedPlanId,
  principalCanAccessPlan,
  type GovernedPlanAccessPrincipal,
  type GovernedPlanService
} from "@meshrix/server-runtime/plans/governed-plan-service";
import {
  createFixedWindowRateLimiter,
  normalizeClientIp,
  parsePositiveInt,
  sendRateLimitResponse
} from "./http-server-middleware.ts";

const PLANS_COLLECTION_PATHS = new Set<string>(["/api/plans", "/api/v1/plans"]);
const PLAN_TOKENS_COLLECTION_PATHS = new Set<string>(["/api/plans/tokens", "/api/v1/plans/tokens"]);
const PLAN_TOKEN_ITEM_PATTERN = /^\/api(?:\/v1)?\/plans\/tokens\/([^/]+)$/u;
const PLAN_ITEM_PATTERN = /^\/api(?:\/v1)?\/plans\/([^/]+)$/u;
const PLANS_MAX_BODY_BYTES = 1_048_576; // 1 MiB
const DEFAULT_TIMESTAMP_SKEW_MS = 300_000; // 5 minutes
const DEFAULT_MAX_NONCE_ENTRIES = 10_000;
const NONCE_PATTERN = /^[A-Za-z0-9._:-]{16,128}$/u;

export interface GovernedPlansGuardOptions {
  readonly windowMs?: number;
  readonly perIpLimit?: number;
  readonly perIpAuthFailLimit?: number;
  readonly perTokenLimit?: number;
  readonly maxBuckets?: number;
  readonly timestampSkewMs?: number;
  readonly maxNonces?: number;
  readonly now?: () => number;
}

interface NonceReplayEntry {
  readonly nonce: string;
  readonly expiresAt: number;
}

export interface GovernedPlansRequestGuard {
  readonly windowMs: number;
  readonly timestampSkewMs: number;
  checkIpRate(clientIp: string): any;
  checkAuthFailureRate(clientIp: string): any;
  checkTokenRate(tokenKey: string): any;
  checkAntiReplay(request: any): { ok: true } | { ok: false; status: number; code: string; error: string };
}

function headerValues(request: any, targetName: string): string[] {
  const lower = targetName.toLowerCase();
  return Object.entries(request?.headers || {})
    .filter(([name]) => String(name || "").toLowerCase() === lower)
    .flatMap(([, value]) => (Array.isArray(value) ? value : [value]))
    .map((item) => String(item ?? ""));
}

function parseRequestTimestampMs(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d{10}$/u.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isSafeInteger(seconds) ? seconds * 1000 : null;
  }
  if (/^\d{13}$/u.test(trimmed)) {
    const ms = Number(trimmed);
    return Number.isSafeInteger(ms) ? ms : null;
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u.test(trimmed)) {
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

export function createGovernedPlansRequestGuard(
  options: GovernedPlansGuardOptions = {}
): GovernedPlansRequestGuard {
  const windowMs = Math.max(
    1_000,
    parsePositiveInt(
      options.windowMs,
      parsePositiveInt(process.env.MESHRIX_PLANS_RATE_LIMIT_WINDOW_MS, 60_000)
    )
  );
  const perIpLimit = parsePositiveInt(
    options.perIpLimit,
    parsePositiveInt(process.env.MESHRIX_PLANS_RATE_LIMIT_IP_PER_MINUTE, 120)
  );
  const perIpAuthFailLimit = parsePositiveInt(
    options.perIpAuthFailLimit,
    parsePositiveInt(process.env.MESHRIX_PLANS_RATE_LIMIT_AUTH_FAIL_IP_PER_MINUTE, 20)
  );
  const perTokenLimit = parsePositiveInt(
    options.perTokenLimit,
    parsePositiveInt(process.env.MESHRIX_PLANS_RATE_LIMIT_TOKEN_PER_MINUTE, 120)
  );
  const maxBuckets = parsePositiveInt(options.maxBuckets, 10_000);
  const timestampSkewMs = Math.max(
    1_000,
    parsePositiveInt(
      options.timestampSkewMs,
      parsePositiveInt(process.env.MESHRIX_PLANS_TIMESTAMP_SKEW_MS, DEFAULT_TIMESTAMP_SKEW_MS)
    )
  );
  const maxNonces = Math.max(16, Math.min(100_000, parsePositiveInt(options.maxNonces, DEFAULT_MAX_NONCE_ENTRIES)));
  const clock = typeof options.now === "function" ? options.now : () => Date.now();

  const ipLimiter = createFixedWindowRateLimiter({
    limit: perIpLimit,
    windowMs,
    label: "plans-ip",
    maxBuckets
  });
  const authFailLimiter = createFixedWindowRateLimiter({
    limit: perIpAuthFailLimit,
    windowMs,
    label: "plans-auth-fail-ip",
    maxBuckets
  });
  const tokenLimiter = createFixedWindowRateLimiter({
    limit: perTokenLimit,
    windowMs,
    label: "plans-token",
    maxBuckets
  });

  const activeNonces = new Map<string, number>();
  const nonceQueue: NonceReplayEntry[] = [];
  let nonceQueueHead = 0;

  function pruneExpiredNonces(nowMs: number): void {
    while (nonceQueueHead < nonceQueue.length) {
      const entry = nonceQueue[nonceQueueHead];
      if (!entry || entry.expiresAt > nowMs) break;
      nonceQueueHead += 1;
      if (activeNonces.get(entry.nonce) === entry.expiresAt) {
        activeNonces.delete(entry.nonce);
      }
    }
    if (nonceQueueHead > 1024 && nonceQueueHead * 2 >= nonceQueue.length) {
      nonceQueue.splice(0, nonceQueueHead);
      nonceQueueHead = 0;
    }
  }

  return Object.freeze({
    windowMs,
    timestampSkewMs,
    checkIpRate(clientIp: string) {
      return ipLimiter.shouldAllow(`plans-ip:${clientIp || "unknown"}`);
    },
    checkAuthFailureRate(clientIp: string) {
      return authFailLimiter.shouldAllow(`plans-auth-fail:${clientIp || "unknown"}`);
    },
    checkTokenRate(tokenKey: string) {
      return tokenLimiter.shouldAllow(`plans-token:${tokenKey || "unknown"}`);
    },
    checkAntiReplay(request: any) {
      const tsHeaders = headerValues(request, "x-meshrix-timestamp");
      const nonceHeaders = headerValues(request, "x-meshrix-nonce");
      if (tsHeaders.length > 1) {
        return {
          ok: false as const,
          status: 400,
          code: "plans_timestamp_ambiguous",
          error: "Multiple X-Meshrix-Timestamp headers are not permitted."
        };
      }
      if (nonceHeaders.length > 1) {
        return {
          ok: false as const,
          status: 400,
          code: "plans_nonce_ambiguous",
          error: "Multiple X-Meshrix-Nonce headers are not permitted."
        };
      }
      const nowMs = clock();
      if (tsHeaders.length === 1) {
        const parsedMs = parseRequestTimestampMs(tsHeaders[0]);
        if (parsedMs === null) {
          return {
            ok: false as const,
            status: 401,
            code: "plans_timestamp_invalid",
            error: "X-Meshrix-Timestamp must be epoch seconds, epoch milliseconds, or ISO-8601."
          };
        }
        if (Math.abs(nowMs - parsedMs) > timestampSkewMs) {
          return {
            ok: false as const,
            status: 401,
            code: "plans_timestamp_skew_exceeded",
            error: "Request timestamp is outside the allowed anti-replay window."
          };
        }
      }
      if (nonceHeaders.length === 1) {
        const nonce = nonceHeaders[0].trim();
        if (!NONCE_PATTERN.test(nonce)) {
          return {
            ok: false as const,
            status: 400,
            code: "plans_nonce_invalid",
            error: "X-Meshrix-Nonce must be 16..128 ASCII characters ([A-Za-z0-9._:-])."
          };
        }
        pruneExpiredNonces(nowMs);
        if (activeNonces.has(nonce)) {
          return {
            ok: false as const,
            status: 409,
            code: "plans_nonce_replayed",
            error: "Request nonce has already been used within the replay window."
          };
        }
        if (activeNonces.size >= maxNonces) {
          return {
            ok: false as const,
            status: 429,
            code: "plans_replay_cache_full",
            error: "Replay protection window is temporarily saturated; retry shortly."
          };
        }
        const expiresAt = nowMs + timestampSkewMs;
        activeNonces.set(nonce, expiresAt);
        nonceQueue.push({ nonce, expiresAt });
      }
      return { ok: true as const };
    }
  });
}

const defaultPlansGuard = createGovernedPlansRequestGuard();

function authorizationHeaderValues(request: any): string[] {
  return headerValues(request, "authorization");
}

function bearerTokenRateLimitKey(request: any): string {
  const authHeaders = authorizationHeaderValues(request);
  if (authHeaders.length !== 1) return "";
  const match = authHeaders[0].trim().match(/^Bearer\s+(\S+)$/iu);
  if (!match) return "";
  return `tok:${createHash("sha256").update(match[1], "utf8").digest("hex").slice(0, 24)}`;
}

function sendPlanJson(response: any, status: number, payload: Record<string, unknown>, extraHeaders: Record<string, string> = {}): void {
  response.setHeader("Cache-Control", "no-store");
  for (const [k, v] of Object.entries(extraHeaders)) {
    response.setHeader(k, v);
  }
  sendJson(response, status, payload);
}

function parseJsonBody(requestBody: Buffer): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  if (!Buffer.isBuffer(requestBody) || requestBody.length === 0) {
    return { ok: false, error: "Request body must be a JSON object." };
  }
  try {
    const parsed = JSON.parse(requestBody.toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "Request body must be a JSON object." };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, error: "Request body must be valid JSON." };
  }
}

function deriveGrantPlanScopes(scopes: readonly string[]): {
  allowedPlanIds: string[];
  canWrite: boolean;
  canManageTokens: boolean;
} {
  const allowed = new Set<string>();
  let wildcard = false;
  let canWrite = false;
  let canManageTokens = false;

  for (const raw of scopes) {
    const scope = String(raw || "").trim();
    if (!scope) continue;
    if (scope === "plan:*" || scope === "plans:*") {
      wildcard = true;
    } else if (scope === "plans:write") {
      canWrite = true;
    } else if (scope === "plans:admin") {
      canWrite = true;
      canManageTokens = true;
      wildcard = true;
    } else if (scope.startsWith("plan:")) {
      const candidate = scope.slice("plan:".length).trim();
      if (candidate === "*") {
        wildcard = true;
      } else if (isValidGovernedPlanId(candidate)) {
        allowed.add(candidate);
      }
    }
  }

  return {
    allowedPlanIds: wildcard ? ["*"] : [...allowed].sort(),
    canWrite,
    canManageTokens
  };
}

async function authenticatePlansRequest({
  request,
  requestBody,
  url,
  method,
  consoleAuth,
  operationPermissionPlatform,
  governedPlanService
}: {
  request: any;
  requestBody: Buffer;
  url: URL;
  method: string;
  consoleAuth: any;
  operationPermissionPlatform: any;
  governedPlanService: GovernedPlanService;
}): Promise<
  | { ok: true; principal: GovernedPlanAccessPrincipal }
  | { ok: false; status: number; code: string; error: string }
> {
  const authHeaders = authorizationHeaderValues(request);
  if (authHeaders.length > 1) {
    return {
      ok: false,
      status: 401,
      code: "plans_authorization_ambiguous",
      error: "Multiple Authorization headers are not permitted."
    };
  }

  if (authHeaders.length === 1) {
    const rawHeader = authHeaders[0].trim();
    const match = rawHeader.match(/^Bearer\s+(\S+)$/iu);
    if (!match) {
      return {
        ok: false,
        status: 401,
        code: "plans_authorization_malformed",
        error: "Authorization header must use the Bearer scheme."
      };
    }
    const rawToken = match[1];
    const planPrincipal = await governedPlanService.verifyBearerToken(rawToken);
    if (planPrincipal) {
      return { ok: true, principal: planPrincipal };
    }

    if (
      rawToken.startsWith("ock_") &&
      typeof operationPermissionPlatform?.store?.authorizeRequest === "function"
    ) {
      const grantAuth = await operationPermissionPlatform.store.authorizeRequest({
        request,
        requiredScopes: [],
        recordUse: false,
        requestBody,
        url,
        method
      });
      if (grantAuth?.ok === true) {
        const scopes = Array.isArray(grantAuth?.grant?.scopes)
          ? (grantAuth.grant.scopes as string[])
          : [];
        const derived = deriveGrantPlanScopes(scopes);
        if (derived.allowedPlanIds.length === 0) {
          return {
            ok: false,
            status: 403,
            code: "plan_scope_denied",
            error: "Grant does not authorize access to any governed plans."
          };
        }
        return {
          ok: true,
          principal: Object.freeze({
            kind: "tool-grant",
            tokenId: String(grantAuth.grant?.id || "grant"),
            accountId: String(grantAuth.grant?.subjectId || grantAuth.grant?.id || "grant"),
            accountLabel: String(grantAuth.grant?.name || grantAuth.grant?.id || "grant"),
            allowedPlanIds: Object.freeze(derived.allowedPlanIds),
            canWrite: derived.canWrite,
            canManageTokens: derived.canManageTokens
          })
        };
      }
      return {
        ok: false,
        status: Number(grantAuth?.status || 401),
        code: String(grantAuth?.reasonCode || "plans_unauthorized"),
        error: "Bearer token is invalid or unauthorized."
      };
    }

    return {
      ok: false,
      status: 401,
      code: "plans_unauthorized",
      error: "Bearer token is invalid or unauthorized."
    };
  }

  // Only allow Console cookie session when no Authorization header was presented.
  const session = consoleAuth?.getSessionFromRequest?.(request) || null;
  if (session?.user?.username) {
    const role = String(session.user.role || "").trim().toLowerCase();
    const isAdmin = role === "owner" || role === "admin";
    return {
      ok: true,
      principal: Object.freeze({
        kind: "console-session",
        tokenId: `session:${String(session.user.username)}`,
        accountId: String(session.user.username),
        accountLabel: String(session.user.username),
        allowedPlanIds: Object.freeze(["*"]),
        canWrite: isAdmin,
        canManageTokens: isAdmin
      })
    };
  }

  return {
    ok: false,
    status: 401,
    code: "plans_unauthorized",
    error: "Authorization: Bearer <token> is required."
  };
}

export function isGovernedPlansRoute(pathname: string): boolean {
  return (
    pathname === "/api/plans" ||
    pathname.startsWith("/api/plans/") ||
    pathname === "/api/v1/plans" ||
    pathname.startsWith("/api/v1/plans/")
  );
}

export async function handleGovernedPlansRequest({
  request,
  response,
  requestBody,
  method,
  url,
  consoleAuth,
  operationPermissionPlatform,
  governedPlanService,
  plansGuard = defaultPlansGuard
}: {
  request: any;
  response: any;
  requestBody: Buffer;
  method: string;
  url: URL;
  consoleAuth: any;
  operationPermissionPlatform: any;
  governedPlanService: GovernedPlanService | null;
  plansGuard?: GovernedPlansRequestGuard;
}): Promise<boolean> {
  const pathname = url.pathname;
  if (!isGovernedPlansRoute(pathname)) {
    return false;
  }

  const clientIp = normalizeClientIp(request);
  const ipLimit = plansGuard.checkIpRate(clientIp);
  if (!ipLimit.allowed) {
    response.setHeader("Cache-Control", "no-store");
    sendRateLimitResponse(response, {
      reason: "Plans API rate limit exceeded.",
      limit: ipLimit.limit,
      resetAt: ipLimit.resetAt,
      retryAfterSec: ipLimit.retryAfterSec,
      windowMs: plansGuard.windowMs
    });
    return true;
  }

  if (Buffer.isBuffer(requestBody) && requestBody.length > PLANS_MAX_BODY_BYTES) {
    sendPlanJson(response, 413, {
      ok: false,
      error: {
        code: "request_body_too_large",
        message: `Request body exceeds ${PLANS_MAX_BODY_BYTES} bytes.`
      }
    });
    return true;
  }

  if (!governedPlanService) {
    sendPlanJson(response, 503, {
      ok: false,
      error: {
        code: "plans_service_unavailable",
        message: "Governed plan projection service is unavailable."
      }
    });
    return true;
  }

  const tokenRateKey = bearerTokenRateLimitKey(request);
  if (tokenRateKey) {
    const tokenLimit = plansGuard.checkTokenRate(tokenRateKey);
    if (!tokenLimit.allowed) {
      response.setHeader("Cache-Control", "no-store");
      sendRateLimitResponse(response, {
        reason: "Plans API token rate limit exceeded.",
        limit: tokenLimit.limit,
        resetAt: tokenLimit.resetAt,
        retryAfterSec: tokenLimit.retryAfterSec,
        windowMs: plansGuard.windowMs
      });
      return true;
    }
  }

  const auth = await authenticatePlansRequest({
    request,
    requestBody,
    url,
    method,
    consoleAuth,
    operationPermissionPlatform,
    governedPlanService
  });
  if (!auth.ok) {
    const failLimit = plansGuard.checkAuthFailureRate(clientIp);
    if (!failLimit.allowed) {
      response.setHeader("Cache-Control", "no-store");
      sendRateLimitResponse(response, {
        reason: "Too many failed authentication attempts for Plans API.",
        limit: failLimit.limit,
        resetAt: failLimit.resetAt,
        retryAfterSec: failLimit.retryAfterSec,
        windowMs: plansGuard.windowMs
      });
      return true;
    }
    sendPlanJson(
      response,
      auth.status,
      {
        ok: false,
        error: {
          code: auth.code,
          message: auth.error
        }
      },
      auth.status === 401 ? { "WWW-Authenticate": "Bearer realm=\"meshrix-plans\"" } : {}
    );
    return true;
  }

  const replayCheck = plansGuard.checkAntiReplay(request);
  if (!replayCheck.ok) {
    sendPlanJson(response, replayCheck.status, {
      ok: false,
      error: {
        code: replayCheck.code,
        message: replayCheck.error
      }
    });
    return true;
  }

  const { principal } = auth;
  if (!tokenRateKey && principal.tokenId) {
    const principalLimit = plansGuard.checkTokenRate(`principal:${principal.tokenId}`);
    if (!principalLimit.allowed) {
      response.setHeader("Cache-Control", "no-store");
      sendRateLimitResponse(response, {
        reason: "Plans API token rate limit exceeded.",
        limit: principalLimit.limit,
        resetAt: principalLimit.resetAt,
        retryAfterSec: principalLimit.retryAfterSec,
        windowMs: plansGuard.windowMs
      });
      return true;
    }
  }

  // 1. Token management routes: /api/plans/tokens and /api/plans/tokens/:tokenId
  if (PLAN_TOKENS_COLLECTION_PATHS.has(pathname)) {
    if (method !== "GET" && method !== "POST") {
      sendPlanJson(
        response,
        405,
        { ok: false, error: { code: "method_not_allowed", message: "Method not allowed." } },
        { Allow: "GET, POST" }
      );
      return true;
    }
    if (!principal.canManageTokens) {
      sendPlanJson(response, 403, {
        ok: false,
        error: {
          code: "plan_token_admin_required",
          message: "Operator or admin authorization is required to manage plan access tokens."
        }
      });
      return true;
    }
    if (method === "GET") {
      const tokens = await governedPlanService.listAccessTokens();
      sendPlanJson(response, 200, {
        ok: true,
        count: tokens.length,
        tokens
      });
      return true;
    }
    const body = parseJsonBody(requestBody);
    if (!body.ok) {
      sendPlanJson(response, 400, {
        ok: false,
        error: { code: "invalid_json", message: body.error }
      });
      return true;
    }
    try {
      const issued = await governedPlanService.issueAccessToken({
        accountId: String(body.value.accountId ?? ""),
        accountLabel: body.value.accountLabel !== undefined ? String(body.value.accountLabel) : undefined,
        allowedPlanIds: body.value.allowedPlanIds as string[] | undefined,
        planId: typeof body.value.planId === "string" ? body.value.planId : undefined,
        access: body.value.access as "read" | "write" | "admin" | undefined,
        canWrite: body.value.canWrite !== undefined ? body.value.canWrite === true : undefined,
        canManageTokens: body.value.canManageTokens !== undefined ? body.value.canManageTokens === true : undefined,
        expiresAt:
          body.value.expiresAt === undefined || body.value.expiresAt === null
            ? null
            : String(body.value.expiresAt),
        ttl: typeof body.value.ttl === "string" ? body.value.ttl : undefined
      });
      sendPlanJson(response, 201, {
        ok: true,
        ...issued
      });
    } catch (error: any) {
      sendPlanJson(response, Number(error?.statusCode || 400), {
        ok: false,
        error: {
          code: String(error?.code || "plan_token_create_failed"),
          message: String(error?.message || "Failed to create plan access token.")
        }
      });
    }
    return true;
  }

  const tokenItemMatch = PLAN_TOKEN_ITEM_PATTERN.exec(pathname);
  if (tokenItemMatch) {
    if (method !== "DELETE") {
      sendPlanJson(
        response,
        405,
        { ok: false, error: { code: "method_not_allowed", message: "Method not allowed." } },
        { Allow: "DELETE" }
      );
      return true;
    }
    if (!principal.canManageTokens) {
      sendPlanJson(response, 403, {
        ok: false,
        error: {
          code: "plan_token_admin_required",
          message: "Operator or admin authorization is required to revoke plan access tokens."
        }
      });
      return true;
    }
    let tokenId = "";
    try {
      tokenId = decodeURIComponent(tokenItemMatch[1]);
    } catch {
      sendPlanJson(response, 400, {
        ok: false,
        error: { code: "plan_token_id_invalid", message: "Invalid tokenId." }
      });
      return true;
    }
    const revoked = await governedPlanService.revokeAccessToken(tokenId);
    if (!revoked.ok) {
      sendPlanJson(response, revoked.status, {
        ok: false,
        error: { code: revoked.code, message: revoked.error }
      });
      return true;
    }
    sendPlanJson(response, 200, {
      ok: true,
      tokenId: revoked.tokenId,
      revokedAt: revoked.revokedAt
    });
    return true;
  }

  // 2. Plans collection routes: GET /api/plans and POST /api/plans
  if (PLANS_COLLECTION_PATHS.has(pathname)) {
    if (method === "GET" || method === "HEAD") {
      if (principal.allowedPlanIds.length === 0) {
        sendPlanJson(response, 403, {
          ok: false,
          error: {
            code: "plan_scope_denied",
            message: "Token is not authorized for any plans."
          }
        });
        return true;
      }
      const listed = await governedPlanService.listPlansForPrincipal(principal);
      sendPlanJson(response, 200, {
        ok: true,
        singleAuthoritativeLedger: governedPlanService.singleAuthoritativeLedger,
        account: {
          accountId: principal.accountId,
          accountLabel: principal.accountLabel,
          scopeMode: principal.allowedPlanIds.includes("*") ? "wildcard" : "scoped",
          allowedPlanIds: principal.allowedPlanIds
        },
        trustedSigners: listed.trustedSigners,
        count: listed.count,
        plans: listed.plans
      });
      return true;
    }

    if (method === "POST") {
      if (!principal.canWrite) {
        sendPlanJson(response, 403, {
          ok: false,
          error: {
            code: "plan_write_denied",
            message: "Token does not have write authorization for governed plans."
          }
        });
        return true;
      }
      const body = parseJsonBody(requestBody);
      if (!body.ok) {
        sendPlanJson(response, 400, {
          ok: false,
          error: { code: "invalid_json", message: body.error }
        });
        return true;
      }
      const rawPlanId = body.value.planId !== undefined && body.value.planId !== null
        ? String(body.value.planId).trim()
        : "";
      const hasWildcardAccess = principal.allowedPlanIds.includes("*");
      if (rawPlanId && !isValidGovernedPlanId(rawPlanId)) {
        sendPlanJson(response, 400, {
          ok: false,
          error: { code: "plan_id_invalid", message: "Invalid planId." }
        });
        return true;
      }
      if (!rawPlanId && !hasWildcardAccess) {
        sendPlanJson(response, 400, {
          ok: false,
          error: {
            code: "plan_id_required",
            message: "Scoped tokens must specify an explicit authorized planId."
          }
        });
        return true;
      }
      if (rawPlanId && !principalCanAccessPlan(principal, rawPlanId)) {
        sendPlanJson(response, 403, {
          ok: false,
          error: {
            code: "plan_access_denied",
            message: "Bearer token is not authorized to modify this plan."
          }
        });
        return true;
      }
      try {
        const upserted = await governedPlanService.upsertPlan({
          planId: rawPlanId || undefined,
          title: Object.hasOwn(body.value, "title") ? String(body.value.title ?? "") : undefined,
          description: Object.hasOwn(body.value, "description") ? String(body.value.description ?? "") : undefined,
          status: Object.hasOwn(body.value, "status") ? String(body.value.status ?? "") : undefined,
          tasks: Object.hasOwn(body.value, "tasks")
            ? (body.value.tasks as unknown[])
            : undefined,
          preserveOmittedFields: true,
          actor: principal.accountId
        });
        sendPlanJson(response, upserted.created ? 201 : 200, {
          ok: true,
          singleAuthoritativeLedger: governedPlanService.singleAuthoritativeLedger,
          planId: upserted.plan.planId,
          title: upserted.plan.title,
          description: upserted.plan.description,
          status: upserted.plan.status,
          tasks: upserted.plan.tasks,
          createdAt: upserted.plan.createdAt,
          updatedAt: upserted.plan.updatedAt,
          updatedBy: upserted.plan.updatedBy,
          pactiumHead: upserted.plan.pactiumHead,
          trustedSigners: upserted.trustedSigners,
          plan: upserted.plan
        });
      } catch (error: any) {
        sendPlanJson(response, Number(error?.statusCode || 400), {
          ok: false,
          error: {
            code: String(error?.code || "plan_upsert_failed"),
            message: String(error?.message || "Failed to upsert governed plan.")
          }
        });
      }
      return true;
    }

    sendPlanJson(
      response,
      405,
      { ok: false, error: { code: "method_not_allowed", message: "Method not allowed." } },
      { Allow: "GET, HEAD, POST" }
    );
    return true;
  }

  // 3. Single plan item route: GET / PATCH /api/plans/:planId
  const planItemMatch = PLAN_ITEM_PATTERN.exec(pathname);
  if (planItemMatch) {
    let planId = "";
    try {
      planId = decodeURIComponent(planItemMatch[1]);
    } catch {
      sendPlanJson(response, 400, {
        ok: false,
        error: { code: "plan_id_invalid", message: "Invalid planId." }
      });
      return true;
    }

    if (method === "PATCH") {
      if (!principal.canWrite) {
        sendPlanJson(response, 403, {
          ok: false,
          error: {
            code: "plan_write_denied",
            message: "Token does not have write authorization for governed plans."
          }
        });
        return true;
      }
      if (!isValidGovernedPlanId(planId)) {
        sendPlanJson(response, 400, {
          ok: false,
          error: { code: "plan_id_invalid", message: "Invalid planId." }
        });
        return true;
      }
      if (!principalCanAccessPlan(principal, planId)) {
        sendPlanJson(response, 403, {
          ok: false,
          error: {
            code: "plan_access_denied",
            message: "Bearer token is not authorized to modify this plan."
          }
        });
        return true;
      }
      const body = parseJsonBody(requestBody);
      if (!body.ok) {
        sendPlanJson(response, 400, {
          ok: false,
          error: { code: "invalid_json", message: body.error }
        });
        return true;
      }
      try {
        const patched = await governedPlanService.patchPlan({
          planId,
          title: Object.hasOwn(body.value, "title") ? String(body.value.title ?? "") : undefined,
          description: Object.hasOwn(body.value, "description") ? String(body.value.description ?? "") : undefined,
          status: Object.hasOwn(body.value, "status") ? String(body.value.status ?? "") : undefined,
          tasks: Object.hasOwn(body.value, "tasks") ? (body.value.tasks as unknown[]) : undefined,
          addTasks: Array.isArray(body.value.addTasks) ? body.value.addTasks : undefined,
          completeTasks: Array.isArray(body.value.completeTasks)
            ? body.value.completeTasks.map((id) => String(id ?? ""))
            : undefined,
          actor: principal.accountId
        });
        if (!patched.ok) {
          sendPlanJson(response, patched.status, {
            ok: false,
            error: { code: patched.code, message: patched.error }
          });
          return true;
        }
        sendPlanJson(response, 200, {
          ok: true,
          singleAuthoritativeLedger: governedPlanService.singleAuthoritativeLedger,
          planId: patched.plan.planId,
          title: patched.plan.title,
          description: patched.plan.description,
          status: patched.plan.status,
          tasks: patched.plan.tasks,
          createdAt: patched.plan.createdAt,
          updatedAt: patched.plan.updatedAt,
          updatedBy: patched.plan.updatedBy,
          pactiumHead: patched.plan.pactiumHead,
          trustedSigners: patched.trustedSigners,
          plan: patched.plan
        });
      } catch (error: any) {
        sendPlanJson(response, Number(error?.statusCode || 400), {
          ok: false,
          error: {
            code: String(error?.code || "plan_patch_failed"),
            message: String(error?.message || "Failed to update governed plan.")
          }
        });
      }
      return true;
    }

    if (method !== "GET" && method !== "HEAD") {
      sendPlanJson(
        response,
        405,
        { ok: false, error: { code: "method_not_allowed", message: "Method not allowed." } },
        { Allow: "GET, HEAD, PATCH" }
      );
      return true;
    }
    const fetched = await governedPlanService.getPlanForPrincipal(principal, planId);
    if (!fetched.ok) {
      sendPlanJson(response, fetched.status, {
        ok: false,
        error: { code: fetched.code, message: fetched.error }
      });
      return true;
    }
    sendPlanJson(response, 200, {
      ok: true,
      singleAuthoritativeLedger: governedPlanService.singleAuthoritativeLedger,
      planId: fetched.plan.planId,
      title: fetched.plan.title,
      description: fetched.plan.description,
      status: fetched.plan.status,
      tasks: fetched.plan.tasks,
      createdAt: fetched.plan.createdAt,
      updatedAt: fetched.plan.updatedAt,
      updatedBy: fetched.plan.updatedBy,
      pactiumHead: fetched.plan.pactiumHead,
      trustedSigners: fetched.trustedSigners,
      plan: fetched.plan
    });
    return true;
  }

  sendPlanJson(response, 404, {
    ok: false,
    error: {
      code: "plan_route_not_found",
      message: "Plans route not found."
    }
  });
  return true;
}
