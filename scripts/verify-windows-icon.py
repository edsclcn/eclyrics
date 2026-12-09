#!/usr/bin/env python3
"""Verify that a Windows executable embeds every frame from its configured ICO."""

from __future__ import annotations

import argparse
import hashlib
import struct
import sys
from collections import Counter, defaultdict
from pathlib import Path

import pefile

ICO_HEADER = struct.Struct("<HHH")
ICO_ENTRY = struct.Struct("<BBBBHHII")
GROUP_HEADER = struct.Struct("<HHH")
GROUP_ENTRY = struct.Struct("<BBBBHHIH")
RT_ICON = 3
RT_GROUP_ICON = 14
TAURI_APP_ICON_GROUP_ID = 32512


class IconVerificationError(ValueError):
    """The executable's icon resources do not match the configured ICO."""


def _frame_signature(width: int, height: int, bit_depth: int, payload: bytes) -> tuple:
    return (width or 256, height or 256, bit_depth, hashlib.sha256(payload).digest())


def _read_ico_frames(path: Path) -> Counter:
    data = path.read_bytes()
    if len(data) < ICO_HEADER.size:
        raise IconVerificationError("ICO header is truncated.")

    reserved, image_type, frame_count = ICO_HEADER.unpack_from(data)
    if reserved != 0 or image_type != 1 or frame_count == 0:
        raise IconVerificationError("Input is not a valid Windows ICO file.")

    directory_end = ICO_HEADER.size + frame_count * ICO_ENTRY.size
    if directory_end > len(data):
        raise IconVerificationError("ICO directory is truncated.")

    frames = Counter()
    for index in range(frame_count):
        entry_offset = ICO_HEADER.size + index * ICO_ENTRY.size
        width, height, _colors, _reserved, _planes, bit_depth, size, offset = (
            ICO_ENTRY.unpack_from(data, entry_offset)
        )
        end = offset + size
        if size == 0 or offset < directory_end or end > len(data):
            raise IconVerificationError(f"ICO frame {index} has invalid bounds.")
        frames[_frame_signature(width, height, bit_depth, data[offset:end])] += 1

    return frames


def _resource_data_entries(entry):
    data = getattr(entry, "data", None)
    directory = getattr(entry, "directory", None)
    if data is not None:
        yield data
    elif directory is not None:
        for child in directory.entries:
            yield from _resource_data_entries(child)


def _resource_payloads(pe: pefile.PE, resource_type: int) -> dict[int, list[bytes]]:
    root = getattr(pe, "DIRECTORY_ENTRY_RESOURCE", None)
    if root is None:
        raise IconVerificationError("Executable has no PE resource directory.")

    type_entry = next((entry for entry in root.entries if entry.id == resource_type), None)
    if type_entry is None or type_entry.directory is None:
        raise IconVerificationError(f"Executable is missing PE resource type {resource_type}.")

    payloads: dict[int, list[bytes]] = defaultdict(list)
    for named_entry in type_entry.directory.entries:
        resource_id = named_entry.id
        if resource_id is None:
            continue
        for data_entry in _resource_data_entries(named_entry):
            offset = data_entry.struct.OffsetToData
            size = data_entry.struct.Size
            payload = pe.get_data(offset, size)
            if len(payload) != size:
                raise IconVerificationError("Executable contains a truncated icon resource.")
            payloads[resource_id].append(payload)

    return payloads


def _group_frame_signatures(
    group_payload: bytes,
    icon_payloads: dict[int, list[bytes]],
    expected_frames: Counter,
) -> Counter:
    if len(group_payload) < GROUP_HEADER.size:
        raise IconVerificationError("Executable contains a truncated icon group.")

    reserved, image_type, frame_count = GROUP_HEADER.unpack_from(group_payload)
    if reserved != 0 or image_type != 1 or frame_count == 0:
        raise IconVerificationError("Executable contains an invalid icon group.")

    directory_end = GROUP_HEADER.size + frame_count * GROUP_ENTRY.size
    if directory_end > len(group_payload):
        raise IconVerificationError("Executable icon group directory is truncated.")

    frames = Counter()
    for index in range(frame_count):
        offset = GROUP_HEADER.size + index * GROUP_ENTRY.size
        width, height, _colors, _reserved, _planes, bit_depth, size, icon_id = (
            GROUP_ENTRY.unpack_from(group_payload, offset)
        )
        candidates = icon_payloads.get(icon_id, [])
        signature = next(
            (
                _frame_signature(width, height, bit_depth, candidate)
                for candidate in candidates
                if len(candidate) == size
                and _frame_signature(width, height, bit_depth, candidate) in expected_frames
            ),
            None,
        )
        if signature is None:
            raise IconVerificationError(f"Executable icon group references missing frame {icon_id}.")
        frames[signature] += 1

    return frames


def verify_icon(executable: Path, ico_path: Path) -> int:
    expected_frames = _read_ico_frames(ico_path)
    if not expected_frames:
        raise IconVerificationError("Configured ICO does not contain any frames.")

    pe = pefile.PE(str(executable), fast_load=False)
    try:
        icon_payloads = _resource_payloads(pe, RT_ICON)
        group_payloads = _resource_payloads(pe, RT_GROUP_ICON)
        complete_groups = []
        app_icon_groups = group_payloads.get(TAURI_APP_ICON_GROUP_ID, [])
        for group_payload in app_icon_groups:
            try:
                complete_groups.append(
                    _group_frame_signatures(group_payload, icon_payloads, expected_frames)
                )
            except IconVerificationError:
                continue

        if not any(frames == expected_frames for frames in complete_groups):
            raise IconVerificationError(
                "Tauri's app icon resource does not contain every frame from the configured ICO."
            )
    finally:
        pe.close()

    return sum(expected_frames.values())


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exe", required=True, type=Path, help="Built Windows application executable")
    parser.add_argument("--ico", required=True, type=Path, help="ICO generated from the approved logo")
    args = parser.parse_args()

    try:
        frame_count = verify_icon(args.exe, args.ico)
    except (OSError, pefile.PEFormatError, IconVerificationError, struct.error) as error:
        print(f"Windows icon verification failed: {error}", file=sys.stderr)
        return 1

    print(f"Verified {frame_count} generated ICO frames in {args.exe.name} PE resources.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
