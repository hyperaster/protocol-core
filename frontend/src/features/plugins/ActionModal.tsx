import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { protocolApi } from '../../api/client';
import type { PluginInfo } from '../../api/types';
import { Button, Dropdown, Modal, Switch, useToast } from '../../components/endfield';
import { copyToClipboard } from '../../utils/clipboard';

interface ActionModalProps {
  plugin: PluginInfo | null;
  initialActionId: string | null;
  onClose: () => void;
  onExecuted: () => Promise<void>;
}

export function ActionModal({
  plugin,
  initialActionId,
  onClose,
  onExecuted,
}: ActionModalProps) {
  const { toast } = useToast();
  const [selectedAction, setSelectedAction] = useState('');
  const [dry, setDry] = useState(false);
  const [argText, setArgText] = useState('');
  const [status, setStatus] = useState('');
  const [output, setOutput] = useState('选择上方指令立即执行...');
  const [running, setRunning] = useState(false);
  const runningRef = useRef(false);
  const argInputRef = useRef<HTMLInputElement>(null);
  const reqSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const actions = useMemo(() => plugin?.actions || [], [plugin]);
  const currentAct = useMemo(
    () => actions.find(a => a.id === selectedAction) || actions[0],
    [actions, selectedAction],
  );

  const handleClose = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    reqSeqRef.current += 1;
    runningRef.current = false;
    setRunning(false);
    onClose();
  }, [onClose]);

  const triggerAction = useCallback(
    async (p: PluginInfo, actionId: string, args: string[], isDry: boolean) => {
      if (runningRef.current) return;
      runningRef.current = true;
      const seq = ++reqSeqRef.current;
      abortRef.current?.abort();
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      setRunning(true);
      setStatus('EXECUTING...');
      setOutput(
        `> ${p.command_prefix} ${actionId} ${args.join(' ')} ${isDry ? '--dry' : ''}\n执行中，请稍候...`,
      );
      try {
        const res = await protocolApi.runPluginAction(p.id, actionId, args, isDry, ctrl.signal);
        if (reqSeqRef.current !== seq || ctrl.signal.aborted) return;
        const run = res.run;
        setStatus(`${run.ok ? 'OK' : 'FAIL'} · ${run.duration_ms ?? 0} MS`);
        setOutput(run.output || run.summary || '（无输出）');
        void onExecuted();
      } catch (e) {
        if (reqSeqRef.current !== seq || ctrl.signal.aborted) return;
        setStatus('ERROR');
        setOutput(e instanceof Error ? e.message : String(e));
      } finally {
        if (abortRef.current === ctrl) abortRef.current = null;
        if (reqSeqRef.current === seq) {
          runningRef.current = false;
          setRunning(false);
        }
      }
    },
    [onExecuted],
  );

  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    reqSeqRef.current += 1;
    runningRef.current = false;
    setRunning(false);
    if (!plugin) return;

    const list = plugin.actions || [];
    const matchedInitial = Boolean(initialActionId && list.some(a => a.id === initialActionId));
    const targetId = matchedInitial && initialActionId ? initialActionId : list[0]?.id || '';
    setSelectedAction(targetId);
    setDry(false);
    setArgText('');
    setStatus('');
    setOutput('选择上方指令立即执行...');

    let focusTimer: number | null = null;
    const target = list.find(a => a.id === targetId);
    if (matchedInitial && target) {
      if (target.arg_hint) {
        focusTimer = window.setTimeout(() => argInputRef.current?.focus(), 60);
      } else {
        void triggerAction(plugin, target.id, [], false);
      }
    }

    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
      reqSeqRef.current += 1;
      if (focusTimer !== null) window.clearTimeout(focusTimer);
    };
  }, [plugin, initialActionId, triggerAction]);

  const dropdownOpts = useMemo(
    () =>
      actions.map(a => ({
        value: a.id,
        label: `${a.label}（${plugin?.command_prefix || ''} ${a.id}${a.arg_hint ? ' ' + a.arg_hint : ''}）`,
      })),
    [actions, plugin],
  );

  const runCurrent = () => {
    if (!plugin || !currentAct || running || runningRef.current) return;
    const args = currentAct.arg_hint && argText.trim() ? argText.trim().split(/\s+/) : [];
    void triggerAction(plugin, currentAct.id, args, dry);
  };

  return (
    <Modal
      open={Boolean(plugin)}
      onClose={handleClose}
      size="md"
      kicker="TACTICAL DISPATCH"
      title={plugin ? `${plugin.name} // 快捷操作` : '快捷操作'}
      sub={plugin ? `COMMAND PREFIX: ${plugin.command_prefix}（支持手机 NTFY 远程触发）` : undefined}
      headRight={
        <div className="inline-flex items-center gap-2 text-[12px] font-bold text-[var(--text-2)] whitespace-nowrap">
          <span>演练 (DRY)</span>
          <Switch checked={dry} onCheckedChange={setDry} title="启用演练模式" />
        </div>
      }
      footer={
        <>
          <div className="flex-1" />
          <Button variant="outline" onClick={handleClose}>
            关闭
          </Button>
        </>
      }
    >
      <div className="flex flex-col sm:flex-row sm:items-center gap-2.5">
        <div className="flex-1 min-w-0">
          <Dropdown
            options={dropdownOpts}
            value={selectedAction}
            onChange={val => {
              if (runningRef.current) return;
              setSelectedAction(val);
              setArgText('');
            }}
          />
        </div>
        <Button variant="accent" disabled={running || !currentAct} onClick={runCurrent}>
          ▶ 执行指令
        </Button>
      </div>

      {currentAct?.description && (
        <div className="text-[12px] text-[var(--text-2)] px-3 py-2 bg-[var(--surface-2)] border border-[var(--border)] leading-relaxed">
          {currentAct.description}
        </div>
      )}

      {currentAct?.arg_hint && (
        <div className="bg-[var(--surface)] border border-[var(--border-strong)] p-3 flex flex-col gap-2">
          <label className="text-[12.5px] font-bold text-[var(--text)]">
            {currentAct.label} · 参数
          </label>
          <div className="flex gap-2">
            <input
              ref={argInputRef}
              type="text"
              value={argText}
              disabled={running}
              onChange={e => setArgText(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  runCurrent();
                }
              }}
              className="flex-1 min-w-0 h-[36px] px-3 border border-[var(--border-strong)] bg-[var(--surface-2)] text-[var(--text)] text-[13px] outline-none focus:border-[var(--accent-ui)]"
            />
            <Button variant="accent" disabled={running} onClick={runCurrent}>
              执行
            </Button>
          </div>
          <div className="text-[11.5px] text-[var(--text-2)]">
            参数格式：{currentAct.arg_hint}
          </div>
        </div>
      )}

      <div>
        <div className="flex justify-between items-center ef-mono text-[11px] font-bold text-[var(--text-3)] mb-1.5">
          <span>STDOUT // EXECUTION OUTPUT</span>
          <div className="flex items-center gap-2">
            <span className="text-[var(--text-2)]">{status}</span>
            {output && output !== '选择上方指令立即执行...' && (
              <button
                type="button"
                onClick={async () => {
                  const ok = await copyToClipboard(output);
                  toast(ok ? '已复制输出内容' : '当前浏览器不支持复制');
                }}
                className="ef-pressable px-1.5 py-0.5 text-[10px] font-bold border border-[var(--border-strong)] bg-[var(--surface-2)] text-[var(--text-2)] hover:text-[var(--text)] hover:border-[var(--accent-ui)] cursor-pointer"
              >
                复制输出
              </button>
            )}
          </div>
        </div>
        <pre className="m-0 p-3.5 border border-[var(--border-strong)] bg-[var(--surface)] text-[var(--text)] ef-mono text-[12.5px] leading-relaxed whitespace-pre-wrap break-words max-h-[300px] overflow-y-auto overscroll-contain">
          {output}
        </pre>
      </div>
    </Modal>
  );
}
