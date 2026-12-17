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

    def test_card_contents(self):
        release_note = "## What's Changed\n* Fix a startup crash by @someone in https://github.com/dbalders/TritonAI-Harness/pull/1\n<details>Build log</details>\nSource commit: abc"
        msg = announce.payload(dict(self.nightly, body=release_note))
        card = msg["attachments"][0]["content"]
        self.assertIn("Fix a startup crash", str(card))
        self.assertIn("[#1]", str(card))
        self.assertNotIn("Build log", str(card))
        self.assertNotIn("Source commit", str(card))
        self.assertEqual(card["actions"][0]["url"], self.nightly["html_url"])

    def test_size_limit_and_link_validation(self):
        msg = announce.payload(dict(self.stable, body="• More changes\n" * 10000))
        self.assertLess(len(json.dumps(msg)), 24000)
        self.assertIn("for more changes", str(msg))
        with self.assertRaises(ValueError):
            announce.payload(dict(self.stable, html_url="https://elsewhere.example/"))


if __name__ == "__main__":
    unittest.main()
