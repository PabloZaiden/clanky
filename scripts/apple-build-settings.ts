export async function readXcodeBuildSettings(configuration: "Debug" | "Release", sdk: "macosx" | "iphoneos") {
  const project = await Bun.file("native/Clanky.xcodeproj/project.pbxproj").text();
  const configurationPattern = new RegExp(
    `isa = XCBuildConfiguration;\\s*(?:baseConfigurationReference = [A-F0-9]+;\\s*)?buildSettings = \\{([^{}]*)\\};\\s*name = ${configuration};`,
    "g",
  );
  const configurations = [...project.matchAll(configurationPattern)].map(match => match[1]!);
  const common = configurations[0];
  const sdkPattern = new RegExp(`\\bSDKROOT = ${sdk};`);
  const target = configurations.find(settings => sdkPattern.test(settings));
  if (!common || !target) throw new Error(`Unable to read the Xcode ${configuration} Apple configuration.`);
  const inheritedSettings = `${target}\n${common}`;
  return (name: string) => {
    const pattern = new RegExp(`^\\s*${name} = ([^;]+);`, "m");
    const value = inheritedSettings.match(pattern)?.[1]?.trim();
    if (!value) throw new Error(`Missing Xcode build setting: ${name}`);
    return value.replace(/^"(.*)"$/, "$1");
  };
}
