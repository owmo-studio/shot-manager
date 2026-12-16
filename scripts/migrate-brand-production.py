#!/usr/bin/env python3
"""Offline, one-time migration for 0.18: renames identity to brand and project to production
in each Library *.metadata.json. Quit Shot Manager on every Mac first.

Only the two top-level keys change, in place: every other byte of each file is kept. Without
--apply nothing is written. With --apply, every file to migrate is first copied into a new
folder under --backup-parent and verified, then each file is replaced through a staged copy
in the Library and read back. --verify BACKUP compares the Library with such a backup.
"""
import argparse
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import tempfile
import time

RENAMED = {"identity": "brand", "project": "production"}
NAME = re.compile(r"[0-9a-f]{64}\.metadata\.json")


def pairs(raw):
    return json.loads(raw, object_pairs_hook=lambda items: items)


def renamed(items):
    return [(RENAMED.get(key, key), value) for key, value in items]


def migrate(raw, name):
    """The new bytes, or None when the file already uses the new keys."""
    items = pairs(raw)
    keys = [key for key, _ in items]
    if not any(key in keys for key in RENAMED):
        if not all(new in keys for new in RENAMED.values()):
            raise ValueError("Neither old nor new keys: " + name)
        return None
    if any(new in keys for new in RENAMED.values()) or any(keys.count(key) != 1 for key in RENAMED):
        raise ValueError("Mixed or repeated keys: " + name)
    text = raw.decode("utf-8")
    if all(text.count('\n  "%s": ' % old) == 1 for old in RENAMED):
        # Shot Manager writes two-space JSON, so a top-level key starts its own line.
        for old, new in RENAMED.items():
            text = text.replace('\n  "%s": ' % old, '\n  "%s": ' % new)
        new_raw = text.encode("utf-8")
    elif compact(json.loads(raw)) + raw[len(raw.rstrip(b"\n")):] == raw:
        # Some records are compact JSON, some without a final newline. They are written back the same way.
        new_raw = compact(dict(renamed(list(json.loads(raw).items())))) + raw[len(raw.rstrip(b"\n")):]
    else:
        raise ValueError("Unexpected layout in " + name)
    if pairs(new_raw) != renamed(items):
        raise ValueError("Rename changed more than the keys: " + name)
    return new_raw


def compact(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()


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


def records(root):
    return sorted(p for p in root.iterdir() if NAME.fullmatch(p.name))


def refuse_if_busy(root):
    running = subprocess.run(["pgrep", "-f", "Shot Manager.app/Contents/MacOS"], capture_output=True, text=True).stdout.split()
    if [pid for pid in running if int(pid) != os.getpid()]:
        raise RuntimeError("Shot Manager is running on this Mac. Quit it first.")
    for p in root.iterdir():
        if re.fullmatch(r"[0-9a-f]{64}\.(processing|analyzing|transcribing)\.json", p.name):
            try:
                claim = json.loads(read_regular(p)[0]).get("claim") or {}
            except (ValueError, OSError):
                continue
            if claim.get("until", 0) > time.time() * 1000:
                raise RuntimeError("A Worker is still processing: " + p.name)


def verify(root, backup):
    names = [p.name for p in records(backup)]
    problems = []
    for name in names:
        old = pairs((backup / name).read_bytes())
        new = pairs(read_regular(root / name)[0])
        if new != renamed(old):
            problems.append(name)
    left = [p.name for p in records(root) if any(key in dict(pairs(read_regular(p)[0])) for key in RENAMED)]
    print(f"{len(names)} backed-up records compared; {len(problems)} differ beyond the rename; {len(left)} Library records still use old keys.")
    for name in problems + left:
        print("  " + name)
    return not problems and not left


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--library", type=Path, required=True)
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--backup-parent", type=Path, help="Existing folder for a new JSON-only backup")
    parser.add_argument("--verify", type=Path, metavar="BACKUP", help="Compare the Library with a backup made by --apply")
    args = parser.parse_args()
    root = args.library
    root_key = checked_dir(root)
    if args.verify:
        raise SystemExit(0 if verify(root, args.verify) else 1)
    plan = []
    for p in records(root):
        raw, info = read_regular(p)
        new = migrate(raw, p.name)
        if new is not None:
            plan.append((p, raw, info, new))
    print(f"{len(records(root))} records reviewed; {len(plan)} to migrate.", flush=True)
    if not args.apply or not plan:
        return
    if not args.backup_parent:
        parser.error("--apply requires --backup-parent")
    refuse_if_busy(root)
    backup_root = args.backup_parent
    backup_key = checked_dir(backup_root)
    if root == backup_root or root in backup_root.parents:
        raise ValueError("Keep backups outside the Library")
    backup = Path(tempfile.mkdtemp(prefix="library-metadata-pre-0.18-", dir=backup_root))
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
            raise RuntimeError("Library directory changed")
        # Shot Manager ignores .partial files in the Library, so a staged copy left by a failure is harmless.
        with tempfile.NamedTemporaryFile(prefix=p.name[:64] + ".metadata.", suffix=".partial", dir=root, delete=False) as staged:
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
    raise SystemExit(0 if verify(root, backup) else 1)


if __name__ == "__main__":
    main()
