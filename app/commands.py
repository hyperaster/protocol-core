# -*- coding: utf-8 -*-
"""Unified English slash-command router for both ntfy and Web Console."""
from __future__ import annotations

import re
import shlex

from app.plugin_manager import LoadedPlugin, PluginManager, _redact_run_args

_SENSITIVE_KEY_RE = re.compile(r"(password|passwd|secret|token|cookie|api_key|apikey)", re.I)


class CommandRouter:
    def __init__(self, pm: PluginManager):
        self.pm = pm

    def redact_command(self, raw_text: str) -> str:
        """Redact sensitive /set <plugin> <password_field> <value> arguments before storing telemetry."""
        text = str(raw_text or "").strip()
        parts = text.split(None, 3)
        if len(parts) < 4 or parts[0].lstrip("/").lower() != "set":
            tokens = text.split(None, 2)
            if len(tokens) >= 2:
                lp = self.pm.resolve_plugin_by_prefix(tokens[0].lstrip("/"))
                if lp and _redact_run_args(lp, tokens[1], ["x"]) == ["******"]:
                    return f"{tokens[0]} {tokens[1]} ******"
            return text
        cmd_tok, target_s, raw_key, _ = parts
        lp = self.pm.resolve_plugin_by_prefix(target_s)
        is_sensitive = False
        if lp and lp.schema:
            key_map = {k.lower(): k for k in lp.schema.keys()}
            matched_key = key_map.get(raw_key.lower())
            if matched_key:
                is_sensitive = str((lp.schema.get(matched_key) or {}).get("type") or "").lower() == "password"
            else:
                is_sensitive = bool(_SENSITIVE_KEY_RE.search(raw_key))
        else:
            is_sensitive = bool(_SENSITIVE_KEY_RE.search(raw_key))
        if is_sensitive:
            return f"{cmd_tok} {target_s} {raw_key} ******"
        return text

    def _installed_query_lines(self) -> list[str]:
        plugins = self.pm.list_plugins()
        if not plugins:
            return ["当前尚未装载任何脚本插件。"]
        lines = ["当前已装载脚本："]
        for p in plugins:
            key = str(p.get("command_prefix") or p["id"]).lstrip("/")
            lines.append(f"  · {p['name']}  ->  /help {key}")
        return lines

    def build_help_text(self, target: str = "") -> tuple[str, bool]:
        """Return (help_reply, ok). Without target: usage guide; with target: single plugin's commands."""
        q = str(target or "").strip()
        if q:
            lp = self.pm.resolve_plugin_by_prefix(q)
            if not lp:
                lines = [
                    "【指令查询失败】",
                    f"未检索到与「{q}」匹配的已装载脚本。",
                    "",
                    *self._installed_query_lines(),
                ]
                return "\n".join(lines), False
            return self.build_plugin_help(lp), True

        lines = [
            "【指令查询指南】",
            "查询格式：/help <脚本名称或指令前缀>",
            "使用方法：在 /help 后附加目标脚本的指令前缀或中文名称，即可检索该脚本支持的全部子指令。",
            "演练参数：任意脚本指令末尾附加 --dry 可进入演练模式，仅输出结果且不触发推送或写入状态。",
            "",
            *self._installed_query_lines(),
        ]
        return "\n".join(lines), True

    def build_plugin_help(self, lp: LoadedPlugin) -> str:
        meta = lp.metadata or {}
        name = str(meta.get("name") or lp.id)
        prefix = str(meta.get("command_prefix") or f"/{lp.id}")
        desc = str(meta.get("description") or "").strip()
        lines = [
            f"【{name} · 指令清单】",
            f"标识：{lp.id}  |  指令前缀：{prefix}",
        ]
        if desc:
            lines.append(f"简介：{desc}")
        lines.append("")
        actions = meta.get("actions") if isinstance(meta.get("actions"), list) else []
        valid_actions = [
            act for act in actions
            if isinstance(act, dict) and isinstance(act.get("id"), str) and act.get("id").strip()
        ]
        if valid_actions:
            lines.append("可用子指令：")
            for act in valid_actions:
                cmd_s = f"{prefix} {act['id'].strip()}"
                if act.get("arg_hint"):
                    cmd_s += f" {act['arg_hint']}"
                act_desc = str(act.get("description") or act.get("label") or "").strip()
                lines.append(f"  {cmd_s:<26} {act_desc}")
        else:
            lines.append("该脚本暂未声明子指令。")
        lines.append("")
        lines.append("通用参数：末尾附加 --dry 可执行演练模式。")
        return "\n".join(lines)

    def handle(self, raw_text: str, trigger: str = "console") -> tuple[str, str, bool]:
        """Execute a slash command; returns (title, reply_text, ok)."""
        text = str(raw_text or "").strip()
        if not text:
            reply, ok = self.build_help_text()
            return "指令查询指南", reply, ok

        # Parse /set BEFORE global shlex.split and --dry/-n stripping to preserve raw quotes/backslashes/-n
        first_tok = text.split(None, 1)[0].lstrip("/").lower()
        if first_tok == "set":
            parts = text.split(None, 3)
            if len(parts) < 4:
                return "参数缺失", "【参数缺失】\n指令格式：/set <脚本标识> <配置键> <配置值>", False
            _, target_s, raw_key, raw_val = parts
            lp = self.pm.resolve_plugin_by_prefix(target_s)
            if not lp:
                return "未找到脚本", f"【操作失败】\n未检索到对应脚本：{target_s}。", False
            key = raw_key
            if lp.schema:
                key_map = {k.lower(): k for k in lp.schema.keys()}
                matched_key = key_map.get(key.lower())
                if not matched_key:
                    valid_keys = "、".join(list(lp.schema.keys())[:12])
                    return "配置键不存在", f"【配置修改失败】\n脚本 {lp.id} 未定义配置项「{key}」。\n可用配置键：{valid_keys}", False
                key = matched_key
            try:
                updated = self.pm.update_plugin(lp.id, {"config": {key: raw_val}})
                saved_val = (updated.get("config") or {}).get(key)
                is_pw = str((lp.schema.get(key) or {}).get("type") or "").lower() == "password"
                shown = "******（已加密更新）" if is_pw else str(saved_val)
                return (
                    "配置已保存",
                    f"【配置修改成功】\n目标脚本：{lp.metadata.get('name', lp.id)}\n配置项：{key} = {shown}",
                    True,
                )
            except Exception as e:
                return "配置修改失败", f"【配置修改失败】\n{e}", False

        try:
            tokens = shlex.split(text)
        except ValueError:
            tokens = text.split()

        dry = False
        clean_tokens = []
        for t in tokens:
            if t.lower() in ("--dry", "-n"):
                dry = True
            else:
                clean_tokens.append(t)
        if not clean_tokens:
            reply, ok = self.build_help_text()
            return "指令查询指南", reply, ok

        head = clean_tokens[0].lstrip("/").lower()
        rest = clean_tokens[1:]

        if head in ("help", "h"):
            target = " ".join(rest).strip()
            reply, ok = self.build_help_text(target)
            title = f"指令清单 · {target}" if target else "指令查询指南"
            return title, reply, ok

        if head == "status":
            plugins = self.pm.list_plugins()
            if not plugins:
                return "插件运行总览", "【插件运行总览】\n当前尚未装载任何脚本插件。", True
            enabled_n = sum(1 for p in plugins if p["enabled"] and not p["load_error"])
            running_n = sum(1 for p in plugins if p["running"])
            lines = [
                "【插件运行总览】",
                f"已装载：{len(plugins)} 个  |  已启用：{enabled_n} 个  |  运行中：{running_n} 个",
            ]
            for idx, p in enumerate(plugins, 1):
                if p["load_error"]:
                    state = "加载异常"
                elif p["running"]:
                    state = "执行中"
                elif p["enabled"]:
                    state = "已启用"
                else:
                    state = "已停用"
                lr = p.get("last_run") or {}
                if lr:
                    res_lbl = "成功" if lr.get("ok") else "异常"
                    summary = str(lr.get("summary") or "").strip()[:72]
                    last_s = f"{lr.get('at', '-')} [{res_lbl}] {summary}".strip()
                else:
                    last_s = "尚未执行"
                mode_lbl = {"unified": "统合", "custom": "独立", "default": "默认"}.get(p.get("topic_mode"), "默认")
                lines.append("")
                lines.append(f"{idx}. {p['name']}（{p['id']}）")
                lines.append(f"   状态：{state}  |  话题：{p.get('effective_topic') or '未配置'}（{mode_lbl}）")
                lines.append(f"   排程：{p['cron']}  |  下次执行：{p['next_run'] or '未排程'}")
                lines.append(f"   最近：{last_s}")
            return "插件运行总览", "\n".join(lines), True

        if head == "topic":
            ntfy = self.pm.store.get_settings()["ntfy"]
            if not rest:
                unified = bool(ntfy.get("unified_notify", False))
                gtopic = ntfy.get("notify_topic") or "未配置"
                plugins = self.pm.list_plugins()
                lines = [
                    "【推送话题路由总览】",
                    f"分发模式：{'全局统合推送' if unified else '独立与分组分流'}",
                    f"默认话题：{gtopic}",
                ]
                if plugins:
                    lines.append("")
                    for idx, p in enumerate(plugins, 1):
                        mode_lbl = {"unified": "统合接管", "custom": "独立话题", "default": "跟随默认"}.get(
                            p.get("topic_mode"), "跟随默认"
                        )
                        extra = f"（已配置独立话题：{p['notify_topic']}）" if (unified and p.get("notify_topic")) else ""
                        lines.append(f"{idx}. {p['name']}（{p['id']}） -> {p.get('effective_topic') or '未配置'} [{mode_lbl}]{extra}")
                else:
                    lines.append("")
                    lines.append("当前尚未装载任何脚本插件。")
                return "推送话题路由", "\n".join(lines), True

            sub = rest[0].lower()
            if sub == "unified":
                if len(rest) < 2:
                    return (
                        "指令参数错误",
                        "【参数缺失】\n可用格式：/topic unified on|off",
                        False,
                    )
                arg = rest[1].strip().lower()
                if arg in ("1", "true", "on", "yes"):
                    val = True
                elif arg in ("0", "false", "off", "no"):
                    val = False
                else:
                    return (
                        "指令参数错误",
                        f"【参数无效】\n无法识别开关参数「{rest[1]}」，请使用 on|off（或 true|false|1|0|yes|no）。",
                        False,
                    )
                self.pm.store.save_settings({"ntfy": {"unified_notify": val}})
                gtopic = ntfy.get("notify_topic") or "未配置"
                msg = (
                    f"【推送模式已更新】\n当前模式：全局统合推送\n所有插件通知将统一发送至默认话题：{gtopic}。"
                    if val
                    else "【推送模式已更新】\n当前模式：独立与分组分流\n各插件将恢复按独立配置或默认话题分发通知。"
                )
                return "话题模式已更新", msg, True

            if len(rest) >= 2:
                lp = self.pm.resolve_plugin_by_prefix(rest[0])
                if not lp:
                    return "未找到脚本", f"【操作失败】\n未检索到对应脚本：{rest[0]}。", False
                target = rest[1].strip()
                pname = lp.metadata.get("name", lp.id)
                try:
                    if target.lower() in ("off", "default", "none", "0"):
                        updated = self.pm.update_plugin(lp.id, {"notify_topic_enabled": False})
                        return (
                            "独立话题已关闭",
                            f"【推送话题已更新】\n目标脚本：{pname}\n独立话题已关闭，当前生效话题：{updated['effective_topic'] or '未配置'}。",
                            True,
                        )
                    updated = self.pm.update_plugin(lp.id, {"notify_topic_enabled": True, "notify_topic": target})
                    note = "\n说明：当前处于全局统合模式，关闭统合后该独立话题即刻生效。" if updated.get("unified_notify") else ""
                    return (
                        "独立话题已更新",
                        f"【推送话题已更新】\n目标脚本：{pname}\n独立话题：{target}\n当前生效：{updated['effective_topic'] or '未配置'}{note}",
                        True,
                    )
                except Exception as e:
                    return "话题设置失败", f"【操作失败】\n{e}", False

            return (
                "指令参数错误",
                "【参数格式有误】\n可用格式：\n  /topic\n  /topic unified on|off\n  /topic <脚本标识> <话题名称|off>",
                False,
            )

        if head == "reload":
            try:
                pls = self.pm.reload_all()
            except RuntimeError as e:
                return "暂不可重载", f"【重载被拒绝】\n{e}", False
            names = "、".join(f"{p['name']}（{p['id']}）" for p in pls) if pls else "无"
            return "插件目录已重载", f"【插件目录重载完成】\n当前共装载 {len(pls)} 个脚本插件：{names}。", True

        if head in ("enable", "disable"):
            if not rest:
                return "参数缺失", f"【参数缺失】\n指令格式：/{head} <脚本标识>", False
            lp = self.pm.resolve_plugin_by_prefix(rest[0])
            if not lp:
                return "未找到脚本", f"【操作失败】\n未检索到对应脚本：{rest[0]}。", False
            self.pm.update_plugin(lp.id, {"enabled": head == "enable"})
            state_txt = "启用" if head == "enable" else "停用"
            return "脚本状态已更新", f"【脚本状态已更新】\n目标脚本：{lp.metadata.get('name', lp.id)}\n当前状态：已{state_txt}。", True

        lp = self.pm.resolve_plugin_by_prefix(head)
        if lp:
            action = rest[0].lstrip("/").lower() if rest else "run"
            if action in ("help", "h"):
                return f"指令清单 · {lp.metadata.get('name', lp.id)}", self.build_plugin_help(lp), True
            rec = self.pm.execute_plugin(lp.id, action=action, args=rest[1:], dry=dry, trigger=trigger)
            return f"{lp.metadata.get('name', lp.id)} · {action}", rec["output"], rec["ok"]

        guide, _ = self.build_help_text()
        return "未知指令", f"【指令无法识别】\n未匹配到指令：/{head}\n\n{guide}", False
