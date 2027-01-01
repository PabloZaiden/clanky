/**
 * Manages the active Grok Build runtime connection and its owned collaborators.
 */

import type { BackendConnectionConfig } from "../types";
import { ClankyControlToolService } from "../clanky-control-tools";
import { HarnessError } from "../harness-errors";
import { HarnessEventHub } from "../harness-event-hub";
import { SecretCoordinator } from "../secret-coordinator";
import { GrokModelCatalog } from "./model-catalog";
import { GrokQuestionCoordinator } from "./question-coordinator";
import { GrokRuntime } from "./runtime";
import { GrokSessionService } from "./session-service";

export interface GrokServices {
  runtime: GrokRuntime;
  catalog: GrokModelCatalog;
  questions: GrokQuestionCoordinator;
  sessions: GrokSessionService;
  controlTools?: ClankyControlToolService;
}

export class GrokConnection {
  readonly events = new HarnessEventHub();
  private services?: GrokServices;
  private directory = "";
  private opening?: Promise<void>;
  private closing?: Promise<void>;

  isConnected(): boolean {
    return Boolean(this.services?.runtime.isOpen());
  }

  getDirectory(): string {
    return this.directory;
  }

  requireServices(): GrokServices {
    if (!this.services || !this.services.runtime.isOpen()) {
      throw new HarnessError("harness_transport_closed", "The native Grok backend is not connected.");
    }
    return this.services;
  }

  async connect(config: BackendConnectionConfig, signal?: AbortSignal): Promise<void> {
    if (config.mesh) {
      throw new HarnessError("harness_unsupported_feature", "Local Grok backend cannot run on a remote Mesh host directly.");
    }
    if (this.closing) await this.closing;
    if (this.opening) {
      await this.opening;
      return;
    }

    const run = (async () => {
      await this.teardown();
      signal?.throwIfAborted();

      const controlTools = config.controlTools
        ? ClankyControlToolService.create(config.control)
        : undefined;

      let runtime: GrokRuntime;
      try {
        runtime = await GrokRuntime.spawn({
          directory: config.directory,
          env: {
            ...config.env,
            ...config.managedEnvironment,
          },
          signal,
        });
      } catch (error) {
        controlTools?.close();
        throw error;
      }

      const catalog = new GrokModelCatalog(runtime.initializeResult._meta?.modelState);
      const questions = new GrokQuestionCoordinator(this.events);
      const secrets = new SecretCoordinator(this.events, config.workspaceSecrets);
      const sessions = new GrokSessionService(runtime, catalog, this.events, questions, {
        env: { ...config.env, ...config.managedEnvironment },
        controlTools,
        mcpServers: config.mcpServers,
        secrets,
      });

      runtime.onExit(() => {
        questions.cancelAll();
        this.events.closeAll();
      });

      this.directory = config.directory;
      this.services = { runtime, catalog, questions, sessions, controlTools };
    })();

    this.opening = run;
    try {
      await run;
    } finally {
      if (this.opening === run) this.opening = undefined;
    }
  }

  async disconnect(): Promise<void> {
    if (this.closing) {
      await this.closing;
      return;
    }
    const run = this.teardown();
    this.closing = run;
    try {
      await run;
    } finally {
      if (this.closing === run) this.closing = undefined;
    }
  }

  private async teardown(): Promise<void> {
    const current = this.services;
    this.services = undefined;
    if (!current) return;
    current.sessions.dispose();
    current.controlTools?.close();
    this.events.closeAll();
    await current.runtime.close();
  }
}
