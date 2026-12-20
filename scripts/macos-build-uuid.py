#!/usr/bin/env python3
"""Assign or verify content-derived Mach-O UUIDs. Immediately re-sign modified executables."""
import argparse
import hashlib
from pathlib import Path
import struct
import uuid

BUN_AOT_MAGIC = b"BUNAOT01"
BUN_AOT_MIN_ALIGNMENT = 512
BUN_AOT_MIN_PAGE_SIZE = 16384
BUN_AOT_PREFIX_SIZE = 48


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def is_content_derived_uuidv8(value):
    return (
        len(value) == 16
        and any(value)
        and (value[6] & 0xF0) == 0x80
        and (value[8] & 0xC0) == 0x80
    )


def find_bun_aot_images(image):
    raw = bytes(image)
    found = []
    at = raw.find(BUN_AOT_MAGIC)
    while at >= 0:
        if at % BUN_AOT_MIN_ALIGNMENT == 0 and at + BUN_AOT_PREFIX_SIZE <= len(raw):
            size, code_offset = struct.unpack_from("<QQ", raw, at + 32)
            if (
                size > 0
                and size % BUN_AOT_MIN_PAGE_SIZE == 0
                and code_offset > 0
                and code_offset % BUN_AOT_MIN_PAGE_SIZE == 0
                and code_offset < size
                and at + size <= len(raw)
            ):
                found.append((at, raw[at + 16:at + 32]))
        at = raw.find(BUN_AOT_MAGIC, at + 1)
    return found


def image_ranges(data):
    if data[:4] == b"\xcf\xfa\xed\xfe":
        return [(0, len(data))]
    formats = {
        b"\xca\xfe\xba\xbe": (">", "IIIII"), b"\xbe\xba\xfe\xca": ("<", "IIIII"),
        b"\xca\xfe\xba\xbf": (">", "IIQQII"), b"\xbf\xba\xfe\xca": ("<", "IIQQII"),
    }
    require(data[:4] in formats and len(data) >= 8, "Expected a 64-bit Mach-O executable")
    endian, layout = formats[data[:4]]
    count = struct.unpack_from(endian + "I", data, 4)[0]
    entry_size = struct.calcsize(endian + layout)
    header_end = 8 + count * entry_size
    require(count > 0 and header_end <= len(data), "Invalid universal Mach-O header")
    ranges = []
    for index in range(count):
        _, _, start, size, *_ = struct.unpack_from(endian + layout, data, 8 + index * entry_size)
        require(size >= 32 and header_end <= start <= len(data) - size, "Invalid Mach-O slice range")
        ranges.append((start, size))
    ordered = sorted(ranges)
    require(all(start + size <= following for (start, size), (following, _) in zip(ordered, ordered[1:])),
            "Overlapping Mach-O slices")
    return ranges


def inspect_macho_slice(image):
    require(len(image) >= 32 and image[:4] == b"\xcf\xfa\xed\xfe", "Expected a 64-bit Mach-O slice")
    require(struct.unpack_from("<I", image, 12)[0] == 2, "Expected a Mach-O executable")
    count, commands_size = struct.unpack_from("<II", image, 16)
    commands_end = 32 + commands_size
    require(commands_end <= len(image), "Truncated Mach-O load commands")
    offset = 32
    uuid_offset = None
    signature = None
    replacements = []
    for _ in range(count):
        require(offset + 8 <= commands_end, "Truncated Mach-O load command")
        command, size = struct.unpack_from("<II", image, offset)
        require(size >= 8 and offset + size <= commands_end, "Invalid Mach-O load command size")
        if command == 0x1B:  # LC_UUID
            require(size == 24 and uuid_offset is None, "Missing or duplicate Mach-O UUID data")
            uuid_offset = offset + 8
            replacements.append((uuid_offset, 16, bytes(16)))
        elif command == 0x1D:  # LC_CODE_SIGNATURE
            require(size == 16 and signature is None, "Invalid or duplicate Mach-O code signature")
            signature = struct.unpack_from("<II", image, offset + 8)
            replacements.append((offset + 8, 8, bytes(8)))
        elif command == 0x19:  # LC_SEGMENT_64
            require(size >= 72, "Truncated Mach-O segment")
            if bytes(image[offset + 8:offset + 24]).rstrip(b"\0") == b"__LINKEDIT":
                # codesign adjusts these sizes when replacing the excluded signature blob.
                replacements.extend([(offset + 32, 8, bytes(8)), (offset + 48, 8, bytes(8))])
        offset += size
    require(offset == commands_end and uuid_offset is not None, "Missing UUID or invalid Mach-O commands")
    if signature:
        start, size = signature
        require(size > 0 and commands_end <= start <= len(image) - size, "Invalid Mach-O signature range")
        replacements.append((start, size, b""))
    return uuid_offset, bytes(image[uuid_offset:uuid_offset + 16]), replacements


def content_uuid(image):
    uuid_offset, _, replacements = inspect_macho_slice(image)
    digest = hashlib.sha256()
    cursor = 0
    for start, size, replacement in sorted(replacements):
        require(cursor <= start, "Overlapping Mach-O hash ranges")
        digest.update(image[cursor:start])
        digest.update(replacement)
        cursor = start + size
    digest.update(image[cursor:])
    value = bytearray(digest.digest()[:16])
    value[6] = (value[6] & 0x0F) | 0x80  # UUIDv8: content-derived SHA-256.
    value[8] = (value[8] & 0x3F) | 0x80
    return uuid_offset, bytes(value)


def rewrite_build_uuids(path, explicit_uuid=None):
    require(not path.is_symlink(), "Refusing to modify a symlink")
    if explicit_uuid is not None:
        explicit_bytes = uuid.UUID(explicit_uuid).bytes
        require(is_content_derived_uuidv8(explicit_bytes), "Explicit Mach-O UUID must be a non-zero UUIDv8")
    else:
        explicit_bytes = None
    data = path.read_bytes()
    updates = []
    values = []
    for start, size in image_ranges(data):
        image = memoryview(data)[start:start + size]
        uuid_offset, current_uuid, _ = inspect_macho_slice(image)
        aot_images = find_bun_aot_images(image)
        if explicit_bytes is not None:
            require(
                not aot_images,
                "Refusing to overwrite LC_UUID on a Bun AOT executable; assign the carrier UUID before AOT compilation",
            )
            value = explicit_bytes
        elif aot_images:
            # Bun 1.5 AOT binds the compiled image identity and stamp to the carrier's LC_UUID at build time.
            require(len(aot_images) == 1, "Expected a single Bun AOT image per Mach-O slice")
            _, aot_identity = aot_images[0]
            require(
                current_uuid == aot_identity,
                "Mach-O LC_UUID does not match the embedded Bun AOT image identity; rebuild with a pre-assigned carrier UUID",
            )
            require(
                is_content_derived_uuidv8(current_uuid),
                "Bun AOT executable carries a non-content-derived Mach-O UUID; assign a UUIDv8 carrier before AOT compilation",
            )
            value = current_uuid
        else:
            _, value = content_uuid(image)
        values.append(value)
        if current_uuid != value:
            updates.append((start + uuid_offset, value))
    if updates:
        with path.open("r+b") as output:
            for offset, value in updates:
                output.seek(offset)
                output.write(value)
    return [str(uuid.UUID(bytes=value)) for value in values]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--set-uuid",
        dest="explicit_uuid",
        help="Write a precomputed content-derived UUIDv8 into a non-AOT carrier Mach-O executable before compilation.",
    )
    parser.add_argument("executable", type=Path)
    arguments = parser.parse_args()
    for value in rewrite_build_uuids(arguments.executable, explicit_uuid=arguments.explicit_uuid):
        print(value)


if __name__ == "__main__":
    main()
