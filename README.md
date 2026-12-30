```text
SYS.MODULE // PROTOCOL-CORE
CLASS      :: AUTOMATION PLUGIN ORCHESTRATOR & BIDIRECTIONAL NTFY HUB
RUNTIME    :: PYTHON 3.12 STDLIB // ZERO EXTERNAL PIP DEPENDENCIES
```

# PROTOCOL-CORE

[![IMAGE](https://img.shields.io/badge/DOCKER_HUB-protocol--core-F3C704?style=flat-square&labelColor=191919)](https://hub.docker.com/r/hyperastra/protocol-core)
[![ARCH](https://img.shields.io/badge/PLATFORM-amd64_%7C_arm64-191919?style=flat-square&labelColor=35373C)](https://github.com/hyperaster/protocol-core/actions)
[![PLUGIN](https://img.shields.io/badge/PLUGIN_SPEC-*-protocol-00FFA2?style=flat-square&labelColor=191919)](#03--plugin-sdk)

> 自托管自动化协议插件调度台、Schema 驱动可视化配置终端与 `ntfy` 双向指令中枢。单容器常驻内存 < 20 MB，支持 WebUI 拖拽上传 `.zip` 插件包热装载。

---

## 01 // OVERVIEW

- **Endfield × PRTS WebUI**：PC 全宽自适应网格 + 手机底栏与抽屉弹窗，默认跟随系统深浅主题与动态图标（炭灰深色 / 混凝土浅灰），内置渲染异常兜底与局域网 HTTP 兼容一键复制。
- **Schema 驱动配置**：读取 `_conf_schema.json` 自动分组渲染表单，支持「可视化表单 / JSON 代码」双模式、Cron 快捷预设与未来 4 次触发时间实时预览、未保存退出防丢保护。
- **隔离热插拔与安全调度**：WebUI 拖拽上传 `.zip` 插件包单插件隔离重载（不影响其他运行中的任务），支持一键「全部体检」、运行中插件实时动作与耗时显示、定时任务异常框架兜底推送告警。
- **运行记录与指令终端**：支持按插件 / 状态 / 触发源 / 关键词多维检索与分页加载、日志详情复制与一键重跑；终端支持已装插件快捷指令、斜杠命令补全与敏感参数脱敏历史。
- **`ntfy` 双向链路与话题分流**：根路径 JSON 推送结构化卡片；支持一键「全局统合推送」或按插件开启独立/分组推送话题；实时监听指令话题并支持手动触发重连，手机发 `/help`、`/status`、`/topic`、`/set` 等斜杠指令秒级执行。
- **纯框架容器架构**：官方 Docker 镜像仅包含调度与终端框架，不含任何内置业务插件；所有插件均由用户通过 WebUI 上传或挂载至 `/data/plugins` 热装载。
- **多账号权限管理**：内置 `scrypt` 密码哈希与 `HttpOnly` Cookie 会话，支持首次部署初始化管理员向导、多账号增删改密及外网安全访问。

---

## 02 // DEPLOYMENT

```yaml
services:
  protocol-hub:
    image: hyperastra/protocol-core:latest
    container_name: protocol-hub
    network_mode: bridge
    restart: unless-stopped
    ports:
      - "11010:8090"
    environment:
      - TZ=Asia/Shanghai
    volumes:
      - ./data:/data
```

启动后访问 `http://<host>:11010`，首次打开按引导创建管理员账号；在 **01 // 插件管理** 上传 `.zip` 插件包，并在 **04 // 系统设置** 配置推送话题与指令话题即可启用手机端远程操控。

---

## 03 // PLUGIN SDK

所有扩展脚本插件统一采用 **`<name>-protocol`** 命名规范，仓库内置最小模板：[examples/hello-protocol](./examples/hello-protocol)。

### 3.1 目录与打包格式

```text
<name>-protocol/
├── metadata.json        # [必需] 插件元信息、指令前缀与快捷动作
├── plugin.py            # [必需] 入口脚本，实现 execute(ctx, action, args, dry)
├── _conf_schema.json    # [可选] WebUI 可视化分组表单定义
└── helpers.py           # [可选] 辅助模块或资源，可在 plugin.py 直接 import
```

上传接口自动兼容**压缩单层插件文件夹**与**根目录直接压缩**两种 `.zip` 结构（自动过滤 `__MACOSX/` 与 `.DS_Store`）：

```bash
# Linux / macOS
zip -r hello-protocol.zip hello-protocol -x "*/__pycache__/*" "*.pyc" "*/.DS_Store"
```

```powershell
# Windows PowerShell（或直接右键文件夹 -> 压缩为 ZIP 文件）
Compress-Archive -Path .\hello-protocol -DestinationPath .\hello-protocol.zip -Force
```

### 3.2 `metadata.json`

```json
{
  "id": "hello-protocol",
  "name": "示例协议终端",
  "version": "1.0.0",
  "author": "Operator",
  "description": "演示自定义插件结构、表单配置与 ntfy 卡片推送。",
  "command_prefix": "/hello",
  "command_aliases": ["hi"],
  "default_cron": "0 9 * * *",
  "enabled_by_default": true,
  "actions": [
    {"id": "run", "label": "立即执行", "description": "默认定时动作", "primary": true},
    {"id": "echo", "label": "回显文本", "description": "带参数动作", "arg_hint": "<文本>"}
  ]
}
```

- `id`：2–48 位小写字母、数字、`-` 或 `_`，以字母或数字开头。
- `actions`：渲染在 WebUI「快捷操作」面板；带 `arg_hint` 时点击自动弹出参数输入框。

### 3.3 `_conf_schema.json`（可选）

按 `group` 分组渲染表单，支持 `string`、`password`、`int`（`min`/`max`）、`bool`、`select`（`options`/`labels`）：

```json
{
  "GREETING": {"description": "问候语前缀", "type": "string", "group": "基础参数", "default": "终端已在线"},
  "PUSH_NTFY": {"description": "执行后推卡", "type": "bool", "group": "通知策略", "default": false},
  "PRIORITY": {"description": "优先级", "type": "select", "group": "通知策略", "default": 3, "options": [1,2,3,4,5], "labels": ["1 最低","2 较低","3 默认","4 较高","5 紧急"]}
}
```

### 3.4 `plugin.py`

```python
def execute(ctx: dict, action: str = "run", args: list[str] | None = None, dry: bool = False) -> dict:
    cfg = ctx["config"]
    if action == "echo":
        text = " ".join(args or []) or "（空）"
        return {"ok": True, "summary": f"回显：{text[:60]}", "output": f"ECHO => {text}"}
    msg = f"{cfg.get('GREETING', 'Hello')} | trigger={ctx['trigger']}"
    if cfg.get("PUSH_NTFY") and not dry:
        ok, detail = ctx["notify"](message=msg, title="示例协议终端", priority=int(cfg.get("PRIORITY") or 3))
        return {"ok": ok, "summary": detail[:80], "output": f"{msg}\n{detail}"}
    return {"ok": True, "summary": "执行完成", "output": msg}
```

| `ctx` 字段 | 说明 |
| :--- | :--- |
| `plugin_id` / `config` | 当前插件 ID / 合并 Schema 默认值后的实时配置 |
| `state_dir` / `data_dir` | 持久化状态目录（`/data/state/<id>`）与数据目录（`/data/plugins_data/<id>`） |
| `ntfy_cfg` / `notify(...)` | `ntfy` 连接配置与推卡函数 `notify(message, title="", priority=3, tags=None, click="", actions=None)` |
| `trigger` | 触发来源：`web` / `cron` / `ntfy` |

### 3.5 安装方式与限制

1. **WebUI 上传（推荐）**：插件管理页点击 **「+ 上传插件包 (.zip)」** 拖入即热装载。
2. **API 上传**：`curl -X POST "http://<host>:11010/api/plugins/upload?overwrite=1" -H "Content-Type: application/zip" --data-binary @hello-protocol.zip`
3. **目录重载**：放进宿主机 `./data/plugins/<id>/` 后在 WebUI 点击 **「↻ 重载插件目录」**。

> **限制**：基于纯 `python:3.12-slim`（无额外 pip 包），单包上限 `20 MB`（解压 `50 MB` / `500` 文件），禁止符号链接与路径穿越。
