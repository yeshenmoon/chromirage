import asyncio

import pytest

from local_chromium._shield_wait import (
    actions_for_shield,
    entropy_plan,
    read_shield_observation,
    read_shield_observation_async,
    settle_shield,
    settle_shield_async,
    slider_drag_path,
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
        if isinstance(state, dict) and "__target" in state:
            return state["__target"]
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
        if isinstance(state, dict) and "__target" in state:
            return state["__target"]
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


class DragPage:
    """A page whose evaluate always returns a slider target and records pointer events."""

    def __init__(self, target):
        self.target = target
        self.moves = []
        self.events = []
        self.mouse = _DragMouse(self.moves, self.events)

    def evaluate(self, source=None):
        return self.target

    @property
    def context(self):
        return _Context()


class _DragMouse:
    def __init__(self, moves, events):
        self.moves = moves
        self.events = events

    def move(self, x, y, **kwargs):
        self.moves.append({"x": x, "y": y})
        self.events.append("move")

    def down(self):
        self.events.append("down")

    def up(self):
        self.events.append("up")

    def wheel(self, x, y):
        self.events.append("wheel")


def test_actions_for_shield():
    assert actions_for_shield({"vendor": "cloudflare", "kind": "challenge"}) == ["click", "nudge"]
    assert actions_for_shield({"vendor": "perimeterx", "kind": "challenge"}) == ["hold", "drag"]
    assert actions_for_shield({"vendor": "imperva", "kind": "challenge"}) == ["scroll"]
    assert actions_for_shield({"vendor": "perimeterx", "kind": "block"}) == []
    assert actions_for_shield({"vendor": "cloudflare", "kind": "ok"}) == []
    assert actions_for_shield(None) == []


def test_actions_for_shield_datadome_slider():
    assert actions_for_shield({"vendor": "datadome", "kind": "challenge"}) == ["scroll"]
    assert actions_for_shield({"vendor": "datadome", "kind": "challenge"}, html='<iframe id="captcha-delivery">') == ["drag", "scroll"]
    assert actions_for_shield({"vendor": "datadome", "kind": "challenge"}, html='<div class="slider-track">') == ["drag", "scroll"]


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
        {"__target": {"x": 10, "y": 10, "label": "px-captcha-iframe", "iframe": True}},
        SOLVED,
    ]
    page = ScriptedPage(states)
    outcome = settle_shield(page, timeout_ms=2000, poll_interval_ms=10, stall_ms=5000, action_delay_ms=0, max_actions=1)
    assert "hold" in outcome["actions"]
    assert "down" in page.events and "up" in page.events


def test_settle_moves_the_pointer_for_a_cloudflare_challenge():
    states = [
        {
            "title": "Just a moment...",
            "text": "Performing security verification",
            "html": '<script src="/cdn-cgi/challenge-platform/h/g/x"></script>',
            "url": "https://x/",
        }
    ]
    page = ScriptedPage(states)
    settle_shield(page, status=403, timeout_ms=2500, poll_interval_ms=20, stall_ms=60000, action_delay_ms=10000)
    assert page.index > 1
    assert page.events.count("move") > 5
    assert "down" not in page.events


def test_settle_async_clears():
    page = AsyncScriptedPage([CHALLENGE, SOLVED])
    outcome = asyncio.run(
        settle_shield_async(page, timeout_ms=4000, poll_interval_ms=10, stall_ms=60000, action_delay_ms=10000)
    )
    assert outcome["cleared"] is True


def test_slider_drag_path_is_monotonic_and_ends_at_target():
    path = slider_drag_path({"x": 100, "y": 200}, {"x": 400, "y": 200}, steps=10, rng=lambda: 0.5)
    assert len(path) == 10
    assert abs(path[-1]["x"] - 400) < 1e-6
    for index in range(1, len(path)):
        assert path[index]["x"] > path[index - 1]["x"]
    assert all(point["y"] == 200 for point in path)


def test_entropy_plan_stays_inside_the_viewport():
    plan = entropy_plan(width=1000, height=600, count=20, rng=lambda: 0.5)
    assert len(plan) == 20
    for point in plan:
        assert 0 <= point["x"] <= 1000
        assert 0 <= point["y"] <= 600
        assert point["delayMs"] >= 40


def test_drag_slider_presses_moves_and_releases():
    target = {
        "from": {"x": 50, "y": 100},
        "to": {"x": 350, "y": 100},
        "track": {"x": 40, "y": 90, "width": 320, "height": 20},
        "handle": {"width": 20, "height": 20},
        "label": "datadome-slider",
    }
    page = DragPage(target)
    from local_chromium._shield_wait import _perform_action

    _perform_action(page, "drag", lambda: 0.5, {"vendor": "datadome", "kind": "challenge"})
    down_index = page.events.index("down")
    up_index = len(page.events) - 1 - page.events[::-1].index("up")
    assert down_index > 0
    assert up_index > down_index
    moves_after_down = page.events[down_index:up_index].count("move")
    assert moves_after_down >= 8
    assert abs(page.moves[-1]["x"] - 350) < 2


def test_datadome_challenge_plans_a_drag():
    states = [
        {
            "title": "Access to this page has been denied",
            "text": "Access to this page has been denied because we believe you are using automation tools.",
            "html": '<iframe id="captcha-delivery" src="https://geo.captcha-delivery.com/x"></iframe>',
            "url": "https://x/",
        },
        {
            "title": "Access to this page has been denied",
            "text": "Access to this page has been denied because we believe you are using automation tools.",
            "html": '<iframe id="captcha-delivery" src="https://geo.captcha-delivery.com/x"></iframe>',
            "url": "https://x/",
            "from": {"x": 20, "y": 80},
            "to": {"x": 320, "y": 80},
            "track": {"x": 10, "y": 70, "width": 330, "height": 24},
            "handle": {"width": 24, "height": 24},
            "label": "datadome-slider",
        },
    ]
    page = ScriptedPage(states)
    outcome = settle_shield(page, status=403, timeout_ms=400, poll_interval_ms=20, stall_ms=60000, action_delay_ms=0, max_actions=1)
    assert "drag" in outcome["actions"]
    assert "down" in page.events and "up" in page.events
