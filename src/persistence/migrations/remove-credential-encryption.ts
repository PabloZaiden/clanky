import type { Database } from "bun:sqlite";
import { createDecipheriv, createPrivateKey, createPublicKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

const LEGACY_KEY_FILENAME = "workspace-execution-target.key";

function decodeBase64(value: string): Buffer {
  const bytes = Buffer.from(value, "base64");
  if (!bytes.length || bytes.toString("base64") !== value) {
    throw new Error("A legacy credential has invalid encoding.");
  }
  return bytes;
}

function legacyDecryptor(db: Database): (value: string) => string {
  let key: Buffer | undefined;
  return (value) => {
    if (!key) {
      try {
        key = decodeBase64(readFileSync(join(dirname(db.filename), LEGACY_KEY_FILENAME), "utf8").trim());
        if (key.length !== 32) throw new Error("Invalid key size.");
      } catch {
        throw new Error(`Restore the original ${LEGACY_KEY_FILENAME} alongside clanky.db to migrate its credentials.`);
      }
    }

    try {
      const [version, iv, tag, body, ...extra] = value.split(".");
      if (version !== "v1" || !iv || !tag || !body || extra.length) throw new Error("Invalid credential format.");
      const ivBytes = decodeBase64(iv);
      const tagBytes = decodeBase64(tag);
      if (ivBytes.length !== 12 || tagBytes.length !== 16) throw new Error("Invalid IV or tag.");
      const decipher = createDecipheriv("aes-256-gcm", key, ivBytes);
      decipher.setAuthTag(tagBytes);
      return Buffer.concat([decipher.update(decodeBase64(body)), decipher.final()]).toString("utf8");
    } catch {
      throw new Error("Could not decrypt a legacy credential. Verify that the database and key are from the same installation.");
    }
  };
}

function jsonRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Cannot migrate invalid persisted voice settings.");
  }
  return value as Record<string, unknown>;
}

function migrateVoiceCredential(settings: Record<string, unknown>, decrypt: (value: string) => string): void {
  const encrypted = settings["apiKeyCiphertext"];
  if (encrypted !== null && typeof encrypted !== "string") {
    throw new Error("Cannot migrate an invalid persisted voice credential.");
  }
  settings["apiKey"] = encrypted === null ? null : decrypt(encrypted);
  delete settings["apiKeyCiphertext"];
}

export function removeCredentialEncryption(db: Database): void {
  const decrypt = legacyDecryptor(db);
  const voiceKey = "voiceProviderSettings";
  const voiceRows = db.query<{ user_id: string; value: string }, [string]>(
    "SELECT user_id, value FROM preferences WHERE key = ?",
  ).all(voiceKey);
  const updateVoice = db.query("UPDATE preferences SET value = ? WHERE key = ? AND user_id = ?");
  for (const row of voiceRows) {
    let value: unknown;
    try {
      value = JSON.parse(row.value);
    } catch {
      throw new Error("Cannot migrate invalid persisted voice settings.");
    }
    const settings = jsonRecord(value);
    migrateVoiceCredential(settings, decrypt);
    if (settings["live"] !== undefined) migrateVoiceCredential(jsonRecord(settings["live"]), decrypt);
    updateVoice.run(JSON.stringify(settings), voiceKey, row.user_id);
  }

  const connectionRows = db.query<{ id: string; public_key: string; private_key_ciphertext: string }, []>(`
    SELECT id, public_key, private_key_ciphertext FROM collaboration_connections
    WHERE private_key_ciphertext IS NOT NULL
  `).all();
  db.exec("ALTER TABLE collaboration_connections RENAME COLUMN private_key_ciphertext TO private_key");
  const updateConnection = db.query("UPDATE collaboration_connections SET private_key = ? WHERE id = ?");
  for (const row of connectionRows) {
    const privateKey = decrypt(row.private_key_ciphertext);
    try {
      const privateObject = createPrivateKey(privateKey);
      if (privateObject.asymmetricKeyType !== "ed25519") throw new Error("Invalid signing key type.");
      const derivedPublicKey = createPublicKey(privateObject).export({ type: "spki", format: "der" });
      const storedPublicKey = createPublicKey(row.public_key).export({ type: "spki", format: "der" });
      if (!derivedPublicKey.equals(storedPublicKey)) throw new Error("Signing key mismatch.");
    } catch {
      throw new Error("A legacy collaboration signing key does not match its stored public identity.");
    }
    updateConnection.run(privateKey, row.id);
  }
}
