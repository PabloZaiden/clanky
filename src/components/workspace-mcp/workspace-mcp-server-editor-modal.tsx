/**
 * Modal form for adding or editing a workspace-scoped remote MCP server.
 */

import { useEffect, useState, type FormEvent } from "react";
import {
  CheckboxField,
  CodeValue,
  Collapsible,
  ErrorState,
  FormActions,
  Modal,
  SelectField,
  SettingsFieldRow,
  TextField,
  useToast,
} from "@pablozaiden/webapp/web";
import type {
  CreateWorkspaceMcpServerRequest,
  UpdateWorkspaceMcpServerRequest,
} from "@/contracts/schemas/workspace-mcp";
import type {
  WorkspaceMcpAuthMode,
  WorkspaceMcpDiscoveryResult,
  WorkspaceMcpServer,
} from "@/shared/workspace-mcp";
import { appAbsoluteUrl } from "../../lib/public-path";
import {
  createWorkspaceMcpServer,
  discoverWorkspaceMcpServer,
  updateWorkspaceMcpServer,
} from "../../lib/workspace-mcp-api";
import { Badge, Button, PASSWORD_INPUT_PROPS } from "../common";

export interface WorkspaceMcpServerEditorModalProps {
  workspaceId: string;
  isOpen: boolean;
  server: WorkspaceMcpServer | null;
  workerReady: boolean;
  onClose: () => void;
  onSaved: (server: WorkspaceMcpServer, options: { startSignIn?: boolean }) => void;
}

interface CustomHeaderRow {
  id: number;
  name: string;
  value: string;
}

let nextHeaderRowId = 1;

function makeHeaderRow(name = "", value = ""): CustomHeaderRow {
  return { id: nextHeaderRowId++, name, value };
}

function parseScopes(raw: string): string[] | undefined {
  const scopes = raw
    .split(/[\s,]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);
  return scopes.length > 0 ? scopes : undefined;
}

function inferServerNameFromUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.hostname;
  } catch {
    return "";
  }
}

export function WorkspaceMcpServerEditorModal({
  workspaceId,
  isOpen,
  server,
  workerReady,
  onClose,
  onSaved,
}: WorkspaceMcpServerEditorModalProps) {
  const toast = useToast();
  const isEditing = server !== null;

  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [authMode, setAuthMode] = useState<WorkspaceMcpAuthMode>("oauth");

  // OAuth fields
  const [tenantId, setTenantId] = useState("");
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [clearClientSecret, setClearClientSecret] = useState(false);
  const [scopesText, setScopesText] = useState("");
  const [issuer, setIssuer] = useState("");
  const [authorizationEndpoint, setAuthorizationEndpoint] = useState("");
  const [tokenEndpoint, setTokenEndpoint] = useState("");
  const [deviceAuthorizationEndpoint, setDeviceAuthorizationEndpoint] = useState("");
  const [registrationEndpoint, setRegistrationEndpoint] = useState("");
  const [resource, setResource] = useState("");
  const [redirectUriOverride, setRedirectUriOverride] = useState("");
  const [supportsDeviceCode, setSupportsDeviceCode] = useState(false);
  const [supportsDynamicRegistration, setSupportsDynamicRegistration] = useState(false);

  // Static credential fields
  const [bearerToken, setBearerToken] = useState("");
  const [basicUsername, setBasicUsername] = useState("");
  const [pat, setPat] = useState("");
  const [headerRows, setHeaderRows] = useState<CustomHeaderRow[]>([makeHeaderRow()]);

  const [discovering, setDiscovering] = useState(false);
  const [discovery, setDiscovery] = useState<WorkspaceMcpDiscoveryResult | null>(null);
  const [showAdvancedOAuth, setShowAdvancedOAuth] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const defaultCallbackUrl = appAbsoluteUrl("/api/mcp/oauth/callback");

  useEffect(() => {
    if (!isOpen) return;
    setError(null);
    setDiscovery(null);
    setBearerToken("");
    setPat("");
    setClientSecret("");
    setClearClientSecret(false);

    if (server) {
      setName(server.name);
      setUrl(server.url);
      setEnabled(server.enabled);
      setAuthMode(server.authMode);
      setTenantId(server.oauth?.tenantId ?? "");
      setClientId(server.oauth?.clientId ?? "");
      setScopesText(server.oauth?.scopes?.join(" ") ?? "");
      setIssuer(server.oauth?.issuer ?? "");
      setAuthorizationEndpoint(server.oauth?.authorizationEndpoint ?? "");
      setTokenEndpoint(server.oauth?.tokenEndpoint ?? "");
      setDeviceAuthorizationEndpoint(server.oauth?.deviceAuthorizationEndpoint ?? "");
      setRegistrationEndpoint(server.oauth?.registrationEndpoint ?? "");
      setResource(server.oauth?.resource ?? "");
      setRedirectUriOverride(server.oauth?.redirectUri ?? "");
      setSupportsDeviceCode(Boolean(server.oauth?.supportsDeviceCode));
      setSupportsDynamicRegistration(Boolean(server.oauth?.supportsDynamicRegistration));
      setBasicUsername(server.basicUsername ?? "");
      setHeaderRows(
        server.customHeaderNames && server.customHeaderNames.length > 0
          ? server.customHeaderNames.map((headerName) => makeHeaderRow(headerName, ""))
          : [makeHeaderRow()],
      );
    } else {
      setName("");
      setUrl("");
      setEnabled(true);
      setAuthMode("oauth");
      setTenantId("");
      setClientId("");
      setScopesText("");
      setIssuer("");
      setAuthorizationEndpoint("");
      setTokenEndpoint("");
      setDeviceAuthorizationEndpoint("");
      setRegistrationEndpoint("");
      setResource("");
      setRedirectUriOverride("");
      setSupportsDeviceCode(false);
      setSupportsDynamicRegistration(false);
      setBasicUsername("");
      setHeaderRows([makeHeaderRow()]);
    }
  }, [isOpen, server]);

  async function handleDiscover(): Promise<void> {
    const trimmedUrl = url.trim();
    if (!trimmedUrl) {
      setError("Enter a server URL before discovering.");
      return;
    }
    setDiscovering(true);
    setError(null);
    try {
      const result = await discoverWorkspaceMcpServer(workspaceId, trimmedUrl);
      setDiscovery(result);
      if (!name.trim()) {
        const inferred = inferServerNameFromUrl(trimmedUrl);
        if (inferred) setName(inferred);
      }
      if (!result.reachable && result.error) {
        setError(result.error);
        return;
      }
      setAuthMode(result.recommendedAuthMode);
      if (result.issuer) setIssuer(result.issuer);
      if (result.authorizationEndpoint) setAuthorizationEndpoint(result.authorizationEndpoint);
      if (result.tokenEndpoint) setTokenEndpoint(result.tokenEndpoint);
      if (result.deviceAuthorizationEndpoint) setDeviceAuthorizationEndpoint(result.deviceAuthorizationEndpoint);
      if (result.registrationEndpoint) setRegistrationEndpoint(result.registrationEndpoint);
      if (result.resource) setResource(result.resource);
      if (result.scopesSupported && result.scopesSupported.length > 0 && !scopesText.trim()) {
        setScopesText(result.scopesSupported.join(" "));
      }
      setSupportsDeviceCode(result.supportsDeviceCode);
      setSupportsDynamicRegistration(result.supportsDynamicRegistration);
      toast.success("MCP server metadata discovered.");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setDiscovering(false);
    }
  }

  function applyEntraPreset(): void {
    setAuthMode("oauth");
    if (!tenantId.trim()) {
      setTenantId("organizations");
    }
    setSupportsDeviceCode(true);
  }

  function buildCreateOAuthPayload(): CreateWorkspaceMcpServerRequest["oauth"] {
    if (authMode !== "oauth") return undefined;
    const oauth: NonNullable<CreateWorkspaceMcpServerRequest["oauth"]> = {};
    if (tenantId.trim()) oauth.tenantId = tenantId.trim();
    if (clientId.trim()) oauth.clientId = clientId.trim();
    if (clearClientSecret) {
      oauth.clientSecret = null;
    } else if (clientSecret.length > 0) {
      oauth.clientSecret = clientSecret;
    }
    const scopes = parseScopes(scopesText);
    if (scopes) oauth.scopes = scopes;
    if (issuer.trim()) oauth.issuer = issuer.trim();
    if (authorizationEndpoint.trim()) oauth.authorizationEndpoint = authorizationEndpoint.trim();
    if (tokenEndpoint.trim()) oauth.tokenEndpoint = tokenEndpoint.trim();
    if (deviceAuthorizationEndpoint.trim()) oauth.deviceAuthorizationEndpoint = deviceAuthorizationEndpoint.trim();
    if (registrationEndpoint.trim()) oauth.registrationEndpoint = registrationEndpoint.trim();
    if (resource.trim()) oauth.resource = resource.trim();
    if (redirectUriOverride.trim()) oauth.redirectUri = redirectUriOverride.trim();
    if (supportsDeviceCode || tenantId.trim()) oauth.supportsDeviceCode = true;
    if (supportsDynamicRegistration) oauth.supportsDynamicRegistration = true;
    return oauth;
  }

  function buildUpdateOAuthPayload(): UpdateWorkspaceMcpServerRequest["oauth"] {
    if (authMode !== "oauth") return null;
    const oauth: NonNullable<UpdateWorkspaceMcpServerRequest["oauth"]> = {
      tenantId: tenantId.trim() || null,
      clientId: clientId.trim() || null,
      scopes: parseScopes(scopesText) ?? null,
      issuer: issuer.trim() || null,
      authorizationEndpoint: authorizationEndpoint.trim() || null,
      tokenEndpoint: tokenEndpoint.trim() || null,
      deviceAuthorizationEndpoint: deviceAuthorizationEndpoint.trim() || null,
      registrationEndpoint: registrationEndpoint.trim() || null,
      resource: resource.trim() || null,
      redirectUri: redirectUriOverride.trim() || null,
      supportsDeviceCode: Boolean(supportsDeviceCode || tenantId.trim()),
      supportsDynamicRegistration: Boolean(supportsDynamicRegistration),
    };
    if (clearClientSecret) {
      oauth.clientSecret = null;
    } else if (clientSecret.length > 0) {
      oauth.clientSecret = clientSecret;
    }
    return oauth;
  }

  function buildCredentialsPayload(): UpdateWorkspaceMcpServerRequest["credentials"] {
    if (authMode === "bearer") {
      if (!bearerToken.trim()) return undefined;
      return { bearerToken: bearerToken.trim() };
    }
    if (authMode === "basic_pat") {
      const trimmedUsername = basicUsername.trim();
      const trimmedPat = pat.trim();
      if (trimmedPat) {
        return {
          basicUsername: trimmedUsername,
          pat: trimmedPat,
        };
      }
      if (isEditing && server.authMode === "basic_pat" && trimmedUsername !== (server.basicUsername ?? "")) {
        return {
          basicUsername: trimmedUsername,
        };
      }
      return undefined;
    }
    if (authMode === "custom_headers") {
      const headers: Record<string, string> = {};
      const keptNames = new Set<string>();
      for (const row of headerRows) {
        const key = row.name.trim();
        if (!key) continue;
        keptNames.add(key);
        if (row.value.length > 0) {
          headers[key] = row.value;
        }
      }
      const removeHeaderNames = isEditing && server.authMode === "custom_headers"
        ? (server.customHeaderNames ?? []).filter((existingName) => !keptNames.has(existingName))
        : [];
      const hasHeaders = Object.keys(headers).length > 0;
      const hasRemovals = removeHeaderNames.length > 0;
      if (!hasHeaders && !hasRemovals) return undefined;
      return {
        ...(hasHeaders ? { headers } : {}),
        ...(hasRemovals ? { removeHeaderNames } : {}),
      };
    }
    return undefined;
  }

  async function save(startSignIn: boolean): Promise<void> {
    if (saving) return;
    const trimmedName = name.trim();
    const trimmedUrl = url.trim();
    if (!trimmedName || !trimmedUrl) {
      setError("Enter both a server name and URL.");
      return;
    }

    const credentials = buildCredentialsPayload();
    const requiresFreshCredentials = !isEditing || server.authMode !== authMode;
    if (requiresFreshCredentials) {
      if (authMode === "bearer" && !credentials?.bearerToken) {
        setError("Enter a bearer token.");
        return;
      }
      if (authMode === "basic_pat" && !credentials?.pat) {
        setError("Enter a personal access token.");
        return;
      }
      if (authMode === "custom_headers" && !credentials?.headers) {
        setError("Add at least one header name and value.");
        return;
      }
    }

    setSaving(true);
    setError(null);
    try {
      let saved: WorkspaceMcpServer;
      if (server) {
        const updatePayload: UpdateWorkspaceMcpServerRequest = {
          name: trimmedName,
          url: trimmedUrl,
          enabled,
          authMode,
          oauth: buildUpdateOAuthPayload(),
          ...(credentials ? { credentials } : {}),
        };
        saved = await updateWorkspaceMcpServer(workspaceId, server.id, updatePayload);
        toast.success("MCP server updated.");
      } else {
        const oauth = buildCreateOAuthPayload();
        const createPayload: CreateWorkspaceMcpServerRequest = {
          name: trimmedName,
          url: trimmedUrl,
          enabled,
          authMode,
          ...(oauth ? { oauth } : {}),
          ...(credentials ? { credentials } : {}),
        };
        saved = await createWorkspaceMcpServer(workspaceId, createPayload);
        toast.success("MCP server added.");
      }
      onSaved(saved, { startSignIn });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSaving(false);
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    void save(false);
  }

  const formId = "workspace-mcp-server-editor-form";

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={isEditing ? `Edit ${server.name}` : "Add MCP server"}
      footer={
        <FormActions>
          <Button type="button" variant="ghost" onClick={onClose} disabled={saving || discovering}>
            Cancel
          </Button>
          {authMode === "oauth" && workerReady ? (
            <Button
              type="button"
              variant="ghost"
              disabled={saving || discovering}
              onClick={() => void save(true)}
            >
              Save & Sign In
            </Button>
          ) : null}
          <Button type="submit" form={formId} loading={saving} disabled={saving || discovering}>
            {isEditing ? "Save" : "Add"}
          </Button>
        </FormActions>
      }
    >
      <form id={formId} onSubmit={handleSubmit} className="space-y-4">
        {error ? <ErrorState title="MCP server configuration" description={error} /> : null}

        <div className="flex flex-wrap items-end gap-2">
          <div className="min-w-0 flex-1">
            <TextField
              id="mcp-server-url"
              label="Server URL"
              type="url"
              required
              placeholder="https://mcp.example.com/mcp"
              value={url}
              onChange={(event) => setUrl(event.currentTarget.value)}
              disabled={saving || discovering}
            />
          </div>
          <Button
            type="button"
            variant="ghost"
            onClick={() => void handleDiscover()}
            loading={discovering}
            disabled={saving || discovering || !workerReady || !url.trim()}
          >
            Discover
          </Button>
        </div>

        {discovery?.reachable ? (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <Badge variant="success" appearance="text">Reachable</Badge>
            {discovery.authRequired ? (
              <Badge variant="info" appearance="text">
                {discovery.supportsDeviceCode ? "OAuth + Device Code" : "OAuth"}
              </Badge>
            ) : (
              <Badge variant="default" appearance="text">No auth required</Badge>
            )}
            {discovery.tools && discovery.tools.length > 0 ? (
              <span>{discovery.tools.length} {discovery.tools.length === 1 ? "tool" : "tools"}</span>
            ) : null}
          </div>
        ) : null}

        <TextField
          id="mcp-server-name"
          label="Name"
          required
          maxLength={100}
          placeholder="Azure DevOps"
          value={name}
          onChange={(event) => setName(event.currentTarget.value)}
          disabled={saving}
        />

        <SettingsFieldRow
          title="Enabled"
          labelFor="mcp-server-enabled"
          content={
            <CheckboxField
              id="mcp-server-enabled"
              label=""
              aria-label="Enable MCP server"
              checked={enabled}
              onChange={(event) => setEnabled(event.currentTarget.checked)}
              disabled={saving}
            />
          }
        />

        <div className="flex flex-wrap items-end gap-2">
          <div className="min-w-0 flex-1">
            <SelectField
              id="mcp-server-auth-mode"
              label="Authentication"
              value={authMode}
              onChange={(event) => setAuthMode(event.currentTarget.value as WorkspaceMcpAuthMode)}
              disabled={saving}
            >
              <option value="oauth">OAuth 2.1 / Entra ID</option>
              <option value="basic_pat">Azure DevOps PAT (Basic)</option>
              <option value="bearer">Bearer Token</option>
              <option value="custom_headers">Custom Headers</option>
              <option value="none">None</option>
            </SelectField>
          </div>
          {authMode === "oauth" ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={applyEntraPreset}
              disabled={saving}
            >
              Entra ID Preset
            </Button>
          ) : null}
        </div>

        {authMode === "basic_pat" ? (
          <div className="space-y-3">
            <TextField
              id="mcp-basic-username"
              label="Username (optional for AzDO PAT)"
              value={basicUsername}
              onChange={(event) => setBasicUsername(event.currentTarget.value)}
              disabled={saving}
              autoComplete="off"
            />
            <TextField
              id="mcp-basic-pat"
              label={isEditing && server.hasCredentials ? "Personal Access Token (leave blank to keep)" : "Personal Access Token"}
              type="password"
              value={pat}
              onChange={(event) => setPat(event.currentTarget.value)}
              disabled={saving}
              required={!isEditing || !server.hasCredentials}
              {...PASSWORD_INPUT_PROPS}
            />
          </div>
        ) : null}

        {authMode === "bearer" ? (
          <TextField
            id="mcp-bearer-token"
            label={isEditing && server.hasCredentials ? "Bearer Token (leave blank to keep)" : "Bearer Token"}
            type="password"
            value={bearerToken}
            onChange={(event) => setBearerToken(event.currentTarget.value)}
            disabled={saving}
            required={!isEditing || !server.hasCredentials}
            {...PASSWORD_INPUT_PROPS}
          />
        ) : null}

        {authMode === "custom_headers" ? (
          <div className="space-y-2">
            {headerRows.map((row) => (
              <div key={row.id} className="flex flex-wrap items-end gap-2">
                <div className="min-w-0 flex-1">
                  <TextField
                    label="Header"
                    placeholder="X-Api-Key"
                    value={row.name}
                    onChange={(event) => setHeaderRows((current) => current.map((item) => (
                      item.id === row.id ? { ...item, name: event.currentTarget.value } : item
                    )))}
                    disabled={saving}
                  />
                </div>
                <div className="min-w-0 flex-1">
                  <TextField
                    label={isEditing && server.hasCredentials ? "Value (leave blank to keep)" : "Value"}
                    type="password"
                    value={row.value}
                    onChange={(event) => setHeaderRows((current) => current.map((item) => (
                      item.id === row.id ? { ...item, value: event.currentTarget.value } : item
                    )))}
                    disabled={saving}
                    {...PASSWORD_INPUT_PROPS}
                  />
                </div>
                {headerRows.length > 1 ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => setHeaderRows((current) => current.filter((item) => item.id !== row.id))}
                    disabled={saving}
                  >
                    Remove
                  </Button>
                ) : null}
              </div>
            ))}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => setHeaderRows((current) => [...current, makeHeaderRow()])}
              disabled={saving}
            >
              Add Header
            </Button>
          </div>
        ) : null}

        {authMode === "oauth" ? (
          <div className="space-y-3">
            <TextField
              id="mcp-oauth-tenant"
              label="Microsoft Entra ID Tenant ID (optional)"
              placeholder="organizations, common, or tenant GUID"
              value={tenantId}
              onChange={(event) => setTenantId(event.currentTarget.value)}
              disabled={saving}
            />
            <TextField
              id="mcp-oauth-client-id"
              label="Client ID"
              placeholder={supportsDynamicRegistration ? "Optional (dynamic registration)" : "Application (client) ID"}
              value={clientId}
              onChange={(event) => setClientId(event.currentTarget.value)}
              disabled={saving}
            />
            <TextField
              id="mcp-oauth-scopes"
              label="Scopes"
              placeholder="499b84ac-1321-427f-aa17-267ca6975798/.default offline_access"
              value={scopesText}
              onChange={(event) => setScopesText(event.currentTarget.value)}
              disabled={saving}
            />

            <SettingsFieldRow
              title="Callback Redirect URI"
              content={<CodeValue value={redirectUriOverride.trim() || defaultCallbackUrl} />}
            />

            <div className="space-y-2">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => setShowAdvancedOAuth((current) => !current)}
              >
                {showAdvancedOAuth ? "Hide Advanced OAuth" : "Show Advanced OAuth"}
              </Button>
              <Collapsible open={showAdvancedOAuth}>
                <div className="space-y-3 pt-2">
                  <TextField
                    id="mcp-oauth-client-secret"
                    label={server?.oauth?.hasClientSecret ? "Client Secret (leave blank to keep)" : "Client Secret (optional)"}
                    type="password"
                    value={clientSecret}
                    onChange={(event) => {
                      setClientSecret(event.currentTarget.value);
                      if (event.currentTarget.value) setClearClientSecret(false);
                    }}
                    disabled={saving}
                    {...PASSWORD_INPUT_PROPS}
                  />
                  {server?.oauth?.hasClientSecret ? (
                    <CheckboxField
                      id="mcp-oauth-clear-secret"
                      label="Remove stored client secret"
                      checked={clearClientSecret}
                      onChange={(event) => {
                        setClearClientSecret(event.currentTarget.checked);
                        if (event.currentTarget.checked) setClientSecret("");
                      }}
                      disabled={saving}
                    />
                  ) : null}
                  <TextField
                    id="mcp-oauth-auth-endpoint"
                    label="Authorization Endpoint"
                    type="url"
                    value={authorizationEndpoint}
                    onChange={(event) => setAuthorizationEndpoint(event.currentTarget.value)}
                    disabled={saving}
                  />
                  <TextField
                    id="mcp-oauth-token-endpoint"
                    label="Token Endpoint"
                    type="url"
                    value={tokenEndpoint}
                    onChange={(event) => setTokenEndpoint(event.currentTarget.value)}
                    disabled={saving}
                  />
                  <TextField
                    id="mcp-oauth-device-endpoint"
                    label="Device Authorization Endpoint"
                    type="url"
                    value={deviceAuthorizationEndpoint}
                    onChange={(event) => setDeviceAuthorizationEndpoint(event.currentTarget.value)}
                    disabled={saving}
                  />
                  <TextField
                    id="mcp-oauth-resource"
                    label="Resource Indicator"
                    type="url"
                    value={resource}
                    onChange={(event) => setResource(event.currentTarget.value)}
                    disabled={saving}
                  />
                  <TextField
                    id="mcp-oauth-redirect-override"
                    label="Redirect URI Override (optional)"
                    type="url"
                    placeholder={defaultCallbackUrl}
                    value={redirectUriOverride}
                    onChange={(event) => setRedirectUriOverride(event.currentTarget.value)}
                    disabled={saving}
                  />
                </div>
              </Collapsible>
            </div>
          </div>
        ) : null}
      </form>
    </Modal>
  );
}
