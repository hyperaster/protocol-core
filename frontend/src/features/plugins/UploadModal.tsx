import { useEffect, useRef, useState } from 'react';
import { protocolApi } from '../../api/client';
import { Button, Modal, PrefRow, Switch, useToast } from '../../components/endfield';

interface UploadModalProps {
  open: boolean;
  onClose: () => void;
  onUploaded: () => Promise<void>;
}

const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

export function UploadModal({ open, onClose, onUploaded }: UploadModalProps) {
  const { toast } = useToast();
  const inputRef = useRef<HTMLInputElement>(null);
  const closeTimerRef = useRef<number | null>(null);
  const openRef = useRef(open);
  const mountedRef = useRef(true);
  const uploadAbortRef = useRef<AbortController | null>(null);
  openRef.current = open;
  const [file, setFile] = useState<File | null>(null);
  const [overwrite, setOverwrite] = useState(true);
  const [dragover, setDragover] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [result, setResult] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const uploadSeqRef = useRef(0);

  const clearCloseTimer = () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      uploadAbortRef.current?.abort();
      clearCloseTimer();
    };
  }, []);

  useEffect(() => {
    if (open) return;
    uploadSeqRef.current += 1;
    uploadAbortRef.current?.abort();
    uploadAbortRef.current = null;
    clearCloseTimer();
    setFile(null);
    setDragover(false);
    setOverwrite(true);
    setResult(null);
    setUploading(false);
    if (inputRef.current) inputRef.current.value = '';
  }, [open]);

  const handleClose = () => {
    uploadSeqRef.current += 1;
    uploadAbortRef.current?.abort();
    uploadAbortRef.current = null;
    clearCloseTimer();
    setFile(null);
    setDragover(false);
    setOverwrite(true);
    setResult(null);
    setUploading(false);
    if (inputRef.current) inputRef.current.value = '';
    onClose();
  };

  const pickFile = (f?: File | null) => {
    if (!f) return;
    const clearSelection = () => {
      setFile(null);
      setResult(null);
      if (inputRef.current) inputRef.current.value = '';
    };
    if (!f.name.toLowerCase().endsWith('.zip')) {
      toast('请选择 .ZIP 格式的插件压缩包');
      clearSelection();
      return;
    }
    if (f.size <= 0) {
      toast('插件压缩包不能为空文件');
      clearSelection();
      return;
    }
    if (f.size > MAX_UPLOAD_BYTES) {
      toast('插件压缩包不能超过 20 MB');
      clearSelection();
      return;
    }
    setFile(f);
    setResult(null);
  };

  const handleSubmit = async () => {
    if (!file) return;
    uploadAbortRef.current?.abort();
    const ctrl = new AbortController();
    uploadAbortRef.current = ctrl;
    const seq = ++uploadSeqRef.current;
    setUploading(true);
    setResult(null);
    try {
      const data = await protocolApi.uploadPluginZip(file, overwrite, ctrl.signal);
      if (!mountedRef.current || ctrl.signal.aborted) return;
      await onUploaded();
      if (
        seq !== uploadSeqRef.current ||
        !mountedRef.current ||
        !openRef.current ||
        ctrl.signal.aborted
      ) {
        return;
      }
      const p = data.plugin || {};
      toast(`插件 ${p.name || p.id} 已热装载`);
      setResult({
        kind: 'ok',
        text: `DEPLOYED // 已${data.replaced ? '更新覆盖' : '安装'}插件「${p.name || p.id}」(${p.id}, V${p.version || '1.0.0'}, ${data.files || 0} 个文件)`,
      });
      clearCloseTimer();
      closeTimerRef.current = window.setTimeout(handleClose, 900);
    } catch (e) {
      if (
        ctrl.signal.aborted ||
        seq !== uploadSeqRef.current ||
        !mountedRef.current ||
        !openRef.current
      ) {
        return;
      }
      setResult({
        kind: 'err',
        text: `INSTALL FAILED // ${e instanceof Error ? e.message : String(e)}`,
      });
      setUploading(false);
    } finally {
      if (uploadAbortRef.current === ctrl) uploadAbortRef.current = null;
    }
  };

  return (
    <Modal
      open={open}
      onClose={handleClose}
      size="md"
      kicker="PLUGIN DEPLOYMENT"
      title="UPLOAD // 上传插件包"
      sub="支持 .ZIP 压缩包（上限 20 MB），上传后自动校验结构并立即热装载。"
      footer={
        <>
          <div className="flex-1" />
          <Button variant="outline" onClick={handleClose}>
            取消
          </Button>
          <Button variant="accent" disabled={!file || uploading} onClick={handleSubmit}>
            {uploading ? '上传与校验中...' : '上传并安装'}
          </Button>
        </>
      }
    >
      <div
        role="button"
        tabIndex={0}
        onClick={() => inputRef.current?.click()}
        onKeyDown={e => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            inputRef.current?.click();
          }
        }}
        onDragEnter={e => {
          e.preventDefault();
          setDragover(true);
        }}
        onDragOver={e => {
          e.preventDefault();
          setDragover(true);
        }}
        onDragLeave={e => {
          e.preventDefault();
          setDragover(false);
        }}
        onDrop={e => {
          e.preventDefault();
          setDragover(false);
          pickFile(e.dataTransfer.files?.[0]);
        }}
        className={`border-2 border-dashed p-7 text-center cursor-pointer flex flex-col items-center gap-1.5 transition-colors ${
          dragover
            ? 'border-[var(--accent-ui)] bg-[var(--accent-dim)]'
            : 'border-[var(--border-strong)] bg-[var(--surface)] hover:border-[var(--accent-ui)] hover:bg-[var(--accent-dim)]'
        }`}
      >
        <input
          ref={inputRef}
          type="file"
          accept=".zip,application/zip"
          className="hidden"
          onChange={e => pickFile(e.target.files?.[0])}
        />
        <div className="ef-mono text-[10.5px] font-bold tracking-[0.12em] px-2 py-0.5 bg-[var(--panel-head-bg)] text-[var(--panel-head-fg)]">
          DROP .ZIP PACKAGE HERE
        </div>
        <div className="text-[14.5px] font-bold text-[var(--text)] mt-1 break-all">
          {file ? file.name : '点击选择或将 .ZIP 插件包拖拽到此处'}
        </div>
        <div className="text-[12px] text-[var(--text-2)]">
          {file
            ? `体积 ${formatBytes(file.size)} · 准备校验并热安装`
            : '支持根目录直接打包，或单层插件文件夹压缩打包'}
        </div>
      </div>

      <PrefRow
        title="覆盖同名插件"
        desc={
          <>
            <div>开启：更新升级已有插件时允许覆盖同名插件。</div>
            <div>关闭：同名插件将拒绝覆盖。</div>
          </>
        }
        control={<Switch checked={overwrite} onCheckedChange={setOverwrite} />}
      />

      {result && <div className={`ef-telemetry ${result.kind}`}>{result.text}</div>}

      <div className="ef-telemetry">
        <strong>压缩包必备文件：</strong>
        <br />
        1. <code>metadata.json</code>：声明插件标识、指令前缀与操作清单。
        <br />
        2. <code>plugin.py</code>：实现 <code>execute(ctx, action, args, dry)</code> 执行入口。
        <br />
        3. <code>_conf_schema.json</code>：可选，用于自动生成可视化参数配置表单。
      </div>
    </Modal>
  );
}
