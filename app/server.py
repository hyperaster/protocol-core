# -*- coding: utf-8 -*-
"""HTTP REST API, multi-user auth, and Vite static WebUI server for PROTOCOL HUB."""
from __future__ import annotations

import json
import mimetypes
import os
import urllib.parse
from email.parser import BytesParser
from email.policy import default as email_default_policy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from app.auth import AuthService, hash_password, verify_password
from app.commands import CommandRouter
from app.cron_expr import next_runs
from app.ntfy_client import NtfyCommandListener, push_card
from app.plugin_manager import PluginManager, coerce_bool_strict
from app.store import AlreadyInitializedError, DataStore, UserConflictError


def create_server(
    host: str,
    port: int,
    web_dir: str,
    store: DataStore,
    pm: PluginManager,
    router: CommandRouter,
    listener: NtfyCommandListener,
) -> ThreadingHTTPServer:
    web_root = os.path.realpath(os.path.abspath(web_dir))
    auth_svc = AuthService(store)

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        timeout = 60

        def log_message(self, fmt, *args):
            pass

        def _send_json(self, obj, status: int = 200, extra_headers=None) -> None:
            raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
            self._response_started = True
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-store")
            if self._unread_body():
                self.send_header("Connection", "close")
                self.close_connection = True
            for k, v in (extra_headers or []):
                self.send_header(k, v)
            self.end_headers()
            self.wfile.write(raw)

        def _read_json(self) -> dict:
            try:
                length = int(self.headers.get("Content-Length") or 0)
            except ValueError:
                self.close_connection = True
                raise ValueError("无效的 Content-Length")
            if length == 0:
                self._body_consumed = True
                return {}
            if length < 0:
                self.close_connection = True
                raise ValueError("无效的 Content-Length")
            if length > 2 * 1024 * 1024:
                self.close_connection = True
                raise ValueError("请求体过大（上限 2 MB）")
            raw = self.rfile.read(length)
            self._body_consumed = True
            try:
                data = json.loads(raw.decode("utf-8"))
            except Exception:
                raise ValueError("请求体不是有效 JSON")
            if not isinstance(data, dict):
                raise ValueError("请求体必须为 JSON 对象")
            return data

        def _is_https_request(self) -> bool:
            return self.headers.get("X-Forwarded-Proto", "").strip().lower() == "https"

        def _cookie_header(self, token: str) -> str:
            return AuthService.build_set_cookie(token, secure=self._is_https_request())

        def _clear_cookie_header(self) -> str:
            return AuthService.build_clear_cookie(secure=self._is_https_request())

        @staticmethod
        def _pub_user(u: dict) -> dict:
            return {
                "id": int(u["id"]),
                "username": str(u["username"]),
                "is_admin": bool(u.get("is_admin", False)),
            }

        def _require_user(self) -> dict | None:
            u = auth_svc.authenticate_request(self.headers, self.path)
            if u:
                return u
            self._send_json(
                {
                    "error": "请先登录",
                    "auth_required": True,
                    "setup_required": store.count_users() == 0,
                },
                status=401,
            )
            return None

        def _require_admin(self, user: dict | None = None) -> dict | None:
            u = user if user is not None else self._require_user()
            if u is None:
                return None
            if not u.get("is_admin"):
                self._send_json({"error": "需要管理员权限"}, status=403)
                return None
            return u

        def _unread_body(self) -> bool:
            if self.headers.get("Transfer-Encoding"):
                return True
            raw_cl = self.headers.get("Content-Length")
            try:
                clen = int(raw_cl or "0")
            except (TypeError, ValueError):
                return True
            return clen > 0 and not getattr(self, "_body_consumed", False)

        def _safe_request(self, fn) -> None:
            self._body_consumed = False
            self._response_started = False
            try:
                fn()
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                self.close_connection = True
            except (ValueError, TypeError, OverflowError) as e:
                if not getattr(self, "_response_started", False):
                    try:
                        self._send_json({"error": str(e)}, status=400)
                    except Exception:
                        self.close_connection = True
                else:
                    self.close_connection = True
            except Exception as e:
                if not getattr(self, "_response_started", False):
                    try:
                        self._send_json({"error": f"服务器内部错误: {e}"}, status=500)
                    except Exception:
                        self.close_connection = True
                else:
                    self.close_connection = True

        def do_GET(self):
            self._safe_request(self._do_GET)

        def _do_GET(self):
            parsed = urllib.parse.urlsplit(self.path)
            path = parsed.path
            qs = urllib.parse.parse_qs(parsed.query)

            if path == "/api/health":
                st = listener.get_status()
                sched_ok = pm.scheduler_alive()
                data_ok = os.path.isdir(store.data_dir) and os.access(store.data_dir, os.W_OK)
                all_plugins = pm.list_plugins()
                load_errors = sum(1 for p in all_plugins if p.get("load_error"))
                healthy = bool(sched_ok and data_ok)
                self._send_json(
                    {
                        "ok": healthy,
                        "scheduler_alive": sched_ok,
                        "data_writable": data_ok,
                        "plugins": len(all_plugins),
                        "load_errors": load_errors,
                        "setup_required": store.count_users() == 0,
                        "ntfy_listener": {"state": st.get("state", "stopped")},
                    },
                    status=200 if healthy else 503,
                )
                return

            if path == "/api/auth/status":
                self._send_json({
                    "setup_required": store.count_users() == 0,
                    "auth_required": True,
                })
                return

            if path == "/api/auth/me":
                u = self._require_user()
                if not u:
                    return
                self._send_json({"user": self._pub_user(u)})
                return

            if path.startswith("/api/"):
                u = self._require_user()
                if not u:
                    return

                if path == "/api/users" or path.startswith("/api/users/"):
                    if not self._require_admin(u):
                        return
                    if path == "/api/users":
                        self._send_json({"users": store.list_users()})
                        return
                    tail = urllib.parse.unquote(path[len("/api/users/"):]).strip("/")
                    if not tail.isdigit():
                        self._send_json({"error": "user not found"}, status=404)
                        return
                    user = store.get_user_by_id(int(tail))
                    if not user:
                        self._send_json({"error": "user not found"}, status=404)
                        return
                    self._send_json({"user": user})
                    return
                if path == "/api/ntfy/status":
                    self._send_json({"listener": listener.get_status()})
                    return
                if path == "/api/plugins":
                    self._send_json({"plugins": pm.list_plugins(include_schema=True)})
                    return
                if path.startswith("/api/plugins/"):
                    pid = urllib.parse.unquote(path[len("/api/plugins/"):]).strip("/")
                    lp = pm.get_plugin(pid)
                    if not lp:
                        self._send_json({"error": "plugin not found"}, status=404)
                        return
                    self._send_json({"plugin": pm.serialize_plugin(lp, include_schema=True)})
                    return
                if path == "/api/runs":
                    pid = (qs.get("plugin_id") or [""])[0]
                    st_f = (qs.get("status") or [""])[0]
                    trg_f = (qs.get("trigger") or [""])[0]
                    q_f = (qs.get("q") or [""])[0]
                    try:
                        limit = int((qs.get("limit") or ["80"])[0] or 80)
                    except ValueError:
                        limit = 80
                    try:
                        offset = int((qs.get("offset") or ["0"])[0] or 0)
                    except ValueError:
                        offset = 0
                    res = store.query_runs(
                        limit=max(1, min(limit, 200)),
                        offset=max(0, offset),
                        plugin_id=pid,
                        status=st_f,
                        trigger=trg_f,
                        query=q_f,
                    )
                    self._send_json(res)
                    return
                if path == "/api/settings":
                    if not self._require_admin(u):
                        return
                    self._send_json({
                        "settings": store.get_public_settings(),
                        "listener": listener.get_status(),
                    })
                    return
                if path == "/api/cron/preview":
                    expr = (qs.get("expr") or [""])[0]
                    ok, runs_list, err_msg = next_runs(expr, count=4)
                    self._send_json({
                        "ok": ok,
                        "next_run": runs_list[0] if (ok and runs_list) else "",
                        "next_runs": runs_list if ok else [],
                        "error": "" if ok else err_msg,
                    })
                    return
                self._send_json({"error": "not found"}, status=404)
                return

            # Static Vite WebUI
            rel = urllib.parse.unquote(path).lstrip("/") or "index.html"
            full = os.path.realpath(os.path.abspath(os.path.join(web_root, rel)))
            try:
                outside = os.path.commonpath([web_root, full]) != web_root
            except ValueError:
                outside = True
            if outside:
                self._send_json({"error": "forbidden"}, status=403)
                return
            if not os.path.isfile(full):
                if "." in os.path.basename(rel) and not rel.endswith(".html"):
                    self._send_json({"error": "not found"}, status=404)
                    return
                full = os.path.realpath(os.path.join(web_root, "index.html"))
                if not os.path.isfile(full):
                    self._send_json({"error": "index.html missing"}, status=404)
                    return
            ctype = mimetypes.guess_type(full)[0] or "application/octet-stream"
            if ctype.startswith("text/") or ctype in ("application/javascript", "application/json"):
                ctype += "; charset=utf-8"
            with open(full, "rb") as f:
                data = f.read()
            real_rel = os.path.relpath(full, web_root).replace(os.sep, "/")
            is_hashed = real_rel.startswith("assets/")
            self._response_started = True
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(data)))
            self.send_header(
                "Cache-Control",
                "public, max-age=31536000, immutable" if is_hashed else "no-cache, must-revalidate",
            )
            if self._unread_body():
                self.send_header("Connection", "close")
                self.close_connection = True
            self.end_headers()
            self.wfile.write(data)

        def _read_raw_upload(self, max_bytes: int = 20 * 1024 * 1024) -> tuple[bytes, bool | None]:
            try:
                length = int(self.headers.get("Content-Length") or 0)
            except ValueError:
                self.close_connection = True
                raise ValueError("无效的 Content-Length")
            if length <= 0:
                self._body_consumed = True
                return b"", None
            if length > max_bytes + 65536:
                self.close_connection = True
                raise ValueError("上传文件过大（上限 20 MB）")
            raw = self.rfile.read(length)
            self._body_consumed = True
            ctype = self.headers.get("Content-Type") or ""
            if "multipart/form-data" in ctype.lower():
                header = f"Content-Type: {ctype}\r\nMIME-Version: 1.0\r\n\r\n".encode("utf-8")
                msg = BytesParser(policy=email_default_policy).parsebytes(header + raw)
                file_bytes = b""
                overwrite_form: bool | None = None
                for part in msg.iter_parts():
                    name = part.get_param("name", header="content-disposition")
                    filename = part.get_filename()
                    payload = part.get_payload(decode=True) or b""
                    if filename or name in ("file", "plugin", "zip"):
                        file_bytes = payload
                    elif name == "overwrite":
                        overwrite_form = payload.decode("utf-8", errors="ignore").strip().lower() in ("1", "true", "yes", "on")
                return file_bytes, overwrite_form
            return raw, None

        def _handle_change_username(self):
            u = self._require_user()
            if not u:
                return
            body = self._read_json()
            username = str(body.get("username", "")).strip()
            try:
                updated = store.update_user(u["id"], username=username)
            except ValueError as e:
                self._send_json({"error": str(e)}, status=400)
                return
            tok = auth_svc.sign_token(updated)
            self._send_json(
                {"ok": True, "user": self._pub_user(updated)},
                extra_headers=[("Set-Cookie", self._cookie_header(tok))],
            )

        def do_POST(self):
            self._safe_request(self._do_POST)

        def _do_POST(self):
            parsed = urllib.parse.urlsplit(self.path)
            path = parsed.path
            qs = urllib.parse.parse_qs(parsed.query)
            if not path.startswith("/api/"):
                self._send_json({"error": "method not allowed"}, status=405)
                return

            # Public Auth Endpoints
            if path == "/api/auth/setup":
                if store.count_users() > 0:
                    self._send_json({"error": "系统已完成初始化，请直接登录"}, status=403)
                    return
                body = self._read_json()
                try:
                    pw_hash = hash_password(str(body.get("password", "")))
                    full_u = store.setup_admin(str(body.get("username", "")), pw_hash)
                except AlreadyInitializedError as e:
                    self._send_json({"error": str(e)}, status=403)
                    return
                except ValueError as e:
                    self._send_json({"error": str(e)}, status=400)
                    return
                tok = auth_svc.sign_token(full_u)
                self._send_json(
                    {"ok": True, "token": tok, "user": self._pub_user(full_u)},
                    extra_headers=[("Set-Cookie", self._cookie_header(tok))],
                )
                return

            if path == "/api/auth/login":
                body = self._read_json()
                u = store.get_user_by_username(str(body.get("username", "")), include_secrets=True)
                if not u or not verify_password(u["password_hash"], str(body.get("password", ""))):
                    self._send_json({"error": "用户名或密码错误"}, status=401)
                    return
                tok = auth_svc.sign_token(u)
                self._send_json(
                    {"ok": True, "token": tok, "user": self._pub_user(u)},
                    extra_headers=[("Set-Cookie", self._cookie_header(tok))],
                )
                return

            if path == "/api/auth/logout":
                u = auth_svc.authenticate_request(self.headers, self.path)
                if u:
                    store.revoke_user_tokens(int(u["id"]))
                self._send_json(
                    {"ok": True},
                    extra_headers=[("Set-Cookie", self._clear_cookie_header())],
                )
                return

            current_user = self._require_user()
            if not current_user:
                return

            if path == "/api/users":
                if not self._require_admin(current_user):
                    return
                body = self._read_json()
                try:
                    raw_username = body.get("username")
                    if not isinstance(raw_username, str):
                        raise ValueError("用户名必须为字符串")
                    raw_password = body.get("password")
                    if not isinstance(raw_password, str):
                        raise ValueError("密码必须为字符串")
                    is_admin = coerce_bool_strict(body.get("is_admin", False), "is_admin")
                    created = store.create_user(
                        raw_username,
                        hash_password(raw_password),
                        is_admin=is_admin,
                    )
                except UserConflictError as e:
                    self._send_json({"ok": False, "error": str(e)}, status=409)
                    return
                except ValueError as e:
                    self._send_json({"ok": False, "error": str(e)}, status=400)
                    return
                self._send_json({"ok": True, "user": self._pub_user(created)})
                return

            if path == "/api/plugins/upload":
                if not self._require_admin(current_user):
                    return
                try:
                    zip_bytes, overwrite_form = self._read_raw_upload()
                    overwrite_qs = (qs.get("overwrite") or [""])[0].strip().lower() in ("1", "true", "yes", "on")
                    overwrite = overwrite_form if overwrite_form is not None else overwrite_qs
                    res = pm.install_plugin_zip(zip_bytes, overwrite=overwrite)
                    self._send_json({"ok": True, **res})
                except FileExistsError as e:
                    self._send_json({"ok": False, "error": str(e), "exists": True}, status=409)
                except RuntimeError as e:
                    self._send_json({"ok": False, "error": str(e)}, status=409)
                except ValueError as e:
                    self._send_json({"ok": False, "error": str(e)}, status=400)
                except Exception as e:
                    self._send_json({"ok": False, "error": f"安装失败：{e}"}, status=500)
                return

            if not self._require_admin(current_user):
                return
            body = self._read_json()

            if path == "/api/plugins/reload":
                try:
                    pls = pm.reload_all()
                    self._send_json({"ok": True, "plugins": pm.list_plugins(include_schema=True), "count": len(pls)})
                except RuntimeError as e:
                    self._send_json({"ok": False, "error": str(e)}, status=409)
                return

            if path == "/api/plugins/health-all":
                res = pm.health_check_all()
                self._send_json(res)
                return

            if path == "/api/ntfy/reconnect":
                listener.reload()
                self._send_json({"ok": True, "listener": listener.get_status()})
                return

            if path.startswith("/api/plugins/") and path.endswith("/run"):
                pid = urllib.parse.unquote(path[len("/api/plugins/"):-len("/run")]).strip("/")
                action = str(body.get("action") or "run").strip() or "run"
                raw_args = body.get("args")
                if raw_args is None:
                    run_args: list[str] = []
                elif isinstance(raw_args, str):
                    run_args = [x for x in raw_args.split() if x]
                elif isinstance(raw_args, list):
                    run_args = [str(x) for x in raw_args]
                else:
                    self._send_json({"ok": False, "error": "args 必须为字符串数组"}, status=400)
                    return
                try:
                    dry = coerce_bool_strict(body.get("dry", False), "dry")
                except ValueError as e:
                    self._send_json({"ok": False, "error": str(e)}, status=400)
                    return
                rec = pm.execute_plugin(pid, action=action, args=run_args, dry=dry, trigger="web")
                self._send_json({"ok": rec["ok"], "run": rec})
                return

            if path.startswith("/api/plugins/") and path.endswith("/reset"):
                pid = urllib.parse.unquote(path[len("/api/plugins/"):-len("/reset")]).strip("/")
                try:
                    item = pm.reset_plugin_config(pid)
                    self._send_json({"ok": True, "plugin": item})
                except Exception as e:
                    self._send_json({"ok": False, "error": str(e)}, status=400)
                return

            if path == "/api/command":
                cmd = str(body.get("command") or "").strip()
                cfg = store.get_settings()
                if "push_ntfy" in body:
                    try:
                        push_to_ntfy = coerce_bool_strict(body.get("push_ntfy"), "push_ntfy")
                    except ValueError as e:
                        self._send_json({"ok": False, "error": str(e)}, status=400)
                        return
                else:
                    push_to_ntfy = bool(cfg["ui"].get("console_push_ntfy", False))
                title, reply, ok = router.handle(cmd, trigger="web")
                redacted = router.redact_command(cmd)
                if push_to_ntfy:
                    push_card(
                        cfg["ntfy"],
                        message=reply[:3800],
                        title=title,
                        priority=3 if ok else 4,
                        tags=["robot" if ok else "warning"],
                    )
                self._send_json({"ok": ok, "title": title, "reply": reply, "redacted_command": redacted})
                return

            if path == "/api/settings/test-ntfy":
                saved_ntfy = store.get_settings()["ntfy"]
                if isinstance(body.get("ntfy"), dict):
                    override = dict(body["ntfy"])
                    if override.get("mail_password") in ("__KEEP__", "********"):
                        override["mail_password"] = saved_ntfy.get("mail_password", "")
                    ntfy_cfg = {**saved_ntfy, **override}
                else:
                    ntfy_cfg = saved_ntfy
                ok, detail = push_card(
                    ntfy_cfg,
                    message="Protocol Hub 通知通道测试成功。\n在指令话题发送 /help 即可远程操控全部协议插件。",
                    title="Protocol Hub 测试通知",
                    priority=3,
                    tags=["white_check_mark", "rocket"],
                )
                self._send_json({"ok": ok, "detail": detail})
                return

            self._send_json({"error": "not found"}, status=404)

        def do_PUT(self):
            self._safe_request(self._do_PUT)

        def _do_PUT(self):
            parsed = urllib.parse.urlsplit(self.path)
            path = parsed.path
            if not path.startswith("/api/"):
                self._send_json({"error": "method not allowed"}, status=405)
                return

            if path == "/api/auth/password":
                u = self._require_user()
                if not u:
                    return
                body = self._read_json()
                if not verify_password(u["password_hash"], str(body.get("current_password", ""))):
                    self._send_json({"error": "当前密码错误"}, status=400)
                    return
                try:
                    pw_hash = hash_password(str(body.get("new_password", "")))
                    updated = store.update_user(u["id"], password_hash=pw_hash)
                except ValueError as e:
                    self._send_json({"error": str(e)}, status=400)
                    return
                tok = auth_svc.sign_token(updated)
                self._send_json(
                    {"ok": True, "user": self._pub_user(updated)},
                    extra_headers=[("Set-Cookie", self._cookie_header(tok))],
                )
                return

            if path == "/api/auth/username":
                self._handle_change_username()
                return

            current_user = self._require_user()
            if not current_user:
                return
            if not self._require_admin(current_user):
                return
            body = self._read_json()

            if path.startswith("/api/users/"):
                tail = urllib.parse.unquote(path[len("/api/users/"):]).strip("/")
                if not tail.isdigit():
                    self._send_json({"error": "user not found"}, status=404)
                    return
                user_id = int(tail)
                if not store.get_user_by_id(user_id):
                    self._send_json({"error": "user not found"}, status=404)
                    return
                username_arg = None
                password_hash = None
                admin_arg = None
                try:
                    if "username" in body:
                        if not isinstance(body["username"], str):
                            raise ValueError("用户名必须为字符串")
                        username_arg = body["username"]
                    if "password" in body or "new_password" in body:
                        raw_password = body.get("password") if "password" in body else body.get("new_password")
                        if not isinstance(raw_password, str):
                            raise ValueError("密码必须为字符串")
                        password_hash = hash_password(raw_password)
                    if "is_admin" in body:
                        admin_arg = coerce_bool_strict(body["is_admin"], "is_admin")
                    if username_arg is None and password_hash is None and admin_arg is None:
                        raise ValueError("没有可更新的账号字段")
                    updated = store.update_user(
                        user_id,
                        username=username_arg,
                        password_hash=password_hash,
                        is_admin=admin_arg,
                    )
                except UserConflictError as e:
                    self._send_json({"ok": False, "error": str(e)}, status=409)
                    return
                except ValueError as e:
                    self._send_json({"ok": False, "error": str(e)}, status=400)
                    return
                extra_headers = []
                if user_id == int(current_user["id"]):
                    tok = auth_svc.sign_token(updated)
                    extra_headers.append(("Set-Cookie", self._cookie_header(tok)))
                self._send_json(
                    {"ok": True, "user": self._pub_user(updated)},
                    extra_headers=extra_headers,
                )
                return

            if path.startswith("/api/plugins/"):
                pid = urllib.parse.unquote(path[len("/api/plugins/"):]).strip("/")
                try:
                    updated = pm.update_plugin(pid, body)
                    self._send_json({"ok": True, "plugin": updated})
                except Exception as e:
                    self._send_json({"ok": False, "error": str(e)}, status=400)
                return

            if path == "/api/settings":
                try:
                    store.save_settings(body)
                except ValueError as e:
                    self._send_json({"ok": False, "error": str(e)}, status=400)
                    return
                listener.reload()
                self._send_json({"ok": True, "settings": store.get_public_settings(), "listener": listener.get_status()})
                return

            self._send_json({"error": "not found"}, status=404)

        def do_DELETE(self):
            self._safe_request(self._do_DELETE)

        def _do_DELETE(self):
            parsed = urllib.parse.urlsplit(self.path)
            path = parsed.path
            qs = urllib.parse.parse_qs(parsed.query)
            if not path.startswith("/api/"):
                self._send_json({"error": "method not allowed"}, status=405)
                return

            current_user = self._require_user()
            if not current_user:
                return
            if not self._require_admin(current_user):
                return
            if path.startswith("/api/users/"):
                tail = urllib.parse.unquote(path[len("/api/users/"):]).strip("/")
                if not tail.isdigit():
                    self._send_json({"error": "user not found"}, status=404)
                    return
                user_id = int(tail)
                if not store.get_user_by_id(user_id):
                    self._send_json({"error": "user not found"}, status=404)
                    return
                try:
                    removed = store.delete_user(user_id)
                except UserConflictError as e:
                    self._send_json({"ok": False, "error": str(e)}, status=409)
                    return
                except ValueError as e:
                    self._send_json({"ok": False, "error": str(e)}, status=400)
                    return
                extra_headers = []
                if user_id == int(current_user["id"]):
                    extra_headers.append(("Set-Cookie", self._clear_cookie_header()))
                self._send_json(
                    {"ok": True, "removed": True, "user": removed},
                    extra_headers=extra_headers,
                )
                return
            if path == "/api/runs":
                pid = (qs.get("plugin_id") or [""])[0].strip()
                deleted = store.clear_runs(pid)
                self._send_json({"ok": True, "deleted": deleted})
                return
            if path.startswith("/api/plugins/"):
                pid = urllib.parse.unquote(path[len("/api/plugins/"):]).strip("/")
                try:
                    res = pm.uninstall_plugin(pid)
                    self._send_json({"ok": True, **res})
                except KeyError as e:
                    self._send_json({"ok": False, "error": str(e)}, status=404)
                except (ValueError, RuntimeError) as e:
                    self._send_json({"ok": False, "error": str(e)}, status=400)
                return
            self._send_json({"error": "not found"}, status=404)

    class ProtocolHubServer(ThreadingHTTPServer):
        daemon_threads = True
        block_on_close = False
        allow_reuse_address = True

    return ProtocolHubServer((host, port), Handler)
