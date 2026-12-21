#!/usr/bin/env python3
"""Print the slowest iOS tests from an Xcode .xcresult bundle.

Uses the non-deprecated `xcrun xcresulttool get test-results tests` JSON
output (schema 0.5.0). Always exits 0 on parse/tool errors so diagnostic
timing output never masks the underlying xcodebuild result.
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path
from typing import Any


def is_duration_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def collect_nodes(
    nodes: list[Any],
    suite_stack: list[str],
    cases: list[tuple[float, str, str]],
    suites: list[tuple[float, str, str]],
) -> None:
    for node in nodes:
        if not isinstance(node, dict):
            continue
        node_type = node.get("nodeType")
        name = str(node.get("name") or "")
        identifier = str(node.get("nodeIdentifier") or "")
        duration = node.get("durationInSeconds")
        result = str(node.get("result") or "unknown")
        children = node.get("children") or []

        if node_type == "Test Case":
            if is_duration_number(duration):
                label = identifier or ("/".join([*suite_stack, name]) if suite_stack else name)
                cases.append((float(duration), label, result))
            continue

        next_stack = suite_stack
        if node_type == "Test Suite" and name:
            if is_duration_number(duration):
                suites.append((float(duration), identifier or name, result))
            next_stack = [*suite_stack, name]

        if isinstance(children, list) and children:
            collect_nodes(children, next_stack, cases, suites)


def load_test_results(path: Path, is_json_file: bool) -> dict[str, Any] | None:
    if is_json_file:
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except Exception as exc:
            print(f"::warning::Could not read test-results JSON {path}: {exc}", file=sys.stderr)
            return None

    if not path.exists():
        print(f"::warning::No xcresult bundle found at {path}; skipping test timing breakdown.", file=sys.stderr)
        return None

    try:
        proc = subprocess.run(
            ["xcrun", "xcresulttool", "get", "test-results", "tests", "--path", str(path), "--compact"],
            capture_output=True,
            text=True,
            check=False,
        )
    except OSError as exc:
        print(f"::warning::Could not invoke xcrun xcresulttool: {exc}", file=sys.stderr)
        return None
    if proc.returncode != 0:
        err = (proc.stderr or proc.stdout).strip().splitlines()[:3]
        print(
            f"::warning::xcresulttool get test-results tests failed (exit {proc.returncode}): {' | '.join(err)}",
            file=sys.stderr,
        )
        return None
    try:
        return json.loads(proc.stdout)
    except Exception as exc:
        print(f"::warning::Could not parse xcresulttool JSON output: {exc}", file=sys.stderr)
        return None


def main() -> int:
    parser = argparse.ArgumentParser(description="Print slowest tests from an .xcresult bundle.")
    parser.add_argument("path", type=Path, help="Path to .xcresult bundle (or JSON file with --json-file)")
    parser.add_argument("--top", type=int, default=20, help="Number of slowest tests to print (default: 20)")
    parser.add_argument("--json-file", action="store_true", help="Read pre-extracted xcresulttool JSON directly")
    args = parser.parse_args()

    data = load_test_results(args.path, args.json_file)
    if not isinstance(data, dict):
        return 0

    raw_nodes = data.get("testNodes")
    if not isinstance(raw_nodes, list):
        print("::warning::xcresult JSON has no testNodes; skipping test timing breakdown.", file=sys.stderr)
        return 0

    cases: list[tuple[float, str, str]] = []
    suites: list[tuple[float, str, str]] = []
    collect_nodes(raw_nodes, [], cases, suites)

    if not cases:
        print("No individual Test Case timings found in xcresult.")
        return 0

    cases.sort(key=lambda item: (-item[0], item[1]))
    total_seconds = sum(duration for duration, _, _ in cases)
    top_n = max(1, args.top)
    shown = cases[:top_n]

    print(f"=== Top {len(shown)} slowest ADETests ({len(cases)} tests, sum {total_seconds:.2f}s) ===")
    for idx, (duration, label, result) in enumerate(shown, start=1):
        print(f"{idx:2d}. {duration:7.2f}s  [{result}]  {label}")

    if suites:
        suites.sort(key=lambda item: (-item[0], item[1]))
        top_suites = suites[: min(10, len(suites))]
        print(f"=== Top {len(top_suites)} slowest test suites ===")
        for idx, (duration, label, result) in enumerate(top_suites, start=1):
            print(f"{idx:2d}. {duration:7.2f}s  [{result}]  {label}")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
