"""Managed Chromium profile directory with PID locking, stale-lock cleanup, cloning, and launch helpers."""

from __future__ import annotations

import errno
import json
import os
import re
import shutil
import socket
import sqlite3
import tempfile
import warnings
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

_PROFILE_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
_CHROMIUM_TRANSIENT_ENTRIES = frozenset(
    {
        "SingletonLock",
        "SingletonCookie",
        "SingletonSocket",
        "lockfile",
    }
)


_CLEARANCE_COOKIE_NAMES = ("cf_clearance", "__cf_bm")
_COOKIE_STORE_PATHS = (("Default", "Network", "Cookies"), ("Default", "Cookies"))
_EXIT_CHANGE_MODES = ("warn", "purge", "ignore")


class ClearanceBindingWarning(UserWarning):
    """Emitted by ``ProfileManager.launch(on_exit_change="warn")`` when the exit IP / User-Agent changed."""


class ProfileLockedError(RuntimeError):
    """Raised when attempting to use or mutate a profile locked by a live process."""

    def __init__(self, profile_name: str, lock_info: dict[str, Any] | None = None) -> None:
        self.profile = profile_name
        self.lock = lock_info
        pid_text = f" (held by PID {lock_info['pid']})" if lock_info and isinstance(lock_info.get("pid"), int) else ""
        super().__init__(f'Profile "{profile_name}" is already locked{pid_text}')


def validate_profile_name(name: str) -> str:
    if not isinstance(name, str) or not _PROFILE_NAME_RE.match(name) or name in (".", ".."):
        raise ValueError(
            f'Invalid profile name "{name}": must be 1-64 chars matching {_PROFILE_NAME_RE.pattern}'
        )
    return name


def _default_is_pid_alive(pid: int) -> bool:
    if not isinstance(pid, int) or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except OSError as exc:
        return exc.errno == errno.EPERM


def _read_json_safe(path: Path) -> dict[str, Any] | None:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def _write_json_atomic(path: Path, data: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd, tmp_name = tempfile.mkstemp(dir=str(path.parent), prefix=path.name + ".", suffix=".tmp")
    try:
        os.chmod(tmp_name, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(json.dumps(data, indent=2) + "\n")
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _carry_clearance(meta: dict[str, Any] | None) -> dict[str, Any]:
    binding = (meta or {}).get("clearance_binding")
    return {"clearance_binding": dict(binding)} if isinstance(binding, dict) else {}


def _normalize_identity(label: str, value: Any) -> str:
    if not isinstance(value, str) or not value.strip():
        raise TypeError(f"{label} must be a non-empty string")
    return value.strip()


def _purge_cookie_store(path: Path) -> int:
    """Delete cf_clearance / __cf_bm rows from one Chromium Cookies SQLite file; return rows removed."""
    conn = sqlite3.connect(str(path), timeout=2.0)
    try:
        present = conn.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'cookies'").fetchone()
        if not present:
            return 0
        marks = ", ".join("?" for _ in _CLEARANCE_COOKIE_NAMES)
        cursor = conn.execute(f"DELETE FROM cookies WHERE name IN ({marks})", _CLEARANCE_COOKIE_NAMES)
        conn.commit()
        return cursor.rowcount
    finally:
        conn.close()


def _compare_clearance(stored: dict[str, Any] | None, exit_ip: Any, user_agent: Any) -> dict[str, Any]:
    if not stored:
        return {"bound": False, "matches": False, "reason": "no clearance binding recorded", "stored": None}
    has_ip = exit_ip is not None
    has_ua = user_agent is not None
    if not has_ip and not has_ua:
        return {
            "bound": True,
            "matches": False,
            "reason": "no current exit_ip/user_agent provided; cannot compare",
            "stored": stored,
        }
    problems: list[str] = []
    if has_ip:
        current_ip = _normalize_identity("exit_ip", exit_ip)
        stored_ip = stored.get("exit_ip")
        if not (isinstance(stored_ip, str) and stored_ip.strip().lower() == current_ip.lower()):
            problems.append(f"exit IP changed (recorded {stored_ip}, current {current_ip})")
    if has_ua and stored.get("user_agent") != _normalize_identity("user_agent", user_agent):
        problems.append("User-Agent changed")
    if problems:
        return {
            "bound": True,
            "matches": False,
            "reason": "; ".join(problems)
            + "; cf_clearance is bound to the exit IP and User-Agent it was issued for and will not be valid here",
            "stored": stored,
        }
    compared = " and ".join(label for label, flag in (("exit IP", has_ip), ("User-Agent", has_ua)) if flag)
    return {"bound": True, "matches": True, "reason": f"{compared} match the recorded binding", "stored": stored}


def _remove_chromium_transient_locks(user_data_dir: Path) -> None:
    for name in _CHROMIUM_TRANSIENT_ENTRIES:
        target = user_data_dir / name
        try:
            target.unlink()
        except OSError:
            pass


class ProfileManager:
    """Manages named, isolated Chromium user-data profiles with crash-safe PID locks."""

    def __init__(
        self,
        root_dir: str | Path | None = None,
        *,
        default_launch_options: dict[str, Any] | None = None,
        sync_launcher: Callable[..., Any] | None = None,
        async_launcher: Callable[..., Any] | None = None,
        is_pid_alive: Callable[[int], bool] | None = None,
    ) -> None:
        if root_dir is None:
            self.root_dir = Path.home() / ".local-chromium" / "profiles"
        else:
            self.root_dir = Path(root_dir).resolve()
        self._default_launch_options = dict(default_launch_options or {})
        self._sync_launcher = sync_launcher
        self._async_launcher = async_launcher
        self._is_pid_alive = is_pid_alive or _default_is_pid_alive

    def _paths(self, name: str) -> dict[str, Any]:
        validate_profile_name(name)
        base_dir = self.root_dir / name
        return {
            "name": name,
            "base_dir": base_dir,
            "user_data_dir": base_dir / "user-data",
            "metadata_path": base_dir / "metadata.json",
            "lock_path": base_dir / "profile.lock",
        }

    def _inspect_lock(self, paths: dict[str, Any]) -> dict[str, Any]:
        lock_path: Path = paths["lock_path"]
        if not lock_path.exists():
            return {"locked": False, "stale": False, "lock": None}
        info = _read_json_safe(lock_path)
        if not info or not isinstance(info.get("pid"), int):
            return {"locked": False, "stale": True, "lock": info}
        if info.get("hostname") and info.get("hostname") != socket.gethostname():
            return {"locked": True, "stale": False, "lock": info}
        alive = self._is_pid_alive(info["pid"])
        return {"locked": alive, "stale": not alive, "lock": info}

    def acquire_lock(self, name: str) -> dict[str, Any]:
        paths = self._paths(name)
        paths["base_dir"].mkdir(parents=True, exist_ok=True)
        paths["user_data_dir"].mkdir(parents=True, exist_ok=True)
        payload = {
            "pid": os.getpid(),
            "hostname": socket.gethostname(),
            "acquired_at": _now_iso(),
        }
        lock_path: Path = paths["lock_path"]

        for _ in range(2):
            try:
                fd = os.open(str(lock_path), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
                try:
                    os.write(fd, (json.dumps(payload, indent=2) + "\n").encode("utf-8"))
                finally:
                    os.close(fd)
                return payload
            except FileExistsError:
                status = self._inspect_lock(paths)
                if status["locked"]:
                    raise ProfileLockedError(name, status["lock"]) from None
                try:
                    lock_path.unlink()
                except OSError:
                    pass
                _remove_chromium_transient_locks(paths["user_data_dir"])

        final_status = self._inspect_lock(paths)
        raise ProfileLockedError(name, final_status["lock"])

    def release_lock(self, name: str, *, expected_pid: int | None = None) -> bool:
        paths = self._paths(name)
        lock_path: Path = paths["lock_path"]
        pid_check = os.getpid() if expected_pid is None else expected_pid
        info = _read_json_safe(lock_path)
        if info and info.get("pid") != pid_check and isinstance(info.get("pid"), int) and self._is_pid_alive(info["pid"]):
            return False
        try:
            lock_path.unlink()
            return True
        except OSError:
            return False

    def ensure(
        self,
        name: str,
        *,
        region: str | None = None,
        notes: str | None = None,
        tags: list[str] | None = None,
    ) -> dict[str, Any]:
        paths = self._paths(name)
        paths["user_data_dir"].mkdir(parents=True, exist_ok=True)
        existing = _read_json_safe(paths["metadata_path"]) or {}
        now = _now_iso()
        meta = {
            "name": name,
            "created_at": existing.get("created_at") or now,
            "last_used_at": existing.get("last_used_at"),
            "region": region if region is not None else existing.get("region"),
            "notes": notes if notes is not None else existing.get("notes"),
            "tags": list(tags) if tags is not None else list(existing.get("tags") or []),
            **_carry_clearance(existing),
        }
        _write_json_atomic(paths["metadata_path"], meta)
        return {
            **meta,
            "base_dir": str(paths["base_dir"]),
            "user_data_dir": str(paths["user_data_dir"]),
            **self._inspect_lock(paths),
        }

    def get(self, name: str) -> dict[str, Any] | None:
        paths = self._paths(name)
        if not paths["base_dir"].exists():
            return None
        meta = _read_json_safe(paths["metadata_path"]) or {
            "name": name,
            "created_at": None,
            "last_used_at": None,
            "region": None,
            "notes": None,
            "tags": [],
        }
        return {
            **meta,
            "name": name,
            "base_dir": str(paths["base_dir"]),
            "user_data_dir": str(paths["user_data_dir"]),
            **self._inspect_lock(paths),
        }

    def get_path(self, name: str) -> str:
        return str(self._paths(name)["user_data_dir"])

    def list(self) -> list[dict[str, Any]]:
        if not self.root_dir.exists():
            return []
        items: list[dict[str, Any]] = []
        for entry in sorted(self.root_dir.iterdir(), key=lambda p: p.name):
            if not entry.is_dir() or not _PROFILE_NAME_RE.match(entry.name):
                continue
            item = self.get(entry.name)
            if item is not None:
                items.append(item)
        return items

    def cleanup_stale_locks(self) -> list[str]:
        cleaned: list[str] = []
        if not self.root_dir.exists():
            return cleaned
        for entry in sorted(self.root_dir.iterdir(), key=lambda p: p.name):
            if not entry.is_dir() or not _PROFILE_NAME_RE.match(entry.name):
                continue
            paths = self._paths(entry.name)
            status = self._inspect_lock(paths)
            if status["stale"]:
                try:
                    paths["lock_path"].unlink()
                except OSError:
                    pass
                _remove_chromium_transient_locks(paths["user_data_dir"])
                cleaned.append(entry.name)
        return cleaned

    def clone(self, source_name: str, target_name: str, *, allow_locked: bool = False) -> dict[str, Any]:
        src = self._paths(source_name)
        dst = self._paths(target_name)
        if not src["user_data_dir"].exists():
            raise FileNotFoundError(f'Source profile "{source_name}" does not exist')
        if dst["base_dir"].exists():
            raise FileExistsError(f'Target profile "{target_name}" already exists')
        src_lock = self._inspect_lock(src)
        if src_lock["locked"] and not allow_locked:
            raise ProfileLockedError(source_name, src_lock["lock"])

        def _ignore(_dir: str, names: list[str]) -> set[str]:
            return set(names) & set(_CHROMIUM_TRANSIENT_ENTRIES)

        shutil.copytree(src["user_data_dir"], dst["user_data_dir"], symlinks=True, ignore=_ignore)
        src_meta = _read_json_safe(src["metadata_path"]) or {}
        meta = {
            "name": target_name,
            "created_at": _now_iso(),
            "last_used_at": None,
            "cloned_from": source_name,
            "region": src_meta.get("region"),
            "notes": src_meta.get("notes"),
            "tags": list(src_meta.get("tags") or []),
            **_carry_clearance(src_meta),
        }
        _write_json_atomic(dst["metadata_path"], meta)
        result = self.get(target_name)
        assert result is not None
        return result

    def delete(self, name: str, *, force: bool = False) -> bool:
        paths = self._paths(name)
        if not paths["base_dir"].exists():
            return False
        status = self._inspect_lock(paths)
        if status["locked"] and not force:
            raise ProfileLockedError(name, status["lock"])
        shutil.rmtree(paths["base_dir"])
        return True

    def _read_clearance_binding(self, paths: dict[str, Any]) -> dict[str, Any] | None:
        binding = (_read_json_safe(paths["metadata_path"]) or {}).get("clearance_binding")
        if not isinstance(binding, dict):
            return None
        return {
            "exit_ip": binding.get("exit_ip"),
            "user_agent": binding.get("user_agent"),
            "captured_at": binding.get("captured_at"),
        }

    def record_clearance_binding(self, name: str, *, exit_ip: str, user_agent: str) -> dict[str, Any]:
        """Explicitly record the exit IP and User-Agent a profile's Cloudflare clearance was obtained with.

        Never called automatically.
        """
        paths = self._paths(name)
        if not paths["base_dir"].exists():
            raise FileNotFoundError(f'Profile "{name}" does not exist')
        binding = {
            "exit_ip": _normalize_identity("exit_ip", exit_ip),
            "user_agent": _normalize_identity("user_agent", user_agent),
            "captured_at": _now_iso(),
        }
        existing = _read_json_safe(paths["metadata_path"]) or {
            "name": name,
            "created_at": None,
            "last_used_at": None,
            "region": None,
            "notes": None,
            "tags": [],
        }
        _write_json_atomic(paths["metadata_path"], {**existing, "clearance_binding": binding})
        return dict(binding)

    def get_clearance_binding(self, name: str) -> dict[str, Any] | None:
        paths = self._paths(name)
        if not paths["base_dir"].exists():
            return None
        return self._read_clearance_binding(paths)

    def check_clearance_binding(
        self, name: str, *, exit_ip: str | None = None, user_agent: str | None = None
    ) -> dict[str, Any]:
        """Advisory, read-only comparison of the current exit IP / User-Agent with the recorded binding.

        Only the fields supplied are compared. Returns ``{"bound", "matches", "reason", "stored"}``.
        """
        paths = self._paths(name)
        if not paths["base_dir"].exists():
            return {"bound": False, "matches": False, "reason": "profile does not exist", "stored": None}
        return _compare_clearance(self._read_clearance_binding(paths), exit_ip, user_agent)

    def _purge_unlocked(self, paths: dict[str, Any]) -> dict[str, Any]:
        stores: list[dict[str, Any]] = []
        purged = 0
        for segments in _COOKIE_STORE_PATHS:
            store = paths["user_data_dir"].joinpath(*segments)
            if not store.exists():
                continue
            deleted = _purge_cookie_store(store)
            purged += deleted
            stores.append({"path": str(store), "deleted": deleted})
        existing = _read_json_safe(paths["metadata_path"])
        binding_cleared = bool(existing and existing.get("clearance_binding"))
        if binding_cleared:
            existing.pop("clearance_binding", None)
            _write_json_atomic(paths["metadata_path"], existing)
        return {"profile": paths["name"], "exists": True, "purged": purged, "stores": stores, "binding_cleared": binding_cleared}

    def purge_clearance(self, name: str) -> dict[str, Any]:
        """Opt-in: delete cf_clearance and __cf_bm rows from the profile's persisted Cookies SQLite store.

        Edits ``user-data/Default/Network/Cookies`` (and ``user-data/Default/Cookies``) offline with the standard
        library ``sqlite3`` module, then drops the recorded binding. Refuses a locked profile; a no-op when the
        profile or cookie store does not exist.
        """
        paths = self._paths(name)
        if not paths["base_dir"].exists():
            return {"profile": name, "exists": False, "purged": 0, "stores": [], "binding_cleared": False}
        status = self._inspect_lock(paths)
        if status["locked"]:
            raise ProfileLockedError(name, status["lock"])
        self.acquire_lock(name)
        try:
            return self._purge_unlocked(paths)
        finally:
            self.release_lock(name)

    def _prepare_launch(self, name: str, overrides: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any] | None]:
        paths = self._paths(name)
        requested = {**self._default_launch_options, **overrides}
        mode = requested.get("on_exit_change")
        if mode is not None and mode not in _EXIT_CHANGE_MODES:
            raise TypeError('on_exit_change must be one of "warn", "purge", "ignore"')
        if requested.get("exit_ip") is not None:
            _normalize_identity("exit_ip", requested["exit_ip"])
        self.acquire_lock(name)
        try:
            return self._prepare_locked_launch(name, paths, overrides)
        except BaseException:
            self.release_lock(name)
            raise

    def _prepare_locked_launch(
        self, name: str, paths: dict[str, Any], overrides: dict[str, Any]
    ) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any] | None]:
        existing = _read_json_safe(paths["metadata_path"]) or {}
        now = _now_iso()
        merged = {**self._default_launch_options, **overrides}
        mode = merged.pop("on_exit_change", None) or "ignore"
        current_ip = merged.pop("exit_ip", None)
        check = None
        if mode != "ignore":
            if current_ip is None and merged.get("user_agent") is None:
                raise TypeError(f'on_exit_change "{mode}" needs exit_ip and/or user_agent to compare against the recorded binding')
            check = _compare_clearance(self._read_clearance_binding(paths), current_ip, merged.get("user_agent"))
            if check["bound"] and not check["matches"]:
                if mode == "purge":
                    check = {**check, "purge": self._purge_unlocked(paths)}
                else:
                    warnings.warn(f'Profile "{name}": {check["reason"]}', ClearanceBindingWarning, stacklevel=4)
        write_base = existing
        if check and check.get("purge", {}).get("binding_cleared"):
            write_base = {k: v for k, v in existing.items() if k != "clearance_binding"}
        if merged.get("region") is None and existing.get("region") is not None:
            merged["region"] = existing["region"]
        _write_json_atomic(
            paths["metadata_path"],
            {
                "name": name,
                "created_at": existing.get("created_at") or now,
                "last_used_at": now,
                "region": merged.get("region", existing.get("region")),
                "notes": existing.get("notes"),
                "tags": list(existing.get("tags") or []),
                **_carry_clearance(write_base),
            },
        )
        return paths, merged, check

    def launch(self, name: str, **overrides: Any) -> Any:
        launcher = self._sync_launcher
        if launcher is None:
            from . import launch_persistent_context

            launcher = launch_persistent_context

        paths, merged, clearance_check = self._prepare_launch(name, overrides)
        try:
            context = launcher(str(paths["user_data_dir"]), **merged)
        except BaseException:
            self.release_lock(name)
            raise

        released = {"done": False}
        orig_close = context.close

        def _release_once() -> None:
            if not released["done"]:
                released["done"] = True
                self.release_lock(name)

        def _wrapped_close(*args: Any, **kwargs: Any) -> Any:
            try:
                return orig_close(*args, **kwargs)
            finally:
                _release_once()

        try:
            context.close = _wrapped_close
            context.profile_name = name
            context.profile_dir = str(paths["user_data_dir"])
            if clearance_check is not None:
                context.clearance_check = clearance_check
        except Exception:
            pass
        return context

    async def launch_async(self, name: str, **overrides: Any) -> Any:
        launcher = self._async_launcher
        if launcher is None:
            from . import launch_persistent_context_async

            launcher = launch_persistent_context_async

        paths, merged, clearance_check = self._prepare_launch(name, overrides)
        try:
            context = await launcher(str(paths["user_data_dir"]), **merged)
        except BaseException:
            self.release_lock(name)
            raise

        released = {"done": False}
        orig_close = context.close

        def _release_once() -> None:
            if not released["done"]:
                released["done"] = True
                self.release_lock(name)

        async def _wrapped_close(*args: Any, **kwargs: Any) -> Any:
            try:
                return await orig_close(*args, **kwargs)
            finally:
                _release_once()

        try:
            context.close = _wrapped_close
            context.profile_name = name
            context.profile_dir = str(paths["user_data_dir"])
            if clearance_check is not None:
                context.clearance_check = clearance_check
        except Exception:
            pass
        return context
