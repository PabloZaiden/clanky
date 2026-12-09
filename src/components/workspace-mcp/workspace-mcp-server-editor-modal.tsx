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
  WorkspaceMcpTransport,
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

/**
 * Splits a shell-like arguments string into argv tokens, supporting single and
 * double quotes so paths containing spaces round-trip cleanly.
 */
function parseCommandArgs(raw: string): string[] {
  const args: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let tokenStarted = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (quote === '"' && ch === "\\" && i + 1 < raw.length && (raw[i + 1] === '"' || raw[i + 1] === "\\")) {
        current += raw[i + 1]!;
        i += 1;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      tokenStarted = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (tokenStarted) {
        args.push(current);
        current = "";
        tokenStarted = false;
      }
      continue;
    }
    current += ch;
    tokenStarted = true;
  }
  if (tokenStarted) {
    args.push(current);
  }
  return args;
}

function formatCommandArgs(args: readonly string[] | undefined): string {
  if (!args || args.length === 0) return "";
  return args
    .map((arg) => (/[\s"']/.test(arg) ? `"${arg.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"` : arg))
    .join(" ");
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

  const [transport, setTransport] = useState<WorkspaceMcpTransport>("http");
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [authMode, setAuthMode] = useState<WorkspaceMcpAuthMode>("oauth");

  // Local stdio fields
  const [command, setCommand] = useState("");
  const [argsText, setArgsText] = useState("");
  const [cwd, setCwd] = useState("");
  const [envRows, setEnvRows] = useState<CustomHeaderRow[]>([]);

  // OAuth fields
  const [legacyTenantId, setLegacyTenantId] = useState("");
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
      const serverTransport: WorkspaceMcpTransport = server.transport ?? "http";
      const hasManualOAuth = serverTransport === "http" && server.authMode === "oauth" && Boolean(
        server.oauth?.clientId
        || server.oauth?.hasClientSecret
        || server.oauth?.redirectUri
        || (!server.oauth?.supportsDynamicRegistration && !server.hasCredentials),
      );
      setTransport(serverTransport);
      setName(server.name);
      setUrl(server.url);
      setEnabled(server.enabled);
      setAuthMode(server.authMode);
      setCommand(server.stdio?.command ?? "");
      setArgsText(formatCommandArgs(server.stdio?.args));
      setCwd(server.stdio?.cwd ?? "");
      setEnvRows(
        server.stdio?.envVarNames && server.stdio.envVarNames.length > 0
          ? server.stdio.envVarNames.map((envName) => makeHeaderRow(envName, ""))
          : [],
      );
      setLegacyTenantId(server.oauth?.tenantId ?? "");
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
      setShowAdvancedOAuth(hasManualOAuth);
      setBasicUsername(server.basicUsername ?? "");
      setHeaderRows(
        server.customHeaderNames && server.customHeaderNames.length > 0
          ? server.customHeaderNames.map((headerName) => makeHeaderRow(headerName, ""))
          : [makeHeaderRow()],
      );
    } else {
      setTransport("http");
      setName("");
      setUrl("");
      setEnabled(true);
      setAuthMode("oauth");
      setCommand("");
      setArgsText("");
      setCwd("");
      setEnvRows([]);
      setLegacyTenantId("");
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
      setShowAdvancedOAuth(false);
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
      setLegacyTenantId("");
      setIssuer(result.issuer ?? "");
      setAuthorizationEndpoint(result.authorizationEndpoint ?? "");
      setTokenEndpoint(result.tokenEndpoint ?? "");
      setDeviceAuthorizationEndpoint(result.deviceAuthorizationEndpoint ?? "");
      setRegistrationEndpoint(result.registrationEndpoint ?? "");
      setResource(result.resource ?? "");
      if (result.scopesSupported && result.scopesSupported.length > 0) {
        if (!scopesText.trim() || trimmedUrl !== server?.url) {
          setScopesText(result.scopesSupported.join(" "));
        }
      }
      setSupportsDeviceCode(result.supportsDeviceCode);
      setSupportsDynamicRegistration(result.supportsDynamicRegistration);
      if (
        result.authRequired
        && result.recommendedAuthMode === "oauth"
        && !result.supportsDynamicRegistration
      ) {
        setShowAdvancedOAuth(true);
      }
      toast.success("MCP server metadata discovered.");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setDiscovering(false);
    }
  }

  function buildCreateOAuthPayload(): CreateWorkspaceMcpServerRequest["oauth"] {
    if (authMode !== "oauth") return undefined;
    const oauth: NonNullable<CreateWorkspaceMcpServerRequest["oauth"]> = {};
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
    if (supportsDeviceCode || deviceAuthorizationEndpoint.trim()) oauth.supportsDeviceCode = true;
    if (supportsDynamicRegistration) oauth.supportsDynamicRegistration = true;
    return oauth;
  }

  function buildUpdateOAuthPayload(): UpdateWorkspaceMcpServerRequest["oauth"] {
    if (authMode !== "oauth") return null;
    const hasExplicitEndpoints = Boolean(authorizationEndpoint.trim() || tokenEndpoint.trim());
    const preservedTenantId = hasExplicitEndpoints ? null : (legacyTenantId.trim() || null);
    const oauth: NonNullable<UpdateWorkspaceMcpServerRequest["oauth"]> = {
      tenantId: preservedTenantId,
      clientId: clientId.trim() || null,
      scopes: parseScopes(scopesText) ?? null,
      issuer: issuer.trim() || null,
      authorizationEndpoint: authorizationEndpoint.trim() || null,
      tokenEndpoint: tokenEndpoint.trim() || null,
      deviceAuthorizationEndpoint: deviceAuthorizationEndpoint.trim() || null,
      registrationEndpoint: registrationEndpoint.trim() || null,
      resource: resource.trim() || null,
      redirectUri: redirectUriOverride.trim() || null,
      supportsDeviceCode: Boolean(supportsDeviceCode || deviceAuthorizationEndpoint.trim() || preservedTenantId),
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
    if (transport === "stdio") {
      const env: Record<string, string> = {};
      const keptNames = new Set<string>();
      for (const row of envRows) {
        const key = row.name.trim();
        if (!key) continue;
        keptNames.add(key);
        if (row.value.length > 0) {
          env[key] = row.value;
        }
      }
      const removeEnvVarNames = isEditing && server.transport === "stdio"
        ? (server.stdio?.envVarNames ?? []).filter((existingName) => !keptNames.has(existingName))
        : [];
      const hasEnv = Object.keys(env).length > 0;
      const hasRemovals = removeEnvVarNames.length > 0;
      if (!hasEnv && !hasRemovals) return undefined;
      return {
        ...(hasEnv ? { env } : {}),
        ...(hasRemovals ? { removeEnvVarNames } : {}),
      };
    }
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
    if (transport === "stdio") {
      const trimmedCommand = command.trim();
      if (!trimmedName || !trimmedCommand) {
        setError("Enter both a server name and command.");
        return;
      }
      const parsedArgs = parseCommandArgs(argsText);
      const trimmedCwd = cwd.trim();
      const credentials = buildCredentialsPayload();
      const existingEnvNames = new Set(isEditing && server.transport === "stdio" ? (server.stdio?.envVarNames ?? []) : []);
      for (const row of envRows) {
        const key = row.name.trim();
        if (!key && row.value.length > 0) {
          setError("Enter a name for each environment variable.");
          return;
        }
        if (key && !existingEnvNames.has(key) && row.value.length === 0) {
          setError(`Enter a value for environment variable ${key}.`);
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
            transport: "stdio",
            enabled,
            stdio: {
              command: trimmedCommand,
              args: parsedArgs,
              cwd: trimmedCwd || null,
            },
            ...(credentials ? { credentials } : {}),
          };
          saved = await updateWorkspaceMcpServer(workspaceId, server.id, updatePayload);
          toast.success("MCP server updated.");
        } else {
          const createPayload: CreateWorkspaceMcpServerRequest = {
            name: trimmedName,
            transport: "stdio",
            enabled,
            authMode: "none",
            stdio: {
              command: trimmedCommand,
              ...(parsedArgs.length > 0 ? { args: parsedArgs } : {}),
              ...(trimmedCwd ? { cwd: trimmedCwd } : {}),
            },
            ...(credentials?.env ? { credentials: { env: credentials.env } } : {}),
          };
          saved = await createWorkspaceMcpServer(workspaceId, createPayload);
          toast.success("MCP server added.");
        }
        onSaved(saved, { startSignIn: false });
      } catch (failure) {
        setError(failure instanceof Error ? failure.message : String(failure));
      } finally {
        setSaving(false);
      }
      return;
    }

    const trimmedUrl = url.trim();
    if (!trimmedName || !trimmedUrl) {
      setError("Enter both a server name and URL.");
      return;
    }

    const credentials = buildCredentialsPayload();
    const requiresFreshCredentials = !isEditing || server.transport !== "http" || server.authMode !== authMode;
    if (requiresFreshCredentials) {
      if (authMode === "bearer" && !credentials?.bearerToken) {
        setError("Enter a bearer token.");
        return;
      }
      if (authMode === "basic_pat" && !credentials?.pat) {
        setError("Enter a password or personal access token.");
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
          transport: "http",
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
          transport: "http",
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
          {transport === "http" && authMode === "oauth" && workerReady ? (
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

        <SelectField
          id="mcp-server-transport"
          label="Transport"
          value={transport}
          onChange={(event) => {
            setTransport(event.currentTarget.value as WorkspaceMcpTransport);
            setError(null);
          }}
          disabled={saving || discovering}
        >
          <option value="http">Remote (HTTP)</option>
          <option value="stdio">Local (stdio)</option>
        </SelectField>

        {transport === "stdio" ? (
          <>
            <TextField
              id="mcp-server-name"
              label="Name"
              required
              maxLength={100}
              placeholder="My MCP Server"
              value={name}
              onChange={(event) => setName(event.currentTarget.value)}
              disabled={saving}
            />

            <TextField
              id="mcp-stdio-command"
              label="Command"
              required
              placeholder="npx"
              value={command}
              onChange={(event) => setCommand(event.currentTarget.value)}
              disabled={saving}
            />

            <TextField
              id="mcp-stdio-args"
              label="Arguments (optional)"
              placeholder="-y @modelcontextprotocol/server-filesystem ."
              value={argsText}
              onChange={(event) => setArgsText(event.currentTarget.value)}
              disabled={saving}
            />

            <TextField
              id="mcp-stdio-cwd"
              label="Working Directory (optional)"
              placeholder="Workspace directory"
              value={cwd}
              onChange={(event) => setCwd(event.currentTarget.value)}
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

            <div className="space-y-2">
              {envRows.map((row) => {
                const isExistingEnv = isEditing
                  && server.transport === "stdio"
                  && Boolean(server.stdio?.envVarNames?.includes(row.name.trim()));
                return (
                  <div key={row.id} className="flex flex-wrap items-end gap-2">
                    <div className="min-w-0 flex-1">
                      <TextField
                        label="Env Variable"
                        placeholder="API_TOKEN"
                        value={row.name}
                        onChange={(event) => setEnvRows((current) => current.map((item) => (
                          item.id === row.id ? { ...item, name: event.currentTarget.value } : item
                        )))}
                        disabled={saving}
                      />
                    </div>
                    <div className="min-w-0 flex-1">
                      <TextField
                        label={isExistingEnv ? "Value (leave blank to keep)" : "Value"}
                        type="password"
                        value={row.value}
                        onChange={(event) => setEnvRows((current) => current.map((item) => (
                          item.id === row.id ? { ...item, value: event.currentTarget.value } : item
                        )))}
                        disabled={saving}
                        {...PASSWORD_INPUT_PROPS}
                      />
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => setEnvRows((current) => current.filter((item) => item.id !== row.id))}
                      disabled={saving}
                    >
                      Remove
                    </Button>
                  </div>
                );
              })}
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => setEnvRows((current) => [...current, makeHeaderRow()])}
                disabled={saving}
              >
                Add Environment Variable
              </Button>
            </div>
          </>
        ) : (
          <>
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
                {discovery.authRequired
                  && discovery.recommendedAuthMode === "oauth"
                  && !discovery.supportsDynamicRegistration ? (
                  <Badge variant="warning" appearance="text">Client ID required</Badge>
                ) : null}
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
              placeholder="My MCP Server"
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

            <SelectField
              id="mcp-server-auth-mode"
              label="Authentication"
              value={authMode}
              onChange={(event) => setAuthMode(event.currentTarget.value as WorkspaceMcpAuthMode)}
              disabled={saving}
            >
              <option value="oauth">OAuth</option>
              <option value="none">None</option>
              <option value="bearer">Bearer Token</option>
              <option value="basic_pat">Basic Auth</option>
              <option value="custom_headers">Custom Headers</option>
            </SelectField>

            {authMode === "basic_pat" ? (
              <div className="space-y-3">
                <TextField
                  id="mcp-basic-username"
                  label="Username (optional)"
                  value={basicUsername}
                  onChange={(event) => setBasicUsername(event.currentTarget.value)}
                  disabled={saving}
                  autoComplete="off"
                />
                <TextField
                  id="mcp-basic-pat"
                  label={isEditing && server.hasCredentials ? "Password / Token (leave blank to keep)" : "Password / Token"}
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
                      id="mcp-oauth-client-id"
                      label="Client ID"
                      placeholder={supportsDynamicRegistration ? "Optional (dynamic registration)" : "OAuth client ID"}
                      value={clientId}
                      onChange={(event) => setClientId(event.currentTarget.value)}
                      disabled={saving}
                    />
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
                      id="mcp-oauth-scopes"
                      label="Scopes"
                      placeholder="openid profile offline_access"
                      value={scopesText}
                      onChange={(event) => setScopesText(event.currentTarget.value)}
                      disabled={saving}
                    />
                    <SettingsFieldRow
                      title="Callback Redirect URI"
                      content={<CodeValue value={redirectUriOverride.trim() || defaultCallbackUrl} />}
                    />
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
            ) : null}
          </>
        )}
      </form>
    </Modal>
  );
}
