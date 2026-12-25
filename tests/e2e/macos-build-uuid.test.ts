import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const UUID_HELPER = resolve(import.meta.dir, "../../scripts/macos-build-uuid.py");
const VALID_UUIDV8_HEX = "0123456789ab8cde8f0123456789abcd";
const VALID_UUIDV8_STR = "01234567-89ab-8cde-8f01-23456789abcd";
const STOCK_UUIDV4_HEX = "11223344556647778899aabbccddeeff";
const OTHER_UUIDV8_HEX = "fedcba98765483219fedcba987654321";

function createMachOFixture(options: {
  lcUuidHex: string;
  payloadByte?: number;
  aotIdentityHex?: string;
}): Buffer {
  const headerSize = 32;
  const lcUuidSize = 24;
  const aotOffset = 512;
  const aotImageSize = 32_768;
  const totalSize = options.aotIdentityHex ? aotOffset + aotImageSize : 1024;
  const buf = Buffer.alloc(totalSize);

  // 64-bit little-endian Mach-O executable header with a single LC_UUID load command.
  buf.writeUInt32LE(0xfeedfacf, 0);
  buf.writeUInt32LE(0x0100000c, 4); // CPU_TYPE_ARM64
  buf.writeUInt32LE(0, 8);
  buf.writeUInt32LE(2, 12); // MH_EXECUTE
  buf.writeUInt32LE(1, 16); // ncmds
  buf.writeUInt32LE(lcUuidSize, 20); // sizeofcmds

  // LC_UUID (0x1B)
  buf.writeUInt32LE(0x1b, headerSize);
  buf.writeUInt32LE(lcUuidSize, headerSize + 4);
  Buffer.from(options.lcUuidHex, "hex").copy(buf, headerSize + 8);

  buf[256] = options.payloadByte ?? 0x42;

  if (options.aotIdentityHex) {
    buf.write("BUNAOT01", aotOffset, "latin1");
    buf.writeBigUInt64LE(0x123456789abcdef0n, aotOffset + 8); // stamp
    Buffer.from(options.aotIdentityHex, "hex").copy(buf, aotOffset + 16);
    buf.writeBigUInt64LE(BigInt(aotImageSize), aotOffset + 32); // size
    buf.writeBigUInt64LE(16_384n, aotOffset + 40); // codeOffset
  }

  return buf;
}

function runUuidHelper(args: string[]): { exitCode: number; stdout: string; stderr: string } {
  const result = Bun.spawnSync(["python3", UUID_HELPER, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: result.exitCode ?? -1,
    stdout: new TextDecoder().decode(result.stdout).trim(),
    stderr: new TextDecoder().decode(result.stderr).trim(),
  };
}

describe("scripts/macos-build-uuid.py", () => {
  test("rewrites non-AOT Mach-O executables deterministically and supports --set-uuid on carriers", () => {
    const dir = mkdtempSync(join(tmpdir(), "clanky-macos-uuid-non-aot-"));
    try {
      const first = join(dir, "first");
      const second = join(dir, "second");
      const original = createMachOFixture({ lcUuidHex: STOCK_UUIDV4_HEX, payloadByte: 1 });
      writeFileSync(first, original);

      const firstRun = runUuidHelper([first]);
      expect(firstRun.exitCode).toBe(0);
      expect(firstRun.stdout).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(readFileSync(first).subarray(40, 56).toString("hex")).toBe(firstRun.stdout.replaceAll("-", ""));
      const repeated = runUuidHelper([first]);
      expect(repeated.exitCode).toBe(0);
      expect(repeated.stdout).toBe(firstRun.stdout);

      writeFileSync(second, original);
      const identicalRun = runUuidHelper([second]);
      expect(identicalRun.exitCode).toBe(0);
      expect(identicalRun.stdout).toBe(firstRun.stdout);

      writeFileSync(second, createMachOFixture({ lcUuidHex: STOCK_UUIDV4_HEX, payloadByte: 2 }));
      const secondRun = runUuidHelper([second]);
      expect(secondRun.exitCode).toBe(0);
      expect(secondRun.stdout).not.toBe(firstRun.stdout);

      const explicitRun = runUuidHelper(["--set-uuid", VALID_UUIDV8_STR, first]);
      expect(explicitRun.exitCode).toBe(0);
      expect(explicitRun.stdout).toBe(VALID_UUIDV8_STR);
      expect(readFileSync(first).subarray(40, 56).toString("hex")).toBe(VALID_UUIDV8_HEX);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("preserves Bun AOT Mach-O executables with a matching UUIDv8 and rejects invalid AOT UUIDs", () => {
    const dir = mkdtempSync(join(tmpdir(), "clanky-macos-uuid-aot-"));
    try {
      const validAot = join(dir, "valid-aot");
      const validBytes = createMachOFixture({ lcUuidHex: VALID_UUIDV8_HEX, aotIdentityHex: VALID_UUIDV8_HEX });
      writeFileSync(validAot, validBytes);

      const verified = runUuidHelper([validAot]);
      expect(verified.exitCode).toBe(0);
      expect(verified.stdout).toBe(VALID_UUIDV8_STR);
      expect(readFileSync(validAot).equals(validBytes)).toBe(true);

      const overwriteAttempt = runUuidHelper(["--set-uuid", VALID_UUIDV8_STR, validAot]);
      expect(overwriteAttempt.exitCode).not.toBe(0);
      expect(overwriteAttempt.stderr).toContain("Refusing to overwrite LC_UUID on a Bun AOT executable");

      const stockUuidAot = join(dir, "stock-uuid-aot");
      writeFileSync(stockUuidAot, createMachOFixture({ lcUuidHex: STOCK_UUIDV4_HEX, aotIdentityHex: STOCK_UUIDV4_HEX }));
      const stockResult = runUuidHelper([stockUuidAot]);
      expect(stockResult.exitCode).not.toBe(0);
      expect(stockResult.stderr).toContain("non-content-derived Mach-O UUID");

      const mismatchedAot = join(dir, "mismatched-aot");
      writeFileSync(mismatchedAot, createMachOFixture({ lcUuidHex: VALID_UUIDV8_HEX, aotIdentityHex: OTHER_UUIDV8_HEX }));
      const mismatchResult = runUuidHelper([mismatchedAot]);
      expect(mismatchResult.exitCode).not.toBe(0);
      expect(mismatchResult.stderr).toContain("does not match the embedded Bun AOT image identity");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
