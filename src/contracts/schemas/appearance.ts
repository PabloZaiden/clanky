import { createAppearanceCatalog, WEBAPP_THEMES } from "@pablozaiden/webapp/contracts";

export const CLANKY_APPEARANCE = {
  allowCustomCss: true,
  themes: WEBAPP_THEMES.map(theme => theme.id === "original" ? { id: "clanky", name: "Clanky" } : theme),
};

const catalog = createAppearanceCatalog(CLANKY_APPEARANCE);
export const AppearancePreferenceSchema = catalog.schema;
export const DEFAULT_APPEARANCE = catalog.defaultPreference;
