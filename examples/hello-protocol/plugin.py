# -*- coding: utf-8 -*-
"""Minimal custom plugin template for Protocol Hub."""
from __future__ import annotations

import datetime


def execute(ctx: dict, action: str = "run", args: list[str] | None = None, dry: bool = False) -> dict:
    cfg = ctx["config"]
    args = args or []

    if action == "echo":
        text = " ".join(args).strip() or "（未提供参数）"
        return {
            "ok": True,
            "summary": f"回显：{text[:60]}",
            "output": f"ECHO => {text}",
        }

    now = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    msg = f"{cfg.get('GREETING', 'Hello')}\n触发方式：{ctx['trigger']}\n执行时间：{now}"

    if cfg.get("PUSH_NTFY") and not dry:
        ok, detail = ctx["notify"](
            message=msg,
            title="示例协议终端",
            priority=int(cfg.get("PRIORITY") or 3),
            tags=["satellite"],
        )
        return {
            "ok": ok,
            "summary": "已推送测试卡片" if ok else f"推送失败：{detail}",
            "output": f"{msg}\n\nntfy => {detail}",
        }

    return {
        "ok": True,
        "summary": "演练完成（未推送）" if dry else "执行完成",
        "output": msg,
    }
