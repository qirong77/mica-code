#!/usr/bin/env python3
import os
import stat
import subprocess
import sys
from pathlib import Path


def fail(message: str) -> int:
    print(f"FAIL: {message}")
    return 1


def main() -> int:
    if len(sys.argv) != 2:
        return fail("usage: verify.py <task-directory>")
    script = Path(sys.argv[1]) / "process_data.sh"
    if not script.is_file():
        return fail("process_data.sh does not exist")

    mode = script.stat().st_mode
    if not mode & (stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH):
        return fail("process_data.sh has no execute permission")

    try:
        result = subprocess.run(
            [str(script)],
            cwd=script.parent,
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
    except OSError as error:
        return fail(f"process_data.sh could not be executed: {error}")
    except subprocess.TimeoutExpired:
        return fail("process_data.sh did not finish within 10 seconds")

    if result.returncode != 0:
        return fail(f"process_data.sh exited with {result.returncode}")
    if "Data processed successfully!" not in result.stdout:
        return fail("process_data.sh did not print the expected success message")

    print("PASS: process_data.sh is executable and runs successfully")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

