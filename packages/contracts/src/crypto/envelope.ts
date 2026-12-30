/**
 * Post-quantum `ML-DSA-87` (FIPS 204, Security Category 5) verification and
 * extensible multi-signature envelope contract backed directly by pure-TypeScript
 * `pactium` (`1.0.0`, `pactium.v1`).
 *
 * Runtime-neutral pure TypeScript: zero WebAssembly, zero `node:fs`, identical
 * behavior in Node.js (22, 24, 26+) and Cloudflare Workers (`workerd`).
 */

import {
  ENVELOPE_MAX_SERIALIZED_BYTES,
  ENVELOPE_VERSION_V1,
  MAX_ENVELOPE_SIGNATURES,
  MIN_ENVELOPE_SIGNATURES,
  ML_DSA_87_MAX_MESSAGE_BYTES,
  ML_DSA_87_PKCS8_SEED_DER_BYTES,
  ML_DSA_87_PKCS8_SEED_HEADER_HEX,
  ML_DSA_87_PUBLIC_KEY_BASE64_CHARS,
  ML_DSA_87_PUBLIC_KEY_BYTES,
  ML_DSA_87_SECRET_KEY_BYTES,
  ML_DSA_87_SEED_BYTES,
  ML_DSA_87_SIGNATURE_BASE64_CHARS,
  ML_DSA_87_SIGNATURE_BYTES,
  ML_DSA_87_SPKI_DER_BYTES,
  ML_DSA_87_SPKI_HEADER_HEX,
  PACTIUM_CRYPTO_SUITE,
  PACTIUM_SIGNATURE_ALGORITHM,
  EnvelopeCryptoError,
  PactiumCanonicalError,
  canonicalString,
  constantTimeBytesEqual,
  createSignedReceipt,
  decodeStrictStandardBase64,
  encodeEnvelopeSigningInput as pactiumEncodeEnvelopeSigningInput,
  encodeMlDsa87PublicKeyToSpki,
  encodeMlDsa87SeedToPkcs8,
  encodeStandardBase64,
  extractEnvelopeCore as pactiumExtractEnvelopeCore,
  extractRawMlDsa87PublicKeyFromSpki,
  generateMlDsa87KeyPair,
  parseStrictCanonicalJson,
  signEnvelope,
  signMlDsa87,
  verifyMlDsa87,
  verifyQuorumEnvelope,
  verifySignedEnvelope,
  verifySignedEnvelopeSync,
  verifySignedReceipt,
  type EligibleSigner,
  type EnvelopeSignatureEntry as PactiumEnvelopeSignatureEntry,
  type MlDsa87KeyPair,
  type ProofPolicyConfig,
  type QuorumPolicyConfig,
  type QuorumVerificationResult,
  type SignedEnvelope,
  type SignedEnvelopeVerificationResult,
  type SignedReceipt,
  type SignedReceiptCore,
  type SignerCredential,
  type VerifiedSignatureMatch as PactiumVerifiedSignatureMatch
} from "pactium";

export {
  ENVELOPE_MAX_SERIALIZED_BYTES,
  ENVELOPE_VERSION_V1,
  MAX_ENVELOPE_SIGNATURES,
  MIN_ENVELOPE_SIGNATURES,
  ML_DSA_87_MAX_MESSAGE_BYTES,
  ML_DSA_87_PKCS8_SEED_DER_BYTES,
  ML_DSA_87_PKCS8_SEED_HEADER_HEX,
  ML_DSA_87_PUBLIC_KEY_BASE64_CHARS,
  ML_DSA_87_PUBLIC_KEY_BYTES,
  ML_DSA_87_SECRET_KEY_BYTES,
  ML_DSA_87_SEED_BYTES,
  ML_DSA_87_SIGNATURE_BASE64_CHARS,
  ML_DSA_87_SIGNATURE_BYTES,
  ML_DSA_87_SPKI_DER_BYTES,
  ML_DSA_87_SPKI_HEADER_HEX,
  PACTIUM_CRYPTO_SUITE,
  PACTIUM_SIGNATURE_ALGORITHM,
  EnvelopeCryptoError,
  PactiumCanonicalError,
  constantTimeBytesEqual,
  createSignedReceipt,
  decodeStrictStandardBase64,
  encodeMlDsa87PublicKeyToSpki,
  encodeMlDsa87SeedToPkcs8,
  encodeStandardBase64,
  extractRawMlDsa87PublicKeyFromSpki,
  generateMlDsa87KeyPair,
  signEnvelope,
  signMlDsa87,
  verifyMlDsa87,
  verifyQuorumEnvelope,
  verifySignedEnvelope,
  verifySignedEnvelopeSync,
  verifySignedReceipt,
  type EligibleSigner,
  type MlDsa87KeyPair,
  type ProofPolicyConfig,
  type QuorumPolicyConfig,
  type QuorumVerificationResult,
  type SignedEnvelope,
  type SignedEnvelopeVerificationResult,
  type SignedReceipt,
  type SignedReceiptCore,
  type SignerCredential
};

export const PQ_CRYPTO_SUITE_MLDSA87_V1 = PACTIUM_CRYPTO_SUITE;
export const HYBRID_CRYPTO_SUITE_MLDSA87_ED25519_V1 = "hybrid-mldsa87-ed25519-v1" as const;
export const HYBRID_CRYPTO_SUITE_MLDSA87_P384_V1 = "hybrid-mldsa87-p384-v1" as const;

export type ActiveCryptoSuiteId = typeof PQ_CRYPTO_SUITE_MLDSA87_V1;
export type ReservedHybridCryptoSuiteId =
  | typeof HYBRID_CRYPTO_SUITE_MLDSA87_ED25519_V1
  | typeof HYBRID_CRYPTO_SUITE_MLDSA87_P384_V1;
export type KnownCryptoSuiteId = ActiveCryptoSuiteId | ReservedHybridCryptoSuiteId;

export const ACTIVE_CRYPTO_SUITES: readonly ActiveCryptoSuiteId[] = Object.freeze([
  PQ_CRYPTO_SUITE_MLDSA87_V1
]);

export const RESERVED_CRYPTO_SUITES: readonly ReservedHybridCryptoSuiteId[] = Object.freeze([
  HYBRID_CRYPTO_SUITE_MLDSA87_ED25519_V1,
  HYBRID_CRYPTO_SUITE_MLDSA87_P384_V1
]);

export const SIGNATURE_ALG_ML_DSA_87 = PACTIUM_SIGNATURE_ALGORITHM;
export const ENVELOPE_VERSION_V2 = 2 as const;

export const SIGNATURE_ALGORITHM_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{1,63}$/u;
export const SIGNATURE_KEY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{1,159}$/u;
export const ENVELOPE_DOMAIN_SEPARATOR_PATTERN = /^[a-z0-9][a-z0-9.:/_-]{1,126}\0$/u;

export interface EnvelopeSignatureEntry {
  readonly alg: string;
  readonly keyId: string;
  readonly pubkey: string;
  readonly sig: string;
}

export interface SignedMultiSigEnvelope {
  readonly v?: number;
  readonly cryptoSuite: string;
  readonly signatures: readonly EnvelopeSignatureEntry[];
  readonly [key: string]: unknown;
}

export interface VerifiedSignatureMatch {
  readonly alg: string;
  readonly keyId: string;
  readonly publicKeyBytes: Uint8Array;
}

export type EnvelopeVerificationResult =
  | {
      readonly ok: true;
      readonly cryptoSuite: string;
      readonly core: Readonly<Record<string, unknown>>;
      readonly canonicalCoreJson: string;
      readonly signingInput: Uint8Array;
      readonly verifiedSignatures: readonly VerifiedSignatureMatch[];
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly reason: string;
    };

export type PinnedPublicKeyValue = Uint8Array | string | null | undefined;

export interface VerifyEnvelopeBaseOptions {
  /** Domain separator ending with `\0` (for example `"meshrix.policy.v2\0"`). */
  readonly domain: string;
  /** Allowed `cryptoSuite` identifiers. Defaults to `["pq-mldsa87-v1"]`. */
  readonly allowedCryptoSuites?: readonly string[];
  /** Algorithms that must each be satisfied by at least one pinned verified signature. Defaults to `["ml-dsa-87"]`. */
  readonly requiredAlgorithms?: readonly string[];
  /** Expected `v` integer inside `envelope_core` (`2` by default; pass `null` to skip version equality). */
  readonly expectedVersion?: number | null;
  /** Optional closed-object allowlist for keys inside `envelope_core`. Unknown keys fail closed. */
  readonly allowedCoreKeys?: readonly string[];
  /** When true, every entry in `signatures` must resolve to a pinned key (disallows unpinned rotation-overlap entries). */
  readonly requireAllEntriesPinned?: boolean;
  /** Optional serialized byte budget check (`64 KiB` by default). */
  readonly maxSerializedBytes?: number;
}

export interface VerifyEnvelopeSyncOptions extends VerifyEnvelopeBaseOptions {
  readonly resolvePinnedKey: (lookup: { readonly alg: string; readonly keyId: string }) => PinnedPublicKeyValue;
}

export interface VerifyEnvelopeOptions extends VerifyEnvelopeBaseOptions {
  readonly resolvePinnedKey: (
    lookup: { readonly alg: string; readonly keyId: string }
  ) => PinnedPublicKeyValue | Promise<PinnedPublicKeyValue>;
}

const SUITE_REQUIRED_ALGORITHMS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  [PQ_CRYPTO_SUITE_MLDSA87_V1]: Object.freeze([SIGNATURE_ALG_ML_DSA_87]),
  [HYBRID_CRYPTO_SUITE_MLDSA87_ED25519_V1]: Object.freeze([SIGNATURE_ALG_ML_DSA_87, "ed25519"]),
  [HYBRID_CRYPTO_SUITE_MLDSA87_P384_V1]: Object.freeze([SIGNATURE_ALG_ML_DSA_87, "p-384"])
});

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertStrictArrayNoUndefined(value: unknown, active: WeakSet<object>): void {
  if (Array.isArray(value)) {
    if (active.has(value)) return;
    active.add(value);
    for (let i = 0; i < value.length; i += 1) {
      if (value[i] === undefined) {
        throw new EnvelopeCryptoError(
          "jcs_undefined_array_element",
          "Array elements in JCS must not be undefined."
        );
      }
      assertStrictArrayNoUndefined(value[i], active);
    }
    active.delete(value);
    return;
  }
  if (value && typeof value === "object") {
    if (!isPlainJsonObject(value)) {
      throw new EnvelopeCryptoError(
        "jcs_unsupported_type",
        `Value of type ${typeof value} is not admitted by the strict JCS profile.`
      );
    }
    if (active.has(value)) return;
    active.add(value);
    for (const member of Object.values(value)) {
      if (member !== undefined) assertStrictArrayNoUndefined(member, active);
    }
    active.delete(value);
  }
}

/**
 * Canonicalizes a JSON value using Pactium's strict RFC 8785 JCS + Unicode NFC
 * safe-integer profile.
 */
export function jcsCanonicalize(value: unknown): string {
  assertStrictArrayNoUndefined(value, new WeakSet<object>());
  return canonicalString(value);
}

/**
 * Parses a raw JSON text string using Pactium's strict RFC 8785 JCS parser,
 * rejecting duplicate keys, floats, lone surrogates, and oversized payloads.
 */
export function parseStrictEnvelopeJson(
  jsonText: string,
  maxBytes: number = ENVELOPE_MAX_SERIALIZED_BYTES
): unknown {
  return parseStrictCanonicalJson(jsonText, { maxBytes });
}

/** Extracts `envelope_core` (every defined own property except `signatures`). */
export function extractEnvelopeCore(envelope: unknown): Readonly<Record<string, unknown>> {
  return pactiumExtractEnvelopeCore(envelope);
}

/**
 * Computes canonical domain-separated signing bytes:
 * `UTF-8("<domain>\0" + RFC8785_JCS(envelope_core))`.
 */
export function encodeEnvelopeSigningInput(
  domain: string,
  envelopeOrCore: unknown,
  options: { readonly stripSignatures?: boolean } = {}
): {
  readonly core: Readonly<Record<string, unknown>>;
  readonly canonicalCoreJson: string;
  readonly signingInput: Uint8Array;
} {
  if (typeof domain !== "string" || !ENVELOPE_DOMAIN_SEPARATOR_PATTERN.test(domain)) {
    throw new EnvelopeCryptoError(
      "envelope_domain_invalid",
      "Domain separator must be a non-empty ASCII identifier terminated by a single NUL byte."
    );
  }
  const encoded = pactiumEncodeEnvelopeSigningInput(domain, envelopeOrCore, options);
  return {
    core: encoded.core,
    canonicalCoreJson: encoded.canonicalCoreJson,
    signingInput: encoded.signingInput
  };
}

function toEligibleSigner(
  keyId: string,
  pinned: PinnedPublicKeyValue
): { readonly kind: "ok"; readonly signer: EligibleSigner } | { readonly kind: "unpinned" } | { readonly kind: "malformed" } {
  if (pinned === null || pinned === undefined) {
    return { kind: "unpinned" };
  }
  if (pinned instanceof Uint8Array) {
    if (pinned.byteLength !== ML_DSA_87_PUBLIC_KEY_BYTES) {
      return { kind: "malformed" };
    }
    return {
      kind: "ok",
      signer: {
        keyId,
        alg: PACTIUM_SIGNATURE_ALGORITHM,
        pubkey: encodeStandardBase64(pinned)
      }
    };
  }
  if (typeof pinned === "string") {
    const decoded = decodeStrictStandardBase64(pinned, ML_DSA_87_PUBLIC_KEY_BYTES);
    if (!decoded) {
      return { kind: "malformed" };
    }
    return {
      kind: "ok",
      signer: {
        keyId,
        alg: PACTIUM_SIGNATURE_ALGORITHM,
        pubkey: pinned
      }
    };
  }
  return { kind: "malformed" };
}

function mapPactiumFailure(result: Extract<SignedEnvelopeVerificationResult, { readonly ok: false }>): EnvelopeVerificationResult {
  const codeMap: Readonly<Record<string, string>> = Object.freeze({
    signature_invalid: "signature_verification_failed",
    pinned_key_mismatch: "pinned_public_key_mismatch",
    signer_unpinned: "unpinned_key_id",
    no_verified_pinned_signatures: "missing_required_algorithm_signature",
    signature_count_invalid: "signatures_count_out_of_bounds",
    duplicate_signature_key: "duplicate_signature_key_pair",
    signature_alg_unsupported: "disallowed_signature_algorithm",
    envelope_unknown_core_field: "envelope_unknown_field"
  });
  return {
    ok: false,
    code: codeMap[result.code] ?? result.code,
    reason: result.reason
  };
}

function prevalidateMeshrixPolicy(
  envelope: unknown,
  options: VerifyEnvelopeBaseOptions
): EnvelopeVerificationResult | null {
  if (!isPlainJsonObject(envelope)) {
    return { ok: false, code: "envelope_not_object", reason: "Envelope must be a plain JSON object." };
  }
  if (typeof options.domain !== "string" || !ENVELOPE_DOMAIN_SEPARATOR_PATTERN.test(options.domain)) {
    return {
      ok: false,
      code: "envelope_domain_invalid",
      reason: "Domain separator must be a non-empty ASCII identifier terminated by a single NUL byte."
    };
  }
  const allowedSuites = options.allowedCryptoSuites ?? ACTIVE_CRYPTO_SUITES;
  if (!Array.isArray(allowedSuites) || allowedSuites.length === 0) {
    return { ok: false, code: "verifier_policy_invalid", reason: "allowedCryptoSuites must not be empty." };
  }
  const cryptoSuite = envelope.cryptoSuite;
  if (typeof cryptoSuite !== "string" || !allowedSuites.includes(cryptoSuite)) {
    return {
      ok: false,
      code: "crypto_suite_disallowed",
      reason: "Envelope cryptoSuite is missing or not allowed by policy."
    };
  }
  const suiteRequired = SUITE_REQUIRED_ALGORITHMS[cryptoSuite];
  if (!suiteRequired || suiteRequired.length === 0) {
    return {
      ok: false,
      code: "crypto_suite_unknown",
      reason: "Envelope cryptoSuite has no registered algorithm profile."
    };
  }
  const requiredAlgorithms = options.requiredAlgorithms ?? suiteRequired;
  if (!Array.isArray(requiredAlgorithms) || requiredAlgorithms.length === 0) {
    return { ok: false, code: "verifier_policy_invalid", reason: "requiredAlgorithms must not be empty." };
  }
  for (const suiteAlg of suiteRequired) {
    if (!requiredAlgorithms.includes(suiteAlg)) {
      return {
        ok: false,
        code: "verifier_policy_downgrade_rejected",
        reason: `requiredAlgorithms cannot omit ${suiteAlg} required by ${cryptoSuite}.`
      };
    }
  }
  const signatures = envelope.signatures;
  if (!Array.isArray(signatures) || signatures.length < MIN_ENVELOPE_SIGNATURES || signatures.length > 4) {
    return {
      ok: false,
      code: "signatures_count_out_of_bounds",
      reason: "Meshrix envelope signatures count must be between 1 and 4."
    };
  }
  return null;
}

function projectVerifiedResult(
  result: SignedEnvelopeVerificationResult
): EnvelopeVerificationResult {
  if (!result.ok) return mapPactiumFailure(result);
  return Object.freeze({
    ok: true,
    cryptoSuite: result.cryptoSuite,
    core: result.core,
    canonicalCoreJson: result.canonicalCoreJson,
    signingInput: result.signingInput,
    verifiedSignatures: Object.freeze(
      result.verifiedSignatures.map((sig: PactiumVerifiedSignatureMatch) =>
        Object.freeze({
          alg: sig.alg,
          keyId: sig.keyId,
          publicKeyBytes: sig.publicKeyBytes
        })
      )
    )
  });
}

/**
 * Synchronously verifies a Meshrix multi-signature envelope (`v: 2` by default)
 * using Pactium's unified pure-TypeScript ML-DSA-87 verifier.
 */
export function verifyEnvelopeSync(
  envelope: unknown,
  options: VerifyEnvelopeSyncOptions
): EnvelopeVerificationResult {
  const policyError = prevalidateMeshrixPolicy(envelope, options);
  if (policyError) return policyError;

  let malformedPinnedKey = false;
  const result = verifySignedEnvelopeSync(envelope, {
    domain: options.domain,
    expectedVersion: options.expectedVersion === undefined ? ENVELOPE_VERSION_V2 : options.expectedVersion,
    allowedCoreKeys: options.allowedCoreKeys,
    requireAllEntriesPinned: options.requireAllEntriesPinned === true,
    maxSerializedBytes: options.maxSerializedBytes ?? ENVELOPE_MAX_SERIALIZED_BYTES,
    resolvePinnedSigner: ({ alg, keyId }) => {
      const resolved = toEligibleSigner(keyId, options.resolvePinnedKey({ alg, keyId }));
      if (resolved.kind === "malformed") {
        malformedPinnedKey = true;
        return { keyId, alg, pubkey: "" };
      }
      return resolved.kind === "ok" ? resolved.signer : null;
    }
  });
  if (malformedPinnedKey && !result.ok) {
    return { ok: false, code: "pinned_public_key_malformed", reason: "Pinned public key is malformed." };
  }
  return projectVerifiedResult(result);
}

/**
 * Asynchronously verifies a Meshrix multi-signature envelope (`v: 2` by default)
 * using Pactium's unified pure-TypeScript ML-DSA-87 verifier.
 */
export async function verifyEnvelope(
  envelope: unknown,
  options: VerifyEnvelopeOptions
): Promise<EnvelopeVerificationResult> {
  const policyError = prevalidateMeshrixPolicy(envelope, options);
  if (policyError) return policyError;

  let malformedPinnedKey = false;
  const result = await verifySignedEnvelope(envelope, {
    domain: options.domain,
    expectedVersion: options.expectedVersion === undefined ? ENVELOPE_VERSION_V2 : options.expectedVersion,
    allowedCoreKeys: options.allowedCoreKeys,
    requireAllEntriesPinned: options.requireAllEntriesPinned === true,
    maxSerializedBytes: options.maxSerializedBytes ?? ENVELOPE_MAX_SERIALIZED_BYTES,
    resolvePinnedSigner: async ({ alg, keyId }) => {
      const resolved = toEligibleSigner(keyId, await options.resolvePinnedKey({ alg, keyId }));
      if (resolved.kind === "malformed") {
        malformedPinnedKey = true;
        return { keyId, alg, pubkey: "" };
      }
      return resolved.kind === "ok" ? resolved.signer : null;
    }
  });
  if (malformedPinnedKey && !result.ok) {
    return { ok: false, code: "pinned_public_key_malformed", reason: "Pinned public key is malformed." };
  }
  return projectVerifiedResult(result);
}

export type { PactiumEnvelopeSignatureEntry };
