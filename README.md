# Task Continuum

A focused desktop workbench for tasks and native Copilot Agent Host conversations.

## Features

- **Smooth cross-device session switching:** move between local and remote
  conversations while preserving each session's draft in memory.
- **VS Code-style split screen and pop-out session windows:** right-click any
  session row, chat header, or open task tab to choose **Split Right**
  (**Ctrl+\\**), **Split Down** (**Ctrl+K Ctrl+\\**), **Split & Move ›**
  (**Split Up / Split Down / Split Left / Split Right**), **Move into New
  Window**, or **Copy into New Window** (**Ctrl+K O**). Drag any session from
  **Current** onto the top, bottom, left, or right edge of the chat area to
  split in that direction, drag the divider to resize, switch between
  left/right and top/bottom layouts at any time without remounting chats, and
  **Dock** popped-out windows back with unsent drafts preserved.
- Multiple conversations per task, with distinct provenance for native and
  cross-device agent collaboration messages, pending queue indicators, and
  workspace-wide session collaboration MCP tools with task-tree search priority.
- Compact session rows show the conversation title and machine without repeating
  the task heading. Select the title or machine to open its chat; the separate
  arrow expands identities, access details and the **Unlink** action.
  The sidebar retains just the task title and toolbar controls above
  the Current/Link/Create tabs; use Link or Create rather than duplicate footer
  buttons, and the Tasks activity button to return to the task list.
- Device-local restoration of open task tabs, the active task, each task's
  selected chat, and **Current** / **Link** session ordering — defaulting to
  **Last response** (latest updated first), with support for manual
  drag-and-drop (**Alt+Up / Alt+Down**) or smart sorting by creation time,
  name, or machine. **Local sessions** discovery reads lightweight AHP 1.0
  session summaries directly without cold-loading historical session channels or
  waiting on remote Dev Tunnels; **All available sessions** queries remote peers
  concurrently with a bounded discovery deadline.
- Organize linked sessions into named, collapsible groups in **Current**.
  Drop a session on the middle of another row to create a group, or on a group
  to join it. Drop at a row edge to reorder. Rename a whole group in place
  (**F2**), and ungroup without unlinking or changing its chats. The layout is
  stored on this device, separately for each workspace and task.
- Searchable task trees, task tabs, and read-only planning documents.
- **Ctrl+PageUp / Ctrl+PageDown** switches to the previous/next open task tab,
  wrapping at either end without clearing chat drafts.
- **Ctrl+Shift+PageUp / Ctrl+Shift+PageDown** switches to the previous/next
  linked session within the current task, in **Current** list order with
  wraparound. Drafts are preserved and the selected chat input is focused.
  Session shortcuts wait for bindings to load and leave open dialogs in control.
- **F5** reconnects the active Agent Host chat and retries loading its model
  catalog while preserving unsent drafts, leaving open modal dialogs in control.
- Selecting a task or session opens its chat pane and automatically focuses the
  message input, preserving drafts and the caret. Background updates do not steal
  focus, and open dialogs keep control; selecting an unlinked task creates no chat.
- Sending with Enter or the send button immediately jumps to the latest output,
  without waiting for delivery. Shift+Enter stays a newline. Browsing older
  messages pauses automatic following until returning to the bottom or sending again.
- Task creation through the UI, a local agent, or CLI.
- Streaming Markdown, model options, image attachments, and terminal output.
- Offline syntax highlighting for language-tagged Markdown code blocks in chats
  and task documents, with light/dark theme colors, exact-source code/table
  copying, and one-click **Full width** expansion for wide Markdown tables and
  code/text blocks (stretching inline across wide panes or opening a full-window
  view in narrow panes). Unlabeled or unknown languages remain plain text. Blocks above
  65,536 characters stay fully readable/copyable without highlighting to bound
  rendering work.
- Message text supports up to **12,000 characters** (UTF-16 code units), with the
  same limit for local and remote chats. Task-creation chats include generated
  guidance in their first-message budget. Update both desktops to use the higher
  limit in remote chats.
- Inline and block math in chats and task documents, rendered offline with KaTeX.
- Offline Mermaid diagram rendering (` ```mermaid `) in chats and task documents,
  with light/dark theme adaptation, **Diagram / Source** switching, one-click
  raw Mermaid source copying, and **Full width** expansion.
- Clickable web links and source-owned file links, with authenticated remote
  transfer, client-side previews, local document opening and copyable link addresses.
- Collapsible tool activity keeps answers readable without losing execution details.
- Compact layouts, resizable panels, dark/light themes, and cached chat titles.
- Copilot-inspired neutral surfaces, rounded controls and message cards, and a
  softly elevated composer with a thin gray focus border. The light theme uses the
  selected "Sky & Lemon" palette: blue primary actions, lemon Task selection,
  sky-blue user messages, apricot notes, and subtle purple feature chips.
  Secondary controls and text selection stay neutral; green remains reserved for
  success states. Web and file links retain their separate blue palette, including
  linked bold and inline-code labels. New profiles start in light mode; saved
  theme preferences are preserved, and dark mode adopts VS Code Dark Modern
  chat surfaces (`#1f1f1f` chat canvas, `#181818` panels and code wells, `#cccccc`
  text, `#9d9d9d` secondary labels, `#2b2b2b` dividers, and `#212d3a` user bubbles).
- Native full screen: press **F11** or **Shift+Alt+Enter**, or use the titlebar's
  full-screen button, to fill the monitor and hide the Windows taskbar. Repeat to
  exit; window size and maximized state are restored. This does not change the
  system's taskbar settings. Escape keeps its normal dialog/chat behavior.
  Off-screen history skips layout during resizing without removing messages or
  resetting expanded tool/reasoning state. A chat following the latest reply stays
  at the bottom across full-screen and panel-size changes; browsing earlier
  messages does not jump back to the latest reply.
  Window resizing and zoom update pane geometry independently of task/chat
  content. Draft edits and viewport-only updates reuse the loaded transcript
  instead of traversing history and revalidating its screenshots.

## Download

Get the Windows x64 installer or ZIP from
[GitHub Releases](https://github.com/Leoncl2025/TaskContinuum/releases).
Extract the entire ZIP before launching and verify the published SHA-256
checksums. Electron is bundled, so launching requires neither Node.js nor npm.
Repository operations require Git.

Windows installer releases support automatic background checks and
downloads, followed by one-click **Restart and update**. Open **About and updates**
from the titlebar to check manually or turn automatic updates off. Ordinary
quitting never installs an update. Windows code signing is optional; the fixed
GitHub source, release metadata and installer checksums are still verified.
ZIP/development copies remain manual-only. Already released v0.2.0/v0.2.1 clients
need one manual upgrade to v0.2.2 or later; older clients without
an updater also require that initial manual upgrade.
See [desktop updates and release setup](docs/updates.md) for signing requirements,
required GitHub assets and session/draft protection.

## Get started

For a screenshot-based walkthrough, see the
[installation guide](docs/installation.md) ([简体中文](docs/installation.zh-CN.md)).

Open the workspace folder containing `.agentdesk/config.json`, or choose
**Create task repository**.

Use **New task** to create and publish generated task files to the configured
Git upstream. If publication fails, retain the local task rather than recreating
it. CLI creation remains local. Refresh after external edits.

## Agent Host Sessions

Chat requires a running VS Code Agent Host negotiating **AHP 1.0.0, 0.10.0, or 0.9.0** and an
authorized Copilot provider on the execution machine.
Host discovery versions are not treated as the negotiated wire version.
See [protocol compatibility](docs/remote-vscode.md#protocol-compatibility) before
upgrading a multi-device setup; existing sessions and bindings are retained.

Enable **Automatic workspace links**, then use:

- **Current** to open or unlink task conversations.
- **Link** to attach an existing chat.
- **Create** to explicitly create a chat.

Choose a model beside the composer. Approvals remain on the owner machine.
Reconnection preserves the original session and never automatically replays
messages. Unlinking does not delete history. Unsent drafts are not guaranteed
across restarts.

Returning to a loaded chat keeps its history visible while its subscription or
connection refreshes. Connection-status updates do not clear previously loaded
messages, and fresh snapshots and streamed replies update the same conversation.
The history is scoped to the current workspace, context, owner, session and chat;
a Host-confirmed empty snapshot still clears it. Reconnection validates a new
Host snapshot before replacing cached history, then continues incremental events.
For remote chats over paired gateways, snapshots above **256 KiB** transfer in
adaptive **64 KiB–1 MiB** byte-range chunks with on-disk `.snapshot.part`
breakpoint resumption, full SHA-256 verification and live incremental catch-up,
so slow or interrupted Dev Tunnel links can finish large histories without
restarting from byte zero or replaying any messages.

Restarting Task Continuum or reopening a workspace restores all task tabs that
were still open, in the same order, along with the active task and its exact
linked chat, including the owner, session and chat identities. Closed tabs are
not reopened, and tasks removed from the workspace are skipped.
The selection is stored only in this device's application profile, separately for
each workspace; it is not written to task files, Git or another device. The first
task/chat remains the default when nothing has been remembered.
Restoration waits for current bindings and uses normal Host authorization. An
offline chat stays selected; an unlinked or replaced chat is not silently
substituted. Choose another chat from **Current** if the saved one is no longer
linked. Missing tasks fall back to the first available task, and closing all task
tabs or unlinking the selected chat retains that explicit empty selection.
The previous active-only preference is read without losing its task/session
selection; other tabs can be remembered once opened in this version.
Only tab and selection identifiers are saved, not drafts, messages, credentials or
permissions. Storage failures are reported while current navigation remains
usable.

### Clickable links

HTTP(S) links in chats and task documents open in your default browser only when
clicked. File links in a chat use that chat's original execution owner: remote
files are fetched through the existing paired-device file-transfer service, not
looked up on the receiving machine. Absolute paths and `file:` URLs are supported;
relative links use the original chat's single verified working directory.

Received text and supported images open in a read-only preview with progress,
cancel and **Save local copy**. **Save and open locally** writes a verified copy
to a client-selected destination, then opens supported documents/images in that
client's default application. Executables and scripts stay preview/save-only.
Private application files remain blocked, and pairing and current chat access
are revalidated. See [file-link behavior](docs/remote-vscode.md#clickable-chat-links).

Copying selected chat text preserves hyperlinks as Markdown URLs in plain text
and as links in rich text. Right-click a link for **Copy link address**. Both copy
the original URL, not the client's temporary file-transfer path. Code-only copying
and formula rendering keep their existing behavior.

Chat Markdown preserves authored line breaks without adding blank lines around
list content or separating a list marker from its first paragraph.

Images can be pasted directly into the Agent Host message box; its compact
toolbar has no attachment picker.

Sent screenshots are shown even when the Host replaces embedded image bytes
with a `resource` file reference. Embedded images show thumbnails directly;
file-backed screenshots show a **Preview** card that fetches the image from the
original chat owner on click. Reopening old messages uses the same behavior.
Invalid, missing or unsupported image data is reported instead of disappearing.

Consecutive routine tool calls appear in one collapsed activity row with a count
and a live running summary. Expand it to inspect the original calls and their
outputs; terminal output still loads on demand. Failures, cancellations, approval
or authentication requests, and input prompts stay outside these groups. Text
answers keep their original position, and reasoning remains separately collapsible.

Math supports `\( ... \)` / `\[ ... \]`, `$...$` / `$$ ... $$`, and fenced `math`
blocks. Formulas inside tables keep their cell boundaries, including `|D|`.
Ordinary code samples stay literal. Invalid or unfinished formulas remain readable;
long display formulas scroll within the message. See [math rendering](docs/remote-vscode.md#math-in-messages-and-task-documents).

## Automatic workspace links

Remote access uses Microsoft Dev Tunnels and restricted SSH, requiring the
same Microsoft work-account owner on both devices and OS secure storage.
Install the official Dev Tunnel CLI; no OS SSH server is required.

Signed workspace metadata synchronizes through Git. Pairing, permissions, and
owner confirmation remain mandatory. Chat history, images, and credentials stay
outside Git. See [setup and recovery](docs/remote-vscode.md) and
[workspace synchronization](docs/workspace-git-sync.md).

## Development

With Node.js 24 and npm:

```powershell
npm ci
npm run dev
```

Use `npm run check` for validation, `npm run test:e2e` for desktop tests, and
`npm run dist:win` for packaging.

### Isolated AHP proof of concept

[Opt-in native Host test](e2e/ahp.spec.ts).

## Documentation

- [Task documents and CLI](docs/task-documents.md)
- [File transfer MCP](docs/file-transfer-mcp.md)
- [TaskContinuum agent tools: native collaboration and MCP fallback](docs/session-collaboration-mcp.md)
- [Third-party notices](THIRD_PARTY_NOTICES.md)

An independent project, not affiliated with VS Code or GitHub Copilot.
