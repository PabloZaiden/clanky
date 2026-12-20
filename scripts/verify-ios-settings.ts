import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

const [app, mode, ...extra] = process.argv.slice(2);
if (!app?.trim() || extra.length || (mode !== undefined && mode !== "--app-store")) {
  throw new Error("Usage: bun scripts/verify-ios-settings.ts /path/to/Clanky.app [--app-store]");
}
const privacy = join(app, "PrivacyInfo.xcprivacy");
if (!(await readFile(privacy)).equals(await readFile("native/Shared/PrivacyInfo.xcprivacy"))) {
  throw new Error("The iOS privacy manifest does not match the checked-out source.");
}
if ((await readdir(app)).includes("Settings.bundle")) {
  throw new Error("The iOS app must not contain the obsolete frontend Settings bundle.");
}
const child = Bun.spawn(["python3", "-c", `
import json, plistlib, sys
values = []
for path in sys.argv[1:]:
    with open(path, "rb") as stream:
        values.append(plistlib.load(stream))
print(json.dumps(values))
`, join(app, "Info.plist"), privacy], { stdout: "pipe", stderr: "inherit" });
const text = await new Response(child.stdout).text();
if (await child.exited !== 0) throw new Error("Unable to read the iOS bundle metadata or privacy manifest.");
const [info] = z.tuple([
  z.record(z.string(), z.unknown()),
  z.object({
    NSPrivacyTracking: z.literal(false),
    NSPrivacyTrackingDomains: z.tuple([]),
    NSPrivacyCollectedDataTypes: z.tuple([]),
    NSPrivacyAccessedAPITypes: z.tuple([z.object({
      NSPrivacyAccessedAPIType: z.literal("NSPrivacyAccessedAPICategoryUserDefaults"),
      NSPrivacyAccessedAPITypeReasons: z.tuple([z.literal("CA92.1")]),
    })]),
  }),
]).parse(JSON.parse(text));
if ("ClankyFrontendUpdates" in info) {
  throw new Error("The iOS Info.plist must not contain the obsolete ClankyFrontendUpdates key.");
}
const shortcuts = z.array(z.object({
  UIApplicationShortcutItemType: z.string(),
  UIApplicationShortcutItemTitle: z.string(),
  UIApplicationShortcutItemIconSymbolName: z.string().optional(),
})).parse(info["UIApplicationShortcutItems"]);
if (!shortcuts.some((item) => item.UIApplicationShortcutItemType === "start-live-voice")) {
  throw new Error("The iOS Info.plist must declare the start-live-voice Home Screen Quick Action.");
}
