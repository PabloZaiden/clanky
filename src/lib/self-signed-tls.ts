/**
 * Self-signed server identities for explicitly trusted development transports.
 */

import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { isIP } from "node:net";
import ipaddr = require("ipaddr.js");

const ECDSA_WITH_SHA384_OID = "1.2.840.10045.4.3.3";
const EXT_SUBJECT_KEY_IDENTIFIER_OID = "2.5.29.14";
const EXT_KEY_USAGE_OID = "2.5.29.15";
const EXT_SUBJECT_ALT_NAME_OID = "2.5.29.17";
const EXT_BASIC_CONSTRAINTS_OID = "2.5.29.19";
const EXT_EXTENDED_KEY_USAGE_OID = "2.5.29.37";
const EKU_SERVER_AUTH_OID = "1.3.6.1.5.5.7.3.1";

const DN_ATTRIBUTES: Record<string, { oid: string; printable?: boolean }> = {
  CN: { oid: "2.5.4.3" },
  C: { oid: "2.5.4.6", printable: true },
  L: { oid: "2.5.4.7" },
  ST: { oid: "2.5.4.8" },
  O: { oid: "2.5.4.10" },
  OU: { oid: "2.5.4.11" },
};

function encodeDerLength(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length]);
  const bytes: number[] = [];
  let remaining = length;
  while (remaining > 0) {
    bytes.push(remaining & 0xff);
    remaining = Math.floor(remaining / 256);
  }
  bytes.reverse();
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Uint8Array): Buffer {
  return Buffer.concat([Buffer.from([tag]), encodeDerLength(content.length), content]);
}

function derSequence(...items: Uint8Array[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(...items: Uint8Array[]): Buffer {
  return derTag(0x31, Buffer.concat(items));
}

function derBoolean(value: boolean): Buffer {
  return derTag(0x01, Buffer.from([value ? 0xff : 0x00]));
}

function derInteger(bytes: Uint8Array): Buffer {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0 && (bytes[start + 1]! & 0x80) === 0) {
    start++;
  }
  const trimmed = bytes.subarray(start);
  const normalized = (trimmed[0]! & 0x80) !== 0
    ? Buffer.concat([Buffer.from([0x00]), trimmed])
    : Buffer.from(trimmed);
  return derTag(0x02, normalized);
}

function derBitString(content: Uint8Array, unusedBits = 0): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([unusedBits]), content]));
}

function derOctetString(content: Uint8Array): Buffer {
  return derTag(0x04, content);
}

function derOid(oid: string): Buffer {
  const arcs = oid.split(".").map((part) => {
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0) throw new Error(`Invalid OID: ${oid}`);
    return value;
  });
  if (arcs.length < 2 || arcs[0]! > 2 || (arcs[0]! < 2 && arcs[1]! >= 40)) {
    throw new Error(`Invalid OID: ${oid}`);
  }
  const bytes: number[] = [arcs[0]! * 40 + arcs[1]!];
  for (let i = 2; i < arcs.length; i++) {
    let value = arcs[i]!;
    const encoded: number[] = [value & 0x7f];
    value = Math.floor(value / 128);
    while (value > 0) {
      encoded.push((value & 0x7f) | 0x80);
      value = Math.floor(value / 128);
    }
    encoded.reverse();
    bytes.push(...encoded);
  }
  return derTag(0x06, Buffer.from(bytes));
}

function derExplicit(tagNumber: number, content: Uint8Array): Buffer {
  return derTag(0xa0 | tagNumber, content);
}

function derExtension(oid: string, value: Uint8Array, critical = false): Buffer {
  return derSequence(
    derOid(oid),
    ...(critical ? [derBoolean(true)] : []),
    derOctetString(value),
  );
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function encodeDerTime(date: Date): Buffer {
  if (Number.isNaN(date.getTime())) {
    throw new Error("Certificate validity date is invalid.");
  }
  const year = date.getUTCFullYear();
  const rest = `${pad2(date.getUTCMonth() + 1)}${pad2(date.getUTCDate())}${pad2(date.getUTCHours())}${pad2(date.getUTCMinutes())}${pad2(date.getUTCSeconds())}Z`;
  if (year >= 1950 && year <= 2049) {
    return derTag(0x17, Buffer.from(`${pad2(year % 100)}${rest}`, "ascii"));
  }
  return derTag(0x18, Buffer.from(`${String(year).padStart(4, "0")}${rest}`, "ascii"));
}

function splitDistinguishedName(name: string): string[] {
  const parts: string[] = [];
  let current = "";
  let escaped = false;
  for (const ch of name) {
    if (escaped) {
      current += ch;
      escaped = false;
    } else if (ch === "\\") {
      escaped = true;
    } else if (ch === ",") {
      parts.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  if (escaped) current += "\\";
  parts.push(current);
  return parts;
}

function encodeDistinguishedName(name: string): Buffer {
  const rdns: Buffer[] = [];
  for (const part of splitDistinguishedName(name)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) throw new Error(`Invalid distinguished name component: ${trimmed}`);
    const key = trimmed.slice(0, eq).trim().toUpperCase();
    const value = trimmed.slice(eq + 1).trim();
    const attribute = DN_ATTRIBUTES[key];
    if (!attribute) throw new Error(`Unsupported distinguished name attribute: ${key}`);
    const encodedValue = attribute.printable
      ? derTag(0x13, Buffer.from(value, "ascii"))
      : derTag(0x0c, Buffer.from(value, "utf8"));
    rdns.push(derSet(derSequence(derOid(attribute.oid), encodedValue)));
  }
  if (rdns.length === 0) {
    throw new Error("Distinguished name must contain at least one attribute.");
  }
  return derSequence(...rdns);
}

function readDerElement(buffer: Buffer, offset: number): { tag: number; contentStart: number; contentEnd: number } {
  if (offset + 2 > buffer.length) throw new Error("Truncated DER element.");
  const tag = buffer[offset]!;
  const firstLength = buffer[offset + 1]!;
  let length = 0;
  let contentStart = offset + 2;
  if ((firstLength & 0x80) === 0) {
    length = firstLength;
  } else {
    const lengthBytes = firstLength & 0x7f;
    if (lengthBytes === 0 || contentStart + lengthBytes > buffer.length) {
      throw new Error("Invalid DER length.");
    }
    for (let i = 0; i < lengthBytes; i++) {
      length = (length * 256) + buffer[contentStart + i]!;
    }
    contentStart += lengthBytes;
  }
  const contentEnd = contentStart + length;
  if (contentEnd > buffer.length) throw new Error("DER element exceeds buffer.");
  return { tag, contentStart, contentEnd };
}

function computeSubjectKeyIdentifier(spkiDer: Buffer): Buffer {
  const outer = readDerElement(spkiDer, 0);
  if (outer.tag !== 0x30) throw new Error("Unexpected SubjectPublicKeyInfo structure.");
  const algId = readDerElement(spkiDer, outer.contentStart);
  if (algId.tag !== 0x30) throw new Error("Unexpected SubjectPublicKeyInfo algorithm.");
  const bitString = readDerElement(spkiDer, algId.contentEnd);
  if (bitString.tag !== 0x03 || bitString.contentStart >= bitString.contentEnd || spkiDer[bitString.contentStart] !== 0) {
    throw new Error("Unexpected SubjectPublicKeyInfo public key.");
  }
  const publicKeyBytes = spkiDer.subarray(bitString.contentStart + 1, bitString.contentEnd);
  return createHash("sha1").update(publicKeyBytes).digest();
}

function encodeSubjectAltName(hostnames: string[]): Buffer {
  const generalNames = hostnames.map((hostname) => {
    if (isIP(hostname) > 0) {
      return derTag(0x87, Buffer.from(ipaddr.parse(hostname).toByteArray()));
    }
    return derTag(0x82, Buffer.from(hostname, "ascii"));
  });
  return derSequence(...generalNames);
}

function toPem(label: string, der: Uint8Array): string {
  const body = Buffer.from(der).toString("base64").match(/.{1,64}/g)?.join("\n") ?? "";
  return `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----`;
}

export async function createSelfSignedTlsIdentity(options: {
  name: string;
  hostnames: string[];
  notBefore: Date;
  notAfter: Date;
}): Promise<{ certificate: string; privateKey: string }> {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "secp384r1" });
  const spkiDer = publicKey.export({ format: "der", type: "spki" });
  const serial = randomBytes(16);
  serial[0] = (serial[0]! & 0x7f) | 0x01;

  const signatureAlgorithm = derSequence(derOid(ECDSA_WITH_SHA384_OID));
  const subjectDer = encodeDistinguishedName(options.name);
  const validityDer = derSequence(encodeDerTime(options.notBefore), encodeDerTime(options.notAfter));
  const extensions = [
    // Bun's per-connection CA validation requires a self-signed trust anchor.
    derExtension(
      EXT_BASIC_CONSTRAINTS_OID,
      derSequence(derBoolean(true), derInteger(Buffer.from([0]))),
      true,
    ),
    // digitalSignature (bit 0) | keyCertSign (bit 5) = 0b10000100 with 2 unused trailing bits.
    derExtension(EXT_KEY_USAGE_OID, derBitString(Buffer.from([0x84]), 2), true),
    derExtension(EXT_EXTENDED_KEY_USAGE_OID, derSequence(derOid(EKU_SERVER_AUTH_OID)), true),
    derExtension(EXT_SUBJECT_ALT_NAME_OID, encodeSubjectAltName(options.hostnames)),
    derExtension(EXT_SUBJECT_KEY_IDENTIFIER_OID, derOctetString(computeSubjectKeyIdentifier(spkiDer))),
  ];

  const tbsCertificate = derSequence(
    derExplicit(0, derInteger(Buffer.from([2]))),
    derInteger(serial),
    signatureAlgorithm,
    subjectDer,
    validityDer,
    subjectDer,
    spkiDer,
    derExplicit(3, derSequence(...extensions)),
  );
  const signature = sign("sha384", tbsCertificate, privateKey);
  const certDer = derSequence(tbsCertificate, signatureAlgorithm, derBitString(signature, 0));

  return {
    certificate: toPem("CERTIFICATE", certDer),
    privateKey: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
  };
}
