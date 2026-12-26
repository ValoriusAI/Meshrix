/**
 * Parameterized Pactium (`pactium.v1`) proof profiles for Meshrix.js governed
 * plans, workflows, and multi-party collaboration.
 *
 * Exposes:
 * - `createGovernedPlanProofProfile` (`structured_fact` + `hash_dag` + multi-role or t-of-n threshold quorum)
 * - `createWorkflowExecutionProofProfile` (`structured_fact` + `hash_dag` + role/threshold approval gates)
 * - `createConfidentialPlanCheckpointProfile` (`blind_commitment` + `hash_dag` + t-of-n threshold quorum + epoch blind write tokens)
 * - `createMeshrixPactiumStoragePort` (thin selector over `pactium/storage/{d1,do-sqlite,node-sqlite,memory}`)
 * - `createGovernedCollaborationProofEngine` (verifies & commits state transitions, Hash-DAG merges, quorum receipts, and snapshots)
 */

import {
  ENVELOPE_DOMAINS,
  PACTIUM_PROTOCOL,
  PACTIUM_SCHEMA_VERSION,
  cidForBytes,
  computeDagMergeStateRoot,
  createBlindCommit,
  createBlindCommitmentPolicy,
  createPactium,
  createSignedReceipt,
  createSnapshotProof,
  createStructuredFactPolicy,
  deriveEpochAuthKey,
  deriveEpochBlindToken,
  protocolHash,
  signEnvelope,
  validateProofPolicyConfig,
  verifyDagConsistency,
  verifyEpochBlindToken,
  verifyQuorumEnvelope,
  verifySignedReceipt,
  verifySnapshotProof,
  type BlindCommit,
  type BlindCommitmentPolicyConfig,
  type BlindWriteToken,
  type D1DatabaseLike,
  type DagConsistencyResult,
  type DurableObjectSqlStorageLike,
  type DurableObjectStorageLike,
  type EligibleSigner,
  type PactiumCanonicalValue,
  type PactiumCore,
  type PactiumStoragePort,
  type PactiumVerificationFailure,
  type ProofPolicyConfig,
  type QuorumPolicyConfig,
  type QuorumVerificationResult,
  type SignedEnvelope,
  type SignedReceipt,
  type SignerCredential,
  type SnapshotDeltaEntry,
  type SnapshotPolicyConfig,
  type SnapshotProof,
  type TopologyMode
} from "pactium";
import { createD1StoragePort, type D1StorageOptions } from "pactium/storage/d1";
import {
  createDurableObjectSqliteStoragePort,
  type DurableObjectSqliteStorageOptions
} from "pactium/storage/do-sqlite";
import { createMemoryStoragePort } from "pactium/storage/memory";
import {
  createNodeSqliteStoragePort,
  type NodeSqliteStorageOptions
} from "pactium/storage/node-sqlite";

export const MESHRIX_PLAN_TRANSITION_DOMAIN = "meshrix.plan.transition.v1" as const;
export const MESHRIX_WORKFLOW_STEP_DOMAIN = "meshrix.workflow.step.v1" as const;
export const MESHRIX_COLLABORATION_RECEIPT_DOMAIN = "meshrix.collaboration.receipt.v1" as const;
const MESHRIX_PLAN_HEAD_SCOPE = "meshrix:plan-head" as const;

interface DurablePlanHeadRecord {
  readonly planId: string;
  readonly seq: number;
  readonly stateRoot: string;
  readonly transitionHash: string;
}

function planHeadStorageKey(planId: string): string {
  return `plans/${planId}/head`;
}

function parseDurablePlanHead(raw: unknown): DurablePlanHeadRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const planId = typeof rec.planId === "string" ? rec.planId.trim() : "";
  const stateRoot = typeof rec.stateRoot === "string" ? rec.stateRoot : "";
  const transitionHash = typeof rec.transitionHash === "string" ? rec.transitionHash : "";
  const seq = Number(rec.seq);
  if (!planId || !stateRoot || !Number.isSafeInteger(seq) || seq < 1) return null;
  return { planId, seq, stateRoot, transitionHash };
}

export type MeshrixPactiumStorageBackendConfig =
  | { readonly kind: "memory"; readonly dataDir?: string }
  | ({ readonly kind: "node-sqlite" } & NodeSqliteStorageOptions)
  | ({
      readonly kind: "do-sqlite";
      readonly storage: DurableObjectSqlStorageLike | DurableObjectStorageLike;
    } & DurableObjectSqliteStorageOptions)
  | ({
      readonly kind: "d1";
      readonly db: D1DatabaseLike;
    } & D1StorageOptions);

export interface GovernedPlanProofProfileOptions {
  readonly policyId?: string;
  readonly topologyMode?: TopologyMode;
  readonly quorumPolicy: QuorumPolicyConfig;
  readonly snapshotPolicy?: Partial<SnapshotPolicyConfig>;
}

export interface ConfidentialPlanCheckpointProfileOptions {
  readonly policyId?: string;
  readonly topologyMode?: TopologyMode;
  readonly quorumPolicy: QuorumPolicyConfig;
  readonly blindCommitment?: Partial<BlindCommitmentPolicyConfig>;
  readonly snapshotPolicy?: Partial<SnapshotPolicyConfig>;
}

export interface PlanStateTransitionCore {
  readonly kind: "meshrix.plan.transition";
  readonly planId: string;
  readonly epoch: number;
  readonly seq: number;
  readonly prevStateRoot: string;
  readonly nextStateRoot: string;
  readonly parentHashes: readonly string[];
  readonly action: string;
  readonly summaryDigest: string;
  readonly issuedAt: string;
}

export interface GovernedPlanTransitionCommitResult {
  readonly ok: boolean;
  readonly code?: string;
  readonly reason?: string;
  readonly quorum?: Extract<QuorumVerificationResult, { readonly ok: true }>;
  readonly envelopeId?: string;
  readonly ledgerEventId?: string;
  readonly stateRoot?: string;
}

export interface ConfidentialCheckpointAppendResult {
  readonly ok: boolean;
  readonly commit: BlindCommit;
  readonly heads: readonly string[];
  readonly failures: readonly PactiumVerificationFailure[];
}

/**
 * Selects and constructs one of Pactium's official runtime-specific `StoragePort`
 * adapters (`d1`, `do-sqlite`, `node-sqlite`, or `memory`).
 */
export function createMeshrixPactiumStoragePort(
  config: MeshrixPactiumStorageBackendConfig
): PactiumStoragePort {
  switch (config.kind) {
    case "memory":
      return createMemoryStoragePort({ dataDir: config.dataDir });
    case "node-sqlite":
      return createNodeSqliteStoragePort({
        databasePath: config.databasePath,
        dataDir: config.dataDir,
        inMemory: config.inMemory,
        busyTimeoutMs: config.busyTimeoutMs,
        tablePrefix: config.tablePrefix
      });
    case "do-sqlite":
      return createDurableObjectSqliteStoragePort(config.storage, {
        tablePrefix: config.tablePrefix,
        dataDir: config.dataDir
      });
    case "d1":
      return createD1StoragePort(config.db, {
        tablePrefix: config.tablePrefix,
        dataDir: config.dataDir
      });
    default:
      throw new TypeError(`Unsupported Meshrix Pactium storage backend: ${String((config as { kind?: unknown })?.kind)}`);
  }
}

/**
 * Builds a parameterized Pactium `ProofPolicyConfig` for Meshrix.js governed
 * plans (`structured_fact` + `hash_dag` + multi-role or t-of-n threshold quorum).
 */
export function createGovernedPlanProofProfile(
  options: GovernedPlanProofProfileOptions
): ProofPolicyConfig {
  return createStructuredFactPolicy({
    policyId: options.policyId ?? "meshrix.policy.governed-plan.v1",
    topologyMode: options.topologyMode ?? "hash_dag",
    quorumPolicy: options.quorumPolicy,
    snapshotPolicy: {
      enabled: true,
      maxDeltasBeforeCompaction: 256,
      requireConsistencyProof: true,
      requireQuorumSignature: true,
      pruneIntermediateDeltas: false,
      ...(options.snapshotPolicy ?? {})
    }
  });
}

/**
 * Builds a parameterized Pactium `ProofPolicyConfig` for Meshrix.js multi-step
 * governed workflow executions (`structured_fact` + `hash_dag` + approval quorum).
 */
export function createWorkflowExecutionProofProfile(
  options: GovernedPlanProofProfileOptions
): ProofPolicyConfig {
  return createStructuredFactPolicy({
    policyId: options.policyId ?? "meshrix.policy.workflow-execution.v1",
    topologyMode: options.topologyMode ?? "hash_dag",
    quorumPolicy: options.quorumPolicy,
    snapshotPolicy: {
      enabled: true,
      maxDeltasBeforeCompaction: 512,
      requireConsistencyProof: true,
      requireQuorumSignature: options.quorumPolicy.minSigners > 1 || (options.quorumPolicy.requiredRoles?.length ?? 0) > 0,
      pruneIntermediateDeltas: false,
      ...(options.snapshotPolicy ?? {})
    }
  });
}

/**
 * Builds a parameterized Pactium `ProofPolicyConfig` for confidential cross-party
 * plan checkpoints (`blind_commitment` + `hash_dag` + t-of-n / multi-role quorum +
 * epoch-derived blind write tokens, keeping plaintext off the gateway/relay).
 */
export function createConfidentialPlanCheckpointProfile(
  options: ConfidentialPlanCheckpointProfileOptions
): ProofPolicyConfig {
  return createBlindCommitmentPolicy({
    policyId: options.policyId ?? "meshrix.policy.confidential-plan-checkpoint.v1",
    topologyMode: options.topologyMode ?? "hash_dag",
    quorumPolicy: options.quorumPolicy,
    blindCommitment: {
      maxPayloadBytes: 1_048_576,
      minPayloadBytes: 1,
      requireEpochBlindToken: true,
      requireQuorumOnEpochAdvance: true,
      ...(options.blindCommitment ?? {})
    },
    snapshotPolicy: {
      enabled: true,
      maxDeltasBeforeCompaction: 256,
      requireConsistencyProof: true,
      requireQuorumSignature: true,
      pruneIntermediateDeltas: true,
      ...(options.snapshotPolicy ?? {})
    }
  });
}

export interface GovernedCollaborationProofEngineOptions {
  readonly policy: ProofPolicyConfig;
  readonly storage: PactiumStoragePort | MeshrixPactiumStorageBackendConfig;
  readonly domain?: string;
}

function isStoragePort(value: unknown): value is PactiumStoragePort {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as PactiumStoragePort).putBlock === "function" &&
    typeof (value as PactiumStoragePort).putProtocolObject === "function"
  );
}

/**
 * High-level Meshrix.js collaboration proof engine wrapping a parameterized
 * `PactiumCore` instance. Supports both `structured_fact` governed plan/workflow
 * transitions and `blind_commitment` confidential cross-party checkpoints,
 * deterministically rejecting tampered or out-of-quorum state transitions.
 */
export function createGovernedCollaborationProofEngine(
  options: GovernedCollaborationProofEngineOptions
) {
  const policy = validateProofPolicyConfig(options.policy);
  const ownsStorage = !isStoragePort(options.storage);
  const storage = isStoragePort(options.storage)
    ? options.storage
    : createMeshrixPactiumStoragePort(options.storage);
  const domain = options.domain ?? MESHRIX_PLAN_TRANSITION_DOMAIN;
  const core: PactiumCore = createPactium({ storage, policy });

  const latestStateRootByPlan = new Map<string, string>();
  const latestSeqByPlan = new Map<string, number>();
  let planCommitTail: Promise<void> = Promise.resolve();

  async function runSerializedPlanCommit<T>(task: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prev = planCommitTail;
    planCommitTail = prev.then(() => next);
    await prev;
    try {
      return await task();
    } finally {
      release();
    }
  }

  async function readDurablePlanHead(planId: string): Promise<DurablePlanHeadRecord | null> {
    const raw = await storage.getProtocolObject(
      MESHRIX_PLAN_HEAD_SCOPE,
      planHeadStorageKey(planId),
      null
    );
    const parsed = parseDurablePlanHead(raw);
    if (parsed) {
      latestStateRootByPlan.set(planId, parsed.stateRoot);
      latestSeqByPlan.set(planId, parsed.seq);
    }
    return parsed;
  }

  return Object.freeze({
    protocol: PACTIUM_PROTOCOL,
    schema: PACTIUM_SCHEMA_VERSION,
    policy,
    storage,
    core,

    /** Hydrates the authoritative durable plan head (`plans/${planId}/head`) from storage. */
    async getPlanHead(planId: string): Promise<DurablePlanHeadRecord | null> {
      const normalized = typeof planId === "string" ? planId.trim() : "";
      if (!normalized) return null;
      await storage.initialize();
      return readDurablePlanHead(normalized);
    },

    /** Signs a governed plan state transition with 1..4 ML-DSA-87 signers. */
    signPlanTransition(input: {
      readonly transition: PlanStateTransitionCore;
      readonly signers: readonly SignerCredential[];
      readonly deterministic?: boolean;
    }): SignedEnvelope<PlanStateTransitionCore> {
      return signEnvelope({
        domain,
        core: input.transition,
        signers: input.signers,
        deterministic: input.deterministic
      });
    },

    /**
     * Verifies ML-DSA-87 quorum signatures, sequence monotonicity, and prior
     * state-root linkage before recording a `structured_fact` plan transition.
     * Hydrates and CAS-validates `plans/${planId}/head` atomically inside
     * `storage.withWriteLock` so restarts and concurrent commits strictly
     * enforce one monotonic, fork-free authoritative plan ledger.
     */
    async verifyAndCommitPlanTransition(input: {
      readonly envelope: SignedEnvelope<PlanStateTransitionCore>;
      readonly workspaceId?: string;
      readonly at?: string;
    }): Promise<GovernedPlanTransitionCommitResult> {
      if (policy.payloadMode !== "structured_fact") {
        return {
          ok: false,
          code: "policy_payload_mode_mismatch",
          reason: "verifyAndCommitPlanTransition requires payloadMode='structured_fact'."
        };
      }
      const quorum = verifyQuorumEnvelope(input.envelope, policy.quorumPolicy, {
        domain,
        at: input.at
      });
      if (!quorum.ok) {
        return { ok: false, code: quorum.code, reason: quorum.reason };
      }

      const planId = typeof quorum.core.planId === "string" ? quorum.core.planId.trim() : "";
      const prevStateRoot = typeof quorum.core.prevStateRoot === "string" ? quorum.core.prevStateRoot : "";
      const nextStateRoot = typeof quorum.core.nextStateRoot === "string" ? quorum.core.nextStateRoot : "";
      const seq = Number(quorum.core.seq);
      if (!planId || !prevStateRoot || !nextStateRoot || !Number.isSafeInteger(seq) || seq < 1) {
        return {
          ok: false,
          code: "plan_transition_malformed",
          reason: "Plan transition must specify planId, positive integer seq, prevStateRoot, and nextStateRoot."
        };
      }

      return runSerializedPlanCommit(async () =>
        core.withMutationTransaction(async () => {
          const durableHead = await readDurablePlanHead(planId);
          const expectedPrevRoot = durableHead?.stateRoot;
          const previousSeq = durableHead?.seq ?? 0;

          if (expectedPrevRoot !== undefined && prevStateRoot !== expectedPrevRoot) {
            return {
              ok: false,
              code: "plan_state_root_mismatch",
              reason: `Transition prevStateRoot does not match current authoritative stateRoot for plan ${planId}.`
            };
          }
          if (seq <= previousSeq) {
            return {
              ok: false,
              code: "plan_seq_regression",
              reason: `Transition seq (${seq}) must strictly advance past previous seq (${previousSeq}).`
            };
          }

          const headKey = planHeadStorageKey(planId);
          const nextHead: DurablePlanHeadRecord = {
            planId,
            seq,
            stateRoot: nextStateRoot,
            transitionHash: protocolHash("state.commit", quorum.core)
          };

          const recorded = await core.recordOperation({
            operationId: `meshrix.plan.${String(quorum.core.action || "transition")}`,
            workspaceId: input.workspaceId ?? `plan:${planId}`,
            input: {
              planId,
              epoch: Number(quorum.core.epoch ?? 0),
              seq,
              prevStateRoot,
              parentHashes: Array.isArray(quorum.core.parentHashes) ? quorum.core.parentHashes : [],
              summaryDigest: String(quorum.core.summaryDigest || "")
            },
            result: {
              nextStateRoot,
              quorumMode: quorum.mode,
              satisfiedRoles: [...quorum.satisfiedRoles],
              signerKeyIds: quorum.satisfiedSigners.map((s) => s.keyId)
            },
            stateMutations: [
              {
                action: "put",
                key: headKey,
                value: nextHead
              }
            ]
          });

          await storage.putProtocolObject(MESHRIX_PLAN_HEAD_SCOPE, headKey, nextHead);
          latestStateRootByPlan.set(planId, nextStateRoot);
          latestSeqByPlan.set(planId, seq);

          return Object.freeze({
            ok: true,
            quorum,
            envelopeId: recorded.envelopeId,
            ledgerEventId: String(recorded.factRef?.ledgerEventId || ""),
            stateRoot: nextStateRoot
          });
        })
      );
    },

    /**
     * Appends a confidential `blind_commitment` plan checkpoint to the Hash-DAG.
     * Validates opaque `payloadCid`, byte bounds, parent linkage, epoch blind
     * write token, and quorum signatures without ever seeing plaintext.
     */
    async appendConfidentialCheckpoint(input: {
      readonly commit: BlindCommit;
      readonly epochAuthKey?: Uint8Array;
    }): Promise<ConfidentialCheckpointAppendResult> {
      const res = await core.appendBlindCommit(input);
      return Object.freeze({
        ok: res.ok,
        commit: res.commit,
        heads: res.heads,
        failures: res.failures
      });
    },

    /** Verifies Hash-DAG causal consistency and detects split-view equivocation forks. */
    async verifyConfidentialDag(input: {
      readonly ledgerId: string;
      readonly trustedHeadHashes?: readonly string[];
      readonly expectedEpochRoots?: Readonly<Record<string, string>>;
    }): Promise<DagConsistencyResult> {
      return core.verifyDagConsistency(input);
    },

    /** Verifies and commits a quorum-signed `SnapshotProof` compaction checkpoint. */
    async commitCheckpointSnapshot(input: {
      readonly proof: SnapshotProof;
      readonly deltas?: readonly SnapshotDeltaEntry[];
      readonly expectedPrevStateRoot?: string;
      readonly now?: string;
    }) {
      return core.commitSnapshot(input);
    },

    /** Signs a multi-party collaboration receipt under `MESHRIX_COLLABORATION_RECEIPT_DOMAIN`. */
    signCollaborationReceipt(input: {
      readonly kind: string;
      readonly receiptId: string;
      readonly issuedAt: string;
      readonly expiresAt?: string;
      readonly subject: PactiumCanonicalValue;
      readonly claims: Readonly<Record<string, PactiumCanonicalValue>>;
      readonly signers: readonly SignerCredential[];
      readonly deterministic?: boolean;
    }): SignedReceipt {
      return createSignedReceipt({
        ...input,
        domain: MESHRIX_COLLABORATION_RECEIPT_DOMAIN
      });
    },

    /** Verifies a collaboration receipt against the active `quorumPolicy`. */
    verifyCollaborationReceipt(
      receipt: unknown,
      verifyOptions: { readonly expectedKind?: string; readonly now?: string } = {}
    ): QuorumVerificationResult {
      return verifySignedReceipt(receipt, policy.quorumPolicy, {
        domain: MESHRIX_COLLABORATION_RECEIPT_DOMAIN,
        expectedKind: verifyOptions.expectedKind,
        now: verifyOptions.now
      });
    },

    async close(): Promise<void> {
      await core.close();
      if (ownsStorage) {
        await storage.close();
      }
    }
  });
}

export {
  ENVELOPE_DOMAINS,
  cidForBytes,
  computeDagMergeStateRoot,
  createBlindCommit,
  createSnapshotProof,
  deriveEpochAuthKey,
  deriveEpochBlindToken,
  protocolHash,
  verifyDagConsistency,
  verifyEpochBlindToken,
  verifySnapshotProof,
  type BlindCommit,
  type BlindWriteToken,
  type DagConsistencyResult,
  type EligibleSigner,
  type ProofPolicyConfig,
  type QuorumPolicyConfig,
  type QuorumVerificationResult,
  type SignedEnvelope,
  type SignedReceipt,
  type SignerCredential,
  type SnapshotDeltaEntry,
  type SnapshotProof
};
