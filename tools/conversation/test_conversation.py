import json
import sys
import os
import shutil
import uuid
from contextlib import contextmanager
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import conversation as c


@contextmanager
def catalog_fixture(parent):
    root = parent / ('catalog-' + uuid.uuid4().hex)
    root.mkdir()
    try:
        yield root
    finally:
        shutil.rmtree(root)


class ConversationTests(unittest.TestCase):
    def test_catalog_lists_saved_sources_local_and_archived_with_keyset_pagination(self):
        with catalog_fixture(self.root) as root:
            home = root / 'codex'
            store = root / 'snapshots'
            store.mkdir()
            ids = ['01a1ad26-84a2-7b91-87bc-32b31a875889', '01a1ad26-84a2-7b91-87bc-32b31a875888']
            for idx, thread in enumerate(ids):
                folder = home / ('sessions' if idx == 0 else 'archived_sessions')
                folder.mkdir(parents=True)
                file = folder / ('rollout-' + thread + '.jsonl')
                file.write_text(json.dumps({
                    'type': 'session_meta', 'payload': {'id': thread, 'cwd': 'C:/work/alpha' if idx == 0 else 'C:/work/beta', 'timestamp': '2026-01-01T00:00:00Z'}
                }) + '\n', encoding='utf-8')
                os.utime(file, (1767225610 + idx, 1767225610 + idx))
            (home / 'session_index.jsonl').write_text(json.dumps({'id': ids[0], 'thread_name': 'Native title'}) + '\n', encoding='utf-8')
            for i, kind in enumerate(('chatgpt', 'chatgpt-rendered', 'gemini', 'codex')):
                doc = {'schema_version': 1, 'source_type': kind, 'environment_id': '6v', 'title': kind,
                       'imported_at': f'2026-01-01T00:00:0{i}.123456+00:00', 'records': [{'text': 'body must not appear'}]}
                (store / (str(i) * 64 + '.json')).write_text(json.dumps(doc), encoding='utf-8')
            (store / ('f' * 64 + '.json')).write_text('bad json', encoding='utf-8')
            with patch.object(c, 'STORE', store), patch.object(c, 'codex_homes', return_value=[home]):
                args = {'action': 'thread/list', 'environment_id': '6v'}
                first = c.execute(dict(args, limit=2))
                self.assertEqual(first['total'], 6)
                self.assertTrue(first['has_more'])
                self.assertEqual(first['skipped'], 1)
                self.assertEqual({item['source_type'] for item in first['items']}, {'codex-local'})
                self.assertTrue(any(item['archived'] for item in first['items']))
                self.assertTrue(any(item['title'] == 'Native title' for item in first['items']))
                self.assertEqual(c.execute(dict(args, source='chatgpt'))['total'], 2)
                self.assertEqual(c.execute(dict(args, source='gemini'))['total'], 1)
                self.assertEqual(c.execute(dict(args, source='codex-share'))['total'], 1)
                self.assertEqual(c.execute(dict(args, source='codex', workspace='alpha'))['items'][0]['conversation_id'], 'codex:6v:' + ids[0])
                shares = c.execute(dict(args, source='chatgpt', limit=1))
                self.assertNotIn('body must not appear', json.dumps(shares))
                second = c.execute(dict(args, source='chatgpt', after=[1767225601123, 'share:6v:' + '1' * 64]))
                self.assertEqual([item['conversation_id'] for item in second['items']], ['share:6v:' + '0' * 64])
                self.assertEqual(c.execute(dict(args, source='chatgpt', sort_direction='asc'))['items'][0]['source_type'], 'chatgpt')

    def test_multiple_homes_list_read_and_duplicate_uuid(self):
        with catalog_fixture(self.root) as root:
            homes = [root / 'desktop', root / 'mobile']
            ids = ['01a1ad26-84a2-7b91-87bc-32b31a875889', '01a1ad26-84a2-7b91-87bc-32b31a875888']
            files = []
            for home, thread in zip(homes, ids):
                folder = home / 'sessions'
                folder.mkdir(parents=True)
                file = folder / ('rollout-' + thread + '.jsonl')
                file.write_text(json.dumps({'type': 'session_meta', 'payload': {'id': thread}}) + '\n', encoding='utf-8')
                files.append(file)
            with patch.object(c, 'configuration', return_value={'codex': {'homes': [str(h) for h in homes] + [str(homes[0])]}}):
                self.assertEqual(c.codex_homes(), homes)
                args = {'environment_id': '6v'}
                result = c.execute(dict(args, action='thread/list', source='codex'))
                self.assertEqual(result['total'], 2)
                self.assertEqual({x['codex_home'] for x in result['items']}, {str(h) for h in homes})
                info = c.execute(dict(args, action='thread/read', conversation_id=ids[1]))
                self.assertEqual(info['codex_home'], str(homes[1]))
                shutil.copyfile(files[1], homes[0] / 'sessions' / files[1].name)
                with self.assertRaisesRegex(ValueError, 'Duplicate Codex thread UUID'):
                    c.execute(dict(args, action='thread/read', conversation_id=ids[1]))
                result = c.execute(dict(args, action='thread/list', source='codex'))
                self.assertEqual(result['total'], 1)
                self.assertEqual(result['skipped'], 1)

    def test_home_configuration_validation(self):
        with patch.object(c, 'configuration', return_value={'codex': {'homes': ['relative']}}):
            with self.assertRaisesRegex(ValueError, 'absolute paths'):
                c.codex_homes()
        with patch.object(c, 'configuration', return_value={'codex': {'homes': []}}):
            self.assertEqual(c.codex_homes(), [])

    def test_gemini_import_read_list_and_export(self):
        from test_gemini import snapshot
        url = "https://gemini.google.com/share/abc123"
        with patch.object(c.gemini, "fetch", return_value=snapshot()):
            result = c.execute({"action": "import", "share_url": url, "environment_id": "6v"})
        self.assertEqual(result["source_type"], "gemini")
        self.assertEqual(result["total_items"], 4)
        args = {"conversation_id": result["conversation_id"], "environment_id": "6v"}
        with patch.object(c.gemini, "fetch", side_effect=RuntimeError("Offline read refetched")):
            info = c.execute(dict(args, action="thread/read"))
            self.assertEqual(info["turn_count"], 2)
            self.assertFalse(info["upstream_tool_calls_available"])
            items = c.execute(dict(args, action="thread/items/list", limit=2))
            self.assertEqual([r["role"] for r in items["items"]], ["user", "assistant"])
            self.assertIsNotNone(items["next_cursor"])
            for fmt in ("md", "json"):
                result = c.execute(dict(args, action="export", format=fmt, mode="full"))
                contents = Path(result["output_path"]).read_text(encoding="utf-8")
                self.assertIn("第一个回答", contents)
                if fmt == "json":
                    self.assertEqual(json.loads(contents)["source_data"]["snapshot"], snapshot())

    def test_partial_gemini_share_import_read_list_and_export(self):
        from test_gemini import snapshot
        payload = snapshot()
        payload[0][1][1][3][0][1][1] = None
        with patch.object(c.gemini, "fetch", return_value=payload):
            imported = c.execute({"action": "import", "share_url": "https://gemini.google.com/share/abc123",
                                  "environment_id": "6v"})
        self.assertEqual(imported["total_items"], 4)
        args = {"conversation_id": imported["conversation_id"], "environment_id": "6v"}
        with patch.object(c.gemini, "fetch", side_effect=RuntimeError("Offline read refetched")):
            info = c.execute(dict(args, action="thread/read"))
            items = c.execute(dict(args, action="thread/items/list"))
            turns = c.execute(dict(args, action="thread/turns/list"))
            catalog = c.execute({"action": "thread/list", "environment_id": "6v", "source": "gemini"})
            exported = c.execute(dict(args, action="export", mode="full", format="json"))
            data = json.loads(Path(exported["output_path"]).read_text(encoding="utf-8"))
            for result in (imported, info, items, turns, catalog["items"][0], data["metadata"]):
                self.assertEqual(result["missing_answer_count"], 1)
                self.assertEqual(result["source_completeness"], "partial-public-share-snapshot")
            self.assertEqual(items["items"][1]["type"], "missing_answer")
            self.assertEqual(turns["items"][0]["messages"][1]["type"], "missing_answer")
            self.assertEqual(items["items"][2]["text"], "Second")
            self.assertEqual(data["source_data"]["snapshot"], payload)
            exported = c.execute(dict(args, action="export", format="md"))
            self.assertIn("[Answer omitted by the original Gemini share]",
                          Path(exported["output_path"]).read_text(encoding="utf-8"))

    def test_public_share_tool_records_report_redaction_not_original_output(self):
        def node(role, text, name=None):
            return {'parent': None, 'children': [], 'message': {
                'author': {'role': role, 'name': name},
                'content': {'content_type': 'text', 'parts': [text]}}}
        nodes = {
            'u': node('user', 'Check the result'),
            'c': node('assistant', '', None),
            'tool': node('tool', 'The output of this plugin was redacted.', 'functions.exec'),
            'final': node('assistant', 'Task finished'),
        }
        with (patch.object(c.share, 'fetch', return_value='<html>fixture</html>'),
              patch.object(c.share, 'extract_payload', return_value=['mapping', {}]),
              patch.object(c.share, 'unpack', return_value=nodes),
              patch.object(c.share, 'conversation_meta', return_value={
                  'current_node': 'final', 'title': 'Redacted public share'})):
            imported = c.execute({'action': 'import',
                                  'share_url': 'https://chatgpt.com/share/redacted-test',
                                  'environment_id': '6v', 'branch': 'all'})
        self.assertEqual(imported['public_tool_record_count'], 1)
        self.assertEqual(imported['redacted_tool_result_count'], 1)
        ref = imported['conversation_id']
        read = c.execute({'action': 'thread/read', 'conversation_id': ref,
                          'environment_id': '6v'})
        self.assertEqual(read['redacted_tool_result_count'], 1)
        items = c.execute({'action': 'thread/items/list', 'conversation_id': ref,
                           'environment_id': '6v', 'mode': 'full'})
        self.assertEqual(items['redacted_tool_result_count'], 1)
        exported = c.execute({'action': 'export', 'conversation_id': ref,
                              'environment_id': '6v', 'mode': 'full', 'format': 'json'})
        data = json.loads(Path(exported['output_path']).read_text(encoding='utf-8'))
        self.assertEqual(data['metadata']['redacted_tool_result_count'], 1)
        self.assertEqual(next(r['text'] for r in data['messages'] if r['role'] == 'tool'),
                         'The output of this plugin was redacted.')

    def test_rendered_work_share_offline_read_list_and_export_are_scoped(self):
        html = '''<html><head><title>Work test - ChatGPT</title></head><body>
        <li data-message-role="user" id="user-1"><p>Read my file</p></li>
        <li data-message-role="assistant" id="assistant-1"><p>Completed &amp; checked</p></li>
        <li data-message-role="assistant" data-conversation-recovery="">Retry</li>
        <script>const sensitive = "should not persist";</script></body></html>'''
        with patch.object(c.share, "fetch", return_value=html):
            imported = c.execute({"action": "import", "share_url": "https://chatgpt.com/share/work-test",
                                  "environment_id": "6v", "branch": "all"})
        ref = imported["conversation_id"]
        self.assertEqual(imported["source_type"], "chatgpt-rendered")
        self.assertEqual(imported["total_items"], 2)
        self.assertEqual(imported["source_completeness"], "rendered-messages-only")
        with patch.object(c.share, "fetch", side_effect=RuntimeError("Offline read refetched")):
            info = c.execute({"action": "thread/read", "conversation_id": ref, "environment_id": "6v"})
            self.assertEqual(info["turn_count"], 1)
            self.assertFalse(info["upstream_tool_calls_available"])
            self.assertFalse(info["alternative_branches_available"])
            items = c.execute({"action": "thread/items/list", "conversation_id": ref,
                               "environment_id": "6v", "mode": "full"})
            self.assertEqual(items["total"], 2)
            self.assertEqual(items["source_completeness"], "rendered-messages-only")
            turns = c.execute({"action": "thread/turns/list", "conversation_id": ref,
                               "environment_id": "6v"})
            self.assertEqual(turns["items"][0]["item_count"], 2)
            exported = c.execute({"action": "export", "conversation_id": ref,
                                  "environment_id": "6v", "mode": "full", "format": "json"})
            data = json.loads(Path(exported["output_path"]).read_text(encoding="utf-8"))
            self.assertEqual(len(data["messages"]), 2)
            self.assertEqual(data["source_data"]["format"], "rendered-messages")
            self.assertNotIn("should not persist", json.dumps(data))
            markdown = c.execute({"action": "export", "conversation_id": ref,
                                  "environment_id": "6v", "format": "md"})
            md = Path(markdown["output_path"]).read_text(encoding="utf-8")
            self.assertIn("rendered ChatGPT Work/Share messages only", md)
            self.assertIn("Completed & checked", md)
    def setUp(self):
        # Stable ignored fixture root avoids restricted Windows temp-directory ACLs.
        self.root = Path(__file__).resolve().parents[2] / ".cache" / "conversation-tests"
        self.root.mkdir(parents=True, exist_ok=True)
        original = (c.ROOT, c.STORE, c.EXPORTS)
        self.addCleanup(lambda: setattr(c, "ROOT", original[0]))
        self.addCleanup(lambda: setattr(c, "STORE", original[1]))
        self.addCleanup(lambda: setattr(c, "EXPORTS", original[2]))
        c.ROOT = self.root
        c.STORE = self.root / ".state" / "conversations"
        c.EXPORTS = self.root / ".cache" / "conversation"

    def codex_url(self):
        return "https://chatgpt.com/s/cx_" + "a" * 32

    def snapshot(self, extra=None):
        items = [
            {"type": "userMessage", "content": [{"type": "text", "text": "Hello"}]},
            {"type": "agentMessage", "text": "Working", "phase": "commentary"},
            {"type": "reasoning", "summary": "Visible summary"},
            {"type": "agentMessage", "text": "Done", "phase": "final_answer"},
        ]
        if extra is not None:
            items.append(extra)
        return {"version": 1, "title": "Test Codex share", "turns": [{"items": items}]}

    def test_import_pagination_offline_read_export_and_refresh(self):
        with patch.object(c.share, "fetch", return_value=json.dumps(self.snapshot())):
            imported = c.execute({"action": "import", "share_url": self.codex_url(),
                                  "environment_id": "6v"})
        ref = imported["conversation_id"]
        self.assertEqual(imported["total_items"], 4)
        self.assertEqual(c.execute({"action": "thread/read", "conversation_id": ref,
                                    "environment_id": "6v"})["turn_count"], 1)
        first = c.execute({"action": "thread/items/list", "conversation_id": ref,
                           "environment_id": "6v", "limit": 2, "mode": "full"})
        self.assertEqual(first["returned"], 2)
        self.assertIsNotNone(first["next_cursor"])
        second = c.execute({"action": "thread/items/list", "conversation_id": ref,
                            "environment_id": "6v", "limit": 2, "mode": "full",
                            "cursor": first["next_cursor"]})
        self.assertEqual(first["items"][0]["id"], "turn-0-item-0")
        self.assertEqual(second["items"][0]["id"], "turn-0-item-2")
        self.assertIsNone(second["next_cursor"])
        visible = c.execute({"action": "thread/items/list", "conversation_id": ref,
                             "environment_id": "6v"})
        self.assertEqual(visible["total"], 3)
        output = c.execute({"action": "export", "conversation_id": ref, "environment_id": "6v",
                            "format": "json", "mode": "full"})
        saved = json.loads(Path(output["output_path"]).read_text(encoding="utf-8"))
        self.assertEqual(saved["source_data"]["snapshot"], self.snapshot())
        with patch.object(c.share, "fetch", side_effect=RuntimeError("Should not refetch")):
            self.assertEqual(c.execute({"action": "thread/read", "conversation_id": ref,
                                        "environment_id": "6v"})["item_count"], 4)
        with patch.object(c.share, "fetch", side_effect=RuntimeError("Network failed")):
            with self.assertRaisesRegex(RuntimeError, "Network failed"):
                c.execute({"action": "import", "share_url": self.codex_url(), "environment_id": "6v"})
        self.assertEqual(c.execute({"action": "thread/read", "conversation_id": ref,
                                    "environment_id": "6v"})["revision"], imported["revision"])
        with patch.object(c.share, "fetch",
                          return_value=json.dumps(self.snapshot({"type": "fileChange", "changes": []}))):
            refreshed = c.execute({"action": "import", "share_url": self.codex_url(),
                                   "environment_id": "6v"})
        self.assertEqual(refreshed["conversation_id"], ref)
        self.assertNotEqual(refreshed["revision"], imported["revision"])
        with self.assertRaisesRegex(ValueError, "Stale"):
            c.execute({"action": "thread/items/list", "conversation_id": ref,
                       "environment_id": "6v", "cursor": first["next_cursor"],
                       "mode": "full"})

    def test_chatgpt_branches_preserved_but_turns_use_active_branch(self):
        def node(role, parent, children, text):
            return {"parent": parent, "children": children, "message": {
                "author": {"role": role}, "content": {"parts": [text]}}}
        nodes = {
            "u": node("user", None, ["a", "b"], "Question"),
            "a": node("assistant", "u", [], "Old answer"),
            "b": node("assistant", "u", [], "New answer"),
        }
        with (patch.object(c.share, "fetch", return_value="<html>fixture</html>"),
              patch.object(c.share, "extract_payload", return_value=["raw-data"]),
              patch.object(c.share, "unpack", return_value=nodes),
              patch.object(c.share, "conversation_meta",
                           return_value={"current_node": "b", "title": "Question"})):
            value = c.execute({"action": "import",
                               "share_url": "https://chatgpt.com/share/example?ogimg=plain",
                               "environment_id": "noha", "branch": "all"})
        ref = value["conversation_id"]
        self.assertEqual(value["total_items"], 3)
        turns = c.execute({"action": "thread/turns/list", "conversation_id": ref,
                           "environment_id": "noha"})
        self.assertEqual([message["text"] for turn in turns["items"]
                          for message in turn["messages"]], ["Question", "New answer"])
        all_items = c.execute({"action": "thread/items/list", "conversation_id": ref,
                               "environment_id": "noha", "mode": "full"})
        self.assertEqual(all_items["total"], 3)
        exported = c.execute({"action": "export", "conversation_id": ref, "environment_id": "noha",
                              "mode": "full", "format": "json"})
        doc = json.loads(Path(exported["output_path"]).read_text(encoding="utf-8"))
        self.assertEqual({r["id"] for r in doc["messages"]}, {"u", "a", "b"})
        with self.assertRaisesRegex(ValueError, "another environment"):
            c.execute({"action": "thread/read", "conversation_id": ref, "environment_id": "6v"})

    def test_local_codex_uuid_read_is_complete_and_never_mutates_source(self):
        thread_id = "01a1ad26-84a2-7b91-87bc-32b31a875889"
        home = self.root / "codex-home"
        folder = home / "sessions" / "2026" / "11" / "06"
        folder.mkdir(parents=True, exist_ok=True)
        path = folder / ("rollout-2026-11-06T03-19-05-" + thread_id + ".jsonl")
        (self.root / "ccm.config.json").write_text(json.dumps({"codex": {"homes": [str(home)]}}))
        rows = [
            {"type": "session_meta", "payload": {"id": thread_id, "cli_version": "test"}},
            {"type": "event_msg", "payload": {"type": "task_started", "turn_id": "turn-a"}},
            {"type": "response_item", "payload": {"type": "message", "role": "user",
                                                    "content": [{"type": "input_text", "text": "Hi"}]}},
            {"type": "response_item", "payload": {"type": "custom_tool_call",
                                                    "name": "exec", "input": "{}"}},
            {"type": "response_item", "payload": {"type": "custom_tool_call_output",
                                                    "output": "Result"}},
            {"type": "event_msg", "payload": {"type": "task_complete", "turn_id": "turn-a"}},
        ]
        data = "".join(json.dumps(row) + "\n" for row in rows) + '{"incomplete":'
        path.write_text(data, encoding="utf-8")
        request = {"thread_id": thread_id, "environment_id": "6v"}
        value = c.execute({"action": "thread/read", **request})
        self.assertEqual(value["item_count"], 6)
        self.assertEqual(value["turn_count"], 1)
        self.assertEqual(value["conversation_id"], "codex:6v:" + thread_id)
        deep_link = "codex://threads/" + thread_id
        for reference in ({"thread_id": deep_link}, {"conversation_id": deep_link}):
            with self.subTest(reference=reference):
                linked = c.execute({"action": "thread/read",
                                    "environment_id": "6v", **reference})
                self.assertEqual(linked["conversation_id"], value["conversation_id"])
                self.assertEqual(linked["revision"], value["revision"])
                linked_items = c.execute({"action": "thread/items/list",
                                          "environment_id": "6v", **reference})
                self.assertEqual([item["text"] for item in linked_items["items"]], ["Hi"])
        self.assertEqual(c.execute({"action": "thread/read", "environment_id": "6v",
                                    "thread_id": deep_link.upper().replace("CODEX://THREADS/", "codex://threads/")})["item_count"], 6)
        text_items = c.execute({"action": "thread/items/list", **request})
        self.assertEqual([i["text"] for i in text_items["items"]], ["Hi"])
        full = c.execute({"action": "thread/items/list", "mode": "full", **request})
        self.assertEqual(full["total"], 6)
        full_export = c.execute({"action": "export", "mode": "full", "format": "json", **request})
        exported = json.loads(Path(full_export["output_path"]).read_text(encoding="utf-8"))
        self.assertEqual(exported["messages"][0]["raw"], rows[0])
        self.assertEqual(path.read_text(encoding="utf-8"), data)
        with self.assertRaises(ValueError):
            c.execute({"action": "thread/read", "environment_id": "6v",
                       "thread_id": "../" + thread_id})
        for bad_reference in (
            "codex://threads/new",
            "codex://threads/" + thread_id + "/",
            "codex://threads/" + thread_id + "?path=other",
            "codex://threads/" + thread_id + "#fragment",
            "codex://settings/" + thread_id,
            "codex://other/" + thread_id,
            "codex://threads/" + thread_id + "/../../other",
            "https://example.com/" + thread_id,
        ):
            with self.subTest(bad_reference=bad_reference), self.assertRaises(ValueError):
                c.execute({"action": "thread/read", "environment_id": "6v",
                           "thread_id": bad_reference})
        with self.assertRaisesRegex(ValueError, "not found"):
            c.execute({"action": "thread/read", "environment_id": "6v",
                       "thread_id": "00000000-0000-4000-8000-000000000001"})


if __name__ == "__main__":
    unittest.main()
