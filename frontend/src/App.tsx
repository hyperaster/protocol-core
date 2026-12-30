import { Component, type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { protocolApi, setOnAuthRequired } from './api/client';
import type {
  AuthMeResponse,
  HubSettings,
  ListenerStatus,
  PluginInfo,
  RunRecord,
  UserInfo,
} from './api/types';
import { AccountMenu, AppShell, Button, DialogProvider, Modal, ToastProvider, useDialog, useToast, type NavItem } from './components/endfield';
import { AuthGate } from './features/auth/AuthGate';
import { ConsolePage } from './features/console/ConsolePage';
import { ActionModal } from './features/plugins/ActionModal';
import { ConfigModal } from './features/plugins/ConfigModal';
import { PluginsPage } from './features/plugins/PluginsPage';
import { UploadModal } from './features/plugins/UploadModal';
import { RunsPage, type RunsFilterState } from './features/runs/RunsPage';
import { SettingsPage } from './features/settings/SettingsPage';
import { useNavHistory } from './hooks/useNavHistory';
import { useScrollLock } from './hooks/useScrollLock';
import { useTheme, type ThemeMode, type ThemePref } from './hooks/useTheme';
import { copyToClipboard } from './utils/clipboard';

type TabId = 'plugins' | 'runs' | 'console' | 'settings';

const VALID_TABS: readonly TabId[] = ['plugins', 'runs', 'console', 'settings'];

function readInitialTab(): TabId {
  try {
    const seg = window.location.hash.replace(/^#\/?/, '').split('/')[0] as TabId;
    if (VALID_TABS.includes(seg)) return seg;
  } catch {}
  return 'plugins';
}

const NAV_ITEMS: NavItem[] = [
  { id: 'plugins', idx: '01', cn: '插件管理', mobileCn: '插件', en: 'MODULES', crumb: '01 // 插件管理 MODULES' },
  { id: 'runs', idx: '02', cn: '运行记录', mobileCn: '记录', en: 'TELEMETRY', crumb: '02 // 运行记录 TELEMETRY' },
  { id: 'console', idx: '03', cn: '指令终端', mobileCn: '指令', en: 'COMMAND', crumb: '03 // 指令终端 COMMAND' },
  { id: 'settings', idx: '04', cn: '系统设置', mobileCn: '设置', en: 'SETTINGS', crumb: '04 // 系统设置 SETTINGS' },
];

const SYS_META = [
  { label: 'ENGINE', value: 'PYTHON 3.12' },
  { label: 'UI', value: 'REACT 19' },
  { label: 'STREAM', value: 'NTFY' },
];

function ProtocolHubWorkspace({
  user,
  theme,
  themePref,
  onToggleTheme,
  onUserUpdated,
  onLogout,
}: {
  user: UserInfo;
  theme: ThemeMode;
  themePref: ThemePref;
  onToggleTheme: () => void;
  onUserUpdated: (u: UserInfo) => void;
  onLogout: () => void;
}) {
  const { toast } = useToast();
  const { confirm } = useDialog();

  const [activeTab, setActiveTab] = useState<TabId>(readInitialTab);
  const [settingsDirty, setSettingsDirty] = useState(false);
  const [configDirty, setConfigDirty] = useState(false);
  const settingsDirtyRef = useRef(false);
  const configDirtyRef = useRef(false);
  settingsDirtyRef.current = settingsDirty;
  configDirtyRef.current = configDirty;
  const [plugins, setPlugins] = useState<PluginInfo[]>([]);
  const [runs, setRuns] = useState<RunRecord[]>([]);
  const [runsTotal, setRunsTotal] = useState(0);
  const [runsOkTotal, setRunsOkTotal] = useState(0);
  const [runsFailTotal, setRunsFailTotal] = useState(0);
  const [runsHasMore, setRunsHasMore] = useState(false);
  const [runsLoading, setRunsLoading] = useState(false);
  const [runsLoadingMore, setRunsLoadingMore] = useState(false);
  const [runFilters, setRunFilters] = useState<RunsFilterState>({
    pluginId: '',
    status: '',
    trigger: '',
    q: '',
  });
  const runsReqSeq = useRef(0);
  const pluginsReqSeq = useRef(0);
  const [settings, setSettings] = useState<HubSettings | null>(null);
  const [listener, setListener] = useState<ListenerStatus | null>(null);
  const settingsReqSeq = useRef(0);

  const [configPlugin, setConfigPlugin] = useState<PluginInfo | null>(null);
  const [actionState, setActionState] = useState<{ plugin: PluginInfo; actionId: string | null } | null>(null);
  const [logRun, setLogRun] = useState<RunRecord | null>(null);
  const [uploadOpen, setUploadOpen] = useState(false);

  const loadPlugins = useCallback(async () => {
    const seq = ++pluginsReqSeq.current;
    const data = await protocolApi.listPlugins();
    if (seq !== pluginsReqSeq.current) return;
    setPlugins(data.plugins || []);
  }, []);

  const loadSettings = useCallback(async () => {
    const seq = ++settingsReqSeq.current;
    const data = await protocolApi.getSettings();
    if (seq !== settingsReqSeq.current) return;
    setListener(data.listener);
    if (!settingsDirtyRef.current) setSettings(data.settings);
  }, []);

  const loadRuns = useCallback(
    async (filters: RunsFilterState, offset = 0, append = false) => {
      const seq = ++runsReqSeq.current;
      if (append) {
        setRunsLoadingMore(true);
      } else {
        setRunsLoadingMore(false);
        setRunsLoading(true);
      }
      try {
        const data = await protocolApi.listRuns({
          pluginId: filters.pluginId,
          status: filters.status,
          trigger: filters.trigger,
          q: filters.q,
          limit: 50,
          offset,
        });
        if (seq !== runsReqSeq.current) return;
        const rows = data.runs || [];
        setRuns(prev => (append ? [...prev, ...rows] : rows));
        setRunsTotal(typeof data.total === 'number' ? data.total : rows.length);
        setRunsOkTotal(typeof data.ok_total === 'number' ? data.ok_total : rows.filter(r => r.ok).length);
        setRunsFailTotal(typeof data.fail_total === 'number' ? data.fail_total : rows.filter(r => !r.ok).length);
        setRunsHasMore(Boolean(data.has_more));
      } catch (e) {
        if (seq === runsReqSeq.current && !String(e).includes('登录')) {
          toast(e instanceof Error ? e.message : String(e));
        }
      } finally {
        if (seq === runsReqSeq.current) {
          setRunsLoading(false);
          setRunsLoadingMore(false);
        }
      }
    },
    [toast],
  );

  useEffect(() => {
    Promise.all([loadPlugins(), loadSettings()]).catch(e => {
      if (!String(e).includes('登录')) toast(e instanceof Error ? e.message : String(e));
    });
    const id = window.setInterval(() => {
      protocolApi
        .ntfyStatus()
        .then(d => setListener(d.listener))
        .catch(() => {});
    }, 15000);
    return () => window.clearInterval(id);
  }, [loadPlugins, loadSettings, toast]);

  useEffect(() => {
    if (activeTab !== 'runs') return;
    const delay = runFilters.q ? 220 : 0;
    const timer = window.setTimeout(() => {
      void loadRuns(runFilters, 0, false);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [activeTab, runFilters, loadRuns]);

  useEffect(() => {
    if (activeTab === 'settings') void loadSettings().catch(() => {});
  }, [activeTab, loadSettings]);

  // Browser tab title follows the active sector
  useEffect(() => {
    const nav = NAV_ITEMS.find(n => n.id === activeTab);
    document.title = `${nav?.cn ?? ''} · PROTOCOL HUB`;
  }, [activeTab]);

  // Refresh plugin status immediately whenever entering the plugins tab
  useEffect(() => {
    if (activeTab !== 'plugins') return;
    void loadPlugins().catch(() => {});
  }, [activeTab, loadPlugins]);

  // Keep plugin status fresh while a scheduled/remote run is in flight or the page sits open
  useEffect(() => {
    if (activeTab !== 'plugins') return;
    const anyRunning = plugins.some(p => p.running);
    const id = window.setInterval(
      () => {
        if (document.visibilityState === 'visible') void loadPlugins().catch(() => {});
      },
      anyRunning ? 3000 : 20000,
    );
    return () => window.clearInterval(id);
  }, [activeTab, plugins, loadPlugins]);

  const anyModalOpen = Boolean(configPlugin || actionState || logRun || uploadOpen);
  useScrollLock(anyModalOpen);

  const routeHash = activeTab === 'plugins' ? '' : `#/${activeTab}`;
  const activeLayerIds = [
    ...(activeTab !== 'plugins' ? ['tab'] : []),
    ...(configPlugin ? ['config'] : []),
    ...(actionState ? ['action'] : []),
    ...(logRun ? ['log'] : []),
    ...(uploadOpen ? ['upload'] : []),
  ];
  const navGuardRef = useRef({ activeLayerIds, routeHash, activeTab, settingsDirty, configDirty });
  navGuardRef.current = { activeLayerIds, routeHash, activeTab, settingsDirty, configDirty };

  // Guard browser Back against silently discarding unsaved settings / config edits.
  // Registered before useNavHistory so stopImmediatePropagation prevents the hook from popping layers.
  useEffect(() => {
    const onPopStateCapture = (e: PopStateEvent) => {
      const st = e.state as { efDepth?: number; efBase?: boolean } | null;
      const isManaged = st !== null && (typeof st.efDepth === 'number' || st.efBase === true);
      if (!isManaged) return;
      const g = navGuardRef.current;
      const targetDepth = typeof st.efDepth === 'number' ? st.efDepth : 0;
      if (targetDepth >= g.activeLayerIds.length) return;
      const popped = g.activeLayerIds.slice(targetDepth);
      const popsDirtyConfig = popped.includes('config') && g.configDirty;
      const popsDirtySettings = popped.includes('tab') && g.activeTab === 'settings' && g.settingsDirty;
      if (!popsDirtyConfig && !popsDirtySettings) return;

      e.stopImmediatePropagation();
      const depth = g.activeLayerIds.length;
      const topId = g.activeLayerIds[depth - 1];
      const base = `${window.location.pathname}${window.location.search}`;
      const url = g.routeHash ? `${base}${g.routeHash}` : base;
      try {
        window.history.pushState({ efLayer: topId, efDepth: depth }, '', url);
      } catch {}

      void (async () => {
        let ok = true;
        if (popsDirtyConfig) {
          ok = await confirm({
            title: '放弃未保存的插件配置？',
            message: '当前配置弹窗中存在未保存的修改，关闭后这些修改将丢失。',
            confirmLabel: '放弃并关闭',
            danger: true,
          });
        }
        if (ok && popsDirtySettings) {
          ok = await confirm({
            title: '放弃未保存的系统设置？',
            message: '当前页面存在未保存的推送或监听配置改动，切换页面将丢失这些修改。',
            confirmLabel: '放弃并离开',
            danger: true,
          });
        }
        if (!ok) return;
        if (popsDirtyConfig) {
          configDirtyRef.current = false;
          setConfigDirty(false);
          setConfigPlugin(null);
        }
        if (popsDirtySettings) {
          settingsDirtyRef.current = false;
          setSettingsDirty(false);
          setActiveTab('plugins');
        }
      })();
    };
    window.addEventListener('popstate', onPopStateCapture, true);
    return () => window.removeEventListener('popstate', onPopStateCapture, true);
  }, [confirm]);

  const closeConfigModal = useCallback(() => {
    configDirtyRef.current = false;
    setConfigDirty(false);
    setConfigPlugin(null);
  }, []);

  const handleExternalHashChange = useCallback((hash: string) => {
    const seg = hash.replace(/^#\/?/, '').split('/')[0] as TabId;
    setActiveTab(VALID_TABS.includes(seg) ? seg : 'plugins');
  }, []);

  useNavHistory(
    [
      { id: 'tab', active: activeTab !== 'plugins', onBack: () => setActiveTab('plugins') },
      { id: 'config', active: Boolean(configPlugin), onBack: () => setConfigPlugin(null) },
      { id: 'action', active: Boolean(actionState), onBack: () => setActionState(null) },
      { id: 'log', active: Boolean(logRun), onBack: () => setLogRun(null) },
      { id: 'upload', active: uploadOpen, onBack: () => setUploadOpen(false) },
    ],
    routeHash,
    handleExternalHashChange,
  );

  const handleSelectTab = useCallback(
    async (nextId: string) => {
      const target = nextId as TabId;
      if (target === activeTab) return;
      if (activeTab === 'settings' && settingsDirty) {
        const leave = await confirm({
          title: '放弃未保存的系统设置？',
          message: '当前页面存在未保存的推送或监听配置改动，切换页面将丢失这些修改。',
          confirmLabel: '放弃并离开',
          danger: true,
        });
        if (!leave) return;
        settingsDirtyRef.current = false;
        setSettingsDirty(false);
      }
      setActiveTab(target);
      window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
    },
    [activeTab, settingsDirty, confirm],
  );

  const handleTogglePlugin = async (p: PluginInfo, enabled: boolean) => {
    try {
      await protocolApi.updatePlugin(p.id, { enabled });
      toast(enabled ? 'MODULE ONLINE // 已启用' : 'MODULE STANDBY // 已停用');
      await loadPlugins();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  };

  const handleReloadPlugins = async () => {
    try {
      await protocolApi.reloadPlugins();
      await loadPlugins();
      toast('MODULES RELOADED // 插件目录已重载');
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  };

  const handleHealthCheckAll = async () => {
    try {
      const res = await protocolApi.healthCheckAll();
      await loadPlugins();
      if (!res.total) {
        toast('HEALTH // 当前没有声明健康检查动作的启用插件');
      } else {
        toast(
          `HEALTH // 体检完成：${res.passed} 正常 / ${res.failed} 异常（共 ${res.total} 个）`,
          3600,
        );
      }
    } catch (e) {
      toast(`批量体检失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const handleUninstall = async (p: PluginInfo) => {
    const ok = await confirm({
      title: `卸载插件「${p.name}」`,
      message: `将删除数据卷目录 /data/plugins/${p.id}，该插件的参数配置与运行状态将一并清除，操作不可恢复。`,
      confirmLabel: '确认卸载',
      danger: true,
    });
    if (!ok) return;
    try {
      await protocolApi.uninstallPlugin(p.id);
      toast(`已卸载插件 ${p.name}`);
      await loadPlugins();
    } catch (e) {
      toast(`卸载失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  return (
    <AppShell
      brandTitle="PROTOCOL HUB"
      brandVersion="V0.5.3"
      brandSub="ENDFIELD // TACTICAL AUTOMATION TERMINAL"
      navItems={NAV_ITEMS}
      activeTab={activeTab}
      onSelectTab={id => void handleSelectTab(id)}
      theme={theme}
      themePref={themePref}
      onToggleTheme={onToggleTheme}
      topbarRight={
        <AccountMenu
          username={user.username}
          onChangeUsername={async nextName => {
            const res = await protocolApi.changeOwnUsername(nextName);
            onUserUpdated(res.user);
          }}
          onChangePassword={async (curPw, newPw) => {
            const res = await protocolApi.changeOwnPassword(curPw, newPw);
            if (res.user) onUserUpdated(res.user);
          }}
          onLogout={onLogout}
        />
      }
      sysMeta={SYS_META}
      compactMain={activeTab === 'console'}
    >
      {activeTab === 'plugins' && (
        <PluginsPage
          plugins={plugins}
          listener={listener}
          onUploadClick={() => setUploadOpen(true)}
          onReloadPlugins={handleReloadPlugins}
          onHealthCheckAll={handleHealthCheckAll}
          onTogglePlugin={handleTogglePlugin}
          onOpenConfig={p => setConfigPlugin(p)}
          onSelectQuickAction={(p, actId) => setActionState({ plugin: p, actionId: actId })}
          onOpenRuns={p => {
            setRunFilters({ pluginId: p.id, status: '', trigger: '', q: '' });
            setActiveTab('runs');
          }}
          onUninstallPlugin={handleUninstall}
        />
      )}

      {activeTab === 'runs' && (
        <RunsPage
          plugins={plugins}
          runs={runs}
          total={runsTotal}
          okTotal={runsOkTotal}
          failTotal={runsFailTotal}
          hasMore={runsHasMore}
          loading={runsLoading}
          loadingMore={runsLoadingMore}
          filters={runFilters}
          onChangeFilters={setRunFilters}
          onRefresh={() => void loadRuns(runFilters, 0, false)}
          onLoadMore={() => void loadRuns(runFilters, runs.length, true)}
          onCleared={async pid => {
            setLogRun(prev => (!prev || !pid || prev.plugin_id === pid ? null : prev));
            await loadRuns(runFilters, 0, false);
          }}
          onViewLog={setLogRun}
          onOpenPlugins={() => setActiveTab('plugins')}
        />
      )}

      <div className={activeTab === 'console' ? 'flex-1 min-h-0 flex flex-col' : 'hidden'}>
        <ConsolePage
          active={activeTab === 'console'}
          plugins={plugins}
          listener={listener}
          onCommandDone={() => {
            void Promise.all([loadPlugins(), loadSettings()]).catch(() => {});
          }}
        />
      </div>

      {activeTab === 'settings' && (
        <SettingsPage
          settings={settings}
          listener={listener}
          plugins={plugins}
          onSaved={async (nextSettings, nextListener) => {
            settingsReqSeq.current += 1;
            settingsDirtyRef.current = false;
            setSettings(nextSettings);
            setListener(nextListener);
            await loadPlugins();
          }}
          onListenerUpdated={setListener}
          onDirtyChange={setSettingsDirty}
        />
      )}

      <ConfigModal
        plugin={configPlugin}
        settings={settings}
        onClose={closeConfigModal}
        onSaved={loadPlugins}
        onDirtyChange={setConfigDirty}
      />

      <ActionModal
        plugin={actionState?.plugin ?? null}
        initialActionId={actionState?.actionId ?? null}
        onClose={() => setActionState(null)}
        onExecuted={loadPlugins}
      />

      <Modal
        open={Boolean(logRun)}
        onClose={() => setLogRun(null)}
        size="md"
        kicker="LOG INSPECTOR"
        title={
          logRun
            ? `${logRun.plugin_name || logRun.plugin_id} · ${(logRun.action || '').toUpperCase()} (${logRun.started_at})`
            : '执行详情'
        }
        footer={
          logRun ? (
            <>
              <Button
                variant="outline"
                onClick={async () => {
                  const ok = await copyToClipboard(logRun.output || logRun.summary || '');
                  toast(ok ? '已复制执行日志' : '复制失败，请手动选中复制');
                }}
              >
                复制日志
              </Button>
              {(() => {
                const target = plugins.find(p => p.id === logRun.plugin_id);
                if (!target || target.load_error) return null;
                return (
                  <Button
                    variant="accent"
                    onClick={() => {
                      const actId = logRun.action || target.actions[0]?.id || 'run';
                      setLogRun(null);
                      setActionState({ plugin: target, actionId: actId });
                    }}
                  >
                    ▶ 重新执行
                  </Button>
                );
              })()}
              <Button variant="outline" onClick={() => setLogRun(null)}>
                关闭
              </Button>
            </>
          ) : undefined
        }
      >
        {logRun && (
          <div className="mb-3 flex flex-wrap items-center gap-2 ef-mono text-[11px] text-[var(--text-3)]">
            <span
              className="px-1.5 py-0.5 font-bold border"
              style={
                logRun.ok
                  ? {
                      color: 'var(--ok)',
                      borderColor: 'color-mix(in srgb, var(--ok) 45%, transparent)',
                      background: 'color-mix(in srgb, var(--ok) 12%, transparent)',
                    }
                  : {
                      color: 'var(--danger)',
                      borderColor: 'color-mix(in srgb, var(--danger) 45%, transparent)',
                      background: 'color-mix(in srgb, var(--danger) 12%, transparent)',
                    }
              }
            >
              {logRun.ok ? 'OK' : 'FAIL'}
            </span>
            <span>TRIGGER: {(logRun.trigger || 'web').toUpperCase()}</span>
            {typeof logRun.duration_ms === 'number' && (
              <span>
                DURATION: {logRun.duration_ms < 1000 ? `${logRun.duration_ms}MS` : `${(logRun.duration_ms / 1000).toFixed(2)}S`}
              </span>
            )}
            {logRun.args && logRun.args.length > 0 && (
              <span className="text-[var(--text-2)]">ARGS: {logRun.args.join(' ')}</span>
            )}
          </div>
        )}
        <pre className="m-0 p-3.5 border border-[var(--border-strong)] bg-[var(--surface)] text-[var(--text)] ef-mono text-[12.5px] leading-relaxed whitespace-pre-wrap break-words max-h-[58vh] overflow-y-auto overscroll-contain">
          {logRun?.output || logRun?.summary || '（无日志）'}
        </pre>
      </Modal>

      <UploadModal
        open={uploadOpen}
        onClose={() => setUploadOpen(false)}
        onUploaded={loadPlugins}
      />
    </AppShell>
  );
}

function ProtocolHubInner() {
  const { pref: themePref, theme, cycleTheme } = useTheme('phub_theme_v2');
  const [authMode, setAuthMode] = useState<'loading' | 'setup' | 'login' | 'authed'>('loading');
  const [user, setUser] = useState<UserInfo | null>(null);

  const onAuthed = useCallback((data: AuthMeResponse) => {
    setUser(data.user);
    setAuthMode('authed');
  }, []);

  useEffect(() => {
    setOnAuthRequired(setupReq => {
      setUser(null);
      setAuthMode(setupReq ? 'setup' : 'login');
    });

    (async () => {
      try {
        const st = await protocolApi.authStatus();
        if (st.setup_required) {
          setAuthMode('setup');
          return;
        }
      } catch {}
      try {
        const me = await protocolApi.authMe();
        onAuthed(me);
      } catch {
        setAuthMode(prev => (prev === 'setup' ? 'setup' : 'login'));
      }
    })();

    return () => setOnAuthRequired(null);
  }, [onAuthed]);

  const handleLogout = useCallback(async () => {
    await protocolApi.authLogout();
    setUser(null);
    setAuthMode('login');
  }, []);

  if (authMode === 'setup' || authMode === 'login') {
    return <AuthGate mode={authMode} theme={theme} onAuthed={onAuthed} />;
  }

  if (authMode === 'loading' || !user) {
    return (
      <div className="fixed inset-0 bg-[var(--bg)] grid place-items-center ef-mono text-[12px] text-[var(--text-3)]">
        正在初始化终端...
      </div>
    );
  }

  return (
    <ProtocolHubWorkspace
      user={user}
      theme={theme}
      themePref={themePref}
      onToggleTheme={cycleTheme}
      onUserUpdated={setUser}
      onLogout={handleLogout}
    />
  );
}

class ProtocolErrorBoundary extends Component<
  { children: ReactNode },
  { hasError: boolean; message: string }
> {
  constructor(props: { children: ReactNode }) {
    super(props);
    this.state = { hasError: false, message: '' };
  }

  static getDerivedStateFromError(error: Error) {
    return { hasError: true, message: error?.message || '界面渲染异常' };
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="fixed inset-0 bg-[var(--bg)] grid place-items-center p-6">
          <div className="max-w-[460px] w-full bg-[var(--surface)] border border-[var(--danger)] p-5 flex flex-col gap-3">
            <div className="ef-mono text-[11px] font-extrabold text-[var(--danger)]">
              RENDER GUARD // 界面异常恢复
            </div>
            <div className="text-[13px] text-[var(--text-2)] break-words">
              {this.state.message}
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => this.setState({ hasError: false, message: '' })}
                className="ef-btn-accent px-3.5 py-1.5 text-[12px] font-extrabold cursor-pointer"
              >
                重试恢复
              </button>
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="px-3.5 py-1.5 text-[12px] font-bold border border-[var(--border-strong)] bg-[var(--surface-2)] text-[var(--text)] cursor-pointer"
              >
                刷新页面
              </button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

export default function App() {
  return (
    <ProtocolErrorBoundary>
      <ToastProvider position="top-center">
        <DialogProvider>
          <ProtocolHubInner />
        </DialogProvider>
      </ToastProvider>
    </ProtocolErrorBoundary>
  );
}
