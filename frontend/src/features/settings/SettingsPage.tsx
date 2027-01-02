import { useEffect, useMemo, useRef, useState } from 'react';
import { protocolApi } from '../../api/client';
import type {
  HubSettings,
  ListenerStatus,
  MailSecurity,
  NotifyChannel,
  PluginInfo,
  UserInfo,
} from '../../api/types';
import {
  Button,
  Field,
  HeroBanner,
  KpiCard,
  OptionGroup,
  Panel,
  PrefRow,
  Switch,
  useToast,
  type KpiTone,
} from '../../components/endfield';
import { UsersPanel } from './UsersPanel';

interface SettingsPageProps {
  currentUser: UserInfo;
  settings: HubSettings | null;
  listener: ListenerStatus | null;
  plugins: PluginInfo[];
  onSaved: (settings: HubSettings, listener: ListenerStatus) => Promise<void>;
  onCurrentUserUpdated: (user: UserInfo) => void;
  onListenerUpdated?: (listener: ListenerStatus) => void;
  onDirtyChange?: (dirty: boolean) => void;
}

export function SettingsPage({
  currentUser,
  settings,
  listener,
  plugins,
  onSaved,
  onCurrentUserUpdated,
  onListenerUpdated,
  onDirtyChange,
}: SettingsPageProps) {
  const { toast } = useToast();

  // ntfy & email & console settings
  const [notifyChannel, setNotifyChannel] = useState<NotifyChannel>('ntfy');
  const [ntfyHost, setNtfyHost] = useState('');
  const [ntfyBase, setNtfyBase] = useState('');
  const [ntfyToken, setNtfyToken] = useState('');
  const [notifyTopic, setNotifyTopic] = useState('');
  const [unifiedNotify, setUnifiedNotify] = useState(false);
  const [cronFailAlert, setCronFailAlert] = useState(true);
  const [consolePushNtfy, setConsolePushNtfy] = useState(false);
  const [mailTo, setMailTo] = useState('');
  const [mailRelayHost, setMailRelayHost] = useState('');
  const [mailFrom, setMailFrom] = useState('');
  const [mailSecurity, setMailSecurity] = useState<MailSecurity>('none');
  const [mailUsername, setMailUsername] = useState('');
  const [mailPassword, setMailPassword] = useState('');
  const [mailSubjectPrefix, setMailSubjectPrefix] = useState('[PROTOCOL HUB]');
  const [showAdvancedSmtp, setShowAdvancedSmtp] = useState(false);
  const [cmdEnabled, setCmdEnabled] = useState(false);
  const [cmdTopic, setCmdTopic] = useState('');
  const [cmdSecret, setCmdSecret] = useState('');
  const [saving, setSaving] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const touchedRef = useRef(false);

  const resetFromSettings = (s: HubSettings) => {
    const n = s.ntfy;
    setNotifyChannel(n.notify_channel === 'email' ? 'email' : 'ntfy');
    setNtfyBase(n.base || '');
    setNtfyHost(n.host || '');
    setNtfyToken(n.token || '');
    setNotifyTopic(n.notify_topic || '');
    setUnifiedNotify(Boolean(n.unified_notify));
    setCronFailAlert(n.cron_fail_alert !== false);
    setConsolePushNtfy(Boolean(s.ui?.console_push_ntfy));
    setMailTo(n.mail_to || '');
    setMailRelayHost(n.mail_relay_host || '');
    setMailFrom(n.mail_from || '');
    setMailSecurity(
      n.mail_security === 'starttls' || n.mail_security === 'ssl' ? n.mail_security : 'none',
    );
    setMailUsername(n.mail_username || '');
    setMailPassword(n.mail_password || '');
    setMailSubjectPrefix(n.mail_subject_prefix ?? '[PROTOCOL HUB]');
    setCmdEnabled(Boolean(n.cmd_enabled));
    setCmdTopic(n.cmd_topic || '');
    setCmdSecret(n.cmd_secret || '');
    touchedRef.current = false;
  };

  const applyField = <T,>(setter: (value: T) => void, value: T) => {
    touchedRef.current = true;
    setter(value);
  };

  useEffect(() => {
    if (!settings || touchedRef.current) return;
    resetFromSettings(settings);
  }, [settings]);

  const dirty = useMemo(() => {
    if (!settings) return false;
    const n = settings.ntfy;
    return (
      notifyChannel !== (n.notify_channel === 'email' ? 'email' : 'ntfy') ||
      ntfyBase.trim() !== (n.base || '') ||
      ntfyHost.trim() !== (n.host || '') ||
      ntfyToken.trim() !== (n.token || '') ||
      notifyTopic.trim() !== (n.notify_topic || '') ||
      unifiedNotify !== Boolean(n.unified_notify) ||
      cronFailAlert !== (n.cron_fail_alert !== false) ||
      consolePushNtfy !== Boolean(settings.ui?.console_push_ntfy) ||
      mailTo.trim() !== (n.mail_to || '') ||
      mailRelayHost.trim() !== (n.mail_relay_host || '') ||
      mailFrom.trim() !== (n.mail_from || '') ||
      mailSecurity !== (n.mail_security === 'starttls' || n.mail_security === 'ssl' ? n.mail_security : 'none') ||
      mailUsername.trim() !== (n.mail_username || '') ||
      mailPassword !== (n.mail_password || '') ||
      mailSubjectPrefix.trim() !== (n.mail_subject_prefix ?? '[PROTOCOL HUB]') ||
      cmdEnabled !== Boolean(n.cmd_enabled) ||
      cmdTopic.trim() !== (n.cmd_topic || '') ||
      cmdSecret !== (n.cmd_secret || '')
    );
  }, [
    settings,
    notifyChannel,
    ntfyBase,
    ntfyHost,
    ntfyToken,
    notifyTopic,
    unifiedNotify,
    cronFailAlert,
    consolePushNtfy,
    mailTo,
    mailRelayHost,
    mailFrom,
    mailSecurity,
    mailUsername,
    mailPassword,
    mailSubjectPrefix,
    cmdEnabled,
    cmdTopic,
    cmdSecret,
  ]);

  // Notify parent of unsaved changes for tab-switch guard
  useEffect(() => {
    onDirtyChange?.(dirty);
    return () => onDirtyChange?.(false);
  }, [dirty, onDirtyChange]);

  // Warn before closing the tab with unsaved push / listener settings
  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [dirty]);

  const listenerTag = useMemo(() => {
    const ls = listener?.state || 'disabled';
    const map: Record<string, { tone: '' | 'ok' | 'warn' | 'err'; text: string }> = {
      connected: { tone: 'ok', text: 'ONLINE' },
      connecting: { tone: 'warn', text: 'SYNCING' },
      reconnecting: { tone: 'warn', text: 'RETRY' },
      disabled: { tone: '', text: 'OFF' },
      stopped: { tone: '', text: 'OFF' },
      error: { tone: 'err', text: 'ERROR' },
    };
    return map[ls] || { tone: '' as const, text: ls.toUpperCase() };
  }, [listener]);

  const handleSave = async () => {
    if (!settings) {
      toast('系统配置尚未加载完成，请稍后重试');
      return;
    }
    const checkedTopics = [
      ['推送目标话题', notifyTopic.trim()],
      ['指令监听话题', cmdTopic.trim()],
    ] as const;
    for (const [label, topic] of checkedTopics) {
      if (topic && (/\s/.test(topic) || topic.includes('/') || topic.includes('..'))) {
        toast(`${label}不能包含空格、斜杠 / 或 ..`);
        return;
      }
    }
    setSaving(true);
    try {
      const payload: HubSettings = {
        ntfy: {
          notify_channel: notifyChannel,
          base: ntfyBase.trim(),
          host: ntfyHost.trim(),
          token: ntfyToken.trim(),
          notify_topic: notifyTopic.trim(),
          unified_notify: unifiedNotify,
          cron_fail_alert: cronFailAlert,
          mail_to: mailTo.trim(),
          mail_relay_host: mailRelayHost.trim(),
          mail_from: mailFrom.trim(),
          mail_security: mailSecurity,
          mail_username: mailUsername.trim(),
          mail_password: mailPassword,
          mail_subject_prefix: mailSubjectPrefix.trim(),
          cmd_enabled: cmdEnabled,
          cmd_topic: cmdTopic.trim(),
          cmd_secret: cmdSecret,
        },
        ui: {
          console_push_ntfy: consolePushNtfy,
        },
      };
      const res = await protocolApi.saveSettings(payload);
      touchedRef.current = false;
      await onSaved(res.settings, res.listener);
      toast('SETTINGS SAVED // 配置与话题路由已热生效');
    } catch (e) {
      toast(`保存失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setSaving(false);
    }
  };

  const handleTestNtfy = async () => {
    if (!settings) return;
    try {
      const override = dirty
        ? {
            notify_channel: notifyChannel,
            base: ntfyBase.trim(),
            host: ntfyHost.trim(),
            token: ntfyToken.trim(),
            notify_topic: notifyTopic.trim(),
            mail_to: mailTo.trim(),
            mail_relay_host: mailRelayHost.trim(),
            mail_from: mailFrom.trim(),
            mail_security: mailSecurity,
            mail_username: mailUsername.trim(),
            mail_password: mailPassword,
            mail_subject_prefix: mailSubjectPrefix.trim(),
          }
        : undefined;
      const res = await protocolApi.testNtfy(override);
      const draftHint = dirty ? '（使用当前未保存表单配置）' : '';
      toast(
        res.ok
          ? `TEST OK${draftHint} // ${res.detail}`
          : `TEST FAIL${draftHint} // ${res.detail}`,
        3600,
      );
    } catch (e) {
      toast(`测试失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const handleReconnect = async () => {
    if (!settings) return;
    setReconnecting(true);
    try {
      const res = await protocolApi.reconnectNtfy();
      onListenerUpdated?.(res.listener);
      toast('LISTENER // 已触发双向通道重连');
    } catch (e) {
      toast(`重连失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setReconnecting(false);
    }
  };

  const gTopic = notifyTopic.trim() || '未配置';
  const ntfyReady = Boolean((ntfyHost.trim() || ntfyBase.trim()) && notifyTopic.trim());
  const mailRelayEnvConfigured = Boolean(settings?.ntfy?.mail_relay_env_configured);
  const emailReady = Boolean(
    mailTo.trim() && (mailRelayEnvConfigured || mailRelayHost.trim()),
  );
  const outboxReady = notifyChannel === 'email' ? emailReady : ntfyReady;
  const outboxTag =
    notifyChannel === 'email'
      ? emailReady
        ? 'EMAIL'
        : 'UNCONFIGURED'
      : ntfyReady
        ? unifiedNotify
          ? 'UNIFIED'
          : 'SPLIT'
        : 'UNCONFIGURED';
  const listenerState =
    listener?.state === 'connected'
      ? 'ONLINE'
      : listener?.state === 'error'
        ? 'ERROR'
        : listener?.state === 'connecting' || listener?.state === 'reconnecting'
          ? 'SYNC'
          : 'OFF';
  const listenerTone: KpiTone =
    listener?.state === 'connected'
      ? 'ok'
      : listener?.state === 'error'
        ? 'danger'
        : 'default';

  return (
    <section className="ef-anim-page w-full flex flex-col gap-4">
      <HeroBanner
        kicker="SECTOR 04 // SYSTEM CONTROL"
        title="SETTINGS // 系统设置"
        desc="统一管理 NTFY 推送通道、双向指令监听、终端行为开关与账号权限。"
      />

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <KpiCard
          label="OUTBOX // 推送路由"
          value={notifyChannel === 'email' ? 'EMAIL' : unifiedNotify ? 'UNIFIED' : 'SPLIT'}
          tone="default"
          sub={
            notifyChannel === 'email'
              ? `邮件转发 ${mailTo.trim() || '未配置收件人'}`
              : `全局话题 ${gTopic}`
          }
        />
        <KpiCard
          label="LISTENER // 远程监听"
          value={listenerState}
          tone={listenerTone}
          sub="NTFY 双向指令通道"
        />
        <KpiCard
          label="MODULES // 装载插件"
          value={plugins.length}
          tone="default"
          sub="已识别协议脚本数"
        />
        <KpiCard
          label="STATUS // 配置状态"
          value={dirty ? 'UNSAVED' : 'SYNCED'}
          tone={dirty ? 'default' : 'ok'}
          sub="热更新参数保存状态"
        />
      </div>

      <div className="flex flex-col gap-3">
        <div className="grid grid-cols-1 xl:grid-cols-2 items-start gap-4">
        {/* 01 Outbox Notification Channel */}
        <Panel
          idx="01"
          title="NOTIFY // 通知推送设置"
          tag={outboxTag}
          tagTone={outboxReady ? 'ok' : 'warn'}
          bodyClassName="p-4 flex flex-col gap-3.5"
        >
          <div className="flex flex-col gap-1.5 pb-2 border-b border-[var(--border)]">
            <span className="text-[12px] font-bold text-[var(--text-2)]">出站通知渠道</span>
            <OptionGroup<NotifyChannel>
              size="md"
              value={notifyChannel}
              onChange={v => applyField(setNotifyChannel, v)}
              options={[
                { value: 'ntfy', label: 'NTFY 推送' },
                { value: 'email', label: '邮件转发' },
              ]}
            />
          </div>

          {notifyChannel === 'ntfy' ? (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                <Field
                  label="内网直连地址"
                  value={ntfyHost}
                  onChange={e => applyField(setNtfyHost, e.target.value)}
                  hint="同网络环境下优先使用的推送服务地址。"
                />
                <Field
                  label="公网备用地址"
                  optional
                  value={ntfyBase}
                  onChange={e => applyField(setNtfyBase, e.target.value)}
                  hint="内网不可达时使用的外部回退地址。"
                />
                <Field
                  label="推送目标话题"
                  value={notifyTopic}
                  onChange={e => applyField(setNotifyTopic, e.target.value)}
                  hint="未配置独立话题或开启全局统合时的目标主题名。"
                />
                <Field
                  label="访问鉴权令牌"
                  optional
                  passwordToggle
                  value={ntfyToken}
                  onChange={e => applyField(setNtfyToken, e.target.value)}
                  hint="服务端启用访问控制时填写。"
                />
              </div>

              <PrefRow
                title="全局话题统合"
                desc={
                  <>
                    <div>开启：全部插件统一推送至默认话题。</div>
                    <div>关闭：按各插件独立或默认话题分流。</div>
                  </>
                }
                control={
                  <Switch
                    checked={unifiedNotify}
                    onCheckedChange={v => applyField(setUnifiedNotify, v)}
                  />
                }
              />
            </>
          ) : (
            <div className="flex flex-col gap-3.5">
              {mailRelayEnvConfigured && (
                <div className="flex items-center justify-between gap-2 px-3 py-2 border border-[rgba(0,255,162,0.45)] bg-[rgba(0,255,162,0.1)] text-[#00c982] dark:text-[#00ffa2]">
                  <span className="ef-mono text-[11px] font-bold tracking-[0.03em]">
                    RELAY READY // 已接入内网邮件中继
                  </span>
                </div>
              )}

              <div className={mailRelayEnvConfigured ? 'grid grid-cols-1 gap-3.5' : 'grid grid-cols-1 sm:grid-cols-2 gap-3.5'}>
                <Field
                  label="通知接收邮箱"
                  placeholder="name@example.com"
                  value={mailTo}
                  onChange={e => applyField(setMailTo, e.target.value)}
                  hint="支持逗号分隔多个收件地址；留空自定义发件人时将自动复用首地址。"
                />
                {!mailRelayEnvConfigured && (
                  <Field
                    label="中继 / SMTP 地址"
                    placeholder="smtp.example.com:587"
                    value={mailRelayHost}
                    onChange={e => applyField(setMailRelayHost, e.target.value)}
                    hint="格式 host 或 host:port；也可通过环境变量 MAIL_RELAY_HOST 注入。"
                  />
                )}
              </div>

              <div className="border border-[var(--border-strong)] bg-[var(--surface-2)]">
                <button
                  type="button"
                  onClick={() => setShowAdvancedSmtp(v => !v)}
                  className="w-full px-3 py-2 flex items-center justify-between text-left text-[12px] font-bold text-[var(--text-2)] hover:text-[var(--text)] cursor-pointer"
                >
                  <span>高级 SMTP 选项</span>
                  <span className="ef-mono text-[11px]">{showAdvancedSmtp ? '▲ 收起' : '▼ 展开'}</span>
                </button>
                {showAdvancedSmtp && (
                  <div className="p-3 pt-2 border-t border-[var(--border)] flex flex-col gap-3">
                    {mailRelayEnvConfigured && (
                      <Field
                        label="中继地址覆盖"
                        optional
                        placeholder="留空使用环境变量 MAIL_RELAY_HOST"
                        value={mailRelayHost}
                        onChange={e => applyField(setMailRelayHost, e.target.value)}
                      />
                    )}

                    <div className="flex flex-col gap-1.5">
                      <span className="text-[12.5px] font-bold text-[var(--text)]">加密模式</span>
                      <OptionGroup<MailSecurity>
                        value={mailSecurity}
                        onChange={v => applyField(setMailSecurity, v)}
                        options={[
                          { value: 'none', label: '不加密 (25)' },
                          { value: 'starttls', label: 'STARTTLS (587)' },
                          { value: 'ssl', label: 'SSL/TLS (465)' },
                        ]}
                      />
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <Field
                        label="自定义发件人"
                        optional
                        placeholder="noreply@example.com"
                        value={mailFrom}
                        onChange={e => applyField(setMailFrom, e.target.value)}
                        hint="留空回退 MAIL_FROM 环境变量或收件人首地址。"
                      />
                      <Field
                        label="主题前缀"
                        optional
                        placeholder="[PROTOCOL HUB]"
                        value={mailSubjectPrefix}
                        onChange={e => applyField(setMailSubjectPrefix, e.target.value)}
                      />
                      <Field
                        label="SMTP 账号"
                        optional
                        value={mailUsername}
                        onChange={e => applyField(setMailUsername, e.target.value)}
                      />
                      <Field
                        label="SMTP 密码"
                        optional
                        passwordToggle
                        value={mailPassword}
                        onChange={e => applyField(setMailPassword, e.target.value)}
                      />
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          <PrefRow
            title="任务异常告警"
            desc={
              <>
                <div>开启：定时任务失败且插件未主动推卡时自动补发告警。</div>
                <div>关闭：不再自动补发任务异常告警。</div>
              </>
            }
            control={<Switch checked={cronFailAlert} onCheckedChange={v => applyField(setCronFailAlert, v)} />}
          />

          <PrefRow
            title="终端结果推送"
            desc={
              <>
                <div>开启：将指令终端的执行回执同步推送至通知话题。</div>
                <div>关闭：仅在指令终端界面展示执行回执。</div>
              </>
            }
            control={<Switch checked={consolePushNtfy} onCheckedChange={v => applyField(setConsolePushNtfy, v)} />}
          />

          <div className="ef-telemetry">
            <strong>
              当前推送路由（{unifiedNotify ? '全局统合模式' : '独立/分组分流模式'}）：
            </strong>
            <br />
            {plugins.length === 0 ? (
              <span>当前尚未安装任何协议插件。</span>
            ) : (
              plugins.map(p => {
                const customOn = Boolean(p.notify_topic_enabled && (p.notify_topic || '').trim());
                const eff = unifiedNotify ? gTopic : customOn ? p.notify_topic : gTopic;
                const tag = unifiedNotify ? '统合' : customOn ? '独立' : '默认';
                return (
                  <div key={p.id}>
                    <code className="bg-[var(--surface-3)] px-1 text-[var(--text)]">{p.name}</code>{' '}
                    → <strong className="text-[var(--text)]">{eff}</strong>（{tag}）
                  </div>
                );
              })
            )}
          </div>
        </Panel>

        {/* 02 NTFY Command Listener */}
        <Panel
          idx="02"
          title="LISTENER // 双向指令监听"
          tag={listenerTag.text}
          tagTone={listenerTag.tone}
          bodyClassName="p-4 flex flex-col gap-3.5"
        >
          <PrefRow
            title="远程指令监听"
            desc={
              <>
                <div>开启：订阅指令话题以接收并执行远程斜杠命令。</div>
                <div>关闭：停止订阅，不接收远程指令。</div>
              </>
            }
            control={<Switch checked={cmdEnabled} onCheckedChange={v => applyField(setCmdEnabled, v)} />}
          />

          <Field
            label="指令监听话题"
            optional
            value={cmdTopic}
            onChange={e => applyField(setCmdTopic, e.target.value)}
            hint="留空或与推送话题一致时自动复用同一话题收发。"
          />

          <Field
            label="指令校验口令"
            optional
            passwordToggle
            value={cmdSecret}
            onChange={e => applyField(setCmdSecret, e.target.value)}
            hint="远程指令必须配置校验口令，否则后端将禁用指令监听；指令须以该口令开头。"
          />

          <div className="ef-telemetry">
            ENDPOINT: {listener?.endpoint || 'NONE'}
            <br />
            LAST CMD: {listener?.last_command || 'NONE'}{' '}
            {listener?.last_event_at ? `(${listener.last_event_at})` : ''}
            <br />
            {(() => {
              const st = listener?.state || 'disabled';
              if (st === 'connected') {
                return 'LINK NOMINAL // 双向指令通道连接正常。';
              }
              if (st === 'disabled' || st === 'stopped') {
                return (
                  <>
                    LINK STANDBY // 双向指令监听已停用。
                    {listener?.last_error ? (
                      <>
                        <br />
                        <span style={{ color: 'var(--danger)' }}>{listener.last_error}</span>
                      </>
                    ) : null}
                  </>
                );
              }
              if (st === 'connecting') {
                return (
                  <span style={{ color: 'var(--warn)' }}>
                    LINK SYNCING // 正在建立双向指令连接...
                  </span>
                );
              }
              if (st === 'reconnecting') {
                return (
                  <span style={{ color: 'var(--warn)' }}>
                    LINK RETRY // 正在重连{listener?.last_error ? `：${listener.last_error}` : '...'}
                  </span>
                );
              }
              return (
                <span style={{ color: 'var(--danger)' }}>
                  ERROR: {listener?.last_error || st.toUpperCase()}
                </span>
              );
            })()}
          </div>
        </Panel>
        </div>

        <UsersPanel
          currentUser={currentUser}
          onCurrentUserUpdated={onCurrentUserUpdated}
        />

        <div className="px-4 py-3 bg-[var(--surface)] border border-[var(--border-strong)] shadow-[var(--card-shadow)] flex items-center justify-between gap-2 flex-wrap">
          {!settings ? (
            <span className="ef-mono text-[11px] text-[var(--text-3)]">正在加载系统配置</span>
          ) : dirty ? (
            <span className="ef-mono text-[11px] font-bold text-[var(--warn)]">存在未保存修改</span>
          ) : (
            <span className="ef-mono text-[11px] text-[var(--text-3)]">配置已同步</span>
          )}
          <div className="flex flex-wrap items-center gap-2">
            {dirty && settings && (
              <Button variant="outline" onClick={() => resetFromSettings(settings)}>
                撤销改动
              </Button>
            )}
            <Button variant="outline" disabled={!settings} onClick={handleTestNtfy}>
              发送测试通知
            </Button>
            <Button
              variant="outline"
              disabled={
                !settings ||
                reconnecting ||
                !cmdEnabled ||
                !cmdSecret.trim() ||
                listener?.state === 'disabled'
              }
              onClick={handleReconnect}
            >
              {reconnecting ? '重连中...' : '↻ 立即重连'}
            </Button>
            <Button variant="accent" disabled={saving || !settings} onClick={handleSave}>
              {saving ? '保存中...' : 'APPLY // 保存'}
            </Button>
          </div>
        </div>
      </div>
    </section>
  );
}
