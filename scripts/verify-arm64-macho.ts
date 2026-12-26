import { assertThinArm64MachO } from "./ios-build-upload";

const paths = process.argv.slice(2);
if (!paths.length) throw new Error("Usage: bun scripts/verify-arm64-macho.ts <executable> [...]");
for (const path of paths) {
  const header = new Uint8Array(await Bun.file(path).slice(0, 8).arrayBuffer());
  assertThinArm64MachO(header, path);
}
