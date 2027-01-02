/**
 * Minimal standards-compliant WebAuthn registration client for black-box E2E.
 */

import type { E2EApplication } from "./application";
import { findFreeLoopbackPort } from "./process";

interface RegistrationOptions {
  challenge: string;
  rp: {
    id?: string;
  };
}

interface RegistrationResponse {
  id: string;
  rawId: string;
  response: {
    attestationObject: string;
    clientDataJSON: string;
    transports: ["internal"];
    publicKeyAlgorithm: -7;
  };
  authenticatorAttachment: "platform";
  clientExtensionResults: {
    credProps: {
      rk: true;
    };
  };
  type: "public-key";
}

type CborValue =
  | boolean
  | null
  | number
  | string
  | Uint8Array
  | CborValue[]
  | Map<string | number, CborValue>;

function base64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function uint16(value: number): Uint8Array {
  const bytes = new Uint8Array(2);
  new DataView(bytes.buffer).setUint16(0, value, false);
  return bytes;
}

function cborHead(majorType: number, argument: number): Uint8Array {
  const prefix = majorType << 5;
  if (argument < 24) {
    return new Uint8Array([prefix | argument]);
  }
  if (argument <= 0xff) {
    return new Uint8Array([prefix | 24, argument]);
  }
  if (argument <= 0xffff) {
    const bytes = new Uint8Array(3);
    bytes[0] = prefix | 25;
    new DataView(bytes.buffer).setUint16(1, argument, false);
    return bytes;
  }
  if (argument <= 0xffffffff) {
    const bytes = new Uint8Array(5);
    bytes[0] = prefix | 26;
    new DataView(bytes.buffer).setUint32(1, argument, false);
    return bytes;
  }
  throw new RangeError(`Unsupported CBOR argument: ${argument}`);
}

function encodeCbor(value: CborValue): Uint8Array {
  if (value === null) {
    return new Uint8Array([0xf6]);
  }
  if (typeof value === "boolean") {
    return new Uint8Array([value ? 0xf5 : 0xf4]);
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new RangeError(`Unsupported CBOR number: ${value}`);
    }
    return value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value);
  }
  if (typeof value === "string") {
    const utf8 = new TextEncoder().encode(value);
    return Uint8Array.from(Buffer.concat([cborHead(3, utf8.byteLength), utf8]));
  }
  if (value instanceof Uint8Array) {
    return Uint8Array.from(Buffer.concat([cborHead(2, value.byteLength), value]));
  }
  if (Array.isArray(value)) {
    return Uint8Array.from(Buffer.concat([
      cborHead(4, value.length),
      ...value.map((item) => encodeCbor(item)),
    ]));
  }
  const parts: Uint8Array[] = [cborHead(5, value.size)];
  for (const [key, entry] of value) {
    parts.push(encodeCbor(key), encodeCbor(entry));
  }
  return Uint8Array.from(Buffer.concat(parts));
}

async function createPasskeyRegistration(
  options: RegistrationOptions,
  origin: string,
): Promise<RegistrationResponse> {
  const rpId = options.rp.id;
  if (!rpId) {
    throw new Error("WebAuthn registration options did not include an RP ID");
  }
  const credentialId = crypto.getRandomValues(new Uint8Array(32));
  const keyPair = await crypto.subtle.generateKey(
    {
      name: "ECDSA",
      namedCurve: "P-256",
    },
    true,
    ["sign", "verify"],
  );
  const publicKey = new Uint8Array(
    await crypto.subtle.exportKey("raw", keyPair.publicKey),
  );
  if (publicKey.byteLength !== 65 || publicKey[0] !== 0x04) {
    throw new Error("WebAuthn fixture generated an invalid P-256 public key");
  }
  const credentialPublicKey = encodeCbor(
    new Map<string | number, CborValue>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, publicKey.slice(1, 33)],
      [-3, publicKey.slice(33, 65)],
    ]),
  );
  const rpIdHash = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rpId)),
  );
  const authenticatorData = Buffer.concat([
    rpIdHash,
    new Uint8Array([0x45]),
    new Uint8Array(4),
    new Uint8Array(16),
    uint16(credentialId.byteLength),
    credentialId,
    credentialPublicKey,
  ]);
  const clientData = new TextEncoder().encode(JSON.stringify({
    type: "webauthn.create",
    challenge: options.challenge,
    origin,
    crossOrigin: false,
  }));
  const attestationObject = encodeCbor(
    new Map<string | number, CborValue>([
      ["fmt", "none"],
      ["attStmt", new Map<string | number, CborValue>()],
      ["authData", authenticatorData],
    ]),
  );

  return {
    id: base64Url(credentialId),
    rawId: base64Url(credentialId),
    response: {
      attestationObject: base64Url(attestationObject),
      clientDataJSON: base64Url(clientData),
      transports: ["internal"],
      publicKeyAlgorithm: -7,
    },
    authenticatorAttachment: "platform",
    clientExtensionResults: {
      credProps: {
        rk: true,
      },
    },
    type: "public-key",
  };
}

export class CookieJar {
  private readonly cookies = new Map<string, string>();

  absorb(response: Response): void {
    for (const header of response.headers.getSetCookie()) {
      const pair = header.split(";", 1)[0] ?? "";
      const separator = pair.indexOf("=");
      if (separator < 1) {
        continue;
      }
      const name = pair.slice(0, separator);
      const value = pair.slice(separator + 1);
      if (value) {
        this.cookies.set(name, value);
      } else {
        this.cookies.delete(name);
      }
    }
  }

  header(): string {
    return [...this.cookies]
      .map(([name, value]) => `${name}=${value}`)
      .join("; ");
  }
}

export async function requestWithCookies(
  app: E2EApplication,
  jar: CookieJar,
  path: string,
  options: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(options.headers);
  const cookie = jar.header();
  if (cookie) headers.set("cookie", cookie);
  const response = await app.request(path, { ...options, headers });
  jar.absorb(response);
  return response;
}

async function post(
  app: E2EApplication, jar: CookieJar, path: string, body: object, expectedStatus = 200,
): Promise<Response> {
  const response = await requestWithCookies(app, jar, path, {
    method: "POST", body: JSON.stringify(body),
  });
  if (response.status !== expectedStatus) {
    throw new Error(`POST ${path} returned HTTP ${response.status}, expected ${expectedStatus}`);
  }
  return response;
}

export async function bootstrapOwner(app: E2EApplication, jar: CookieJar): Promise<void> {
  const base = "/api/passkey-auth/bootstrap";
  const options = await post(app, jar, `${base}/options`, { username: "e2e-owner" });
  await post(app, jar, `${base}/verify`, await createPasskeyRegistration(await options.json() as RegistrationOptions, app.baseUrl));
}

export async function startWithPasskeyOwner(application: E2EApplication) {
  const port = await findFreeLoopbackPort();
  const env = { CLANKY_PUBLIC_BASE_URL: `http://localhost:${port}` };
  await application.start({ disablePasskey: false, requestHostname: "localhost", port, env });
  const cookies = new CookieJar();
  await bootstrapOwner(application, cookies);

  async function json<T>(path: string, method = "GET", body?: unknown, expected = 200, signal?: AbortSignal): Promise<T> {
    const response = await requestWithCookies(application, cookies, path, {
      method, signal, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (response.status !== expected) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`${method} ${new URL(path, application.baseUrl).pathname} returned HTTP ${response.status}, expected ${expected}`);
    }
    return await response.json() as T;
  }
  return { json, cookies, port, env };
}

export async function createMemberAndApiKeys(app: E2EApplication, owner: CookieJar) {
  const created = await post(app, owner, "/api/users", { username: "project-member", role: "user" }, 201);
  const user = await created.json() as { setupLink: { url: string } };
  const token = new URL(user.setupLink.url).searchParams.get("token");
  if (!token) throw new Error("Member setup token unavailable");
  const member = new CookieJar();
  const options = await post(app, member, "/api/user-setup/options", { token });
  await post(app, member, "/api/user-setup/verify", {
    token, response: await createPasskeyRegistration(await options.json() as RegistrationOptions, app.baseUrl),
  });

  async function key(jar: CookieJar): Promise<string> {
    const response = await post(app, jar, "/api/api-keys", { name: "Sanity client", scopes: ["*"] });
    return (await response.json() as { token: string }).token;
  }
  return { ownerKey: await key(owner), memberKey: await key(member) };
}
