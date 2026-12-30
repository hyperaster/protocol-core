import { useMemo, useState } from 'react';
import type { ListenerStatus, PluginInfo } from '../../api/types';
import {
  Button,
  HeroBanner,
  KpiCard,
  OptionGroup,
  SearchBar,
  useToast,
  type KpiTone,
  type OptionItem,
} from '../../components/endfield';
import { PluginCard } from './PluginCard';
import { QuickActionMenu } from './QuickActionMenu';

type FilterMode = 'all' | 'enabled' | 'disabled' | 'error';

interface PluginsPageProps {
  plugins: PluginInfo[];
  loading?: boolean;
  isAdmin: boolean;
  listener: ListenerStatus | null;
  onUploadClick: () => void;
  onReloadPlugins: () => Promise<void>;
  onHealthCheckAll: () => Promise<void>;
  onTogglePlugin: (plugin: PluginInfo, enabled: boolean) => Promise<void>;
  onOpenConfig: (plugin: PluginInfo) => void;
  onSelectQuickAction: (plugin: PluginInfo, actionId: string) => void;
  onOpenRuns: (plugin: PluginInfo) => void;
  onUninstallPlugin: (plugin: PluginInfo) => Promise<void>;
}

const FILTER_OPTIONS: OptionItem<FilterMode>[] = [
  { value: 'all', label: '全部' },
  { value: 'enabled', label: '启用' },
  { value: 'disabled', label: '停用' },
  { value: 'error', label: '异常' },
];

export function PluginsPage({
  plugins,
  loading = false,
  isAdmin,
  listener,
  onUploadClick,
  onReloadPlugins,
  onHealthCheckAll,
  onTogglePlugin,
  onOpenConfig,
  onSelectQuickAction,
  onOpenRuns,
  onUninstallPlugin,
}: PluginsPageProps) {
  const { toast } = useToast();
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<FilterMode>('all');
  const [quickMenu, setQuickMenu] = useState<{ plugin: PluginInfo; anchor: HTMLElement } | null>(null);
  const [checkingAll, setCheckingAll] = useState(false);

  const hasHealthCapable = useMemo(
    () =>
      plugins.some(
        p => p.enabled && !p.load_error && (p.actions || []).some(a => a.id.toLowerCase() === 'health'),
      ),
    [plugins],
  );

  const handleHealthAllClick = async () => {
    setCheckingAll(true);
    try {
      await onHealthCheckAll();
    } finally {
      setCheckingAll(false);
    }
  };

  const stats = useMemo(() => {
    const total = plugins.length;
    const enabled = plugins.filter(p => p.enabled && !p.load_error).length;
    const failed = plugins.filter(p => p.load_error || (p.last_run && p.last_run.ok === false)).length;
    const ls = listener?.state || 'disabled';
    const lsMap: Record<string, string> = {
      connected: 'ONLINE',
      connecting: 'SYNCING',
      reconnecting: 'RETRY',
      disabled: 'OFF',
      error: 'ERROR',
    };
    const lsTone: KpiTone =
      ls === 'connected' ? 'ok' : ls === 'error' ? 'danger' : 'default';
    return {
      total,
      enabled,
      failed,
      ls,
      lsLabel: lsMap[ls] || ls.toUpperCase(),
      lsTone,
      lsSub: listener?.cmd_topic ? `TOPIC // ${listener.cmd_topic}` : '未配置监听话题',
    };
  }, [plugins, listener]);

  const filteredPlugins = useMemo(() => {
    const q = search.trim().toLowerCase();
    return plugins.filter(p => {
      if (filter === 'enabled' && (!p.enabled || p.load_error)) return false;
      if (filter === 'disabled' && (p.enabled || p.load_error)) return false;
      if (filter === 'error' && !p.load_error && !(p.last_run && p.last_run.ok === false)) return false;
      if (q) {
        const hay = `${p.name} ${p.id} ${p.description} ${p.command_prefix}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [plugins, search, filter]);

  const handleOpenQuickMenu = (plugin: PluginInfo, anchor: HTMLElement) => {
    if (!isAdmin) return;
    if (!plugin.actions || !plugin.actions.length) {
      toast('该插件暂无快捷操作');
      return;
    }
    setQuickMenu(prev => (prev && prev.plugin.id === plugin.id ? null : { plugin, anchor }));
  };

  return (
    <section className="ef-anim-page w-full flex flex-col gap-4">
      <HeroBanner
        kicker="SECTOR 01 // PLUGIN ORCHESTRATION"
        title="MODULES // 协议模块中枢"
        desc="统一管理协议插件模块、可视化参数配置、定时排程与快捷任务执行。"
        actions={isAdmin ? (
          <>
            {hasHealthCapable && (
              <Button variant="outline" disabled={checkingAll} onClick={() => void handleHealthAllClick()}>
                {checkingAll ? '检测中...' : '▶ 全部检测'}
              </Button>
            )}
            <Button variant="outline" onClick={onReloadPlugins}>
              ↻ 重载插件目录
            </Button>
            <Button variant="accent" onClick={onUploadClick}>
              + 上传插件包 (.ZIP)
            </Button>
          </>
        ) : undefined}
      />

      {/* 4-Column KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <KpiCard
          label="MODULES // 已装载"
          value={String(stats.total).padStart(2, '0')}
          tone="default"
          sub="当前已加载协议模块"
        />
        <KpiCard
          label="ACTIVE // 运行中"
          value={String(stats.enabled).padStart(2, '0')}
          tone={stats.enabled > 0 ? 'ok' : 'default'}
          sub="已接管定时排程的模块"
        />
        <KpiCard
          label="ALERTS // 异常状态"
          value={String(stats.failed).padStart(2, '0')}
          tone={stats.failed > 0 ? 'danger' : 'default'}
          sub={stats.failed ? '存在异常模块，请查看运行日志' : '全部模块运行状态正常'}
        />
        <KpiCard
          label="NTFY-LINK // 双向指令"
          value={stats.lsLabel}
          tone={stats.lsTone}
          sub={stats.lsSub}
        />
      </div>

      {/* Search + Filter Toolbar */}
      <div className="bg-[var(--surface)] border border-[var(--border)] p-3 flex flex-wrap items-center gap-2.5">
        <SearchBar
          value={search}
          onChange={setSearch}
          placeholder="输入插件名、指令前缀或描述..."
        />
        <OptionGroup
          size="md"
          options={FILTER_OPTIONS}
          value={filter}
          onChange={setFilter}
        />
      </div>

      {/* Plugin Cards Grid */}
      {loading && plugins.length === 0 ? (
        <div className="bg-[var(--surface)] border border-[var(--border)] p-9 text-center text-[var(--text-2)] text-[13.5px]">
          正在加载插件目录...
        </div>
      ) : filteredPlugins.length === 0 ? (
        <div className="bg-[var(--surface)] border border-dashed border-[var(--border-strong)] p-9 text-center flex flex-col items-center gap-3">
          <div className="text-[var(--text-2)] text-[13.5px]">
            {plugins.length === 0
              ? isAdmin
                ? '当前尚未装载任何脚本插件，可上传 .ZIP 插件包立即热安装。'
                : '当前尚未装载任何脚本插件。'
              : '没有符合当前筛选条件的脚本插件。'}
          </div>
          {plugins.length === 0 && isAdmin ? (
            <Button variant="accent" size="sm" onClick={onUploadClick}>
              + 上传插件包 (.ZIP)
            </Button>
          ) : null}
        </div>
      ) : (
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-3.5 md:gap-[18px] w-full">
          {filteredPlugins.map((p, idx) => (
            <PluginCard
              key={p.id}
              plugin={p}
              index={idx}
              canManage={isAdmin}
              onToggle={onTogglePlugin}
              onOpenConfig={onOpenConfig}
              onOpenQuickMenu={handleOpenQuickMenu}
              onOpenRuns={onOpenRuns}
              onUninstall={onUninstallPlugin}
            />
          ))}
        </div>
      )}

      <QuickActionMenu
        plugin={quickMenu?.plugin ?? null}
        anchorEl={quickMenu?.anchor ?? null}
        onClose={() => setQuickMenu(null)}
        onSelectAction={onSelectQuickAction}
      />
    </section>
  );
}
