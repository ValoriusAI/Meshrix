import type {
  PactiumBlockRecord,
  PactiumBlockStore,
  PactiumIndexEngine,
  PactiumLedgerHead,
  PactiumProofBundle,
  PactiumProofEnvelope,
  PactiumRecord,
  PactiumVerificationResult
} from "pactium";

export interface PactiumStoredBlockRecord extends PactiumBlockRecord {
  readonly codec: string;
  readonly kind: string;
  readonly payloadHash: string;
  readonly payloadBase64: string;
  readonly metadata: PactiumRecord;
  readonly existed: boolean;
}

export interface PactiumPutBlockOptions {
  readonly refs?: readonly string[] | undefined;
  readonly codec?: string | undefined;
  readonly kind?: string | undefined;
  readonly metadata?: PactiumRecord | undefined;
}

export interface PactiumStoragePort extends PactiumBlockStore {
  readonly dataDir: string;
  readonly inMemory: boolean;
  readonly storageBackend: string;
  readonly selectedStorageBackend: string;
  readonly atomicTransactions: boolean;
  initialize(): Promise<void>;
  close(): Promise<void>;
  clearCache?(): void;
  withWriteLock?<T>(task: () => Promise<T>, options?: PactiumRecord): Promise<T>;
  withTransaction?<T>(task: () => Promise<T>): Promise<T>;
  putBlock(value: unknown, options?: PactiumPutBlockOptions): Promise<PactiumStoredBlockRecord>;
  getBlock(cid: string): Promise<PactiumStoredBlockRecord | null>;
  hasBlock(cid: string): Promise<boolean>;
  putProtocolObject<T = unknown>(scope: string, key: string, value: T): Promise<T>;
  getProtocolObject<T = unknown>(scope: string, key: string, fallback?: unknown): Promise<T>;
  deleteProtocolObject?(scope: string, key: string): Promise<boolean>;
  listProtocolObjects?(scope: string): Promise<Array<{ key: string; value: unknown }>>;
}

export interface PactiumCore {
  readonly protocol: string;
  readonly schema: string;
  readonly packageVersion: string;
  beginOperationIntent(input: PactiumRecord): Promise<PactiumProofEnvelope>;
  appendOperationOutcome(input: PactiumRecord): Promise<PactiumProofEnvelope>;
  recordOperationReceipt(
    input: PactiumRecord
  ): Promise<Omit<PactiumProofEnvelope, "disposition"> & { receiptId?: string; disposition?: "recorded" | "replayed" | "unchanged" }>;
  recordOperation(input: PactiumRecord): Promise<PactiumProofEnvelope>;
  recordOperations(operations: readonly PactiumRecord[]): Promise<{
    readonly protocol: string;
    readonly envelopes: readonly PactiumProofEnvelope[];
  }>;
  lookupOpenIntent(intentId: string): Promise<PactiumRecord>;
  lookupOutcome(intentId: string): Promise<PactiumRecord>;
  lookupReceipt(receiptId: string): Promise<PactiumRecord>;
  getWorkspaceProjection(workspaceId?: string): Promise<PactiumRecord>;
  proveWorkspaceMembership(input?: PactiumRecord): Promise<PactiumRecord>;
  exportProofBundle(envelopeId: string, options?: PactiumRecord): Promise<PactiumProofBundle>;
  verifyEnvelope(envelope: PactiumProofEnvelope, options?: PactiumRecord): Promise<PactiumVerificationResult>;
  createExtension(extension: PactiumRecord): Promise<PactiumRecord>;
  storeEnvelope(envelope: PactiumProofEnvelope): Promise<void>;
  planRecovery(input?: PactiumRecord): Promise<PactiumRecord>;
  doctor(): Promise<PactiumRecord>;
  readLedgerHead(): Promise<PactiumLedgerHead>;
  readLedgerLeaf(index: number): Promise<PactiumRecord | null>;
  readProtocolObject<T = unknown>(scope: string, key: string, fallback?: unknown): Promise<T>;
  resolveBlock(cid: string): Promise<PactiumStoredBlockRecord | null>;
  withMutationTransaction<T>(task: () => Promise<T>): Promise<T>;
  close?(): Promise<void>;
}

export type CheckpointNodeStatus = "pending" | "running" | "paused" | "completed" | "failed" | "skipped";
export type CheckpointTreeStatus = "running" | "completed" | "failed" | "paused" | "cancelled";

export interface MeshrixPactiumRuntime {
  readonly protocol: string;
  readonly schema: string;
  readonly packageVersion: string;
  readonly dataDir: string;
  readonly core: PactiumCore;
  readonly storage: PactiumStoragePort;
  readonly indexEngine: PactiumIndexEngine;
  close?(): Promise<void>;
}

export interface CheckpointNode {
  nodeId: string;
  parentId: string;
  label: string;
  status: CheckpointNodeStatus;
  cursor: PactiumRecord;
  totals: PactiumRecord;
  metadata: PactiumRecord;
  createdAt: string;
  updatedAt: string;
  startedAt: string;
  completedAt: string;
  error: string;
  idempotencyKey?: string;
}

export interface CheckpointEventProof {
  envelopeId: string;
  outcomeId: string;
  ledgerEventId: string;
  ledgerIndex: number;
}

export interface CheckpointEvent {
  eventId: string;
  at: string;
  type: string;
  nodeId: string;
  message: string;
  data: PactiumRecord;
  pactium: CheckpointEventProof | null;
}

export interface CheckpointTree {
  protocol: string;
  schema: string;
  pactiumPackageVersion: string;
  provider: string;
  treeType: "meshrix.checkpoint-tree";
  protocolVersion: string;
  treeId: string;
  kind: string;
  ownerId: string;
  status: CheckpointTreeStatus;
  inputHash: string;
  resumePolicy: PactiumRecord;
  createdAt: string;
  updatedAt: string;
  startedAt: string;
  completedAt: string;
  failedAt: string;
  attempt: number;
  rootNodeId: string;
  metadata: PactiumRecord;
  nodes: Record<string, CheckpointNode>;
  events: CheckpointEvent[];
}

export interface CheckpointProjectionInput extends PactiumRecord {
  userDataPath?: string;
  dataDir?: string;
  pactiumRuntime?: MeshrixPactiumRuntime | null;
  runtime?: MeshrixPactiumRuntime | null;
  treeId?: string;
  kind?: string;
  ownerId?: string;
  inputHash?: string;
  rootNodeId?: string;
  rootLabel?: string;
  rootMetadata?: PactiumRecord;
  resumePolicy?: PactiumRecord | null;
  metadata?: PactiumRecord;
  message?: string;
  nodeId?: string;
  parentId?: string;
  label?: string;
  status?: string;
  cursor?: PactiumRecord;
  totals?: PactiumRecord;
  error?: string;
  idempotencyKey?: string;
  eventType?: string;
  reason?: string;
  mode?: string;
  actor?: string;
  fromTreeId?: string;
  toTreeId?: string;
  fromNodeId?: string;
  toNodeId?: string;
  limit?: number;
}

export interface NormalizedCheckpointProjectionInput extends CheckpointProjectionInput {
  userDataPath: string;
  dataDir: string;
  pactiumRuntime: MeshrixPactiumRuntime;
  treeId: string;
  kind: string;
  ownerId: string;
  inputHash: string;
  rootNodeId: string;
  rootLabel: string;
  message: string;
  nodeId: string;
  parentId: string;
  label: string;
  status: string;
  error: string;
  idempotencyKey: string;
  eventType: string;
  reason: string;
  mode: string;
  actor: string;
  fromTreeId: string;
  toTreeId: string;
  fromNodeId: string;
  toNodeId: string;
}

export interface CodedError extends Error {
  code: string;
}

export function isRecord(value: unknown): value is PactiumRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function recordArray(value: unknown): PactiumRecord[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

export function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
