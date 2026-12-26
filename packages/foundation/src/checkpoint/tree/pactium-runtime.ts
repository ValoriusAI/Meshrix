import fs from "node:fs";
import path from "node:path";
import {
  PACTIUM_PACKAGE_VERSION,
  PACTIUM_PROTOCOL,
  PACTIUM_SCHEMA_VERSION,
  createMemoryStoragePort,
  createPactium,
  createVerifiableIndexEngine,
  type PactiumIndexEngine,
  type PactiumStoragePort,
  type ProofPolicyConfig
} from "pactium";
import {
  PACTIUM_SQLITE_FILE,
  createNodeSqliteStoragePort
} from "pactium/storage/node-sqlite";
import { ServerConfig } from "#meshrix/server-config";
import { reconcileStorageRestoreTransactionsSync } from "../../storage/restore-transaction.ts";
import { acquireStorageRuntimeLease } from "../../storage/storage-lifecycle-lock.ts";
import type { MeshrixPactiumRuntime } from "./types.ts";
import { isRecord } from "./types.ts";

export const PACTIUM_MANIFEST_FILE = "pactium.json" as const;
export const PROTOCOL_STORAGE_CATEGORY = "protocol-substrate" as const;

export interface MeshrixPactiumRuntimeOptions {
  userDataPath?: string;
  dataDir?: string;
  inMemory?: boolean;
  storage?: PactiumStoragePort | null;
  indexEngine?: PactiumIndexEngine | null;
  storageBackend?: string;
  databasePath?: string;
  policy?: ProofPolicyConfig;
  pactiumRuntime?: MeshrixPactiumRuntime | null;
  runtime?: MeshrixPactiumRuntime | null;
}

function readJsonSync(filePath: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Classifies a data-directory-relative path as Pactium protocol substrate
 * storage, or returns `""` when the path is outside that surface.
 */
export function classifyProtocolStorageArtifact(relativePath = ""): string {
  const value = String(relativePath || "").replace(/\\/gu, "/");
  if (
    value === PACTIUM_MANIFEST_FILE ||
    value === PACTIUM_SQLITE_FILE ||
    value === `${PACTIUM_SQLITE_FILE}-wal` ||
    value === `${PACTIUM_SQLITE_FILE}-shm` ||
    value.startsWith("cas/") ||
    value.startsWith("protocol/")
  ) {
    return PROTOCOL_STORAGE_CATEGORY;
  }
  return "";
}

/**
 * Verifies that a data directory is empty or already bound to the current
 * Pactium protocol and schema version.
 */
export function assertCurrentDataDir({
  dataDir = "",
  userDataPath = ""
}: {
  dataDir?: string;
  userDataPath?: string;
} = {}): {
  ok: true;
  dataDir: string;
  protocol: string;
  schema: string;
  packageVersion: string;
  findings: readonly Record<string, unknown>[];
} {
  const resolvedDataDir = resolveMeshrixPactiumDataDir(dataDir || userDataPath);
  const manifestPath = path.join(resolvedDataDir, PACTIUM_MANIFEST_FILE);
  const manifest = readJsonSync(manifestPath);
  if (
    manifest &&
    (manifest.protocol !== PACTIUM_PROTOCOL || manifest.schema !== PACTIUM_SCHEMA_VERSION)
  ) {
    throw new Error(
      `Pactium ${PACTIUM_PACKAGE_VERSION} requires a current Pactium data directory (non-current-pactium-manifest: ${manifestPath}).`
    );
  }
  return {
    ok: true,
    dataDir: resolvedDataDir,
    protocol: PACTIUM_PROTOCOL,
    schema: PACTIUM_SCHEMA_VERSION,
    packageVersion: PACTIUM_PACKAGE_VERSION,
    findings: Object.freeze([])
  };
}

function isMeshrixPactiumRuntime(value: unknown): value is MeshrixPactiumRuntime {
  if (!isRecord(value) || !isRecord(value.core) || !isRecord(value.storage) || !isRecord(value.indexEngine)) {
    return false;
  }
  return typeof value.dataDir === "string" &&
    typeof value.core.recordOperation === "function" &&
    typeof value.storage.getProtocolObject === "function" &&
    typeof value.storage.putProtocolObject === "function" &&
    typeof value.indexEngine.createIndex === "function";
}

export function resolveMeshrixPactiumDataDir(userDataPath = ""): string {
  return path.resolve(String(userDataPath || ServerConfig.getDataDir()));
}

export function assertMeshrixPactiumDataDir(userDataPath = ""): void {
  assertCurrentDataDir({ dataDir: resolveMeshrixPactiumDataDir(userDataPath) });
}

function ensureCurrentManifestSync(resolvedDataDir: string): void {
  const manifestPath = path.join(resolvedDataDir, PACTIUM_MANIFEST_FILE);
  if (fs.existsSync(manifestPath)) return;
  fs.mkdirSync(resolvedDataDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    manifestPath,
    `${JSON.stringify({
      protocol: PACTIUM_PROTOCOL,
      schema: PACTIUM_SCHEMA_VERSION,
      packageVersion: PACTIUM_PACKAGE_VERSION,
      latestSchemaOnly: true
    }, null, 2)}\n`,
    { encoding: "utf8", mode: 0o600 }
  );
}

function createDefaultStoragePort({
  dataDir,
  inMemory,
  storageBackend,
  databasePath
}: {
  dataDir: string;
  inMemory: boolean;
  storageBackend: string;
  databasePath: string;
}): PactiumStoragePort {
  const normalizedBackend = String(storageBackend || "").trim().toLowerCase();
  if (inMemory || normalizedBackend === "memory") {
    return createMemoryStoragePort({ dataDir: inMemory ? ":memory:" : dataDir });
  }
  if (
    normalizedBackend &&
    normalizedBackend !== "auto" &&
    normalizedBackend !== "sqlite" &&
    normalizedBackend !== "node-sqlite"
  ) {
    throw new Error(
      `Unsupported local Meshrix Pactium storage backend: ${normalizedBackend}. Use node-sqlite or memory (or pass a prebuilt d1/do-sqlite PactiumStoragePort).`
    );
  }
  const sqlitePort = createNodeSqliteStoragePort({
    dataDir,
    ...(databasePath ? { databasePath } : {})
  });
  return {
    ...sqlitePort,
    async initialize(): Promise<void> {
      await sqlitePort.initialize();
      ensureCurrentManifestSync(dataDir);
    }
  };
}

export function createMeshrixPactiumRuntime({
  userDataPath = "",
  dataDir = "",
  inMemory = false,
  storage = null,
  indexEngine = null,
  storageBackend = "",
  databasePath = "",
  policy
}: MeshrixPactiumRuntimeOptions = {}): MeshrixPactiumRuntime {
  const resolvedDataDir = resolveMeshrixPactiumDataDir(userDataPath || dataDir);
  const resolvedStorageBackend = storageBackend ||
    process.env.MESHRIX_PACTIUM_STORAGE_BACKEND ||
    process.env.PACTIUM_STORAGE_BACKEND ||
    "";
  const ownsStorage = !storage;
  const persistentStorage = !inMemory && storage?.inMemory !== true;
  const runtimeLease = persistentStorage ? acquireStorageRuntimeLease(resolvedDataDir) : null;
  let resolvedStorage: PactiumStoragePort;
  let core: ReturnType<typeof createPactium>;
  let resolvedIndexEngine: PactiumIndexEngine;
  try {
    if (runtimeLease) reconcileStorageRestoreTransactionsSync(resolvedDataDir);
    assertCurrentDataDir({ dataDir: resolvedDataDir });
    resolvedStorage = storage || createDefaultStoragePort({
      dataDir: resolvedDataDir,
      inMemory,
      storageBackend: resolvedStorageBackend,
      databasePath
    });
    const coreStorage: PactiumStoragePort = ownsStorage
      ? resolvedStorage
      : {
          ...resolvedStorage,
          async close(): Promise<void> {
            // Preserve caller ownership of injected storage ports.
          }
        };
    core = createPactium({
      dataDir: resolvedDataDir,
      inMemory,
      storage: coreStorage,
      ...(policy ? { policy } : {})
    });
    resolvedIndexEngine = indexEngine || createVerifiableIndexEngine({
      storage: resolvedStorage,
      domain: "meshrix"
    });
  } catch (error: unknown) {
    runtimeLease?.release();
    throw error;
  }
  let closePromise: Promise<void> | null = null;
  let closed = false;
  return Object.freeze({
    protocol: PACTIUM_PROTOCOL,
    schema: PACTIUM_SCHEMA_VERSION,
    packageVersion: PACTIUM_PACKAGE_VERSION,
    dataDir: resolvedDataDir,
    core,
    storage: resolvedStorage,
    indexEngine: resolvedIndexEngine,
    close(): Promise<void> {
      if (closed) return Promise.resolve();
      if (closePromise) return closePromise;
      closePromise = (async (): Promise<void> => {
        await core.close?.();
        if (ownsStorage) await resolvedStorage.close?.();
        runtimeLease?.release();
        closed = true;
      })().catch((error: unknown) => {
        closePromise = null;
        throw error;
      });
      return closePromise;
    }
  });
}

export function normalizeMeshrixPactiumRuntime(input: MeshrixPactiumRuntimeOptions = {}): MeshrixPactiumRuntime {
  const runtime = input.pactiumRuntime || input.runtime || null;
  if (isMeshrixPactiumRuntime(runtime)) return runtime;
  return createMeshrixPactiumRuntime(input);
}
