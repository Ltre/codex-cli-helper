#!/usr/bin/env python3
"""Prune complete, verified releases that are older than every live project process."""

import argparse
import fcntl
import hashlib
import json
import os
import pathlib
import pwd
import re
import shutil
import stat
import subprocess
import time

ROOT = pathlib.Path("/opt/codex-web-monitor")
STAGE_NAME = re.compile(r"\.deploy-[0-9a-f]{32}\Z")


def verified_stages():
    for directory in ROOT.iterdir():
        info = directory.lstat()
        if not STAGE_NAME.fullmatch(directory.name) or not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid():
            continue
        marker = directory / ".verified-release"
        try:
            mark = marker.lstat()
        except FileNotFoundError:
            continue
        if stat.S_ISREG(mark.st_mode) and mark.st_uid == info.st_uid and mark.st_dev == info.st_dev:
            yield directory, mark.st_mtime


def active_since():
    result = subprocess.check_output(["ps", "-eo", "etimes=,args="], text=True)
    starts = []
    now = time.time()
    for line in result.splitlines():
        fields = line.split(None, 1)
        if len(fields) == 2 and fields[0].isdigit() and str(ROOT) + "/" in fields[1]:
            executable = fields[1].split(None, 1)[0]
            if str(ROOT) + "/" in executable:
                starts.append(now - int(fields[0]))
    return (min(starts) if starts else None), result


def is_mounted(directory, mounts):
    target = str(directory)
    return any(mount == target or mount.startswith(target + "/") for mount in mounts)


def legacy_candidates(live, processes, mounts):
    top_level = {"deploy-release.sh", "tool", "previous", "release.tar.gz", "dist", "node_modules", "package.json", "package-lock.json"}
    previous_set = {"dist", "node_modules", "package.json", "package-lock.json"}
    candidates = []
    rollback = []
    for directory in ROOT.iterdir():
        if not STAGE_NAME.fullmatch(directory.name):
            continue
        info = directory.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid():
            continue
        entries = {entry.name for entry in directory.iterdir()}
        if "previous" in entries:
            previous = directory / "previous"
            if not previous.is_symlink() and previous.is_dir() and {item.name for item in previous.iterdir()} == previous_set:
                rollback.append((info.st_mtime, directory.name))
        if not entries or not entries <= top_level or info.st_mtime >= live or str(directory) in processes or is_mounted(directory, mounts):
            continue
        if "previous" in entries and not any(name == directory.name for _, name in rollback):
            continue
        if any(item.is_symlink() or item.lstat().st_uid != os.getuid() for item in directory.iterdir()):
            continue
        candidates.append((directory.name, info.st_dev, info.st_ino, info.st_mtime_ns))
    keep = {name for _, name in sorted(rollback, reverse=True)[:2]}
    return sorted(item for item in candidates if item[0] not in keep)


def main():
    args = argparse.ArgumentParser()
    operation = args.add_mutually_exclusive_group(required=True)
    operation.add_argument("--after-release")
    operation.add_argument("--legacy-preview", action="store_true")
    operation.add_argument("--legacy-apply", metavar="PREVIEW_SHA256")
    args = args.parse_args()
    release = args.after_release
    if (release and not re.fullmatch(r"[0-9a-f]{32}", release)) or pwd.getpwuid(os.getuid()).pw_name != "codex-web-deploy":
        raise SystemExit("发布身份或 ID 无效")
    info = ROOT.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or not shutil.rmtree.avoids_symlink_attacks:
        raise SystemExit("无法确认发布根目录安全")
    live, processes = active_since()
    if live is None:
        raise SystemExit("未观察到运行中的项目进程，保留发布目录")
    mounts = [line.split()[4] for line in pathlib.Path("/proc/self/mountinfo").read_text().splitlines()]
    if not release:
        lock = os.open(ROOT / ".deploy.lock", os.O_CREAT | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            live, processes = active_since()
            if live is None:
                raise SystemExit("未观察到运行中的项目进程")
            candidates = legacy_candidates(live, processes, mounts)
            digest = hashlib.sha256(json.dumps(candidates).encode()).hexdigest()
            print(json.dumps({"candidates": [item[0] for item in candidates], "sha256": digest}))
            if args.legacy_apply:
                if args.legacy_apply != digest:
                    raise SystemExit("清单已改变，请重新预检")
                for name, device, inode, mtime in candidates:
                    directory = ROOT / name
                    current = directory.lstat()
                    if not stat.S_ISDIR(current.st_mode) or (current.st_dev, current.st_ino, current.st_mtime_ns) != (device, inode, mtime):
                        raise SystemExit("旧目录发生变化，停止清理")
                    shutil.rmtree(directory)
                    print("已清理旧发布 " + name)
        finally:
            os.close(lock)
        return
    # Called under the deploy-release.sh lock. Keep unmarked historic stages.
    stages = sorted(verified_stages(), key=lambda entry: entry[1], reverse=True)
    if len(stages) <= 2 or stages[0][0].name != ".deploy-" + release:
        return
    for stage, stamp in stages[2:]:
        if stamp >= live or str(stage) in processes or is_mounted(stage, mounts):
            continue
        shutil.rmtree(stage)
        print("已清理已验证旧发布 " + stage.name)


if __name__ == "__main__":
    main()
