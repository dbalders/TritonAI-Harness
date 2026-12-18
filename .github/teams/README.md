# Teams release updates

After Nightly or Release finishes, GitHub checks the 100 most recent releases for
published stable and nightly tags. A twice-hourly check catches manual publishes
and missed events. Only the default branch runs the sender. It ignores upstream
run artifacts and never downloads release assets.

The **teams-updates** environment restricts the **TEAMS_RELEASE_WEBHOOK** secret
to main. Keep the signed URL out of the repository and logs. Set the repository
variable **TEAMS_UPDATES_ENABLED** to false to pause new jobs. Manual dispatch
defaults to preview mode and lists pending tags without sending or writing.

Each webhook payload includes `title` and `html` alongside the Adaptive Card
`attachments` array. To make posted messages editable directly in Teams, point
the Power Automate workflow at **Post message in a chat or channel** with
**Post as: User**, switch the **Message** field to Code View (`</>`), and set
it to `@{triggerBody()?['html']}` (leave **Subject** blank, since `html`
includes the linked title). Existing Adaptive Card webhook workflows continue
to work via `attachments`.

Auto-generated PR bullet lists (such as Nightly releases) drop internal
`ci`/`docs`/`test`/`build`/`style`/`refactor`/`revert` PRs (and non-user `chore`
PRs, while keeping `chore(plugins/upstream/sync/provider)`) and strip
`by @author` attributions and commit prefixes. When **TRITONAI_API_KEY** is
present, those auto-generated notes are further condensed into 2–5 feature-based
bullets using the TritonAI gateway (`api-default` by default, or
**TEAMS_SUMMARY_MODEL**), automatically falling back to the cleaned bullet list
on any error. Hand-written release notes (such as Stable releases) are kept as
written.

The separate **teams-release-state** branch contains only public delivery metadata
in posts.json. Preserve its UTC start time and the previous release IDs and tags.
The sender records a claim before posting. If the outcome is ambiguous the job
fails and leaves the claim in place. Check the workflow run history in Teams and
the channel itself. Mark a confirmed post accepted, or remove just the failed
entry after verifying it was never delivered. A webhook acceptance confirms
submission to the workflow. Teams run history shows whether the post succeeded.

Run the offline tests with `python3 -B -m unittest discover -s .github/teams`.
