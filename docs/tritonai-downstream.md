# TritonAI Harness Downstream Operations

TritonAI Harness is the UCSD-oriented downstream of upstream T3 Code. The downstream should stay Codex-first: runtime work should assume `codex app-server` is invoked ad hoc, with TritonAI-specific provider/model configuration passed explicitly by the Harness process.

## Branch Structure

- `vendor/t3code-main`: clean mirror of upstream `https://github.com/pingdotgg/t3code.git` `main`.
- `main`: active TritonAI Harness product branch.
- `sync/upstream-*`: generated branches from upstream sync attempts.
- `sync/release-*`: generated branches from parent release sync attempts.

Use project-specific branch names. Do not create tool-owned branch prefixes such as `codex/...`.

Merge `sync/*` PRs with a merge commit, never a squash. See "Ancestry Rules" in [tritonai-sync-automation.md](./tritonai-sync-automation.md).

## Local Upstream Sync

The sync script creates a temporary git worktree so the normal checkout can stay dirty while the merge is evaluated elsewhere.

Dry orientation run:

```sh
vp run tritonai:sync:check
```

Review run with the configured Codex command:

```sh
export TRITONAI_SYNC_AGENT_COMMAND='codex exec "$(cat "$TRITONAI_SYNC_AGENT_PROMPT_FILE")" > "$TRITONAI_SYNC_AGENT_RESPONSE_FILE"'
vp run tritonai:sync:review
```

Push a generated sync branch and open a PR:

```sh
vp run tritonai:sync:pr
```

The script exits with:

- `0`: already current, auto-merge-ready, or allowed needs-review result.
- `2`: human review needed.
- `1`: script, git, or environment failure.

Useful environment overrides:

- `TRITONAI_SYNC_DOWNSTREAM_BRANCH=main`
- `TRITONAI_SYNC_UPSTREAM_REMOTE=upstream`
- `TRITONAI_SYNC_UPSTREAM_URL=https://github.com/pingdotgg/t3code.git`
- `TRITONAI_SYNC_UPSTREAM_BRANCH=main`
- `TRITONAI_SYNC_CHECKS="vp run typecheck && vp run test"`
- `TRITONAI_SYNC_AGENT_SECRET_ENV_ALLOWLIST="CODEX_HOME,TRITONAI_HOME,TRITONAI_API_KEY"`

## Codex Review Command

The sync script owns git, branch publishing, PR creation, and optional PR merge. Codex should only review the temporary worktree and write a JSON decision to the response file.

Example:

```sh
export TRITONAI_SYNC_AGENT_COMMAND='codex exec "$(cat "$TRITONAI_SYNC_AGENT_PROMPT_FILE")" > "$TRITONAI_SYNC_AGENT_RESPONSE_FILE"'
```

The response must be JSON:

```json
{
  "auto_merge": false,
  "reason": "short reason",
  "summary": "what happened",
  "risks": ["risk or follow-up"]
}
```

For now, use GLM 5.3 Flash as the review model if your Codex config exposes it. Do not add non-Codex review commands or provider assumptions to this path.

## Release Control

Installer and updater changes should consume GitHub Release assets from `UCSD/TritonAI-Harness` only after the Harness repo publishes compatible Electron assets:

- `latest-mac.yml`
- `latest-ucsd-mac.yml`
- `latest.yml`
- macOS `.dmg`
- Windows `.exe`
- `.blockmap` files

Branches are for source integration. GitHub Releases are for installer and updater consumption.

Official macOS and Windows artifact builds must explicitly bind their packaged updater metadata to
the TritonAI Harness release repository. Set the repository for each isolated platform build; do
not rely on an ambient fork or upstream remote:

```sh
export T3CODE_DESKTOP_UPDATE_REPOSITORY="UCSD/TritonAI-Harness"
node scripts/build-desktop-artifact.ts --platform mac --target dmg --arch arm64
node scripts/build-desktop-artifact.ts --platform win --target nsis --arch x64
```

Use `--mock-updates` only for a deliberately local mock-update artifact. macOS and Windows
builds stop before expensive packaging when neither production nor mock updater configuration is
present, and the final assembled app is independently checked for `resources/app-update.yml`.

To prepare a PR that merges the latest stable parent T3 Code release into TritonAI Harness:

```sh
vp run tritonai:release-sync:pr
```

Useful release-sync overrides:

- `TRITONAI_RELEASE_SYNC_DOWNSTREAM_BRANCH=main`
- `TRITONAI_RELEASE_SYNC_BRANCH_PREFIX=sync/release-`
- `TRITONAI_RELEASE_SYNC_PARENT_REPO=pingdotgg/t3code`
- `TRITONAI_RELEASE_SYNC_CHECKS="vp check && vp run typecheck"`
