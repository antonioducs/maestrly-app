#!/usr/bin/python3
"""Linux arm64/x86_64 Landlock launcher. Fail closed on unsupported kernels."""
import ctypes
import os
import sys

libc = ctypes.CDLL(None, use_errno=True)


def checked(value):
    if value < 0:
        raise OSError(ctypes.get_errno(), os.strerror(ctypes.get_errno()))
    return value


# ABI 3 includes REFER and TRUNCATE. No network interface except private loopback.
if checked(libc.syscall(444, 0, 0, 1)) < 3:
    raise RuntimeError("Landlock ABI 3 required")
all_fs = (1 << 15) - 1
read = (1 << 0) | (1 << 2) | (1 << 3)
mask = ctypes.c_uint64(all_fs)
rules = checked(libc.syscall(444, ctypes.byref(mask), 8, 0))


def allow(path, rights):
    fd = os.open(path, os.O_PATH)
    if not os.path.isdir(path):
        rights &= 7 | (1 << 14)
    rule = (ctypes.c_uint64 * 2)(rights, fd)
    checked(libc.syscall(445, rules, 1, ctypes.byref(rule), 0))
    os.close(fd)


for path in ["/usr", "/etc", "/sys", "/proc/cpuinfo", "/proc/meminfo",
             "/proc/sys", "/proc/stat", "/proc/version", "/dev/urandom", "/dev/random"]:
    allow(path, read)
for path in ["/lib", "/lib64", "/bin", "/sbin"]:
    if os.path.exists(path):
        allow(path, read)
allow("/dev/null", all_fs)
for path in os.environ.pop("EVAL_READ", "").split(os.pathsep):
    if path:
        allow(path, read)
for path in os.environ.pop("EVAL_WRITE", "").split(os.pathsep):
    if path:
        allow(path, all_fs)
checked(libc.prctl(38, 1, 0, 0, 0))  # PR_SET_NO_NEW_PRIVS
checked(libc.syscall(446, rules, 0))
os.close(rules)
exe = os.environ.pop("EVAL_EXEC")
os.execv(exe, [exe, *sys.argv[1:]])
