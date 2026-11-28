# Permission Modes

A permission mode controls how much the agent does on its own and when it stops to ask you.
A new thread names its mode under the composer. In a thread on your default mode, open the
model picker and choose **Permissions** at its bottom, or press `mod+shift+a`. A thread on
another mode shows the mode next to the model.

The mode is set per thread, from the mode control in the message composer. Changing it in one
thread does not change any other thread. A thread created from inside another thread keeps that
thread's mode. New threads opened in the app remember the last mode you chose in the composer
on that device, including after restarting the app. Until you choose a mode, new threads use
your app or project default, which starts as **Auto**. Existing threads and their explicit
composer choices keep their mode.

On web and desktop, an unsent draft also keeps the mode stored when it was created, including
after an upgrade or a change to app/project defaults. A draft created earlier in Full access
therefore stays in Full access until you change its mode. Changing the draft's project or
machine applies the current remembered mode or destination default, unless you chose a mode
specifically for that draft.

An administrator can cap the modes available on a machine with a
[managed policy](./managed-policy.md#permission-modes); modes above the cap show who manages them.

Approve or reject requests in the conversation to let the agent continue. Permission modes do
not prevent the agent from asking questions about the task. Subagent approval requests appear in
the parent conversation with the subagent's name, so you can respond without switching threads.

**Supervised**: where supported, safe read-only work may proceed without a prompt. Commands that
need additional permissions, file-changing operations, and write tools pause and wait for approval.
Exact command handling depends on the provider; work outside the workspace remains restricted.

**Auto-accept edits**: auto-approve edits, ask before other actions. File changes go through
without prompting; commands and anything else still stop for approval.

**Auto** (default): routine actions proceed without you; risky ones still ask. How this is enforced depends
on the provider: Codex delegates routine approvals to an AI reviewer, Claude uses its own auto
permission mode, and providers without an equivalent (such as OpenCode) fall back to asking, like
Supervised.

**Full access**: allow commands and edits without prompts. The agent runs
unattended until it finishes or asks a question of its own.

Approvals appear inline in the conversation. Approve or reject one and the agent continues from
there.

Choose an app or project default in **Settings → Threads → New threads → Permissions**. Saved overrides keep
their selected mode and supply the fallback before you choose a composer mode. With no saved
override or remembered choice, new threads use **Auto**, including after an upgrade;
existing threads are unchanged.

## Opening Websites in the Browser

When an agent asks to open a website in the TritonAI browser, the approval shows the complete
address, so check it before you allow it. Blank tabs and local dev servers, such as
`localhost:5173`, open without asking.

- **Codex** asks in every mode except **Full access**, whichever browser tools it uses, including
  the ones it reaches through the TritonAI Harness tool server.
- **Claude** asks in **Supervised** and **Auto-accept edits**. In **Auto** and **Full access**,
  Claude opens websites without asking.
- Other providers follow their own tool approval settings for the browser.

Opening a tab under a named browser profile, which uses that profile's saved sign-ins, also asks,
and the approval names the profile.

**Always allow this session** lets the agent keep browsing in that thread without asking again. It
covers every tab and every browser profile in the thread, including profiles with saved sign-ins,
so choose **Approve** if you want to approve each website or profile separately.

If a website forwards the browser to a different site, the agent is told afterwards that the page
ended up somewhere else and that the new site was not approved. This applies to Codex and Claude
browser tools, including pages started from a local address such as `localhost:5173`. Pages
opened through a dev-server port target are not checked. This check happens only after the page
has loaded. It does not block the
forwarding, and it does not stop a site or tracker from seeing your network address. Opening any
website reveals your network address to that site.

## Git Push Hooks Below Full Access

When an agent below **Full access** opens a pull request with TritonAI Harness's built-in pull
request tool and the push would run local Git hooks (`pre-push`, `reference-transaction`, or
`hook.<name>.command`), TritonAI Harness asks you every time, naming the branch and the hook files
or commands, before pushing.

- Declining cancels the push. There is no "always allow" option, and Plan mode asks too.
- Providers that can't show this prompt push without running hooks and tell the agent.
- Direct shell commands (`git push`, `gh pr create`) follow the provider's normal command approval
  rules instead.

## Choosing a Mode

Use **Full access** for work in a worktree or a sandbox you can throw away.

Use **Supervised** when you want commands needing additional permissions and file changes to wait
for approval, or the first time you run an unfamiliar task.

**Auto-accept edits** suits refactors where the edits are the point and you only care about the
shell commands.

## Provider Behavior

Each provider maps these modes onto its own approval and sandbox settings. For Codex,
**Supervised** uses the `untrusted` approval policy and a read-only sandbox. A limited allowlist of
safe read-only commands may run inside that sandbox without a separate approval; commands needing
additional permissions, file-changing operations, and write tools ask first. **Full access**
disables approval prompts and sandbox restrictions for Codex. The labels above describe the shared
boundary; the exact per-provider translation is internal and may change.

- **Auto mode**: Supported by Codex, Claude, Cursor, Grok, Antigravity (account-dependent; falls
  back to Supervised if unavailable), and fx. Providers without an equivalent (including OpenCode)
  fall back to asking.
- **Claude**: In **Auto**, asks about actions its review leaves open (unavailable if disabled in
  Claude settings or by the model). In **Full access**, Claude's own settings can still require
  approval or block dangerous removals. Dangerous-removal safety checks reject the command with
  the original warning; Claude can use a safe rewrite when the warning supplies one, otherwise it
  continues without the removal and tells you what it skipped. While a Claude approval is
  pending, type a text reply to decline that request and give feedback directly to the agent that
  asked, including a subagent. Other pending requests stay unanswered.
- **Codex**: In **Full access**, skips dangerous-command prompts, though managed network
  restrictions can still prompt unless commands were allowed for the session.
- **Grok**: No **Auto-accept edits** (falls back to Supervised). **Supervised** maps to ask mode
  even if the Grok CLI config is set to always-approve, and **Full access** to always-approve.
  File approvals offer a session-wide allow; command approvals do not.
- **fx**: No **Auto-accept edits**; **Full access** requires fx 0.0.14 or later (otherwise it falls
  back to Supervised).
- **Muse Code and Kiro**: Only **Supervised** and **Full access** (other modes fall back to
  Supervised). In **Supervised**, Kiro also asks you to review a turn's file changes; see
  [Kiro permissions](./providers-kiro.md#permission-modes).
- **Antigravity**: May still send native approval prompts in **Full access**.
- **ACP Registry agents**: TritonAI Harness answers their approval requests according to the
  selected mode; see [ACP Registry permissions](./providers-acp.md#permissions-and-terminals).

Mobile offers the same four modes with the same labels and descriptions.

See the [provider guides](./install.md#providers) for setup and provider-specific limits.
