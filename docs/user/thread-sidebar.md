# Working with threads

Use a separate thread for each task. Choose **New worktree** when a task needs its own Git branch and working directory; threads sharing a checkout share its branch, so TritonAI Harness blocks branch switches while one is running.

## Start a thread

- **Web and desktop**: **New thread** opens the project picker when you have multiple open projects (unless the sidebar is filtered to one project). `Shift`-click to start in the current project. To reuse an existing worktree, choose **New thread in this worktree** from the branch toolbar.
- **Mobile**: **New thread** uses the current, filtered, or last-opened project. Disable **Settings → General → Use last project** to pick every time.
- **Defaults**: New threads inherit your last model and mode unless the project sets its own model default.

### Start without a project

Threads don't require a project. Pick **No project** (or press `mod+alt+n` on web/desktop) to start a scratch thread in `~/.t3/scratch/<date>-<slug>-<id>`.

- Deleting a scratch thread leaves its folder on disk.
- Git branch, worktree, and diff controls are hidden (and scratch threads are unavailable if your T3 data directory itself is inside a Git repo).
- Choose **Turn into project** from the thread menu to promote the folder into a real project in place, then **Initialize Git** if needed.

### Start in the background and multi-model runs

- **Background start** (web/desktop): Press `Cmd+Enter` (macOS) or `Ctrl+Enter` (Windows/Linux) in a new thread to submit it and immediately open another draft with the same workspace mode and base branch.
- **Same prompt, multiple models** (web/desktop, Git projects): `Shift`-click models in a new thread's model picker to select several. Sending starts a separate thread and worktree for each model.

## Catch up on a project

Select a project's name in the web or desktop sidebar to open its overview.
It brings together requests waiting on you, work in progress, recent agent updates,
and the project's background memory notes. Follow a thread to see its full context;
an agent finishing a turn does not mean its work was reviewed or released.

The **In progress** list keeps a fixed order, with newer threads first. Progress
reports and tool activity update each row without moving it. **Latest updates**
stays ordered by recent activity.

The overview also suggests **What’s next** from this project's conversations and
keeps a short project description alongside its history. Opening the project checks
for new context automatically. Saved suggestions stay visible while an update runs;
unchanged context reuses the saved result. Suggestions need a Codex text generation
model configured on the project's environment.

Choose **Open draft** on a suggestion to prepare a short request in that
project. Its source conversations are attached as thread references so the agent can
read their history when needed. Review or edit the draft, then send it when ready.

Suggestions skip work in threads you have marked done, and they take into account the plugins you
have turned on. If a suggestion is stale anyway, open **Dismiss** and choose **Already done** or **Not relevant**.
It disappears, and the project stops suggesting it. **Restore** below the list brings back
hidden suggestions.

Use the folder icon to expand or collapse its threads without leaving the overview.
Projects keep their saved order by default, so starting a thread does not move its
project to the top. Saved project sorting preferences are preserved on each device.
Thread activity updates live. Memory notes appear as the background summarizer
processes your conversations; their source and last update are available on the page.

## Sidebar layout and organization

- **Resize or hide** (web/desktop): Drag the sidebar's right edge past its minimum width to hide it; hover the left window edge and click or drag the handle to bring it back.
- **Drop files onto a thread** (web/desktop): Drag files from your computer onto any thread row to open it and attach them to its composer.
- **Pin and reorder**: Pin a thread from its menu or drag threads between **Pinned**, **Active**, and **Done** (or drag out of **Snoozed** to wake). On mobile, use **Arrange threads** or **Move up / Move down** in the thread menu, then choose the **Done** button in the sheet header to return to the thread list. Custom order syncs across devices (requires an up-to-date server). Pinned threads can still be marked done automatically; marking a thread done removes its pin.
- **Undo** (web/desktop): Unpinning, marking done, snoozing, archiving, or discarding a draft shows a 5-second **Undo** toast (`mod+z`).
- **Titles**: Choose **Regenerate title** from a thread's menu, or customize title style in **Settings → Threads → Text generation → Thread title instructions** (global or per-project).

### Working section (beta)

Enabled by default (**Settings → General → Working section**, per device). Unpinned threads that are actively running—or waiting on subagents, watched PRs, or monitors—collapse into a **Working** section below Active, and return to the top of Active when they finish, fail, or need input.

While enabled, Active is sorted by most recent return (manual reordering is paused until you turn it off).

### Project folders

On web and desktop, active threads sit in a folder for each project that has active work.
Pinned projects come first, and an archived project's folder comes last and shows only while it
has active threads. Pinned threads stay above the folders, and Snoozed and Done stay below them.
A project with no active threads has no folder unless it is pinned or you pick it in the project
filter.

- Select a project's name to open its overview. Select the folder icon to open or close the
  folder. A closed folder shows how many threads it holds, and a dot when one of them needs you.
- Select **+** on a folder, or right-click it, to start a thread in that project.
- Drag a folder by its header to move it with all its threads. Moving a folder switches project
  sorting to Manual. Drag a thread to reorder it within its own folder.
- The Working section is off while folders are on.

To use one list without folders, turn off **Settings → Labs → Boring sidebar (group by project)**.
Each device keeps its own choice.

## Done, snooze, and archive

| Action      | When to use          | Effect                                                                                                                                                                         |
| ----------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Done**    | Task is done for now | Moves to **Done**; stays searchable; any new message reopens it. Dismisses unanswered async questions and closes idle terminals (and stops actions with `stopOnSettle: true`). |
| **Snooze**  | Defer until later    | Hides until wake time (thread keeps working in the background). Wakes early on approvals, questions, errors, or new messages.                                                  |
| **Archive** | Out of the way       | Leaves sidebar and search; lives in **Settings → Archive**. Refuses new messages (including from agents and scheduled tasks) until unarchived.                                 |

> Tip: If a scheduled task targets a thread, mark it done instead of archiving—archiving causes scheduled runs to fail.

### Automatic completion rules and hooks

- **Automatic completion**: By default, environments mark threads done after 14 days of inactivity or when their linked PR merges/closes (even while your apps are closed). Active work, pending questions/approvals, and waited-on background work prevent automatic completion. Only your own messages count as resuming work after a pull request closed. Configure rules in **Settings → Threads** (per environment or **All environments**), including **Keep threads with a PR**; changing a rule does not reopen threads already marked done.
- **Per-thread override**: Open a thread's menu → **Automatically mark done → Never** to exempt a single thread. **Follow settings** returns it to the rules in **Settings → Threads**.
- **Drag to mark done** (web/desktop): Press and drag down/up from a thread's **Done**, **Reopen**, or **Wake** button to act on a contiguous range (`Esc` cancels).
- **Offline done/snooze**: Queues locally (**Pending** / **Waiting to sync**) and syncs on reconnect; remote changes take precedence if the thread changed in the meantime.
- **Worktree cleanup when done**: Enable **Run in the thread's worktree when the thread is marked done** on a project action (or `"runOnSettle": true` in `t3.json`), e.g. `cargo clean`, to reclaim disk space automatically in worktree threads.

### Snooze options

On web and desktop, hover an active thread and click the clock beside its **Done** check to choose a wake time (also available with keyboard focus). Customize presets in **Settings → Threads → Snooze options** (durations like `3 hours` or times like `9:00 PM tomorrow`), or pick **Snooze → Custom…** for an exact date/time or duration. Choose **Wake thread** to bring a thread back early.

## Link a pull request

The server automatically links open PRs matching the branch of each thread that has not been marked done. On web/desktop, right-click any PR link in a thread and choose **Link to thread** or **Unlink from thread** to override it. Linked PRs help determine when a thread is marked done automatically.

## Find and reference work

- **Command palette** (`Cmd/Ctrl+K`): Searches threads across connected environments by title, branch, PR, project, and message contents (use `"exact phrase"` for exact matches). On mobile, use the thread list search (or `Cmd+K` on iPad with a keyboard).
- **Copy reference**: Copies the linked PR URL if one exists, otherwise a thread link that pastes into any composer as a thread chip. To force a thread link, click the chat title and choose **Copy → Thread** (right-click menus leave it out), or use **Copy thread** in the mobile long-press menu. **Thread ID** copies the bare ID for scripts and the `t3` CLI.

## Usage limits, subagents, and thread details

- **Usage limits**: When a provider hits a rate/usage limit (**Limited**), press **Resume** in an empty composer after reset (or send a message). If the provider reports a reset time, choose **Resume at reset** or **Snooze until reset**—or enable defaults in **Settings → Threads** (**Resume after usage limits** / **Snooze until limits reset**).
- **Subagents**: Follow delegated work from the conversation card or **Agents**. Stopping a parent thread also stops its delegated subagents. Subagents started internally by the provider are read-only; message the parent thread instead.
- **Running dev servers** (web/desktop): The thread details card lists local servers started by the thread's terminals or Claude agent with their ports. Click one to open it in the browser panel, or **Stop** to end it (macOS/Linux only).
- **Customize thread details**: Right-click the thread details card or open **Settings → Appearance → Thread details** to show/hide rows.

## Open a thread beside the one you are in

On web and desktop, subagents, side chats, and [threads on linked machines](./remote-access.md#read-a-linked-machines-threads) open as a tab in the right panel by default so your main thread stays visible.

- Hold `Cmd`/`Ctrl` while clicking (or middle-click) to open in the main view instead.
- Change the default in **Settings → Chat → Open subagents and side chats in**.
- From a right-panel tab, choose **Open in main view** to promote it.
- On mobile, they open in the inspector where available, or full screen otherwise.

## Side chats

Ask a quick side question about a thread without polluting its history. A side chat starts with the parent thread's context, folder, model, and permissions while the parent keeps working.

- **Start** (web/desktop): Send `/side <question>` or `/btw <question>`, or choose **Side chat** from the right panel's **+** menu.
- **Find later**: Listed under **Side chats** in thread details (web/desktop) or above the composer (mobile); hidden from the main sidebar.
- **Bring results back**: Click **Add to chat** in the side chat, or `@`-mention its title in the parent composer (not readable by external OpenCode servers).
- **Lifecycle**: Closing an unused side chat deletes it. Deleting or archiving the parent thread deletes or archives its side chats.

## Nightly appearance

Nightly builds show a starry sidebar header, including with the UC San Diego theme.
The `(Nightly)` label appears as text with a transparent background.
Use **Settings → Appearance → Environment identification** to choose artwork, a pill, or neither.
