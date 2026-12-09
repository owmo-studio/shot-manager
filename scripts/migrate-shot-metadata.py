#!/usr/bin/env python3
"""Offline, one-time migration. Only JSON records are read and replaced."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import tempfile
import time

RANK = {None: None, "preferred": "preferred", "usable": "approved", "low": "fallback"}
FIELDS = ("identity", "project", "scene", "notes", "tags", "sequence", "shot", "take", "camera", "rank")
CAMERAS = ("", "A", "B", "C", "S")


def encoded(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()


def transform(data):
    if any(k in data for k in ("sequence", "shot", "take", "rank")):
        if not all(k in data for k in FIELDS) or any(k in data for k in ("group", "rating")):
            raise ValueError("Mixed or incomplete metadata schema")
        if data["camera"] not in CAMERAS or data["rank"] not in RANK.values():
            raise ValueError("Unsupported Camera or Rank")
        return False
    if not all(k in data for k in FIELDS[:5]):
        raise ValueError("Missing required shot attributes")
    group = data.pop("group", "")
    camera = data.get("camera", "")
    rating = data.pop("rating", None)
    if camera not in CAMERAS or rating not in RANK or not isinstance(group, str):
        raise ValueError("Unsupported Camera, Group or Quality: " + repr((camera, group, rating)))
    data.update(sequence="", shot=group, take=None, camera=camera, rank=RANK[rating])
    return True


def convert(document, path, profile):
    if not profile:
        if document["id"] != path.name[:64] or document["fingerprint"]["value"] != document["id"]:
            raise ValueError("Fingerprint mismatch: " + path.name)
        return transform(document)
    if path.name == "catalogue.json":
        changed = False
        for row in document["entries"]:
            changed |= transform(row["metadata"])
        return changed
    if document["version"] not in (8, 9):
        raise ValueError("Expected an RC24 draft cache")
    changed = document["version"] != 9
    document["version"] = 9
    for draft in document["drafts"].values():
        changed |= transform(draft["data"])
        baseline = draft.get("libraryBaseline")
        if baseline is not None and transform(baseline):
            changed = True
            receipt = draft.get("ingestion")
            if receipt and receipt.get("thumbnailDigest"):
                attrs = {key: baseline[key] for key in FIELDS}
                receipt["signature"] = hashlib.sha256(encoded([attrs, receipt["thumbnailDigest"]])).hexdigest()
    return changed


def identity(info):
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns


def read_regular(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        before = os.fstat(fd)
        if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1:
            raise ValueError("Not a single regular file: " + str(path))
        raw = stream.read()
        if identity(before) != identity(path.lstat()) or len(raw) != before.st_size:
            raise RuntimeError("Record changed during read: " + str(path))
        return raw, before


def checked_dir(path):
    if not path.is_absolute() or path.resolve(strict=True) != path or not path.is_dir():
        raise ValueError("Expected a real absolute directory: " + str(path))
    if path.parts[1:2] == ("Volumes",) and not os.path.ismount(Path(*path.parts[:3])):
        raise RuntimeError("Volume not mounted: " + str(path))
    return identity(path.stat())[:2]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    where = parser.add_mutually_exclusive_group(required=True)
    where.add_argument("--library", type=Path)
    where.add_argument("--profile", type=Path, help="Shot Manager Cache directory on this Mac")
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--backup-parent", type=Path, help="Existing folder for a new JSON-only backup")
    args = parser.parse_args()
    root = args.profile or args.library
    root_key = checked_dir(root)
    if args.profile:
        paths = [root / name for name in ("metadata.json", "catalogue.json") if os.path.lexists(root / name)]
    else:
        paths = sorted(p for p in root.iterdir() if re.fullmatch(r"[0-9a-f]{64}\.metadata\.json", p.name))
        for p in root.iterdir():
            if re.fullmatch(r"[0-9a-f]{64}\.(processing|analyzing|transcribing)\.json", p.name):
                claim = json.loads(read_regular(p)[0]).get("claim") or {}
                if claim.get("until", 0) > time.time() * 1000:
                    raise RuntimeError("Worker still processing: " + p.name)
    plan = []
    for p in paths:
        raw, info = read_regular(p)
        record = json.loads(raw)
        if convert(record, p, bool(args.profile)):
            plan.append((p, raw, info, encoded(record) + b"\n"))
    print(f"{len(paths)} records reviewed; {len(plan)} to migrate.", flush=True)
    if not args.apply or not plan:
        return
    if not args.backup_parent:
        parser.error("--apply requires --backup-parent")
    backup_root = args.backup_parent
    backup_key = checked_dir(backup_root)
    if root == backup_root or root in backup_root.parents:
        raise ValueError("Keep backups outside the migrated directory")
    backup = Path(tempfile.mkdtemp(prefix="shot-metadata-backup-", dir=backup_root))
    for p, raw, _, _ in plan:
        if checked_dir(backup_root) != backup_key:
            raise RuntimeError("Backup directory changed")
        with (backup / p.name).open("xb") as stream:
            stream.write(raw)
            stream.flush()
            os.fsync(stream.fileno())
        if (backup / p.name).read_bytes() != raw:
            raise RuntimeError("Backup verification failed")
    print("Verified backup:", backup, flush=True)
    for p, raw, info, new in plan:
        if checked_dir(root) != root_key:
            raise RuntimeError("Library or cache directory changed")
        with tempfile.NamedTemporaryFile(prefix=".shot-migrate-", dir=root, delete=False) as staged:
            tmp = Path(staged.name)
            try:
                staged.write(new)
                staged.flush()
                os.fchmod(staged.fileno(), stat.S_IMODE(info.st_mode))
                os.fsync(staged.fileno())
                staged.close()
                current, before = read_regular(p)
                if current != raw or identity(before) != identity(info) or checked_dir(root) != root_key:
                    raise RuntimeError("Record changed before migration: " + str(p))
                if read_regular(tmp)[0] != new:
                    raise RuntimeError("Staged data did not verify")
                os.replace(tmp, p)
                if read_regular(p)[0] != new:
                    raise RuntimeError("Published data did not verify: " + str(p))
            finally:
                if checked_dir(root) == root_key:
                    tmp.unlink(missing_ok=True)
    print(f"{len(plan)} migrated and verified.", flush=True)


if __name__ == "__main__":
    main()
