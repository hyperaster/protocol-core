import { useCallback, useEffect, useRef, useState } from 'react';
import { protocolApi } from '../../api/client';
import type { UserInfo } from '../../api/types';
import {
  Button,
  Field,
  Modal,
  OptionGroup,
  Panel,
  Switch,
  useDialog,
  useToast,
} from '../../components/endfield';

interface UsersPanelProps {
  currentUser: UserInfo;
  onCurrentUserUpdated: (user: UserInfo) => void;
}

type EditTarget = {
  mode: 'username' | 'password';
  user: UserInfo;
};

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === 'AbortError') ||
    (error instanceof Error && error.name === 'AbortError')
  );
}

export function UsersPanel({ currentUser, onCurrentUserUpdated }: UsersPanelProps) {
  const { toast } = useToast();
  const { confirm } = useDialog();
  const [users, setUsers] = useState<UserInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [newUsername, setNewUsername] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [newRole, setNewRole] = useState<'user' | 'admin'>('user');
  const [createError, setCreateError] = useState('');
  const [creating, setCreating] = useState(false);
  const [busyUserId, setBusyUserId] = useState<number | null>(null);
  const [editTarget, setEditTarget] = useState<EditTarget | null>(null);
  const [editValue, setEditValue] = useState('');
  const [editError, setEditError] = useState('');
  const [editSaving, setEditSaving] = useState(false);
  const mountedRef = useRef(true);
  const listReqSeq = useRef(0);

  const loadUsers = useCallback(async (signal?: AbortSignal) => {
    const seq = ++listReqSeq.current;
    setLoadError('');
    try {
      const data = await protocolApi.listUsers(signal);
      if (seq !== listReqSeq.current || signal?.aborted || !mountedRef.current) return;
      setUsers(data.users || []);
    } catch (e) {
      if (seq !== listReqSeq.current || signal?.aborted || isAbortError(e)) return;
      if (!mountedRef.current) return;
      setLoadError(e instanceof Error ? e.message : String(e));
    } finally {
      if (seq === listReqSeq.current && !signal?.aborted && mountedRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    const ctrl = new AbortController();
    void loadUsers(ctrl.signal);
    return () => {
      mountedRef.current = false;
      ctrl.abort();
      listReqSeq.current += 1;
    };
  }, [currentUser.id, currentUser.username, loadUsers]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (creating) return;
    const username = newUsername.trim();
    if (!username || username.length > 48 || /\s/.test(username)) {
      setCreateError('账号名不能为空、不可包含空格且不超过 48 个字符。');
      return;
    }
    if (newPassword.length < 6) {
      setCreateError('登录密码长度至少为 6 位。');
      return;
    }
    setCreating(true);
    setCreateError('');
    try {
      await protocolApi.createUser(username, newPassword, newRole === 'admin');
      if (!mountedRef.current) return;
      setNewUsername('');
      setNewPassword('');
      setNewRole('user');
      toast('账号已创建');
      await loadUsers();
    } catch (err) {
      if (!mountedRef.current) return;
      setCreateError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current) setCreating(false);
    }
  };

  const openEdit = (target: EditTarget) => {
    setEditTarget(target);
    setEditValue(target.mode === 'username' ? target.user.username : '');
    setEditError('');
  };

  const closeEdit = () => {
    if (editSaving) return;
    setEditTarget(null);
    setEditValue('');
    setEditError('');
  };

  const handleEditSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editTarget || editSaving) return;
    const value = editTarget.mode === 'username' ? editValue.trim() : editValue;
    if (editTarget.mode === 'username') {
      if (!value || value.length > 48 || /\s/.test(value)) {
        setEditError('账号名不能为空、不可包含空格且不超过 48 个字符。');
        return;
      }
    } else if (value.length < 6) {
      setEditError('登录密码长度至少为 6 位。');
      return;
    }
    setEditSaving(true);
    setEditError('');
    try {
      const patch = editTarget.mode === 'username' ? { username: value } : { password: value };
      const res = await protocolApi.updateUser(editTarget.user.id, patch);
      if (!mountedRef.current) return;
      if (editTarget.mode === 'username') {
        setUsers(prev =>
          prev.map(u =>
            u.id === res.user.id
              ? { ...res.user, created_at: res.user.created_at ?? u.created_at }
              : u,
          ),
        );
      }
      if (editTarget.user.id === currentUser.id) {
        onCurrentUserUpdated({ ...res.user, created_at: res.user.created_at ?? currentUser.created_at });
      }
      toast(editTarget.mode === 'username' ? '账号名称已更新' : '登录密码已重置');
      setEditTarget(null);
      setEditValue('');
    } catch (err) {
      if (!mountedRef.current) return;
      setEditError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current) setEditSaving(false);
    }
  };

  const handleRoleChange = async (user: UserInfo, checked: boolean) => {
    if (busyUserId !== null) return;
    setBusyUserId(user.id);
    try {
      const res = await protocolApi.updateUser(user.id, { is_admin: checked });
      if (!mountedRef.current) return;
      const updated = { ...res.user, created_at: res.user.created_at ?? user.created_at };
      setUsers(prev => prev.map(u => (u.id === user.id ? updated : u)));
      if (user.id === currentUser.id) onCurrentUserUpdated(updated);
      toast('账号权限已更新');
    } catch (err) {
      if (!mountedRef.current) return;
      toast(`权限更新失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (mountedRef.current) setBusyUserId(null);
    }
  };

  const handleDelete = async (user: UserInfo) => {
    const ok = await confirm({
      title: '删除用户账号',
      message: `将永久删除账号「${user.username}」，该账号的登录凭证会立即失效，操作不可恢复。`,
      confirmLabel: '确认删除',
      danger: true,
    });
    if (!ok) return;
    setBusyUserId(user.id);
    try {
      await protocolApi.deleteUser(user.id);
      if (!mountedRef.current) return;
      setUsers(prev => prev.filter(u => u.id !== user.id));
      toast('账号已删除');
    } catch (err) {
      if (!mountedRef.current) return;
      toast(`删除失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (mountedRef.current) setBusyUserId(null);
    }
  };

  return (
    <>
      <Panel
        idx="03"
        title="ACCOUNT // 账号权限管理"
        tag={`${users.length} USERS`}
        bodyClassName="p-4 flex flex-col gap-3"
      >
        <form onSubmit={handleCreate} className="flex flex-col gap-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Field
              label="新账号名"
              value={newUsername}
              onChange={e => {
                setNewUsername(e.target.value);
                setCreateError('');
              }}
              hint="不含空格的登录用户名。"
            />
            <Field
              label="初始密码"
              passwordToggle
              value={newPassword}
              onChange={e => {
                setNewPassword(e.target.value);
                setCreateError('');
              }}
              hint="登录密码长度不少于 6 位。"
            />
          </div>
          <div className="flex items-end justify-between gap-3 flex-wrap">
            <div className="flex flex-col gap-1.5">
              <span className="text-[12.5px] font-bold text-[var(--text)]">账号角色</span>
              <OptionGroup<'user' | 'admin'>
                size="md"
                value={newRole}
                onChange={setNewRole}
                options={[
                  { value: 'user', label: '普通用户' },
                  { value: 'admin', label: '管理员' },
                ]}
              />
            </div>
            <Button type="submit" variant="accent" disabled={creating}>
              + 创建账号
            </Button>
          </div>
          {createError && <div className="ef-telemetry err">{createError}</div>}
        </form>

        <div className="flex flex-col gap-2 mt-1">
          {loading ? (
            <div className="ef-telemetry">正在加载账号列表...</div>
          ) : loadError ? (
            <div className="ef-telemetry err flex flex-wrap items-center justify-between gap-2">
              <span>账号列表加载失败：{loadError}</span>
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  setLoading(true);
                  void loadUsers();
                }}
              >
                ↻ 重试
              </Button>
            </div>
          ) : users.length === 0 ? (
            <div className="ef-telemetry">当前尚未创建任何账号。</div>
          ) : (
            users.map(u => {
              const isMe = u.id === currentUser.id;
              const busy = busyUserId !== null;
              return (
                <div
                  key={u.id}
                  className="flex flex-wrap items-center justify-between gap-2.5 px-3.5 py-2.5 bg-[var(--surface-2)] border border-[var(--border)] min-w-0 max-w-full"
                >
                  <div className="flex items-center gap-2 flex-wrap min-w-0">
                    <span className="font-extrabold text-[13.5px] text-[var(--text)] break-all">
                      {u.username}
                    </span>
                    <span className={`ef-tag ${u.is_admin ? 'accent' : ''}`}>
                      {u.is_admin ? 'ADMIN' : 'USER'}
                    </span>
                    {isMe && <span className="ef-tag">当前登录</span>}
                  </div>
                  <div className="flex items-center gap-2.5 flex-wrap max-w-full">
                    <Switch
                      checked={u.is_admin}
                      title="切换管理员权限"
                      disabled={busy}
                      onCheckedChange={checked => void handleRoleChange(u, checked)}
                    />
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() => openEdit({ mode: 'username', user: u })}
                    >
                      修改账号
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() => openEdit({ mode: 'password', user: u })}
                    >
                      重置密码
                    </Button>
                    {!isMe && (
                      <Button
                        size="sm"
                        variant="danger"
                        disabled={busy}
                        onClick={() => void handleDelete(u)}
                      >
                        删除
                      </Button>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </Panel>

      <Modal
        open={editTarget !== null}
        onClose={closeEdit}
        title={editTarget?.mode === 'username' ? 'ACCOUNT // 修改账号' : 'SECURITY // 重置密码'}
        size="sm"
        dismissOnBackdrop={false}
        footer={
          <>
            <div className="flex-1" />
            <Button variant="outline" disabled={editSaving} onClick={closeEdit}>
              取消
            </Button>
            <Button
              variant="accent"
              type="submit"
              form="ph-user-edit-form"
              disabled={editSaving}
            >
              {editSaving ? '保存中...' : 'APPLY // 保存'}
            </Button>
          </>
        }
      >
        <form id="ph-user-edit-form" onSubmit={handleEditSubmit} className="flex flex-col gap-3">
          {editTarget?.mode === 'username' ? (
            <Field
              label="账号名称"
              value={editValue}
              onChange={e => {
                setEditValue(e.target.value);
                setEditError('');
              }}
              hint="不含空格的登录用户名，修改后需使用新名称登录。"
            />
          ) : (
            <Field
              label="重置密码"
              passwordToggle
              value={editValue}
              onChange={e => {
                setEditValue(e.target.value);
                setEditError('');
              }}
              hint="登录密码长度不少于 6 位，保存后旧登录凭证将失效。"
            />
          )}
          {editError && <div className="ef-telemetry err">{editError}</div>}
        </form>
      </Modal>
    </>
  );
}
