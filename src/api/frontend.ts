/**
 * Public controller endpoint serving the static frontend package for native app
 * UI alignment (`GET`/`HEAD /api/frontend/*`).
 */

import { defineRoutes, notFound } from "@/platform/server";
import { excludeFromAllAutomation } from "./execution-automation";
import { getServerFrontendPackage, type FrontendPackage } from "@/frontend-package";

export const FRONTEND_PACKAGE_ROUTE_PREFIX = "/api/frontend";

export function createFrontendRoutes(options?: {
  getPackage?: () => Promise<FrontendPackage>;
}) {
  const getPackage = options?.getPackage ?? getServerFrontendPackage;
  return defineRoutes({
    [`${FRONTEND_PACKAGE_ROUTE_PREFIX}/*`]: {
      auth: "public",
      sameOrigin: "never",
      catalog: false,
      description: "Serve the controller-aligned static frontend package and integrity manifests.",
      tags: ["frontend"],
      operations: {
        GET: {
          automation: excludeFromAllAutomation("infrastructure", "Static frontend alignment package, not an app operation."),
        },
      },
      async GET(_req, ctx): Promise<Response> {
        const relativePath = ctx.params["*"] ?? "";
        if (!relativePath || relativePath.includes("..") || relativePath.includes("\\") || relativePath.includes("\0")) {
          return notFound();
        }
        const pkg = await getPackage();
        const file = pkg.files.get(relativePath);
        if (!file) {
          return notFound();
        }
        return new Response(file.content.slice(), {
          headers: {
            "content-type": file.contentType,
            "content-length": String(file.content.byteLength),
            "cache-control": "no-store",
          },
        });
      },
    },
  });
}

export const frontendRoutes = createFrontendRoutes();
