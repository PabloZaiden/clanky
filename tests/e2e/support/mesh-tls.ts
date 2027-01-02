/**
 * Isolated TLS identity shared by the real Mesh processes in one E2E file.
 */
import { afterAll } from "bun:test";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

interface MeshTestTls {
  directory: string;
  certificate: string;
  certificatePath: string;
  privateKeyPath: string;
}

let identity: Promise<MeshTestTls> | undefined;

function derLength(length: number): Buffer {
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
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
}

function derSequence(...items: Uint8Array[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}

function derOid(oid: string): Buffer {
  const arcs = oid.split(".").map(Number);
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

function derTime(date: Date): Buffer {
  const pad = (n: number): string => String(n).padStart(2, "0");
  const year = date.getUTCFullYear();
  const rest = `${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  return year >= 1950 && year <= 2049
    ? derTag(0x17, Buffer.from(`${pad(year % 100)}${rest}`, "ascii"))
    : derTag(0x18, Buffer.from(`${String(year).padStart(4, "0")}${rest}`, "ascii"));
}

function createSelfSignedMeshTestCertificate(): { certificate: string; privateKey: string } {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "secp384r1" });
  const spkiDer = publicKey.export({ format: "der", type: "spki" });
  const serial = randomBytes(16);
  serial[0] = (serial[0]! & 0x7f) | 0x01;

  const signatureAlgorithm = derSequence(derOid("1.2.840.10045.4.3.3"));
  const subject = derSequence(
    derTag(0x31, derSequence(derOid("2.5.4.3"), derTag(0x0c, Buffer.from("Clanky Mesh E2E", "utf8")))),
  );
  const validity = derSequence(
    derTime(new Date(Date.now() - 60_000)),
    derTime(new Date(Date.now() + 86_400_000)),
  );
  const basicConstraints = derSequence(
    derOid("2.5.29.19"),
    derTag(0x01, Buffer.from([0xff])),
    derTag(0x04, derSequence(derTag(0x01, Buffer.from([0xff])), derTag(0x02, Buffer.from([0x00])))),
  );
  const subjectAltName = derSequence(
    derOid("2.5.29.17"),
    derTag(0x04, derSequence(
      derTag(0x87, Buffer.from([127, 0, 0, 1])),
      derTag(0x82, Buffer.from("localhost", "ascii")),
    )),
  );
  const tbsCertificate = derSequence(
    derTag(0xa0, derTag(0x02, Buffer.from([0x02]))),
    derTag(0x02, serial),
    signatureAlgorithm,
    subject,
    validity,
    subject,
    spkiDer,
    derTag(0xa3, derSequence(basicConstraints, subjectAltName)),
  );
  const signature = sign("sha384", tbsCertificate, privateKey);
  const certDer = derSequence(
    tbsCertificate,
    signatureAlgorithm,
    derTag(0x03, Buffer.concat([Buffer.from([0x00]), signature])),
  );
  const body = certDer.toString("base64").match(/.{1,64}/g)?.join("\n") ?? "";
  return {
    certificate: `-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----`,
    privateKey: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
  };
}

async function createIdentity(): Promise<MeshTestTls> {
  const directory = await mkdtemp(join(tmpdir(), "clanky-mesh-tls-"));
  try {
    const { certificate, privateKey } = createSelfSignedMeshTestCertificate();
    const certificatePath = join(directory, "certificate.pem");
    const privateKeyPath = join(directory, "private-key.pem");
    await Bun.write(certificatePath, certificate, { mode: 0o600 });
    await Bun.write(privateKeyPath, privateKey, { mode: 0o600 });
    return { directory, certificate, certificatePath, privateKeyPath };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

export async function getMeshTestTls(): Promise<MeshTestTls> {
  identity ??= createIdentity();
  return await identity;
}

afterAll(async () => {
  if (identity) {
    const tls = await identity;
    await rm(tls.directory, { recursive: true, force: true });
  }
});
