import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  ENVELOPE_DOMAINS,
  PACTIUM_PROTOCOL,
  PACTIUM_SCHEMA_VERSION,
  PACTIUM_SIGNATURE_ALGORITHM,
  computeMerkleTreeRoot,
  emptyTreeHash,
  encodeStandardBase64,
  generateMlDsa87KeyPair,
  ledgerLeafHash,
  protocolHash,
  signEnvelope,
  toCanonicalSafeValue,
  type EligibleSigner,
  type PactiumCanonicalValue,
  type PactiumStoragePort,
  type SignedEnvelope,
  type SignerCredential
} from "pactium";
import {
  createGovernedCollaborationProofEngine,
  createGovernedPlanProofProfile,
  type PlanStateTransitionCore
} from "@meshrix/foundation/proof/proof-substrate/collaboration-proof-profiles";

const GOVERNED_PLANS_SCOPE = "meshrix:governed-plans" as const;
const PLAN_ACCESS_SCOPE = "meshrix:plan-access" as const;
const PLAN_INDEX_KEY = "index" as const;
const PLAN_TOKENS_KEY = "tokens" as const;
const PLAN_TOKEN_HASH_PREFIX = "token-hash:" as const;
const PLAN_TOKEN_HASH_INDEX_VERSION_KEY = "token-hash-index-v1" as const;
const PLAN_SUMMARY_PREFIX = "plan-summary:" as const;
const PLAN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const SHA256_HASH_PATTERN = /^sha256:([0-9a-f]{64})$/u;
const PLAN_SIGNER_DOMAIN_SEP = "meshrix.plan.signer.v1\0";
const MAX_TASKS_PER_PLAN = 500;
const MAX_PLANS_PER_TOKEN = 256;

export interface GovernedPlanTrustedSigner {
  readonly keyId: string;
  readonly alg: string;
  readonly roles: readonly string[];
  readonly publicKeyB64: string;
}

export interface GovernedPlanHeadEnvelopeCore {
  readonly domain: string;
  readonly planId: string;
  readonly seq: number;
  readonly root: string;
  readonly stateRoot: string;
  readonly prevStateRoot: string;
  readonly taskCount: number;
  readonly issuedAt: string;
}

export interface GovernedPlanPactiumHead {
  readonly seq: number;
  readonly root: string;
  readonly stateRoot: string;
  readonly prevStateRoot: string;
  readonly transitionHash: string;
  readonly envelopeId: string;
  readonly ledgerEventId: string;
  readonly leafHashes: readonly string[];
  readonly envelope: SignedEnvelope<GovernedPlanHeadEnvelopeCore>;
}

export interface GovernedPlanRecord {
  readonly planId: string;
  readonly title: string;
  readonly description: string;
  readonly status: string;
  readonly tasks: readonly Record<string, PactiumCanonicalValue>[];
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly updatedBy: string;
  readonly pactiumHead: GovernedPlanPactiumHead;
}

export interface GovernedPlanSummary {
  readonly planId: string;
  readonly title: string;
  readonly description: string;
  readonly status: string;
  readonly taskCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly updatedBy: string;
  readonly pactiumHead: GovernedPlanPactiumHead;
}

export interface GovernedPlanAccessPrincipal {
  readonly kind: "plan-token" | "tool-grant" | "console-session";
  readonly tokenId: string;
  readonly accountId: string;
  readonly accountLabel: string;
  readonly allowedPlanIds: readonly string[];
  readonly canWrite: boolean;
  readonly canManageTokens: boolean;
}

export interface StoredPlanAccessTokenRecord {
  readonly tokenId: string;
  readonly accountId: string;
  readonly accountLabel: string;
  readonly tokenHash: string;
  readonly allowedPlanIds: readonly string[];
  readonly canWrite: boolean;
  readonly canManageTokens: boolean;
  readonly createdAt: string;
  readonly expiresAt: string | null;
  readonly revokedAt: string | null;
}

export interface PublicPlanAccessTokenMetadata {
  readonly tokenId: string;
  readonly accountId: string;
  readonly accountLabel: string;
  readonly allowedPlanIds: readonly string[];
  readonly canWrite: boolean;
  readonly canManageTokens: boolean;
  readonly createdAt: string;
  readonly expiresAt: string | null;
  readonly revokedAt: string | null;
}

export interface CreateGovernedPlanServiceOptions {
  readonly userDataPath?: string;
  readonly pactiumRuntime: {
    readonly storage: PactiumStoragePort;
  };
  readonly runtimeOptions?: Record<string, unknown>;
  readonly runtimeLogger?: {
    readonly info?: (event: string, data?: Record<string, unknown>) => void;
    readonly warn?: (event: string, data?: Record<string, unknown>) => void;
    readonly error?: (event: string, data?: Record<string, unknown>) => void;
  } | null;
}

export function isValidGovernedPlanId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    PLAN_ID_PATTERN.test(value) &&
    value !== "tokens"
  );
}

export function principalCanAccessPlan(
  principal: GovernedPlanAccessPrincipal,
  planId: string
): boolean {
  if (!isValidGovernedPlanId(planId)) return false;
  if (!Array.isArray(principal.allowedPlanIds) || principal.allowedPlanIds.length === 0) {
    return false;
  }
  return (
    principal.allowedPlanIds.includes("*") ||
    principal.allowedPlanIds.includes(planId)
  );
}

export function hashPlanBearerToken(rawToken: string): string {
  return `sha256:${createHash("sha256").update(rawToken, "utf8").digest("hex")}`;
}

function nowIso(): string {
  return new Date().toISOString();
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeAllowedPlanIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    throw Object.assign(new Error("allowedPlanIds must be a non-empty array."), {
      code: "plan_token_scope_invalid",
      statusCode: 400
    });
  }
  const unique = new Set<string>();
  for (const item of raw) {
    const trimmed = typeof item === "string" ? item.trim() : "";
    if (!trimmed) continue;
    if (trimmed === "*") {
      return ["*"];
    }
    if (!isValidGovernedPlanId(trimmed)) {
      throw Object.assign(new Error(`Invalid planId in allowedPlanIds: ${trimmed}`), {
        code: "plan_token_scope_invalid",
        statusCode: 400
      });
    }
    unique.add(trimmed);
    if (unique.size > MAX_PLANS_PER_TOKEN) {
      throw Object.assign(new Error("allowedPlanIds exceeds maximum allowed plan count."), {
        code: "plan_token_scope_invalid",
        statusCode: 400
      });
    }
  }
  if (unique.size === 0) {
    throw Object.assign(new Error("allowedPlanIds must contain at least one planId or '*'."), {
      code: "plan_token_scope_invalid",
      statusCode: 400
    });
  }
  return [...unique].sort();
}

function parseTtlToFutureIso(rawTtl: unknown): string {
  const text = String(rawTtl ?? "").trim();
  const match = /^([1-9][0-9]*)\s*([smhd])$/iu.exec(text);
  if (!match) {
    throw Object.assign(new Error("ttl must be a positive duration such as '30m', '24h', or '7d'."), {
      code: "plan_token_expiry_invalid",
      statusCode: 400
    });
  }
  const amount = Number(match[1]);
  const unitMs: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
  const ms = amount * unitMs[match[2].toLowerCase()];
  if (!Number.isFinite(ms) || ms <= 0 || ms > 3650 * 86_400_000) {
    throw Object.assign(new Error("ttl exceeds maximum allowed duration (3650d)."), {
      code: "plan_token_expiry_invalid",
      statusCode: 400
    });
  }
  return new Date(Date.now() + ms).toISOString();
}

function nextAutoTaskId(usedIds: Set<string>, startIndex: number): string {
  let candidateIndex = Math.max(1, startIndex);
  while (usedIds.has(`t${candidateIndex}`)) {
    candidateIndex += 1;
  }
  const id = `t${candidateIndex}`;
  usedIds.add(id);
  return id;
}

function normalizeTasks(raw: unknown, existingIds: Iterable<string> = []): Record<string, PactiumCanonicalValue>[] {
  if (raw === undefined || raw === null) {
    return [];
  }
  if (!Array.isArray(raw)) {
    throw Object.assign(new Error("Plan tasks must be an array."), {
      code: "plan_tasks_invalid",
      statusCode: 400
    });
  }
  if (raw.length > MAX_TASKS_PER_PLAN) {
    throw Object.assign(new Error(`Plan tasks exceed maximum (${MAX_TASKS_PER_PLAN}).`), {
      code: "plan_tasks_too_many",
      statusCode: 400
    });
  }
  const usedIds = new Set<string>(existingIds);
  for (const item of raw) {
    if (isPlainObject(item)) {
      const explicitId = String(item.id ?? item.taskId ?? "").trim();
      if (explicitId) usedIds.add(explicitId);
    }
  }
  const normalized: Record<string, PactiumCanonicalValue>[] = [];
  let autoSeq = 1;
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (typeof item === "string") {
      const title = item.trim();
      if (!title || title.length > 512) {
        throw Object.assign(new Error(`Task at index ${i} requires a non-empty title (1..512 chars).`), {
          code: "plan_task_invalid",
          statusCode: 400
        });
      }
      const id = nextAutoTaskId(usedIds, autoSeq);
      autoSeq += 1;
      normalized.push({ id, taskId: id, title, status: "open" });
      continue;
    }
    if (!isPlainObject(item)) {
      throw Object.assign(new Error(`Task at index ${i} must be a string or object.`), {
        code: "plan_task_invalid",
        statusCode: 400
      });
    }
    const explicitId = String(item.id ?? item.taskId ?? "").trim();
    const id = explicitId || nextAutoTaskId(usedIds, autoSeq);
    if (!explicitId) autoSeq += 1;
    const title = String(item.title ?? "").trim();
    if (!id || id.length > 128) {
      throw Object.assign(new Error(`Task at index ${i} requires a valid id/taskId.`), {
        code: "plan_task_invalid",
        statusCode: 400
      });
    }
    if (!title || title.length > 512) {
      throw Object.assign(new Error(`Task '${id}' requires a valid title.`), {
        code: "plan_task_invalid",
        statusCode: 400
      });
    }
    const status = String(item.status ?? "open").trim() || "open";
    const safe = toCanonicalSafeValue({
      ...item,
      id,
      taskId: id,
      title,
      status
    });
    if (!isPlainObject(safe)) {
      throw Object.assign(new Error(`Task '${id}' could not be canonicalized.`), {
        code: "plan_task_invalid",
        statusCode: 400
      });
    }
    normalized.push(safe as Record<string, PactiumCanonicalValue>);
  }
  return normalized;
}

function deriveAuthoritySeed(options: CreateGovernedPlanServiceOptions): Uint8Array {
  const configuredSeed = options.runtimeOptions?.planAuthoritySeed;
  if (configuredSeed instanceof Uint8Array && configuredSeed.byteLength === 32) {
    return new Uint8Array(configuredSeed);
  }
  const secretFile = String(
    process.env.MESHRIX_OPERATION_PROOF_SIGNER_SECRET_FILE || ""
  ).trim();
  if (secretFile) {
    try {
      const raw = fs.readFileSync(secretFile);
      const trimmed = raw.toString("utf8").trim();
      const input = trimmed.length > 0 ? Buffer.from(trimmed, "utf8") : raw;
      const derived = createHash("sha256")
        .update(PLAN_SIGNER_DOMAIN_SEP, "utf8")
        .update(input)
        .digest();
      raw.fill(0);
      return new Uint8Array(derived);
    } catch {
      // Fall through to persistent local custody file when secret file is absent in dev/test.
    }
  }
  const userDataPath = String(options.userDataPath || "").trim();
  if (userDataPath && userDataPath !== ":memory:" && options.pactiumRuntime.storage.inMemory !== true) {
    const secretsDir = path.join(userDataPath, "secrets");
    const seedPath = path.join(secretsDir, "governed-plan-authority.seed");
    try {
      const existing = fs.readFileSync(seedPath);
      if (existing.byteLength === 32) {
        return new Uint8Array(existing);
      }
    } catch {
      // Generate and persist a new 32-byte authority seed with owner-only permissions.
    }
    const generated = randomBytes(32);
    try {
      fs.mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
      const tmpPath = `${seedPath}.${process.pid}.${randomUUID()}.tmp`;
      fs.writeFileSync(tmpPath, generated, { mode: 0o600 });
      fs.renameSync(tmpPath, seedPath);
    } catch {
      // If the filesystem is read-only without a configured secret file, fall back to in-memory seed.
    }
    return new Uint8Array(generated);
  }
  return new Uint8Array(randomBytes(32));
}

function toPublicTokenMetadata(record: StoredPlanAccessTokenRecord): PublicPlanAccessTokenMetadata {
  return Object.freeze({
    tokenId: record.tokenId,
    accountId: record.accountId,
    accountLabel: record.accountLabel,
    allowedPlanIds: Object.freeze([...record.allowedPlanIds]),
    canWrite: record.canWrite,
    canManageTokens: record.canManageTokens,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    revokedAt: record.revokedAt
  });
}

function parseTokenRecord(raw: unknown): StoredPlanAccessTokenRecord | null {
  if (!isPlainObject(raw)) return null;
  const tokenId = typeof raw.tokenId === "string" ? raw.tokenId.trim() : "";
  const accountId = typeof raw.accountId === "string" ? raw.accountId.trim() : "";
  const accountLabel = typeof raw.accountLabel === "string" ? raw.accountLabel.trim() : accountId;
  const tokenHash = typeof raw.tokenHash === "string" ? raw.tokenHash.trim() : "";
  if (!tokenId || !accountId || !SHA256_HASH_PATTERN.test(tokenHash)) {
    return null;
  }
  if (!Array.isArray(raw.allowedPlanIds) || raw.allowedPlanIds.length === 0) {
    return null;
  }
  const allowedPlanIds: string[] = [];
  for (const id of raw.allowedPlanIds) {
    if (id === "*") {
      allowedPlanIds.length = 0;
      allowedPlanIds.push("*");
      break;
    }
    if (isValidGovernedPlanId(id)) {
      allowedPlanIds.push(id);
    }
  }
  if (allowedPlanIds.length === 0) return null;
  return {
    tokenId,
    accountId,
    accountLabel: accountLabel || accountId,
    tokenHash,
    allowedPlanIds,
    canWrite: raw.canWrite === true,
    canManageTokens: raw.canManageTokens === true,
    createdAt: typeof raw.createdAt === "string" ? raw.createdAt : "",
    expiresAt: typeof raw.expiresAt === "string" && raw.expiresAt.trim() ? raw.expiresAt.trim() : null,
    revokedAt: typeof raw.revokedAt === "string" && raw.revokedAt.trim() ? raw.revokedAt.trim() : null
  };
}

function parseStoredPlan(raw: unknown): GovernedPlanRecord | null {
  if (!isPlainObject(raw)) return null;
  const planId = typeof raw.planId === "string" ? raw.planId.trim() : "";
  const title = typeof raw.title === "string" ? raw.title : "";
  if (!isValidGovernedPlanId(planId) || !title || !isPlainObject(raw.pactiumHead)) {
    return null;
  }
  return raw as unknown as GovernedPlanRecord;
}

function parseStoredPlanSummary(raw: unknown): GovernedPlanSummary | null {
  if (!isPlainObject(raw)) return null;
  const planId = typeof raw.planId === "string" ? raw.planId.trim() : "";
  const title = typeof raw.title === "string" ? raw.title : "";
  if (
    !isValidGovernedPlanId(planId) ||
    !title ||
    typeof raw.taskCount !== "number" ||
    !Number.isFinite(raw.taskCount) ||
    !isPlainObject(raw.pactiumHead)
  ) {
    return null;
  }
  return raw as unknown as GovernedPlanSummary;
}

function planToSummary(plan: GovernedPlanRecord): GovernedPlanSummary {
  return Object.freeze({
    planId: plan.planId,
    title: plan.title,
    description: plan.description,
    status: plan.status,
    taskCount: Array.isArray(plan.tasks) ? plan.tasks.length : 0,
    createdAt: plan.createdAt,
    updatedAt: plan.updatedAt,
    updatedBy: plan.updatedBy,
    pactiumHead: plan.pactiumHead
  });
}

function constantTimeHashMatch(candidateDigest: Buffer, storedTokenHash: string): boolean {
  const match = SHA256_HASH_PATTERN.exec(storedTokenHash);
  if (!match) return false;
  const expected = Buffer.from(match[1], "hex");
  return candidateDigest.length === expected.length && timingSafeEqual(candidateDigest, expected);
}

export function createGovernedPlanService(options: CreateGovernedPlanServiceOptions) {
  const seed = deriveAuthoritySeed(options);
  const keyPair = generateMlDsa87KeyPair(seed);
  seed.fill(0);
  const publicKeyB64 = encodeStandardBase64(keyPair.publicKey);
  const keyFingerprint = createHash("sha256").update(keyPair.publicKey).digest("hex").slice(0, 12);
  const authorityKeyId = `meshrix-plan-authority-${keyFingerprint}`;

  const authoritySigner: SignerCredential = Object.freeze({
    keyId: authorityKeyId,
    publicKey: keyPair.publicKey,
    secretKey: keyPair.secretKey
  });
  const authorityEligible: EligibleSigner = Object.freeze({
    keyId: authorityKeyId,
    alg: PACTIUM_SIGNATURE_ALGORITHM,
    pubkey: publicKeyB64,
    roles: Object.freeze(["plan-authority"])
  });
  const trustedSigners: readonly GovernedPlanTrustedSigner[] = Object.freeze([
    Object.freeze({
      keyId: authorityKeyId,
      alg: PACTIUM_SIGNATURE_ALGORITHM,
      roles: Object.freeze(["plan-authority"]),
      publicKeyB64
    })
  ]);

  // Wrap the shared Pactium storage port so closing the governed plan engine
  // never closes the composition root's shared SQLite storage handle.
  const sharedStorage: PactiumStoragePort = {
    ...options.pactiumRuntime.storage,
    async close(): Promise<void> {
      // Owned by dataStructureSubstrate.pactiumRuntime.
    }
  };

  const policy = createGovernedPlanProofProfile({
    quorumPolicy: {
      mode: "single",
      minSigners: 1,
      eligibleSigners: [authorityEligible]
    }
  });
  const proofEngine = createGovernedCollaborationProofEngine({
    policy,
    storage: sharedStorage
  });

  let mutationTail: Promise<void> = Promise.resolve();
  async function runSerialized<T>(task: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prev = mutationTail;
    mutationTail = prev.then(() => next);
    await prev;
    try {
      return await task();
    } finally {
      release();
    }
  }

  let cachedStaticFileMtimeMs = -1;
  let cachedStaticTokensByHash = new Map<string, StoredPlanAccessTokenRecord>();
  let tokenHashIndexHydrated = false;

  const optionStaticTokensByHash = new Map<string, StoredPlanAccessTokenRecord>();
  const fromOptions = options.runtimeOptions?.planAccessTokens;
  if (Array.isArray(fromOptions)) {
    for (const item of fromOptions) {
      const parsed = parseTokenRecord(item);
      if (parsed) optionStaticTokensByHash.set(parsed.tokenHash, parsed);
    }
  }

  function lookupConfiguredStaticTokenByHash(tokenHash: string): StoredPlanAccessTokenRecord | null {
    const fromOpt = optionStaticTokensByHash.get(tokenHash);
    if (fromOpt) return fromOpt;

    const configuredFile = String(process.env.MESHRIX_PLAN_ACCESS_TOKENS_FILE || "").trim();
    const defaultUserDataFile =
      !configuredFile &&
      options.userDataPath &&
      options.userDataPath !== ":memory:" &&
      options.pactiumRuntime.storage.inMemory !== true
        ? path.join(options.userDataPath, "plans", "access-tokens.json")
        : "";
    const tokensFile = configuredFile || defaultUserDataFile;
    if (tokensFile) {
      try {
        const stat = fs.statSync(tokensFile);
        if (stat.mtimeMs !== cachedStaticFileMtimeMs) {
          const parsedJson = JSON.parse(fs.readFileSync(tokensFile, "utf8"));
          const entries = Array.isArray(parsedJson)
            ? parsedJson
            : Array.isArray(parsedJson?.tokens)
              ? parsedJson.tokens
              : [];
          const nextMap = new Map<string, StoredPlanAccessTokenRecord>();
          for (const rawEntry of entries) {
            const parsed = parseTokenRecord(rawEntry);
            if (parsed) nextMap.set(parsed.tokenHash, parsed);
          }
          cachedStaticTokensByHash = nextMap;
          cachedStaticFileMtimeMs = stat.mtimeMs;
        }
        return cachedStaticTokensByHash.get(tokenHash) ?? null;
      } catch {
        // Fail closed on missing/removed/corrupt external token file (zero entries granted).
        cachedStaticFileMtimeMs = -1;
        cachedStaticTokensByHash = new Map();
      }
    }
    return null;
  }

  async function readStoredTokens(): Promise<StoredPlanAccessTokenRecord[]> {
    await sharedStorage.initialize();
    const raw = await sharedStorage.getProtocolObject(PLAN_ACCESS_SCOPE, PLAN_TOKENS_KEY, []);
    if (!Array.isArray(raw)) return [];
    return raw
      .map(parseTokenRecord)
      .filter((entry: StoredPlanAccessTokenRecord | null): entry is StoredPlanAccessTokenRecord => entry !== null);
  }

  async function ensureTokenHashIndex(): Promise<void> {
    if (tokenHashIndexHydrated) return;
    await sharedStorage.initialize();
    const marker = await sharedStorage.getProtocolObject(
      PLAN_ACCESS_SCOPE,
      PLAN_TOKEN_HASH_INDEX_VERSION_KEY,
      null
    );
    if (marker === true) {
      tokenHashIndexHydrated = true;
      return;
    }
    const existing = await readStoredTokens();
    for (const record of existing) {
      await sharedStorage.putProtocolObject(
        PLAN_ACCESS_SCOPE,
        `${PLAN_TOKEN_HASH_PREFIX}${record.tokenHash}`,
        record
      );
    }
    await sharedStorage.putProtocolObject(
      PLAN_ACCESS_SCOPE,
      PLAN_TOKEN_HASH_INDEX_VERSION_KEY,
      true
    );
    tokenHashIndexHydrated = true;
  }

  async function readPlanIndex(): Promise<string[]> {
    await sharedStorage.initialize();
    const raw = await sharedStorage.getProtocolObject(GOVERNED_PLANS_SCOPE, PLAN_INDEX_KEY, []);
    if (!Array.isArray(raw)) return [];
    return raw.filter(isValidGovernedPlanId).sort();
  }

  async function readPlan(planId: string): Promise<GovernedPlanRecord | null> {
    if (!isValidGovernedPlanId(planId)) return null;
    await sharedStorage.initialize();
    const raw = await sharedStorage.getProtocolObject(GOVERNED_PLANS_SCOPE, `plan:${planId}`, null);
    return parseStoredPlan(raw);
  }

  async function readPlanSummary(planId: string): Promise<GovernedPlanSummary | null> {
    if (!isValidGovernedPlanId(planId)) return null;
    await sharedStorage.initialize();
    const raw = await sharedStorage.getProtocolObject(
      GOVERNED_PLANS_SCOPE,
      `${PLAN_SUMMARY_PREFIX}${planId}`,
      null
    );
    const parsed = parseStoredPlanSummary(raw);
    if (parsed) return parsed;
    // Lazy one-time backfill for pre-upgrade plan records that lack a summary record.
    const full = await readPlan(planId);
    if (!full) return null;
    const summary = planToSummary(full);
    await sharedStorage.putProtocolObject(
      GOVERNED_PLANS_SCOPE,
      `${PLAN_SUMMARY_PREFIX}${planId}`,
      summary
    );
    return summary;
  }

  return Object.freeze({
    protocol: PACTIUM_PROTOCOL,
    schema: PACTIUM_SCHEMA_VERSION,
    singleAuthoritativeLedger: "meshrix" as const,
    authorityKeyId,
    trustedSigners,

    async verifyBearerToken(rawToken: string): Promise<GovernedPlanAccessPrincipal | null> {
      const token = String(rawToken || "").trim();
      if (!token || token.length > 512) return null;
      const digest = createHash("sha256").update(token, "utf8").digest();
      const candidateHash = `sha256:${digest.toString("hex")}`;
      await ensureTokenHashIndex();

      const storedRaw = await sharedStorage.getProtocolObject(
        PLAN_ACCESS_SCOPE,
        `${PLAN_TOKEN_HASH_PREFIX}${candidateHash}`,
        null
      );
      const storedMatch = parseTokenRecord(storedRaw);
      const staticMatch = lookupConfiguredStaticTokenByHash(candidateHash);
      const candidate = storedMatch ?? staticMatch;
      if (!candidate || !constantTimeHashMatch(digest, candidate.tokenHash)) {
        return null;
      }
      if (candidate.revokedAt) return null;
      if (candidate.expiresAt) {
        const expMs = Date.parse(candidate.expiresAt);
        if (!Number.isFinite(expMs) || expMs <= Date.now()) {
          return null;
        }
      }
      return Object.freeze({
        kind: "plan-token",
        tokenId: candidate.tokenId,
        accountId: candidate.accountId,
        accountLabel: candidate.accountLabel,
        allowedPlanIds: Object.freeze([...candidate.allowedPlanIds]),
        canWrite: candidate.canWrite,
        canManageTokens: candidate.canManageTokens
      });
    },

    async issueAccessToken(input: {
      readonly accountId: string;
      readonly accountLabel?: string;
      readonly allowedPlanIds?: readonly string[];
      readonly planId?: string;
      readonly access?: "read" | "write" | "admin";
      readonly canWrite?: boolean;
      readonly canManageTokens?: boolean;
      readonly expiresAt?: string | null;
      readonly ttl?: string;
    }) {
      const accountId = String(input.accountId || "").trim();
      if (!accountId || accountId.length > 128) {
        throw Object.assign(new Error("accountId is required."), {
          code: "plan_token_account_invalid",
          statusCode: 400
        });
      }
      const accountLabel = String(input.accountLabel || accountId).trim().slice(0, 128) || accountId;
      const rawAllowedPlanIds = input.allowedPlanIds !== undefined
        ? input.allowedPlanIds
        : typeof input.planId === "string" && input.planId.trim()
          ? [input.planId.trim()]
          : undefined;
      const allowedPlanIds = normalizeAllowedPlanIds(rawAllowedPlanIds);
      const hasExplicitExpiry = input.expiresAt !== undefined && input.expiresAt !== null && String(input.expiresAt).trim() !== "";
      const hasTtl = input.ttl !== undefined && input.ttl !== null && String(input.ttl).trim() !== "";
      if (hasExplicitExpiry && hasTtl) {
        throw Object.assign(new Error("Specify either expiresAt or ttl, not both."), {
          code: "plan_token_expiry_invalid",
          statusCode: 400
        });
      }
      let expiresAt: string | null = null;
      if (hasTtl) {
        expiresAt = parseTtlToFutureIso(input.ttl);
      } else if (hasExplicitExpiry) {
        const rawExp = String(input.expiresAt).trim();
        const parsedMs = Date.parse(rawExp);
        if (!Number.isFinite(parsedMs) || parsedMs <= Date.now()) {
          throw Object.assign(new Error("expiresAt must be a valid future ISO-8601 timestamp."), {
            code: "plan_token_expiry_invalid",
            statusCode: 400
          });
        }
        expiresAt = new Date(parsedMs).toISOString();
      }
      let canWrite = input.canWrite === true;
      let canManageTokens = input.canManageTokens === true;
      if (input.access !== undefined) {
        const mode = String(input.access).trim().toLowerCase();
        if (!["read", "write", "admin"].includes(mode)) {
          throw Object.assign(new Error("access must be 'read', 'write', or 'admin'."), {
            code: "plan_token_access_invalid",
            statusCode: 400
          });
        }
        const expectedWrite = mode === "write" || mode === "admin";
        const expectedAdmin = mode === "admin";
        if (input.canWrite !== undefined && input.canWrite !== expectedWrite) {
          throw Object.assign(new Error("access conflicts with explicit canWrite flag."), {
            code: "plan_token_access_conflict",
            statusCode: 400
          });
        }
        if (input.canManageTokens !== undefined && input.canManageTokens !== expectedAdmin) {
          throw Object.assign(new Error("access conflicts with explicit canManageTokens flag."), {
            code: "plan_token_access_conflict",
            statusCode: 400
          });
        }
        canWrite = expectedWrite;
        canManageTokens = expectedAdmin;
      }
      const tokenId = `plt_${randomUUID()}`;
      const bearerToken = `mxpl1.${randomBytes(16).toString("base64url")}.${randomBytes(24).toString("base64url")}`;
      const record: StoredPlanAccessTokenRecord = {
        tokenId,
        accountId,
        accountLabel,
        tokenHash: hashPlanBearerToken(bearerToken),
        allowedPlanIds,
        canWrite,
        canManageTokens,
        createdAt: nowIso(),
        expiresAt,
        revokedAt: null
      };

      await runSerialized(async () => {
        await ensureTokenHashIndex();
        const existing = await readStoredTokens();
        existing.push(record);
        await sharedStorage.putProtocolObject(PLAN_ACCESS_SCOPE, PLAN_TOKENS_KEY, existing);
        await sharedStorage.putProtocolObject(
          PLAN_ACCESS_SCOPE,
          `${PLAN_TOKEN_HASH_PREFIX}${record.tokenHash}`,
          record
        );
      });

      options.runtimeLogger?.info?.("plans.access_token.issued", {
        tokenId,
        accountId,
        scopeCount: allowedPlanIds.length,
        canWrite: record.canWrite
      });

      return Object.freeze({
        ...toPublicTokenMetadata(record),
        bearerToken
      });
    },

    async listAccessTokens(): Promise<readonly PublicPlanAccessTokenMetadata[]> {
      const stored = await readStoredTokens();
      return Object.freeze(stored.map(toPublicTokenMetadata));
    },

    async revokeAccessToken(tokenId: string): Promise<{ ok: true; tokenId: string; revokedAt: string } | { ok: false; status: 404; code: string; error: string }> {
      const normalized = String(tokenId || "").trim();
      if (!normalized) {
        return { ok: false, status: 404, code: "plan_token_not_found", error: "Plan access token not found." };
      }
      return runSerialized(async () => {
        await ensureTokenHashIndex();
        const existing = await readStoredTokens();
        const index = existing.findIndex((item) => item.tokenId === normalized);
        if (index < 0) {
          return { ok: false as const, status: 404 as const, code: "plan_token_not_found", error: "Plan access token not found." };
        }
        const revokedAt = existing[index].revokedAt || nowIso();
        const updatedRecord = { ...existing[index], revokedAt };
        existing[index] = updatedRecord;
        await sharedStorage.putProtocolObject(PLAN_ACCESS_SCOPE, PLAN_TOKENS_KEY, existing);
        await sharedStorage.putProtocolObject(
          PLAN_ACCESS_SCOPE,
          `${PLAN_TOKEN_HASH_PREFIX}${updatedRecord.tokenHash}`,
          updatedRecord
        );
        return { ok: true as const, tokenId: normalized, revokedAt };
      });
    },

    async upsertPlan(input: {
      readonly planId?: string;
      readonly title?: string;
      readonly description?: string;
      readonly status?: string;
      readonly tasks?: readonly unknown[];
      readonly actor?: string;
      readonly preserveOmittedFields?: boolean;
    }): Promise<{ readonly created: boolean; readonly plan: GovernedPlanRecord; readonly trustedSigners: readonly GovernedPlanTrustedSigner[] }> {
      const requestedPlanId = String(input.planId || "").trim();
      const planId = requestedPlanId || `plan-${randomUUID().slice(0, 12)}`;
      if (!isValidGovernedPlanId(planId)) {
        throw Object.assign(new Error("Invalid planId."), {
          code: "plan_id_invalid",
          statusCode: 400
        });
      }
      const actor = String(input.actor || "operator").trim().slice(0, 128) || "operator";

      return runSerialized(async () => {
        await sharedStorage.initialize();
        const currentHead = await proofEngine.getPlanHead(planId);
        const existingPlan = await readPlan(planId);
        const preserve = input.preserveOmittedFields === true && Boolean(existingPlan);
        const rawTitle = input.title !== undefined ? String(input.title) : preserve ? existingPlan!.title : "";
        const title = rawTitle.trim();
        if (!title || title.length > 256) {
          throw Object.assign(new Error("Plan title is required (1..256 chars)."), {
            code: "plan_title_invalid",
            statusCode: 400
          });
        }
        const description = input.description !== undefined
          ? String(input.description || "").trim().slice(0, 4096)
          : preserve
            ? existingPlan!.description
            : "";
        const status = input.status !== undefined
          ? String(input.status || "active").trim().slice(0, 64) || "active"
          : preserve
            ? existingPlan!.status
            : "active";
        const tasks = input.tasks !== undefined
          ? normalizeTasks(input.tasks)
          : preserve
            ? [...existingPlan!.tasks]
            : [];

        const leafHashes = tasks.map((task) => ledgerLeafHash(task));
        const merkleRoot = computeMerkleTreeRoot(leafHashes);
        const prevStateRoot = currentHead?.stateRoot ?? emptyTreeHash();
        const nextSeq = (currentHead?.seq ?? 0) + 1;
        const issuedAt = nowIso();

        const transition: PlanStateTransitionCore = {
          kind: "meshrix.plan.transition",
          planId,
          epoch: 1,
          seq: nextSeq,
          prevStateRoot,
          nextStateRoot: merkleRoot,
          parentHashes: currentHead?.transitionHash ? [currentHead.transitionHash] : [],
          action: currentHead ? "update" : "create",
          summaryDigest: protocolHash("state.commit", {
            planId,
            title,
            status,
            taskCount: tasks.length,
            nextStateRoot: merkleRoot
          }),
          issuedAt
        };

        const transitionEnvelope = proofEngine.signPlanTransition({
          transition,
          signers: [authoritySigner]
        });
        const commit = await proofEngine.verifyAndCommitPlanTransition({
          envelope: transitionEnvelope,
          workspaceId: `plan:${planId}`
        });
        if (!commit.ok) {
          throw Object.assign(new Error(commit.reason || "Plan proof commit failed."), {
            code: commit.code || "plan_commit_failed",
            statusCode: 409
          });
        }

        const committedHead = await proofEngine.getPlanHead(planId);
        const headEnvelope = signEnvelope({
          domain: ENVELOPE_DOMAINS.ledgerHead,
          core: {
            domain: ENVELOPE_DOMAINS.ledgerHead,
            planId,
            seq: nextSeq,
            root: merkleRoot,
            stateRoot: merkleRoot,
            prevStateRoot,
            taskCount: tasks.length,
            issuedAt
          },
          signers: [authoritySigner]
        });

        const pactiumHead: GovernedPlanPactiumHead = Object.freeze({
          seq: nextSeq,
          root: merkleRoot,
          stateRoot: merkleRoot,
          prevStateRoot,
          transitionHash: committedHead?.transitionHash || protocolHash("state.commit", transition),
          envelopeId: commit.envelopeId || "",
          ledgerEventId: commit.ledgerEventId || "",
          leafHashes: Object.freeze(leafHashes),
          envelope: headEnvelope
        });

        const plan: GovernedPlanRecord = Object.freeze({
          planId,
          title,
          description,
          status,
          tasks: Object.freeze(tasks),
          createdAt: existingPlan?.createdAt || issuedAt,
          updatedAt: issuedAt,
          updatedBy: actor,
          pactiumHead
        });

        await sharedStorage.putProtocolObject(GOVERNED_PLANS_SCOPE, `plan:${planId}`, plan);
        await sharedStorage.putProtocolObject(
          GOVERNED_PLANS_SCOPE,
          `${PLAN_SUMMARY_PREFIX}${planId}`,
          planToSummary(plan)
        );
        const index = await readPlanIndex();
        if (!index.includes(planId)) {
          index.push(planId);
          index.sort();
          await sharedStorage.putProtocolObject(GOVERNED_PLANS_SCOPE, PLAN_INDEX_KEY, index);
        }

        return Object.freeze({
          created: nextSeq === 1,
          plan,
          trustedSigners
        });
      });
    },

    async patchPlan(input: {
      readonly planId: string;
      readonly title?: string;
      readonly description?: string;
      readonly status?: string;
      readonly tasks?: readonly unknown[];
      readonly addTasks?: readonly unknown[];
      readonly completeTasks?: readonly string[];
      readonly actor?: string;
    }): Promise<
      | { readonly ok: true; readonly plan: GovernedPlanRecord; readonly trustedSigners: readonly GovernedPlanTrustedSigner[] }
      | { readonly ok: false; readonly status: 400 | 404 | 409; readonly code: string; readonly error: string }
    > {
      const planId = String(input.planId || "").trim();
      if (!isValidGovernedPlanId(planId)) {
        return { ok: false, status: 400, code: "plan_id_invalid", error: "Invalid planId." };
      }
      const actor = String(input.actor || "operator").trim().slice(0, 128) || "operator";

      return runSerialized(async () => {
        await sharedStorage.initialize();
        const existingPlan = await readPlan(planId);
        if (!existingPlan) {
          return { ok: false as const, status: 404 as const, code: "plan_not_found", error: "Plan not found." };
        }
        const title = input.title !== undefined
          ? String(input.title).trim()
          : existingPlan.title;
        if (!title || title.length > 256) {
          return { ok: false as const, status: 400 as const, code: "plan_title_invalid", error: "Plan title is required (1..256 chars)." };
        }
        const description = input.description !== undefined
          ? String(input.description).trim().slice(0, 4096)
          : existingPlan.description;
        const status = input.status !== undefined
          ? String(input.status).trim().slice(0, 64) || "active"
          : existingPlan.status;

        let mergedTasks: Record<string, PactiumCanonicalValue>[] = input.tasks !== undefined
          ? normalizeTasks(input.tasks)
          : existingPlan.tasks.map((task) => ({ ...task }));

        if (Array.isArray(input.addTasks) && input.addTasks.length > 0) {
          const existingIds = mergedTasks.map((t) => String(t.id ?? t.taskId ?? ""));
          const appended = normalizeTasks(input.addTasks, existingIds);
          if (mergedTasks.length + appended.length > MAX_TASKS_PER_PLAN) {
            return {
              ok: false as const,
              status: 400 as const,
              code: "plan_tasks_too_many",
              error: `Plan tasks exceed maximum (${MAX_TASKS_PER_PLAN}).`
            };
          }
          mergedTasks = [...mergedTasks, ...appended];
        }

        if (Array.isArray(input.completeTasks) && input.completeTasks.length > 0) {
          const completeSet = new Set(input.completeTasks.map((id) => String(id ?? "").trim()).filter(Boolean));
          mergedTasks = mergedTasks.map((task) => {
            const taskId = String(task.id ?? task.taskId ?? "");
            if (completeSet.has(taskId)) {
              return { ...task, status: "completed" };
            }
            return task;
          });
        }

        const leafHashes = mergedTasks.map((task) => ledgerLeafHash(task));
        const merkleRoot = computeMerkleTreeRoot(leafHashes);
        const currentHead = await proofEngine.getPlanHead(planId);
        const prevStateRoot = currentHead?.stateRoot ?? emptyTreeHash();
        const nextSeq = (currentHead?.seq ?? 0) + 1;
        const issuedAt = nowIso();

        const transition: PlanStateTransitionCore = {
          kind: "meshrix.plan.transition",
          planId,
          epoch: 1,
          seq: nextSeq,
          prevStateRoot,
          nextStateRoot: merkleRoot,
          parentHashes: currentHead?.transitionHash ? [currentHead.transitionHash] : [],
          action: "update",
          summaryDigest: protocolHash("state.commit", {
            planId,
            title,
            status,
            taskCount: mergedTasks.length,
            nextStateRoot: merkleRoot
          }),
          issuedAt
        };
        const transitionEnvelope = proofEngine.signPlanTransition({
          transition,
          signers: [authoritySigner]
        });
        const commit = await proofEngine.verifyAndCommitPlanTransition({
          envelope: transitionEnvelope,
          workspaceId: `plan:${planId}`
        });
        if (!commit.ok) {
          return {
            ok: false as const,
            status: 409 as const,
            code: commit.code || "plan_commit_failed",
            error: commit.reason || "Plan proof commit failed."
          };
        }
        const committedHead = await proofEngine.getPlanHead(planId);
        const headEnvelope = signEnvelope({
          domain: ENVELOPE_DOMAINS.ledgerHead,
          core: {
            domain: ENVELOPE_DOMAINS.ledgerHead,
            planId,
            seq: nextSeq,
            root: merkleRoot,
            stateRoot: merkleRoot,
            prevStateRoot,
            taskCount: mergedTasks.length,
            issuedAt
          },
          signers: [authoritySigner]
        });
        const pactiumHead: GovernedPlanPactiumHead = Object.freeze({
          seq: nextSeq,
          root: merkleRoot,
          stateRoot: merkleRoot,
          prevStateRoot,
          transitionHash: committedHead?.transitionHash || protocolHash("state.commit", transition),
          envelopeId: commit.envelopeId || "",
          ledgerEventId: commit.ledgerEventId || "",
          leafHashes: Object.freeze(leafHashes),
          envelope: headEnvelope
        });
        const plan: GovernedPlanRecord = Object.freeze({
          planId,
          title,
          description,
          status,
          tasks: Object.freeze(mergedTasks),
          createdAt: existingPlan.createdAt,
          updatedAt: issuedAt,
          updatedBy: actor,
          pactiumHead
        });
        await sharedStorage.putProtocolObject(GOVERNED_PLANS_SCOPE, `plan:${planId}`, plan);
        await sharedStorage.putProtocolObject(
          GOVERNED_PLANS_SCOPE,
          `${PLAN_SUMMARY_PREFIX}${planId}`,
          planToSummary(plan)
        );
        return { ok: true as const, plan, trustedSigners };
      });
    },

    async listPlansForPrincipal(principal: GovernedPlanAccessPrincipal): Promise<{
      readonly plans: readonly GovernedPlanSummary[];
      readonly count: number;
      readonly trustedSigners: readonly GovernedPlanTrustedSigner[];
    }> {
      const index = await readPlanIndex();
      const summaries: GovernedPlanSummary[] = [];
      for (const planId of index) {
        if (!principalCanAccessPlan(principal, planId)) continue;
        const summary = await readPlanSummary(planId);
        if (!summary) continue;
        summaries.push(summary);
      }
      return Object.freeze({
        plans: Object.freeze(summaries),
        count: summaries.length,
        trustedSigners
      });
    },

    async getPlanForPrincipal(
      principal: GovernedPlanAccessPrincipal,
      planId: string
    ): Promise<
      | { readonly ok: true; readonly plan: GovernedPlanRecord; readonly trustedSigners: readonly GovernedPlanTrustedSigner[] }
      | { readonly ok: false; readonly status: 400 | 403 | 404; readonly code: string; readonly error: string }
    > {
      if (!isValidGovernedPlanId(planId)) {
        return { ok: false, status: 400, code: "plan_id_invalid", error: "Invalid planId." };
      }
      if (!principalCanAccessPlan(principal, planId)) {
        return {
          ok: false,
          status: 403,
          code: "plan_access_denied",
          error: "Bearer token is not authorized to access this plan."
        };
      }
      const plan = await readPlan(planId);
      if (!plan) {
        return { ok: false, status: 404, code: "plan_not_found", error: "Plan not found." };
      }
      return Object.freeze({
        ok: true,
        plan,
        trustedSigners
      });
    },

    async close(): Promise<void> {
      await proofEngine.close();
    }
  });
}

export type GovernedPlanService = ReturnType<typeof createGovernedPlanService>;
