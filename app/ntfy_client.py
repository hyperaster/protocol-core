# -*- coding: utf-8 -*-
"""ntfy structured card publisher & SSE bidirectional command listener."""
from __future__ import annotations

import hmac
import html
import ipaddress
import json
import os
import re
import smtplib
import socket
import ssl
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from email.message import EmailMessage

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


def _has_header_injection(value: str) -> bool:
    return any(ch in value for ch in ("\r", "\n", "\x00"))


def _sanitize_header_text(value: str) -> str:
    return re.sub(r"[\r\n\x00]+", " ", str(value or "")).strip()


def _parse_smtp_host_port(raw: str, security: str) -> tuple[str, int, str]:
    text = str(raw or "").strip()
    if not text:
        return "", 0, "未配置邮件中继 / SMTP 地址"
    if _has_header_injection(text) or any(ch.isspace() for ch in text):
        return "", 0, "邮件中继 / SMTP 地址包含非法空白或控制字符"
    if "://" in text:
        parts = urllib.parse.urlsplit(text)
        host = (parts.hostname or "").strip()
        try:
            port = parts.port
        except ValueError:
            return "", 0, "邮件中继 / SMTP 端口无效"
    elif text.startswith("["):
        m = re.fullmatch(r"\[([^\]]+)\](?::(\d+))?", text)
        if not m:
            return "", 0, "邮件中继 / SMTP 地址格式无效"
        host = m.group(1).strip()
        port = int(m.group(2)) if m.group(2) else None
    elif text.count(":") == 1:
        host_part, port_part = text.rsplit(":", 1)
        host = host_part.strip()
        if not port_part.isdigit():
            return "", 0, "邮件中继 / SMTP 端口必须为数字"
        port = int(port_part)
    else:
        host = text
        port = None

    if not host:
        return "", 0, "邮件中继 / SMTP 主机名不能为空"
    if port is None:
        port = 465 if security == "ssl" else 587 if security == "starttls" else 25
    if not (1 <= port <= 65535):
        return "", 0, "邮件中继 / SMTP 端口超出范围 (1-65535)"
    return host, port, ""


def _resolve_email_config(ntfy_cfg: dict) -> tuple[dict, str]:
    raw_to = str(ntfy_cfg.get("mail_to") or "").strip()
    if _has_header_injection(raw_to):
        return {}, "收件人邮箱包含非法控制字符，已拦截 Header 注入"
    recipients = [addr.strip() for addr in re.split(r"[,;]+", raw_to) if addr.strip()]
    if not recipients:
        return {}, "未配置通知接收邮箱 (mail_to)"
    for addr in recipients:
        if _has_header_injection(addr) or any(ch.isspace() for ch in addr) or "@" not in addr:
            return {}, f"收件人邮箱格式无效：{addr}"

    cfg_relay = str(ntfy_cfg.get("mail_relay_host") or "").strip()
    relay_raw = cfg_relay or os.environ.get("MAIL_RELAY_HOST", "").strip()
    if _has_header_injection(relay_raw):
        return {}, "邮件中继地址包含非法控制字符，已拦截 Header 注入"

    raw_sec = str(ntfy_cfg.get("mail_security") or "").strip().lower()
    env_sec = os.environ.get("MAIL_SECURITY", "").strip().lower()
    if raw_sec in ("starttls", "ssl"):
        security = raw_sec
    elif raw_sec == "none" and not cfg_relay and env_sec in ("none", "starttls", "ssl"):
        security = env_sec
    elif raw_sec in ("none", ""):
        security = env_sec if (not raw_sec and env_sec in ("none", "starttls", "ssl")) else "none"
    else:
        return {}, f"不支持的邮件加密模式：{raw_sec}"

    host, port, host_err = _parse_smtp_host_port(relay_raw, security)
    if host_err:
        return {}, host_err

    mail_from = (
        str(ntfy_cfg.get("mail_from") or "").strip()
        or os.environ.get("MAIL_FROM", "").strip()
        or recipients[0]
    )
    if _has_header_injection(mail_from) or any(ch.isspace() for ch in mail_from) or "@" not in mail_from:
        return {}, "发件人邮箱格式无效或包含非法控制字符"

    username = str(ntfy_cfg.get("mail_username") or "").strip()
    if _has_header_injection(username):
        return {}, "SMTP 账号包含非法控制字符"
    password = str(ntfy_cfg.get("mail_password") or "")
    prefix = _sanitize_header_text(
        "[PROTOCOL HUB]" if ntfy_cfg.get("mail_subject_prefix") is None else str(ntfy_cfg.get("mail_subject_prefix"))
    )

    return {
        "recipients": recipients,
        "host": host,
        "port": port,
        "security": security,
        "mail_from": mail_from,
        "username": username,
        "password": password,
        "prefix": prefix,
    }, ""


def _build_email_html(
    title: str,
    message: str,
    priority: int = 3,
    tags: list[str] | None = None,
    click: str = "",
) -> str:
    safe_title = html.escape(title or "Protocol Hub 通知")
    safe_body = html.escape(message or "").replace("\r\n", "\n").replace("\n", "<br>")
    badge_color = "#ff4769" if int(priority) >= 4 else "#f3c704"
    badge_text = "ALERT" if int(priority) >= 4 else "NOTICE"
    tag_html = ""
    if tags:
        clean_tags = [html.escape(str(t)) for t in tags if t]
        if clean_tags:
            tag_html = (
                '<div style="margin-top:12px;font-family:monospace;font-size:11px;color:#8e95a5;">'
                + " · ".join(clean_tags)
                + "</div>"
            )
    click_html = ""
    if click and click.lower().startswith(("http://", "https://")):
        safe_click = html.escape(click, quote=True)
        click_html = (
            f'<div style="margin-top:16px;">'
            f'<a href="{safe_click}" style="display:inline-block;padding:8px 14px;background:#f3c704;'
            f'color:#181a1f;text-decoration:none;font-weight:700;font-size:12px;">OPEN LINK // 查看详情</a>'
            f"</div>"
        )
    return (
        '<!doctype html><html><body style="margin:0;padding:20px;background:#f2f3f5;'
        'font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;color:#181a1f;">'
        '<div style="max-width:600px;margin:0 auto;background:#ffffff;border:1px solid #d4d7de;">'
        '<div style="background:#181a1f;color:#ffffff;padding:14px 18px;border-bottom:3px solid #f3c704;'
        'display:flex;justify-content:space-between;align-items:center;">'
        '<span style="font-family:monospace;font-size:12px;font-weight:700;letter-spacing:0.06em;">'
        'PROTOCOL HUB // OUTBOX</span>'
        f'<span style="font-family:monospace;font-size:11px;font-weight:700;padding:2px 8px;'
        f'background:{badge_color};color:#181a1f;">{badge_text}</span>'
        "</div>"
        '<div style="padding:18px;">'
        f'<h2 style="margin:0 0 12px 0;font-size:16px;font-weight:800;color:#181a1f;">{safe_title}</h2>'
        f'<div style="font-size:13.5px;line-height:1.6;color:#2c313c;word-break:break-word;">{safe_body}</div>'
        f"{tag_html}{click_html}"
        "</div>"
        '<div style="padding:10px 18px;background:#f8f9fb;border-top:1px solid #e5e7eb;'
        'font-family:monospace;font-size:11px;color:#6b7280;">'
        "AUTOMATED DISPATCH // PROTOCOL HUB"
        "</div></div></body></html>"
    )


def push_email(
    ntfy_cfg: dict,
    message: str,
    title: str = "",
    priority: int = 3,
    tags: list[str] | None = None,
    click: str = "",
) -> tuple[bool, str]:
    """Send notification via standard-library smtplib + EmailMessage."""
    cfg, err = _resolve_email_config(ntfy_cfg)
    if err:
        return False, err

    clean_title = _sanitize_header_text(title)
    subject_parts = [p for p in (cfg["prefix"], clean_title or "系统通知") if p]
    subject = _sanitize_header_text(" ".join(subject_parts))

    msg = EmailMessage()
    msg["Subject"] = subject
    msg["From"] = cfg["mail_from"]
    msg["To"] = ", ".join(cfg["recipients"])
    plain_text = str(message or "")
    if click:
        plain_text = f"{plain_text}\n\n链接：{click}"
    msg.set_content(plain_text, subtype="plain", charset="utf-8")
    msg.add_alternative(
        _build_email_html(clean_title or "系统通知", str(message or ""), priority=priority, tags=tags, click=click),
        subtype="html",
        charset="utf-8",
    )

    host = cfg["host"]
    port = cfg["port"]
    security = cfg["security"]
    try:
        if security == "ssl":
            with smtplib.SMTP_SSL(host, port, timeout=10, context=_SSL_STRICT) as server:
                server.ehlo()
                if cfg["username"]:
                    server.login(cfg["username"], cfg["password"])
                server.send_message(msg)
        else:
            with smtplib.SMTP(host, port, timeout=10) as server:
                server.ehlo()
                if security == "starttls":
                    server.starttls(context=_SSL_STRICT)
                    server.ehlo()
                if cfg["username"]:
                    server.login(cfg["username"], cfg["password"])
                server.send_message(msg)
        return True, f"EMAIL OK ({host}:{port} -> {', '.join(cfg['recipients'])})"
    except smtplib.SMTPResponseException as e:
        raw_err = e.smtp_error.decode("utf-8", "replace") if isinstance(e.smtp_error, bytes) else str(e.smtp_error)
        if e.smtp_code == 501 or "501" in raw_err:
            return (
                False,
                f"SMTP 501 发件人校验失败：发件人({cfg['mail_from']})须与认证账号一致，或检查邮箱格式（{raw_err[:120]}）",
            )
        return False, f"SMTP {e.smtp_code} 发送失败：{raw_err[:160]}"
    except Exception as e:
        msg_str = str(e)
        if "501" in msg_str:
            return (
                False,
                f"SMTP 501 发件人校验失败：发件人({cfg['mail_from']})须与认证账号一致，或检查邮箱格式（{msg_str[:120]}）",
            )
        return False, f"邮件发送失败 ({host}:{port})：{e!r}"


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
    channel_override: str = "",
) -> tuple[bool, str]:
    """Dispatch outbound notification by notify_channel (ntfy or email)."""
    channel = (channel_override or str(ntfy_cfg.get("notify_channel") or "ntfy")).strip().lower()
    if channel == "email":
        return push_email(
            ntfy_cfg,
            message=message,
            title=title,
            priority=priority,
            tags=tags,
            click=click,
        )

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


def push_text(
    ntfy_cfg: dict,
    message: str,
    title: str = "",
    priority: int = 3,
    tags: list[str] | None = None,
    click: str = "",
    topic_override: str = "",
    channel_override: str = "",
) -> tuple[bool, str]:
    """Send plain text notification via active notify_channel."""
    return push_card(
        ntfy_cfg,
        message=message,
        title=title,
        priority=priority,
        tags=tags,
        click=click,
        topic_override=topic_override,
        channel_override=channel_override,
    )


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
                    channel_override="ntfy",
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
                    channel_override="ntfy",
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
