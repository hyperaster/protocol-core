# -*- coding: utf-8 -*-
"""5-field Cron expression parser and next-run calculator (pure stdlib)."""
from __future__ import annotations

import datetime


def _parse_field(expr: str, lo: int, hi: int) -> set[int]:
    expr = expr.strip()
    if not expr:
        raise ValueError("empty cron field")
    out: set[int] = set()
    for part in expr.split(","):
        part = part.strip()
        if not part:
            raise ValueError(f"empty list item in cron field: {expr!r}")
        step = 1
        if "/" in part:
            base, step_s = part.split("/", 1)
            try:
                step = int(step_s)
            except ValueError:
                raise ValueError(f"invalid step: {part}")
            if step <= 0:
                raise ValueError(f"invalid step: {part}")
        else:
            base = part
        if base == "*":
            start, end = lo, hi
        elif "-" in base:
            a, b = base.split("-", 1)
            start, end = int(a), int(b)
        else:
            start = end = int(base)
            if "/" in part:
                end = hi
        if start < lo or end > hi or start > end:
            raise ValueError(f"range out of bounds [{lo}..{hi}]: {part}")
        out.update(range(start, end + 1, step))
    if not out:
        raise ValueError(f"empty field result: {expr}")
    return out


def _is_wildcard_field(expr: str) -> bool:
    """True when the field includes a full-range wildcard (e.g. *, */1, */01)."""
    for part in expr.split(","):
        base, sep, step_s = part.strip().partition("/")
        if base != "*":
            continue
        if not sep:
            return True
        try:
            if int(step_s) == 1:
                return True
        except ValueError:
            pass
    return False


class CronSchedule:
    """Standard 5-field cron: minute hour dom month dow (0 or 7 = Sunday)."""

    def __init__(self, expr: str):
        self.expr = " ".join(str(expr or "").strip().split())
        parts = self.expr.split(" ")
        if len(parts) != 5:
            raise ValueError("Cron 表达式必须为 5 段（分 时 日 月 周）")
        self.minutes = _parse_field(parts[0], 0, 59)
        self.hours = _parse_field(parts[1], 0, 23)
        self.doms = _parse_field(parts[2], 1, 31)
        # Wildcard status is syntactic; expanded ranges like 1-31 or 0-6 remain restricted fields per standard cron OR semantics.
        self.dom_star = _is_wildcard_field(parts[2])
        self.months = _parse_field(parts[3], 1, 12)
        raw_dows = _parse_field(parts[4], 0, 7)
        self.dows = {0 if d == 7 else d for d in raw_dows}
        self.dow_star = _is_wildcard_field(parts[4])

    def matches(self, dt: datetime.datetime) -> bool:
        if dt.month not in self.months:
            return False
        if dt.hour not in self.hours or dt.minute not in self.minutes:
            return False
        # Python weekday(): Monday=0..Sunday=6 -> cron dow: Sunday=0, Monday=1..Saturday=6
        cron_dow = (dt.weekday() + 1) % 7
        dom_ok = dt.day in self.doms
        dow_ok = cron_dow in self.dows
        if self.dom_star and self.dow_star:
            return True
        if self.dom_star:
            return dow_ok
        if self.dow_star:
            return dom_ok
        return dom_ok or dow_ok

    def next_after(self, ref: datetime.datetime | None = None, max_days: int = 3660) -> datetime.datetime | None:
        base = (ref or datetime.datetime.now()).replace(second=0, microsecond=0) + datetime.timedelta(minutes=1)
        limit = base + datetime.timedelta(days=max_days)
        cur = base
        while cur <= limit:
            if cur.month not in self.months:
                ny = cur.year + (1 if cur.month == 12 else 0)
                nm = 1 if cur.month == 12 else cur.month + 1
                cur = cur.replace(year=ny, month=nm, day=1, hour=0, minute=0)
                continue
            cron_dow = (cur.weekday() + 1) % 7
            day_ok = (
                True if (self.dom_star and self.dow_star)
                else (cron_dow in self.dows if self.dom_star
                      else (cur.day in self.doms if self.dow_star
                            else (cur.day in self.doms or cron_dow in self.dows)))
            )
            if not day_ok:
                cur = (cur + datetime.timedelta(days=1)).replace(hour=0, minute=0)
                continue
            if cur.hour not in self.hours:
                cur = (cur + datetime.timedelta(hours=1)).replace(minute=0)
                continue
            if cur.minute in self.minutes:
                return cur
            cur += datetime.timedelta(minutes=1)
        return None


def validate_cron(expr: str) -> tuple[bool, str]:
    try:
        c = CronSchedule(expr)
        nxt = c.next_after()
        if nxt is None:
            return False, "该 Cron 表达式无任何可匹配日期"
        return True, nxt.strftime("%Y-%m-%d %H:%M")
    except Exception as e:
        return False, str(e)


def next_runs(expr: str, count: int = 4) -> tuple[bool, list[str], str]:
    """Validate Cron expression and compute the next `count` trigger timestamps."""
    try:
        c = CronSchedule(expr)
        out: list[str] = []
        ref = datetime.datetime.now()
        for _ in range(max(1, min(count, 10))):
            nxt = c.next_after(ref)
            if nxt is None:
                break
            out.append(nxt.strftime("%Y-%m-%d %H:%M"))
            ref = nxt
        if not out:
            return False, [], "该 Cron 表达式无任何可匹配日期"
        return True, out, ""
    except Exception as e:
        return False, [], str(e)
