"""Is the published extension the one that is in the repository?

On the 2026-12-16 it turned out that the zip in release/ was built on
the 10th, and that thirty-six of its forty files were different from the
ones in the repository, and that two files the repository has were not
in it at all. The person on the other machine was running that zip.

Nothing said so. The build metadata said a version and a checksum, and
both were true, and neither said how far behind the published thing was.

So this compares them and says how far behind it is.
"""

from __future__ import annotations

import hashlib
import os
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
EXTENSION = ROOT / "extension"
RELEASE = ROOT / "release"

# The folders that are not part of the extension that gets packed.
NOT_PACKED = ("node_modules", ".git", "tests", "tools-on-my-machine",
              ".github", "docs", "dist", "store-assets")


def the_files_in_the_repository() -> dict:
    found = {}
    for dirpath, dirnames, filenames in os.walk(EXTENSION):
        dirnames[:] = [d for d in dirnames if d not in NOT_PACKED]
        for name in filenames:
            full = Path(dirpath) / name
            rel = str(full.relative_to(EXTENSION)).replace(os.sep, "/")
            found[rel] = full
    return found


def the_published_zip() -> Path | None:
    if not RELEASE.exists():
        return None
    zips = sorted(RELEASE.glob("*.zip"))
    return zips[0] if zips else None


def main() -> int:
    published = the_published_zip()
    if published is None:
        print("There is no published zip in release/.")
        return 1

    mine = the_files_in_the_repository()
    with zipfile.ZipFile(published) as z:
        names = set(n for n in z.namelist() if not n.endswith("/"))
        contents = {n: hashlib.sha256(z.read(n)).hexdigest() for n in names}

    # The files that are in both and say something different: those are
    # the ones that were changed after the published one was built.
    different = []
    for rel in sorted(set(mine) & names):
        if hashlib.sha256(mine[rel].read_bytes()).hexdigest() != contents[rel]:
            different.append(rel)

    # And the ones the repository has and the published one does not.
    # The files that are not part of the extension are not counted: a
    # README is not something that gets packed.
    new_files = sorted(
        rel for rel in set(mine) - names
        if rel.split("/")[-1] not in ("README.md", "LICENSE", ".gitignore",
                                      ".editorconfig", "CHANGELOG.md",
                                      "CONTRIBUTING.md", "CODE_OF_CONDUCT.md",
                                      "SECURITY.md", "TROUBLESHOOTING.md",
                                      "package.json", "package-lock.json",
                                      "vitest.config.mjs")
        and not rel.startswith(("scripts/", "docs/", "store-assets/"))
        and rel not in ("pack.ps1", "pack.sh", "release.sh")
        and not rel.endswith(".gitkeep")
    )

    print(f"  the published one: {published.name}  ({len(names)} files)")
    print(f"  behind:            {len(different)} files say something different")
    for rel in different:
        print(f"    {rel}")
    if new_files:
        print(f"  and {len(new_files)} are in the repository and not in it at all:")
        for rel in new_files:
            print(f"    {rel}")

    if different or new_files:
        print()
        print("  The zip in release/ is not the one that is in the repository.")
        print("  It is the one a person unpacks when they install the extension")
        print("  for the first time, and it is a copy that")
        print("  scripts/build-extension.sh refreshes. It is not what the other")
        print("  machine runs: that one builds its own dist/chrome from the")
        print("  source, and it matches the repository.")
        print()
        print("  To refresh it: bash scripts/build-extension.sh")
        return 1

    print("  The zip in release/ is the one that is in the repository.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
