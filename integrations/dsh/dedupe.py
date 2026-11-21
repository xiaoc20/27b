#!/usr/bin/env python3
"""按内容 SHA-256 查找完全重复的文件，并把多余副本移到 <目录>/dupes/。

保留每个重复组中修改时间（mtime）最早的一份；mtime 相同时保留路径排序最前的一份。
只用标准库；支持 --dry-run（只报告，不实际移动）。
"""

import argparse
import hashlib
import shutil
import sys
from pathlib import Path

_CHUNK = 1 << 20  # 1 MiB


def sha256_of(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(_CHUNK), b""):
            h.update(chunk)
    return h.hexdigest()


def find_dupes(files):
    """返回 {sha256: [path, ...]}，只包含出现次数 >= 2 的哈希。"""
    by_hash = {}
    for p in files:
        by_hash.setdefault(sha256_of(p), []).append(p)
    return {h: ps for h, ps in by_hash.items() if len(ps) > 1}


def choose_target(dupe_dir: Path, name: str, claimed) -> Path:
    """在 dupe_dir 里为 name 找一个不冲突的目标路径：name, name (1), name (2), ..."""
    stem, suffix = Path(name).stem, Path(name).suffix
    n = 0
    while True:
        target = dupe_dir / name if n == 0 else dupe_dir / f"{stem} ({n}){suffix}"
        if not target.exists() and target not in claimed:
            claimed.add(target)
            return target
        n += 1


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(
        description="按 SHA-256 找重复文件并移入 dupes/（保留 mtime 最早的一份）"
    )
    ap.add_argument("directory", help="要扫描的根目录")
    ap.add_argument("--dry-run", action="store_true", help="只报告，不实际移动文件")
    args = ap.parse_args(argv)

    root = Path(args.directory)
    if not root.is_dir():
        print(f"错误：不是有效目录：{root}", file=sys.stderr)
        return 2

    dupe_dir = root / "dupes"
    # 递归扫描；排除 dupes/ 内已有文件，避免把上次的结果再算进来。
    files = [
        p for p in sorted(root.rglob("*"))
        if p.is_file() and dupe_dir not in p.parents
    ]

    dupes = find_dupes(files)
    claimed = set()
    moved = 0

    for digest, paths in sorted(dupes.items()):
        # mtime 升序；平手时按路径排序保证结果确定。
        paths = sorted(paths, key=lambda p: (p.stat().st_mtime, str(p)))
        keeper = paths[0]
        print(f"重复组 sha256={digest[:12]}… 共 {len(paths)} 份，保留 {keeper}")
        for victim in paths[1:]:
            target = choose_target(dupe_dir, victim.name, claimed)
            prefix = "[dry-run] " if args.dry_run else ""
            print(f"{prefix}移动 {victim} -> {target}")
            if not args.dry_run:
                dupe_dir.mkdir(parents=True, exist_ok=True)
                shutil.move(str(victim), str(target))
            moved += 1

    print()
    print("==== 报告 ====")
    print(f"总文件数: {len(files)}")
    print(f"重复组数: {len(dupes)}")
    note = "（--dry-run，未实际移动）" if args.dry_run else ""
    print(f"移动数:   {moved}{note}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
