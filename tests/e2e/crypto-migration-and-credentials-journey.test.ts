import { expect, test } from "bun:test";
import { E2EApplication } from "./support/application";
import { CookieJar, bootstrapOwner, completeUserSetup, requestWithCookies } from "./support/passkey";

interface VoiceSettingsResponse {
  baseUrl: string;
  apiKeyConfigured: boolean;
  live: {
    useVoiceProvider: boolean;
    baseUrl: string;
    apiKeyConfigured: boolean;
    model: string;
  };
}

interface VoiceApiKeyResponse {
  apiKey: string | null;
}

interface NotificationSettingsResponse {
  configured: boolean;
}

interface NotificationWebhookUrlResponse {
  webhookUrl: string | null;
}

interface CryptoMigrationResponse {
  targetAlgorithm: string;
  role: string;
  complete: boolean;
  localSigning: {
    primaryAlgorithm: string;
    primaryFingerprint: string;
    legacyKeyRetained: boolean;
    legacyFingerprint: string | null;
  };
  localEncryption: { algorithm: string; legacyKeyRetained: boolean };
  deviceAuthJwt: { activeAlgorithm: string | null; migrated: boolean } | null;
  peers: {
    totalActive: number;
    migrated: number;
    pending: number;
    items: Array<{
      id: string;
      peerSigningAlgorithm: string;
      peerEncryptionAlgorithm: string | null;
      protocolVersion: number | null;
      localKeyConfirmed: boolean;
      migrated: boolean;
    }>;
  };
}

test("saved external credentials remain readable via authenticated APIs across restarts and enforce role isolation", async () => {
  const application = await E2EApplication.create();
  try {
    await application.start({ disablePasskey: false, requestHostname: "localhost" });
    const owner = new CookieJar();
    await bootstrapOwner(application, owner);

    // Unauthenticated callers cannot read saved credentials or migration status.
    expect((await application.request("/api/voice/settings")).status).toBe(401);
    expect((await application.request("/api/voice/settings/api-key")).status).toBe(401);
    expect((await application.request("/api/voice/settings/live-api-key")).status).toBe(401);
    expect((await application.request("/api/preferences/notifications")).status).toBe(401);
    expect((await application.request("/api/preferences/notifications/webhook-url")).status).toBe(401);
    expect((await application.request("/api/mesh/crypto-migration")).status).toBe(401);

    const created = await requestWithCookies(application, owner, "/api/users", {
      method: "POST",
      body: JSON.stringify({ username: "credential-member", role: "user" }),
    });
    expect(created.status).toBe(201);
    const createdBody = await created.json() as { setupLink: { url: string } };
    const setupToken = new URL(createdBody.setupLink.url).searchParams.get("token");
    if (!setupToken) throw new Error("Member setup token unavailable");
    const member = new CookieJar();
    await completeUserSetup(application, member, setupToken);

    async function createApiKey(cookies: CookieJar): Promise<string> {
      const response = await requestWithCookies(application, cookies, "/api/api-keys", {
        method: "POST",
        body: JSON.stringify({ name: "Credentials test client", scopes: ["*"] }),
      });
      expect(response.status).toBe(200);
      return (await response.json() as { token: string }).token;
    }

    const ownerKey = await createApiKey(owner);
    const memberKey = await createApiKey(member);

    const voiceApiKey = "sk-voice-plaintext-test-12345";
    const liveApiKey = "sk-live-plaintext-test-67890";
    const webhookUrl = "https://hooks.example.test/services/T000/B000/secret-token";

    const putVoice = await application.request("/api/voice/settings", {
      method: "PUT",
      apiKey: ownerKey,
      body: JSON.stringify({
        baseUrl: "https://api.openai.com/v1",
        apiKey: voiceApiKey,
        models: { transcription: "gpt-4o-mini-transcribe", text: "gpt-4o-mini" },
        languageHints: ["en"],
        live: {
          useVoiceProvider: false,
          baseUrl: "https://api.openai.com/v1",
          apiKey: liveApiKey,
          model: "gpt-realtime",
        },
      }),
    });
    expect(putVoice.status).toBe(200);
    const putVoiceData = await putVoice.json() as VoiceSettingsResponse & Record<string, unknown>;
    expect("apiKey" in putVoiceData).toBe(false);
    expect("apiKey" in putVoiceData.live).toBe(false);
    expect(putVoiceData.apiKeyConfigured).toBe(true);
    expect(putVoiceData.live.apiKeyConfigured).toBe(true);

    const ownerVoiceKeyRes = await application.request("/api/voice/settings/api-key", { apiKey: ownerKey });
    expect(ownerVoiceKeyRes.status).toBe(200);
    expect(ownerVoiceKeyRes.headers.get("cache-control")).toBe("no-store");
    expect(await ownerVoiceKeyRes.json() as VoiceApiKeyResponse).toEqual({ apiKey: voiceApiKey });

    const ownerLiveKeyRes = await application.request("/api/voice/settings/live-api-key", { apiKey: ownerKey });
    expect(ownerLiveKeyRes.status).toBe(200);
    expect(ownerLiveKeyRes.headers.get("cache-control")).toBe("no-store");
    expect(await ownerLiveKeyRes.json() as VoiceApiKeyResponse).toEqual({ apiKey: liveApiKey });

    const putWebhook = await application.request("/api/preferences/notifications", {
      method: "PUT",
      apiKey: ownerKey,
      body: JSON.stringify({ webhookUrl }),
    });
    expect(putWebhook.status).toBe(200);
    const putWebhookData = await putWebhook.json() as NotificationSettingsResponse & Record<string, unknown>;
    expect("webhookUrl" in putWebhookData).toBe(false);
    expect(putWebhookData.configured).toBe(true);

    const ownerWebhookRes = await application.request("/api/preferences/notifications/webhook-url", {
      apiKey: ownerKey,
    });
    expect(ownerWebhookRes.status).toBe(200);
    expect(ownerWebhookRes.headers.get("cache-control")).toBe("no-store");
    expect(await ownerWebhookRes.json() as NotificationWebhookUrlResponse).toEqual({ webhookUrl });

    // A standard user cannot read the owner's credentials or the owner-only migration endpoint.
    const memberVoice = await application.json<VoiceSettingsResponse>("/api/voice/settings", { apiKey: memberKey });
    expect(memberVoice.data.apiKeyConfigured).toBe(false);
    expect(memberVoice.data.live.apiKeyConfigured).toBe(false);
    expect(
      (await application.json<VoiceApiKeyResponse>("/api/voice/settings/api-key", { apiKey: memberKey })).data,
    ).toEqual({ apiKey: null });
    expect(
      (await application.json<VoiceApiKeyResponse>("/api/voice/settings/live-api-key", { apiKey: memberKey })).data,
    ).toEqual({ apiKey: null });
    const memberWebhook = await application.json<NotificationSettingsResponse>(
      "/api/preferences/notifications",
      { apiKey: memberKey },
    );
    expect(memberWebhook.data.configured).toBe(false);
    expect(
      (await application.json<NotificationWebhookUrlResponse>(
        "/api/preferences/notifications/webhook-url",
        { apiKey: memberKey },
      )).data,
    ).toEqual({ webhookUrl: null });
    expect((await application.request("/api/mesh/crypto-migration", { apiKey: memberKey })).status).toBe(403);

    // Complete a real device-auth exchange so the signing key is initialized and verify ES384 JWT issuance.
    const clientId = "p384-e2e-device-client";
    const deviceStart = await application.request("/api/auth/device", {
      method: "POST",
      body: JSON.stringify({ clientId }),
    });
    expect(deviceStart.status).toBe(200);
    const device = await deviceStart.json() as { device_code: string; user_code: string };
    const approve = await requestWithCookies(application, owner, "/api/auth/device/approve", {
      method: "POST",
      body: JSON.stringify({ user_code: device.user_code }),
    });
    expect(approve.status).toBe(200);
    const tokenResponse = await application.request("/api/auth/token", {
      method: "POST",
      body: JSON.stringify({
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: device.device_code,
        client_id: clientId,
      }),
    });
    expect(tokenResponse.status).toBe(200);
    const tokens = await tokenResponse.json() as { access_token: string };
    const jwtHeader = JSON.parse(
      Buffer.from(tokens.access_token.split(".")[0]!, "base64url").toString("utf8"),
    ) as { alg?: string };
    expect(jwtHeader.alg).toBe("ES384");

    // Owner sees fresh P-384 + ES384 posture on GET /api/mesh/crypto-migration.
    const migration = await application.json<CryptoMigrationResponse>(
      "/api/mesh/crypto-migration",
      { apiKey: ownerKey },
    );
    expect(migration.data.targetAlgorithm).toBe("p384");
    expect(migration.data.localSigning.primaryAlgorithm).toBe("p384");
    expect(migration.data.localSigning.legacyKeyRetained).toBe(false);
    expect(migration.data.localEncryption.algorithm).toBe("p384");
    expect(migration.data.localEncryption.legacyKeyRetained).toBe(false);
    expect(migration.data.deviceAuthJwt?.activeAlgorithm).toBe("ES384");
    expect(migration.data.deviceAuthJwt?.migrated).toBe(true);
    expect(migration.data.complete).toBe(true);

    // Restart with the same data directory and confirm plaintext credentials survive cleanly via dedicated endpoints
    // while general configuration endpoints continue omitting sensitive values.
    await application.stop();
    await application.start({ disablePasskey: false, requestHostname: "localhost" });

    const persistedVoice = await application.request("/api/voice/settings", { apiKey: ownerKey });
    expect(persistedVoice.status).toBe(200);
    const persistedVoiceData = await persistedVoice.json() as VoiceSettingsResponse & Record<string, unknown>;
    expect("apiKey" in persistedVoiceData).toBe(false);
    expect("apiKey" in persistedVoiceData.live).toBe(false);
    expect(persistedVoiceData.apiKeyConfigured).toBe(true);
    expect(persistedVoiceData.live.apiKeyConfigured).toBe(true);

    const persistedVoiceKey = await application.request("/api/voice/settings/api-key", { apiKey: ownerKey });
    expect(persistedVoiceKey.status).toBe(200);
    expect(persistedVoiceKey.headers.get("cache-control")).toBe("no-store");
    expect(await persistedVoiceKey.json() as VoiceApiKeyResponse).toEqual({ apiKey: voiceApiKey });

    const persistedLiveKey = await application.request("/api/voice/settings/live-api-key", { apiKey: ownerKey });
    expect(persistedLiveKey.status).toBe(200);
    expect(persistedLiveKey.headers.get("cache-control")).toBe("no-store");
    expect(await persistedLiveKey.json() as VoiceApiKeyResponse).toEqual({ apiKey: liveApiKey });

    const persistedWebhook = await application.request("/api/preferences/notifications", { apiKey: ownerKey });
    expect(persistedWebhook.status).toBe(200);
    const persistedWebhookData = await persistedWebhook.json() as NotificationSettingsResponse & Record<string, unknown>;
    expect("webhookUrl" in persistedWebhookData).toBe(false);
    expect(persistedWebhookData.configured).toBe(true);

    const persistedWebhookUrl = await application.request("/api/preferences/notifications/webhook-url", {
      apiKey: ownerKey,
    });
    expect(persistedWebhookUrl.status).toBe(200);
    expect(persistedWebhookUrl.headers.get("cache-control")).toBe("no-store");
    expect(await persistedWebhookUrl.json() as NotificationWebhookUrlResponse).toEqual({ webhookUrl });
  } catch (error) {
    console.error(await application.diagnostics());
    throw error;
  } finally {
    await application.cleanup();
  }
});
