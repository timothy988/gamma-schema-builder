import contextlib
import sys
import types
import unittest
from unittest import mock

import server


class FakeAI:
    Error = RuntimeError
    available = True

    def __init__(self):
        self.prompts = []

    def text(self, prompt, system):
        self.prompts.append(prompt)
        return '{"title":"Test","nodes":[{"id":"n1","label":"Concept"}],"edges":[]}'


class FakeContext:
    settings = {}

    def __init__(self):
        self.ai = FakeAI()
        self.ai._account = types.SimpleNamespace(owner="owner-1")


class FakeConnection:
    def execute(self, query, params=()):
        self.query = query
        self.params = params
        if "SELECT page_id, kind FROM unified_blocks" in query:
            return self
        if "SELECT content, properties, parent_id FROM unified_blocks" in query:
            self.result = ("Selected page", {"doc": {"format": "PDF"}}, "root")
            return self
        return self

    def fetchone(self):
        if hasattr(self, "result"):
            return self.result
        return ("page-1", "highlight")


@contextlib.contextmanager
def fake_connect(_workspace):
    yield FakeConnection()


class FlowchartSelectionTests(unittest.TestCase):
    def setUp(self):
        self.gamma = types.ModuleType("gamma")
        self.gamma.__path__ = []
        self.gamma.workspaces = types.SimpleNamespace()
        blocks_store = types.ModuleType("gamma.blocks_store")
        blocks_store.live_pages = lambda _conn: ["page-1"]
        db = types.ModuleType("gamma.db")
        db.connect_pages_db = fake_connect
        self.modules = mock.patch.dict(sys.modules, {
            "gamma": self.gamma,
            "gamma.blocks_store": blocks_store,
            "gamma.db": db,
        })
        self.modules.start()
        self.context = FakeContext()
        self.material = mock.patch.object(server, "_page_material", return_value=(
            {"id": "page-1", "title": "Selected page", "text": "PAGE BODY: cellular structure", "notes": ""},
            [{"id": "highlight-1", "quote": "membrane transport", "note": "", "page_title": "Selected page"}],
            [], [],
        ))
        self.material.start()
        self.workspace = mock.patch.object(server, "_page_workspace", return_value="workspace-1")
        self.workspace.start()

    def tearDown(self):
        self.workspace.stop()
        self.material.stop()
        self.modules.stop()

    def test_chat_page_id_is_resolved_to_page_text(self):
        result = server.flowchart(self.context, {"page_id": "page-1"})

        self.assertIn("PAGE BODY: cellular structure", self.context.ai.prompts[0])
        self.assertEqual(result["blocks_used"], 1)

    def test_chat_highlight_ids_are_resolved_to_selected_highlight(self):
        result = server.flowchart(self.context, {"scope": "highlights", "highlight_ids": ["highlight-1"]})

        self.assertIn('"membrane transport"', self.context.ai.prompts[0])
        self.assertEqual(result["highlights_used"], 1)
        self.assertEqual(result["blocks_used"], 1)

    def test_page_reader_extracts_text_highlights_and_pdf_source(self):
        self.material.stop()
        blocks_store = sys.modules["gamma.blocks_store"]
        blocks_store.block_to_dict = lambda row: row
        blocks_store.load_props = lambda value: value
        blocks_store.fetch_subtree = lambda _conn, _page_id: [
            {"id": "page-1", "parent_id": "root", "kind": "page", "content": "Selected page",
             "properties": {"doc": {"format": "PDF"}}},
            {"id": "text-1", "parent_id": "page-1", "kind": "note", "content": "Page body",
             "properties": {}},
            {"id": "highlight-1", "parent_id": "page-1", "kind": "highlight", "content": "",
             "properties": {"pdf_position": {"pageNumber": 2}, "quote": "Selected quote"}},
        ]
        annotations = types.ModuleType("gamma.annotations")
        annotations.__path__ = []
        annotations.entries = types.SimpleNamespace(
            resolve_scope=lambda _conn, page_id: page_id,
            document=lambda *_args, **_kwargs: {"entries": []},
        )
        with mock.patch.dict(sys.modules, {"gamma.annotations": annotations}):
            page, highlights, figures, pdf_sources = server._page_material("owner-1", "page-1")

        self.assertIn("Page body", page["text"])
        self.assertEqual(highlights[0]["quote"], "Selected quote")
        self.assertEqual(highlights[0]["page_number"], 2)
        self.assertEqual(figures, [])
        self.assertEqual(pdf_sources, [{"page_id": "page-1", "title": "Selected page"}])


if __name__ == "__main__":
    unittest.main()
