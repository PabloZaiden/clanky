import { X509Certificate } from "node:crypto";
import { resolve } from "node:path";
import type { WebAppCliCommandDefinition } from "@/platform/cli";
import { configureControllerTls } from "../core/controller-tls";
import { readControllerTlsIdentity } from "../persistence/controller-tls";
import { readStoredServerConfiguration } from "../persistence/server-configuration";
import { importSqliteDatabase } from "../persistence/sqlite-import";
import type { ClankyCliContext } from "./mesh";

export function createControllerCommand(): WebAppCliCommandDefinition<ClankyCliContext> {
  return {
    description: "Manage Controller HTTPS and offline database import.",
    usage: [
      "controller tls enable --endpoint HTTPS_ORIGIN",
      "controller tls rotate [--endpoint HTTPS_ORIGIN]",
      "controller tls disable",
      "controller tls export",
      "controller tls status",
      "controller database import-sqlite --source-dir DIR",
      "",
      "Configuration applies on the next explicit controller restart.",
      "Rotation replaces TLS trust: re-enroll workers and replace browser trust.",
    ].join("\n"),
    async handler(context) {
      const [category, operation, ...args] = context.args;
      if (category === "database") {
        if (operation !== "import-sqlite" || args.length !== 2 || args[0] !== "--source-dir" || !args[1]?.trim()) {
          throw new Error("Use controller database import-sqlite --source-dir DIR.");
        }
        const url = context.environment["CLANKY_DATABASE_URL"];
        if (url === undefined) throw new Error("Set CLANKY_DATABASE_URL to the empty PostgreSQL target database.");
        await importSqliteDatabase(resolve(args[1]), url);
        return { exitCode: 0, output: "SQLite data imported into PostgreSQL. The source copy was not changed." };
      }
      if (category !== "tls" || !["enable", "rotate", "disable", "export", "status"].includes(operation ?? "")) {
        throw new Error("Use controller tls <enable|rotate|disable|export|status>.");
      }
      let endpoint: string | undefined;
      if (args.length) {
        if (!["enable", "rotate"].includes(operation!) || args.length !== 2 || args[0] !== "--endpoint" || !args[1]) {
          throw new Error("Only enable/rotate accept --endpoint HTTPS_ORIGIN.");
        }
        endpoint = args[1];
      }
      if (operation === "export" || operation === "status") {
        const enabled = (await readStoredServerConfiguration()).config.serve?.options?.["managed-tls"] === true;
        const identity = operation === "export" || enabled ? await readControllerTlsIdentity() : null;
        if (operation === "export") {
          if (!identity) throw new Error("Managed controller TLS is not initialized.");
          context.stdout.write(identity.certificate);
        } else {
          context.stdout.write(`${JSON.stringify({
            enabled,
            endpoint: identity?.endpoint ?? null,
            certificate: identity?.certificate ?? null,
            fingerprint: identity?.fingerprint ?? null,
            notBefore: identity ? new Date(new X509Certificate(identity.certificate).validFrom).toISOString() : null,
            notAfter: identity ? new Date(new X509Certificate(identity.certificate).validTo).toISOString() : null,
          })}\n`);
        }
        return { exitCode: 0 };
      }
      if (operation === "enable" && !endpoint) throw new Error("controller tls enable requires --endpoint.");
      const identity = await configureControllerTls({
        enabled: operation !== "disable",
        endpoint,
        rotate: operation === "rotate",
      });
      context.stderr.write("Restart the controller explicitly to apply this change; active connections will be interrupted.\n");
      if (operation === "rotate") context.stderr.write("TLS trust was replaced. Re-enroll workers and replace browser certificate trust.\n");
      context.stdout.write(`${JSON.stringify({
        enabled: operation !== "disable",
        endpoint: identity?.endpoint ?? null,
        fingerprint: identity?.fingerprint ?? null,
        restartRequired: true,
      })}\n`);
      return { exitCode: 0 };
    },
  };
}
