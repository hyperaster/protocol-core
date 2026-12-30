#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Protocol Hub entrypoint: WebUI + Cron Scheduler + ntfy Command Listener."""
from __future__ import annotations

import os
import signal
import sys
import threading

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from app.commands import CommandRouter
from app.ntfy_client import NtfyCommandListener
from app.plugin_manager import PluginManager
from app.server import create_server
from app.store import DataStore


def main() -> int:
    host = os.environ.get("HUB_HOST", "0.0.0.0")
    port = int(os.environ.get("HUB_PORT", "8090"))
    data_dir = os.environ.get("HUB_DATA_DIR", "/data")
    builtin_dir = os.path.join(ROOT, "builtin_plugins")
    web_dir = os.path.join(ROOT, "web")

    store = DataStore(data_dir)
    pm = PluginManager(store, builtin_dir)
    router = CommandRouter(pm)
    listener = NtfyCommandListener(store, router.handle)

    pm.start_scheduler()
    listener.start()

    httpd = create_server(host, port, web_dir, store, pm, router, listener)

    shutting_down = threading.Event()

    def _shutdown(_signum, _frame):
        if shutting_down.is_set():
            return
        shutting_down.set()
        threading.Thread(target=httpd.shutdown, name="hub-shutdown", daemon=True).start()

    signal.signal(signal.SIGTERM, _shutdown)
    signal.signal(signal.SIGINT, _shutdown)

    print(f"Protocol Hub listening on http://{host}:{port} (data={data_dir}, plugins={len(pm.list_plugins())})", flush=True)
    try:
        httpd.serve_forever(poll_interval=0.5)
    except KeyboardInterrupt:
        pass
    finally:
        pm.stop_scheduler()
        listener.stop()
        httpd.server_close()
        print("Protocol Hub stopped cleanly.", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
