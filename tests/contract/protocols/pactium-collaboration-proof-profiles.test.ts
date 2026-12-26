import crypto from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  PACTIUM_SIGNATURE_ALGORITHM,
  encodeStandardBase64,
  generateMlDsa87KeyPair,
  jcsCanonicalize,
  parseStrictEnvelopeJson,
  signEnvelope,
  verifyQuorumEnvelope,
  verifySignedReceipt,
  type EligibleSigner,
  type SignerCredential
} from "@meshrix/contracts/crypto";
import {
  cidForBytes,
  computeDagMergeStateRoot,
  createBlindCommit,
  createConfidentialPlanCheckpointProfile,
  createGovernedCollaborationProofEngine,
  createGovernedPlanProofProfile,
  createMeshrixPactiumStoragePort,
  createWorkflowExecutionProofProfile,
  deriveEpochAuthKey,
  deriveEpochBlindToken,
  protocolHash,
  type PlanStateTransitionCore
} from "@meshrix/foundation/proof/proof-substrate/collaboration-proof-profiles";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const pactiumVectorsDir = path.resolve(repoRoot, "../Pactium/vectors/v1");

function makeTestSigner(
  seedLabel: string,
  keyId: string,
  roles: readonly string[] = []
): { credential: SignerCredential; eligible: EligibleSigner } {
  const seed = new Uint8Array(crypto.createHash("sha256").update(seedLabel, "utf8").digest());
  const kp = generateMlDsa87KeyPair(seed);
  return {
    credential: { keyId, publicKey: kp.publicKey, secretKey: kp.secretKey },
    eligible: {
      keyId,
      alg: PACTIUM_SIGNATURE_ALGORITHM,
      pubkey: encodeStandardBase64(kp.publicKey),
      roles
    }
  };
}

function createInMemoryDoSqlTarget() {
  const db = new DatabaseSync(":memory:");
  return {
    sql: {
      exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]) {
        const stmt = db.prepare(query);
        const upper = query.trim().toUpperCase();
        if (upper.startsWith("SELECT") || upper.startsWith("PRAGMA")) {
          const rows = stmt.all(...(bindings as never[])) as T[];
          return {
            toArray: () => rows,
            [Symbol.iterator]: () => rows[Symbol.iterator]()
          };
        }
        stmt.run(...(bindings as never[]));
        const empty: T[] = [];
        return {
          toArray: () => empty,
          [Symbol.iterator]: () => empty[Symbol.iterator]()
        };
      }
    },
    transactionSync<T>(closure: () => T): T {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = closure();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    close() {
      db.close();
    }
  };
}

function createInMemoryD1Mock() {
  const db = new DatabaseSync(":memory:");
  const makeStmt = (query: string, bound: unknown[] = []) => ({
    bind(...values: unknown[]) {
      return makeStmt(query, values);
    },
    async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
      const row = db.prepare(query).get(...(bound as never[])) as Record<string, unknown> | undefined;
      if (!row) return null;
      return (colName ? row[colName] : row) as T;
    },
    async all<T = Record<string, unknown>>() {
      const results = db.prepare(query).all(...(bound as never[])) as T[];
      return { results };
    },
    async run() {
      db.prepare(query).run(...(bound as never[]));
      return { success: true, meta: {} };
    }
  });
  return {
    prepare(query: string) {
      return makeStmt(query);
    },
    async batch<T = unknown>(statements: readonly ReturnType<typeof makeStmt>[]): Promise<readonly T[]> {
      db.exec("BEGIN IMMEDIATE");
      try {
        const out: T[] = [];
        for (const stmt of statements) {
          out.push((await stmt.run()) as unknown as T);
        }
        db.exec("COMMIT");
        return out;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    close() {
      db.close();
    }
  };
}

describe("parameterized Pactium 1.0.0 collaboration proof profiles for Meshrix.js", () => {
  it("verifies cross-language Pactium v1 golden test vectors when sibling Pactium vectors are present", () => {
    if (!existsSync(pactiumVectorsDir)) return;

    const jcsFixture = JSON.parse(readFileSync(path.join(pactiumVectorsDir, "canonical-jcs.json"), "utf8"));
    for (const c of jcsFixture.cases) {
      const value = c.rawJson !== undefined ? parseStrictEnvelopeJson(c.rawJson) : c.input;
      expect(jcsCanonicalize(value), c.name).toBe(c.expectedCanonical);
    }
    for (const bad of jcsFixture.invalidRawJsonCases ?? []) {
      expect(() => parseStrictEnvelopeJson(bad.rawJson), bad.name).toThrow();
    }

    const envFixture = JSON.parse(readFileSync(path.join(pactiumVectorsDir, "signed-envelope.json"), "utf8"));
    const eligibleSigners: EligibleSigner[] = envFixture.signers.map((s: any) => ({
      keyId: s.keyId,
      alg: PACTIUM_SIGNATURE_ALGORITHM,
      pubkey: s.pubkeyBase64,
      roles: s.roles,
      validFrom: s.validFrom,
      validTo: s.validTo
    }));

    const singleRes = verifyQuorumEnvelope(
      envFixture.singleEnvelope.envelope,
      { mode: "single", minSigners: 1, eligibleSigners },
      { domain: envFixture.singleEnvelope.domain }
    );
    expect(singleRes.ok).toBe(true);

    const rolesRes = verifyQuorumEnvelope(
      envFixture.quorumEnvelope.envelope,
      { ...envFixture.quorumEnvelope.rolesPolicy, eligibleSigners },
      { domain: envFixture.quorumEnvelope.domain }
    );
    expect(rolesRes.ok).toBe(true);

    const thresholdRes = verifyQuorumEnvelope(
      envFixture.quorumEnvelope.envelope,
      { ...envFixture.quorumEnvelope.thresholdPolicy, eligibleSigners },
      { domain: envFixture.quorumEnvelope.domain }
    );
    expect(thresholdRes.ok).toBe(true);

    // Negative check: single sig against 2-of-3 threshold must fail
    const singleAgainstThreshold = verifyQuorumEnvelope(
      envFixture.singleEnvelope.envelope,
      { mode: "threshold", minSigners: 2, eligibleSigners },
      { domain: envFixture.singleEnvelope.domain }
    );
    expect(singleAgainstThreshold.ok).toBe(false);

    // SignedReceipt valid & expired checks
    const validReceiptRes = verifySignedReceipt(
      envFixture.signedReceipt.receipt,
      { mode: "threshold", minSigners: 2, eligibleSigners },
      { domain: envFixture.signedReceipt.domain, now: envFixture.signedReceipt.verifyNow }
    );
    expect(validReceiptRes.ok).toBe(true);

    const expiredReceiptRes = verifySignedReceipt(
      envFixture.signedReceipt.receipt,
      { mode: "threshold", minSigners: 2, eligibleSigners },
      { domain: envFixture.signedReceipt.domain, now: envFixture.signedReceipt.expiredNow }
    );
    expect(expiredReceiptRes.ok).toBe(false);
  });

  it("enforces multi-role and 2-of-3 threshold quorum on governed plan transitions and rejects tampered or out-of-quorum state transitions", async () => {
    const planner = makeTestSigner("meshrix:plan:planner-1", "k_planner_01", ["planner"]);
    const reviewer = makeTestSigner("meshrix:plan:reviewer-1", "k_reviewer_01", ["reviewer"]);
    const operator = makeTestSigner("meshrix:plan:operator-1", "k_operator_01", ["operator"]);
    const rogue = makeTestSigner("meshrix:plan:rogue-1", "k_rogue_99", ["planner", "reviewer"]);

    // 1. Multi-role quorum profile ("planner" AND "reviewer" required)
    const rolePolicy = createGovernedPlanProofProfile({
      policyId: "meshrix.plan.multi-role.v1",
      topologyMode: "hash_dag",
      quorumPolicy: {
        mode: "roles",
        minSigners: 2,
        requiredRoles: ["planner", "reviewer"],
        eligibleSigners: [planner.eligible, reviewer.eligible, operator.eligible]
      }
    });

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "meshrix-pactium-plan-"));
    const engine = createGovernedCollaborationProofEngine({
      policy: rolePolicy,
      storage: { kind: "node-sqlite", dataDir: tmpDir }
    });

    try {
      const root0 = protocolHash("state.commit", { planId: "plan-alpha", seq: 0 });
      const root1 = protocolHash("state.commit", { planId: "plan-alpha", seq: 1, step: "design" });
      const root2 = protocolHash("state.commit", { planId: "plan-alpha", seq: 2, step: "execute" });

      const transition1: PlanStateTransitionCore = {
        kind: "meshrix.plan.transition",
        planId: "plan-alpha",
        epoch: 1,
        seq: 1,
        prevStateRoot: root0,
        nextStateRoot: root1,
        parentHashes: [],
        action: "approve_phase",
        summaryDigest: protocolHash("operation.receipt.change", { phase: 1 }),
        issuedAt: "2026-12-26T00:00:00.000Z"
      };

      // Missing reviewer role (only planner + operator) -> REJECTED!
      const missingRoleEnv = engine.signPlanTransition({
        transition: transition1,
        signers: [planner.credential, operator.credential]
      });
      const missingRoleRes = await engine.verifyAndCommitPlanTransition({ envelope: missingRoleEnv });
      expect(missingRoleRes.ok).toBe(false);
      expect(missingRoleRes.code).toBe("quorum_required_role_missing");

      // Unpinned rogue signer -> REJECTED!
      const rogueEnv = engine.signPlanTransition({
        transition: transition1,
        signers: [planner.credential, rogue.credential]
      });
      const rogueRes = await engine.verifyAndCommitPlanTransition({ envelope: rogueEnv });
      expect(rogueRes.ok).toBe(false);
      expect(rogueRes.code).toBe("signer_unpinned");

      // Valid planner + reviewer quorum -> ACCEPTED!
      const validEnv1 = engine.signPlanTransition({
        transition: transition1,
        signers: [planner.credential, reviewer.credential]
      });
      const commit1 = await engine.verifyAndCommitPlanTransition({ envelope: validEnv1 });
      expect(commit1.ok).toBe(true);
      expect(commit1.stateRoot).toBe(root1);
      expect(commit1.quorum?.satisfiedRoles).toEqual(["planner", "reviewer"]);

      // Tampered payload field after signing -> REJECTED!
      const tamperedEnv = {
        ...validEnv1,
        nextStateRoot: protocolHash("state.commit", { planId: "plan-alpha", seq: 1, step: "tampered" })
      };
      const tamperedRes = await engine.verifyAndCommitPlanTransition({ envelope: tamperedEnv });
      expect(tamperedRes.ok).toBe(false);
      expect(tamperedRes.code).toBe("signature_invalid");

      // Forked / stale prevStateRoot on seq 2 -> REJECTED!
      const forkedEnv2 = engine.signPlanTransition({
        transition: {
          ...transition1,
          seq: 2,
          prevStateRoot: root0, // stale! must be root1
          nextStateRoot: root2
        },
        signers: [planner.credential, reviewer.credential]
      });
      const forkedRes = await engine.verifyAndCommitPlanTransition({ envelope: forkedEnv2 });
      expect(forkedRes.ok).toBe(false);
      expect(forkedRes.code).toBe("plan_state_root_mismatch");

      // Valid seq 2 chained to root1 -> ACCEPTED!
      const validEnv2 = engine.signPlanTransition({
        transition: {
          ...transition1,
          seq: 2,
          prevStateRoot: root1,
          nextStateRoot: root2
        },
        signers: [planner.credential, reviewer.credential]
      });
      const commit2 = await engine.verifyAndCommitPlanTransition({ envelope: validEnv2 });
      expect(commit2.ok).toBe(true);
      expect(commit2.stateRoot).toBe(root2);

      // Multi-party collaboration receipt verification
      const receipt = engine.signCollaborationReceipt({
        kind: "plan.phase.completed",
        receiptId: "rcpt_plan_alpha_02",
        issuedAt: "2026-12-26T00:05:00.000Z",
        expiresAt: "2026-12-26T01:05:00.000Z",
        subject: { planId: "plan-alpha", seq: 2 },
        claims: { stateRoot: root2 },
        signers: [planner.credential, reviewer.credential]
      });
      expect(engine.verifyCollaborationReceipt(receipt, { expectedKind: "plan.phase.completed", now: "2026-12-26T00:10:00.000Z" }).ok).toBe(true);
      expect(engine.verifyCollaborationReceipt(receipt, { expectedKind: "plan.phase.completed", now: "2026-12-26T02:00:00.000Z" }).ok).toBe(false);
    } finally {
      await engine.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }

    // 2. 2-of-3 threshold quorum workflow profile backed by Durable Objects SqlStorage adapter
    const doTarget = createInMemoryDoSqlTarget();
    const thresholdPolicy = createWorkflowExecutionProofProfile({
      policyId: "meshrix.workflow.threshold-2of3.v1",
      topologyMode: "hash_dag",
      quorumPolicy: {
        mode: "threshold",
        minSigners: 2,
        eligibleSigners: [planner.eligible, reviewer.eligible, operator.eligible]
      }
    });
    const wfEngine = createGovernedCollaborationProofEngine({
      policy: thresholdPolicy,
      storage: { kind: "do-sqlite", storage: doTarget }
    });
    try {
      const tCore: PlanStateTransitionCore = {
        kind: "meshrix.plan.transition",
        planId: "wf-deploy-9",
        epoch: 1,
        seq: 1,
        prevStateRoot: protocolHash("state.commit", { seq: 0 }),
        nextStateRoot: protocolHash("state.commit", { seq: 1 }),
        parentHashes: [],
        action: "promote_release",
        summaryDigest: protocolHash("operation.receipt.change", { release: "1.0.0" }),
        issuedAt: "2026-12-26T00:00:00.000Z"
      };
      // 1-of-3 fails threshold
      const oneOfThree = wfEngine.signPlanTransition({ transition: tCore, signers: [operator.credential] });
      const res1 = await wfEngine.verifyAndCommitPlanTransition({ envelope: oneOfThree });
      expect(res1.ok).toBe(false);
      expect(res1.code).toBe("quorum_threshold_not_met");

      // Any 2-of-3 succeeds
      const twoOfThree = wfEngine.signPlanTransition({
        transition: tCore,
        signers: [reviewer.credential, operator.credential]
      });
      const res2 = await wfEngine.verifyAndCommitPlanTransition({ envelope: twoOfThree });
      expect(res2.ok).toBe(true);
    } finally {
      await wfEngine.close();
      doTarget.close();
    }
  });

  it("supports confidential blind_commitment Hash-DAG checkpoints backed by D1 adapter and rejects invalid blind tokens or split-view forks", async () => {
    const alice = makeTestSigner("meshrix:blind:alice", "k_blind_alice", ["member"]);
    const bob = makeTestSigner("meshrix:blind:bob", "k_blind_bob", ["member"]);
    const carol = makeTestSigner("meshrix:blind:carol", "k_blind_carol", ["member"]);

    const d1Mock = createInMemoryD1Mock();
    const blindPolicy = createConfidentialPlanCheckpointProfile({
      policyId: "meshrix.plan.confidential-checkpoint.v1",
      topologyMode: "hash_dag",
      quorumPolicy: {
        mode: "threshold",
        minSigners: 2,
        eligibleSigners: [alice.eligible, bob.eligible, carol.eligible]
      },
      blindCommitment: {
        maxPayloadBytes: 4096,
        minPayloadBytes: 1,
        requireEpochBlindToken: true,
        requireQuorumOnEpochAdvance: true
      }
    });

    const storage = createMeshrixPactiumStoragePort({ kind: "d1", db: d1Mock });
    const engine = createGovernedCollaborationProofEngine({ policy: blindPolicy, storage });

    try {
      const ledgerId = "plan-secret-collab-01";
      const epochSecret0 = new Uint8Array(32).fill(0x5a);
      const epochAuthKey0 = deriveEpochAuthKey({ epochSecret: epochSecret0, ledgerId, epoch: 0 });

      const genesisCiphertext = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02, 0x03, 0x04]);
      const genesisCid = cidForBytes(genesisCiphertext);
      const genesisStateRoot = protocolHash("state.commit", { genesis: genesisCid });
      const genesisToken = deriveEpochBlindToken({
        epochAuthKey: epochAuthKey0,
        ledgerId,
        epoch: 0,
        stateRoot: genesisStateRoot,
        payloadCid: genesisCid,
        nonce: "nonce_genesis_01"
      });
      const genesis = createBlindCommit({
        ledgerId,
        epoch: 0,
        seq: 0,
        parentHashes: [],
        payloadCid: genesisCid,
        payloadBytes: genesisCiphertext.byteLength,
        stateRoot: genesisStateRoot,
        blindToken: genesisToken
      });

      const genesisRes = await engine.appendConfidentialCheckpoint({
        commit: genesis,
        epochAuthKey: epochAuthKey0
      });
      expect(genesisRes.ok).toBe(true);

      // Invalid blind token (wrong epochAuthKey) -> REJECTED!
      const wrongKey = deriveEpochAuthKey({ epochSecret: new Uint8Array(32).fill(0x11), ledgerId, epoch: 0 });
      const badTokenCommit = createBlindCommit({
        ledgerId,
        epoch: 0,
        seq: 1,
        parentHashes: [genesis.commitHash],
        payloadCid: cidForBytes(new Uint8Array([9, 9, 9])),
        payloadBytes: 3,
        stateRoot: protocolHash("state.commit", { branch: "bad" }),
        blindToken: deriveEpochBlindToken({
          epochAuthKey: wrongKey,
          ledgerId,
          epoch: 0,
          stateRoot: protocolHash("state.commit", { branch: "bad" }),
          payloadCid: cidForBytes(new Uint8Array([9, 9, 9])),
          nonce: "nonce_bad"
        })
      });
      const badRes = await engine.appendConfidentialCheckpoint({
        commit: badTokenCommit,
        epochAuthKey: epochAuthKey0
      });
      expect(badRes.ok).toBe(false);

      // Concurrent multi-branch commits A & B + deterministic Hash-DAG merge commit M!
      const branchACid = cidForBytes(new Uint8Array([1, 2, 3, 4]));
      const branchARoot = protocolHash("state.commit", { branch: "A" });
      const branchA = createBlindCommit({
        ledgerId,
        epoch: 0,
        seq: 1,
        parentHashes: [genesis.commitHash],
        payloadCid: branchACid,
        payloadBytes: 4,
        stateRoot: branchARoot,
        blindToken: deriveEpochBlindToken({
          epochAuthKey: epochAuthKey0,
          ledgerId,
          epoch: 0,
          stateRoot: branchARoot,
          payloadCid: branchACid,
          nonce: "nonce_branch_a"
        })
      });
      expect((await engine.appendConfidentialCheckpoint({ commit: branchA, epochAuthKey: epochAuthKey0 })).ok).toBe(true);

      const branchBCid = cidForBytes(new Uint8Array([5, 6, 7, 8]));
      const branchBRoot = protocolHash("state.commit", { branch: "B" });
      const branchB = createBlindCommit({
        ledgerId,
        epoch: 0,
        seq: 1,
        parentHashes: [genesis.commitHash],
        payloadCid: branchBCid,
        payloadBytes: 4,
        stateRoot: branchBRoot,
        blindToken: deriveEpochBlindToken({
          epochAuthKey: epochAuthKey0,
          ledgerId,
          epoch: 0,
          stateRoot: branchBRoot,
          payloadCid: branchBCid,
          nonce: "nonce_branch_b"
        })
      });
      expect((await engine.appendConfidentialCheckpoint({ commit: branchB, epochAuthKey: epochAuthKey0 })).ok).toBe(true);

      // Advance epoch 0 -> 1 with a 2-of-3 quorum-signed merge commit!
      const epochAuthKey1 = deriveEpochAuthKey({ epochSecret: new Uint8Array(32).fill(0x6b), ledgerId, epoch: 1 });
      const mergeCid = cidForBytes(new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd]));
      const mergeRoot = computeDagMergeStateRoot({
        ledgerId,
        epoch: 1,
        parentHashes: [branchA.commitHash, branchB.commitHash],
        mergePayloadCid: mergeCid
      });
      const mergeCreatedAt = "2026-12-26T00:05:00.000Z";
      const mergeToken = deriveEpochBlindToken({
        epochAuthKey: epochAuthKey1,
        ledgerId,
        epoch: 1,
        stateRoot: mergeRoot,
        payloadCid: mergeCid,
        nonce: "nonce_merge_01"
      });
      const mergeDraft = createBlindCommit({
        ledgerId,
        epoch: 1,
        seq: 2,
        parentHashes: [branchA.commitHash, branchB.commitHash],
        payloadCid: mergeCid,
        payloadBytes: 4,
        stateRoot: mergeRoot,
        createdAt: mergeCreatedAt,
        blindToken: mergeToken
      });
      const mergeEnvelope = signEnvelope({
        domain: "pactium.v1.blind-commit",
        core: {
          commitHash: mergeDraft.commitHash,
          ledgerId,
          epoch: 1,
          seq: 2,
          parentHashes: [...mergeDraft.parentHashes],
          payloadCid: mergeCid,
          stateRoot: mergeRoot
        },
        signers: [alice.credential, bob.credential]
      });
      const mergeCommit = createBlindCommit({
        ledgerId,
        epoch: 1,
        seq: 2,
        parentHashes: [branchA.commitHash, branchB.commitHash],
        payloadCid: mergeCid,
        payloadBytes: 4,
        stateRoot: mergeRoot,
        createdAt: mergeCreatedAt,
        blindToken: mergeToken,
        envelope: mergeEnvelope
      });
      const mergeRes = await engine.appendConfidentialCheckpoint({
        commit: mergeCommit,
        epochAuthKey: epochAuthKey1
      });
      expect(mergeRes.ok).toBe(true);
      expect(mergeRes.heads).toEqual([mergeCommit.commitHash]);

      // Verify DAG consistency passes against trusted head and detects split-view against an unseen fake head!
      const cleanDag = await engine.verifyConfidentialDag({
        ledgerId,
        trustedHeadHashes: [genesis.commitHash]
      });
      expect(cleanDag.ok).toBe(true);

      const splitViewDag = await engine.verifyConfidentialDag({
        ledgerId,
        trustedHeadHashes: ["sha256:" + "f".repeat(64)]
      });
      expect(splitViewDag.ok).toBe(false);
      expect(splitViewDag.findings.some((f) => f.code === "dag_split_view_detected" || f.code === "dag_missing_trusted_ancestor")).toBe(true);
    } finally {
      await engine.close();
      await storage.close();
      d1Mock.close();
    }
  });

  it("hydrates durable plan head across restarts and enforces fork-free atomic CAS under concurrent updates", async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "meshrix-plan-head-cas-"));
    const owner = makeTestSigner("plan-cas-owner", "owner-cas-1", ["owner"]);
    const policy = createGovernedPlanProofProfile({
      policyId: "meshrix.policy.plan-cas.v1",
      quorumPolicy: {
        mode: "single",
        minSigners: 1,
        eligibleSigners: [owner.eligible]
      }
    });

    const planId = "plan-authoritative-cas-01";
    const root0 = protocolHash("state.commit", { planId, step: 0 });
    const root1 = protocolHash("state.commit", { planId, step: 1 });
    const root2A = protocolHash("state.commit", { planId, step: 2, branch: "A" });
    const root2B = protocolHash("state.commit", { planId, step: 2, branch: "B" });
    const root3 = protocolHash("state.commit", { planId, step: 3 });

    try {
      // 1. Initial server process commits seq 1 and closes.
      const engine1 = createGovernedCollaborationProofEngine({
        policy,
        storage: { kind: "node-sqlite", dataDir: tempDir }
      });
      const tx1 = engine1.signPlanTransition({
        transition: {
          kind: "meshrix.plan.transition",
          planId,
          epoch: 1,
          seq: 1,
          prevStateRoot: root0,
          nextStateRoot: root1,
          parentHashes: [],
          action: "plan.create",
          summaryDigest: protocolHash("summary", { step: 1 }),
          issuedAt: "2026-12-26T10:00:00.000Z"
        },
        signers: [owner.credential],
        deterministic: true
      });
      const res1 = await engine1.verifyAndCommitPlanTransition({ envelope: tx1 });
      expect(res1.ok).toBe(true);
      await engine1.close();

      // 2. Restarted server process opens the same SQLite database with empty in-memory caches.
      const sharedStorage = createMeshrixPactiumStoragePort({ kind: "node-sqlite", dataDir: tempDir });
      const engineA = createGovernedCollaborationProofEngine({ policy, storage: sharedStorage });
      const engineB = createGovernedCollaborationProofEngine({ policy, storage: sharedStorage });
      try {
        const hydrated = await engineA.getPlanHead(planId);
        expect(hydrated?.seq).toBe(1);
        expect(hydrated?.stateRoot).toBe(root1);

        // Stale prevStateRoot (replaying against root0 after restart) MUST be rejected.
        const staleAfterRestart = engineA.signPlanTransition({
          transition: {
            kind: "meshrix.plan.transition",
            planId,
            epoch: 1,
            seq: 2,
            prevStateRoot: root0,
            nextStateRoot: root2A,
            parentHashes: [],
            action: "plan.fork",
            summaryDigest: protocolHash("summary", { step: "stale" }),
            issuedAt: "2026-12-26T10:01:00.000Z"
          },
          signers: [owner.credential],
          deterministic: true
        });
        const staleRes = await engineA.verifyAndCommitPlanTransition({ envelope: staleAfterRestart });
        expect(staleRes.ok).toBe(false);
        expect(staleRes.code).toBe("plan_state_root_mismatch");

        // Sequence regression after restart (seq 1 <= durable seq 1) MUST be rejected.
        const seqRegress = engineA.signPlanTransition({
          transition: {
            kind: "meshrix.plan.transition",
            planId,
            epoch: 1,
            seq: 1,
            prevStateRoot: root1,
            nextStateRoot: root2A,
            parentHashes: [],
            action: "plan.regress",
            summaryDigest: protocolHash("summary", { step: "regress" }),
            issuedAt: "2026-12-26T10:01:30.000Z"
          },
          signers: [owner.credential],
          deterministic: true
        });
        const regressRes = await engineA.verifyAndCommitPlanTransition({ envelope: seqRegress });
        expect(regressRes.ok).toBe(false);
        expect(regressRes.code).toBe("plan_seq_regression");

        // 3. Concurrent conflicting seq-2 transitions across two engines sharing one storage:
        //    strictly ONE must commit and the other must fail-closed on CAS mismatch.
        const tx2A = engineA.signPlanTransition({
          transition: {
            kind: "meshrix.plan.transition",
            planId,
            epoch: 1,
            seq: 2,
            prevStateRoot: root1,
            nextStateRoot: root2A,
            parentHashes: [root1],
            action: "plan.branch_a",
            summaryDigest: protocolHash("summary", { step: "2A" }),
            issuedAt: "2026-12-26T10:02:00.000Z"
          },
          signers: [owner.credential],
          deterministic: true
        });
        const tx2B = engineB.signPlanTransition({
          transition: {
            kind: "meshrix.plan.transition",
            planId,
            epoch: 1,
            seq: 2,
            prevStateRoot: root1,
            nextStateRoot: root2B,
            parentHashes: [root1],
            action: "plan.branch_b",
            summaryDigest: protocolHash("summary", { step: "2B" }),
            issuedAt: "2026-12-26T10:02:01.000Z"
          },
          signers: [owner.credential],
          deterministic: true
        });
        const [raceA, raceB] = await Promise.all([
          engineA.verifyAndCommitPlanTransition({ envelope: tx2A }),
          engineB.verifyAndCommitPlanTransition({ envelope: tx2B })
        ]);
        const winners = [raceA, raceB].filter((r) => r.ok);
        const losers = [raceA, raceB].filter((r) => !r.ok);
        expect(winners).toHaveLength(1);
        expect(losers).toHaveLength(1);
        expect(losers[0]?.code).toBe("plan_state_root_mismatch");

        const winnerRoot = winners[0]!.stateRoot!;
        expect((await engineB.getPlanHead(planId))?.stateRoot).toBe(winnerRoot);
        expect((await engineB.getPlanHead(planId))?.seq).toBe(2);

        // 4. Next monotonic transition chaining from the winning root succeeds cleanly.
        const tx3 = engineB.signPlanTransition({
          transition: {
            kind: "meshrix.plan.transition",
            planId,
            epoch: 1,
            seq: 3,
            prevStateRoot: winnerRoot,
            nextStateRoot: root3,
            parentHashes: [winnerRoot],
            action: "plan.advance",
            summaryDigest: protocolHash("summary", { step: 3 }),
            issuedAt: "2026-12-26T10:03:00.000Z"
          },
          signers: [owner.credential],
          deterministic: true
        });
        const res3 = await engineB.verifyAndCommitPlanTransition({ envelope: tx3 });
        expect(res3.ok).toBe(true);
        expect((await engineA.getPlanHead(planId))?.seq).toBe(3);
        expect((await engineA.getPlanHead(planId))?.stateRoot).toBe(root3);
      } finally {
        await engineA.close();
        await engineB.close();
        await sharedStorage.close();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
