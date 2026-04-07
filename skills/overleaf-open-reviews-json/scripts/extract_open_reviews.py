from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path
from typing import Any

DEFAULT_ROOT = Path(os.environ.get("APPDATA", r"C:\Users\Ray Pan\AppData\Roaming")) / "Code" / "User" / "globalStorage" / "iamhyc.overleaf-workshop" / "codex-bridge"
REVIEW_FILE_NAME = ".overleaf-workshop-reviews.json"


def find_review_files(root: Path) -> list[Path]:
    if not root.exists():
        return []
    return sorted(root.rglob(REVIEW_FILE_NAME), key=lambda p: p.stat().st_mtime, reverse=True)


def choose_review_file(files: list[Path], project_id: str | None) -> Path:
    if not files:
        raise FileNotFoundError(f"No {REVIEW_FILE_NAME} files found under {DEFAULT_ROOT}")
    if project_id:
        for path in files:
            if project_id in str(path):
                return path
        raise FileNotFoundError(f"No {REVIEW_FILE_NAME} matched project id {project_id}")
    return files[0]


def load_json(path: Path) -> dict[str, Any]:
    return json.loads(path.read_text(encoding="utf-8"))


def normalize_open_reviews(raw: dict[str, Any], source_path: Path) -> dict[str, Any]:
    files_out: list[dict[str, Any]] = []
    total_open = 0
    for file_entry in raw.get("files", []):
        open_threads = []
        for thread in file_entry.get("openThreads", []):
            anchor = thread.get("anchor", {}) or {}
            messages = [
                {
                    "messageId": message.get("messageId"),
                    "authorName": message.get("authorName"),
                    "userId": message.get("userId"),
                    "createdAt": message.get("createdAt"),
                    "content": message.get("content"),
                }
                for message in thread.get("messages", [])
            ]
            open_threads.append(
                {
                    "threadId": thread.get("threadId"),
                    "docId": thread.get("docId"),
                    "remotePath": thread.get("remotePath") or file_entry.get("remotePath"),
                    "localPath": file_entry.get("localPath"),
                    "resolved": False,
                    "createdAt": thread.get("createdAt"),
                    "updatedAt": thread.get("updatedAt"),
                    "anchor": {
                        "located": anchor.get("located"),
                        "offset": anchor.get("offset"),
                        "length": anchor.get("length"),
                        "startLine": anchor.get("startLine"),
                        "startColumn": anchor.get("startColumn"),
                        "endLine": anchor.get("endLine"),
                        "endColumn": anchor.get("endColumn"),
                        "quotedText": anchor.get("quotedText"),
                        "originalOffset": anchor.get("originalOffset"),
                        "originalQuotedText": anchor.get("originalQuotedText"),
                    },
                    "messageCount": len(messages),
                    "messages": messages,
                }
            )
        if not open_threads:
            continue
        total_open += len(open_threads)
        files_out.append(
            {
                "docId": file_entry.get("docId"),
                "remotePath": file_entry.get("remotePath"),
                "localPath": file_entry.get("localPath"),
                "openThreadCount": len(open_threads),
                "openThreads": open_threads,
            }
        )
    return {
        "formatVersion": raw.get("formatVersion"),
        "sourceJson": str(source_path),
        "exportedAt": raw.get("exportedAt"),
        "serverName": raw.get("serverName"),
        "projectId": raw.get("projectId"),
        "projectName": raw.get("projectName"),
        "openThreadCount": total_open,
        "files": files_out,
    }


def render_summary(data: dict[str, Any]) -> str:
    lines: list[str] = []
    lines.append(f"Project: {data.get('projectName')} ({data.get('projectId')})")
    lines.append(f"Open threads: {data.get('openThreadCount')}")
    lines.append(f"Source JSON: {data.get('sourceJson')}")
    for file_entry in data.get("files", []):
        lines.append("")
        lines.append(f"File: {file_entry.get('remotePath')} [{file_entry.get('openThreadCount')} open]")
        for thread in file_entry.get("openThreads", []):
            anchor = thread.get("anchor", {})
            quoted = (anchor.get("quotedText") or "").replace("\n", " ")
            start_line = anchor.get("startLine")
            end_line = anchor.get("endLine")
            line_label = f"{start_line}" if start_line == end_line else f"{start_line}-{end_line}"
            lines.append(
                f"- Thread {thread.get('threadId')} | lines {line_label} | "
                f"{anchor.get('startLine')}:{anchor.get('startColumn')}-{anchor.get('endLine')}:{anchor.get('endColumn')}"
            )
            lines.append(f"  - Quoted: {quoted}")
            for message in thread.get("messages", []):
                lines.append(
                    f"  - Message: {message.get('authorName')} | {message.get('createdAt')} | {message.get('content')}"
                )
    return "\n".join(lines)


def main() -> int:
    try:
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    except Exception:
        pass

    parser = argparse.ArgumentParser(description="Extract only open Overleaf review threads from Overleaf Workshop review JSON.")
    parser.add_argument("--json", dest="json_path", help="Full path to .overleaf-workshop-reviews.json")
    parser.add_argument("--project-id", help="Prefer the review JSON for this Overleaf project id")
    parser.add_argument("--format", choices=["json", "summary"], default="json")
    args = parser.parse_args()

    source_path = Path(args.json_path) if args.json_path else choose_review_file(find_review_files(DEFAULT_ROOT), args.project_id)
    raw = load_json(source_path)
    normalized = normalize_open_reviews(raw, source_path)

    if args.format == "summary":
        print(render_summary(normalized))
    else:
        print(json.dumps(normalized, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
