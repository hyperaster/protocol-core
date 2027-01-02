# -*- coding: utf-8 -*-
"""Atomic JSON persistence for settings, users, plugin configs, and run history."""
from __future__ import annotations

import datetime
import json
import os
import secrets
import threading
from typing import Any, Optional

DEFAULT_SETTINGS = {
    "ntfy": {
        "notify_channel": "ntfy",
        "base": "",
        "host": "",
        "token": "",
        "notify_topic": "",
        "unified_notify": False,
        "cmd_topic": "",
        "cmd_enabled": True,
        "cmd_secret": "",
        "cron_fail_alert": True,
        "mail_to": "",
        "mail_relay_host": "",
        "mail_from": "",
        "mail_security": "none",
        "mail_username": "",
        "mail_password": "",
        "mail_subject_prefix": "[PROTOCOL HUB]",
    },
    "ui": {
        "title": "Protocol Hub",
        "theme": "auto",
        "console_push_ntfy": False,
    },
}


def now_iso() -> str:
    return datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")


_NTFY_BOOL_KEYS = ("unified_notify", "cmd_enabled", "cron_fail_alert")
_NTFY_STR_KEYS = (
    "notify_channel",
    "base",
    "host",
    "token",
    "notify_topic",
    "cmd_topic",
    "cmd_secret",
    "mail_to",
    "mail_relay_host",
    "mail_from",
    "mail_security",
    "mail_username",
    "mail_password",
    "mail_subject_prefix",
)
_NTFY_READONLY_KEYS = (
    "mail_relay_env_configured",
    "mail_from_env_configured",
    "mail_has_password",
)
_VALID_NOTIFY_CHANNELS = ("ntfy", "email")
_VALID_MAIL_SECURITIES = ("none", "starttls", "ssl")
_PASSWORD_KEEP_MARKERS = ("__KEEP__", "********")
_UI_BOOL_KEYS = ("console_push_ntfy",)
_UI_STR_KEYS = ("title", "theme")


def _coerce_bool_setting(value: Any, name: str) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, int) and value in (0, 1):
        return bool(value)
    if isinstance(value, str):
        sval = value.strip().lower()
        if sval in ("true", "1", "yes", "on"):
            return True
        if sval in ("false", "0", "no", "off", ""):
            return False
    raise ValueError(f"{name} 必须为布尔值")


def _coerce_str_setting(value: Any, name: str, *, strip: bool = True) -> str:
    if value is None:
        return ""
    if not isinstance(value, str):
        raise ValueError(f"{name} 必须为字符串")
    return value.strip() if strip else value


class AlreadyInitializedError(ValueError):
    """Raised when attempting initial admin setup after an account already exists."""


class UserConflictError(ValueError):
    """Raised when an account mutation conflicts with uniqueness or admin invariants."""


def _normalize_username(username: str) -> str:
    if not isinstance(username, str):
        raise ValueError("用户名必须为字符串")
    uname = username.strip()
    if not uname or len(uname) > 48 or any(ch.isspace() for ch in uname):
        raise ValueError("用户名不能为空、不可包含空格且不超过 48 个字符")
    return uname


def _is_admin_count(users: list[dict[str, Any]]) -> int:
    return sum(1 for u in users if isinstance(u, dict) and bool(u.get("is_admin")))


class DataStore:
    def __init__(self, data_dir: str):
        self.data_dir = os.path.abspath(data_dir)
        self._lock = threading.RLock()
        for sub in ("configs", "state", "plugins", "plugins_data", "logs"):
            os.makedirs(os.path.join(self.data_dir, sub), exist_ok=True)
        self.settings_path = os.path.join(self.data_dir, "settings.json")
        self.runs_path = os.path.join(self.data_dir, "runs.json")
        self.users_path = os.path.join(self.data_dir, "users.json")
        self.secret_path = os.path.join(self.data_dir, "auth_secret.json")

    def read_json(self, path: str, default=None):
        try:
            with open(path, encoding="utf-8") as f:
                return json.load(f)
        except Exception:
            return ({} if default is None else default)

    def write_json(self, path: str, obj) -> None:
        with self._lock:
            d = os.path.dirname(path)
            if d:
                os.makedirs(d, exist_ok=True)
            tmp = path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(obj, f, ensure_ascii=False, indent=2)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, path)

    def get_jwt_secret(self) -> str:
        with self._lock:
            data = self.read_json(self.secret_path, {})
            if isinstance(data, dict) and data.get("jwt_secret"):
                return str(data["jwt_secret"])
            sec = secrets.token_hex(32)
            self.write_json(self.secret_path, {"jwt_secret": sec})
            return sec

    def get_settings(self) -> dict:
        with self._lock:
            raw = self.read_json(self.settings_path, {})
            if not isinstance(raw, dict):
                raw = {}
            raw_ntfy = raw.get("ntfy") if isinstance(raw.get("ntfy"), dict) else {}
            raw_ui = raw.get("ui") if isinstance(raw.get("ui"), dict) else {}
            ntfy = {**DEFAULT_SETTINGS["ntfy"], **raw_ntfy}
            ui = {**DEFAULT_SETTINGS["ui"], **raw_ui}
            for k in _NTFY_BOOL_KEYS:
                try:
                    ntfy[k] = _coerce_bool_setting(ntfy.get(k), k)
                except ValueError:
                    ntfy[k] = bool(DEFAULT_SETTINGS["ntfy"].get(k, False))
            for k in _NTFY_STR_KEYS:
                val = ntfy.get(k)
                ntfy[k] = str(val).strip() if (val is not None and k not in ("cmd_secret", "mail_password")) else (str(val) if val is not None else "")
            if ntfy.get("notify_channel") not in _VALID_NOTIFY_CHANNELS:
                ntfy["notify_channel"] = "ntfy"
            if ntfy.get("mail_security") not in _VALID_MAIL_SECURITIES:
                ntfy["mail_security"] = "none"
            for rk in _NTFY_READONLY_KEYS:
                ntfy.pop(rk, None)
            for k in _UI_BOOL_KEYS:
                try:
                    ui[k] = _coerce_bool_setting(ui.get(k), k)
                except ValueError:
                    ui[k] = bool(DEFAULT_SETTINGS["ui"].get(k, False))
            for k in _UI_STR_KEYS:
                val = ui.get(k)
                ui[k] = str(val) if val is not None else ""
            out = {"ntfy": ntfy, "ui": ui}
            return out

    def get_public_settings(self) -> dict:
        """Return settings safe for HTTP responses with masked mail_password and env flags."""
        raw = self.get_settings()
        ntfy = dict(raw["ntfy"])
        has_pw = bool(str(ntfy.get("mail_password") or ""))
        ntfy["mail_password"] = "********" if has_pw else ""
        ntfy["mail_has_password"] = has_pw
        ntfy["mail_relay_env_configured"] = bool(os.environ.get("MAIL_RELAY_HOST", "").strip())
        ntfy["mail_from_env_configured"] = bool(os.environ.get("MAIL_FROM", "").strip())
        return {"ntfy": ntfy, "ui": dict(raw["ui"])}

    def save_settings(self, patch: dict) -> dict:
        if not isinstance(patch, dict):
            raise ValueError("配置更新必须为 JSON 对象")
        with self._lock:
            cur = self.get_settings()
            for sec in ("ntfy", "ui"):
                if not isinstance(patch.get(sec), dict):
                    continue
                for k, v in patch[sec].items():
                    if sec == "ntfy" and k in _NTFY_READONLY_KEYS:
                        continue
                    elif sec == "ntfy" and k in _NTFY_BOOL_KEYS:
                        cur[sec][k] = _coerce_bool_setting(v, k)
                    elif sec == "ntfy" and k == "mail_password":
                        sval = _coerce_str_setting(v, k, strip=False)
                        if sval in _PASSWORD_KEEP_MARKERS:
                            continue
                        cur[sec][k] = sval
                    elif sec == "ntfy" and k in _NTFY_STR_KEYS:
                        cur[sec][k] = _coerce_str_setting(v, k, strip=(k != "cmd_secret"))
                    elif sec == "ui" and k in _UI_BOOL_KEYS:
                        cur[sec][k] = _coerce_bool_setting(v, k)
                    elif sec == "ui" and k in _UI_STR_KEYS:
                        cur[sec][k] = _coerce_str_setting(v, k)
                    else:
                        cur[sec][k] = v

            channel = str(cur["ntfy"].get("notify_channel") or "ntfy").strip().lower()
            if channel not in _VALID_NOTIFY_CHANNELS:
                raise ValueError("通知渠道仅支持 ntfy 或 email")
            cur["ntfy"]["notify_channel"] = channel

            security = str(cur["ntfy"].get("mail_security") or "none").strip().lower()
            if security not in _VALID_MAIL_SECURITIES:
                raise ValueError("邮件加密模式仅支持 none、starttls 或 ssl")
            cur["ntfy"]["mail_security"] = security

            for mk, mlabel in (
                ("mail_to", "通知接收邮箱"),
                ("mail_relay_host", "邮件中继 / SMTP 地址"),
                ("mail_from", "自定义发件人"),
                ("mail_username", "SMTP 账号"),
                ("mail_subject_prefix", "邮件主题前缀"),
            ):
                mval = str(cur["ntfy"].get(mk) or "")
                if any(ch in mval for ch in ("\r", "\n", "\x00")):
                    raise ValueError(f"{mlabel}不能包含换行符或空字符")

            for key, label in (("notify_topic", "推送话题"), ("cmd_topic", "指令监听话题")):
                topic = str(cur["ntfy"].get(key) or "")
                if topic and (any(ch.isspace() for ch in topic) or "/" in topic or ".." in topic):
                    raise ValueError(f"{label}不能包含空格、斜杠 / 或 ..")
            self.write_json(self.settings_path, cur)
            return cur

    # ==================== Multi-User Account Store ====================

    def _load_users_raw(self) -> list[dict[str, Any]]:
        if not os.path.exists(self.users_path):
            return []
        try:
            with open(self.users_path, encoding="utf-8") as f:
                raw = json.load(f)
        except Exception as e:
            # Never treat an unreadable/corrupt account database as "no users":
            # that would reopen first-boot setup to unauthenticated callers.
            raise RuntimeError("用户数据文件损坏或不可读") from e
        if not isinstance(raw, list):
            raise RuntimeError("用户数据文件格式无效")
        return raw

    @staticmethod
    def _pub_user(u: dict[str, Any]) -> dict[str, Any]:
        return {
            "id": int(u["id"]),
            "username": str(u["username"]),
            "is_admin": bool(u.get("is_admin", False)),
            "created_at": str(u.get("created_at", "")),
        }

    def count_users(self) -> int:
        with self._lock:
            return len(self._load_users_raw())

    def list_users(self) -> list[dict[str, Any]]:
        with self._lock:
            return [
                self._pub_user(u)
                for u in self._load_users_raw()
                if isinstance(u, dict) and "id" in u and "username" in u
            ]

    def get_user_by_id(self, user_id: int, include_secrets: bool = False) -> Optional[dict[str, Any]]:
        with self._lock:
            for u in self._load_users_raw():
                if isinstance(u, dict) and int(u.get("id", -1)) == int(user_id):
                    return dict(u) if include_secrets else self._pub_user(u)
            return None

    def get_user_by_username(self, username: str, include_secrets: bool = False) -> Optional[dict[str, Any]]:
        target = username.strip().lower()
        with self._lock:
            for u in self._load_users_raw():
                if isinstance(u, dict) and str(u.get("username", "")).strip().lower() == target:
                    return dict(u) if include_secrets else self._pub_user(u)
            return None

    def setup_admin(self, username: str, password_hash: str) -> dict[str, Any]:
        uname = _normalize_username(username)
        with self._lock:
            users = self._load_users_raw()
            if len(users) > 0:
                raise AlreadyInitializedError("系统已完成初始化，请直接登录")
            rec = {
                "id": 1,
                "username": uname,
                "password_hash": password_hash,
                "is_admin": True,
                "token_version": 1,
                "created_at": now_iso(),
            }
            users.append(rec)
            self.write_json(self.users_path, users)
            return dict(rec)

    def create_user(self, username: str, password_hash: str, is_admin: bool = False) -> dict[str, Any]:
        uname = _normalize_username(username)
        if not isinstance(password_hash, str) or not password_hash:
            raise ValueError("密码哈希不能为空")
        if not isinstance(is_admin, bool):
            raise ValueError("is_admin 必须为布尔值")
        with self._lock:
            users = self._load_users_raw()
            if any(
                isinstance(u, dict)
                and str(u.get("username", "")).strip().lower() == uname.lower()
                for u in users
            ):
                raise UserConflictError("该用户名已被占用")
            ids: list[int] = []
            for u in users:
                if not isinstance(u, dict):
                    continue
                try:
                    ids.append(int(u.get("id")))
                except (TypeError, ValueError):
                    pass
            rec = {
                "id": (max(ids) if ids else 0) + 1,
                "username": uname,
                "password_hash": password_hash,
                "is_admin": is_admin,
                "token_version": 1,
                "created_at": now_iso(),
            }
            users.append(rec)
            self.write_json(self.users_path, users)
            return dict(rec)

    def revoke_user_tokens(self, user_id: int) -> bool:
        with self._lock:
            users = self._load_users_raw()
            for u in users:
                if int(u.get("id", -1)) == int(user_id):
                    u["token_version"] = int(u.get("token_version", 1)) + 1
                    self.write_json(self.users_path, users)
                    return True
            return False

    def update_user(
        self,
        user_id: int,
        username: Optional[str] = None,
        password_hash: Optional[str] = None,
        is_admin: Optional[bool] = None,
    ) -> dict[str, Any]:
        with self._lock:
            users = self._load_users_raw()
            target = None
            for u in users:
                if isinstance(u, dict) and int(u.get("id", -1)) == int(user_id):
                    target = u
                    break
            if target is None:
                raise ValueError("账号不存在")

            if username is not None:
                uname = _normalize_username(username)
                if any(
                    isinstance(u, dict)
                    and int(u.get("id", -1)) != int(user_id)
                    and str(u.get("username", "")).lower() == uname.lower()
                    for u in users
                ):
                    raise UserConflictError("该用户名已被占用")
                target["username"] = uname

            if password_hash is not None:
                if not isinstance(password_hash, str) or not password_hash:
                    raise ValueError("密码哈希不能为空")
                target["password_hash"] = password_hash
                target["token_version"] = int(target.get("token_version", 1)) + 1

            if is_admin is not None:
                if not isinstance(is_admin, bool):
                    raise ValueError("is_admin 必须为布尔值")
                if not is_admin and bool(target.get("is_admin")) and _is_admin_count(users) <= 1:
                    raise UserConflictError("不能取消最后一个管理员的管理员权限")
                target["is_admin"] = is_admin

            self.write_json(self.users_path, users)
            return dict(target)

    def delete_user(self, user_id: int) -> dict[str, Any]:
        with self._lock:
            users = self._load_users_raw()
            idx = -1
            for i, u in enumerate(users):
                if isinstance(u, dict) and int(u.get("id", -1)) == int(user_id):
                    idx = i
                    break
            if idx < 0:
                raise ValueError("账号不存在")
            target = users[idx]
            if bool(target.get("is_admin")) and _is_admin_count(users) <= 1:
                raise UserConflictError("不能删除最后一个管理员")
            removed = users.pop(idx)
            self.write_json(self.users_path, users)
            return self._pub_user(removed)

    # ==================== Plugin & Run Store ====================

    def plugin_config_path(self, plugin_id: str) -> str:
        return os.path.join(self.data_dir, "configs", f"{plugin_id}.json")

    def plugin_state_dir(self, plugin_id: str) -> str:
        d = os.path.join(self.data_dir, "state", plugin_id)
        os.makedirs(d, exist_ok=True)
        return d

    def plugin_data_dir(self, plugin_id: str) -> str:
        d = os.path.join(self.data_dir, "plugins_data", plugin_id)
        os.makedirs(d, exist_ok=True)
        return d

    def get_plugin_record(self, plugin_id: str) -> dict:
        with self._lock:
            raw = self.read_json(self.plugin_config_path(plugin_id), {})
            return raw if isinstance(raw, dict) else {}

    def save_plugin_record(self, plugin_id: str, record: dict) -> None:
        self.write_json(self.plugin_config_path(plugin_id), record)

    def update_plugin_record(self, plugin_id: str, updater_fn) -> dict:
        with self._lock:
            cur = self.get_plugin_record(plugin_id)
            updated = updater_fn(dict(cur))
            if not isinstance(updated, dict):
                raise ValueError("updater_fn must return a dict")
            self.write_json(self.plugin_config_path(plugin_id), updated)
            return updated

    def query_runs(
        self,
        *,
        limit: int = 80,
        offset: int = 0,
        plugin_id: str = "",
        status: str = "",
        trigger: str = "",
        query: str = "",
    ) -> dict[str, Any]:
        with self._lock:
            raw = self.read_json(self.runs_path, [])
            if not isinstance(raw, list):
                return {"runs": [], "total": 0, "has_more": False, "ok_total": 0, "fail_total": 0}
            ordered = list(reversed(raw))
            pid = str(plugin_id or "").strip()
            st = str(status or "").strip().lower()
            trg = str(trigger or "").strip().lower()
            q = str(query or "").strip().lower()
            filtered: list[dict] = []
            for r in ordered:
                if pid and r.get("plugin_id") != pid:
                    continue
                if st == "ok" and not r.get("ok"):
                    continue
                if st == "fail" and r.get("ok"):
                    continue
                if trg and str(r.get("trigger") or "").strip().lower() != trg:
                    continue
                if q:
                    hay = (
                        f"{r.get('plugin_name', '')} {r.get('plugin_id', '')} "
                        f"{r.get('action', '')} {r.get('summary', '')} {r.get('output', '')}"
                    ).lower()
                    if q not in hay:
                        continue
                filtered.append(r)
            total = len(filtered)
            start = max(0, int(offset or 0))
            lim = max(1, min(int(limit or 80), 200))
            page = filtered[start : start + lim]
            ok_total = sum(1 for r in filtered if r.get("ok"))
            return {
                "runs": page,
                "total": total,
                "has_more": (start + len(page)) < total,
                "ok_total": ok_total,
                "fail_total": total - ok_total,
            }

    def list_runs(self, limit: int = 80, plugin_id: str = "") -> list[dict]:
        return self.query_runs(limit=limit, plugin_id=plugin_id)["runs"]

    def append_run(self, run_record: dict, max_keep: int = 200) -> None:
        with self._lock:
            runs = self.read_json(self.runs_path, [])
            if not isinstance(runs, list):
                runs = []
            runs.append(run_record)
            if len(runs) > max_keep:
                runs = runs[-max_keep:]
            self.write_json(self.runs_path, runs)

    def clear_runs(self, plugin_id: str = "") -> int:
        with self._lock:
            raw = self.read_json(self.runs_path, [])
            runs = raw if isinstance(raw, list) else []
            pid = str(plugin_id or "").strip()
            if pid:
                remaining = [r for r in runs if r.get("plugin_id") != pid]
            else:
                remaining = []
            deleted = len(runs) - len(remaining)
            if deleted > 0 or not isinstance(raw, list):
                self.write_json(self.runs_path, remaining)
            return deleted
