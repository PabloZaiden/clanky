import { rollingVersionParts } from "./release-version";

export function linuxDesktopBuildVersion(version: string): string {
  const rolling = rollingVersionParts(version);
  // Keep the signed channel marker recognized by installed updaters.
  return rolling ? `${rolling.core}-main-${rolling.suffix}` : version;
}

export function linuxDesktopUpdateVersion(version: string, build: string | undefined): string {
  if (!build || !/^[1-9]\d{0,7}$/.test(build)) {
    throw new Error("Linux desktop signing and publication require a positive CLANKY_LINUX_UPDATE_BUILD of at most eight digits.");
  }
  return `${linuxDesktopBuildVersion(version)}+build.${build}`;
}
