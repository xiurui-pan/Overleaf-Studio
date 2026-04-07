---
name: overleaf-open-reviews-json
description: Read unresolved Overleaf review threads directly from .overleaf-workshop-reviews.json in the local Overleaf Workshop mirror and summarize only open review threads with file path, anchor range, quoted text, author, timestamp, and messages.
---

# Overleaf Open Reviews JSON

Use this skill when the user wants Codex to read unresolved Overleaf review threads directly from the exported review JSON, without opening the Overleaf browser UI or the VS Code Review panel.

## What to read

Read `.overleaf-workshop-reviews.json` from the Overleaf Workshop bridge export directory.

Typical Windows location pattern:
`%APPDATA%\Code\User\globalStorage\iamhyc.overleaf-workshop\codex-bridge\<server>\<project-name>-<project-id>\project-export\.overleaf-workshop-reviews.json`

If the user gives a project id, prefer the matching JSON file. If they give an explicit JSON path, use it directly.

## Default behavior

Only read unresolved review threads:
- `files[].openThreads`

Ignore by default:
- `files[].resolvedThreads`

## Preferred tool

Use the bundled script:
`C:\Users\Ray Pan\.codex\skills\overleaf-open-reviews-json\scripts\extract_open_reviews.py`

Useful examples:
- `python ...\extract_open_reviews.py`
- `python ...\extract_open_reviews.py --project-id 693127cec1348b4fc0767b25`
- `python ...\extract_open_reviews.py --json <full-path-to-.overleaf-workshop-reviews.json>`
- `python ...\extract_open_reviews.py --format summary`

## Required output

For each open thread, surface:
- `remotePath`
- `localPath` when present
- `threadId`
- anchor line number and column range
- anchor offset and length
- quoted text
- all messages with author, timestamp, and content
- whether the anchor was located

## Output style

Default to a concise file-grouped summary first.
If the user asks for machine-readable output, return the script's JSON output.

## Rules

- Do not modify the review JSON.
- Do not mix resolved threads into the default output.
- Preserve original message text exactly as stored in the JSON.
- If `anchor.located` is false, still report the thread and surface the original anchor metadata.
- If multiple review JSON files exist and no project is specified, prefer the most recently modified one.
