# -*- coding: utf-8 -*-
"""AstrBot-style Plugin Manager & Cron Scheduler."""
from __future__ import annotations

import datetime
import hashlib
import importlib.util
import io
import json
import os
import re
import shutil
import stat
import sys
import threading
import time
import traceback
import uuid
import zipfile
import zlib

from app.cron_expr import CronSchedule, validate_cron
from app.ntfy_client import push_card
from app.store import DataStore, now_iso

_SECRET_MASK = "******"
_ZIP_READ_ERRORS = (zipfile.BadZipFile, RuntimeError, EOFError, zlib.error, NotImplementedError)


def _is_under_dir(path: str, root: str) -> bool:
    if not path or not root:
        return False
    try:
        ap = os.path.abspath(path)
        ar = os.path.abspath(root)
        return os.path.commonpath([ar, ap]) == ar
    except ValueError:
        return False


def _read_zip_limited(zf: zipfile.ZipFile, info: zipfile.ZipInfo, max_bytes: int) -> bytes:
    try:
        with zf.open(info, "r") as f:
            data = f.read(max_bytes + 1)
    except _ZIP_READ_ERRORS as e:
        raise ValueError(f"无法读取压缩包文件 {info.filename}：{e}")
    if len(data) > max_bytes:
        raise ValueError(f"文件 {info.filename} 体积超出限制（上限 {max_bytes // (1024 * 1024)} MB）")
    return data


def coerce_bool_strict(value, field: str = "参数") -> bool:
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
    raise ValueError(f"{field}必须为布尔值")


def _validate_plugin_metadata(meta: dict) -> None:
    if not isinstance(meta, dict):
        raise ValueError("metadata.json 必须是 JSON 对象")
    if "name" in meta and not isinstance(meta.get("name"), str):
        raise ValueError("metadata.json 的 name 必须为字符串")
    if "command_prefix" in meta and not isinstance(meta.get("command_prefix"), str):
        raise ValueError("metadata.json 的 command_prefix 必须为字符串")
    if "command_aliases" in meta:
        aliases = meta.get("command_aliases")
        if not isinstance(aliases, list) or any(not isinstance(a, str) for a in aliases):
            raise ValueError("metadata.json 的 command_aliases 必须为字符串数组")
    if "actions" in meta:
        actions = meta.get("actions")
        if not isinstance(actions, list):
            raise ValueError("metadata.json 的 actions 必须为数组")
        for act in actions:
            if not isinstance(act, dict):
                raise ValueError("metadata.json 的 actions 每项必须为对象")
            act_id = act.get("id")
            if not isinstance(act_id, str) or not act_id.strip():
                raise ValueError("metadata.json 的 actions 每项必须包含非空字符串 id")
            for k in ("label", "description", "arg_hint"):
                if k in act and not isinstance(act.get(k), str):
                    raise ValueError(f"metadata.json 的 action.{k} 必须为字符串")
    if "enabled_by_default" in meta and not isinstance(meta.get("enabled_by_default"), bool):
        raise ValueError("metadata.json 的 enabled_by_default 必须为布尔值")
    if "default_cron" in meta and meta.get("default_cron") not in (None, ""):
        ok, msg = validate_cron(str(meta.get("default_cron")))
        if not ok:
            raise ValueError(f"metadata.json 的 default_cron 无效：{msg}")


def _validate_plugin_schema(schema: dict) -> None:
    if not isinstance(schema, dict):
        raise ValueError("_conf_schema.json 必须是 JSON 对象")
    for key, spec in schema.items():
        if not isinstance(spec, dict):
            raise ValueError(f"_conf_schema.json 中配置项「{key}」必须为对象")


def _is_password_spec(spec) -> bool:
    return isinstance(spec, dict) and str(spec.get("type") or "").strip().lower() == "password"


class LoadedPlugin:
    def __init__(self, plugin_id: str, path: str, builtin: bool):
        self.id = plugin_id
        self.path = path
        self.builtin = builtin
        self.metadata: dict = {}
        self.schema: dict = {}
        self.module = None
        self.load_error: str = ""


_SENSITIVE_ARG_RE = re.compile(r"(authorization|authcode|token|password|passwd|secret|cookie|api[_-]?key)", re.I)
_SENSITIVE_ACTIONS = frozenset({"auth", "login", "authorize", "token", "password"})


def _redact_run_args(lp: LoadedPlugin, action: str, args: list[str]) -> list[str]:
    if not args:
        return []
    act = str(action or "").strip().lower()
    sensitive = act in _SENSITIVE_ACTIONS or bool(_SENSITIVE_ARG_RE.search(act))
    if not sensitive:
        actions = lp.metadata.get("actions") if isinstance(lp.metadata, dict) else None
        if isinstance(actions, list):
            for item in actions:
                if not isinstance(item, dict) or str(item.get("id") or "").strip().lower() != act:
                    continue
                meta_text = f"{item.get('arg_hint', '')} {item.get('label', '')} {item.get('description', '')}"
                if item.get("sensitive") is True or _SENSITIVE_ARG_RE.search(meta_text):
                    sensitive = True
                break
    return ["******" for _ in args] if sensitive else list(args)


class PluginManager:
    def __init__(self, store: DataStore, builtin_dir: str):
        self.store = store
        self.builtin_dir = os.path.abspath(builtin_dir)
        self.user_plugins_dir = os.path.abspath(os.path.join(store.data_dir, "plugins"))
        self._plugins: dict[str, LoadedPlugin] = {}
        self._lock = threading.RLock()
        self._run_locks: dict[str, threading.Lock] = {}
        self._running_tasks: dict[str, dict] = {}
        self._cron_alert_last: dict[str, float] = {}
        self._added_sys_paths: list[str] = []
        self._cron_stop = threading.Event()
        self._cron_thread: threading.Thread | None = None
        self._last_tick_key: dict[str, str] = {}
        self.reload_all()

    def _get_run_lock(self, plugin_id: str) -> threading.Lock:
        with self._lock:
            lk = self._run_locks.get(plugin_id)
            if lk is None:
                lk = threading.Lock()
                self._run_locks[plugin_id] = lk
            return lk

    def is_running(self, plugin_id: str) -> bool:
        with self._lock:
            return plugin_id in self._running_tasks

    def get_running_task(self, plugin_id: str) -> dict | None:
        with self._lock:
            t = self._running_tasks.get(plugin_id)
            if not t:
                return None
            return {
                "action": t["action"],
                "trigger": t["trigger"],
                "started_at": t["started_at"],
                "elapsed_sec": max(0, int(time.time() - t["started_ts"])),
            }

    def scheduler_alive(self) -> bool:
        return bool(self._cron_thread and self._cron_thread.is_alive())

    def _evict_plugin_modules(self, plugin_dir: str, plugin_id: str) -> None:
        safe_id = re.sub(r"[^a-zA-Z0-9]", "_", plugin_id)
        id_hash = hashlib.sha1(plugin_id.encode("utf-8")).hexdigest()[:8]
        exact_name = f"phub_plugin_{safe_id}_{id_hash}"
        to_evict = []
        for mod_name, mod in list(sys.modules.items()):
            if mod_name == exact_name or mod_name.startswith(exact_name + "."):
                to_evict.append(mod_name)
                continue
            mfile = getattr(mod, "__file__", None)
            if mfile and _is_under_dir(mfile, plugin_dir):
                to_evict.append(mod_name)
                continue
            mpaths = getattr(mod, "__path__", None)
            if mpaths:
                for mp in list(mpaths):
                    if isinstance(mp, str) and _is_under_dir(mp, plugin_dir):
                        to_evict.append(mod_name)
                        break
        for mod_name in to_evict:
            sys.modules.pop(mod_name, None)

    def _reload_single(self, folder_name: str, pdir: str, is_builtin: bool, plugin_id: str) -> None:
        """Reload a single plugin in isolation without evicting modules of other running plugins."""
        with self._lock:
            self._evict_plugin_modules(pdir, plugin_id)
            self._plugins.pop(plugin_id, None)
            if os.path.isdir(pdir) and os.path.isfile(os.path.join(pdir, "metadata.json")):
                self._load_one(folder_name, pdir, is_builtin)

    def _ensure_sys_path(self, path: str) -> None:
        ap = os.path.abspath(path)
        if os.path.isdir(ap):
            if ap not in sys.path:
                sys.path.insert(0, ap)
            if ap not in self._added_sys_paths:
                self._added_sys_paths.append(ap)

    def reload_all(self) -> list[dict]:
        with self._lock:
            if self._running_tasks:
                busy = [
                    self._plugins[pid].metadata.get("name", pid) if pid in self._plugins else pid
                    for pid in self._running_tasks
                ]
                raise RuntimeError(f"以下插件正在执行中，暂不可全量重载：{'、'.join(busy)}")
            self._plugins.clear()
            to_evict = []
            for mod_name, mod in list(sys.modules.items()):
                if mod_name.startswith("phub_"):
                    to_evict.append(mod_name)
                    continue
                mfile = getattr(mod, "__file__", None)
                if mfile and (
                    _is_under_dir(mfile, self.builtin_dir)
                    or _is_under_dir(mfile, self.user_plugins_dir)
                ):
                    to_evict.append(mod_name)
                    continue
                mpaths = getattr(mod, "__path__", None)
                if mpaths:
                    for mp in list(mpaths):
                        if isinstance(mp, str) and (
                            _is_under_dir(mp, self.builtin_dir)
                            or _is_under_dir(mp, self.user_plugins_dir)
                        ):
                            to_evict.append(mod_name)
                            break
            for mod_name in to_evict:
                sys.modules.pop(mod_name, None)

            for old_p in self._added_sys_paths:
                while old_p in sys.path:
                    sys.path.remove(old_p)
            self._added_sys_paths.clear()

            for base_dir, is_builtin in ((self.builtin_dir, True), (self.user_plugins_dir, False)):
                if not os.path.isdir(base_dir):
                    continue
                for name in sorted(os.listdir(base_dir)):
                    if name.startswith("_") or name.startswith("."):
                        continue
                    pdir = os.path.join(base_dir, name)
                    if not os.path.isdir(pdir):
                        continue
                    if not os.path.isfile(os.path.join(pdir, "metadata.json")):
                        continue
                    self._load_one(name, pdir, is_builtin)
            return self.list_plugins()

    def _load_one(self, folder_name: str, pdir: str, is_builtin: bool) -> None:
        lp = LoadedPlugin(folder_name, pdir, is_builtin)
        try:
            with open(os.path.join(pdir, "metadata.json"), encoding="utf-8") as f:
                lp.metadata = json.load(f)
            _validate_plugin_metadata(lp.metadata)
            lp.id = str(lp.metadata.get("id") or folder_name).strip()
            schema_path = os.path.join(pdir, "_conf_schema.json")
            if os.path.isfile(schema_path):
                with open(schema_path, encoding="utf-8") as f:
                    lp.schema = json.load(f)
                _validate_plugin_schema(lp.schema)

            # Avoid cross-plugin top-level helper module shadowing at load time: drop cached helpers
            # that belong to a different plugin directory before executing this plugin's imports.
            try:
                pdir_abs = os.path.abspath(pdir)
                local_helpers: set[str] = set()
                for entry_name in os.listdir(pdir_abs):
                    full = os.path.join(pdir_abs, entry_name)
                    if entry_name.endswith(".py") and entry_name != "plugin.py":
                        local_helpers.add(entry_name[:-3])
                    elif os.path.isdir(full) and os.path.isfile(os.path.join(full, "__init__.py")):
                        local_helpers.add(entry_name)
                for hn in local_helpers:
                    existing = sys.modules.get(hn)
                    if existing is None:
                        continue
                    mfile = getattr(existing, "__file__", None)
                    if mfile and not _is_under_dir(mfile, pdir_abs) and (
                        _is_under_dir(mfile, self.user_plugins_dir) or _is_under_dir(mfile, self.builtin_dir)
                    ):
                        sys.modules.pop(hn, None)
            except OSError:
                pass

            # Ensure plugin roots and plugin dir are on sys.path (tracked for cleanup on reload_all)
            self._ensure_sys_path(self.builtin_dir)
            self._ensure_sys_path(self.user_plugins_dir)
            self._ensure_sys_path(pdir)

            entry = os.path.join(pdir, "plugin.py")
            safe_id = re.sub(r"[^a-zA-Z0-9]", "_", lp.id)
            id_hash = hashlib.sha1(lp.id.encode("utf-8")).hexdigest()[:8]
            mod_name = f"phub_plugin_{safe_id}_{id_hash}"
            spec = importlib.util.spec_from_file_location(mod_name, entry)
            if spec is None or spec.loader is None:
                raise RuntimeError("无法加载 plugin.py")
            mod = importlib.util.module_from_spec(spec)
            sys.modules[mod_name] = mod
            spec.loader.exec_module(mod)
            if not hasattr(mod, "execute"):
                raise RuntimeError("plugin.py 缺少 execute(ctx, action, args, dry) 入口")
            lp.module = mod
        except Exception as e:
            lp.load_error = f"{e}\n{traceback.format_exc()[-600:]}"
        self._plugins[lp.id] = lp

    def _schema_defaults(self, schema: dict) -> dict:
        out = {}
        for k, spec in (schema or {}).items():
            if isinstance(spec, dict) and "default" in spec:
                out[k] = spec["default"]
        return out

    @staticmethod
    def _mask_secret_value(value):
        return _SECRET_MASK if value else value

    def _mask_config(self, lp: LoadedPlugin, cfg: dict) -> dict:
        out = dict(cfg or {})
        for key, spec in (lp.schema or {}).items():
            if _is_password_spec(spec) and key in out:
                out[key] = self._mask_secret_value(out[key])
        return out

    def _mask_schema(self, schema: dict) -> dict:
        out: dict = {}
        for key, spec in (schema or {}).items():
            item = dict(spec) if isinstance(spec, dict) else spec
            if _is_password_spec(item) and "default" in item:
                item["default"] = self._mask_secret_value(item["default"])
            out[key] = item
        return out

    def _merge_effective_record(self, lp: LoadedPlugin, rec: dict) -> dict:
        defaults = self._schema_defaults(lp.schema)
        cfg = {**defaults, **(rec.get("config") or {})}
        return {
            "enabled": bool(rec.get("enabled", lp.metadata.get("enabled_by_default", True))),
            "cron_enabled": bool(rec.get("cron_enabled", True)),
            "cron": str(rec.get("cron") or lp.metadata.get("default_cron") or "0 9 * * *").strip(),
            "notify_topic_enabled": bool(rec.get("notify_topic_enabled", False)),
            "notify_topic": str(rec.get("notify_topic") or "").strip(),
            "config": cfg,
            "last_run": rec.get("last_run") or {},
        }

    def _effective_record(self, lp: LoadedPlugin) -> dict:
        rec = self.store.get_plugin_record(lp.id)
        return self._merge_effective_record(lp, rec)

    def resolve_plugin_topic(self, eff: dict) -> dict:
        ntfy_cfg = self.store.get_settings()["ntfy"]
        global_topic = str(ntfy_cfg.get("notify_topic") or "").strip()
        unified = bool(ntfy_cfg.get("unified_notify", False))
        custom_on = bool(eff.get("notify_topic_enabled", False))
        custom_topic = str(eff.get("notify_topic") or "").strip()
        if unified:
            effective = global_topic
            mode = "unified"
        elif custom_on and custom_topic:
            effective = custom_topic
            mode = "custom"
        else:
            effective = global_topic
            mode = "default"
        return {
            "effective_topic": effective,
            "topic_mode": mode,
            "global_topic": global_topic,
            "unified_notify": unified,
        }

    def get_plugin(self, plugin_id: str) -> LoadedPlugin | None:
        with self._lock:
            return self._plugins.get(plugin_id)

    def resolve_plugin_by_prefix(self, prefix: str) -> LoadedPlugin | None:
        raw = str(prefix or "").strip()
        p = raw.lstrip("/").lower()
        if not p:
            return None
        with self._lock:
            for lp in self._plugins.values():
                pid = lp.id.lower()
                short_id = pid[:-9] if pid.endswith("-protocol") else pid
                aliases = {
                    pid,
                    short_id,
                    str(lp.metadata.get("command_prefix") or "").lstrip("/").lower(),
                    str(lp.metadata.get("name") or "").strip().lower(),
                }
                raw_aliases = lp.metadata.get("command_aliases")
                if isinstance(raw_aliases, list):
                    aliases.update(str(a).lstrip("/").lower() for a in raw_aliases if isinstance(a, str) and a.strip())
                if p in aliases:
                    return lp
            # Fallback: unambiguous substring match on plugin display name (e.g. "森空岛", "声讯")
            matched = [
                lp for lp in self._plugins.values()
                if p in str(lp.metadata.get("name") or "").strip().lower()
            ]
            if len(matched) == 1:
                return matched[0]
        return None

    def serialize_plugin(self, lp: LoadedPlugin, include_schema: bool = False) -> dict:
        eff = self._effective_record(lp)
        ok_cron, next_run = validate_cron(eff["cron"]) if eff["cron_enabled"] and eff["enabled"] else (True, "")
        topic_info = self.resolve_plugin_topic(eff)
        item = {
            "id": lp.id,
            "name": lp.metadata.get("name", lp.id),
            "version": lp.metadata.get("version", "1.0.0"),
            "author": lp.metadata.get("author", "Protocol Hub"),
            "description": lp.metadata.get("description", ""),
            "icon": lp.metadata.get("icon", "bolt"),
            "category": lp.metadata.get("category", "automation"),
            "command_prefix": lp.metadata.get("command_prefix", f"/{lp.id}"),
            "command_aliases": lp.metadata.get("command_aliases", []),
            "actions": lp.metadata.get("actions", []),
            "builtin": lp.builtin,
            "enabled": eff["enabled"],
            "cron_enabled": eff["cron_enabled"],
            "cron": eff["cron"],
            "cron_valid": ok_cron,
            "next_run": next_run if (eff["enabled"] and eff["cron_enabled"] and ok_cron) else "",
            "notify_topic_enabled": eff["notify_topic_enabled"],
            "notify_topic": eff["notify_topic"],
            "effective_topic": topic_info["effective_topic"],
            "topic_mode": topic_info["topic_mode"],
            "global_topic": topic_info["global_topic"],
            "unified_notify": topic_info["unified_notify"],
            "running": self.is_running(lp.id),
            "running_task": self.get_running_task(lp.id),
            "load_error": lp.load_error,
            "last_run": eff["last_run"],
            "config": self._mask_config(lp, eff["config"]),
        }
        if include_schema:
            item["schema"] = self._mask_schema(lp.schema)
            item["defaults"] = self._mask_config(lp, self._schema_defaults(lp.schema))
        return item

    def list_plugins(self, include_schema: bool = False) -> list[dict]:
        with self._lock:
            return [self.serialize_plugin(lp, include_schema=include_schema) for lp in self._plugins.values()]

    def update_plugin(self, plugin_id: str, patch: dict) -> dict:
        if not isinstance(patch, dict):
            raise ValueError("更新内容必须为 JSON 对象")
        if "config" in patch and not isinstance(patch["config"], dict):
            raise ValueError("config 字段必须为 JSON 对象")
        with self._lock:
            lp = self._plugins.get(plugin_id)
            if not lp:
                raise KeyError(f"未找到插件：{plugin_id}")

            def _apply(raw_rec: dict) -> dict:
                cur = self._merge_effective_record(lp, raw_rec)
                if "enabled" in patch:
                    cur["enabled"] = coerce_bool_strict(patch["enabled"], "enabled")
                if "cron_enabled" in patch:
                    cur["cron_enabled"] = coerce_bool_strict(patch["cron_enabled"], "cron_enabled")
                if "cron" in patch:
                    expr = str(patch["cron"] or "").strip()
                    ok, msg = validate_cron(expr)
                    if not ok:
                        raise ValueError(f"Cron 表达式无效：{msg}")
                    cur["cron"] = expr
                if "notify_topic_enabled" in patch:
                    cur["notify_topic_enabled"] = coerce_bool_strict(patch["notify_topic_enabled"], "notify_topic_enabled")
                if "notify_topic" in patch:
                    raw_topic = patch["notify_topic"]
                    if raw_topic is not None and not isinstance(raw_topic, str):
                        raise ValueError("推送话题必须为字符串")
                    tname = str(raw_topic or "").strip()
                    if tname and (any(c.isspace() for c in tname) or "/" in tname or ".." in tname):
                        raise ValueError("推送话题不能包含空格、斜杠 / 或 ..")
                    cur["notify_topic"] = tname
                if "config" in patch:
                    replace_cfg = coerce_bool_strict(patch.get("replace_config", False), "replace_config")
                    base_cfg = {} if replace_cfg else dict(cur["config"])
                    for k, v in patch["config"].items():
                        spec = lp.schema.get(k)
                        if isinstance(spec, dict):
                            if _is_password_spec(spec) and v == _SECRET_MASK:
                                # The API exposes password fields as a mask; preserve the stored secret
                                # when the UI sends that placeholder back unchanged.
                                base_cfg[k] = cur["config"].get(k, spec.get("default", ""))
                                continue
                            base_cfg[k] = self._coerce_value(v, spec, key=k)
                        else:
                            base_cfg[k] = v
                    cur["config"] = base_cfg
                return cur

            self.store.update_plugin_record(lp.id, _apply)
            return self.serialize_plugin(lp, include_schema=True)

    def reset_plugin_config(self, plugin_id: str) -> dict:
        with self._lock:
            lp = self._plugins.get(plugin_id)
            if not lp:
                raise KeyError(f"未找到插件：{plugin_id}")

            def _reset(raw_rec: dict) -> dict:
                cur = self._merge_effective_record(lp, raw_rec)
                cur["config"] = self._schema_defaults(lp.schema)
                cur["cron"] = str(lp.metadata.get("default_cron") or "0 9 * * *")
                return cur

            self.store.update_plugin_record(lp.id, _reset)
            return self.serialize_plugin(lp, include_schema=True)

    def _builtin_ids(self) -> set[str]:
        ids: set[str] = set()
        if not os.path.isdir(self.builtin_dir):
            return ids
        for name in os.listdir(self.builtin_dir):
            if name.startswith("_") or name.startswith("."):
                continue
            mpath = os.path.join(self.builtin_dir, name, "metadata.json")
            if os.path.isfile(mpath):
                ids.add(name)
                try:
                    with open(mpath, encoding="utf-8") as f:
                        mid = str(json.load(f).get("id") or "").strip()
                        if mid:
                            ids.add(mid)
                except Exception:
                    pass
        return ids

    def install_plugin_zip(self, zip_bytes: bytes, overwrite: bool = False) -> dict:
        if not zip_bytes:
            raise ValueError("上传文件为空")
        if len(zip_bytes) > 20 * 1024 * 1024:
            raise ValueError("插件包体积不能超过 20 MB")

        try:
            zf = zipfile.ZipFile(io.BytesIO(zip_bytes))
        except zipfile.BadZipFile:
            raise ValueError("不是有效的 .zip 压缩包")

        with zf:
            members: list[tuple[zipfile.ZipInfo, list[str]]] = []
            total_uncompressed = 0
            for info in zf.infolist():
                raw_name = info.filename.replace("\\", "/")
                parts = [p for p in raw_name.split("/") if p]
                if raw_name.startswith("/") or any(p in (".", "..") or ":" in p for p in parts):
                    raise ValueError(f"压缩包包含不安全路径：{info.filename}")
                mode = info.external_attr >> 16
                if stat.S_ISLNK(mode):
                    raise ValueError(f"插件包不支持符号链接：{info.filename}")
                if not raw_name or raw_name.endswith("/") or not parts:
                    continue
                if parts[0] == "__MACOSX" or parts[-1] == ".DS_Store":
                    continue
                total_uncompressed += info.file_size
                if total_uncompressed > 50 * 1024 * 1024:
                    raise ValueError("插件包解压后体积超过 50 MB 上限")
                members.append((info, parts))

            if not members:
                raise ValueError("压缩包内没有可用文件")
            if len(members) > 500:
                raise ValueError("压缩包文件数量超过 500 个上限")

            # Support both flat root (metadata.json at root) and single top-level directory (my-plugin/metadata.json)
            top_levels = {parts[0] for _, parts in members}
            root_hint = ""
            normalized: list[tuple[zipfile.ZipInfo, str]] = []
            if len(top_levels) == 1 and all(len(parts) >= 2 for _, parts in members):
                root_hint = next(iter(top_levels))
                for info, parts in members:
                    normalized.append((info, "/".join(parts[1:])))
            else:
                for info, parts in members:
                    normalized.append((info, "/".join(parts)))

            normalized_paths = [rel for _, rel in normalized]
            seen_paths: set[str] = set()
            for rel in normalized_paths:
                if rel in seen_paths:
                    raise ValueError(f"压缩包包含重复文件路径：{rel}")
                seen_paths.add(rel)
            for rel in normalized_paths:
                parts = rel.split("/")
                for idx in range(1, len(parts)):
                    parent = "/".join(parts[:idx])
                    if parent in seen_paths:
                        raise ValueError(f"压缩包路径同时被用作文件和目录：{parent}")

            file_map = {rel: info for info, rel in normalized}
            if "metadata.json" not in file_map:
                raise ValueError("缺少必需文件：metadata.json（请放在压缩包根目录或唯一顶层文件夹下）")
            if "plugin.py" not in file_map:
                raise ValueError("缺少必需文件：plugin.py")

            try:
                meta = json.loads(_read_zip_limited(zf, file_map["metadata.json"], 2 * 1024 * 1024).decode("utf-8"))
            except Exception as e:
                raise ValueError(f"metadata.json 解析失败：{e}")
            if not isinstance(meta, dict):
                raise ValueError("metadata.json 必须是 JSON 对象")

            plugin_id = str(meta.get("id") or root_hint or "").strip()
            if not re.match(r"^[a-z0-9][a-z0-9_-]{1,47}$", plugin_id):
                raise ValueError("metadata.json 的 id 不合法：需为 2-48 位小写字母、数字、- 或 _，且以字母或数字开头")
            if not str(meta.get("name") or "").strip():
                raise ValueError("metadata.json 缺少非空的 name 字段")
            if plugin_id in self._builtin_ids():
                raise ValueError(f"不能覆盖内置插件 {plugin_id}，请修改 metadata.json 中的 id")
            _validate_plugin_metadata(meta)

            if "_conf_schema.json" in file_map:
                try:
                    schema_obj = json.loads(
                        _read_zip_limited(zf, file_map["_conf_schema.json"], 2 * 1024 * 1024).decode("utf-8")
                    )
                    _validate_plugin_schema(schema_obj)
                except ValueError:
                    raise
                except Exception as e:
                    raise ValueError(f"_conf_schema.json 解析失败：{e}")

            try:
                plugin_src = _read_zip_limited(zf, file_map["plugin.py"], 5 * 1024 * 1024).decode("utf-8")
                compile(plugin_src, f"{plugin_id}/plugin.py", "exec")
            except SyntaxError as e:
                raise ValueError(f"plugin.py 语法错误（第 {e.lineno} 行）：{e.msg}")
            except UnicodeDecodeError:
                raise ValueError("plugin.py 必须为 UTF-8 编码")

            with self._lock:
                os.makedirs(self.user_plugins_dir, exist_ok=True)
                existing_lp = self._plugins.get(plugin_id)
                if existing_lp and existing_lp.builtin:
                    raise ValueError(f"不能覆盖内置插件 {plugin_id}，请修改 metadata.json 中的 id")

                default_target = os.path.join(self.user_plugins_dir, plugin_id)
                if existing_lp and _is_under_dir(existing_lp.path, self.user_plugins_dir):
                    target_dir = os.path.abspath(existing_lp.path)
                else:
                    target_dir = os.path.abspath(default_target)

                existed = (existing_lp is not None) or os.path.exists(target_dir)
                if existed and not overwrite:
                    raise FileExistsError(f"插件 {plugin_id} 已存在，请勾选「覆盖已安装的同名插件」后重新上传")

                if self.is_running(plugin_id):
                    raise RuntimeError(f"插件 {plugin_id} 正在运行中，请稍后再覆盖更新")

                staging_dir = os.path.join(self.user_plugins_dir, f".staging-{uuid.uuid4().hex[:8]}")
                backup_dir = os.path.join(self.user_plugins_dir, f".backup-{uuid.uuid4().hex[:8]}")
                os.makedirs(staging_dir, exist_ok=True)
                max_uncompressed = 50 * 1024 * 1024
                moved_backup = False
                moved_target = False
                try:
                    staging_abs = os.path.abspath(staging_dir)
                    actual_bytes = 0
                    for info, rel in normalized:
                        dst = os.path.abspath(os.path.join(staging_abs, rel))
                        if os.path.commonpath([staging_abs, dst]) != staging_abs or dst == staging_abs:
                            raise ValueError(f"非法解压目标：{rel}")
                        os.makedirs(os.path.dirname(dst), exist_ok=True)
                        try:
                            with zf.open(info, "r") as src_f, open(dst, "wb") as out_f:
                                while True:
                                    chunk = src_f.read(65536)
                                    if not chunk:
                                        break
                                    actual_bytes += len(chunk)
                                    if actual_bytes > max_uncompressed:
                                        raise ValueError("插件包解压后体积超过 50 MB 上限")
                                    out_f.write(chunk)
                        except _ZIP_READ_ERRORS as e:
                            raise ValueError(f"无法解压文件 {rel}：{e}")

                    try:
                        if existed and os.path.exists(target_dir):
                            os.replace(target_dir, backup_dir)
                            moved_backup = True
                        os.replace(staging_dir, target_dir)
                        moved_target = True

                        self._reload_single(os.path.basename(target_dir), target_dir, False, plugin_id)
                        lp = self._plugins.get(plugin_id)
                        if not lp or lp.load_error:
                            err_msg = lp.load_error if lp else "插件重载后未发现模块"
                            raise ValueError(f"插件加载校验失败：{err_msg}")

                        if moved_backup:
                            shutil.rmtree(backup_dir, ignore_errors=True)
                        return {
                            "plugin": self.serialize_plugin(lp, include_schema=True),
                            "replaced": existed,
                            "files": len(normalized),
                        }
                    except Exception:
                        if moved_target and os.path.exists(target_dir):
                            shutil.rmtree(target_dir, ignore_errors=True)
                        if moved_backup and os.path.exists(backup_dir):
                            os.replace(backup_dir, target_dir)
                        if moved_target or moved_backup:
                            try:
                                self._reload_single(os.path.basename(target_dir), target_dir, False, plugin_id)
                            except Exception:
                                pass
                        raise
                finally:
                    shutil.rmtree(staging_dir, ignore_errors=True)

    def uninstall_plugin(self, plugin_id: str) -> dict:
        with self._lock:
            lp = self._plugins.get(plugin_id)
            if not lp:
                raise KeyError(f"未找到插件：{plugin_id}")
            if lp.builtin:
                raise ValueError("内置插件不可卸载，可通过卡片开关停用")
            if self.is_running(plugin_id):
                raise RuntimeError("插件正在运行中，请等待执行完成后再卸载")
            user_root = os.path.abspath(self.user_plugins_dir)
            target = os.path.abspath(lp.path)
            if not _is_under_dir(target, user_root) or target == user_root:
                raise ValueError("非法插件路径，拒绝卸载")
            shutil.rmtree(target, ignore_errors=True)

            # Also clean up plugin config, state, and plugins_data directories
            cfg_path = os.path.abspath(self.store.plugin_config_path(plugin_id))
            cfg_root = os.path.abspath(os.path.join(self.store.data_dir, "configs"))
            if _is_under_dir(cfg_path, cfg_root) and os.path.isfile(cfg_path):
                try:
                    os.remove(cfg_path)
                except OSError:
                    pass

            for sub in ("state", "plugins_data"):
                sub_root = os.path.abspath(os.path.join(self.store.data_dir, sub))
                sub_target = os.path.abspath(os.path.join(sub_root, plugin_id))
                if _is_under_dir(sub_target, sub_root) and sub_target != sub_root and os.path.exists(sub_target):
                    shutil.rmtree(sub_target, ignore_errors=True)

            self._last_tick_key.pop(plugin_id, None)
            self._cron_alert_last.pop(plugin_id, None)
            self._run_locks.pop(plugin_id, None)
            self._evict_plugin_modules(target, plugin_id)
            self._plugins.pop(plugin_id, None)
            if target in sys.path:
                try:
                    sys.path.remove(target)
                except ValueError:
                    pass
            return {"id": plugin_id, "removed": True}

    @staticmethod
    def _coerce_value(val, spec: dict, key: str = ""):
        t = str(spec.get("type") or "string").lower()
        label = f"「{key}」" if key else ""
        if t == "bool":
            if isinstance(val, bool):
                return val
            if isinstance(val, int) and val in (0, 1):
                return bool(val)
            s = str(val).strip().lower()
            if s in ("1", "true", "yes", "on", "y"):
                return True
            if s in ("0", "false", "no", "off", "n"):
                return False
            raise ValueError(f"配置项{label}需要布尔值（true/false/on/off/1/0），收到：{val!r}")
        if t == "int" or (t == "select" and isinstance(spec.get("default"), int)):
            if isinstance(val, bool):
                raise ValueError(f"配置项{label}需要整数，收到布尔值：{val!r}")
            try:
                if isinstance(val, int):
                    n = val
                elif isinstance(val, float) and val.is_integer():
                    n = int(val)
                else:
                    n = int(str(val).strip())
            except Exception:
                raise ValueError(f"配置项{label}需要整数，收到：{val!r}")
            if "min" in spec and n < int(spec["min"]):
                raise ValueError(f"配置项{label}不能小于 {int(spec['min'])}，收到：{n}")
            if "max" in spec and n > int(spec["max"]):
                raise ValueError(f"配置项{label}不能大于 {int(spec['max'])}，收到：{n}")
            if t == "select":
                options = spec.get("options")
                if isinstance(options, list) and options:
                    opt_ints: list[int] = []
                    for opt in options:
                        try:
                            opt_ints.append(int(opt))
                        except (TypeError, ValueError):
                            pass
                    if opt_ints and n not in opt_ints:
                        raise ValueError(f"配置项{label}必须为以下选项之一：{options}")
            return n
        text_val = "" if val is None else str(val).strip()
        if t == "select":
            options = spec.get("options")
            if isinstance(options, list) and options and text_val not in [str(o) for o in options]:
                raise ValueError(f"配置项{label}必须为以下选项之一：{options}")
        return text_val

    def execute_plugin(
        self,
        plugin_id: str,
        action: str = "run",
        args: list[str] | None = None,
        dry: bool = False,
        trigger: str = "web",
    ) -> dict:
        if args is None:
            run_args: list[str] = []
        elif isinstance(args, str):
            run_args = [x for x in args.split() if x]
        elif isinstance(args, (list, tuple)):
            run_args = [str(x) for x in args]
        else:
            run_args = [str(args)]
        t0 = time.time()
        started_at = now_iso()
        with self._lock:
            lp = self._plugins.get(plugin_id)
            if not lp:
                return {"ok": False, "exit_code": 1, "summary": f"未找到插件：{plugin_id}", "output": f"未找到插件：{plugin_id}"}
            if lp.load_error or lp.module is None:
                return {"ok": False, "exit_code": 1, "summary": "插件加载失败", "output": lp.load_error}

            run_lock = self._get_run_lock(lp.id)
            if not run_lock.acquire(blocking=False):
                return {"ok": False, "exit_code": 1, "summary": "任务正在运行中", "output": f"{lp.metadata.get('name', lp.id)} 正在执行，请稍后再试。"}

            self._running_tasks[lp.id] = {
                "action": action,
                "trigger": trigger,
                "started_at": started_at,
                "started_ts": t0,
            }
        run_id = uuid.uuid4().hex[:10]
        safe_args = _redact_run_args(lp, action, run_args)
        run_recorded = False
        notified = [False]
        plugin_ntfy_cfg: dict = {}
        try:
            eff = self._effective_record(lp)
            ntfy_cfg = self.store.get_settings()["ntfy"]
            topic_info = self.resolve_plugin_topic(eff)
            plugin_ntfy_cfg = {**ntfy_cfg, "notify_topic": topic_info["effective_topic"]}

            def _notify(
                message: str,
                title: str = "",
                priority: int = 3,
                tags=None,
                click: str = "",
                actions=None,
                topic_override: str = "",
            ):
                notified[0] = True
                return push_card(
                    plugin_ntfy_cfg,
                    message=message,
                    title=title,
                    priority=priority,
                    tags=tags,
                    click=click,
                    actions=actions,
                    topic_override=topic_override,
                )

            def _maybe_send_cron_fallback(summary_text: str, detail_text: str) -> None:
                if trigger != "cron" or dry or notified[0]:
                    return
                if not plugin_ntfy_cfg.get("cron_fail_alert", True):
                    return
                now_ts = time.time()
                with self._lock:
                    last_ts = self._cron_alert_last.get(lp.id, 0.0)
                    if (now_ts - last_ts) < 1800.0:
                        return
                    self._cron_alert_last[lp.id] = now_ts
                try:
                    pname = lp.metadata.get("name", lp.id)
                    push_card(
                        plugin_ntfy_cfg,
                        message=f"插件：{pname} ({lp.id})\n动作：{action}\n摘要：{summary_text[:180]}\n\n{detail_text[:600]}",
                        title=f"[PROTOCOL HUB] 定时任务异常 · {pname}",
                        priority=4,
                        tags=["warning", "rotating_light"],
                    )
                except Exception:
                    pass

            ctx = {
                "plugin_id": lp.id,
                "config": dict(eff["config"]),
                "state_dir": self.store.plugin_state_dir(lp.id),
                "data_dir": self.store.plugin_data_dir(lp.id),
                "ntfy_cfg": plugin_ntfy_cfg,
                "effective_topic": topic_info["effective_topic"],
                "topic_mode": topic_info["topic_mode"],
                "notify": _notify,
                "trigger": trigger,
            }
            res = lp.module.execute(ctx, action=action, args=run_args, dry=dry)
            if not isinstance(res, dict):
                raise RuntimeError("插件 execute() 返回值必须为 dict")
            ok = bool(res.get("ok", True))
            output = str(res.get("output") or res.get("summary") or "")
            summary = str(res.get("summary") or (output.splitlines()[0] if output else "完成"))
            duration_ms = int((time.time() - t0) * 1000)

            record = {
                "id": run_id,
                "plugin_id": lp.id,
                "plugin_name": lp.metadata.get("name", lp.id),
                "action": action,
                "args": safe_args,
                "dry": dry,
                "trigger": trigger,
                "ok": ok,
                "started_at": started_at,
                "duration_ms": duration_ms,
                "summary": summary[:200],
                "output": output[:8000],
            }
            try:
                self.store.append_run(record)
                run_recorded = True
            except Exception as persist_err:
                print(f"[plugin] append_run failed for {lp.id}: {persist_err}", file=sys.stderr, flush=True)

            last_run_payload = {
                "id": run_id,
                "action": action,
                "trigger": trigger,
                "ok": ok,
                "at": started_at,
                "duration_ms": duration_ms,
                "summary": summary[:160],
            }

            def _set_last_run(raw_rec: dict) -> dict:
                cur = self._merge_effective_record(lp, raw_rec)
                cur["last_run"] = last_run_payload
                return cur

            try:
                self.store.update_plugin_record(lp.id, _set_last_run)
            except Exception as persist_err:
                print(f"[plugin] update_plugin_record failed for {lp.id}: {persist_err}", file=sys.stderr, flush=True)
            if not ok:
                try:
                    _maybe_send_cron_fallback(summary, output)
                except Exception:
                    pass
            return record
        except Exception as e:
            duration_ms = int((time.time() - t0) * 1000)
            tb = traceback.format_exc()
            record = {
                "id": run_id,
                "plugin_id": lp.id,
                "plugin_name": lp.metadata.get("name", lp.id),
                "action": action,
                "args": safe_args,
                "dry": dry,
                "trigger": trigger,
                "ok": False,
                "started_at": started_at,
                "duration_ms": duration_ms,
                "summary": f"异常：{str(e)[:120]}",
                "output": tb[-4000:],
            }
            if not run_recorded:
                try:
                    self.store.append_run(record)
                    run_recorded = True
                except Exception as persist_err:
                    print(f"[plugin] append_run (error record) failed for {lp.id}: {persist_err}", file=sys.stderr, flush=True)
            last_run_payload = {
                "id": run_id,
                "action": action,
                "trigger": trigger,
                "ok": False,
                "at": started_at,
                "duration_ms": duration_ms,
                "summary": record["summary"][:160],
            }

            def _set_err_last_run(raw_rec: dict) -> dict:
                cur = self._merge_effective_record(lp, raw_rec)
                cur["last_run"] = last_run_payload
                return cur

            try:
                self.store.update_plugin_record(lp.id, _set_err_last_run)
            except Exception as persist_err:
                print(f"[plugin] update_plugin_record (error) failed for {lp.id}: {persist_err}", file=sys.stderr, flush=True)
            if trigger == "cron" and not dry and not notified[0] and plugin_ntfy_cfg.get("cron_fail_alert", True):
                now_ts = time.time()
                send_it = False
                with self._lock:
                    if (now_ts - self._cron_alert_last.get(lp.id, 0.0)) >= 1800.0:
                        self._cron_alert_last[lp.id] = now_ts
                        send_it = True
                if send_it:
                    try:
                        pname = lp.metadata.get("name", lp.id)
                        push_card(
                            plugin_ntfy_cfg,
                            message=f"插件：{pname} ({lp.id})\n动作：{action}\n异常：{str(e)[:200]}",
                            title=f"[PROTOCOL HUB] 定时任务崩溃 · {pname}",
                            priority=4,
                            tags=["warning", "rotating_light"],
                        )
                    except Exception:
                        pass
            return record
        finally:
            with self._lock:
                self._running_tasks.pop(lp.id, None)
                try:
                    run_lock.release()
                except RuntimeError:
                    pass

    def health_check_all(self) -> dict:
        """Run `health` action concurrently across all enabled plugins declaring a health action."""
        from concurrent.futures import ThreadPoolExecutor

        with self._lock:
            plugins = list(self._plugins.values())
        targets: list[LoadedPlugin] = []
        skipped = 0
        for lp in plugins:
            eff = self._effective_record(lp)
            if not eff["enabled"] or lp.load_error or lp.module is None:
                skipped += 1
                continue
            actions = lp.metadata.get("actions") or []
            has_health = any(str(a.get("id") or "").lower() == "health" for a in actions)
            if not has_health:
                skipped += 1
                continue
            targets.append(lp)

        def _check_one(lp: LoadedPlugin) -> dict:
            rec = self.execute_plugin(lp.id, action="health", trigger="web")
            return {
                "plugin_id": lp.id,
                "plugin_name": lp.metadata.get("name", lp.id),
                "ok": bool(rec.get("ok")),
                "duration_ms": int(rec.get("duration_ms") or 0),
                "summary": str(rec.get("summary") or ""),
            }

        results: list[dict] = []
        if targets:
            with ThreadPoolExecutor(max_workers=min(4, len(targets))) as pool:
                results = list(pool.map(_check_one, targets))

        passed = sum(1 for r in results if r["ok"])
        failed = len(results) - passed
        return {
            "ok": failed == 0,
            "total": len(results),
            "passed": passed,
            "failed": failed,
            "skipped": skipped,
            "results": results,
        }

    # ---------- Built-in Cron Scheduler ----------

    def start_scheduler(self) -> None:
        if self._cron_thread and self._cron_thread.is_alive():
            return
        self._cron_stop.clear()
        self._cron_thread = threading.Thread(target=self._cron_loop, name="cron-scheduler", daemon=True)
        self._cron_thread.start()

    def stop_scheduler(self) -> None:
        self._cron_stop.set()

    def _cron_loop(self) -> None:
        while not self._cron_stop.is_set():
            now = datetime.datetime.now()
            minute_key = now.strftime("%Y-%m-%d %H:%M")
            with self._lock:
                plugins = list(self._plugins.values())
            for lp in plugins:
                if lp.load_error or lp.module is None:
                    continue
                eff = self._effective_record(lp)
                if not eff["enabled"] or not eff["cron_enabled"]:
                    continue
                with self._lock:
                    if self._last_tick_key.get(lp.id) == minute_key:
                        continue
                try:
                    sched = CronSchedule(eff["cron"])
                except Exception:
                    continue
                if sched.matches(now):
                    with self._lock:
                        if self._last_tick_key.get(lp.id) == minute_key:
                            continue
                        self._last_tick_key[lp.id] = minute_key
                    threading.Thread(
                        target=self.execute_plugin,
                        kwargs={"plugin_id": lp.id, "action": "run", "trigger": "cron"},
                        daemon=True,
                    ).start()
            # Sleep until next 10s boundary
            self._cron_stop.wait(timeout=10)
