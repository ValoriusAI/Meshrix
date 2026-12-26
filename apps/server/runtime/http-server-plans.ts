import { sendJson } from "#meshrix/http-utils";
import {
  isValidGovernedPlanId,
  principalCanAccessPlan,
  type GovernedPlanAccessPrincipal,
  type GovernedPlanService
} from "@meshrix/server-runtime/plans/governed-plan-service";

const PLANS_COLLECTION_PATHS = new Set<string>(["/api/plans", "/api/v1/plans"]);
const PLAN_TOKENS_COLLECTION_PATHS = new Set<string>(["/api/plans/tokens", "/api/v1/plans/tokens"]);
const PLAN_TOKEN_ITEM_PATTERN = /^\/api(?:\/v1)?\/plans\/tokens\/([^/]+)$/u;
const PLAN_ITEM_PATTERN = /^\/api(?:\/v1)?\/plans\/([^/]+)$/u;

function authorizationHeaderValues(request: any): string[] {
  const entries = Object.entries(request?.headers || {})
    .filter(([name]) => String(name || "").toLowerCase() === "authorization")
    .flatMap(([, value]) => (Array.isArray(value) ? value : [value]));
  return entries.map((item) => String(item ?? ""));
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
    PLANS_COLLECTION_PATHS.has(pathname) ||
    PLAN_TOKENS_COLLECTION_PATHS.has(pathname) ||
    PLAN_TOKEN_ITEM_PATTERN.test(pathname) ||
    PLAN_ITEM_PATTERN.test(pathname)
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
  governedPlanService
}: {
  request: any;
  response: any;
  requestBody: Buffer;
  method: string;
  url: URL;
  consoleAuth: any;
  operationPermissionPlatform: any;
  governedPlanService: GovernedPlanService | null;
}): Promise<boolean> {
  const pathname = url.pathname;
  if (!isGovernedPlansRoute(pathname)) {
    return false;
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
  const { principal } = auth;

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

  return false;
}
