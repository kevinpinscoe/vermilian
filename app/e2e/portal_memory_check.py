#!/usr/bin/env python3
"""Checks that a full isolated e2e run leaves xdg-desktop-portal's memory flat (VERM-158).

Reads the real session's portal, found by its systemd user unit, before, during
and after the run, then again over the same length of time with no tests. It
never starts, stops or restarts the portal.

Exit 0: passed, or skipped because there is no portal unit here.
Exit 1: a check failed. A restarted portal or an unreadable value is a failure.
Exit 2: bad usage, or the run would not be isolated.
"""
import argparse
import datetime
import json
import os
import pathlib
import re
import subprocess
import sys
import tempfile
import time

UNIT = "xdg-desktop-portal.service"
FIELDS = ("VmRSS", "VmSwap", "VmData")
POLL_S = 5


class Unreadable(Exception):
    pass


def unit_properties(runtime):
    """The unit's LoadState, ActiveState and MainPID."""
    env = {**os.environ, "XDG_RUNTIME_DIR": str(runtime), "DBUS_SESSION_BUS_ADDRESS": f"unix:path={runtime}/bus"}
    try:
        out = subprocess.run(
            ["systemctl", "--user", "show", UNIT, "-p", "LoadState,ActiveState,MainPID"],
            env=env, capture_output=True, text=True, timeout=15, check=True,
        ).stdout
    except (OSError, subprocess.SubprocessError) as e:
        raise Unreadable(f"systemctl failed: {e}") from e
    return dict(line.split("=", 1) for line in out.splitlines() if "=" in line)


def sample(runtime, proc):
    """One reading of the portal, in kB, with the process's identity."""
    props = unit_properties(runtime)
    pid = props.get("MainPID", "0")
    if props.get("ActiveState") != "active" or not pid.isdigit() or pid == "0":
        raise Unreadable(f"{UNIT} is {props.get('ActiveState')}, MainPID {pid}")
    try:
        status = (proc / pid / "status").read_text()
        stat = (proc / pid / "stat").read_text()
    except OSError as e:
        raise Unreadable(str(e)) from e
    reading = {"at": datetime.datetime.now().astimezone().isoformat(timespec="seconds"),
               "pid": int(pid), "start": stat.rsplit(")", 1)[1].split()[19]}
    for field in FIELDS:
        m = re.search(rf"^{field}:\s+(\d+) kB$", status, re.M)
        if not m:
            raise Unreadable(f"no {field} in {proc}/{pid}/status")
        reading[field] = int(m.group(1))
    return reading


def private_kb(reading):
    return reading["VmData"] + reading["VmSwap"]


def watch(runtime, proc, readings, running):
    """Samples until running() is false, then once more."""
    while running():
        readings.append(sample(runtime, proc))
        end = time.monotonic() + POLL_S
        while time.monotonic() < end and running():
            time.sleep(0.1)
    readings.append(sample(runtime, proc))


def run_tests(command, runtime, proc, readings, log):
    with open(log, "wb") as out:
        child = subprocess.Popen(command, stdout=out, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL)
        try:
            watch(runtime, proc, readings, lambda: child.poll() is None)
        except BaseException:
            child.terminate()  # the e2e harness cleans up after its runner
            child.wait()
            raise
    return child.returncode


def phase_result(readings):
    first, last = readings[0], readings[-1]
    return {
        "before": first, "after": last,
        "growth_kb": private_kb(last) - private_kb(first),
        "peak_growth_kb": max(map(private_kb, readings)) - private_kb(first),
        "seconds": round((datetime.datetime.fromisoformat(last["at"]) - datetime.datetime.fromisoformat(first["at"])).total_seconds()),
    }


def same_portal(readings):
    return len({(r["pid"], r["start"]) for r in readings}) == 1


def evidence_dir():
    stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    root = pathlib.Path.home() / "evidence"
    if root.is_dir():
        path = root / "VERM-158" / stamp
        path.mkdir(parents=True, exist_ok=True)
        return path
    return pathlib.Path(tempfile.mkdtemp(prefix=f"portal-memory-{stamp}-"))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--limit-mb", type=float, default=20, help="most the portal may grow (VmData + VmSwap); default 20")
    ap.add_argument("--evidence", type=pathlib.Path, help="directory for the report")
    ap.add_argument("--runtime-dir", type=pathlib.Path, default=pathlib.Path(f"/run/user/{os.getuid()}"), help=argparse.SUPPRESS)
    ap.add_argument("--proc", type=pathlib.Path, default=pathlib.Path("/proc"), help=argparse.SUPPRESS)
    ap.add_argument("command", nargs="*", help="test command, after --; default: the full e2e suite")
    a = ap.parse_args()
    command = a.command or ["pnpm", "exec", "playwright", "test"]

    if os.environ.get("VERMILIAN_PHYSICAL_SESSION"):
        print("REFUSED: VERMILIAN_PHYSICAL_SESSION is set; this check is for isolated runs.", file=sys.stderr)
        return 2
    # Not from XDG_RUNTIME_DIR: an unset variable must not turn a check into a skip.
    if not sys.platform.startswith("linux") or not (a.runtime_dir / "systemd").is_dir():
        print("SKIPPED: no systemd user session here, so no xdg-desktop-portal unit.")
        return 0

    out = a.evidence or evidence_dir()
    out.mkdir(parents=True, exist_ok=True)
    checks, tests, control = [], [], []

    def check(name, expected, observed, ok):
        checks.append({"check": name, "expected": expected, "observed": observed, "ok": ok})

    report = {"unit": UNIT, "command": command, "limit_mb": a.limit_mb}
    try:
        if unit_properties(a.runtime_dir).get("LoadState") == "not-found":
            print(f"SKIPPED: this session has no {UNIT}.")
            return 0
        tests.append(sample(a.runtime_dir, a.proc))
        print(f"Portal pid {tests[0]['pid']}: running the tests, then an equal time with none.", flush=True)
        began = time.monotonic()
        code = run_tests(command, a.runtime_dir, a.proc, tests, out / "tests.log")
        took = time.monotonic() - began
        check("the test run", "exit 0", f"exit {code}", code == 0)
        end = time.monotonic() + took
        watch(a.runtime_dir, a.proc, control, lambda: time.monotonic() < end)
    except Unreadable as e:
        check("portal memory readable throughout", "readable", str(e), False)

    if tests and control:
        report["tests"], report["control"] = phase_result(tests), phase_result(control)
        pids = sorted({f"{r['pid']}/{r['start']}" for r in tests + control})
        check("the portal process (pid/start time) is unchanged", "one process", ", ".join(pids), same_portal(tests + control))
        grew = report["tests"]["growth_kb"] / 1024
        check("portal VmData + VmSwap growth over the tests", f"at most {a.limit_mb:g} MB", f"{grew:.1f} MB", grew <= a.limit_mb)
    report["checks"] = checks
    report["readings"] = {"tests": tests, "control": control}
    (out / "portal-memory.json").write_text(json.dumps(report, indent=2) + "\n")

    for name in ("tests", "control"):
        if name in report:
            r = report[name]
            print(f"{name}: {r['growth_kb'] / 1024:+.1f} MB in {r['seconds']} s (peak {r['peak_growth_kb'] / 1024:+.1f} MB)")
    failed = [c for c in checks if not c["ok"]]
    for c in failed:
        print(f"FAILED\n  check:    {c['check']}\n  expected: {c['expected']}\n  observed: {c['observed']}", file=sys.stderr)
    print(f"{'FAILED' if failed else 'PASSED'}. Evidence: {out}")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
