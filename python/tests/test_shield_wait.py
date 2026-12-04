import asyncio

import pytest

from local_chromium._shield_wait import (
    actions_for_shield,
    read_shield_observation,
    read_shield_observation_async,
    settle_shield,
    settle_shield_async,
)

CHALLENGE = {"title": "Just a moment...", "text": "Performing security verification", "html": "<html></html>", "url": "https://x.test/"}
SOLVED = {"title": "Real site", "text": "Welcome to the real site with plenty of content", "html": "<html></html>", "url": "https://x.test/"}


class ScriptedPage:
    def __init__(self, states):
        self.states = states
        self.index = 0
        self.events = []
        self.mouse = _Mouse(self.events)

    def evaluate(self, source=None):
        state = self.states[min(self.index, len(self.states) - 1)]
        self.index += 1
        if isinstance(state, dict) and state.get("__target"):
            return {"x": 10, "y": 10, "label": "px-captcha-iframe", "iframe": True}
        return state

    @property
    def context(self):
        return _Context()


class _Mouse:
    def __init__(self, events):
        self.events = events

    def move(self, *args, **kwargs):
        self.events.append("move")

    def down(self):
        self.events.append("down")

    def up(self):
        self.events.append("up")

    def wheel(self, x, y):
        self.events.append("wheel")


class _Context:
    def cookies(self):
        return []


class AsyncScriptedPage:
    def __init__(self, states):
        self.states = states
        self.index = 0
        self.events = []
        self.mouse = _AsyncMouse(self.events)

    async def evaluate(self, source=None):
        state = self.states[min(self.index, len(self.states) - 1)]
        self.index += 1
        if isinstance(state, dict) and state.get("__target"):
            return {"x": 10, "y": 10, "label": "px-captcha-iframe", "iframe": True}
        return state

    @property
    def context(self):
        return _AsyncContext()


class _AsyncMouse:
    def __init__(self, events):
        self.events = events

    async def move(self, *args, **kwargs):
        self.events.append("move")

    async def down(self):
        self.events.append("down")

    async def up(self):
        self.events.append("up")

    async def wheel(self, x, y):
        self.events.append("wheel")


class _AsyncContext:
    async def cookies(self):
        return []


def test_actions_for_shield():
    assert actions_for_shield({"vendor": "perimeterx", "kind": "challenge"}) == ["hold"]
    assert actions_for_shield({"vendor": "datadome", "kind": "challenge"}) == ["scroll"]
    assert actions_for_shield({"vendor": "imperva", "kind": "challenge"}) == ["scroll"]
    assert actions_for_shield({"vendor": "cloudflare", "kind": "ok"}) == []
    assert actions_for_shield(None) == []


def test_read_shield_observation():
    obs = read_shield_observation(ScriptedPage([CHALLENGE]), status=403)
    assert obs["verdict"]["kind"] == "challenge"
    assert obs["snapshot"]["title"] == "Just a moment..."


def test_read_shield_observation_async():
    obs = asyncio.run(read_shield_observation_async(AsyncScriptedPage([CHALLENGE]), status=403))
    assert obs["verdict"]["kind"] == "challenge"


def test_settle_returns_cleared():
    page = ScriptedPage([CHALLENGE, SOLVED])
    outcome = settle_shield(page, timeout_ms=4000, poll_interval_ms=10, stall_ms=60000, action_delay_ms=10000)
    assert outcome["cleared"] is True
    assert outcome["reason"] == "ok"


def test_settle_does_not_interact_before_delay():
    page = ScriptedPage([CHALLENGE, CHALLENGE, CHALLENGE, SOLVED])
    settle_shield(page, timeout_ms=1000, poll_interval_ms=10, stall_ms=60000, action_delay_ms=5000)
    assert page.events == []


def test_settle_gives_up_when_page_never_changes():
    page = ScriptedPage([CHALLENGE])
    outcome = settle_shield(page, timeout_ms=5000, poll_interval_ms=10, stall_ms=30, action_delay_ms=10000)
    assert outcome["cleared"] is False
    assert outcome["reason"] == "stalled"


def test_settle_stops_on_hard_block():
    page = ScriptedPage([{"title": "Access Denied", "text": "The requested URL was rejected", "html": "", "url": "https://x/"}])
    outcome = settle_shield(page, status=403, timeout_ms=5000, poll_interval_ms=10, stall_ms=60000)
    assert outcome["cleared"] is False
    assert outcome["reason"] == "hard-block"


def test_settle_press_holds_a_perimeterx_control():
    states = [
        {"title": "Access to this page has been denied", "text": "Press & Hold to confirm you are a human", "html": '<div id="px-captcha"></div>', "url": "https://x/"},
        {"__target": True},
        SOLVED,
    ]
    page = ScriptedPage(states)
    outcome = settle_shield(page, timeout_ms=2000, poll_interval_ms=10, stall_ms=5000, action_delay_ms=0, max_actions=1)
    assert "hold" in outcome["actions"]
    assert "down" in page.events and "up" in page.events


def test_settle_async_clears():
    page = AsyncScriptedPage([CHALLENGE, SOLVED])
    outcome = asyncio.run(
        settle_shield_async(page, timeout_ms=4000, poll_interval_ms=10, stall_ms=60000, action_delay_ms=10000)
    )
    assert outcome["cleared"] is True
