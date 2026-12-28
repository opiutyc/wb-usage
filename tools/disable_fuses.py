"""Disable the two Electron fuses that stop the panel from loading our own app
into a copy of WorkBuddy's Electron runtime.

The fuse wire is a sentinel string inside the executable followed by:
    1 byte  version
    1 byte  fuse count
    N bytes of fuse states, ASCII '0' (disabled) or '1' (enabled)

Fuse 4 = EnableEmbeddedAsarIntegrityValidation
Fuse 5 = OnlyLoadAppFromAsar

Both are flipped to '0'. Everything else is left untouched.
Usage: python disable_fuses.py <path-to-WorkBuddy-app.exe>
"""
import mmap
import sys

SENTINEL = b"dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX"
FUSES_TO_DISABLE = (4, 5)


def main(path):
    with open(path, "r+b") as f:
        mm = mmap.mmap(f.fileno(), 0)
        i = mm.find(SENTINEL)
        if i < 0:
            sys.exit("fuse sentinel not found in " + path)
        count = mm[i + 33]
        start = i + 34
        before = bytearray(mm[start:start + count])
        if count < 6:
            sys.exit("unexpected fuse count: %d" % count)
        if any(ch not in b"01" for ch in before):
            sys.exit("unexpected fuse states: %r" % bytes(before))
        after = bytearray(before)
        for idx in FUSES_TO_DISABLE:
            after[idx] = 0x30  # '0'
        mm[start:start + count] = bytes(after)
        mm.flush()
        mm.close()
    print("fuses before: %s" % before.decode())
    print("fuses after:  %s" % after.decode())


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    main(sys.argv[1])
