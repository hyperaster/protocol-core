# -*- coding: utf-8 -*-
"""ntfy structured card publisher & SSE bidirectional command listener."""
from __future__ import annotations

import hmac
import ipaddress
import json
import re
import socket
import ssl
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

from app.store import DataStore, now_iso

_SSL_STRICT = ssl.create_default_context()
_SSL_LAX = ssl.create_default_context()
_SSL_LAX.check_hostname = False
_SSL_LAX.verify_mode = ssl.CERT_NONE

_SENT_LOCK = threading.Lock()
_SENT_IDS: list[str] = []
_RECENT_SENT_TEXTS: dict[tuple[str, str], float] = {}


def _record_outgoing_text(topic: str, message: str) -> None:
    now = time.time()
    key = (topic, message.strip()[:160])
    with _SENT_LOCK:
        _RECENT_SENT_TEXTS[key] = now + 30.0
        if len(_RECENT_SENT_TEXTS) > 300:
            expired = [k for k, exp in _RECENT_SENT_TEXTS.items() if exp < now]
            for k in expired:
                _RECENT_SENT_TEXTS.pop(k, None)


def _record_sent_id(mid: str) -> None:
    if not mid:
        return
    with _SENT_LOCK:
        if mid not in _SENT_IDS:
            _SENT_IDS.append(mid)
            if len(_SENT_IDS) > 500:
                del _SENT_IDS[:-350]


def _is_self_sent(mid: str, topic: str, message: str) -> bool:
    now = time.time()
    key = (topic, message.strip()[:160])
    with _SENT_LOCK:
        if mid and mid in _SENT_IDS:
            return True
        exp = _RECENT_SENT_TEXTS.get(key)
        if exp is not None and exp >= now:
            return True
    return False


def _cfg_bool(val, default: bool = False) -> bool:
    if isinstance(val, bool):
        return val
    if isinstance(val, int) and val in (0, 1):
        return bool(val)
    if isinstance(val, str):
        sval = val.strip().lower()
        if sval in ("true", "1", "yes", "on"):
            return True
        if sval in ("false", "0", "no", "off", ""):
            return False
    return default


def _valid_topic_name(topic: str) -> bool:
    return bool(topic) and not any(ch.isspace() for ch in topic) and "/" not in topic and ".." not in topic


def _parse_endpoint(raw: str) -> tuple[str, str]:
    value = str(raw or "").strip()
    if not value:
        return "", ""
    if any(ch.isspace() or ord(ch) < 32 for ch in value):
        return "", "ntfy 服务器地址不能包含空白或控制字符"
    try:
        parts = urllib.parse.urlsplit(value)
        _ = parts.port
    except Exception:
        return "", "ntfy 服务器地址格式无效"
    if parts.scheme.lower() not in ("http", "https"):
        return "", "ntfy 服务器地址仅支持 http:// 或 https://"
    if not parts.netloc or not parts.hostname:
        return "", "ntfy 服务器地址缺少主机名"
    if parts.query or parts.fragment:
        return "", "ntfy 服务器地址不能包含查询参数或片段"
    return value.rstrip("/"), ""


def _endpoints_with_errors(ntfy_cfg: dict) -> tuple[list[str], str]:
    out: list[str] = []
    first_error = ""
    for k in ("host", "base"):  # 容器内优先走内网 host，失败回退公网 base
        raw = str(ntfy_cfg.get(k) or "").strip()
        if not raw:
            continue
        u, error = _parse_endpoint(raw)
        if error:
            first_error = first_error or error
            continue
        if u and u not in out:
            out.append(u)
    return out, first_error


def _endpoints(ntfy_cfg: dict) -> list[str]:
    return _endpoints_with_errors(ntfy_cfg)[0]


def _effective_port(parts: urllib.parse.SplitResult) -> int:
    if parts.port is not None:
        return parts.port
    return 443 if parts.scheme.lower() == "https" else 80


class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Reject redirects to another origin or a non-http(s) scheme."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        origin = urllib.parse.urlsplit(req.full_url)
        target = urllib.parse.urlsplit(urllib.parse.urljoin(req.full_url, newurl))
        if (
            origin.scheme.lower() not in ("http", "https")
            or not origin.hostname
            or target.scheme.lower() not in ("http", "https")
            or not target.hostname
        ):
            return None
        if (target.hostname or "").lower() != (origin.hostname or "").lower():
            return None
        origin_port = _effective_port(origin)
        target_port = _effective_port(target)
        if target_port != origin_port and not (
            origin.scheme.lower() == "http"
            and target.scheme.lower() == "https"
            and origin_port == 80
            and target_port == 443
        ):
            return None
        if origin.scheme.lower() == "https" and target.scheme.lower() == "http":
            # Never downgrade an authenticated ntfy request to cleartext.
            return None
        return super().redirect_request(req, fp, code, msg, headers, newurl)


_SENSITIVE_KEY_RE = re.compile(r"(password|passwd|secret|token|cookie|api_key|apikey)", re.I)


def _fallback_redact_command(text: str) -> str:
    s = str(text or "").strip()
    parts = s.split(None, 3)
    if len(parts) >= 4 and parts[0].lstrip("/").lower() == "set" and _SENSITIVE_KEY_RE.search(parts[2]):
        return f"{parts[0]} {parts[1]} {parts[2]} ******"
    return s


def _is_private_or_lan_host(url: str) -> bool:
    try:
        host = (urllib.parse.urlsplit(url).hostname or "").strip().lower()
    except Exception:
        return False
    if not host:
        return False
    if host == "localhost" or host.endswith((".local", ".lan", ".internal", ".home.arpa")):
        return True
    try:
        ip = ipaddress.ip_address(host)
        return ip.is_private or ip.is_loopback or ip.is_link_local
    except ValueError:
        pass
    # Container / bare hostname without dot (no public TLD), e.g. "ntfy"
    return "." not in host


def _open_url(req: urllib.request.Request, timeout: int):
    # 直接连 ntfy，绕过代理环境变量，避免内网地址误走外部代理
    handlers = [
        _SafeRedirectHandler(),
        urllib.request.HTTPSHandler(context=_SSL_STRICT),
        urllib.request.ProxyHandler({}),
    ]
    try:
        return urllib.request.build_opener(*handlers).open(req, timeout=timeout)
    except urllib.error.URLError as e:
        if (
            isinstance(getattr(e, "reason", None), (ssl.SSLError, ssl.CertificateError))
            and _is_private_or_lan_host(req.full_url)
        ):
            lax = [
                _SafeRedirectHandler(),
                urllib.request.HTTPSHandler(context=_SSL_LAX),
                urllib.request.ProxyHandler({}),
            ]
            return urllib.request.build_opener(*lax).open(req, timeout=timeout)
        raise


def push_card(
    ntfy_cfg: dict,
    message: str,
    title: str = "",
    priority: int = 3,
    tags: list[str] | None = None,
    click: str = "",
    actions: list[dict] | None = None,
    topic_override: str = "",
    retries: int = 2,
) -> tuple[bool, str]:
    """Send structured JSON card via ntfy root endpoint POST /."""
    topic = (topic_override or str(ntfy_cfg.get("notify_topic") or "")).strip()
    eps, endpoint_error = _endpoints_with_errors(ntfy_cfg)
    if endpoint_error:
        return False, endpoint_error
    if not eps or not topic:
        return False, "ntfy 缺少服务器地址或通知话题"
    if not _valid_topic_name(topic):
        return False, "ntfy 通知话题不能包含空格、斜杠 / 或 .."

    payload: dict = {
        "topic": topic,
        "message": message,
        "priority": int(priority),
    }
    if title:
        payload["title"] = title
    if tags:
        payload["tags"] = [str(t) for t in tags if t]
    if click:
        payload["click"] = click
    if actions:
        payload["actions"] = list(actions)[:3]

    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    headers = {"Content-Type": "application/json; charset=utf-8"}
    token = str(ntfy_cfg.get("token") or "").strip()
    if token:
        headers["Authorization"] = "Bearer " + token

    last_err = ""
    for ep in eps:
        for attempt in range(retries + 1):
            _record_outgoing_text(topic, message)
            try:
                req = urllib.request.Request(ep + "/", data=body, headers=headers, method="POST")
                with _open_url(req, timeout=20) as resp:
                    raw = resp.read().decode("utf-8", "replace")
                try:
                    resp_obj = json.loads(raw)
                    if isinstance(resp_obj, dict) and resp_obj.get("id"):
                        _record_sent_id(str(resp_obj["id"]))
                except Exception:
                    pass
                return True, f"OK ({ep})" + (f" {raw[:60]}" if raw else "")
            except urllib.error.HTTPError as e:
                last_err = f"{ep} HTTP {e.code} {e.read().decode('utf-8', 'replace')[:120]}"
            except Exception as e:
                last_err = f"{ep} {e!r}"
            if attempt < retries:
                time.sleep(1.2)
    return False, last_err


class NtfyCommandListener:
    """Subscribes to ntfy cmd_topic via JSON streaming and dispatches slash commands."""

    def __init__(self, store: DataStore, on_command, redact_command=None):
        self.store = store
        self.on_command = on_command
        if redact_command is not None:
            self._redact_fn = redact_command
        else:
            owner = getattr(on_command, "__self__", None)
            self._redact_fn = getattr(owner, "redact_command", None) or _fallback_redact_command
        self._stop = threading.Event()
        self._reconnect = threading.Event()
        self._resp_lock = threading.Lock()
        self._status_lock = threading.Lock()
        self._active_resp = None
        self._thread: threading.Thread | None = None
        self._seen_ids: list[str] = []
        self._cmd_sem = threading.BoundedSemaphore(4)
        self._last_msg_id: str = ""
        self.status = {
            "state": "stopped",
            "endpoint": "",
            "cmd_topic": "",
            "last_event_at": "",
            "last_command": "",
            "last_error": "",
        }

    def get_status(self) -> dict:
        with self._status_lock:
            return dict(self.status)

    def _set_status(self, **kwargs) -> None:
        with self._status_lock:
            self.status.update(kwargs)

    def _redact(self, text: str) -> str:
        try:
            return str(self._redact_fn(text))
        except Exception:
            return _fallback_redact_command(text)

    def start(self) -> None:
        if self._thread and self._thread.is_alive():
            return
        self._stop.clear()
        self._thread = threading.Thread(target=self._loop, name="ntfy-cmd-listener", daemon=True)
        self._thread.start()

    def _close_active_resp(self) -> None:
        with self._resp_lock:
            resp = self._active_resp
            self._active_resp = None
        if resp is not None:
            try:
                raw_fp = getattr(resp, "fp", None)
                raw_sock = getattr(getattr(raw_fp, "raw", None), "_sock", None)
                if raw_sock is not None:
                    raw_sock.shutdown(socket.SHUT_RDWR)
            except Exception:
                pass
            try:
                resp.close()
            except Exception:
                pass

    def reload(self) -> None:
        cfg = self.store.get_settings()["ntfy"]
        notify_topic = str(cfg.get("notify_topic") or "").strip()
        cmd_topic = str(cfg.get("cmd_topic") or "").strip() or notify_topic
        cmd_enabled = _cfg_bool(cfg.get("cmd_enabled"), True)
        has_secret = bool(str(cfg.get("cmd_secret") or "").strip())
        enabled = cmd_enabled and has_secret
        eps, endpoint_error = _endpoints_with_errors(cfg)
        with self._status_lock:
            if cmd_topic != self.status.get("cmd_topic", ""):
                self._last_msg_id = ""
                self._seen_ids.clear()
            if not enabled:
                err = "未配置指令密钥，远程指令已禁用" if cmd_enabled else ""
                self.status.update(state="disabled", endpoint="", cmd_topic=cmd_topic, last_error=err)
            elif not cmd_topic:
                self.status.update(state="disabled", endpoint="", cmd_topic=cmd_topic, last_error="")
            elif endpoint_error:
                self.status.update(state="error", endpoint="", cmd_topic=cmd_topic, last_error=endpoint_error)
            elif not eps:
                self.status.update(
                    state="disabled",
                    endpoint="",
                    cmd_topic=cmd_topic,
                    last_error="未配置 ntfy 服务器地址",
                )
            else:
                self.status.update(state="connecting", endpoint=eps[0], cmd_topic=cmd_topic, last_error="")
        self._reconnect.set()
        self._close_active_resp()

    def stop(self) -> None:
        self._stop.set()
        self._reconnect.set()
        self._close_active_resp()
        self._set_status(state="stopped")

    def _remember_id(self, mid: str) -> bool:
        if not mid:
            return True
        with self._status_lock:
            if mid in self._seen_ids:
                return False
            self._seen_ids.append(mid)
            if len(self._seen_ids) > 200:
                self._seen_ids = self._seen_ids[-150:]
            return True

    def _loop(self) -> None:
        backoff = 3
        active_topic = ""
        while not self._stop.is_set():
            self._reconnect.clear()
            cfg = self.store.get_settings()["ntfy"]
            notify_topic = str(cfg.get("notify_topic") or "").strip()
            cmd_topic = str(cfg.get("cmd_topic") or "").strip() or notify_topic
            cmd_enabled = _cfg_bool(cfg.get("cmd_enabled"), True)
            has_secret = bool(str(cfg.get("cmd_secret") or "").strip())
            enabled = cmd_enabled and has_secret
            eps, endpoint_error = _endpoints_with_errors(cfg)

            if cmd_topic != active_topic:
                with self._status_lock:
                    self._last_msg_id = ""
                    self._seen_ids.clear()
                active_topic = cmd_topic

            if not enabled:
                err = "未配置指令密钥，远程指令已禁用" if cmd_enabled else ""
                self._set_status(state="disabled", endpoint="", cmd_topic=cmd_topic, last_error=err)
                self._reconnect.wait(timeout=10)
                continue
            if not cmd_topic:
                self._set_status(state="disabled", endpoint="", cmd_topic=cmd_topic, last_error="")
                self._reconnect.wait(timeout=10)
                continue
            if endpoint_error or not eps:
                self._set_status(
                    state="error" if endpoint_error else "disabled",
                    endpoint="",
                    cmd_topic=cmd_topic,
                    last_error=endpoint_error or "未配置 ntfy 服务器地址",
                )
                self._reconnect.wait(timeout=10)
                continue

            connected = False
            for ep in eps:
                if self._stop.is_set() or self._reconnect.is_set():
                    break
                url = f"{ep}/{urllib.parse.quote(cmd_topic, safe='')}/json"
                with self._status_lock:
                    since_id = self._last_msg_id
                if since_id:
                    url += f"?since={urllib.parse.quote(since_id, safe='')}"
                headers = {"Accept": "application/x-ndjson"}
                token = str(cfg.get("token") or "").strip()
                if token:
                    headers["Authorization"] = "Bearer " + token

                self._set_status(state="connecting", endpoint=ep, cmd_topic=cmd_topic)
                try:
                    req = urllib.request.Request(url, headers=headers, method="GET")
                    with _open_url(req, timeout=15) as resp:
                        try:
                            raw_fp = getattr(resp, "fp", None)
                            raw_sock = getattr(getattr(raw_fp, "raw", None), "_sock", None)
                            if raw_sock is not None:
                                raw_sock.settimeout(90)
                        except Exception:
                            pass
                        with self._resp_lock:
                            self._active_resp = resp
                        connected = True
                        backoff = 3
                        self._set_status(state="connected", endpoint=ep, cmd_topic=cmd_topic, last_error="")
                        try:
                            while not self._stop.is_set() and not self._reconnect.is_set():
                                raw_line = resp.readline()
                                if not raw_line:
                                    break
                                line = raw_line.decode("utf-8", "replace").strip()
                                if not line:
                                    continue
                                self._handle_line(line, cfg)
                        finally:
                            with self._resp_lock:
                                if self._active_resp is resp:
                                    self._active_resp = None
                except Exception as e:
                    if not self._stop.is_set() and not self._reconnect.is_set():
                        self._set_status(state="reconnecting", last_error=str(e)[:120])

                if connected:
                    # Break so next outer loop retries primary LAN host first instead of pinning to fallback base
                    break

            if not self._stop.is_set() and not self._reconnect.is_set():
                wait_s = 2 if connected else min(backoff, 30)
                backoff = min(backoff * 2, 30)
                self._reconnect.wait(timeout=wait_s)

    def _handle_line(self, line: str, cfg: dict) -> None:
        try:
            ev = json.loads(line)
        except Exception:
            return
        if not isinstance(ev, dict) or ev.get("event") != "message":
            return
        mid = str(ev.get("id") or "")
        if mid:
            with self._status_lock:
                self._last_msg_id = mid
        if not self._remember_id(mid):
            return

        text = str(ev.get("message") or "").strip()
        if not text:
            return

        ev_topic = str(ev.get("topic") or self.get_status().get("cmd_topic") or "").strip()
        if _is_self_sent(mid, ev_topic, text):
            return

        secret = str(cfg.get("cmd_secret") or "").strip()
        if not secret:
            # Never accept unauthenticated remote commands when no command secret is configured.
            return
        if len(text) < len(secret):
            return
        if not hmac.compare_digest(text[:len(secret)].encode("utf-8"), secret.encode("utf-8")):
            return
        after = text[len(secret):]
        if after and not (after[0].isspace() or after[0] == "/"):
            return
        text = after.strip()
        if not text:
            return

        if not text.startswith("/"):
            return

        safe_cmd = self._redact(text)[:120]
        self._set_status(last_event_at=now_iso(), last_command=safe_cmd)

        def _worker():
            latest_cfg = self.store.get_settings()["ntfy"]
            reply_topic = (
                str(latest_cfg.get("notify_topic") or "").strip()
                or ev_topic
                or str(latest_cfg.get("cmd_topic") or "").strip()
            )
            try:
                title, reply, ok = self.on_command(text, trigger="ntfy")
                ok_push, err_push = push_card(
                    latest_cfg,
                    message=reply[:3800],
                    title=title,
                    priority=3 if ok else 4,
                    tags=["robot" if ok else "warning"],
                    topic_override=reply_topic,
                )
                if not ok_push:
                    print(f"[ntfy] reply push failed (topic={reply_topic}): {err_push}", file=sys.stderr, flush=True)
            except Exception as e:
                ok_push, err_push = push_card(
                    latest_cfg,
                    message=f"指令 `{safe_cmd}` 执行异常：{e}",
                    title="Protocol Hub 指令异常",
                    priority=4,
                    tags=["warning"],
                    topic_override=reply_topic,
                )
                if not ok_push:
                    print(f"[ntfy] error reply push failed (topic={reply_topic}): {err_push}", file=sys.stderr, flush=True)
            finally:
                self._cmd_sem.release()

        if not self._cmd_sem.acquire(blocking=False):
            print("[ntfy] command concurrency limit reached, dropping command", file=sys.stderr, flush=True)
            return
        try:
            threading.Thread(target=_worker, daemon=True).start()
        except Exception as e:
            self._cmd_sem.release()
            print(f"[ntfy] failed to spawn command worker: {e}", file=sys.stderr, flush=True)
