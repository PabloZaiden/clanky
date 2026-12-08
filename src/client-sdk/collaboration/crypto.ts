/**
 * Wire-compatible Web Crypto primitives for invited collaboration clients and
 * portable Mesh relay connectors (supports P-384 primary and legacy Ed25519).
 */

import { decodeBase64Url, encodeBase64Url, utf8Bytes } from "@/shared/encoding";
import type { SigningKeyMigrationProof } from "@/contracts/schemas/crypto-migration";

export type ClientSigningAlgorithm = "p384" | "ed25519";

function decodePublicKeyPem(value: string): Uint8Array<ArrayBuffer> {
  const match = /^-----BEGIN PUBLIC KEY-----\r?\n([A-Za-z0-9+/=\r\n]+)-----END PUBLIC KEY-----\r?\n?$/.exec(value);
  if (!match) throw new TypeError("An SPKI P-384 or Ed25519 public key is required.");
  const encoded = match[1]!.replace(/[\r\n]/g, "");
  const bytes = Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));
  if (btoa(String.fromCharCode(...bytes)) !== encoded) throw new TypeError("Invalid public key encoding.");
  return bytes;
}

async function importPublicKey(
  value: string,
): Promise<{ key: CryptoKey; der: Uint8Array<ArrayBuffer>; algorithm: ClientSigningAlgorithm }> {
  const der = decodePublicKeyPem(value);
  try {
    const key = await crypto.subtle.importKey(
      "spki",
      der,
      { name: "ECDSA", namedCurve: "P-384" },
      false,
      ["verify"],
    );
    return { key, der, algorithm: "p384" };
  } catch {
    // Fall back to legacy Ed25519 during dual-support migration.
  }
  const key = await crypto.subtle.importKey("spki", der, { name: "Ed25519" }, false, ["verify"]);
  return { key, der, algorithm: "ed25519" };
}

export async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function getClientKeyAlgorithm(publicKey: string): Promise<ClientSigningAlgorithm> {
  const { algorithm } = await importPublicKey(publicKey);
  return algorithm;
}

export async function getClientKeyFingerprint(publicKey: string): Promise<string> {
  const { der } = await importPublicKey(publicKey);
  return `sha256:${await sha256Hex(der)}`;
}

export async function verifyClientSignature(payload: string, signature: string, publicKey: string): Promise<boolean> {
  const { key, algorithm } = await importPublicKey(publicKey);
  const verifyParams = algorithm === "p384"
    ? { name: "ECDSA", hash: "SHA-384" }
    : { name: "Ed25519" };
  return await crypto.subtle.verify(verifyParams, key, decodeBase64Url(signature), utf8Bytes(payload));
}

export async function generateClientSigningKey(): Promise<{
  publicKey: string;
  fingerprint: string;
  privateKey: CryptoKey;
}> {
  const keys = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-384" },
    false,
    ["sign", "verify"],
  );
  const der = new Uint8Array(await crypto.subtle.exportKey("spki", keys.publicKey));
  const encoded = btoa(String.fromCharCode(...der));
  const publicKey = `-----BEGIN PUBLIC KEY-----\n${encoded.match(/.{1,64}/g)!.join("\n")}\n-----END PUBLIC KEY-----\n`;
  return { publicKey, fingerprint: `sha256:${await sha256Hex(der)}`, privateKey: keys.privateKey };
}

export async function signClientPayload(privateKey: CryptoKey, payload: string): Promise<string> {
  const name = privateKey.algorithm.name.toUpperCase();
  if (name === "ECDSA") {
    const sig = await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-384" },
      privateKey,
      utf8Bytes(payload),
    );
    return encodeBase64Url(new Uint8Array(sig));
  }
  if (name === "ED25519") {
    const sig = await crypto.subtle.sign({ name: "Ed25519" }, privateKey, utf8Bytes(payload));
    return encodeBase64Url(new Uint8Array(sig));
  }
  throw new TypeError(`Unsupported client signing algorithm: ${privateKey.algorithm.name}`);
}

export function buildClientMigrationProofPayload(input: {
  scope: SigningKeyMigrationProof["scope"];
  nodeId: string;
  previousFingerprint: string;
  nextFingerprint: string;
  issuedAt: number;
}): string {
  return JSON.stringify([
    "clanky-signing-key-migration-v1",
    input.scope,
    input.nodeId,
    input.previousFingerprint,
    input.nextFingerprint,
    input.issuedAt,
  ]);
}

export async function createClientSigningKeyMigrationProof(input: {
  scope: SigningKeyMigrationProof["scope"];
  nodeId: string;
  previousPublicKey: string;
  previousFingerprint: string;
  previousPrivateKey: CryptoKey;
  nextPublicKey: string;
  nextFingerprint: string;
  nextPrivateKey: CryptoKey;
  issuedAt?: number;
}): Promise<SigningKeyMigrationProof> {
  const issuedAt = input.issuedAt ?? Date.now();
  const payload = buildClientMigrationProofPayload({
    scope: input.scope,
    nodeId: input.nodeId,
    previousFingerprint: input.previousFingerprint,
    nextFingerprint: input.nextFingerprint,
    issuedAt,
  });
  return {
    version: 1,
    scope: input.scope,
    nodeId: input.nodeId,
    previousPublicKey: input.previousPublicKey,
    previousFingerprint: input.previousFingerprint,
    nextPublicKey: input.nextPublicKey,
    nextFingerprint: input.nextFingerprint,
    issuedAt,
    previousSignature: await signClientPayload(input.previousPrivateKey, payload),
    nextSignature: await signClientPayload(input.nextPrivateKey, payload),
  };
}

export async function verifyClientSigningKeyMigrationProof(
  proof: SigningKeyMigrationProof,
  expected: {
    scope: SigningKeyMigrationProof["scope"];
    nodeId?: string;
    previousPublicKey?: string;
    previousFingerprint?: string;
    nextFingerprint?: string;
    nextPublicKey?: string;
  },
): Promise<boolean> {
  if (proof.version !== 1 || proof.scope !== expected.scope) return false;
  if (expected.nodeId !== undefined && proof.nodeId !== expected.nodeId) return false;
  if (expected.previousFingerprint !== undefined && proof.previousFingerprint !== expected.previousFingerprint) return false;
  if (expected.nextFingerprint !== undefined && proof.nextFingerprint !== expected.nextFingerprint) return false;
  if (expected.nextPublicKey !== undefined && proof.nextPublicKey !== expected.nextPublicKey) return false;
  if (proof.issuedAt > Date.now() + 5 * 60_000) return false;
  try {
    const [oldAlg, newAlg, oldFp, newFp] = await Promise.all([
      getClientKeyAlgorithm(proof.previousPublicKey),
      getClientKeyAlgorithm(proof.nextPublicKey),
      getClientKeyFingerprint(proof.previousPublicKey),
      getClientKeyFingerprint(proof.nextPublicKey),
    ]);
    if (oldAlg !== "ed25519" || newAlg !== "p384") return false;
    if (oldFp !== proof.previousFingerprint || newFp !== proof.nextFingerprint) return false;
    if (oldFp === newFp) return false;
    if (
      expected.previousPublicKey !== undefined
      && (await getClientKeyFingerprint(expected.previousPublicKey)) !== oldFp
    ) {
      return false;
    }
    const payload = buildClientMigrationProofPayload(proof);
    const [oldOk, newOk] = await Promise.all([
      verifyClientSignature(payload, proof.previousSignature, proof.previousPublicKey),
      verifyClientSignature(payload, proof.nextSignature, proof.nextPublicKey),
    ]);
    return oldOk && newOk;
  } catch {
    return false;
  }
}
