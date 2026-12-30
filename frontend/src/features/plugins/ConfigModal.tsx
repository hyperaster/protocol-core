import { useEffect, useMemo, useRef, useState } from 'react';
import { protocolApi } from '../../api/client';
import type { HubSettings, PluginInfo, SchemaFieldSpec } from '../../api/types';
import { Button, Dropdown, Field, Modal, Panel, PrefRow, Switch, useDialog, useToast } from '../../components/endfield';

interface ConfigModalProps {
  plugin: PluginInfo | null;
  settings: HubSettings | null;
  onClose: () => void;
  onSaved: () => Promise<void>;
  onDirtyChange?: (dirty: boolean) => void;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

const CRON_PRESETS: Array<{ label: string; expr: string }> = [
  { label: '每小时', expr: '0 * * * *' },
  { label: '每 6 小时', expr: '0 */6 * * *' },
  { label: '每天 09:00', expr: '0 9 * * *' },
];

const OPTIONAL_SUFFIX_RE = /\s*[（(]可选[）)]\s*$/;
const INT_RE = /^[+-]?\d+$/;

function parseFieldLabel(spec: SchemaFieldSpec, key: string): { text: string; optional: boolean } {
  const raw = String(spec.description || key).trim();
  const hasSuffix = OPTIONAL_SUFFIX_RE.test(raw);
  return {
    text: hasSuffix ? raw.replace(OPTIONAL_SUFFIX_RE, '').trim() : raw,
    optional: Boolean(spec.optional) || hasSuffix,
  };
}

export function ConfigModal({ plugin, settings, onClose, onSaved, onDirtyChange }: ConfigModalProps) {
  const { toast } = useToast();
  const { confirm } = useDialog();
  const [baseline, setBaseline] = useState<PluginInfo | null>(null);
  const [mode, setMode] = useState<'form' | 'json'>('form');
  const [cronEnabled, setCronEnabled] = useState(false);
  const [cronExpr, setCronExpr] = useState('0 9 * * *');
  const [cronPreview, setCronPreview] = useState<{ ok: boolean; text: string; upcoming: string[] }>({
    ok: true,
    text: '',
    upcoming: [],
  });
  const [topicEnabled, setTopicEnabled] = useState(false);
  const [topicName, setTopicName] = useState('');
  const [values, setValues] = useState<Record<string, unknown>>({});
  const [jsonText, setJsonText] = useState('{}');
  const [saving, setSaving] = useState(false);
  const opSeqRef = useRef(0);
  const activePluginIdRef = useRef(plugin?.id || '');
  activePluginIdRef.current = plugin?.id || '';

  useEffect(() => {
    opSeqRef.current += 1;
    setSaving(false);
    if (!plugin) {
      setBaseline(null);
      return;
    }
    setBaseline(plugin);
    setMode('form');
    setCronEnabled(Boolean(plugin.cron_enabled));
    setCronExpr(plugin.cron || '0 9 * * *');
    setTopicEnabled(Boolean(plugin.notify_topic_enabled));
    setTopicName(plugin.notify_topic || '');
    const initCfg = { ...(plugin.config || {}) };
    setValues(initCfg);
    setJsonText(JSON.stringify(initCfg, null, 2));
  }, [plugin]);

  const isDirty = useMemo(() => {
    if (!plugin || !baseline) return false;
    if (cronEnabled !== Boolean(baseline.cron_enabled)) return true;
    if (cronExpr.trim() !== (baseline.cron || '0 9 * * *')) return true;
    if (topicEnabled !== Boolean(baseline.notify_topic_enabled)) return true;
    if (topicName.trim() !== (baseline.notify_topic || '')) return true;
    const baseStr = JSON.stringify(baseline.config || {});
    if (mode === 'json') {
      try {
        return JSON.stringify(JSON.parse(jsonText || '{}')) !== baseStr;
      } catch {
        return true;
      }
    }
    return JSON.stringify(values) !== baseStr;
  }, [plugin, baseline, cronEnabled, cronExpr, topicEnabled, topicName, mode, jsonText, values]);

  useEffect(() => {
    onDirtyChange?.(isDirty);
    return () => onDirtyChange?.(false);
  }, [isDirty, onDirtyChange]);

  useEffect(() => {
    if (!isDirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [isDirty]);

  const requestClose = async () => {
    if (isDirty) {
      const ok = await confirm({
        title: '放弃未保存的插件配置？',
        message: '当前配置弹窗中存在未保存的修改，关闭后这些修改将丢失。',
        confirmLabel: '放弃并关闭',
        danger: true,
      });
      if (!ok) return;
    }
    onClose();
  };

  useEffect(() => {
    if (!plugin) {
      setCronPreview({ ok: true, text: '', upcoming: [] });
      return;
    }
    if (!cronEnabled) {
      setCronPreview({ ok: true, text: 'PAUSED // 定时排程未启用', upcoming: [] });
      return;
    }
    const ctrl = new AbortController();
    setCronPreview(prev => ({ ...prev, ok: true, text: '', upcoming: [] }));
    const timer = window.setTimeout(() => {
      protocolApi
        .previewCron(cronExpr, ctrl.signal)
        .then(res => {
          if (ctrl.signal.aborted) return;
          const upcoming = res.ok ? (res.next_runs && res.next_runs.length ? res.next_runs : res.next_run ? [res.next_run] : []) : [];
          setCronPreview({
            ok: res.ok,
            text: res.ok ? `NEXT // ${res.next_run}` : `ERR // ${res.error}`,
            upcoming,
          });
        })
        .catch(() => {});
    }, 200);
    return () => {
      window.clearTimeout(timer);
      ctrl.abort();
    };
  }, [plugin, cronExpr, cronEnabled]);

  const groups = useMemo(() => {
    const map = new Map<string, [string, SchemaFieldSpec][]>();
    Object.entries(plugin?.schema || {}).forEach(([k, spec]) => {
      const g = String(spec.group || '常规设置');
      if (!map.has(g)) map.set(g, []);
      map.get(g)!.push([k, spec]);
    });
    return Array.from(map.entries());
  }, [plugin]);

  const topicPreview = useMemo(() => {
    if (!plugin) return { text: '', color: 'var(--text-2)' };
    const globalTopic = settings?.ntfy?.notify_topic || plugin.global_topic || '未配置';
    const unified = Boolean(settings?.ntfy?.unified_notify ?? plugin.unified_notify);
    const custom = topicName.trim();
    if (unified) return { text: `全局统合接管 -> ${globalTopic}`, color: 'var(--warn)' };
    if (topicEnabled && custom) return { text: `生效 -> ${custom}（独立/分组）`, color: 'var(--ok)' };
    return { text: `跟随全局默认 -> ${globalTopic}`, color: 'var(--text-2)' };
  }, [plugin, settings, topicEnabled, topicName]);

  const switchMode = (next: 'form' | 'json') => {
    if (next === mode) return;
    if (next === 'json') {
      setJsonText(JSON.stringify(values, null, 2));
      setMode('json');
    } else {
      try {
        const parsed: unknown = JSON.parse(jsonText || '{}');
        if (!isPlainObject(parsed)) {
          toast('JSON 顶层必须是对象（不能是数组、NULL 或基本类型）');
          return;
        }
        setValues(parsed);
        setMode('form');
      } catch {
        toast('JSON 格式有误，请修正后再切换');
      }
    }
  };

  const setFieldVal = (key: string, val: unknown) => {
    setValues(prev => ({ ...prev, [key]: val }));
  };

  const handleSave = async () => {
    if (!plugin) return;
    let finalCfg: Record<string, unknown>;
    if (mode === 'json') {
      try {
        const parsed: unknown = JSON.parse(jsonText || '{}');
        if (!isPlainObject(parsed)) {
          toast('JSON 顶层必须是对象（不能是数组、NULL 或基本类型）');
          return;
        }
        finalCfg = parsed;
      } catch {
        toast('JSON 语法错误，无法保存');
        return;
      }
    } else {
      finalCfg = {};
      let validationError = '';
      for (const [k, spec] of Object.entries(plugin.schema || {})) {
        const raw = values[k] !== undefined ? values[k] : spec.default;
        const t = (spec.type || 'string').toLowerCase();
        const label = `配置项「${k}」`;
        if (t === 'bool') {
          if (typeof raw === 'boolean') {
            finalCfg[k] = raw;
          } else if (raw === 0 || raw === 1) {
            finalCfg[k] = Boolean(raw);
          } else {
            const text = String(raw ?? '').trim().toLowerCase();
            if (['1', 'true', 'yes', 'on', 'y'].includes(text)) finalCfg[k] = true;
            else if (['0', 'false', 'no', 'off', 'n'].includes(text)) finalCfg[k] = false;
            else validationError ||= `${label}需要布尔值`;
          }
        } else if (t === 'int' || (t === 'select' && typeof spec.default === 'number')) {
          const text = raw === null || raw === undefined ? '' : String(raw).trim();
          const intVal = INT_RE.test(text) ? Number(text) : NaN;
          if (!Number.isSafeInteger(intVal)) {
            validationError ||= `${label}需要整数`;
            continue;
          }
          if (spec.min !== undefined && intVal < Number(spec.min)) {
            validationError ||= `${label}不能小于 ${spec.min}`;
            continue;
          }
          if (spec.max !== undefined && intVal > Number(spec.max)) {
            validationError ||= `${label}不能大于 ${spec.max}`;
            continue;
          }
          if (t === 'select' && Array.isArray(spec.options) && spec.options.length > 0) {
            const numericOptions = spec.options
              .map(o => String(o).trim())
              .filter(o => INT_RE.test(o))
              .map(Number);
            if (numericOptions.length > 0 && !numericOptions.includes(intVal)) {
              validationError ||= `${label}必须为以下选项之一：${spec.options.join(' / ')}`;
              continue;
            }
          }
          finalCfg[k] = intVal;
        } else if (t === 'select') {
          const text = String(raw ?? '').trim();
          if (
            Array.isArray(spec.options) &&
            spec.options.length > 0 &&
            !spec.options.some(o => String(o) === text)
          ) {
            validationError ||= `${label}必须为以下选项之一：${spec.options.join(' / ')}`;
            continue;
          }
          finalCfg[k] = text;
        } else {
          finalCfg[k] = String(raw ?? '').trim();
        }
      }
      if (validationError) {
        toast(validationError);
        return;
      }
      // Preserve any extra keys not in schema
      Object.entries(values).forEach(([k, v]) => {
        if (!(k in finalCfg)) finalCfg[k] = v;
      });
    }

    const normalizedTopic = topicName.trim();
    if (
      normalizedTopic &&
      (/\s/.test(normalizedTopic) || normalizedTopic.includes('/') || normalizedTopic.includes('..'))
    ) {
      toast('推送话题不能包含空格、斜杠 / 或 ..');
      return;
    }

    const targetId = plugin.id;
    const seq = ++opSeqRef.current;
    setSaving(true);
    try {
      await protocolApi.updatePlugin(targetId, {
        cron_enabled: cronEnabled,
        cron: cronExpr.trim(),
        notify_topic_enabled: topicEnabled,
        notify_topic: normalizedTopic,
        config: finalCfg,
        replace_config: mode === 'json',
      });
      if (seq !== opSeqRef.current || activePluginIdRef.current !== targetId) return;
      toast('CONFIG APPLIED // 配置已保存并热生效');
      onClose();
      await onSaved();
    } catch (e) {
      if (seq !== opSeqRef.current || activePluginIdRef.current !== targetId) return;
      toast(`保存失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      if (seq === opSeqRef.current) setSaving(false);
    }
  };

  const handleReset = async () => {
    if (!plugin) return;
    const ok = await confirm({
      title: '恢复默认配置',
      message: `将把「${plugin.name}」的全部参数与定时表达式恢复为默认值，已修改的凭证将被清空。`,
      confirmLabel: '确认恢复',
      danger: true,
    });
    if (!ok) return;
    const targetId = plugin.id;
    const seq = ++opSeqRef.current;
    try {
      const res = await protocolApi.resetPlugin(targetId);
      if (seq !== opSeqRef.current || activePluginIdRef.current !== targetId) return;
      const updated = res.plugin;
      const nextCfg = { ...(updated.config || {}) };
      setBaseline(updated);
      setCronEnabled(Boolean(updated.cron_enabled));
      setCronExpr(updated.cron || '0 9 * * *');
      setTopicEnabled(Boolean(updated.notify_topic_enabled));
      setTopicName(updated.notify_topic || '');
      setValues(nextCfg);
      setJsonText(JSON.stringify(nextCfg, null, 2));
      toast('已恢复默认配置');
      await onSaved();
    } catch (e) {
      if (seq !== opSeqRef.current || activePluginIdRef.current !== targetId) return;
      toast(`恢复失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  return (
    <Modal
      open={Boolean(plugin)}
      onClose={() => void requestClose()}
      size="lg"
      dismissOnBackdrop={false}
      kicker="MODULE CONFIGURATION"
      title={plugin ? `${plugin.name} // 参数配置` : '插件配置'}
      sub={plugin ? `ID: ${plugin.id} · COMMAND: ${plugin.command_prefix}` : undefined}
      headRight={
        <div className="inline-flex border border-[var(--border-strong)] bg-[var(--surface-2)]">
          <button
            type="button"
            onClick={() => switchMode('form')}
            className={`ef-pressable px-3 py-1.5 text-[12px] font-bold border-0 cursor-pointer ${
              mode === 'form'
                ? 'ef-active-accent bg-[var(--accent-ui)] text-[var(--accent-ui-ink)]'
                : 'bg-transparent text-[var(--text-2)]'
            }`}
          >
            可视化表单
          </button>
          <button
            type="button"
            onClick={() => switchMode('json')}
            className={`ef-pressable px-3 py-1.5 text-[12px] font-bold border-0 cursor-pointer ${
              mode === 'json'
                ? 'ef-active-accent bg-[var(--accent-ui)] text-[var(--accent-ui-ink)]'
                : 'bg-transparent text-[var(--text-2)]'
            }`}
          >
            JSON 代码
          </button>
        </div>
      }
      footer={
        <>
          <Button variant="danger" disabled={saving} onClick={handleReset}>
            恢复默认
          </Button>
          <div className="flex-1" />
          <Button variant="outline" onClick={() => void requestClose()}>
            取消
          </Button>
          <Button variant="accent" disabled={saving} onClick={handleSave}>
            {saving ? '保存中...' : 'APPLY // 保存'}
          </Button>
        </>
      }
    >
      {mode === 'json' ? (
        <textarea
          value={jsonText}
          onChange={e => setJsonText(e.target.value)}
          spellCheck={false}
          className="ef-anim-fade w-full min-h-[340px] p-3.5 border border-[var(--border-strong)] bg-[var(--surface)] text-[var(--text)] ef-mono text-[13px] leading-relaxed resize-y outline-none focus:border-[var(--accent-ui)]"
        />
      ) : groups.length === 0 ? (
        <div className="ef-anim-fade p-6 text-center text-[var(--text-2)] border border-dashed border-[var(--border-strong)] bg-[var(--surface)]">
          该插件无自定义参数项
        </div>
      ) : (
        <div className="ef-anim-fade flex flex-col gap-4">
          {groups.map(([gName, entries], idx) => (
            <Panel
              key={gName}
              idx={String(idx + 1).padStart(2, '0')}
              title={gName}
              tag={`${entries.length} ${entries.length === 1 ? 'ITEM' : 'ITEMS'}`}
              bodyClassName="p-4 flex flex-col gap-3.5"
            >
              {entries.map(([key, spec]) => {
                const rawVal = values[key] !== undefined ? values[key] : spec.default;
                const t = String(spec.type || 'string').toLowerCase();
                const parsed = parseFieldLabel(spec, key);
                const labelNode = (
                  <>
                    <span>{parsed.text}</span>
                    <span className="ef-tag">{key}</span>
                  </>
                );

                if (t === 'bool') {
                  return (
                    <PrefRow
                      key={key}
                      title={labelNode}
                      desc={spec.hint}
                      control={
                        <Switch
                          checked={Boolean(rawVal)}
                          onCheckedChange={checked => setFieldVal(key, checked)}
                        />
                      }
                    />
                  );
                }

                if (t === 'select') {
                  const rawOptions = Array.isArray(spec.options) ? spec.options : [];
                  const rawLabels = Array.isArray(spec.labels) ? spec.labels : [];
                  const opts = rawOptions.map((o, i) => ({
                    value: String(o),
                    label: String(rawLabels[i] ?? o),
                  }));
                  const curVal = String(rawVal ?? '');
                  if (curVal && !opts.some(o => o.value === curVal)) {
                    opts.unshift({ value: curVal, label: `${curVal}（当前值）` });
                  }
                  return (
                    <div key={key} className="flex flex-col gap-1.5 min-w-0">
                      <label className="text-[12.5px] font-bold text-[var(--text)] flex items-center gap-2 flex-wrap">
                        {labelNode}
                        {parsed.optional && (
                          <span className="px-1.5 py-[2px] ef-mono text-[9.5px] leading-none font-bold bg-[var(--surface-3)] text-[var(--text-3)] border border-[var(--border-strong)]">
                            可选
                          </span>
                        )}
                      </label>
                      <Dropdown
                        options={opts}
                        value={String(rawVal ?? '')}
                        onChange={v =>
                          setFieldVal(
                            key,
                            typeof spec.default === 'number' ? Number.parseInt(v, 10) || 0 : v,
                          )
                        }
                      />
                      {spec.hint && (
                        <div className="text-[11.5px] text-[var(--text-2)]">{spec.hint}</div>
                      )}
                    </div>
                  );
                }

                if (t === 'password') {
                  return (
                    <Field
                      key={key}
                      label={labelNode}
                      optional={parsed.optional}
                      passwordToggle
                      value={String(rawVal ?? '')}
                      onChange={e => setFieldVal(key, e.target.value)}
                      hint={spec.hint}
                    />
                  );
                }

                if (t === 'int') {
                  return (
                    <Field
                      key={key}
                      label={labelNode}
                      optional={parsed.optional}
                      type="number"
                      min={spec.min}
                      max={spec.max}
                      value={String(rawVal ?? 0)}
                      onChange={e => {
                        const raw = e.target.value;
                        if (raw === '') {
                          setFieldVal(key, '');
                          return;
                        }
                        const num = Number(raw);
                        setFieldVal(key, Number.isFinite(num) ? num : raw);
                      }}
                      hint={spec.hint}
                    />
                  );
                }

                return (
                  <Field
                    key={key}
                    label={labelNode}
                    optional={parsed.optional}
                    value={String(rawVal ?? '')}
                    onChange={e => setFieldVal(key, e.target.value)}
                    hint={spec.hint}
                  />
                );
              })}
            </Panel>
          ))}
        </div>
      )}

      {/* Framework-level Schedule & Topic Panel (always at bottom) */}
      <Panel
        idx={String((mode === 'form' ? groups.length : 0) + 1).padStart(2, '0')}
        title="SCHEDULE // 定时与话题"
        tag={cronEnabled ? 'SCHEDULED' : 'MANUAL'}
        tagTone={cronEnabled ? 'ok' : ''}
        bodyClassName="p-4 flex flex-col gap-3.5"
      >
        <div className="border border-[var(--border-strong)] border-l-4 border-l-[var(--accent-ui)] bg-[var(--surface-2)] px-3.5 py-3 flex flex-col gap-2">
          <div className="flex items-center gap-3 flex-wrap">
            <Switch checked={cronEnabled} onCheckedChange={setCronEnabled} />
            <span className="text-[13px] font-extrabold text-[var(--text)]">启用定时排程</span>
            <input
              type="text"
              value={cronExpr}
              onChange={e => setCronExpr(e.target.value)}
              className="w-[170px] h-[36px] px-3 border border-[var(--border-strong)] bg-[var(--surface)] text-[var(--text)] ef-mono text-[13px] font-bold outline-none focus:border-[var(--accent-ui)]"
            />
            <span
              className="ef-mono text-[12px] font-bold"
              style={{ color: cronPreview.ok ? 'var(--ok)' : 'var(--danger)' }}
            >
              {cronPreview.text}
            </span>
          </div>
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="text-[11px] text-[var(--text-3)] mr-0.5">快捷预设：</span>
            {CRON_PRESETS.map(pr => (
              <button
                key={pr.expr}
                type="button"
                onClick={() => setCronExpr(pr.expr)}
                className={`ef-pressable px-2 py-0.5 text-[11px] font-bold border cursor-pointer ${
                  cronExpr.trim() === pr.expr
                    ? 'ef-active-accent bg-[var(--accent-ui)] border-[var(--accent-ui)] text-[var(--accent-ui-ink)]'
                    : 'bg-[var(--surface)] border-[var(--border-strong)] text-[var(--text-2)] hover:text-[var(--text)]'
                }`}
              >
                {pr.label}
              </button>
            ))}
          </div>
          {cronPreview.ok && cronPreview.upcoming.length > 1 && (
            <div className="ef-mono text-[11px] text-[var(--text-3)]">
              后续触发：{cronPreview.upcoming.slice(1).join('  ·  ')}
            </div>
          )}
        </div>

        <div className="border border-[var(--border-strong)] border-l-4 border-l-[var(--accent-ui)] bg-[var(--surface-2)] px-3.5 py-3 flex flex-col gap-2">
          <div className="flex items-center gap-3 flex-wrap">
            <Switch checked={topicEnabled} onCheckedChange={setTopicEnabled} />
            <span className="text-[13px] font-extrabold text-[var(--text)]">独立推送话题</span>
            <input
              type="text"
              value={topicName}
              disabled={!topicEnabled}
              onChange={e => setTopicName(e.target.value)}
              className="w-[240px] max-w-full h-[36px] px-3 border border-[var(--border-strong)] bg-[var(--surface)] text-[var(--text)] ef-mono text-[13px] font-bold outline-none focus:border-[var(--accent-ui)] disabled:opacity-50 disabled:cursor-not-allowed"
            />
            <span className="text-[12px] font-bold" style={{ color: topicPreview.color }}>
              {topicPreview.text}
            </span>
          </div>
          <div className="text-[11.5px] text-[var(--text-2)]">
            <div>开启：按填写的话题名称独立或分组推送。</div>
            <div>关闭：跟随全局默认推送话题。</div>
          </div>
        </div>
      </Panel>
    </Modal>
  );
}
