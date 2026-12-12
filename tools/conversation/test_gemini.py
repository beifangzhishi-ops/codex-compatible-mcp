import json
import unittest
from unittest.mock import patch

import gemini


def turn(tid, text, answer, seconds):
    return [[ "c_test", tid], None, [[text]],
            [[[tid + "_draft", ["draft"]], [tid + "_answer", [answer]]],
             None, None, tid + "_answer"], [seconds, 0]]


def snapshot():
    return [[None, [turn("r_2", "Second", "第二个回答", 2),
                    turn("r_1", "First", "**第一个回答**", 1)],
             [True, "测试标题"], "abc123"], None, False]


class GeminiTests(unittest.TestCase):
    def test_urls(self):
        self.assertEqual(gemini.share_id("https://share.gemini.google/B4qWIywEZB4b"), "B4qWIywEZB4b")
        self.assertEqual(gemini.share_id("https://g.co/gemini/share/abc123"), "abc123")
        self.assertEqual(gemini.canonical_url("https://gemini.google.com/share/abc123?social_preview=true"),
                         "https://gemini.google.com/share/abc123")
        for url in ("http://gemini.google.com/share/abc123",
                    "https://gemini.google.com.evil.test/share/abc123",
                    "https://gemini.google.com/app/abc123",
                    "https://user@gemini.google.com/share/abc123"):
            self.assertIsNone(gemini.share_id(url))

    def test_short_url(self):
        with patch.object(gemini, "opener") as op:
            op.return_value.open.return_value.__enter__.return_value.geturl.return_value = (
                "https://gemini.google.com/share/abc123?social_preview=true")
            self.assertEqual(gemini.canonical_url("https://share.gemini.google/short"),
                             "https://gemini.google.com/share/abc123")

    def test_rpc_and_chronological_selected_answers(self):
        frame = json.dumps([["wrb.fr", gemini.RPC, json.dumps(snapshot()), None]])
        payload = gemini.decode_rpc(")]}'\n\n" + str(len(frame)) + "\n" + frame)
        title, records = gemini.parse(payload, "abc123")
        self.assertEqual(title, "测试标题")
        self.assertEqual([r["text"] for r in records],
                         ["First", "**第一个回答**", "Second", "第二个回答"])
        self.assertEqual([r["turn_id"] for r in records], ["r_1", "r_1", "r_2", "r_2"])
        with self.assertRaises(ValueError):
            gemini.parse(payload, "different")
        with self.assertRaises(ValueError):
            gemini.decode_rpc(")]}'\n\n[]")

    def test_missing_selected_answer_preserves_turn_and_other_answers(self):
        payload = snapshot()
        first = payload[0][1][1]
        first[3][0][1][1] = None
        _, records = gemini.parse(payload, "abc123")
        self.assertEqual([r["type"] for r in records],
                         ["message", "missing_answer", "message", "message"])
        self.assertEqual(records[1]["id"], first[3][3])
        self.assertEqual(records[1]["text"], "[Answer omitted by the original Gemini share]")
        self.assertEqual(records[2]["text"], "Second")
        self.assertEqual(records[3]["text"], payload[0][1][0][3][0][1][1][0])
        first[3][0][1][1] = {"unexpected": True}
        with self.assertRaisesRegex(ValueError, "Unsupported Gemini Share answer"):
            gemini.parse(payload, "abc123")
        first[3][3] = "unknown-selected-id"
        with self.assertRaisesRegex(ValueError, "Unsupported Gemini Share answer"):
            gemini.parse(payload, "abc123")

    def test_redirect_rejects_unrelated_destinations(self):
        from urllib.request import Request
        with self.assertRaises(ValueError):
            gemini.ShareRedirect().redirect_request(
                Request("https://share.gemini.google/short"), None, 302, "", {},
                "https://example.com/share/abc123")
