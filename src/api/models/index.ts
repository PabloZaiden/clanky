import { modelsRoutes } from "./models-routes";
import { preferencesRoutes } from "./preferences-routes";
import { sidebarPinsRoutes } from "./sidebar-pins-routes";

import { defineRoutes } from "@/platform/server";

export const modelsAndPreferencesRoutes = defineRoutes({
  ...modelsRoutes,
  ...preferencesRoutes,
  ...sidebarPinsRoutes,
});
