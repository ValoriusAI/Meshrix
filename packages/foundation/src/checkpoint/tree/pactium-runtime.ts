import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import {
  PACTIUM_PACKAGE_VERSION,
  PACTIUM_PROOF_TYPES,
  PACTIUM_PROTOCOL,
  PACTIUM_SCHEMA_VERSION,
  PACTIUM_TRUST_POLICIES,
  buildProofBundle,
  canonicalDecode,
  canonicalEncode,
  canonicalString,
  cidForBytes,
  createCompactRange,
  createId,
  createProofRef,
  createSubtreeConsistencyProof,
  createSubtreeInclusionProof,
  createVerifiableIndexEngine,
  emptyTreeHash,
  encodeStandardBase64,
  finalizeEnvelope,
  hashBytes,
  ledgerLeafHash,
  ledgerNodeHash,
  materializeExtension,
  normalizeCanonicalValue,
  parseStrictCanonicalJson,
  protocolHash,
  toCanonicalSafeValue,
  verifyProofEnvelope,
  type LedgerConsistencyProof,
  type LedgerInclusionProof,
  type PactiumCanonicalValue,
  type PactiumIndexEngine,
  type PactiumLedgerHead,
  type PactiumProofBundle,
  type PactiumProofEnvelope,
  type PactiumProofOptions,
  type PactiumRecord,
  type PactiumVerificationFailure,
  type PactiumVerificationResult,
  type ProofPolicyConfig
} from "pactium";
import { ServerConfig } from "#meshrix/server-config";
import { reconcileStorageRestoreTransactionsSync } from "../../storage/restore-transaction.ts";
import { openSqliteDatabase } from "../../storage/sqlite-database.ts";
import { acquireStorageRuntimeLease } from "../../storage/storage-lifecycle-lock.ts";
import type {
  CodedError,
  MeshrixPactiumRuntime,
  PactiumCore,
  PactiumPutBlockOptions,
  PactiumStoragePort,
  PactiumStoredBlockRecord
} from "./types.ts";
import { isRecord, recordArray, stringArray } from "./types.ts";

export const PACTIUM_MANIFEST_FILE = "pactium.json" as const;
export const PACTIUM_SQLITE_FILE = "pactium.sqlite" as const;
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

function nowIso(): string {
  return new Date().toISOString();
}

function text(value: unknown, fallback = ""): string {
  const normalized = String(value ?? "").trim();
  return normalized || fallback;
}

function asObject(value: unknown, fallback: PactiumRecord = {}): PactiumRecord {
  return isRecord(value) ? value : fallback;
}

function safeCanonical(value: unknown): PactiumCanonicalValue {
  return normalizeCanonicalValue(
    toCanonicalSafeValue(value, {
      maxDepth: 256,
      maxArrayItems: 100_000,
      maxObjectKeys: 100_000,
      maxStringLength: 1_000_000,
      binaryMode: "preserve"
    })
  );
}

function closedStorageError(): CodedError {
  const err = new Error("Pactium storage port is closed.") as CodedError;
  err.code = "PACTIUM_STORAGE_CLOSED";
  return err;
}

function encodeStoredBlockInput(
  value: unknown,
  options: PactiumPutBlockOptions = {}
): {
  readonly cid: string;
  readonly codec: string;
  readonly kind: string;
  readonly refs: readonly string[];
  readonly metadata: PactiumRecord;
  readonly payloadHash: string;
  readonly byteLength: number;
  readonly bytes: Uint8Array;
} {
  const isRawBytes =
    value instanceof Uint8Array && (!options.codec || options.codec === "raw" || options.codec === "raw-bytes");
  const codec = text(options.codec, isRawBytes ? "raw" : "pactium-canonical");
  const bytes = isRawBytes
    ? Uint8Array.from(value)
    : canonicalEncode(safeCanonical(value));
  const cid = cidForBytes(bytes);
  const payloadHash = `sha256:${hashBytes(bytes)}`;
  const refs = [...new Set(stringArray(options.refs).map((entry) => entry.trim()).filter(Boolean))].sort();
  const metadata = asObject(safeCanonical(asObject(options.metadata)));
  const kind = text(options.kind, isRawBytes ? "pactium.raw-block" : "pactium.canonical-block");
  return {
    cid,
    codec,
    kind,
    refs,
    metadata,
    payloadHash,
    byteLength: bytes.byteLength,
    bytes
  };
}

function materializeStoredBlockRecord(
  entry: {
    readonly cid: string;
    readonly codec: string;
    readonly kind: string;
    readonly refs: readonly string[];
    readonly metadata: PactiumRecord;
    readonly payloadHash: string;
    readonly byteLength: number;
    readonly bytes: Uint8Array;
    readonly isRaw?: boolean;
    readonly createdAt?: string;
  },
  existed: boolean
): PactiumStoredBlockRecord {
  const copy = Uint8Array.from(entry.bytes);
  const isRaw = entry.isRaw === true || entry.codec === "raw" || entry.codec === "raw-bytes";
  let decodedValue: unknown = undefined;
  if (!isRaw) {
    try {
      decodedValue = canonicalDecode(copy);
    } catch {
      decodedValue = undefined;
    }
  }
  return {
    cid: entry.cid,
    codec: entry.codec,
    kind: entry.kind,
    refs: [...entry.refs],
    metadata: structuredClone(entry.metadata),
    payloadHash: entry.payloadHash,
    payloadBase64: encodeStandardBase64(copy),
    byteLength: entry.byteLength,
    bytes: copy,
    value: decodedValue,
    ...(entry.createdAt ? { createdAt: entry.createdAt } : {}),
    existed
  };
}

interface RawMemBlock {
  readonly cid: string;
  readonly codec: string;
  readonly kind: string;
  readonly refs: readonly string[];
  readonly metadata: PactiumRecord;
  readonly payloadHash: string;
  readonly byteLength: number;
  readonly bytes: Uint8Array;
}

interface MemoryTxContext {
  readonly depth: number;
  childLockTail: Promise<void>;
  closed: boolean;
}

export function createMemoryStoragePort({
  dataDir = ":memory:"
}: {
  dataDir?: string;
} = {}): PactiumStoragePort {
  const resolvedDir = text(dataDir, ":memory:");
  let blocks = new Map<string, RawMemBlock>();
  let objects = new Map<string, string>();
  let closed = false;
  let lockTail: Promise<void> = Promise.resolve();
  const txScope = new AsyncLocalStorage<MemoryTxContext>();

  const assertOpen = (): void => {
    if (closed) throw closedStorageError();
  };

  async function runSerializedWrite<T>(task: () => Promise<T> | T): Promise<T> {
    assertOpen();
    const active = txScope.getStore();
    if (active) {
      if (active.closed) throw new Error("Pactium parent transaction already closed.");
      let releaseChild!: () => void;
      const nextChild = new Promise<void>((resolve) => {
        releaseChild = resolve;
      });
      const prevChild = active.childLockTail;
      active.childLockTail = prevChild.then(() => nextChild);
      await prevChild;
      try {
        assertOpen();
        if (active.closed) throw new Error("Pactium parent transaction already closed.");
        return await task();
      } finally {
        releaseChild();
      }
    }
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prev = lockTail;
    lockTail = prev.then(() => next);
    await prev;
    try {
      assertOpen();
      return await task();
    } finally {
      release();
    }
  }

  async function withTransaction<T>(task: () => Promise<T>): Promise<T> {
    assertOpen();
    const active = txScope.getStore();
    if (active) {
      if (active.closed) throw new Error("Pactium parent transaction already closed.");
      let releaseChild!: () => void;
      const nextChild = new Promise<void>((resolve) => {
        releaseChild = resolve;
      });
      const prevChild = active.childLockTail;
      active.childLockTail = prevChild.then(() => nextChild);
      await prevChild;
      if (active.closed) {
        releaseChild();
        throw new Error("Pactium parent transaction already closed.");
      }
      const snapshotBlocks = new Map(blocks);
      const snapshotObjects = new Map(objects);
      const childTx: MemoryTxContext = {
        depth: active.depth + 1,
        childLockTail: Promise.resolve(),
        closed: false
      };
      try {
        assertOpen();
        const result = await txScope.run(childTx, task);
        childTx.closed = true;
        await childTx.childLockTail;
        return result;
      } catch (error: unknown) {
        childTx.closed = true;
        await childTx.childLockTail;
        blocks = snapshotBlocks;
        objects = snapshotObjects;
        throw error;
      } finally {
        releaseChild();
      }
    }
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prev = lockTail;
    lockTail = prev.then(() => next);
    await prev;
    const snapshotBlocks = new Map(blocks);
    const snapshotObjects = new Map(objects);
    const rootTx: MemoryTxContext = {
      depth: 1,
      childLockTail: Promise.resolve(),
      closed: false
    };
    try {
      assertOpen();
      const result = await txScope.run(rootTx, task);
      rootTx.closed = true;
      await rootTx.childLockTail;
      return result;
    } catch (error: unknown) {
      rootTx.closed = true;
      await rootTx.childLockTail;
      blocks = snapshotBlocks;
      objects = snapshotObjects;
      throw error;
    } finally {
      release();
    }
  }

  async function withWriteLock<T>(task: () => Promise<T>): Promise<T> {
    return withTransaction(task);
  }

  return {
    dataDir: resolvedDir,
    inMemory: true,
    storageBackend: "memory",
    selectedStorageBackend: "memory",
    atomicTransactions: true,
    async initialize(): Promise<void> {
      assertOpen();
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      blocks.clear();
      objects.clear();
    },
    clearCache(): void {
      // No external cache in memory mode.
    },
    withWriteLock,
    withTransaction,
    async putBlock(value: unknown, options: PactiumPutBlockOptions = {}): Promise<PactiumStoredBlockRecord> {
      return runSerializedWrite(() => {
        const encoded = encodeStoredBlockInput(value, options);
        const existing = blocks.get(encoded.cid);
        if (existing) {
          return materializeStoredBlockRecord(existing, true);
        }
        blocks.set(encoded.cid, encoded);
        return materializeStoredBlockRecord(encoded, false);
      });
    },
    async getBlock(cid: string): Promise<PactiumStoredBlockRecord | null> {
      assertOpen();
      const found = blocks.get(text(cid));
      return found ? materializeStoredBlockRecord(found, true) : null;
    },
    async hasBlock(cid: string): Promise<boolean> {
      assertOpen();
      return blocks.has(text(cid));
    },
    async putProtocolObject<T = unknown>(scope: string, key: string, value: T): Promise<T> {
      return runSerializedWrite(() => {
        const serialized = canonicalString(safeCanonical(value));
        objects.set(`${text(scope)}\0${text(key)}`, serialized);
        return value;
      });
    },
    async getProtocolObject<T = unknown>(scope: string, key: string, fallback?: unknown): Promise<T> {
      assertOpen();
      const raw = objects.get(`${text(scope)}\0${text(key)}`);
      if (raw === undefined) {
        return fallback as T;
      }
      return parseStrictCanonicalJson(raw) as T;
    },
    async deleteProtocolObject(scope: string, key: string): Promise<boolean> {
      return runSerializedWrite(() => objects.delete(`${text(scope)}\0${text(key)}`));
    },
    async listProtocolObjects(scope: string): Promise<Array<{ key: string; value: unknown }>> {
      assertOpen();
      const prefix = `${text(scope)}\0`;
      const entries: Array<{ key: string; value: unknown }> = [];
      for (const [compound, serialized] of objects.entries()) {
        if (compound.startsWith(prefix)) {
          entries.push({
            key: compound.slice(prefix.length),
            value: parseStrictCanonicalJson(serialized)
          });
        }
      }
      entries.sort((a, b) => a.key.localeCompare(b.key));
      return entries;
    }
  };
}

interface SqliteBlockRow {
  cid: string;
  codec: string;
  kind: string;
  refs_json: string;
  metadata_json: string;
  payload_hash: string;
  byte_length: number;
  is_raw: number;
  created_at: string;
  bytes: Buffer;
}

interface SqliteObjectRow {
  key: string;
  value_json: string;
}

interface SqliteWriteTxContext {
  readonly depth: number;
  readonly root: { nextSavepointId: number };
  childLockTail: Promise<void>;
  closed: boolean;
}

function tableColumns(database: Database.Database, tableName: string): Set<string> {
  const rows = database.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name?: string }>;
  return new Set(rows.map((row) => String(row.name || "")).filter(Boolean));
}

function tableExists(database: Database.Database, tableName: string): boolean {
  const row = database
    .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName) as { present?: number } | undefined;
  return Boolean(row?.present);
}

export function createNodeSqliteStoragePort({
  dataDir = "",
  databasePath = ""
}: {
  dataDir?: string;
  databasePath?: string;
} = {}): PactiumStoragePort {
  const resolvedDir = path.resolve(text(dataDir, "."));
  const resolvedDbPath = databasePath
    ? path.resolve(databasePath)
    : path.join(resolvedDir, PACTIUM_SQLITE_FILE);

  let db: Database.Database | null = null;
  let closed = false;
  let lockTail: Promise<void> = Promise.resolve();
  const txScope = new AsyncLocalStorage<SqliteWriteTxContext>();

  function ensureDb(): Database.Database {
    if (closed) throw closedStorageError();
    if (db) return db;
    fs.mkdirSync(path.dirname(resolvedDbPath), { recursive: true, mode: 0o700 });
    const opened = openSqliteDatabase(resolvedDbPath, { timeout: 15_000 });
    opened.pragma("busy_timeout = 15000");

    // Validate existing pactium_meta.schema BEFORE running any CREATE/ALTER migration
    // so opening an incompatible SQLite database never mutates it!
    if (tableExists(opened, "pactium_meta")) {
      const existingSchema = opened
        .prepare("SELECT value FROM pactium_meta WHERE key = ?")
        .get("schema") as { value?: string } | undefined;
      if (existingSchema && existingSchema.value !== PACTIUM_SCHEMA_VERSION) {
        opened.close();
        throw new Error(
          `Pactium latest-schema-only boundary rejected SQLite database at ${resolvedDbPath} (found schema=${existingSchema.value}, expected=${PACTIUM_SCHEMA_VERSION}).`
        );
      }
    }

    opened.pragma("journal_mode = WAL");
    opened.pragma("synchronous = NORMAL");
    opened.exec(`
      CREATE TABLE IF NOT EXISTS pactium_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pactium_blocks (
        cid TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        codec TEXT NOT NULL,
        refs_json TEXT NOT NULL,
        byte_length INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        is_raw INTEGER NOT NULL,
        payload BLOB NOT NULL,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        payload_hash TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS pactium_blocks_kind_idx ON pactium_blocks(kind);
      CREATE TABLE IF NOT EXISTS pactium_objects (
        scope TEXT NOT NULL,
        key TEXT NOT NULL,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (scope, key)
      );
    `);

    // Upgrade legacy pactium_blocks (missing metadata_json / payload_hash) or interim
    // pactium_blocks (using bytes instead of payload) cleanly in place.
    const blockCols = tableColumns(opened, "pactium_blocks");
    if (!blockCols.has("metadata_json")) {
      opened.exec("ALTER TABLE pactium_blocks ADD COLUMN metadata_json TEXT NOT NULL DEFAULT '{}'");
    }
    if (!blockCols.has("payload_hash")) {
      opened.exec("ALTER TABLE pactium_blocks ADD COLUMN payload_hash TEXT NOT NULL DEFAULT ''");
    }
    if (!blockCols.has("created_at")) {
      opened.exec("ALTER TABLE pactium_blocks ADD COLUMN created_at TEXT NOT NULL DEFAULT ''");
    }
    if (!blockCols.has("is_raw")) {
      opened.exec("ALTER TABLE pactium_blocks ADD COLUMN is_raw INTEGER NOT NULL DEFAULT 0");
    }
    if (!blockCols.has("payload") && blockCols.has("bytes")) {
      opened.exec("ALTER TABLE pactium_blocks ADD COLUMN payload BLOB");
      opened.exec("UPDATE pactium_blocks SET payload = bytes WHERE payload IS NULL");
    }

    // Upgrade legacy pactium_objects or migrate rows from interim pactium_protocol_objects.
    const objectCols = tableColumns(opened, "pactium_objects");
    if (!objectCols.has("updated_at")) {
      opened.exec("ALTER TABLE pactium_objects ADD COLUMN updated_at TEXT NOT NULL DEFAULT ''");
    }
    if (tableExists(opened, "pactium_protocol_objects")) {
      opened.exec(`
        INSERT OR IGNORE INTO pactium_objects (scope, key, value_json, updated_at)
        SELECT scope, object_key, value_json, ''
        FROM pactium_protocol_objects
      `);
    }

    const metaRow = opened
      .prepare("SELECT value FROM pactium_meta WHERE key = ?")
      .get("schema") as { value?: string } | undefined;
    if (!metaRow) {
      opened.prepare("INSERT OR IGNORE INTO pactium_meta (key, value) VALUES (?, ?)").run("protocol", PACTIUM_PROTOCOL);
      opened.prepare("INSERT OR IGNORE INTO pactium_meta (key, value) VALUES (?, ?)").run("schema", PACTIUM_SCHEMA_VERSION);
    }

    db = opened;
    return opened;
  }

  async function runSerialized<T>(fn: () => T): Promise<T> {
    if (closed) throw closedStorageError();
    const active = txScope.getStore();
    if (active) {
      if (active.closed) throw new Error("Pactium parent transaction already closed.");
      let releaseChild!: () => void;
      const nextChild = new Promise<void>((resolve) => {
        releaseChild = resolve;
      });
      const prevChild = active.childLockTail;
      active.childLockTail = prevChild.then(() => nextChild);
      await prevChild;
      try {
        if (closed) throw closedStorageError();
        if (active.closed) throw new Error("Pactium parent transaction already closed.");
        return fn();
      } finally {
        releaseChild();
      }
    }
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prev = lockTail;
    lockTail = prev.then(() => next);
    await prev;
    try {
      if (closed) throw closedStorageError();
      return fn();
    } finally {
      release();
    }
  }

  async function withTransaction<T>(task: () => Promise<T>): Promise<T> {
    ensureDb();
    const parentTx = txScope.getStore();
    if (parentTx) {
      if (parentTx.closed) throw new Error("Pactium parent transaction already closed.");
      let releaseChild!: () => void;
      const nextChild = new Promise<void>((resolve) => {
        releaseChild = resolve;
      });
      const prevChild = parentTx.childLockTail;
      parentTx.childLockTail = prevChild.then(() => nextChild);
      await prevChild;
      if (parentTx.closed) {
        releaseChild();
        throw new Error("Pactium parent transaction already closed.");
      }

      const spName = `pactium_sp_${++parentTx.root.nextSavepointId}`;
      let savepointActive = false;
      let activeDb: Database.Database | null = null;
      const childTx: SqliteWriteTxContext = {
        depth: parentTx.depth + 1,
        root: parentTx.root,
        childLockTail: Promise.resolve(),
        closed: false
      };
      try {
        activeDb = ensureDb();
        activeDb.exec(`SAVEPOINT ${spName}`);
        savepointActive = true;
        const result = await txScope.run(childTx, task);
        childTx.closed = true;
        await childTx.childLockTail;
        activeDb.exec(`RELEASE SAVEPOINT ${spName}`);
        savepointActive = false;
        return result;
      } catch (error: unknown) {
        childTx.closed = true;
        await childTx.childLockTail;
        if (savepointActive && activeDb) {
          try {
            activeDb.exec(`ROLLBACK TO SAVEPOINT ${spName}`);
            activeDb.exec(`RELEASE SAVEPOINT ${spName}`);
          } catch {
            // Connection may already have been closed or rolled back.
          }
        }
        throw error;
      } finally {
        releaseChild();
      }
    }

    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prev = lockTail;
    lockTail = prev.then(() => next);
    await prev;

    let txActive = false;
    let activeDb: Database.Database | null = null;
    const rootTx: SqliteWriteTxContext = {
      depth: 1,
      root: { nextSavepointId: 0 },
      childLockTail: Promise.resolve(),
      closed: false
    };
    try {
      activeDb = ensureDb();
      activeDb.exec("BEGIN IMMEDIATE");
      txActive = true;
      const result = await txScope.run(rootTx, task);
      rootTx.closed = true;
      await rootTx.childLockTail;
      activeDb.exec("COMMIT");
      txActive = false;
      return result;
    } catch (error: unknown) {
      rootTx.closed = true;
      await rootTx.childLockTail;
      if (txActive && activeDb) {
        try {
          if (activeDb.inTransaction) {
            activeDb.exec("ROLLBACK");
          }
        } catch {
          // Ignore rollback cleanup failure on closed db.
        }
      }
      throw error;
    } finally {
      release();
    }
  }

  async function withWriteLock<T>(task: () => Promise<T>): Promise<T> {
    return withTransaction(task);
  }

  function readBlockRow(database: Database.Database, cid: string): SqliteBlockRow | undefined {
    const cols = tableColumns(database, "pactium_blocks");
    const payloadExpr = cols.has("bytes") ? "COALESCE(payload, bytes)" : "payload";
    return database
      .prepare(
        `SELECT cid, codec, kind, refs_json, metadata_json, payload_hash, byte_length, is_raw, created_at, ${payloadExpr} AS bytes
         FROM pactium_blocks WHERE cid = ?`
      )
      .get(cid) as SqliteBlockRow | undefined;
  }

  function rowToStoredBlock(row: SqliteBlockRow, existed: boolean): PactiumStoredBlockRecord {
    const parsedRefs = parseStrictCanonicalJson(row.refs_json || "[]");
    const parsedMeta = parseStrictCanonicalJson(row.metadata_json || "{}");
    const bytes = new Uint8Array(row.bytes);
    const payloadHash = text(row.payload_hash) || `sha256:${hashBytes(bytes)}`;
    return materializeStoredBlockRecord(
      {
        cid: row.cid,
        codec: row.codec,
        kind: row.kind,
        refs: stringArray(parsedRefs),
        metadata: asObject(parsedMeta),
        payloadHash,
        byteLength: Number(row.byte_length),
        bytes,
        isRaw: Number(row.is_raw) === 1,
        createdAt: text(row.created_at)
      },
      existed
    );
  }

  return {
    dataDir: resolvedDir,
    inMemory: false,
    storageBackend: "node-sqlite",
    selectedStorageBackend: "node-sqlite",
    atomicTransactions: true,
    async initialize(): Promise<void> {
      ensureDb();
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      if (db) {
        const handle = db;
        db = null;
        handle.close();
      }
    },
    clearCache(): void {
      // Reads always hit SQLite directly so external commits/rollbacks are immediately visible.
    },
    withWriteLock,
    withTransaction,
    async putBlock(value: unknown, options: PactiumPutBlockOptions = {}): Promise<PactiumStoredBlockRecord> {
      return runSerialized(() => {
        const database = ensureDb();
        const encoded = encodeStoredBlockInput(value, options);
        const existing = readBlockRow(database, encoded.cid);
        if (existing) {
          return rowToStoredBlock(existing, true);
        }
        const isRaw = value instanceof Uint8Array ? 1 : 0;
        const createdAt = nowIso();
        const cols = tableColumns(database, "pactium_blocks");
        if (cols.has("bytes")) {
          database
            .prepare(
              `INSERT OR IGNORE INTO pactium_blocks
               (cid, codec, kind, refs_json, metadata_json, payload_hash, byte_length, created_at, is_raw, payload, bytes)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .run(
              encoded.cid,
              encoded.codec,
              encoded.kind,
              canonicalString([...encoded.refs]),
              canonicalString(encoded.metadata as PactiumCanonicalValue),
              encoded.payloadHash,
              encoded.byteLength,
              createdAt,
              isRaw,
              Buffer.from(encoded.bytes),
              Buffer.from(encoded.bytes)
            );
        } else {
          database
            .prepare(
              `INSERT OR IGNORE INTO pactium_blocks
               (cid, codec, kind, refs_json, metadata_json, payload_hash, byte_length, created_at, is_raw, payload)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .run(
              encoded.cid,
              encoded.codec,
              encoded.kind,
              canonicalString([...encoded.refs]),
              canonicalString(encoded.metadata as PactiumCanonicalValue),
              encoded.payloadHash,
              encoded.byteLength,
              createdAt,
              isRaw,
              Buffer.from(encoded.bytes)
            );
        }
        return materializeStoredBlockRecord(encoded, false);
      });
    },
    async getBlock(cid: string): Promise<PactiumStoredBlockRecord | null> {
      return runSerialized(() => {
        const database = ensureDb();
        const row = readBlockRow(database, text(cid));
        return row ? rowToStoredBlock(row, true) : null;
      });
    },
    async hasBlock(cid: string): Promise<boolean> {
      return runSerialized(() => {
        const database = ensureDb();
        const row = database
          .prepare("SELECT 1 AS present FROM pactium_blocks WHERE cid = ?")
          .get(text(cid)) as { present?: number } | undefined;
        return Boolean(row?.present);
      });
    },
    async putProtocolObject<T = unknown>(scope: string, key: string, value: T): Promise<T> {
      return runSerialized(() => {
        const database = ensureDb();
        const serialized = canonicalString(safeCanonical(value));
        database
          .prepare(
            `INSERT OR REPLACE INTO pactium_objects (scope, key, value_json, updated_at)
             VALUES (?, ?, ?, ?)`
          )
          .run(text(scope), text(key), serialized, nowIso());
        return value;
      });
    },
    async getProtocolObject<T = unknown>(scope: string, key: string, fallback?: unknown): Promise<T> {
      return runSerialized(() => {
        const database = ensureDb();
        const row = database
          .prepare(
            "SELECT value_json FROM pactium_objects WHERE scope = ? AND key = ?"
          )
          .get(text(scope), text(key)) as { value_json: string } | undefined;
        if (!row) {
          return fallback as T;
        }
        return parseStrictCanonicalJson(row.value_json) as T;
      });
    },
    async deleteProtocolObject(scope: string, key: string): Promise<boolean> {
      return runSerialized(() => {
        const database = ensureDb();
        const result = database
          .prepare("DELETE FROM pactium_objects WHERE scope = ? AND key = ?")
          .run(text(scope), text(key));
        return result.changes > 0;
      });
    },
    async listProtocolObjects(scope: string): Promise<Array<{ key: string; value: unknown }>> {
      return runSerialized(() => {
        const database = ensureDb();
        const rows = database
          .prepare(
            "SELECT key, value_json FROM pactium_objects WHERE scope = ? ORDER BY key ASC"
          )
          .all(text(scope)) as SqliteObjectRow[];
        return rows.map((row) => ({
          key: row.key,
          value: parseStrictCanonicalJson(row.value_json)
        }));
      });
    }
  };
}

export function createContentAddressedStore({
  storage,
  defaultKind = "pactium.cas-block",
  defaultCodec = "pactium-canonical"
}: {
  storage: PactiumStoragePort;
  defaultKind?: string;
  defaultCodec?: string;
}) {
  return Object.freeze({
    async put(value: unknown, options: PactiumRecord = {}): Promise<PactiumStoredBlockRecord> {
      await storage.initialize();
      const isRaw = value instanceof Uint8Array;
      return storage.putBlock(value, {
        codec: text(options.codec, isRaw ? "raw" : defaultCodec),
        kind: text(options.kind, defaultKind),
        refs: stringArray(options.refs),
        metadata: asObject(options.metadata)
      });
    },
    async get(cid: string): Promise<PactiumStoredBlockRecord | null> {
      await storage.initialize();
      return storage.getBlock(cid);
    },
    async has(cid: string): Promise<boolean> {
      await storage.initialize();
      return storage.hasBlock(cid);
    },
    async walk(rootCid: string): Promise<{
      readonly rootCid: string;
      readonly blockCount: number;
      readonly count: number;
      readonly missing: string[];
    }> {
      await storage.initialize();
      const start = text(rootCid);
      if (!start) {
        return { rootCid: "", blockCount: 0, count: 0, missing: [] };
      }
      const visited = new Set<string>();
      const missingSet = new Set<string>();
      const queue: string[] = [start];
      let blockCount = 0;
      while (queue.length > 0) {
        const current = queue.shift()!;
        if (!current || visited.has(current)) continue;
        visited.add(current);
        const block = await storage.getBlock(current);
        if (!block) {
          missingSet.add(current);
          continue;
        }
        blockCount += 1;
        for (const ref of block.refs ?? []) {
          if (ref && !visited.has(ref)) {
            queue.push(ref);
          }
        }
      }
      return {
        rootCid: start,
        blockCount,
        count: blockCount,
        missing: [...missingSet]
      };
    }
  });
}

interface StoredLedgerMeta {
  size?: number;
  rootHash?: string;
  compactRange?: { size?: number; hashes?: string[] };
  frontierHashes?: string[];
  head?: PactiumLedgerHead | null;
  headId?: string;
  previousHeadId?: string;
  createdAt?: string;
}

export interface LedgerTransparencyLogAppendResult {
  readonly entry: PactiumRecord;
  readonly head: PactiumLedgerHead;
  readonly previousHead: PactiumLedgerHead | null;
  readonly inclusionProof: LedgerInclusionProof;
  readonly consistencyProof: LedgerConsistencyProof | null;
}

export function createLedgerTransparencyLog({
  storage,
  ledgerId = "pactium-operation-ledger"
}: {
  storage: PactiumStoragePort;
  ledgerId?: string;
}) {
  const resolvedLedgerId = text(ledgerId, "pactium-operation-ledger");
  const metaScope = `ledger:${resolvedLedgerId}:meta`;
  const nodeScope = `ledger:${resolvedLedgerId}:node`;
  const legacySubtreeScope = `ledger:${resolvedLedgerId}:subtree`;
  const entryScope = `ledger:${resolvedLedgerId}:entry`;
  const headScope = `ledger:${resolvedLedgerId}:head`;

  function buildEmptyHead(): PactiumLedgerHead {
    const emptyRoot = emptyTreeHash();
    const base = {
      protocol: PACTIUM_PROTOCOL,
      schema: PACTIUM_SCHEMA_VERSION,
      ledgerId: resolvedLedgerId,
      size: 0,
      rootHash: emptyRoot,
      root: emptyRoot,
      previousHeadId: "",
      createdAt: ""
    };
    return {
      ...base,
      headId: createId("ledger_head", { ledgerId: resolvedLedgerId, size: 0, rootHash: emptyRoot })
    };
  }

  async function readStoredEntryLeafHash(index: number): Promise<string | null> {
    const entry = await storage.getProtocolObject<PactiumRecord | null>(entryScope, String(index), null);
    const hash = text(entry?.leafHash);
    return hash || null;
  }

  async function readMeta(): Promise<{
    size: number;
    frontierHashes: string[];
    head: PactiumLedgerHead;
  }> {
    await storage.initialize();
    const missingMeta = Symbol("missing_ledger_meta");
    const rawState = await storage.getProtocolObject<unknown>(metaScope, "state", missingMeta);
    const rawMeta = rawState !== missingMeta
      ? rawState
      : await storage.getProtocolObject<unknown>(metaScope, "current", missingMeta);
    if (rawMeta === missingMeta) {
      return { size: 0, frontierHashes: [], head: buildEmptyHead() };
    }
    if (!isRecord(rawMeta)) {
      throw new Error("Corrupt ledger metadata: expected object.");
    }
    const stored = rawMeta as StoredLedgerMeta;
    if (typeof stored.size !== "number" || !Number.isSafeInteger(stored.size) || stored.size < 0) {
      throw new Error("Corrupt ledger metadata: invalid size.");
    }
    if (stored.size === 0) {
      const topRoot = text(stored.rootHash);
      if (topRoot && topRoot !== emptyTreeHash()) {
        throw new Error("Corrupt ledger metadata: non-empty rootHash for size 0.");
      }
      const headRoot = text(stored.head?.rootHash);
      if (headRoot && headRoot !== emptyTreeHash()) {
        throw new Error("Corrupt ledger metadata: non-empty head.rootHash for size 0.");
      }
      return { size: 0, frontierHashes: [], head: buildEmptyHead() };
    }
    const size = Number(stored.size);
    let frontierHashes = stringArray(stored.compactRange?.hashes ?? stored.frontierHashes);
    if (frontierHashes.length === 0 && size > 0) {
      const rebuilt = createCompactRange();
      for (let i = 0; i < size; i += 1) {
        const lh = await readStoredEntryLeafHash(i);
        if (!lh) {
          throw new Error(`Corrupt ledger entry ${i}: missing leafHash.`);
        }
        rebuilt.append(lh);
      }
      frontierHashes = [...rebuilt.hashes];
    }
    let head = stored.head ?? null;
    if (!head && stored.headId) {
      head = await storage.getProtocolObject<PactiumLedgerHead | null>(headScope, text(stored.headId), null);
    }
    if (!head) {
      const rootHash =
        text(stored.rootHash) ||
        createCompactRange({ size, hashes: frontierHashes }).rootHash();
      const headCore = {
        protocol: PACTIUM_PROTOCOL,
        schema: PACTIUM_SCHEMA_VERSION,
        ledgerId: resolvedLedgerId,
        size,
        rootHash,
        root: rootHash,
        previousHeadId: text(stored.previousHeadId),
        createdAt: text(stored.createdAt)
      };
      head = {
        ...headCore,
        headId: text(stored.headId) || createId("ledger_head", headCore)
      };
    }
    return {
      size,
      frontierHashes,
      head
    };
  }

  async function getSubtreeHash(level: number, index: number): Promise<string | null> {
    if (level === 0) {
      const storedLeaf = await storage.getProtocolObject<string | null>(nodeScope, `0:${index}`, null);
      if (typeof storedLeaf === "string" && storedLeaf) return storedLeaf;
      const legacyLeaf = await storage.getProtocolObject<string | null>(legacySubtreeScope, `0:${index}`, null);
      if (typeof legacyLeaf === "string" && legacyLeaf) return legacyLeaf;
      return readStoredEntryLeafHash(index);
    }
    const key = `${level}:${index}`;
    const hit =
      (await storage.getProtocolObject<string | null>(nodeScope, key, null)) ??
      (await storage.getProtocolObject<string | null>(legacySubtreeScope, key, null));
    if (typeof hit === "string" && hit) return hit;
    const left = await getSubtreeHash(level - 1, index * 2);
    const right = await getSubtreeHash(level - 1, index * 2 + 1);
    if (!left || !right) return null;
    return ledgerNodeHash(left, right);
  }

  return Object.freeze({
    ledgerId: resolvedLedgerId,
    async head(): Promise<PactiumLedgerHead> {
      const meta = await readMeta();
      return meta.head;
    },
    async readHeadById(headId: string): Promise<PactiumLedgerHead | null> {
      await storage.initialize();
      const id = text(headId);
      if (!id) return null;
      const meta = await readMeta();
      if (meta.head.headId === id) return meta.head;
      return storage.getProtocolObject<PactiumLedgerHead | null>(headScope, id, null);
    },
    async readEntry(index: number): Promise<PactiumRecord | null> {
      await storage.initialize();
      const idx = Number(index);
      if (!Number.isSafeInteger(idx) || idx < 0) return null;
      return storage.getProtocolObject<PactiumRecord | null>(entryScope, String(idx), null);
    },
    async getInclusionProof(index: number, treeSize?: number): Promise<LedgerInclusionProof> {
      const meta = await readMeta();
      const resolvedTreeSize = treeSize === undefined ? meta.size : Number(treeSize);
      return createSubtreeInclusionProof({
        treeSize: resolvedTreeSize,
        index: Number(index),
        ...(resolvedTreeSize === meta.size ? { expectedRootHash: meta.head.rootHash } : {}),
        getSubtreeHash
      });
    },
    async getConsistencyProof(firstSize: number, secondSize?: number): Promise<LedgerConsistencyProof> {
      const meta = await readMeta();
      const resolvedSecondSize = secondSize === undefined ? meta.size : Number(secondSize);
      return createSubtreeConsistencyProof({
        firstSize: Number(firstSize),
        secondSize: resolvedSecondSize,
        ...(resolvedSecondSize === meta.size ? { expectedSecondRootHash: meta.head.rootHash } : {}),
        getSubtreeHash
      });
    },
    async append(
      leafPayload: PactiumRecord,
      options: {
        readonly eventId?: string;
        readonly createdAt?: string;
        readonly verifierManifest?: PactiumRecord | null;
      } = {}
    ): Promise<LedgerTransparencyLogAppendResult> {
      const runAppend = async (): Promise<LedgerTransparencyLogAppendResult> => {
        const meta = await readMeta();
        const index = meta.size;
        const previousHead = index > 0 ? meta.head : null;
        const createdAt = text(options.createdAt || leafPayload.createdAt) || nowIso();
        const normalizedLeaf = asObject(safeCanonical(leafPayload));
        const eventId =
          text(options.eventId) ||
          createId("ledger_event", {
            ledgerId: resolvedLedgerId,
            index,
            leaf: normalizedLeaf,
            createdAt
          });
        const leafHash = ledgerLeafHash(normalizedLeaf);
        const range = createCompactRange({
          size: meta.size,
          hashes: meta.frontierHashes
        });
        const completedNodes = range.append(leafHash);
        for (const node of completedNodes) {
          await storage.putProtocolObject(nodeScope, `${node.level}:${node.index}`, node.hash);
        }
        const nextSize = range.size;
        const rootHash = range.rootHash();
        const headCore = {
          protocol: PACTIUM_PROTOCOL,
          schema: PACTIUM_SCHEMA_VERSION,
          ledgerId: resolvedLedgerId,
          size: nextSize,
          rootHash,
          root: rootHash,
          previousHeadId: text(previousHead?.headId),
          createdAt
        };
        const headId = createId("ledger_head", headCore);
        const head: PactiumLedgerHead = {
          ...headCore,
          headId,
          ...(options.verifierManifest
            ? {
                verifierManifest: options.verifierManifest,
                verifierManifestRef: text(options.verifierManifest.manifestId)
              }
            : {})
        };
        const entry: PactiumRecord = {
          protocol: PACTIUM_PROTOCOL,
          schema: PACTIUM_SCHEMA_VERSION,
          ledgerId: resolvedLedgerId,
          index,
          eventId,
          leafHash,
          leaf: normalizedLeaf,
          createdAt
        };
        await storage.putProtocolObject(entryScope, String(index), entry);
        await storage.putProtocolObject(headScope, headId, head);
        await storage.putProtocolObject(metaScope, "state", {
          size: nextSize,
          rootHash,
          headId,
          previousHeadId: text(previousHead?.headId),
          createdAt,
          compactRange: {
            size: nextSize,
            hashes: range.hashes
          },
          frontierHashes: range.hashes,
          head
        });
        await storage.putProtocolObject("core:ledger-event", eventId, {
          index,
          eventId,
          ledgerId: resolvedLedgerId
        });
        const inclusionProof = await createSubtreeInclusionProof({
          treeSize: nextSize,
          index,
          expectedRootHash: rootHash,
          getSubtreeHash
        });
        const consistencyProof =
          index > 0
            ? await createSubtreeConsistencyProof({
                firstSize: index,
                secondSize: nextSize,
                expectedFirstRootHash: previousHead?.rootHash,
                expectedSecondRootHash: rootHash,
                getSubtreeHash
              })
            : null;
        return {
          entry,
          head,
          previousHead,
          inclusionProof,
          consistencyProof
        };
      };
      const runLocked = storage.withTransaction ?? storage.withWriteLock;
      if (!runLocked) {
        throw new Error("Pactium transparency log requires storage.withTransaction or storage.withWriteLock.");
      }
      return runLocked(runAppend);
    }
  });
}

export function createRepairPlanner() {
  return Object.freeze({
    plan(failures: readonly PactiumVerificationFailure[] = []): PactiumRecord {
      const tasks = failures.map((failure, index) => ({
        taskId: `repair_${index + 1}`,
        layer: text(failure.layer, "proof"),
        code: text(failure.code, "verification_failed"),
        evidenceRef: text(failure.evidenceRef),
        repairable: failure.repairable === true,
        action: failure.repairable === true ? "rebuild-proof-evidence" : "manual-review"
      }));
      return {
        protocol: PACTIUM_PROTOCOL,
        ok: failures.length === 0,
        repairable: tasks.every((task) => task.repairable),
        tasks
      };
    }
  });
}

function workspaceIndexDomain(workspaceId: string): string {
  return `pactium-workspace:${workspaceId}`;
}

export function createMeshrixPactiumCore({
  storage,
  indexEngine,
  policy
}: {
  storage: PactiumStoragePort;
  indexEngine: PactiumIndexEngine;
  policy?: ProofPolicyConfig;
}): PactiumCore {
  void policy;
  const ledger = createLedgerTransparencyLog({
    storage,
    ledgerId: "pactium-operation-ledger"
  });

  async function withMutationTransaction<T>(task: () => Promise<T>): Promise<T> {
    await storage.initialize();
    if (typeof storage.withTransaction === "function") {
      return storage.withTransaction(task);
    }
    if (storage.inMemory) {
      return task();
    }
    const err = new Error("Transactional storage is required for compound mutations.") as CodedError;
    err.code = "pactium_transaction_api_required";
    throw err;
  }

  async function storeEnvelope(envelope: PactiumProofEnvelope): Promise<void> {
    await storage.putProtocolObject("core:envelope", envelope.envelopeId, envelope);
  }

  async function readStoredEnvelope(envelopeId: string): Promise<PactiumProofEnvelope | null> {
    const id = text(envelopeId);
    if (!id) return null;
    return storage.getProtocolObject<PactiumProofEnvelope | null>("core:envelope", id, null);
  }

  async function buildAndSignEnvelope(input: {
    readonly envelopeKind: string;
    readonly factType: string;
    readonly factId: string;
    readonly factRef: PactiumRecord;
    readonly appended: LedgerTransparencyLogAppendResult;
    readonly extraProofRefs?: readonly PactiumRecord[];
    readonly extensions?: readonly PactiumRecord[];
    readonly relatedEnvelopeIds?: readonly string[];
    readonly createdAt: string;
    readonly finalizeEnvelopeExtensions?:
      | ((draft: PactiumProofEnvelope) => Promise<readonly PactiumRecord[] | null | undefined>)
      | null
      | undefined;
  }): Promise<PactiumProofEnvelope> {
    const proofRefs: PactiumRecord[] = [
      await createProofRef(storage, { ...input.appended.inclusionProof })
    ];
    if (input.appended.consistencyProof && input.appended.previousHead) {
      proofRefs.push(
        await createProofRef(storage, {
          ...input.appended.consistencyProof,
          oldHead: { ...input.appended.previousHead }
        })
      );
    }
    for (const extraRef of input.extraProofRefs ?? []) {
      proofRefs.push(extraRef);
    }

    const materializedExtensions: PactiumRecord[] = [];
    for (const ext of input.extensions ?? []) {
      if (isRecord(ext) && text(ext.name)) {
        materializedExtensions.push(await materializeExtension(storage, ext));
      }
    }

    let envelope = finalizeEnvelope({
      envelopeKind: input.envelopeKind,
      factType: input.factType,
      factId: input.factId,
      factRef: input.factRef,
      ledgerHead: input.appended.head,
      proofRefs,
      extensions: materializedExtensions,
      relatedEnvelopeIds: input.relatedEnvelopeIds ?? [],
      replayed: false,
      disposition: "recorded",
      createdAt: input.createdAt
    });

    if (typeof input.finalizeEnvelopeExtensions === "function") {
      const extraExts = await input.finalizeEnvelopeExtensions(envelope);
      if (Array.isArray(extraExts) && extraExts.length > 0) {
        const extraMaterialized: PactiumRecord[] = [];
        for (const ext of extraExts) {
          if (isRecord(ext) && text(ext.name)) {
            extraMaterialized.push(await materializeExtension(storage, ext));
          }
        }
        if (extraMaterialized.length > 0) {
          envelope = finalizeEnvelope({
            envelopeKind: input.envelopeKind,
            factType: input.factType,
            factId: input.factId,
            factRef: input.factRef,
            ledgerHead: input.appended.head,
            proofRefs,
            extensions: [...materializedExtensions, ...extraMaterialized],
            relatedEnvelopeIds: input.relatedEnvelopeIds ?? [],
            replayed: false,
            disposition: "recorded",
            createdAt: input.createdAt
          });
        }
      }
    }

    await storeEnvelope(envelope);
    return envelope;
  }

  async function applyWorkspaceStateMutations(input: {
    readonly workspaceId: string;
    readonly operationId: string;
    readonly stateMutations: readonly PactiumRecord[];
    readonly proofOptions?: PactiumProofOptions | undefined;
  }): Promise<{
    readonly beforeStateRoot: string;
    readonly afterStateRoot: string;
    readonly count: number;
    readonly proofRefs: PactiumRecord[];
  }> {
    const existingWs = asObject(
      await storage.getProtocolObject<PactiumRecord | null>("core:workspace", input.workspaceId, null)
    );
    const beforeStateRoot = text(existingWs.stateRoot);
    let currentCount = Number(existingWs.count || 0);
    if (input.stateMutations.length === 0) {
      return {
        beforeStateRoot,
        afterStateRoot: beforeStateRoot,
        count: currentCount,
        proofRefs: []
      };
    }

    const domain = workspaceIndexDomain(input.workspaceId);
    let currentRoot = beforeStateRoot;
    if (!currentRoot) {
      const created = await indexEngine.createIndex([], { domain });
      currentRoot = text(created.root);
      currentCount = Number(created.count || 0);
    }

    const touchedKeys: string[] = [];
    for (const rawMutation of input.stateMutations) {
      const key = text(rawMutation.key);
      if (!key) continue;
      const op = text(rawMutation.op || rawMutation.action, "put");
      touchedKeys.push(key);
      if (op === "delete") {
        const next = await indexEngine.delete(currentRoot, key, { domain });
        currentRoot = text(next.root);
        currentCount = Number(next.count || 0);
      } else {
        let valueRef = text(rawMutation.valueRef || rawMutation.cid);
        if (!valueRef && rawMutation.value !== undefined) {
          if (typeof rawMutation.value === "string") {
            valueRef = rawMutation.value;
          } else {
            const storedVal = await storage.putBlock(safeCanonical(rawMutation.value), {
              kind: "pactium.workspace.value"
            });
            valueRef = storedVal.cid;
          }
        }
        const valueHash =
          text(rawMutation.valueHash) ||
          protocolHash("block", safeCanonical({ valueRef }));
        const next = await indexEngine.put(
          currentRoot,
          key,
          { key, valueRef, valueHash },
          { domain }
        );
        currentRoot = text(next.root);
        currentCount = Number(next.count || 0);
      }
    }

    return {
      beforeStateRoot,
      afterStateRoot: currentRoot,
      count: currentCount,
      proofRefs: []
    };
  }

  async function updateWorkspaceMetadata(input: {
    readonly workspaceId: string;
    readonly stateRoot?: string;
    readonly count?: number;
    readonly operationId: string;
    readonly ledgerEventId: string;
    readonly ledgerIndex: number;
    readonly updatedAt: string;
  }): Promise<void> {
    const existing = asObject(
      await storage.getProtocolObject<PactiumRecord | null>("core:workspace", input.workspaceId, null)
    );
    await storage.putProtocolObject("core:workspace", input.workspaceId, {
      protocol: PACTIUM_PROTOCOL,
      schema: PACTIUM_SCHEMA_VERSION,
      workspaceId: input.workspaceId,
      stateRoot: input.stateRoot !== undefined ? input.stateRoot : text(existing.stateRoot),
      count: input.count !== undefined ? input.count : Number(existing.count || 0),
      lastOperationId: input.operationId,
      lastLedgerEventId: input.ledgerEventId,
      lastLedgerIndex: input.ledgerIndex,
      updatedAt: input.updatedAt
    });
  }

  async function beginOperationIntent(input: PactiumRecord = {}): Promise<PactiumProofEnvelope> {
    await storage.initialize();
    const operationId = text(input.operationId, "operation.unknown");
    const workspaceId = text(input.workspaceId, "default");
    const idempotencyKey = text(input.idempotencyKey);
    const createdAt = text(input.createdAt) || nowIso();

    if (idempotencyKey) {
      const idemKey = `${workspaceId}\0${operationId}\0${idempotencyKey}`;
      const existingIdem = await storage.getProtocolObject<{
        envelopeId?: string;
        intentId?: string;
      } | null>("core:intent-idem", idemKey, null);
      if (existingIdem?.envelopeId) {
        const stored = await readStoredEnvelope(existingIdem.envelopeId);
        if (stored) {
          return {
            ...stored,
            replayed: true,
            disposition: "replayed"
          };
        }
      }
    }

    const intentId =
      text(input.intentId) ||
      createId("operation_intent", { workspaceId, operationId, idempotencyKey, createdAt });
    const inputPayload = asObject(input.input);
    const subjectPayload = asObject(input.subject);
    const inputDigest =
      text(inputPayload.inputDigest) ||
      protocolHash("operation.intent", safeCanonical(input.input ?? {}));
    const subjectDigest =
      text(subjectPayload.subjectDigest) ||
      protocolHash("operation.subject", safeCanonical(input.subject ?? {}));

    const intentFact: PactiumRecord = {
      protocol: PACTIUM_PROTOCOL,
      schema: PACTIUM_SCHEMA_VERSION,
      factType: "operation.intent",
      intentId,
      operationId,
      workspaceId,
      idempotencyKey,
      inputDigest,
      subjectDigest,
      causalityRefs: stringArray(input.causalityRefs),
      createdAt
    };
    const factBlock = await storage.putBlock(intentFact, { kind: "pactium.fact.intent" });
    const factHash = protocolHash("operation.intent", safeCanonical(intentFact));
    const leafPayload: PactiumRecord = {
      protocol: PACTIUM_PROTOCOL,
      schema: PACTIUM_SCHEMA_VERSION,
      factType: "operation.intent",
      factId: intentId,
      intentId,
      operationId,
      workspaceId,
      factCid: factBlock.cid,
      factHash,
      createdAt
    };
    const appended = await ledger.append(leafPayload, { createdAt });
    const factRef: PactiumRecord = {
      cid: factBlock.cid,
      factCid: factBlock.cid,
      factHash,
      eventId: text(appended.entry.eventId),
      ledgerEventId: text(appended.entry.eventId),
      ledgerIndex: Number(appended.entry.index),
      intentId
    };

    const finalizer = typeof input.finalizeEnvelopeExtensions === "function"
      ? (input.finalizeEnvelopeExtensions as (draft: PactiumProofEnvelope) => Promise<readonly PactiumRecord[] | null | undefined>)
      : null;

    const envelope = await buildAndSignEnvelope({
      envelopeKind: "operation.intent",
      factType: "operation.intent",
      factId: intentId,
      factRef,
      appended,
      extensions: recordArray(input.extensions),
      createdAt,
      finalizeEnvelopeExtensions: finalizer
    });

    await storage.putProtocolObject("core:intent", intentId, {
      found: true,
      exists: true,
      intentId,
      operationId,
      workspaceId,
      idempotencyKey,
      envelopeId: envelope.envelopeId,
      ledgerEventId: text(appended.entry.eventId),
      ledgerIndex: Number(appended.entry.index),
      factCid: factBlock.cid,
      factHash,
      createdAt
    });
    if (idempotencyKey) {
      await storage.putProtocolObject(
        "core:intent-idem",
        `${workspaceId}\0${operationId}\0${idempotencyKey}`,
        { intentId, envelopeId: envelope.envelopeId }
      );
    }
    await updateWorkspaceMetadata({
      workspaceId,
      operationId,
      ledgerEventId: text(appended.entry.eventId),
      ledgerIndex: Number(appended.entry.index),
      updatedAt: createdAt
    });
    return envelope;
  }

  async function appendOperationOutcome(input: PactiumRecord = {}): Promise<PactiumProofEnvelope> {
    await storage.initialize();
    const intentId = text(input.intentId);
    if (!intentId) {
      throw new Error("appendOperationOutcome requires intentId.");
    }
    const intentLocator = await storage.getProtocolObject<PactiumRecord | null>(
      "core:intent",
      intentId,
      null
    );
    if (!intentLocator || !intentLocator.exists) {
      throw new Error(`Operation intent ${intentId} was not found.`);
    }

    const workspaceId = text(input.workspaceId || intentLocator.workspaceId, "default");
    const operationId = text(input.operationId || intentLocator.operationId, "operation.unknown");
    const status = text(input.status, "succeeded");
    const outcomeIdempotencyKey = text(input.outcomeIdempotencyKey || input.idempotencyKey);
    const createdAt = text(input.createdAt) || nowIso();
    const resultDigest = protocolHash("operation.outcome", safeCanonical(input.result ?? {}));

    const existingOutcome = await storage.getProtocolObject<PactiumRecord | null>(
      "core:outcome",
      intentId,
      null
    );
    if (existingOutcome?.found === true) {
      if (
        outcomeIdempotencyKey &&
        text(existingOutcome.outcomeIdempotencyKey) === outcomeIdempotencyKey &&
        text(existingOutcome.resultDigest) === resultDigest &&
        text(existingOutcome.status) === status
      ) {
        const stored = await readStoredEnvelope(text(existingOutcome.envelopeId));
        if (stored) {
          return {
            ...stored,
            replayed: true,
            disposition: "replayed"
          };
        }
      }
      const conflict = new Error(`Terminal outcome already exists for intent ${intentId}.`) as CodedError;
      conflict.code = "terminal_outcome_exists";
      throw conflict;
    }

    const outcomeId =
      text(input.outcomeId) ||
      createId("operation_outcome", {
        workspaceId,
        operationId,
        intentId,
        outcomeIdempotencyKey,
        createdAt
      });

    const proofOptions = isRecord(input.proofOptions)
      ? (input.proofOptions as PactiumProofOptions)
      : undefined;
    const stateResult = await applyWorkspaceStateMutations({
      workspaceId,
      operationId,
      stateMutations: recordArray(input.stateMutations),
      proofOptions
    });

    const outcomeFact: PactiumRecord = {
      protocol: PACTIUM_PROTOCOL,
      schema: PACTIUM_SCHEMA_VERSION,
      factType: "operation.outcome",
      intentId,
      outcomeId,
      operationId,
      workspaceId,
      idempotencyKey: outcomeIdempotencyKey,
      status,
      resultDigest,
      beforeStateRoot: stateResult.beforeStateRoot,
      afterStateRoot: stateResult.afterStateRoot,
      hostEvidenceRefs: stringArray(input.hostEvidenceRefs),
      causalityRefs: stringArray(input.causalityRefs),
      createdAt
    };
    const factBlock = await storage.putBlock(outcomeFact, { kind: "pactium.fact.outcome" });
    const factHash = protocolHash("operation.outcome", safeCanonical(outcomeFact));
    const leafPayload: PactiumRecord = {
      protocol: PACTIUM_PROTOCOL,
      schema: PACTIUM_SCHEMA_VERSION,
      factType: "operation.outcome",
      factId: outcomeId,
      intentId,
      outcomeId,
      operationId,
      workspaceId,
      status,
      factCid: factBlock.cid,
      factHash,
      createdAt
    };
    const appended = await ledger.append(leafPayload, { createdAt });
    const factRef: PactiumRecord = {
      cid: factBlock.cid,
      factCid: factBlock.cid,
      factHash,
      eventId: text(appended.entry.eventId),
      ledgerEventId: text(appended.entry.eventId),
      ledgerIndex: Number(appended.entry.index),
      intentId,
      outcomeId
    };

    const finalizer = typeof input.finalizeEnvelopeExtensions === "function"
      ? (input.finalizeEnvelopeExtensions as (draft: PactiumProofEnvelope) => Promise<readonly PactiumRecord[] | null | undefined>)
      : null;

    const envelope = await buildAndSignEnvelope({
      envelopeKind: "operation.outcome",
      factType: "operation.outcome",
      factId: outcomeId,
      factRef,
      appended,
      extraProofRefs: stateResult.proofRefs,
      extensions: recordArray(input.extensions),
      relatedEnvelopeIds: text(intentLocator.envelopeId) ? [text(intentLocator.envelopeId)] : [],
      createdAt,
      finalizeEnvelopeExtensions: finalizer
    });

    await storage.putProtocolObject("core:outcome", intentId, {
      found: true,
      exists: true,
      intentId,
      outcomeId,
      operationId,
      workspaceId,
      status,
      resultDigest,
      outcomeIdempotencyKey,
      envelopeId: envelope.envelopeId,
      ledgerEventId: text(appended.entry.eventId),
      ledgerIndex: Number(appended.entry.index),
      factCid: factBlock.cid,
      factHash,
      createdAt,
      outcome: outcomeFact
    });
    await updateWorkspaceMetadata({
      workspaceId,
      stateRoot: stateResult.afterStateRoot,
      count: stateResult.count,
      operationId,
      ledgerEventId: text(appended.entry.eventId),
      ledgerIndex: Number(appended.entry.index),
      updatedAt: createdAt
    });
    return envelope;
  }

  async function recordOperationReceipt(
    input: PactiumRecord = {}
  ): Promise<Omit<PactiumProofEnvelope, "disposition"> & { receiptId?: string; disposition?: "recorded" | "replayed" | "unchanged" }> {
    await storage.initialize();
    const operationId = text(input.operationId, "operation.unknown");
    const workspaceId = text(input.workspaceId, "default");
    const profile = text(input.profile, "receipt") === "on-change" ? "on-change" : "receipt";
    const idempotencyKey = text(input.idempotencyKey);
    const status = text(input.status, "succeeded");
    const createdAt = text(input.createdAt) || nowIso();

    if (idempotencyKey) {
      const idemKey = `${workspaceId}\0${operationId}\0${idempotencyKey}`;
      const existingIdem = await storage.getProtocolObject<{
        envelopeId?: string;
        receiptId?: string;
      } | null>("core:receipt-idem", idemKey, null);
      if (existingIdem?.envelopeId) {
        const stored = await readStoredEnvelope(existingIdem.envelopeId);
        if (stored) {
          return {
            ...stored,
            receiptId: text(existingIdem.receiptId || stored.factId),
            replayed: true,
            disposition: "replayed"
          };
        }
      }
    }

    const changeKey = text(input.changeKey || input.changeProjection, operationId);
    const changeDigest =
      text(input.changeDigest) ||
      protocolHash("operation.receipt.change", safeCanonical(input.result ?? {}));

    if (profile === "on-change") {
      const previousChange = await storage.getProtocolObject<{
        changeDigest?: string;
        receiptId?: string;
        envelopeId?: string;
      } | null>("core:receipt-change", `${workspaceId}\0${changeKey}`, null);
      if (previousChange && previousChange.changeDigest === changeDigest) {
        const currentHead = await ledger.head();
        return {
          protocol: PACTIUM_PROTOCOL,
          schema: PACTIUM_SCHEMA_VERSION,
          envelopeType: "pactium.proof-envelope",
          envelopeKind: "operation.receipt",
          envelopeId: text(previousChange.envelopeId),
          factType: "operation.receipt",
          factId: text(previousChange.receiptId),
          receiptId: text(previousChange.receiptId),
          factRef: {},
          ledgerHead: currentHead,
          proofRefs: [],
          extensions: [],
          criticalExtensions: [],
          relatedEnvelopeIds: [],
          replayed: false,
          disposition: "unchanged",
          createdAt
        };
      }
    }

    const receiptId =
      text(input.receiptId) ||
      createId("operation_receipt", { workspaceId, operationId, idempotencyKey, createdAt });
    const subjectPayload = asObject(input.subject);
    const subjectDigest =
      text(subjectPayload.subjectDigest) ||
      protocolHash("operation.subject", safeCanonical(input.subject ?? {}));
    const resultDigest = protocolHash("operation.receipt.result", safeCanonical(input.result ?? {}));

    const receiptFact: PactiumRecord = {
      protocol: PACTIUM_PROTOCOL,
      schema: PACTIUM_SCHEMA_VERSION,
      factType: "operation.receipt",
      receiptId,
      operationId,
      workspaceId,
      profile,
      changeKey,
      changeDigest,
      idempotencyKey,
      status,
      subjectDigest,
      resultDigest,
      hostEvidenceRefs: stringArray(input.hostEvidenceRefs),
      createdAt
    };
    const factBlock = await storage.putBlock(receiptFact, { kind: "pactium.fact.receipt" });
    const factHash = protocolHash("operation.receipt", safeCanonical(receiptFact));
    const leafPayload: PactiumRecord = {
      protocol: PACTIUM_PROTOCOL,
      schema: PACTIUM_SCHEMA_VERSION,
      factType: "operation.receipt",
      factId: receiptId,
      receiptId,
      operationId,
      workspaceId,
      status,
      factCid: factBlock.cid,
      factHash,
      createdAt
    };
    const appended = await ledger.append(leafPayload, { createdAt });
    const factRef: PactiumRecord = {
      cid: factBlock.cid,
      factCid: factBlock.cid,
      factHash,
      eventId: text(appended.entry.eventId),
      ledgerEventId: text(appended.entry.eventId),
      ledgerIndex: Number(appended.entry.index),
      receiptId
    };

    const finalizer = typeof input.finalizeEnvelopeExtensions === "function"
      ? (input.finalizeEnvelopeExtensions as (draft: PactiumProofEnvelope) => Promise<readonly PactiumRecord[] | null | undefined>)
      : null;

    const envelope = await buildAndSignEnvelope({
      envelopeKind: "operation.receipt",
      factType: "operation.receipt",
      factId: receiptId,
      factRef,
      appended,
      extensions: recordArray(input.extensions),
      createdAt,
      finalizeEnvelopeExtensions: finalizer
    });

    await storage.putProtocolObject("core:receipt", receiptId, {
      found: true,
      exists: true,
      receiptId,
      operationId,
      workspaceId,
      status,
      resultDigest,
      envelopeId: envelope.envelopeId,
      ledgerEventId: text(appended.entry.eventId),
      ledgerIndex: Number(appended.entry.index),
      factCid: factBlock.cid,
      factHash,
      createdAt
    });
    if (idempotencyKey) {
      await storage.putProtocolObject(
        "core:receipt-idem",
        `${workspaceId}\0${operationId}\0${idempotencyKey}`,
        { receiptId, envelopeId: envelope.envelopeId }
      );
    }
    if (profile === "on-change") {
      await storage.putProtocolObject("core:receipt-change", `${workspaceId}\0${changeKey}`, {
        changeDigest,
        receiptId,
        envelopeId: envelope.envelopeId
      });
    }
    await updateWorkspaceMetadata({
      workspaceId,
      operationId,
      ledgerEventId: text(appended.entry.eventId),
      ledgerIndex: Number(appended.entry.index),
      updatedAt: createdAt
    });
    return {
      ...envelope,
      receiptId
    };
  }

  async function recordSingleOperation(op: PactiumRecord): Promise<PactiumProofEnvelope> {
    const operationId = text(op.operationId, "operation.unknown");
    const workspaceId = text(op.workspaceId, "default");
    const idempotencyKey = text(op.idempotencyKey);

    if (idempotencyKey) {
      const idemKey = `${workspaceId}\0${operationId}\0${idempotencyKey}`;
      const existingIntentIdem = await storage.getProtocolObject<{
        intentId?: string;
        envelopeId?: string;
      } | null>("core:intent-idem", idemKey, null);
      if (existingIntentIdem?.intentId) {
        const existingOutcome = await storage.getProtocolObject<PactiumRecord | null>(
          "core:outcome",
          existingIntentIdem.intentId,
          null
        );
        if (existingOutcome?.envelopeId) {
          const storedOutcome = await readStoredEnvelope(text(existingOutcome.envelopeId));
          if (storedOutcome) {
            return {
              ...storedOutcome,
              replayed: true,
              disposition: "replayed"
            };
          }
        }
        if (op.returnIntentReplay === true && existingIntentIdem.envelopeId) {
          const storedIntent = await readStoredEnvelope(existingIntentIdem.envelopeId);
          if (storedIntent) {
            return {
              ...storedIntent,
              replayed: true,
              disposition: "replayed"
            };
          }
        }
      }
    }

    const hasExplicitOutcomeExts = Array.isArray(op.outcomeExtensions);
    const intentExtensions = hasExplicitOutcomeExts ? recordArray(op.extensions) : [];
    const outcomeExtensions = hasExplicitOutcomeExts
      ? recordArray(op.outcomeExtensions)
      : recordArray(op.extensions);

    const intentEnvelope = await beginOperationIntent({
      operationId,
      workspaceId,
      intentId: op.intentId,
      idempotencyKey,
      input: op.input,
      subject: op.subject,
      causalityRefs: op.causalityRefs,
      proofOptions: op.proofOptions,
      extensions: intentExtensions,
      finalizeEnvelopeExtensions: op.finalizeEnvelopeExtensions
    });

    const outcomeIdempotencyKey =
      text(op.outcomeIdempotencyKey) || (idempotencyKey ? `${idempotencyKey}:outcome` : "");

    return appendOperationOutcome({
      intentId: intentEnvelope.factId,
      outcomeId: op.outcomeId,
      operationId,
      workspaceId,
      status: text(op.status, "succeeded"),
      idempotencyKey: outcomeIdempotencyKey,
      outcomeIdempotencyKey,
      result: op.result,
      hostEvidenceRefs: op.hostEvidenceRefs,
      causalityRefs: op.causalityRefs,
      proofOptions: op.proofOptions,
      stateMutations: op.stateMutations,
      extensions: outcomeExtensions,
      finalizeEnvelopeExtensions: op.finalizeEnvelopeExtensions
    });
  }

  async function recordOperations(operations: readonly PactiumRecord[]) {
    const envelopes: PactiumProofEnvelope[] = [];
    await withMutationTransaction(async () => {
      for (const op of operations) {
        envelopes.push(await recordSingleOperation(asObject(op)));
      }
    });
    return {
      protocol: PACTIUM_PROTOCOL,
      envelopes
    };
  }

  return Object.freeze({
    protocol: PACTIUM_PROTOCOL,
    schema: PACTIUM_SCHEMA_VERSION,
    packageVersion: PACTIUM_PACKAGE_VERSION,
    beginOperationIntent,
    appendOperationOutcome,
    recordOperationReceipt,
    async recordOperation(input: PactiumRecord = {}): Promise<PactiumProofEnvelope> {
      const batch = await recordOperations([input]);
      return batch.envelopes[0]!;
    },
    recordOperations,
    async lookupOpenIntent(intentId: string): Promise<PactiumRecord> {
      await storage.initialize();
      const found = await storage.getProtocolObject<PactiumRecord | null>(
        "core:intent",
        text(intentId),
        null
      );
      return found ?? { found: false, exists: false, intentId: text(intentId) };
    },
    async lookupOutcome(intentId: string): Promise<PactiumRecord> {
      await storage.initialize();
      const found = await storage.getProtocolObject<PactiumRecord | null>(
        "core:outcome",
        text(intentId),
        null
      );
      return found ?? { found: false, exists: false, intentId: text(intentId) };
    },
    async lookupReceipt(receiptId: string): Promise<PactiumRecord> {
      await storage.initialize();
      const found = await storage.getProtocolObject<PactiumRecord | null>(
        "core:receipt",
        text(receiptId),
        null
      );
      return found ?? { found: false, exists: false, receiptId: text(receiptId) };
    },
    async getWorkspaceProjection(workspaceId = "default"): Promise<PactiumRecord> {
      await storage.initialize();
      const normalized = text(workspaceId, "default");
      const stored = await storage.getProtocolObject<PactiumRecord | null>(
        "core:workspace",
        normalized,
        null
      );
      return (
        stored ?? {
          protocol: PACTIUM_PROTOCOL,
          schema: PACTIUM_SCHEMA_VERSION,
          workspaceId: normalized,
          stateRoot: "",
          count: 0,
          lastOperationId: "",
          lastLedgerEventId: "",
          lastLedgerIndex: -1,
          updatedAt: ""
        }
      );
    },
    async proveWorkspaceMembership(input: PactiumRecord = {}): Promise<PactiumRecord> {
      await storage.initialize();
      const workspaceId = text(input.workspaceId, "default");
      const key = text(input.key);
      if (key) {
        const ws = await storage.getProtocolObject<PactiumRecord | null>(
          "core:workspace",
          workspaceId,
          null
        );
        const stateRoot = text(ws?.stateRoot);
        if (!stateRoot) {
          return {
            protocol: PACTIUM_PROTOCOL,
            ok: true,
            exists: false,
            workspaceId,
            key
          };
        }
        const proof = await indexEngine.prove(stateRoot, key);
        return {
          protocol: PACTIUM_PROTOCOL,
          ok: true,
          exists: proof.proofType === PACTIUM_PROOF_TYPES.indexMembership,
          workspaceId,
          key,
          stateRoot,
          proof
        };
      }

      const ledgerEventId = text(input.ledgerEventId);
      if (ledgerEventId) {
        const pointer = await storage.getProtocolObject<{ index?: number } | null>(
          "core:ledger-event",
          ledgerEventId,
          null
        );
        const entry =
          pointer && Number.isSafeInteger(pointer.index)
            ? await ledger.readEntry(Number(pointer.index))
            : null;
        const leaf = isRecord(entry?.leaf) ? entry.leaf : null;
        if (!entry || !leaf || text(leaf.workspaceId) !== workspaceId) {
          return {
            protocol: PACTIUM_PROTOCOL,
            ok: false,
            exists: false,
            workspaceId,
            ledgerEventId
          };
        }
        const head = await ledger.head();
        const proof = await ledger.getInclusionProof(Number(entry.index), head.size);
        return {
          protocol: PACTIUM_PROTOCOL,
          ok: true,
          exists: true,
          workspaceId,
          ledgerEventId,
          ledgerIndex: Number(entry.index),
          head,
          proof
        };
      }

      return {
        protocol: PACTIUM_PROTOCOL,
        ok: false,
        exists: false,
        workspaceId
      };
    },
    async exportProofBundle(envelopeId: string, _options?: PactiumRecord): Promise<PactiumProofBundle> {
      await storage.initialize();
      const envelope = await readStoredEnvelope(envelopeId);
      if (!envelope) {
        throw new Error(`Proof envelope ${envelopeId} is missing.`);
      }
      return buildProofBundle({
        envelope,
        blocks: storage
      });
    },
    async verifyEnvelope(
      envelope: PactiumProofEnvelope,
      options: PactiumRecord = {}
    ): Promise<PactiumVerificationResult> {
      await storage.initialize();
      const supportedCritical = Array.isArray(options.supportedCriticalExtensions)
        ? stringArray(options.supportedCriticalExtensions)
        : envelope.criticalExtensions;
      return verifyProofEnvelope(envelope, {
        blocks: storage,
        supportedCriticalExtensions: supportedCritical,
        requireAllProofs: options.requireAllProofs !== false,
        trustPolicy:
          typeof options.trustPolicy === "string"
            ? options.trustPolicy
            : PACTIUM_TRUST_POLICIES.structural,
        ...(isRecord(options.verifierManifest) ? { verifierManifest: options.verifierManifest } : {}),
        ...(isRecord(options.trustedManifest) ? { trustedManifest: options.trustedManifest } : {})
      });
    },
    async createExtension(extension: PactiumRecord): Promise<PactiumRecord> {
      await storage.initialize();
      return materializeExtension(storage, extension);
    },
    storeEnvelope,
    async planRecovery(input: PactiumRecord = {}): Promise<PactiumRecord> {
      await storage.initialize();
      const workspaceId = text(input.workspaceId, "default");
      const openIntents: PactiumRecord[] = [];
      if (typeof storage.listProtocolObjects === "function") {
        const allIntents = await storage.listProtocolObjects("core:intent");
        for (const item of allIntents) {
          const rec = asObject(item.value);
          if (workspaceId && text(rec.workspaceId) !== workspaceId) continue;
          const outcome = await storage.getProtocolObject<PactiumRecord | null>(
            "core:outcome",
            text(rec.intentId),
            null
          );
          if (!outcome?.found) {
            openIntents.push(rec);
          }
        }
      }
      return {
        protocol: PACTIUM_PROTOCOL,
        ok: true,
        workspaceId,
        openIntentCount: openIntents.length,
        openIntents,
        tasks: openIntents.map((intent) => ({
          action: "reconcile-open-intent",
          intentId: text(intent.intentId),
          operationId: text(intent.operationId)
        }))
      };
    },
    async doctor(): Promise<PactiumRecord> {
      const head = await ledger.head();
      return {
        ok: true,
        protocol: PACTIUM_PROTOCOL,
        schema: PACTIUM_SCHEMA_VERSION,
        packageVersion: PACTIUM_PACKAGE_VERSION,
        ledgerSize: Number(head.size || 0),
        rootHash: text(head.rootHash),
        headId: text(head.headId)
      };
    },
    async readLedgerHead(): Promise<PactiumLedgerHead> {
      return ledger.head();
    },
    async readLedgerLeaf(index: number): Promise<PactiumRecord | null> {
      return ledger.readEntry(index);
    },
    async readProtocolObject<T = unknown>(scope: string, key: string, fallback?: unknown): Promise<T> {
      await storage.initialize();
      const rawScope = text(scope);
      const normalizedKey = text(key);
      if (!rawScope.startsWith("core:")) {
        const missingSentinel = { __pactiumMissing: true };
        const coreScoped = await storage.getProtocolObject<unknown>(
          `core:${rawScope}`,
          normalizedKey,
          missingSentinel
        );
        if (coreScoped !== missingSentinel) {
          return coreScoped as T;
        }
      }
      return storage.getProtocolObject<T>(rawScope, normalizedKey, fallback);
    },
    async resolveBlock(cid: string): Promise<PactiumStoredBlockRecord | null> {
      await storage.initialize();
      return storage.getBlock(cid);
    },
    withMutationTransaction,
    async close(): Promise<void> {
      // Owned storage lifecycle is managed by createMeshrixPactiumRuntime.
    }
  });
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
  let core: PactiumCore;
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
    const baseIndexEngine = createVerifiableIndexEngine({
      blocks: coreStorage,
      domain: "meshrix"
    });
    resolvedIndexEngine = indexEngine || {
      ...baseIndexEngine,
      verifyProof(proof: PactiumRecord, context?: Parameters<PactiumIndexEngine["verifyProof"]>[1]): boolean {
        const resolvedContext = {
          expectedDomain: text(context?.expectedDomain ?? context?.domain ?? proof?.domain),
          expectedRootHash: text(context?.expectedRootHash ?? context?.rootHash ?? proof?.rootHash),
          ...context
        };
        return baseIndexEngine.verifyProof(proof, resolvedContext);
      }
    };
    core = createMeshrixPactiumCore({
      storage: coreStorage,
      indexEngine: resolvedIndexEngine,
      ...(policy ? { policy } : {})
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
        if (ownsStorage) await resolvedStorage.close();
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
