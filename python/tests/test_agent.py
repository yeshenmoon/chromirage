import io
import json
import unittest

import local_chromium as lc
from local_chromium import agent


class FakeResponse:
    def __init__(self, status):
        self.status = status
        self.headers = {}


class FakeContext:
    def __init__(self, page):
        self.page = page
        self.closed = False

    def new_page(self):
        return self.page

    def cookies(self):
        return []

    def close(self):
        self.closed = True


class FakePage:
    def __init__(self, nodes=None, document=None, status=200, act_status="ok", text="page text"):
        self.nodes = nodes or []
        self.document = {
            "title": "Example Domain",
            "text": "Example Domain",
            "html": "<html><body><h1>Example Domain</h1></body></html>",
            "url": "https://example.com/",
        }
        self.document.update(document or {})
        self.status = status
        self.act_status = act_status
        self.text = text
        self.act_calls = 0
        self.registered = []
        self.listeners = {}
        self.url = self.document["url"]
        self.doc_token = "doc-1"
        self.grid = None
        self.keyboard = FakeKeyboard()
        self.screenshot_path = None

    def evaluate(self, script, arg=None):
        if "/*lc:doc*/" in script:
            return dict(self.document)
        if "/*lc:snapshot*/" in script:
            return {"nodes": self.nodes, "url": self.url, "title": self.document["title"], "token": self.doc_token}
        if "/*lc:register*/" in script:
            self.registered.extend(arg["refs"])
            return {"status": "ok"}
        if "/*lc:act*/" in script:
            self.act_calls += 1
            return {"status": self.act_status}
        if "/*lc:text*/" in script:
            return {"status": "ok", "text": self.text}
        if "/*lc:attr*/" in script:
            return {"status": "ok", "value": "https://example.com/"}
        if "/*lc:token*/" in script:
            return self.doc_token
        return {"answer": 42}

    def goto(self, url, **kwargs):
        return FakeResponse(self.status)

    def context(self):
        return FakeContext(self)

    def on(self, name, callback):
        self.listeners[name] = callback

    def emit_navigation(self):
        self.listeners["framenavigated"](self)

    def close(self):
        self.closed = True

    def screenshot(self, path=None, full_page=False):
        self.screenshot_path = path


class FakeKeyboard:
    def press(self, key):
        return None


def make_session(page, **extra):
    context = FakeContext(page)
    return agent.create_agent_session(launch=lambda options: context, env={}, **extra)


def flat_nodes(count, name_factory=None):
    name_factory = name_factory or (lambda index: f"Node {index}")
    return [
        {"id": index + 1, "role": "button", "name": name_factory(index), "depth": index % 3}
        for index in range(count)
    ]


class HeadlessTests(unittest.TestCase):
    def test_refuses_headful_without_opt_in(self):
        with self.assertRaises(agent.AgentError) as caught:
            agent.assert_headless_safe(headless=False, env={})
        self.assertEqual(caught.exception.code, "HEADFUL_REFUSED")
        self.assertIn("headless-only", caught.exception.hint)
        with self.assertRaises(agent.AgentError):
            agent.create_agent_session(headless=False, env={})

    def test_permits_headful_after_opt_in_and_virtualises_linux(self):
        self.assertTrue(agent.assert_headless_safe(headless=False, env={"LC_ALLOW_HEADFUL": "1"}))
        self.assertEqual(
            agent.resolve_headless_launch(headless=False, env={"LC_ALLOW_HEADFUL": "1"}, platform="linux"),
            {"headless": False, "xvfb": "auto"},
        )
        self.assertEqual(
            agent.resolve_headless_launch(
                headless=False, env={"LC_ALLOW_HEADFUL": "1", "DISPLAY": ":0"}, platform="linux"
            ),
            {"headless": False, "xvfb": None},
        )


class SnapshotTests(unittest.TestCase):
    def test_refs_are_stable_and_short(self):
        page = FakePage(nodes=flat_nodes(3))
        session = make_session(page)
        first = session.snapshot()
        second = session.snapshot()
        self.assertEqual([node["ref"] for node in first["nodes"]], ["e1", "e2", "e3"])
        self.assertEqual([node["ref"] for node in second["nodes"]], ["e1", "e2", "e3"])
        page.nodes.append({"id": 99, "role": "link", "name": "New link"})
        third = session.snapshot()
        self.assertEqual([node["ref"] for node in third["nodes"]], ["e1", "e2", "e3", "e4"])

    def test_node_cap_marks_truncation(self):
        session = make_session(FakePage(nodes=flat_nodes(agent.SNAPSHOT_MAX_NODES + 50)))
        result = session.snapshot()
        self.assertTrue(result["truncated"])
        self.assertEqual(len(result["nodes"]), agent.SNAPSHOT_MAX_NODES)

    def test_byte_cap_never_exceeded(self):
        session = make_session(FakePage(nodes=flat_nodes(200, lambda index: f"{index}-{'x' * 400}")))
        result = session.snapshot()
        self.assertTrue(result["truncated"])
        self.assertLessEqual(len(json.dumps(result, ensure_ascii=False, separators=(",", ":")).encode("utf-8")), agent.SNAPSHOT_MAX_BYTES)
        self.assertLess(len(result["nodes"]), agent.SNAPSHOT_MAX_NODES)

    def test_node_shape_matches_javascript(self):
        session = make_session(FakePage(nodes=[{"id": 1, "role": "button", "name": "Go", "value": "x", "depth": 2}]))
        node = session.snapshot()["nodes"][0]
        self.assertEqual(set(node), {"ref", "role", "name", "value", "depth"})


class StaleRefTests(unittest.TestCase):
    def test_navigation_invalidates_refs(self):
        page = FakePage(nodes=flat_nodes(2))
        session = make_session(page)
        ref = session.snapshot()["nodes"][0]["ref"]
        page.emit_navigation()
        result = session.click(ref)
        self.assertEqual(result, {**result, "ok": False, "error": "STALE_REF"})
        self.assertEqual(page.act_calls, 0)

    def test_unknown_and_malformed_refs(self):
        page = FakePage()
        session = make_session(page)
        self.assertEqual(session.click("e999")["error"], "UNKNOWN_REF")
        self.assertEqual(session.click("button-1")["error"], "BAD_REF")
        self.assertEqual(page.act_calls, 0)

    def test_detached_element_is_stale(self):
        page = FakePage(nodes=flat_nodes(1), act_status="detached")
        session = make_session(page)
        ref = session.snapshot()["nodes"][0]["ref"]
        self.assertEqual(session.click(ref)["error"], "STALE_REF")


class OpenAndCapsTests(unittest.TestCase):
    def test_open_classifies_cloudflare(self):
        page = FakePage(
            status=403,
            document={
                "title": "Just a moment...",
                "text": "Just a moment...",
                "html": '<script src="/cdn-cgi/challenge-platform/x.js"></script>',
                "url": "https://protected.example/",
            },
        )
        result = make_session(page).open("https://protected.example/")
        self.assertTrue(result["ok"])
        self.assertEqual(result["vendor"], "cloudflare")
        self.assertEqual(result["challenge"]["kind"], "challenge")

    def test_capabilities_manifest(self):
        manifest = agent.get_capabilities(env={}, platform="linux", arch="x86_64")
        self.assertTrue(manifest["headlessOnly"])
        self.assertIn("cloudflare", manifest["shields"]["vendors"])
        self.assertTrue(any(item["id"] == "cf-nopecha" for item in manifest["blockedTargets"]))
        self.assertEqual(manifest["limits"]["snapshotMaxNodes"], agent.SNAPSHOT_MAX_NODES)
        self.assertIsNotNone(manifest["pinned"]["chromium"])

    def test_eval_is_gated(self):
        session = make_session(FakePage())
        self.assertEqual(session.eval("() => 1")["error"], "EVAL_DISABLED")
        open_session = make_session(FakePage(), allow_eval=True)
        self.assertEqual(open_session.eval("() => 1"), {"ok": True, "value": {"answer": 42}})

    def test_every_response_is_small_json(self):
        session = make_session(FakePage(nodes=flat_nodes(400, lambda index: f"{index}-{'y' * 300}")))
        responses = [
            session.open("https://example.com/"),
            session.snapshot(),
            session.text(),
            session.attr("e1", "href"),
            session.click("e999"),
        ]
        for response in responses:
            encoded = json.dumps(response, ensure_ascii=False, separators=(",", ":"))
            self.assertLessEqual(len(encoded.encode("utf-8")), agent.SNAPSHOT_MAX_BYTES)


class LineProtocolTests(unittest.TestCase):
    def test_exactly_one_json_line_per_command(self):
        page = FakePage(nodes=flat_nodes(2))
        session = make_session(page)
        stdin = io.StringIO(
            '{"cmd":"ping"}\n'
            '{"cmd":"snapshot"}\n'
            '{"cmd":"nope"}\n'
            '{"cmd":"click","ref":"e999"}\n'
            "not json\n"
            "\n"
            '{"cmd":"capabilities"}\n'
        )
        stdout = io.StringIO()
        stderr = io.StringIO()
        result = agent.run_line_protocol(session, stdin.readlines(), stdout, stderr)
        self.assertEqual(result, {"commands": 7})
        lines = stdout.getvalue().rstrip("\n").split("\n")
        self.assertEqual(len(lines), 7)
        parsed = [json.loads(line) for line in lines]
        self.assertEqual(parsed[0], {"ok": True, "pong": True})
        self.assertEqual(len(parsed[1]["nodes"]), 2)
        self.assertEqual(parsed[2]["error"], "UNKNOWN_COMMAND")
        self.assertEqual(parsed[3]["error"], "UNKNOWN_REF")
        self.assertEqual(parsed[4]["error"], "BAD_JSON")
        self.assertEqual(parsed[5]["error"], "BAD_JSON")
        self.assertTrue(parsed[6]["headlessOnly"])
        self.assertIn("UNKNOWN_COMMAND", stderr.getvalue())
        self.assertNotIn('{"ok"', stderr.getvalue())


if __name__ == "__main__":
    unittest.main()
