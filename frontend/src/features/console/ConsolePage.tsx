import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { protocolApi } from '../../api/client';
import type { ListenerStatus, PluginInfo } from '../../api/types';
import { Button, HeroBanner, KpiCard, Panel, useToast, type KpiTone } from '../../components/endfield';
import { copyToClipboard } from '../../utils/clipboard';

interface ConsoleEntry {
  id: number;
  kind: 'user' | 'bot' | 'err';
  text: string;
}

interface ConsolePageProps {
  active: boolean;
  canExecute: boolean;
  plugins: PluginInfo[];
  listener: ListenerStatus | null;
  onCommandDone: () => void;
}

interface GlobalCommandItem {
  cmd: string;
  desc: string;
  fillOnly?: boolean;
}

const GLOBAL_COMMANDS: GlobalCommandItem[] = [
  { cmd: '/status', desc: '查看各脚本运行状态与排程。' },
  { cmd: '/topic', desc: '查看推送话题路由与分发模式。' },
  { cmd: '/reload', desc: '热重载脚本插件目录。' },
  { cmd: '/help', desc: '查看单脚本指令查询指南。' },
  { cmd: '/enable ', desc: '启用指定脚本插件。', fillOnly: true },
  { cmd: '/disable ', desc: '停用指定脚本插件。', fillOnly: true },
  { cmd: '/set ', desc: '在线修改指定脚本配置项。', fillOnly: true },
  { cmd: '/topic unified ', desc: '切换全局统合推送开关。', fillOnly: true },
];

const MAX_ENTRIES = 200;
const MAX_HISTORY = 50;
const HISTORY_STORAGE_KEY = 'phub_console_history_v1';
const SENSITIVE_ARG_RE = /(authorization|authcode|token|password|passwd|secret|cookie|api[_-]?key)/i;
const SENSITIVE_ACTIONS = new Set(['auth', 'login', 'authorize', 'token', 'password']);

function loadSavedHistory(): string[] {
  try {
    const raw = localStorage.getItem(HISTORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string').slice(-MAX_HISTORY) : [];
  } catch {
    return [];
  }
}

function saveHistory(list: string[]): void {
  try {
    localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(list.slice(-MAX_HISTORY)));
  } catch {}
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === 'AbortError') ||
    (error instanceof Error && error.name === 'AbortError')
  );
}

/** Client-side immediate redaction so secrets never render even if the command request fails. */
function clientRedactCommand(raw: string, plugins: PluginInfo[]): string {
  const text = raw.trim();
  const resolvePlugin = (token: string) => {
    const prefix = token.replace(/^\/+/, '').toLowerCase();
    return plugins.find(p => {
      const pPrefix = (p.command_prefix || '').replace(/^\/+/, '').toLowerCase();
      const aliases = (p.command_aliases || []).map(a => a.replace(/^\/+/, '').toLowerCase());
      return pPrefix === prefix || p.id.toLowerCase() === prefix || aliases.includes(prefix);
    });
  };
  const m = text.match(/^(\/?set)\s+(\S+)\s+(\S+)\s+(.+)$/i);
  if (m) {
    const [, cmdTok, target, key] = m;
    const plugin = resolvePlugin(target);
    const matchedKey = plugin?.schema
      ? Object.keys(plugin.schema).find(k => k.toLowerCase() === key.toLowerCase())
      : undefined;
    const keySpec = matchedKey ? plugin?.schema?.[matchedKey] : undefined;
    const sensitive =
      SENSITIVE_ARG_RE.test(key) || String(keySpec?.type || '').toLowerCase() === 'password';
    if (sensitive) return `${cmdTok} ${target} ${key} ******`;
    return text;
  }

  const actionMatch = text.match(/^(\S+)\s+(\S+)(?:\s+([\s\S]+))?$/);
  if (!actionMatch) return text;
  const [, rawCmd, rawAction, tail = ''] = actionMatch;
  const action = rawAction.replace(/^\/+/, '').toLowerCase();
  const plugin = resolvePlugin(rawCmd);
  const actionSpec = plugin?.actions?.find(a => a.id.toLowerCase() === action);
  const metaText = `${actionSpec?.arg_hint || ''} ${actionSpec?.label || ''} ${actionSpec?.description || ''}`;
  const sensitive =
    SENSITIVE_ACTIONS.has(action) ||
    SENSITIVE_ARG_RE.test(action) ||
    actionSpec?.sensitive === true ||
    SENSITIVE_ARG_RE.test(metaText);
  if (!sensitive || !tail.trim()) return text;
  return `${rawCmd} ${rawAction} ${tail.trim().split(/\s+/).map(() => '******').join(' ')}`;
}

export function ConsolePage({ active, canExecute, plugins, listener, onCommandDone }: ConsolePageProps) {
  const { toast } = useToast();
  const [entries, setEntries] = useState<ConsoleEntry[]>([]);
  const [input, setInput] = useState('');
  const [running, setRunning] = useState(false);
  const logRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const seqRef = useRef(1);
  const historyRef = useRef<string[]>(loadSavedHistory());
  const histIdxRef = useRef(-1);
  const runningRef = useRef(false);
  const scrollRafRef = useRef<number | null>(null);
  const focusRafRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const cmdAbortRef = useRef<AbortController | null>(null);

  // Dynamic plugin quick commands built from installed plugins
  const pluginCommands = useMemo(() => {
    const out: GlobalCommandItem[] = [];
    for (const p of plugins) {
      if (p.load_error) continue;
      const prefix = p.command_prefix || `/${p.id}`;
      const primary = (p.actions || []).find(a => a.primary) || (p.actions || [])[0];
      if (primary) {
        out.push({
          cmd: `${prefix} ${primary.id}${primary.arg_hint ? ' ' : ''}`,
          desc: `${p.name} · ${primary.label}`,
          fillOnly: Boolean(primary.arg_hint),
        });
      }
      const health = (p.actions || []).find(a => a.id.toLowerCase() === 'health' && a.id !== primary?.id);
      if (health) {
        out.push({
          cmd: `${prefix} health`,
          desc: `${p.name} · 健康体检`,
        });
      }
      out.push({
        cmd: `/help ${prefix.replace(/^\//, '')}`,
        desc: `查询「${p.name}」全部子指令`,
      });
    }
    return out;
  }, [plugins]);

  // Slash autocomplete candidates when typing `/`
  const suggestions = useMemo(() => {
    const q = input.trim().toLowerCase();
    if (!q.startsWith('/') || q.length < 2) return [];
    const pool = [...GLOBAL_COMMANDS, ...pluginCommands];
    return pool
      .filter(it => it.cmd.toLowerCase().includes(q) && it.cmd.trim().toLowerCase() !== q)
      .slice(0, 6);
  }, [input, pluginCommands]);

  // Focus the command line whenever the console tab becomes visible (desktop only: avoids popping the mobile keyboard)
  useEffect(() => {
    if (active && window.matchMedia('(min-width: 1024px)').matches) {
      inputRef.current?.focus();
    }
  }, [active]);

  const scrollToBottom = useCallback(() => {
    if (scrollRafRef.current !== null) cancelAnimationFrame(scrollRafRef.current);
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
    });
  }, []);

  const focusInputLater = useCallback(() => {
    if (focusRafRef.current !== null) cancelAnimationFrame(focusRafRef.current);
    focusRafRef.current = requestAnimationFrame(() => {
      focusRafRef.current = null;
      inputRef.current?.focus();
    });
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cmdAbortRef.current?.abort();
      cmdAbortRef.current = null;
      if (scrollRafRef.current !== null) cancelAnimationFrame(scrollRafRef.current);
      if (focusRafRef.current !== null) cancelAnimationFrame(focusRafRef.current);
    };
  }, []);

  const runCommand = useCallback(
    async (raw: string) => {
      if (!canExecute) return;
      const cmd = raw.trim();
      if (!cmd || runningRef.current) return;
      runningRef.current = true;
      setRunning(true);
      const ctrl = new AbortController();
      cmdAbortRef.current?.abort();
      cmdAbortRef.current = ctrl;
      const userId = seqRef.current++;
      const botId = seqRef.current++;
      const initialSafe = clientRedactCommand(cmd, plugins);
      histIdxRef.current = -1;
      setEntries(prev =>
        [
          ...prev,
          { id: userId, kind: 'user' as const, text: `> ${initialSafe}` },
          { id: botId, kind: 'bot' as const, text: '正在执行指令...' },
        ].slice(-MAX_ENTRIES),
      );
      scrollToBottom();
      try {
        const res = await protocolApi.execCommand(cmd, ctrl.signal);
        if (!mountedRef.current || ctrl.signal.aborted) return;
        const safeCmd = initialSafe.includes('******')
          ? initialSafe
          : res.redacted_command || initialSafe;
        const hist = historyRef.current;
        if (hist[hist.length - 1] !== safeCmd) hist.push(safeCmd);
        if (hist.length > MAX_HISTORY) hist.shift();
        saveHistory(hist);
        setEntries(prev =>
          prev.map(it => {
            if (it.id === userId) return { ...it, text: `> ${safeCmd}` };
            if (it.id === botId) {
              return { ...it, kind: res.ok ? 'bot' : 'err', text: res.reply || '（无返回内容）' };
            }
            return it;
          }),
        );
        onCommandDone();
      } catch (e) {
        if (!mountedRef.current || ctrl.signal.aborted || isAbortError(e)) return;
        setEntries(prev =>
          prev.map(it =>
            it.id === botId
              ? { ...it, kind: 'err', text: `ERROR: ${e instanceof Error ? e.message : String(e)}` }
              : it,
          ),
        );
      } finally {
        if (cmdAbortRef.current === ctrl) cmdAbortRef.current = null;
        runningRef.current = false;
        if (mountedRef.current && !ctrl.signal.aborted) setRunning(false);
      }
      if (mountedRef.current && !ctrl.signal.aborted) scrollToBottom();
    },
    [canExecute, onCommandDone, plugins, scrollToBottom],
  );

  const copyText = async (text: string) => {
    const ok = await copyToClipboard(text);
    toast(ok ? '已复制输出内容' : '当前浏览器环境不支持自动复制');
  };

  const handleGlobalCmd = (item: GlobalCommandItem) => {
    if (!canExecute) return;
    if (item.fillOnly) {
      setInput(item.cmd);
      focusInputLater();
      return;
    }
    void runCommand(item.cmd);
  };

  const enabledPlugins = plugins.filter(p => p.enabled && !p.load_error).length;
  const sessionCmds = entries.filter(e => e.kind === 'user').length;
  const remoteState =
    listener?.state === 'connected'
      ? 'ONLINE'
      : listener?.state === 'error'
        ? 'ERROR'
        : listener?.state === 'disabled' || listener?.state === 'stopped' || !listener
          ? 'OFF'
          : 'SYNC';
  const remoteTone: KpiTone =
    listener?.state === 'connected'
      ? 'ok'
      : listener?.state === 'error'
        ? 'danger'
        : 'default';

  return (
    <section className="ef-anim-page w-full flex flex-col gap-3 lg:flex-1 lg:min-h-0">
      <HeroBanner
        compact
        kicker="SECTOR 03 // SLASH COMMAND CONSOLE"
        title="CONSOLE // 指令交互终端"
        desc={
          canExecute
            ? '支持英文斜杠指令调度，与移动端 NTFY 远程指令通道保持同步。'
            : '当前账号仅具备只读权限，指令执行功能已禁用。'
        }
      />

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 shrink-0">
        <KpiCard label="COMMANDS // 全局指令" value={GLOBAL_COMMANDS.length} tone="default" sub="内置快捷斜杠指令数" />
        <KpiCard label="MODULES // 启用插件" value={`${enabledPlugins} / ${plugins.length}`} tone="default" sub="当前在线协议脚本" />
        <KpiCard label="SESSION // 会话执行" value={sessionCmds} tone="default" sub="当前终端已调度次数" />
        <KpiCard label="REMOTE // 远程通道" value={remoteState} tone={remoteTone} sub="NTFY 双向指令监听" />
      </div>

      {/* Exact flexbox fit inside 100vh on desktop with mathematically zero outer vertical scroll */}
      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_348px] gap-4 lg:flex-1 lg:min-h-0">
        <Panel
          idx="CLI"
          title="STREAM // 终端会话输出"
          headRight={
            <div className="flex items-center gap-2">
              <span className="ef-mono inline-flex items-center px-2 py-0.5 border text-[10.5px] font-bold whitespace-nowrap border-white/20 bg-white/8 text-white/85">
                STDOUT
              </span>
              {entries.length > 0 && (
                <button
                  type="button"
                  onClick={() => setEntries([])}
                  className="ef-pressable h-[28px] inline-flex items-center ef-mono px-2 border border-white/25 bg-white/8 text-white/85 hover:border-[#f3c704] hover:text-[#f3c704] text-[10.5px] font-bold cursor-pointer"
                >
                  CLEAR
                </button>
              )}
            </div>
          }
          className="h-[calc(100dvh-155px)] min-h-[465px] lg:h-full lg:min-h-0 flex flex-col"
          bodyClassName="p-0 flex-1 min-h-0 flex flex-col"
        >
          <div
            ref={logRef}
            className="flex-1 overflow-y-auto overscroll-contain p-3.5 md:p-4 flex flex-col gap-2.5"
          >
            {entries.length === 0 ? (
              <div className="m-auto text-center px-4 py-6 max-w-[440px]">
                <div className="ef-mono text-[11px] font-bold tracking-[0.12em] text-[var(--text-3)] mb-1.5">
                  终端会话就绪
                </div>
                <p className="m-0 text-[12.5px] text-[var(--text-2)] leading-relaxed">
                  请在下方输入斜杠指令，或点击右侧快捷指令直接调度；输入{' '}
                  <code className="ef-mono px-1.5 py-0.5 bg-[var(--surface-2)] border border-[var(--border)] text-[var(--text)]">
                    /help &lt;脚本名&gt;
                  </code>{' '}
                  可查询单个脚本的子指令清单。
                </p>
              </div>
            ) : (
              entries.map(ent =>
                ent.kind === 'user' ? (
                  <button
                    key={ent.id}
                    type="button"
                    disabled={!canExecute}
                    title="点击回填此指令"
                    onClick={() => {
                      setInput(ent.text.replace(/^>\s*/, ''));
                      focusInputLater();
                    }}
                    className="ef-pressable ef-anim-fade ef-active-accent self-end max-w-[92%] px-3.5 py-2.5 border bg-[var(--accent-ui)] border-[var(--accent-ui)] text-[var(--accent-ui-ink)] font-bold whitespace-pre-wrap break-words ef-mono text-[12.5px] leading-relaxed text-left cursor-pointer hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-80"
                  >
                    {ent.text}
                  </button>
                ) : (
                  <div
                    key={ent.id}
                    className={`ef-anim-fade group relative max-w-[92%] px-3.5 py-2.5 border whitespace-pre-wrap break-words ef-mono text-[12.5px] leading-relaxed ${
                      ent.kind === 'err'
                        ? 'self-start bg-[var(--danger-bg)] border-[var(--danger)] text-[var(--danger)]'
                        : 'self-start bg-[var(--surface-2)] border-[var(--border)] border-l-[3px] border-l-[var(--accent-ui)] text-[var(--text)]'
                    }`}
                  >
                    {ent.text !== '正在执行指令...' && (
                      <button
                        type="button"
                        onClick={() => void copyText(ent.text)}
                        className="ef-pressable float-right ml-2 mb-1 px-1.5 py-0.5 text-[10px] font-bold border border-[var(--border-strong)] bg-[var(--surface)] text-[var(--text-3)] hover:text-[var(--text)] hover:border-[var(--accent-ui)] opacity-75 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity cursor-pointer"
                      >
                        复制
                      </button>
                    )}
                    {ent.text}
                  </div>
                ),
              )
            )}
          </div>

          {/* Slash Command Autocomplete Suggestions */}
          {canExecute && suggestions.length > 0 && (
            <div className="ef-anim-fade px-3 py-1.5 border-t border-[var(--border)] bg-[var(--surface)] flex flex-wrap gap-1.5 shrink-0">
              {suggestions.map(s => (
                <button
                  key={s.cmd}
                  type="button"
                  onClick={() => {
                    setInput(s.cmd);
                    focusInputLater();
                  }}
                  className="ef-pressable ef-mono text-[11px] font-bold px-2 py-0.5 border border-[var(--border-strong)] bg-[var(--surface-2)] text-[var(--text)] hover:border-[var(--accent-ui)] hover:text-[var(--accent-tag-fg)] cursor-pointer"
                  title={s.desc}
                >
                  {s.cmd.trim()}
                </button>
              ))}
            </div>
          )}

          <form
            onSubmit={e => {
              e.preventDefault();
              if (runningRef.current) return;
              const v = input;
              if (!v.trim()) return;
              setInput('');
              void runCommand(v);
            }}
            className="flex items-center gap-2 md:gap-2.5 px-3 py-2.5 md:px-4 border-t border-[var(--border)] bg-[var(--surface-2)] shrink-0"
          >
            <span className="ef-mono font-extrabold text-[var(--accent-ui)] shrink-0">&gt;_</span>
            <input
              ref={inputRef}
              type="text"
              value={input}
              disabled={!canExecute}
              onChange={e => setInput(e.target.value)}
              onKeyDown={e => {
                const hist = historyRef.current;
                if (e.key === 'Tab' && suggestions.length > 0) {
                  e.preventDefault();
                  setInput(suggestions[0].cmd);
                  return;
                }
                if (e.key === 'ArrowUp' && hist.length) {
                  e.preventDefault();
                  histIdxRef.current = histIdxRef.current < 0 ? hist.length - 1 : Math.max(0, histIdxRef.current - 1);
                  setInput(hist[histIdxRef.current]);
                } else if (e.key === 'ArrowDown' && histIdxRef.current >= 0) {
                  e.preventDefault();
                  histIdxRef.current += 1;
                  if (histIdxRef.current >= hist.length) {
                    histIdxRef.current = -1;
                    setInput('');
                  } else {
                    setInput(hist[histIdxRef.current]);
                  }
                }
              }}
              placeholder={canExecute ? '输入斜杠指令（Tab 补全，↑↓ 历史）...' : '当前账号仅具备只读权限'}
              autoComplete="off"
              className="flex-1 min-w-0 h-[36px] px-3 border border-[var(--border-strong)] bg-[var(--surface)] text-[var(--text)] ef-mono text-[13px] outline-none focus:border-[var(--accent-ui)] disabled:opacity-50 disabled:cursor-not-allowed"
            />
            <Button variant="accent" size="sm" type="submit" disabled={running || !canExecute}>
              {running ? '执行中...' : '执行 EXEC'}
            </Button>
          </form>
        </Panel>

        {/* Global Quick Commands Sidebar */}
        <aside className="lg:h-full lg:min-h-0 flex flex-col">
          <Panel
            idx="CMD"
            title="COMMANDS // 快捷指令"
            tag={`${GLOBAL_COMMANDS.length} CMDS`}
            className="lg:max-h-full lg:flex lg:flex-col"
            bodyClassName="p-2.5 lg:flex-1 lg:min-h-0 lg:overflow-y-auto overscroll-contain flex flex-col gap-3"
          >
            <div className="flex flex-row lg:flex-col flex-wrap gap-1.5">
              {GLOBAL_COMMANDS.map(item => (
                <button
                  key={item.cmd}
                  type="button"
                  disabled={!canExecute}
                  onClick={() => handleGlobalCmd(item)}
                  className="ef-pressable flex-1 lg:flex-none basis-[145px] flex flex-col gap-0.5 px-2.5 py-2 border border-[var(--border)] bg-[var(--surface-2)] text-left cursor-pointer hover:border-[var(--accent-ui)] hover:bg-[var(--surface-3)] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <div className="flex items-center justify-between gap-2 w-full">
                    <b className="ef-mono text-[12px] text-[var(--text)] leading-tight">
                      {item.cmd.trim()}
                    </b>
                    <span className="ef-mono text-[9.5px] font-bold px-1 py-[1px] bg-[var(--surface-3)] text-[var(--text-3)] border border-[var(--border)] shrink-0">
                      {item.fillOnly ? 'FILL' : 'RUN'}
                    </span>
                  </div>
                  <span className="text-[11.5px] text-[var(--text-2)] leading-tight">{item.desc}</span>
                </button>
              ))}
            </div>
          </Panel>
        </aside>
      </div>
    </section>
  );
}
