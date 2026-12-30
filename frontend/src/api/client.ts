import type {
  AuthMeResponse,
  HubSettings,
  ListenerStatus,
  PluginInfo,
  RunRecord,
  UserInfo,
} from './types';

let _onAuthRequired: ((setupRequired: boolean) => void) | null = null;

export function setOnAuthRequired(cb: ((setupRequired: boolean) => void) | null) {
  _onAuthRequired = cb;
}

async function request<T>(path: string, opts: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = {
    ...((opts.headers as Record<string, string>) || {}),
  };
  if (opts.body && !(opts.body instanceof FormData) && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(path, { credentials: 'same-origin', ...opts, headers });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (res.status === 401) {
    _onAuthRequired?.(Boolean(data.setup_required));
    throw new Error(String(data.error || '请先登录'));
  }
  if (!res.ok) {
    throw new Error(String(data.error || `HTTP ${res.status}`));
  }
  return data as T;
}

export const protocolApi = {
  health: (signal?: AbortSignal) =>
    fetch('/api/health', { credentials: 'same-origin', signal }).then(r => r.json()) as Promise<{
      ok: boolean;
      scheduler_alive: boolean;
      data_writable: boolean;
      plugins: number;
      load_errors: number;
      setup_required?: boolean;
      ntfy_listener: ListenerStatus;
    }>,

  authStatus: (signal?: AbortSignal) =>
    fetch('/api/auth/status', { credentials: 'same-origin', signal }).then(r => r.json()) as Promise<{
      setup_required: boolean;
      auth_required: boolean;
    }>,

  authSetup: (username: string, password: string) =>
    request<{ ok: boolean; token: string; user: UserInfo }>('/api/auth/setup', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    }),

  authLogin: (username: string, password: string) =>
    request<{ ok: boolean; token: string; user: UserInfo }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    }),

  authLogout: () => fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' }),

  authMe: (signal?: AbortSignal) => request<AuthMeResponse>('/api/auth/me', { signal }),

  listUsers: (signal?: AbortSignal) =>
    request<{ users: UserInfo[] }>('/api/users', { signal }),

  createUser: (username: string, password: string, is_admin: boolean) =>
    request<{ ok: boolean; user: UserInfo }>('/api/users', {
      method: 'POST',
      body: JSON.stringify({ username, password, is_admin }),
    }),

  updateUser: (
    userId: number,
    patch: { username?: string; password?: string; is_admin?: boolean },
  ) =>
    request<{ ok: boolean; user: UserInfo }>(`/api/users/${userId}`, {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),

  deleteUser: (userId: number) =>
    request<{ ok: boolean; removed: boolean; user: UserInfo }>(`/api/users/${userId}`, {
      method: 'DELETE',
    }),

  changeOwnUsername: (username: string) =>
    request<{ ok: boolean; user: UserInfo }>('/api/auth/username', {
      method: 'PUT',
      body: JSON.stringify({ username }),
    }),

  changeOwnPassword: (current_password: string, new_password: string) =>
    request<{ ok: boolean; user: UserInfo }>('/api/auth/password', {
      method: 'PUT',
      body: JSON.stringify({ current_password, new_password }),
    }),

  listPlugins: (signal?: AbortSignal) =>
    request<{ plugins: PluginInfo[] }>('/api/plugins', { signal }),

  reloadPlugins: () =>
    request<{ ok: boolean; plugins: PluginInfo[]; count: number }>('/api/plugins/reload', {
      method: 'POST',
    }),

  healthCheckAll: () =>
    request<{
      ok: boolean;
      total: number;
      passed: number;
      failed: number;
      skipped: number;
      results: Array<{ plugin_id: string; plugin_name: string; ok: boolean; duration_ms: number; summary: string }>;
    }>('/api/plugins/health-all', { method: 'POST' }),

  updatePlugin: (pid: string, body: Record<string, unknown>) =>
    request<{ ok: boolean; plugin: PluginInfo }>(`/api/plugins/${encodeURIComponent(pid)}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),

  resetPlugin: (pid: string) =>
    request<{ ok: boolean; plugin: PluginInfo }>(`/api/plugins/${encodeURIComponent(pid)}/reset`, {
      method: 'POST',
    }),

  uninstallPlugin: (pid: string) =>
    request<{ ok: boolean; id: string; removed: boolean }>(`/api/plugins/${encodeURIComponent(pid)}`, {
      method: 'DELETE',
    }),

  runPluginAction: (
    pid: string,
    action: string,
    args: string[],
    dry: boolean,
    signal?: AbortSignal,
  ) =>
    request<{ ok: boolean; run: Partial<RunRecord> & Pick<RunRecord, 'ok'> }>(
      `/api/plugins/${encodeURIComponent(pid)}/run`,
      {
        method: 'POST',
        body: JSON.stringify({ action, args, dry }),
        signal,
      },
    ),

  uploadPluginZip: async (file: File, overwrite: boolean, signal?: AbortSignal) => {
    const res = await fetch(`/api/plugins/upload?overwrite=${overwrite ? '1' : '0'}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/zip' },
      body: file,
      signal,
    });
    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      error?: string;
      setup_required?: boolean;
      replaced?: boolean;
      files?: number;
      plugin?: Partial<PluginInfo>;
    };
    if (res.status === 401) {
      _onAuthRequired?.(Boolean(data.setup_required));
      throw new Error('请先登录');
    }
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  },

  listRuns: (
    params:
      | string
      | {
          pluginId?: string;
          status?: string;
          trigger?: string;
          q?: string;
          limit?: number;
          offset?: number;
          signal?: AbortSignal;
        } = '',
    legacyLimit = 80,
  ) => {
    const p =
      typeof params === 'string'
        ? { pluginId: params, limit: legacyLimit, offset: 0, signal: undefined }
        : params;
    const qs = new URLSearchParams();
    qs.set('limit', String(p.limit ?? 80));
    if (p.offset) qs.set('offset', String(p.offset));
    if (p.pluginId) qs.set('plugin_id', p.pluginId);
    if (p.status) qs.set('status', p.status);
    if (p.trigger) qs.set('trigger', p.trigger);
    if (p.q) qs.set('q', p.q);
    return request<{
      runs: RunRecord[];
      total?: number;
      has_more?: boolean;
      ok_total?: number;
      fail_total?: number;
    }>(`/api/runs?${qs.toString()}`, { signal: p.signal });
  },

  clearRuns: (pluginId = '') =>
    request<{ ok: boolean; deleted: number }>(
      `/api/runs${pluginId ? `?plugin_id=${encodeURIComponent(pluginId)}` : ''}`,
      { method: 'DELETE' },
    ),

  execCommand: (command: string, signal?: AbortSignal) =>
    request<{ ok: boolean; title: string; reply: string; redacted_command?: string }>('/api/command', {
      method: 'POST',
      body: JSON.stringify({ command }),
      signal,
    }),

  previewCron: (expr: string, signal?: AbortSignal) =>
    request<{ ok: boolean; next_run: string; next_runs?: string[]; error: string }>(
      `/api/cron/preview?expr=${encodeURIComponent(expr)}`,
      { signal },
    ),

  getSettings: (signal?: AbortSignal) =>
    request<{ settings: HubSettings; listener: ListenerStatus }>('/api/settings', { signal }),

  ntfyStatus: (signal?: AbortSignal) =>
    request<{ listener: ListenerStatus }>('/api/ntfy/status', { signal }),

  reconnectNtfy: () =>
    request<{ ok: boolean; listener: ListenerStatus }>('/api/ntfy/reconnect', { method: 'POST' }),

  saveSettings: (settings: HubSettings) =>
    request<{ ok: boolean; settings: HubSettings; listener: ListenerStatus }>('/api/settings', {
      method: 'PUT',
      body: JSON.stringify(settings),
    }),

  testNtfy: (ntfyOverride?: Partial<HubSettings['ntfy']>) =>
    request<{ ok: boolean; detail: string }>('/api/settings/test-ntfy', {
      method: 'POST',
      body: ntfyOverride ? JSON.stringify({ ntfy: ntfyOverride }) : undefined,
    }),
};
