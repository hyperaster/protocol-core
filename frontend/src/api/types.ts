export interface UserInfo {
  id: number;
  username: string;
  is_admin: boolean;
  created_at?: string;
}

export interface AuthMeResponse {
  user: UserInfo;
}

export interface PluginAction {
  id: string;
  label: string;
  description?: string;
  primary?: boolean;
  arg_hint?: string;
  sensitive?: boolean;
}

export interface RunningTaskInfo {
  action: string;
  trigger: string;
  started_at: string;
  elapsed_sec: number;
}

export interface SchemaFieldSpec {
  type?: 'string' | 'int' | 'bool' | 'select' | 'password' | string;
  description?: string;
  hint?: string;
  group?: string;
  optional?: boolean;
  default?: unknown;
  options?: (string | number)[];
  labels?: string[];
  min?: number;
  max?: number;
}

export interface LastRunSummary {
  id?: string;
  at?: string;
  action?: string;
  trigger?: string;
  ok?: boolean;
  duration_ms?: number;
  summary?: string;
}

export interface PluginInfo {
  id: string;
  name: string;
  version: string;
  author?: string;
  icon?: string;
  category?: string;
  description: string;
  command_prefix: string;
  command_aliases?: string[];
  enabled: boolean;
  running?: boolean;
  running_task?: RunningTaskInfo | null;
  builtin?: boolean;
  load_error?: string;
  cron: string;
  cron_enabled: boolean;
  cron_valid?: boolean;
  next_run?: string;
  notify_topic?: string;
  notify_topic_enabled?: boolean;
  effective_topic?: string;
  global_topic?: string;
  unified_notify?: boolean;
  topic_mode?: 'default' | 'custom' | 'unified' | string;
  actions: PluginAction[];
  schema?: Record<string, SchemaFieldSpec>;
  defaults?: Record<string, unknown>;
  config: Record<string, unknown>;
  last_run?: LastRunSummary;
}

export interface RunRecord {
  id?: string | number;
  started_at: string;
  plugin_id: string;
  plugin_name?: string;
  action: string;
  args?: string[];
  dry?: boolean;
  ok: boolean;
  trigger: string;
  summary: string;
  output?: string;
  duration_ms?: number;
}

export type NotifyChannel = 'ntfy' | 'email';
export type MailSecurity = 'none' | 'starttls' | 'ssl';

export interface NtfySettings {
  notify_channel?: NotifyChannel;
  base: string;
  host: string;
  token: string;
  notify_topic: string;
  unified_notify: boolean;
  cmd_enabled: boolean;
  cmd_topic: string;
  cmd_secret: string;
  cron_fail_alert?: boolean;
  mail_to?: string;
  mail_relay_host?: string;
  mail_from?: string;
  mail_security?: MailSecurity;
  mail_username?: string;
  mail_password?: string;
  mail_subject_prefix?: string;
  mail_relay_env_configured?: boolean;
  mail_from_env_configured?: boolean;
  mail_has_password?: boolean;
}

export interface HubSettings {
  ntfy: NtfySettings;
  ui: {
    title?: string;
    theme?: string;
    console_push_ntfy?: boolean;
  };
}

export interface ListenerStatus {
  state: 'connected' | 'connecting' | 'reconnecting' | 'disabled' | 'error' | string;
  cmd_topic?: string;
  endpoint?: string;
  last_command?: string;
  last_event_at?: string;
  last_error?: string;
}
