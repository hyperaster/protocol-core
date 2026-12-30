import { useState, type MouseEvent } from 'react';
import type { PluginInfo } from '../../api/types';
import { Button, Switch } from '../../components/endfield';

interface PluginCardProps {
  plugin: PluginInfo;
  index: number;
  canManage: boolean;
  onToggle: (plugin: PluginInfo, enabled: boolean) => void;
  onOpenConfig: (plugin: PluginInfo) => void;
  onOpenQuickMenu: (plugin: PluginInfo, anchor: HTMLElement) => void;
  onOpenRuns: (plugin: PluginInfo) => void;
  onUninstall: (plugin: PluginInfo) => void;
}

export function PluginCard({
  plugin: p,
  index,
  canManage,
  onToggle,
  onOpenConfig,
  onOpenQuickMenu,
  onOpenRuns,
  onUninstall,
}: PluginCardProps) {
  const [showLoadErr, setShowLoadErr] = useState(false);
  const lr = p.last_run || {};
  const rt = p.running_task;
  const statusTag = p.load_error ? (
    <span className="ef-tag err">LOAD ERR</span>
  ) : p.running ? (
    <span className="ef-tag warn ef-anim-pulse">
      RUNNING{rt?.action ? ` · ${rt.action.toUpperCase()}` : ''}
      {rt && rt.elapsed_sec > 0 ? ` ${rt.elapsed_sec}S` : ''}
    </span>
  ) : p.enabled ? (
    <span className="ef-tag ok">ONLINE</span>
  ) : (
    <span className="ef-tag">STANDBY</span>
  );

  const telBorder = lr.at
    ? lr.ok
      ? 'border-l-[var(--ok)]'
      : 'border-l-[var(--danger)]'
    : 'border-l-[var(--border-strong)]';
  const lastText = lr.at
    ? `${lr.at} · [${(lr.action || 'RUN').toUpperCase()}] ${lr.summary || ''}`
    : '尚未运行';

  const topicMode = p.topic_mode || 'default';
  const topicCls = topicMode === 'custom' ? 'ok' : topicMode === 'unified' ? 'accent' : '';
  const topicSuffix = topicMode === 'custom' ? ' · 独立' : topicMode === 'unified' ? ' · 统合' : ' · 默认';

  const handleQuickClick = (e: MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    onOpenQuickMenu(p, e.currentTarget);
  };

  return (
    <article
      className={`ef-chamfer-card relative bg-[var(--surface)] border border-[var(--border)] shadow-[var(--card-shadow)] flex flex-col transition-[border-color,transform] duration-150 hover:border-[var(--accent-ui)] hover:-translate-y-0.5 min-w-0 ${
        p.enabled ? '' : 'opacity-75'
      }`}
    >
      {/* Card Header */}
      <div className="ef-prts-mask relative flex items-start md:items-center justify-between gap-3 px-3.5 py-3 md:px-5 md:py-4 bg-[var(--surface-2)] border-b border-[var(--border)] overflow-hidden">
        <div className="ef-brand relative z-[1] flex items-center gap-3 flex-1 min-w-0">
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-[15px] md:text-[16.5px] font-extrabold text-[var(--text)] break-words">
                {p.name}
              </span>
              <span className="ef-tag">V{p.version}</span>
              {statusTag}
            </div>
            <div className="ef-mono text-[11px] text-[var(--text-3)] mt-0.5 break-all leading-snug">
              MOD-{String(index + 1).padStart(2, '0')} // {p.id} · CMD {p.command_prefix}
            </div>
          </div>
        </div>
        {canManage && (
          <Switch
            checked={p.enabled}
            onCheckedChange={checked => onToggle(p, checked)}
            title="启用或停用插件"
            className="relative z-[1]"
          />
        )}
      </div>

      {/* Card Body */}
      <div className="px-3.5 py-3.5 md:px-5 md:py-4 flex flex-col gap-3 flex-1 min-w-0">
        <p
          className="m-0 text-[13.5px] text-[var(--text-2)] leading-[21px] h-[42px] line-clamp-2 overflow-hidden break-words"
          title={p.description}
        >
          {p.description}
        </p>

        {p.load_error && (
          <div className="bg-[var(--danger-bg)] border border-[var(--danger)] px-3 py-2 flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="ef-mono text-[11.5px] font-bold text-[var(--danger)] truncate">
                加载失败：{p.load_error.split('\n')[0]}
              </span>
              <button
                type="button"
                onClick={() => setShowLoadErr(v => !v)}
                className="ef-pressable ef-mono text-[10.5px] font-bold px-1.5 py-0.5 border border-[var(--danger)] text-[var(--danger)] bg-transparent cursor-pointer shrink-0"
              >
                {showLoadErr ? '收起堆栈' : '查看堆栈'}
              </button>
            </div>
            {showLoadErr && (
              <pre className="m-0 ef-mono text-[11px] text-[var(--danger)] whitespace-pre-wrap break-all max-h-[160px] overflow-y-auto pt-1 border-t border-[var(--danger)]/30">
                {p.load_error}
              </pre>
            )}
          </div>
        )}

        <div className="mt-auto flex flex-col gap-2.5 min-w-0">
          <div className="flex gap-1.5 md:gap-2 flex-wrap">
            <span className="ef-tag accent whitespace-normal break-words leading-snug">
              CRON {p.cron}
            </span>
            {p.cron_valid === false && p.enabled && p.cron_enabled ? (
              <span className="ef-tag err whitespace-normal break-words leading-snug">
                CRON INVALID
              </span>
            ) : p.next_run ? (
              <span className="ef-tag whitespace-normal break-words leading-snug">
                NEXT {p.next_run}
              </span>
            ) : (
              <span className="ef-tag">CRON PAUSED</span>
            )}
            <span className={`ef-tag ${topicCls} whitespace-normal break-words leading-snug`}>
              TOPIC {p.effective_topic || '未配置'}
              {topicSuffix}
            </span>
            <span className="ef-tag">{p.builtin ? 'BUILTIN' : 'CUSTOM'}</span>
          </div>

          <div
            className={`bg-[var(--surface-2)] border border-[var(--border)] border-l-[3px] ${telBorder} px-3 py-2 text-[12.5px] text-[var(--text-2)] flex flex-col md:flex-row md:items-center justify-between gap-1.5 md:gap-2.5 min-w-0`}
          >
            <span
              className="whitespace-normal md:truncate break-words leading-snug min-w-0"
              title={lastText}
            >
              {lastText}
            </span>
            {lr.at && (
              <span className={`ef-tag shrink-0 self-start md:self-center ${lr.ok ? 'ok' : 'err'}`}>
                {lr.ok ? 'OK' : 'FAIL'}
              </span>
            )}
          </div>
        </div>
      </div>

      {/* Card Footer */}
      <div className="flex items-center gap-2 px-3.5 py-2.5 md:px-5 md:py-3 border-t border-[var(--border)] bg-[color-mix(in_srgb,var(--surface-2)_60%,transparent)] flex-wrap">
        {canManage && (
          <>
            <Button variant="accent" size="sm" onClick={() => onOpenConfig(p)}>
              ⚙ 参数配置
            </Button>
            <Button variant="outline" size="sm" onClick={handleQuickClick}>
              ▶ 快捷操作 ▾
            </Button>
          </>
        )}
        <Button variant="outline" size="sm" onClick={() => onOpenRuns(p)}>
          日志
        </Button>
        {canManage && !p.builtin && (
          <Button
            variant="danger"
            size="sm"
            className="ml-auto"
            onClick={() => onUninstall(p)}
          >
            卸载
          </Button>
        )}
      </div>
    </article>
  );
}
