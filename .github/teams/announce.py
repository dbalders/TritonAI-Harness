"""Send GitHub release notes to Teams. Run only from the trusted default branch."""

import base64
import datetime as dt
from html import escape
import json
import os
import re
import socket
import subprocess
import sys
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener
from zoneinfo import ZoneInfo

BRANCH = "teams-release-state"
VERSION = r"v\d+\.\d+\.\d+"
REPO = r"https://github\.com/[\w.-]+/TritonAI-Harness"
DEFAULT_TRITONAI_BASE_URL = "https://tritonai-api.ucsd.edu/v1"
DEFAULT_SUMMARY_MODEL = "api-default"
PR_BULLET = re.compile(r"^[-*]\s+(.+?)\s+by\s+@[^\s]+\s+in\s+(" + REPO + r"/pull/(\d+))$")
INTERNAL_PREFIX = re.compile(
    r"^(?:ci|docs|test|tests|build|style|refactor|revert)(?:\([^)]*\))?!?\s*:\s*",
    re.IGNORECASE,
)
CHORE_PREFIX = re.compile(r"^chore(?:\(([^)]*)\))?!?\s*:\s*", re.IGNORECASE)
USER_CHORE_SCOPES = frozenset({"plugins", "upstream", "sync", "provider"})
USER_PREFIX = re.compile(r"^(?:feat|fix|perf)(?:\(([^)]*)\))?!?\s*:\s*", re.IGNORECASE)
INTERNAL_SCOPES = frozenset({"ci", "test", "tests", "lint", "deps"})
PR_LINK = re.compile(r" · \[#(\d+)\]\((" + REPO + r"/pull/\1)\)$")
BOLD_TEXT = re.compile(r"\*\*([^*\n]+)\*\*")
PACIFIC = ZoneInfo("America/Los_Angeles")
SUMMARY_PROMPT = (
    "Rewrite these TritonAI Harness release changes into 2 to 5 short, user-facing, "
    "feature-based bullet points for a Microsoft Teams announcement. "
    "Output ONLY markdown bullets starting with '- '. "
    "Group related items by user-facing feature, platform support, or fix. "
    "Omit author handles, PR numbers, commit prefixes, internal CI/build checks, "
    "and repository maintenance details. "
    "Include platform notes (such as Linux packages) when relevant. "
    "Never invent changes not present in the input. "
    "If no user-facing changes remain, output only: - Maintenance and build reliability updates."
)


def kind(r):
    if r.get("draft") is not False or not r.get("published_at"):
        return None
    tag = r["tag_name"]
    if r["prerelease"] is True and re.fullmatch(VERSION + r"-nightly\.\d{8}\.\d+", tag):
        return "Nightly"
    if r["prerelease"] is False and re.fullmatch(VERSION, tag):
        return "Stable"
    return None


def capitalize_sentence(text):
    first_word = text.split(None, 1)[0] if text else ""
    if any(c.isupper() for c in first_word):
        return text
    if text and text[0].islower():
        return text[0].upper() + text[1:]
    return text


def sanitize_text(text):
    text = re.sub(r"<[^>]*>", "", text).replace("`", "")
    text = re.sub(r"!?\[([^\]]+)\]\([^)]+\)", r"\1", text)
    return text.strip()


def clean_pr_title(title):
    cleaned = sanitize_text(title)
    if not cleaned or INTERNAL_PREFIX.match(cleaned):
        return None
    chore_match = CHORE_PREFIX.match(cleaned)
    if chore_match:
        raw_scope = (chore_match.group(1) or "").strip().lower()
        scopes = [s for s in re.split(r"[,/\s]+", raw_scope) if s]
        if not scopes or not any(s in USER_CHORE_SCOPES for s in scopes):
            return None
        cleaned = cleaned[chore_match.end() :].strip()
    else:
        user_match = USER_PREFIX.match(cleaned)
        if user_match:
            raw_scope = (user_match.group(1) or "").strip().lower()
            scopes = [s for s in re.split(r"[,/\s]+", raw_scope) if s]
            if scopes and all(s in INTERNAL_SCOPES for s in scopes):
                return None
            cleaned = cleaned[user_match.end() :].strip()
    return capitalize_sentence(cleaned) if cleaned else None


def parse_body(body):
    text = re.sub(r"<details\b.*?</details>", "", body or "", flags=re.IGNORECASE | re.DOTALL)
    items = []
    summary_inputs = []
    saw_pr = False
    kept_pr = False
    for raw in text.splitlines():
        line = raw.strip()
        if not line or re.match(
            r"^(?:This is an opt-in nightly testing prerelease\.|"
            r"(?:Source|Plugins) commit:|(?:\*\*|\[)Full changelog|"
            r"#+\s*Platform notes)",
            line,
            re.IGNORECASE,
        ):
            continue
        if re.match(r"^#+\s*What.s Changed", line, re.IGNORECASE):
            continue
        if line.startswith(("macOS: available", "Windows: available")):
            continue
        pr_match = PR_BULLET.match(line)
        if pr_match:
            saw_pr = True
            pr_title, pr_url, pr_num = pr_match.groups()
            cleaned = clean_pr_title(pr_title)
            if cleaned:
                kept_pr = True
                items.append(f"• {cleaned} · [#{pr_num}]({pr_url})")
                summary_inputs.append(f"- {sanitize_text(pr_title)}")
            continue
        line = sanitize_text(line)
        line = re.sub(r"^[-*]\s+", "• ", line)
        line = re.sub(r"^#+\s+(.+)", r"**\1**", line)
        line = re.sub(r" in (" + REPO + r"/pull/(\d+))$", r" · [#\2](\1)", line)
        if line.strip():
            items.append(line)
            summary_inputs.append(line)
    if saw_pr and not kept_pr:
        items.insert(0, "• Maintenance and build reliability updates.")
    return items, summary_inputs, saw_pr and kept_pr


def descriptions(body):
    items, _, _ = parse_body(body)
    yield from items


def parse_summary_bullets(text):
    if not isinstance(text, str) or not text.strip():
        return None
    cleaned = re.sub(r"<think\b.*?</think>", "", text, flags=re.IGNORECASE | re.DOTALL)
    bullets = []
    for raw in cleaned.splitlines():
        line = raw.strip()
        if not line:
            continue
        match = re.match(r"^(?:[-*•])\s+(.+)$", line)
        if not match:
            continue
        item = sanitize_text(match.group(1))
        if not item or len(item) > 300 or "@" in item or re.search(r"https?://", item, re.IGNORECASE):
            return None
        bullets.append(f"• {item}")
    if not (1 <= len(bullets) <= 6):
        return None
    return bullets


def parse_chat_completion(data):
    choices = data.get("choices") if isinstance(data, dict) else None
    if not isinstance(choices, list) or not choices:
        return None
    choice = choices[0]
    if not isinstance(choice, dict) or choice.get("finish_reason") != "stop":
        return None
    message = choice.get("message")
    if not isinstance(message, dict):
        return None
    return parse_summary_bullets(message.get("content"))


def summarize_with_tritonai(tag, label, summary_inputs):
    api_key = os.environ.get("TRITONAI_API_KEY", "").strip()
    if not api_key or not summary_inputs:
        return None
    base = (os.environ.get("TRITONAI_API_BASE_URL", "").strip() or DEFAULT_TRITONAI_BASE_URL).rstrip("/")
    parsed = urlsplit(base)
    if parsed.scheme != "https" or not parsed.hostname:
        return None
    endpoint = base + ("/chat/completions" if base.endswith("/v1") else "/v1/chat/completions")
    model = os.environ.get("TEAMS_SUMMARY_MODEL", "").strip() or DEFAULT_SUMMARY_MODEL
    body = {
        "model": model,
        "temperature": 0.2,
        "max_tokens": 1000,
        "messages": [
            {"role": "system", "content": SUMMARY_PROMPT},
            {
                "role": "user",
                "content": f"Release: [{label}] TritonAI Harness {tag}\n\nChanges:\n" + "\n".join(summary_inputs),
            },
        ],
    }
    req = Request(
        endpoint,
        data=json.dumps(body).encode(),
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {api_key}",
        },
    )
    try:
        with build_opener(NoRedirect).open(req, timeout=25) as reply:
            data = json.loads(reply.read().decode())
        return parse_chat_completion(data)
    except Exception:  # noqa: BLE001 - summary is best-effort; never fail or leak secrets.
        print(
            "Warning: Teams release summary unavailable; using cleaned release notes.",
            file=sys.stderr,
        )
        return None


def inline_html(text):
    escaped = escape(text, quote=True)
    escaped = BOLD_TEXT.sub(r"<strong>\1</strong>", escaped)
    return PR_LINK.sub(r' · <a href="\2">#\1</a>', escaped)


def render_html(title, subtitle, url, items):
    safe_url = escape(url, quote=True)
    parts = [
        f'<p><strong><a href="{safe_url}">{escape(title)}</a></strong><br>{escape(subtitle)}</p>',
        "<p><strong>What’s changed</strong></p>",
    ]
    bullets = []

    def flush():
        if bullets:
            parts.append("<ul>" + "".join(bullets) + "</ul>")
            bullets.clear()

    for line in items:
        if line.startswith("• "):
            bullets.append(f"<li>{inline_html(line[2:])}</li>")
        else:
            flush()
            if line == "Highlights:":
                parts.append("<p><strong>Highlights:</strong></p>")
            else:
                parts.append(f"<p>{inline_html(line)}</p>")
    flush()
    parts.append(f'<p><a href="{safe_url}">View release on GitHub</a></p>')
    return "".join(parts)


def payload(r, summarize=None):
    label = kind(r)
    tag = r["tag_name"]
    url = r["html_url"]
    if not label or not re.fullmatch(REPO + "/releases/tag/" + re.escape(tag), url):
        raise ValueError("Invalid release")
    published = dt.datetime.fromisoformat(r["published_at"].replace("Z", "+00:00"))
    date = published.astimezone(PACIFIC).strftime("%b %-d, %Y")
    title = f"[{label}] TritonAI Harness {tag}"
    subtitle = f"Released {date} · {'Opt-in testing build' if label == 'Nightly' else 'Stable release'}"

    def block(text, **style):
        return dict(type="TextBlock", text=text, wrap=True, **style)

    def build(entries):
        effective = entries or ["See the release on GitHub for details."]
        lines = [
            block(title, weight="Bolder", size="Medium", color="Accent" if label == "Nightly" else "Good"),
            block(subtitle, spacing="Small", isSubtle=True, size="Small"),
            block("What’s changed", weight="Bolder", separator=True, spacing="Medium"),
            *(
                block(line, spacing="Small", **({"weight": "Bolder"} if line == "Highlights:" else {}))
                for line in effective
            ),
        ]
        card = {
            "type": "AdaptiveCard",
            "version": "1.2",
            "body": lines,
            "actions": [{"type": "Action.OpenUrl", "title": "View release on GitHub", "url": url}],
        }
        return {
            "type": "message",
            "title": title,
            "html": render_html(title, subtitle, url, effective),
            "attachments": [
                {
                    "contentType": "application/vnd.microsoft.card.adaptive",
                    "contentUrl": None,
                    "content": card,
                }
            ],
        }

    parsed_items, summary_inputs, should_summarize = parse_body(r.get("body"))
    source_items = None
    if should_summarize and summarize is not None:
        source_items = summarize(tag, label, summary_inputs)
    items = []
    for line in source_items or parsed_items:
        items.append(line)
        if len(json.dumps(build(items)).encode()) > 22000 or len(items) > 52:
            items.pop()
            items.append("See the full release on GitHub for more changes.")
            while len(items) > 1 and len(json.dumps(build(items)).encode()) > 22000:
                items.pop(-2)
            break
    return build(items)


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def github(path, update=None):
    cmd = ["gh", "api", f"repos/{os.environ['GITHUB_REPOSITORY']}/{path}"]
    data = None
    if update:
        cmd.extend(["--method", "PUT", "--input", "-"])
        data = json.dumps(update)
    # Keep webhook and model credentials out of child processes.
    env = {
        k: v
        for k, v in os.environ.items()
        if k not in {"TEAMS_WEBHOOK", "TRITONAI_API_KEY", "TRITONAI_API_BASE_URL"}
    }
    return json.loads(subprocess.check_output(cmd, text=True, input=data, env=env))


def load_ledger():
    # Never initialize on a missing ledger. A reset could replay old releases.
    file = github(f"contents/posts.json?ref={BRANCH}")
    ledger = json.loads(base64.b64decode(file["content"]))
    sha = file["sha"]

    def save():
        nonlocal sha
        data = json.dumps(ledger, indent=2, sort_keys=True) + "\n"
        response = github(
            "contents/posts.json",
            {
                "branch": BRANCH,
                "message": "Record Teams release delivery",
                "sha": sha,
                "content": base64.b64encode(data.encode()).decode(),
            },
        )
        sha = response["content"]["sha"]

    return ledger, save


def post(msg):
    req = Request(
        os.environ["TEAMS_WEBHOOK"],
        data=json.dumps(msg).encode(),
        headers={"Content-Type": "application/json"},
    )
    with build_opener(NoRedirect).open(req, timeout=30) as reply:
        return reply.status


def announce(releases, ledger, save, send, preview, summarize=None):
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z", ledger["since"]):
        raise ValueError("Invalid delivery start date")
    posts = ledger["posts"]
    for r in sorted(filter(kind, releases), key=lambda row: row["published_at"]):
        tag = r["tag_name"]
        if r["published_at"] < ledger["since"]:
            continue
        if tag in posts or any(p["id"] == r["id"] for p in posts.values()):
            continue
        card = payload(r, summarize=None if preview else summarize)
        if preview:
            print("Would announce", tag)
            continue
        # Compare-and-swap before POST. If the response is lost, never blindly resend.
        entry = posts[tag] = {"id": r["id"], "status": "unconfirmed"}
        save()
        try:
            status = send(card)
        except URLError as exc:
            if (isinstance(exc, HTTPError) and 400 <= exc.code < 500) or isinstance(
                exc.reason, (socket.gaierror, ConnectionRefusedError)
            ):
                del posts[tag]  # Rejected or never connected. Retry next run.
                save()
            raise
        entry.update(status="accepted", http=status)
        save()
        print("Teams accepted", tag, status)
    if any(post["status"] != "accepted" for post in posts.values()):
        raise RuntimeError("Check unconfirmed entries against Teams run history before retrying.")
    print("Checked public releases against", len(posts), "recorded deliveries.")


def main():
    url = urlsplit(os.environ["TEAMS_WEBHOOK"])
    if (
        url.scheme != "https"
        or not (url.hostname or "").endswith(".api.powerplatform.com")
        or "/workflows/" not in url.path
        or not parse_qs(url.query).get("sig")
    ):
        raise ValueError("Invalid Teams webhook")
    ledger, save = load_ledger()
    releases = github("releases?per_page=100")
    preview = os.environ.get("PREVIEW") != "false"
    announce(
        releases,
        ledger,
        save,
        post,
        preview,
        summarize=None if preview else summarize_with_tritonai,
    )


if __name__ == "__main__":
    try:
        main()
    except Exception as err:  # noqa: BLE001 - sanitize all errors before writing public logs.
        # Do not log the signed webhook URL or release content.
        print(
            "::error::Teams release check failed.",
            type(err).__name__,
            getattr(err, "code", ""),
            "Check the delivery ledger and Teams run history.",
            file=sys.stderr,
        )
        sys.exit(1)
