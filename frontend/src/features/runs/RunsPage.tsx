import { useMemo, useState } from 'react';
import { protocolApi } from '../../api/client';
import type { PluginInfo, RunRecord } from '../../api/types';
import { Button, Dropdown, HeroBanner, KpiCard, SearchBar, useDialog, useToast } from '../../components/endfield';

export interface RunsFilterState {
  pluginId: string;
  status: string;
  trigger: string;
  q: string;
}

interface RunsPageProps {
  plugins: PluginInfo[];
  isAdmin: boolean;
  runs: RunRecord[];
  total: number;
  okTotal: number;
  failTotal: number;
  hasMore: boolean;
  loading?: boolean;
  loadingMore?: boolean;
  filters: RunsFilterState;
  onChangeFilters: (next: RunsFilterState) => void;
  onRefresh: () => void;
  onLoadMore: () => void;
  onCleared: (pluginId: string) => Promise<void>;
  onViewLog: (run: RunRecord) => void;
  onOpenPlugins?: () => void;
}

const STATUS_OPTS = [
  { value: '', label: '全部状态' },
  { value: 'ok', label: '仅看成功' },
  { value: 'fail', label: '仅看失败' },
];

const TRIGGER_OPTS = [
  { value: '', label: '全部触发源' },
  { value: 'cron', label: 'CRON 定时' },
  { value: 'web', label: 'WEB 控制台' },
  { value: 'ntfy', label: 'NTFY 远程' },
];

function formatDuration(ms?: number): string {
  if (ms === undefined || ms === null) return '—';
  if (ms < 1000) return `${ms}MS`;
  return `${(ms / 1000).toFixed(ms >= 10_000 ? 1 : 2)}S`;
}

export function RunsPage({
  plugins,
  isAdmin,
  runs,
  total,
  okTotal,
  failTotal,
  hasMore,
  loading = false,
  loadingMore = false,
  filters,
  onChangeFilters,
  onRefresh,
  onLoadMore,
  onCleared,
  onViewLog,
  onOpenPlugins,
}: RunsPageProps) {
  const { confirm } = useDialog();
  const { toast } = useToast();
  const [clearing, setClearing] = useState(false);

  const filterOpts = useMemo(() => {
    const opts: { value: string; label: string }[] = [
      { value: '', label: '全部插件' },
      ...plugins.map(p => ({ value: p.id, label: p.name })),
    ];
    if (filters.pluginId && !plugins.some(p => p.id === filters.pluginId)) {
      opts.push({ value: filters.pluginId, label: filters.pluginId });
    }
    return opts;
  }, [plugins, filters.pluginId]);

  const selectedPlugin = useMemo(
    () => (filters.pluginId ? plugins.find(p => p.id === filters.pluginId) : undefined),
    [plugins, filters.pluginId],
  );

  const handleClear = async () => {
    if (runs.length === 0 || loading || clearing) return;
    const scopeLabel = selectedPlugin
      ? `插件「${selectedPlugin.name}」`
      : filters.pluginId
        ? `插件「${filters.pluginId}」`
        : '全部插件';
    const ok = await confirm({
      title: filters.pluginId ? `清空${scopeLabel}的运行日志？` : '清空全部运行日志？',
      message: filters.pluginId
        ? `将永久删除${scopeLabel}的所有历史运行记录，其他插件的日志不受影响，操作不可恢复。`
        : '将永久删除全部插件的所有历史运行记录，操作不可恢复。',
      confirmLabel: '确认清空',
      danger: true,
    });
    if (!ok) return;
    setClearing(true);
    try {
      const res = await protocolApi.clearRuns(filters.pluginId);
      toast(`已清空 ${res.deleted} 条运行日志`);
      await onCleared(filters.pluginId);
    } catch (e) {
      toast(`清空失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setClearing(false);
    }
  };

  const okCount = okTotal;
  const failCount = failTotal;
  const activePlugins = useMemo(() => plugins.filter(p => p.enabled && !p.load_error).length, [plugins]);
  const hasActiveFilters = Boolean(
    filters.pluginId || filters.status || filters.trigger || filters.q.trim(),
  );

  return (
    <section className="ef-anim-page w-full flex flex-col gap-4">
      <HeroBanner
        kicker="SECTOR 02 // EXECUTION LOGS"
        title="TELEMETRY // 运行遥测记录"
        desc="追踪定时排程、终端操作与远程指令的执行耗时及完整输出日志。"
        actions={
          <>
            <Button variant="outline" onClick={onRefresh}>
              ↻ 刷新记录
            </Button>
            {isAdmin && (
              <Button
                variant="danger"
                disabled={runs.length === 0 || loading || clearing}
                onClick={() => void handleClear()}
              >
                {clearing ? '清空中...' : '清空日志'}
              </Button>
            )}
          </>
        }
      />

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <KpiCard
          label="TOTAL // 记录总数"
          value={total}
          tone="default"
          sub={`当前已加载 ${runs.length} 条`}
        />
        <KpiCard
          label="SUCCESS // 执行成功"
          value={okCount}
          tone={okCount > 0 ? 'ok' : 'default'}
          sub="返回正常状态次数"
        />
        <KpiCard
          label="FAILED // 异常失败"
          value={failCount}
          tone={failCount > 0 ? 'danger' : 'default'}
          sub="需排查详情的异常数"
        />
        <KpiCard
          label="MODULES // 启用插件"
          value={`${activePlugins} / ${plugins.length}`}
          tone="default"
          sub="参与调度的协议模块"
        />
      </div>

      {/* Unified Search & Filter Toolbar */}
      <div className="bg-[var(--surface)] border border-[var(--border)] p-3 flex flex-col gap-2.5">
        <div className="flex items-center gap-2.5 flex-wrap">
          <SearchBar
            value={filters.q}
            onChange={v => onChangeFilters({ ...filters, q: v })}
            placeholder="搜索动作、摘要或日志关键词..."
            clearLabel="清空日志搜索"
          />
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <Dropdown
            size="sm"
            active={Boolean(filters.pluginId)}
            options={filterOpts}
            value={filters.pluginId}
            onChange={v => onChangeFilters({ ...filters, pluginId: v })}
          />
          <Dropdown
            size="sm"
            active={Boolean(filters.status)}
            options={STATUS_OPTS}
            value={filters.status}
            onChange={v => onChangeFilters({ ...filters, status: v })}
          />
          <Dropdown
            size="sm"
            active={Boolean(filters.trigger)}
            options={TRIGGER_OPTS}
            value={filters.trigger}
            onChange={v => onChangeFilters({ ...filters, trigger: v })}
          />
          <Button
            size="sm"
            variant="outline"
            className="ml-auto"
            disabled={!(filters.pluginId || filters.status || filters.trigger || filters.q)}
            onClick={() => onChangeFilters({ pluginId: '', status: '', trigger: '', q: '' })}
          >
            重置筛选
          </Button>
        </div>
      </div>

      <div className="bg-[var(--surface)] border border-[var(--border-strong)] shadow-[var(--card-shadow)]">
        <div className="hidden md:grid grid-cols-[160px_145px_96px_74px_76px_1fr_80px] items-center gap-3 px-4 py-3 bg-[var(--panel-head-bg)] text-[var(--panel-head-fg)] border-b border-[var(--panel-head-border)] text-[12px] font-bold tracking-[0.03em]">
          <span>时间戳</span>
          <span>插件模块</span>
          <span>指令动作</span>
          <span>状态</span>
          <span>耗时</span>
          <span>触发源 / 摘要</span>
          <span>操作</span>
        </div>

        {runs.length === 0 ? (
          <div className="ef-anim-fade p-9 text-center text-[var(--text-2)] text-[13.5px] flex flex-col items-center gap-3">
            {loading ? (
              '正在加载运行记录...'
            ) : hasActiveFilters ? (
              '没有符合当前筛选条件的运行记录。'
            ) : (
              <>
                <span>尚无任何运行记录，执行插件任务后将在此生成遥测日志。</span>
                {onOpenPlugins && (
                  <Button variant="accent" size="sm" onClick={onOpenPlugins}>
                    前往插件管理
                  </Button>
                )}
              </>
            )}
          </div>
        ) : (
          <div
            className={`ef-anim-fade transition-opacity duration-150 ${
              loading ? 'opacity-60 pointer-events-none' : 'opacity-100'
            }`}
          >
            {runs.map((r, idx) => (
              <div
                key={`${r.id || ''}-${r.started_at}-${r.plugin_id}-${idx}`}
                className="grid grid-cols-[1fr_auto] md:grid-cols-[160px_145px_96px_74px_76px_1fr_80px] items-center gap-x-2.5 gap-y-1.5 md:gap-3 px-3.5 py-3 md:px-4 border-b border-[var(--border)] last:border-b-0 text-[13px] transition-colors hover:bg-[var(--surface-2)]"
              >
                <span className="ef-mono tabular-nums text-[12px] text-[var(--text-2)]">
                  {r.started_at}
                </span>
                <strong className="text-[var(--text)] truncate">
                  {r.plugin_name || r.plugin_id}
                </strong>
                <span className="ef-tag accent justify-self-start">
                  {(r.action || '').toUpperCase()}
                  {r.dry ? '·DRY' : ''}
                </span>
                <span className={`ef-tag justify-self-start ${r.ok ? 'ok' : 'err'}`}>
                  {r.ok ? 'OK' : 'FAIL'}
                </span>
                <span className="ef-mono tabular-nums text-[11.5px] text-[var(--text-3)]">
                  {formatDuration(r.duration_ms)}
                </span>
                <span
                  className="col-span-2 md:col-span-1 text-[var(--text-2)] whitespace-normal md:truncate break-words"
                  title={r.summary}
                >
                  [{(r.trigger || '').toUpperCase()}] {r.summary}
                </span>
                <Button variant="outline" size="sm" onClick={() => onViewLog(r)}>
                  详情
                </Button>
              </div>
            ))}

            {hasMore && (
              <div className="p-3 text-center border-t border-[var(--border)] bg-[var(--surface-2)]">
                <Button variant="outline" size="sm" disabled={loadingMore} onClick={onLoadMore}>
                  {loadingMore ? '加载中...' : `加载更多（已显示 ${runs.length} / ${total}）`}
                </Button>
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
