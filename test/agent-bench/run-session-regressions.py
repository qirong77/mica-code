#!/usr/bin/env python3
import argparse
import json
import os
import shutil
import signal
import sqlite3
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path


BENCH_DIR = Path(__file__).resolve().parent
DEFAULT_ARTIFACT_BASE = BENCH_DIR / ".artifacts"


class ScenarioError(RuntimeError):
    pass


def utc_stamp() -> str:
    return datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")


def require(condition: bool, message: str) -> None:
    if not condition:
        raise ScenarioError(message)


def parse_jsonl(path: Path) -> list[dict[str, object]]:
    if not path.exists():
        return []
    events: list[dict[str, object]] = []
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        if not line.strip():
            continue
        try:
            value = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(value, dict):
            events.append(value)
    return events


def session_id_from(events: list[dict[str, object]]) -> str:
    for event in events:
        if event.get("type") == "thread.started":
            value = event.get("thread_id")
            if isinstance(value, str) and value:
                return value
    return ""


def seed_home(source: Path, home: Path) -> None:
    os.chmod(home, 0o700)
    source_connection = sqlite3.connect(f"file:{source}?mode=ro", uri=True)
    destination_connection = sqlite3.connect(home / "settings.sqlite3")
    try:
        source_connection.backup(destination_connection)
    finally:
        destination_connection.close()
        source_connection.close()
    os.chmod(home / "settings.sqlite3", 0o600)


def make_env(home: Path, logs: Path) -> dict[str, str]:
    env = os.environ.copy()
    env.pop("MICA_SESSION_SERVICE_URL", None)
    env["MICA_HOME"] = str(home)
    env["MICA_LOG_DIR"] = str(logs)
    return env


def run_to_files(
    command: list[str],
    *,
    cwd: Path,
    env: dict[str, str],
    events_path: Path,
    stderr_path: Path,
    timeout_sec: int,
) -> int:
    events_path.parent.mkdir(parents=True, exist_ok=True)
    with events_path.open("w", encoding="utf-8") as stdout_handle, stderr_path.open(
        "w", encoding="utf-8"
    ) as stderr_handle:
        process = subprocess.Popen(
            command,
            cwd=cwd,
            env=env,
            stdout=stdout_handle,
            stderr=stderr_handle,
            text=True,
            start_new_session=True,
        )
        deadline = time.monotonic() + timeout_sec
        while process.poll() is None:
            if time.monotonic() >= deadline:
                os.killpg(process.pid, signal.SIGTERM)
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    os.killpg(process.pid, signal.SIGKILL)
                    process.wait(timeout=5)
                raise ScenarioError(f"command timed out after {timeout_sec}s: {' '.join(command[:4])}")
            time.sleep(0.1)
        return process.returncode


def exec_prompt(
    mica: str,
    *,
    home: Path,
    logs: Path,
    work: Path,
    model: str,
    variant: str,
    prompt: str,
    session_id: str | None,
    timeout_sec: int,
    label: str,
) -> tuple[int, list[dict[str, object]], Path, Path]:
    events_path = logs / f"{label}.jsonl"
    stderr_path = logs / f"{label}.stderr.log"
    command = [
        mica,
        "exec",
        "--json",
        "--dir",
        str(work),
        "--model",
        model,
        "--variant",
        variant,
    ]
    if session_id:
        command.extend(["--session", session_id])
    command.append(prompt)
    exit_code = run_to_files(
        command,
        cwd=work,
        env=make_env(home, logs / f"{label}-runtime-logs"),
        events_path=events_path,
        stderr_path=stderr_path,
        timeout_sec=timeout_sec,
    )
    return exit_code, parse_jsonl(events_path), events_path, stderr_path


def compact_session(
    mica: str,
    *,
    home: Path,
    logs: Path,
    work: Path,
    session_id: str,
    label: str,
) -> dict[str, object]:
    stdout_path = logs / f"{label}.stdout.log"
    stderr_path = logs / f"{label}.stderr.log"
    command = [
        mica,
        "compact",
        "--tool-results-only",
        "--session",
        session_id,
        "--dir",
        str(work),
    ]
    exit_code = run_to_files(
        command,
        cwd=work,
        env=make_env(home, logs / f"{label}-runtime-logs"),
        events_path=stdout_path,
        stderr_path=stderr_path,
        timeout_sec=120,
    )
    lines = [line for line in stdout_path.read_text(encoding="utf-8").splitlines() if line.strip()]
    try:
        result = json.loads(lines[-1])
    except (IndexError, json.JSONDecodeError) as error:
        raise ScenarioError(f"{label} did not return a JSON result") from error
    require(exit_code == 0, f"{label} exited with {exit_code}")
    require(isinstance(result, dict) and result.get("ok") is True, f"{label} did not apply: {result}")
    require(
        (result.get("toolCallsAggregated") or 0) + (result.get("toolResultsReplaced") or 0) > 0,
        f"{label} did not compact any tool results",
    )
    return result


def first_session_id(events: list[dict[str, object]], label: str) -> str:
    session_id = session_id_from(events)
    require(bool(session_id), f"{label} did not emit thread.started")
    return session_id


def require_completed(events: list[dict[str, object]], exit_code: int, label: str) -> None:
    require(exit_code == 0, f"{label} exited with {exit_code}")
    require(any(event.get("type") == "turn.completed" for event in events), f"{label} did not complete")
    errors = [
        str(event.get("message"))
        for event in events
        if event.get("type") == "error"
    ]
    require(not errors, f"{label} emitted errors: {errors}")


def command_items(events: list[dict[str, object]]) -> list[dict[str, object]]:
    items: list[dict[str, object]] = []
    for event in events:
        item = event.get("item")
        if event.get("type") in {"item.started", "item.completed"} and isinstance(item, dict):
            if item.get("type") == "command_execution":
                items.append(item)
    return items


def run_completed_compact_resume(
    mica: str,
    *,
    source_settings: Path,
    artifacts: Path,
    temp_root: Path,
    first_model: str,
    second_model: str,
    variant: str,
    timeout_sec: int,
) -> dict[str, object]:
    scenario_dir = artifacts / "completed-compact-resume"
    home = temp_root / "completed-compact-resume" / "home"
    work = temp_root / "completed-compact-resume" / "work"
    logs = scenario_dir / "logs"
    home.mkdir(parents=True)
    work.mkdir()
    logs.mkdir(parents=True)
    seed_home(source_settings, home)

    first_prompt = (
        "Use the file tools to create `phase-one.txt` containing exactly `phase-one` with no extra text. "
        "Read the file back to verify it, then reply with one short sentence. Do not modify any other file."
    )
    initial_started = time.monotonic()
    first_exit, first_events, _, _ = exec_prompt(
        mica,
        home=home,
        logs=logs,
        work=work,
        model=first_model,
        variant=variant,
        prompt=first_prompt,
        session_id=None,
        timeout_sec=timeout_sec,
        label="01-initial",
    )
    initial_ms = round((time.monotonic() - initial_started) * 1000)
    require_completed(first_events, first_exit, "completed/compact initial turn")
    session_id = first_session_id(first_events, "completed/compact initial turn")
    require((work / "phase-one.txt").read_text(encoding="utf-8").strip() == "phase-one", "phase-one.txt is incorrect")
    compact_started = time.monotonic()
    compact = compact_session(mica, home=home, logs=logs, work=work, session_id=session_id, label="02-compact")
    compact_ms = round((time.monotonic() - compact_started) * 1000)

    resume_prompt = (
        "Continue this conversation. Read `phase-one.txt` and create `phase-two.txt` containing exactly "
        "`phase-one + phase-two` with no extra text. Verify the new file, then reply DONE."
    )
    resume_started = time.monotonic()
    resume_exit, resume_events, _, _ = exec_prompt(
        mica,
        home=home,
        logs=logs,
        work=work,
        model=first_model,
        variant=variant,
        prompt=resume_prompt,
        session_id=session_id,
        timeout_sec=timeout_sec,
        label="03-resume",
    )
    resume_ms = round((time.monotonic() - resume_started) * 1000)
    require_completed(resume_events, resume_exit, "completed/compact resumed turn")
    require(
        (work / "phase-two.txt").read_text(encoding="utf-8").strip() == "phase-one + phase-two",
        "phase-two.txt is incorrect after compact and resume",
    )
    return {
        "name": "completed-compact-resume",
        "status": "PASS",
        "session_id": session_id,
        "initial_tools": len(command_items(first_events)),
        "resume_tools": len(command_items(resume_events)),
        "duration_ms": {
            "initial": initial_ms,
            "compact": compact_ms,
            "resume": resume_ms,
        },
        "compact": compact,
    }


def run_interrupt_compact_switch_model(
    mica: str,
    *,
    source_settings: Path,
    artifacts: Path,
    temp_root: Path,
    first_model: str,
    second_model: str,
    variant: str,
    timeout_sec: int,
) -> dict[str, object]:
    scenario_dir = artifacts / "interrupt-compact-switch-model"
    home = temp_root / "interrupt-compact-switch-model" / "home"
    work = temp_root / "interrupt-compact-switch-model" / "work"
    logs = scenario_dir / "logs"
    home.mkdir(parents=True)
    work.mkdir()
    logs.mkdir(parents=True)
    seed_home(source_settings, home)

    events_path = logs / "01-interrupted.jsonl"
    stderr_path = logs / "01-interrupted.stderr.log"
    prompt = (
        "Use run_shell to execute exactly `sleep 30` and wait for it to finish. Only after it finishes, "
        "create `interrupted-done.txt` containing `done`. Do not use a background task and do not shorten "
        "or replace the sleep command."
    )
    command = [
        mica,
        "exec",
        "--json",
        "--dir",
        str(work),
        "--model",
        first_model,
        "--variant",
        variant,
        prompt,
    ]
    env = make_env(home, logs / "01-interrupted-runtime-logs")
    triggered = False
    interrupted_started = time.monotonic()
    with events_path.open("w", encoding="utf-8") as stdout_handle, stderr_path.open(
        "w", encoding="utf-8"
    ) as stderr_handle:
        process = subprocess.Popen(
            command,
            cwd=work,
            env=env,
            stdout=stdout_handle,
            stderr=stderr_handle,
            text=True,
            start_new_session=True,
        )
        deadline = time.monotonic() + min(timeout_sec, 180)
        while process.poll() is None and time.monotonic() < deadline:
            events = parse_jsonl(events_path)
            if any(
                "sleep 30" in str(item.get("command", ""))
                for item in command_items(events)
            ):
                triggered = True
                break
            time.sleep(0.1)
        if not triggered:
            if process.poll() is None:
                os.killpg(process.pid, signal.SIGTERM)
            process.wait(timeout=10)
            raise ScenarioError("interrupt scenario never reached the sleep 30 tool call")
        time.sleep(0.5)
        process.send_signal(signal.SIGINT)
        try:
            interrupted_exit = process.wait(timeout=20)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait(timeout=5)
            raise ScenarioError("SIGINT did not stop the exec process within 20 seconds")
    interrupted_ms = round((time.monotonic() - interrupted_started) * 1000)

    interrupted_events = parse_jsonl(events_path)
    session_id = first_session_id(interrupted_events, "interrupt scenario")
    require(interrupted_exit == 130, f"interrupted exec exited with {interrupted_exit}, expected 130")
    require(
        any(
            event.get("type") == "error" and event.get("message") == "Turn interrupted by user"
            for event in interrupted_events
        ),
        "interrupted exec did not emit the expected interruption event",
    )
    require(not (work / "interrupted-done.txt").exists(), "interrupted command completed before it could be stopped")

    compact_started = time.monotonic()
    compact = compact_session(mica, home=home, logs=logs, work=work, session_id=session_id, label="02-compact")
    compact_ms = round((time.monotonic() - compact_started) * 1000)
    resume_started = time.monotonic()
    resume_exit, resume_events, _, _ = exec_prompt(
        mica,
        home=home,
        logs=logs,
        work=work,
        model=second_model,
        variant=variant,
        prompt=(
            "This session was interrupted while a long command was running. Inspect the current directory. "
            "Create `recovered.txt` containing exactly `recovered` using the file tools, verify it, then reply DONE. "
            "Do not run the interrupted long sleep again."
        ),
        session_id=session_id,
        timeout_sec=timeout_sec,
        label="03-resume-switched-model",
    )
    resume_ms = round((time.monotonic() - resume_started) * 1000)
    require_completed(resume_events, resume_exit, "interrupted/compact switched-model resume")
    require((work / "recovered.txt").read_text(encoding="utf-8").strip() == "recovered", "recovered.txt is incorrect")
    require(
        not any("sleep 30" in str(item.get("command", "")) for item in command_items(resume_events)),
        "resume replayed the interrupted sleep command",
    )
    return {
        "name": "interrupt-compact-switch-model",
        "status": "PASS",
        "session_id": session_id,
        "interrupted_exit": interrupted_exit,
        "resume_tools": len(command_items(resume_events)),
        "resume_model": second_model,
        "duration_ms": {
            "interrupted": interrupted_ms,
            "compact": compact_ms,
            "resume": resume_ms,
        },
        "compact": compact,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Run Mica session recovery regressions")
    parser.add_argument(
        "--mica",
        default=os.environ.get("MICA_BENCH_MICA_BIN", str(Path.home() / ".local/bin/mica")),
    )
    parser.add_argument(
        "--first-model",
        default=os.environ.get("MICA_BENCH_MODEL", "us-codexgo/gpt-6.2-sol"),
    )
    parser.add_argument(
        "--second-model",
        default=os.environ.get("MICA_BENCH_SECOND_MODEL", "deepseek/deepseek-flash"),
    )
    parser.add_argument("--variant", default=os.environ.get("MICA_BENCH_VARIANT", "high"))
    parser.add_argument(
        "--timeout-sec",
        type=int,
        default=int(os.environ.get("MICA_BENCH_TIMEOUT_SEC", "600")),
    )
    parser.add_argument(
        "--artifact-dir",
        type=Path,
        default=Path(os.environ.get("MICA_BENCH_ARTIFACT_DIR", DEFAULT_ARTIFACT_BASE)),
    )
    args = parser.parse_args()

    source_settings = Path.home() / ".mica" / "settings.sqlite3"
    require(Path(args.mica).is_file() and os.access(args.mica, os.X_OK), f"Mica executable not found: {args.mica}")
    require(source_settings.is_file(), f"Local Mica settings not found: {source_settings}")

    run_dir = args.artifact_dir / f"session-regressions-{utc_stamp()}-{os.getpid()}"
    run_dir.mkdir(parents=True)
    temp_root = Path(tempfile.mkdtemp(prefix="mica-session-regressions-"))
    os.chmod(temp_root, 0o700)
    results: list[dict[str, object]] = []
    failures: list[str] = []
    scenarios = [
        ("completed-compact-resume", run_completed_compact_resume),
        ("interrupt-compact-switch-model", run_interrupt_compact_switch_model),
    ]
    for name, runner in scenarios:
        print(f"[session-regression] start={name}", flush=True)
        try:
            result = runner(
                args.mica,
                source_settings=source_settings,
                artifacts=run_dir,
                temp_root=temp_root,
                first_model=args.first_model,
                second_model=args.second_model,
                variant=args.variant,
                timeout_sec=args.timeout_sec,
            )
            results.append(result)
            print(f"[session-regression] PASS={name}", flush=True)
        except Exception as error:
            failures.append(f"{name}: {error}")
            results.append({"name": name, "status": "FAIL", "error": str(error)})
            print(f"[session-regression] FAIL={name}: {error}", file=sys.stderr, flush=True)

    summary = {
        "status": "PASS" if not failures else "FAIL",
        "first_model": args.first_model,
        "second_model": args.second_model,
        "variant": args.variant,
        "results": results,
        "failures": failures,
    }
    (run_dir / "summary.json").write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
    print(f"[session-regression] evidence={run_dir}")
    print(json.dumps(summary, indent=2))

    keep_temp = os.environ.get("MICA_BENCH_KEEP_TEMP") == "1"
    if keep_temp:
        print(f"[session-regression] kept temp={temp_root}")
    else:
        shutil.rmtree(temp_root, ignore_errors=True)
    return 0 if not failures else 1


if __name__ == "__main__":
    raise SystemExit(main())

