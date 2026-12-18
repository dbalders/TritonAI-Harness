import contextlib
import io
import json
import unittest
from urllib.error import HTTPError

import announce


def release(i, tag="v1.2.3", **changes):
    row = {
        "id": i,
        "tag_name": tag,
        "draft": False,
        "prerelease": "-nightly." in tag,
        "published_at": "2026-12-20T00:00:00Z",
        "body": "New features",
        "html_url": "https://github.com/dbalders/TritonAI-Harness/releases/tag/" + tag,
    }
    row.update(changes)
    return row


class Tests(unittest.TestCase):
    def setUp(self):
        self.state = {"posts": {}, "since": "2026-12-17T20:13:59Z"}
        self.sent = []
        self.stable = release(1)
        self.nightly = release(2, "v1.2.4-nightly.20261221.180", published_at="2026-12-21T09:00:00Z")

    def run_feed(self, *feed, preview=False, fail=None):
        def send(msg):
            if fail:
                raise fail
            self.sent.append(msg["attachments"][0]["content"]["body"][0]["text"])
            return 202

        with contextlib.redirect_stdout(io.StringIO()):
            announce.announce(feed, self.state, lambda: None, send, preview)

    def test_catch_up_and_ignore_edits_or_recreated_tag(self):
        self.run_feed(self.nightly, self.stable)
        self.run_feed(self.nightly, dict(self.stable, body="Edited"), release(3))
        self.assertEqual(
            self.sent,
            [
                "[Stable] TritonAI Harness v1.2.3",
                "[Nightly] TritonAI Harness v1.2.4-nightly.20261221.180",
            ],
        )

    def test_skip_nonreleases(self):
        self.run_feed(
            release(1, draft=True),
            release(2, published_at=None),
            release(3, "v1.2.3-rc.1", prerelease=True),
            release(4, prerelease=True),
            release(5, "v1.2.3-nightly.20261221.123", prerelease=False),
        )
        self.assertFalse(self.sent)

    def test_preview_and_cutover(self):
        old = release(3, published_at="2026-12-01T10:00:00Z")
        self.run_feed(self.stable, preview=True)
        self.assertFalse(self.state["posts"])
        self.run_feed(old)
        self.assertFalse(self.sent)

    def test_invalid_start_date_stops_replay(self):
        self.state["since"] = ""
        with self.assertRaises(ValueError):
            self.run_feed(self.stable)
        self.assertFalse(self.sent)

    def test_conflicting_claim_prevents_post(self):
        def conflict():
            raise RuntimeError("stale ledger")

        with self.assertRaisesRegex(RuntimeError, "stale ledger"):
            announce.announce([self.stable], self.state, conflict, self.fail, False)

    def test_rejected_http_retries(self):
        with HTTPError("", 429, "", {}, io.BytesIO()) as error, self.assertRaises(HTTPError):
            self.run_feed(self.stable, fail=error)
        self.run_feed(self.stable)
        self.assertEqual(len(self.sent), 1)

    def test_uncertain_result_needs_verification(self):
        with self.assertRaises(TimeoutError):
            self.run_feed(self.stable, fail=TimeoutError())
        with self.assertRaisesRegex(RuntimeError, "unconfirmed"):
            self.run_feed(self.stable, self.nightly)
        self.assertEqual(self.state["posts"]["v1.2.3"]["status"], "unconfirmed")
        self.assertEqual(len(self.sent), 1)

    def test_card_and_html_contents(self):
        release_note = (
            "Intro & summary.\n\n"
            "Highlights:\n"
            "* **Default** mode fixes A < B & \"quotes\" by @someone in https://github.com/dbalders/TritonAI-Harness/pull/1\n"
            "* Ignore [evil link](https://evil.example/x) safely\n"
            "<details>Build log</details>\n"
            "Source commit: abc"
        )
        msg = announce.payload(dict(self.nightly, body=release_note))
        card = msg["attachments"][0]["content"]
        self.assertIn("fixes A < B", str(card))
        self.assertIn("[#1]", str(card))
        self.assertNotIn("Build log", str(card))
        self.assertNotIn("Source commit", str(card))
        self.assertEqual(card["actions"][0]["url"], self.nightly["html_url"])

        self.assertEqual(msg["title"], "[Nightly] TritonAI Harness v1.2.4-nightly.20261221.180")
        html = msg["html"]
        self.assertIn(f'<a href="{self.nightly["html_url"]}">{msg["title"]}</a>', html)
        self.assertIn("<p>Intro &amp; summary.</p>", html)
        self.assertIn("<p><strong>Highlights:</strong></p>", html)
        self.assertIn(
            '<ul><li><strong>Default</strong> mode fixes A &lt; B &amp; &quot;quotes&quot; by @someone · '
            '<a href="https://github.com/dbalders/TritonAI-Harness/pull/1">#1</a></li>'
            "<li>Ignore evil link safely</li></ul>",
            html,
        )
        self.assertNotIn("evil.example", html)
        self.assertNotIn("Build log", html)
        self.assertNotIn("Source commit", html)
        self.assertIn(f'<a href="{self.nightly["html_url"]}">View release on GitHub</a>', html)

    def test_empty_body_fallback(self):
        msg = announce.payload(dict(self.stable, body=""))
        self.assertIn("See the release on GitHub for details.", msg["html"])
        self.assertIn("See the release on GitHub for details.", str(msg["attachments"]))

    def test_size_limit_and_link_validation(self):
        msg = announce.payload(dict(self.stable, body="• More changes\n" * 10000))
        self.assertLessEqual(len(json.dumps(msg).encode()), 22000)
        self.assertIn("for more changes", str(msg["attachments"]))
        self.assertIn("for more changes", msg["html"])
        huge_line = announce.payload(dict(self.stable, body="• " + ("x" * 25000)))
        self.assertLessEqual(len(json.dumps(huge_line).encode()), 22000)
        self.assertIn("for more changes", huge_line["html"])
        with self.assertRaises(ValueError):
            announce.payload(dict(self.stable, html_url="https://elsewhere.example/"))


if __name__ == "__main__":
    unittest.main()
