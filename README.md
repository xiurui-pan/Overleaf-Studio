# Overleaf Workshop

[![GitHub Repo stars](https://img.shields.io/github/stars/overleaf-workshop/Overleaf-Workshop)](https://github.com/overleaf-workshop/Overleaf-Workshop)
[![version](https://img.shields.io/visual-studio-marketplace/v/iamhyc.overleaf-workshop)](https://marketplace.visualstudio.com/items?itemName=iamhyc.overleaf-workshop)
[![Visual Studio Marketplace Installs](https://img.shields.io/visual-studio-marketplace/i/iamhyc.overleaf-workshop)](https://marketplace.visualstudio.com/items?itemName=iamhyc.overleaf-workshop)
[![updated](https://img.shields.io/visual-studio-marketplace/last-updated/iamhyc.overleaf-workshop)](https://marketplace.visualstudio.com/items?itemName=iamhyc.overleaf-workshop)
[![release](https://img.shields.io/visual-studio-marketplace/release-date/iamhyc.overleaf-workshop)](https://vsmarketplacebadge.apphb.com/downloads-short/iamhyc.overleaf-workshop.svg)

Open Overleaf (ShareLatex) projects in VSCode, with full collaboration support.

### User Guide

The full user guide is available at [GitHub Wiki](https://github.com/overleaf-workshop/Overleaf-Workshop/wiki).
The in-repo documentation index is available at [docs/README.md](./docs/README.md).

### Features

> [!NOTE]
> For SSO login or captcha enabled servers like `https://www.overleaf.com`, please use "**Login with Cookies**" method.
> For more details, please refer to [How to Login with Cookies](#how-to-login-with-cookies).

- Login Server, Open Projects and Edit Files

    <img src="https://raw.githubusercontent.com/overleaf-workshop/Overleaf-Workshop/master/docs/assets/demo01-login.gif" height=400px/>

- On-the-fly Compiling and Previewing
  > <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>B</kbd> to compile, <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>V</kbd> preview.

    <img src="https://raw.githubusercontent.com/overleaf-workshop/Overleaf-Workshop/master/docs/assets/demo03-synctex.gif" height=400px/>

- SyncTeX and Reverse SyncTeX
  > <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>J</kbd> to jump to PDF.
  > Double click on PDF to jump to source code

- Chat with Collaborators

    <img src="https://raw.githubusercontent.com/overleaf-workshop/Overleaf-Workshop/master/docs/assets/demo06-chat.gif" height=400px/>

- Review Panel and Inline Comment Threads
  > Browse review threads by file, jump between highlighted ranges and thread entries, reply/resolve/reopen threads, and keep resolved discussions grouped separately with context-aware quoted-range re-anchoring plus diff-based highlight rebasing.

- Export Project and Reviewed Mirror Sync for AI-assisted Workflows
  > Export a raw local mirror of the current Overleaf project, review proposed changes from the dedicated Mirror Sync panel or inline file CodeLens actions, then sync only the approved text changes back to Overleaf or let safe text/file-structure changes auto-sync.

- Open Project Locally, Compile/Preview with [LaTeX-Workshop](https://github.com/James-Yu/LaTeX-Workshop)

    <img src="https://raw.githubusercontent.com/overleaf-workshop/Overleaf-Workshop/master/docs/assets/demo07-local.gif" height=400px/>

### Review and Sync Workflow

When you open a remote Overleaf `.tex` file, the compact editor toolbar keeps the project-mirror entry points:

- **Copy Bridge Metadata Path**: copy the stable bridge metadata file so Codex, Claude Code CLI, or other local tools can discover the exported mirror.
- **Mirror Sync Mode...**: switch between reviewed sync and Auto Sync.
- **Refresh Project Mirror**: force a safe pull from Overleaf into the local mirror without re-exporting the whole project.

For writeback, use the command palette, the dedicated **Mirror Sync** explorer, or inline CodeLens inside exported files:

- **Review + Sync All**: open a review picker with all detected changes preselected.
- **Review Sync**: open the same review picker with nothing preselected so you can approve chunks one by one.

The mirror can behave in two modes:

- **Legacy review sync**: keep the existing reviewed workflow. Mirror changes only go back to Overleaf after you approve them in **Review + Sync All** or **Review Sync**.
- **Auto Sync (experimental)**: automatically keeps the local mirror and Overleaf in sync for safe text edits, text-file creates, safe rename/move/folder changes, and safe text-file deletes. Review-protected deletes, anchor-sensitive edits, conflicts, stale files, and unsupported changes stay on the reviewed sync flow.

The mirror can now auto-initialize itself for **Review + Sync All**, **Review Sync**, **Refresh Project Mirror**, and **Auto Sync**, so you do not need to run **Export Project** first on a fresh session.

A dedicated status-bar item shows whether the mirror is in reviewed mode, auto-syncing safely, waiting for manual review, or paused by an error, and recent activity in the explorer records what auto-sync pushed, refreshed, retried, or blocked.

The Explorer now also includes a dedicated **Mirror Sync** view with:

- a live status summary,
- pending changes grouped by file,
- per-file and per-chunk approval,
- recent mirror activity and issue groups,
- direct conflict actions such as **Open Mirror Issue**, **Keep Local Version**, and **Keep Overleaf Version**,
- quick issue/log entry points when Auto Sync blocks a change, including **Open Issues** and **Show Log** from the warning prompt and view menus,
- direct **Diff** / approve actions from both the tree and inline CodeLens inside exported files.

While browsing sync chunks, a larger live diff preview opens beside the picker so you can inspect the exact change before you approve it. Whole-file uploaded-file create/replace targets also show a metadata preview with byte size and content hash so non-text changes stay reviewable. Exported mirrors also write `.overleaf-workshop-bridge.json` into the project mirror plus a shared `bridge.json` under the extension storage so external tools can discover the stable mirror path without hardcoded machine-specific links. The bridge metadata now also points to `bridge-request.json`, `bridge-response.json`, and review snapshot JSON files, so external tools can request status refreshes, export review threads with anchored highlight metadata, manage approvals, or trigger reviewed sync/conflict-resolution actions. The review snapshot JSON separates `openThreads` and `resolvedThreads` per file, so coding agents do not need to filter a flat list before deciding what is still actionable. Text documents sync at character granularity, review highlights try to re-anchor from surrounding context, and binary policy is explicit: reviewed sync supports binary create/overwrite/rename when you approve the file-level change, while Auto Sync still blocks binary writes for manual review.

There is now a lightweight MCP server at `out/mcp/overleafBridgeMcp.js` (`npm run mcp:bridge`) that sits on top of those same bridge files. Point it at `.overleaf-workshop-bridge.json` or run it inside the exported project mirror, and MCP clients can read project metadata, fetch `openThreads` / `resolvedThreads`, refresh/export review snapshots, or call the reviewed-sync bridge actions without touching cookies directly.

To wire it into coding agents, first use the extension command `Copy Bridge Metadata Path`, then register the MCP server with your CLI of choice. On Windows, Codex CLI is most reliable when it launches the included batch wrapper instead of a direct `node.exe` path:

```powershell
codex mcp add overleaf-workshop-bridge -- cmd.exe /c "C:\path\to\Overleaf-Workshop\scripts\mcp\overleafBridgeMcp.cmd" --bridge "C:\path\to\.overleaf-workshop-bridge.json"
claude mcp add overleaf-workshop-bridge -- "C:\Program Files (x86)\Nodist\bin\node.exe" "C:\path\to\Overleaf-Workshop\out\mcp\overleafBridgeMcp.js" --bridge "C:\path\to\.overleaf-workshop-bridge.json"
```

The Codex wrapper resolves `node.exe` from common Windows installs and forwards any extra arguments, so you can also register it without `--bridge` and rely on automatic bridge discovery when you run Codex inside an exported mirror. If your MCP client is sensitive to spaces in paths, use the copied bridge path exactly as provided or a short-path / wrapper variant on your own machine.
For more details, see [docs/wiki.md](./docs/wiki.md#review-panel-and-comments) and [docs/wiki.md](./docs/wiki.md#ai-bridge-and-reviewed-mirror-sync).

### How to Login with Cookies

<img src="https://raw.githubusercontent.com/overleaf-workshop/Overleaf-Workshop/master/docs/assets/login_with_cookie.png" height=400px/>

In an already logged-in browser (Firefox for example):

1. Open "Developer Tools" (usually by pressing <kbd>F12</kbd>) and switch to the "Network" tab;

   Then, navigate to the Overleaf main page (e.g., `https://www.overleaf.com`) in the address bar.

2. Filter the listed items with `/project` and select the exact match.

3. Check the "Cookie" under "Request Headers" of the selected item and copy its value to login.
    > The format of the Cookie value would be like: `overleaf_session2=...` or `sharelatex.sid=...`

### Compatibility

The following Overleaf (ShareLatex) Community Edition docker images provided on [Docker Hub](https://hub.docker.com/r/sharelatex/sharelatex) have been tested and verified to be compatible with this extension.

- [x] [sharelatex/sharelatex:5.0.4](https://hub.docker.com/layers/sharelatex/sharelatex/5.0.4/images/sha256-429f6c4c02d5028172499aea347269220fb3505cbba2680f5c981057ffa59316?context=explore) (verified by [@Mingbo-Lee](https://github.com/Mingbo-Lee))

- [x] [sharelatex/sharelatex:4.2.4](https://hub.docker.com/layers/sharelatex/sharelatex/4.2.4/images/sha256-ac0fc6dbda5e82b9c979721773aa120ad3c4a63469b791b16c3711e0b937528c?context=explore)

- [x] [sharelatex/sharelatex:4.1](https://hub.docker.com/layers/sharelatex/sharelatex/4.1/images/sha256-3798913f1ada2da8b897f6b021972db7874982b23bef162019a9ac57471bcee8?context=explore) (verified by [@iamhyc](https://github.com/iamhyc))

- [x] [sharelatex/sharelatex:3.5](https://hub.docker.com/layers/sharelatex/sharelatex/3.5/images/sha256-f97fa20e45cdbc688dc051cc4b0e0f4f91ae49fd12bded047d236ca389ad80ac?context=explore) (verified by [@iamhyc](https://github.com/iamhyc))

- [ ] [sharelatex/sharelatex:3.4](https://hub.docker.com/layers/sharelatex/sharelatex/3.4/images/sha256-2a72e9b6343ed66f37ded4e6da8df81ed66e8af77e553b91bd19307f98badc7a?context=explore)

- [ ] [sharelatex/sharelatex:3.3](https://hub.docker.com/layers/sharelatex/sharelatex/3.3/images/sha256-e1ec01563d259bbf290de4eb90dce201147c0aae5a07738c8c2e538f6d39d3a8?context=explore)

- [ ] [sharelatex/sharelatex:3.2](https://hub.docker.com/layers/sharelatex/sharelatex/3.2/images/sha256-5db71af296f7c16910f8e8939e3841dad8c9ac48ea0a807ad47ca690087f44bf?context=explore)

- [ ] [sharelatex/sharelatex:3.1](https://hub.docker.com/layers/sharelatex/sharelatex/3.1/images/sha256-5b9de1e65257cea4682c1654af06408af7f9c0e2122952d6791cdda45705e84e?context=explore)

- [ ] [sharelatex/sharelatex:3.0](https://hub.docker.com/layers/sharelatex/sharelatex/3.0/images/sha256-a36e54c66ef62fdee736ce2229289aa261b44f083a9fd553cf8264500612db27?context=explore)

### Development

Please refer to the development guidance in [CONTRIBUTING.md](./CONTRIBUTING.md)

### References

- [Overleaf Official Logos](https://www.overleaf.com/for/partners/logos)
- [Overleaf Web Route List](./docs/webapi.md)
- [James-Yu/LaTeX-Workshop](https://github.com/James-Yu/LaTeX-Workshop)
- [jlelong/vscode-latex-basics](https://github.com/jlelong/vscode-latex-basics/tags)
