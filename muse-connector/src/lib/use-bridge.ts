import { useCallback, useEffect, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { toast } from "sonner";
import type { Language } from "@/lib/i18n";

export type ProviderKind = "tailscale" | "tailscale_serve" | "cloudflare_named";
export interface ProviderSettings { kind: ProviderKind; tunnel_id: string; hostname: string; https_port?: number }
export interface SavedCloudflareSettings { tunnel_id: string; hostname: string }
export interface BridgeConfig { port: number; read_only: boolean; roots: Record<string, string> }
export type FileAccessMode = "folders" | "full";
export type FileGrantScope = "off" | "folders" | "all_local";
export type SearchBackendMode = "auto" | "built_in" | "external_command";
export interface ExternalSearchConfig {
  executable: string;
  args: string[];
  fallback_to_built_in: boolean;
}
export interface SearchBackendSettings {
  mode: SearchBackendMode;
  external: ExternalSearchConfig;
}
export interface ExternalSearchTestResult {
  ok: boolean;
  duration_ms: number;
  raw_count: number;
  matched_count: number;
  complete: boolean;
  sample_paths: string[];
  error: string | null;
}
export interface FolderGrant { search: boolean; read: boolean; write: boolean }
export interface IndexStatus {
  state: "waiting" | "indexing" | "ready" | "directory_search" | "unavailable" | "clearing" | "cleared" | "clear_failed";
  bytes: number | null;
}
export interface FileAccessPolicy {
  mode: FileAccessMode;
  roots: Record<string, string>;
  network_roots?: Record<string, string>;
  search: FileGrantScope;
  read: FileGrantScope;
  write: FileGrantScope;
  folder_grants?: Record<string, FolderGrant> | null;
  disks?: string[] | null;
}

export interface TunnelStatus {
  health: "Up" | "Degraded" | "Down" | "Paused" | "Unknown" | "Starting" | "Stopping" | "Conflict";
  api_up: boolean; funnel_up: boolean; url: string | null; enabled: boolean;
  last_check: string; note: string; api_port: number;
  cloudflared_running?: boolean | null;
  cloudflare_diagnostic?: { message: string; time: string } | null;
  agent_probe_at?: string | null;
  public_verified: boolean | null; agent_public_verified: boolean | null;
  agent_probe_inconclusive?: boolean;
  agent_peer_verified_at?: string | null;
  tailscale_out_of_sync?: boolean;
  tailscale_health?: string[];
  effective_https_port?: number | null;
  relocated_from?: number | null;
}
export type DeviceNameUpdate = { id: string; pending: boolean };
export type ExecMode = "direct" | "powershell" | "cmd" | "sh" | "bash" | "zsh";
export type SandboxBackend =
  | "windows_restricted_token"
  | "linux_bubblewrap"
  | "linux_landlock"
  | "macos_seatbelt"
  | "unsupported";
export type RiskTier = "auto" | "session" | "always";
export type ApprovalDecision = "allow_once" | "allow_session" | "deny";
export type TimedGrantTier = "sandbox" | "full";
export type RemoteApprovalMode = "remote_preferred" | "remote_only" | "both";
export interface AgentTokenScopes {
  search: boolean;
  read: boolean;
  write: boolean;
  exec: boolean;
}
export interface AgentTokenView {
  grant_version: string;
  id: string;
  muse_name: string | null;
  previous_muse_name: string | null;
  muse_name_updated_at: string | null;
  note: string;
  token_hint: string;
  enabled: boolean;
  scopes: AgentTokenScopes;
  roots: string[] | null;
  created_at: string;
  last_used_at: string | null;
  effective_search: boolean;
  effective_read: boolean;
  effective_write: boolean;
  effective_exec: boolean;
  effective_roots: string[];
  has_effective_grant: boolean;
  has_pending_secret: boolean;
}
export interface AuthorizedFolderNode {
  name: string;
  alias: string;
  relative: string;
  scope: string;
  path: string;
  has_children: boolean;
}
export interface IssuedAgentToken {
  token: AgentTokenView;
  secret: string;
}
export interface ApprovalView {
  id: string;
  job_id: string;
  kind: string;
  token_id: string;
  muse_name: string | null;
  previous_muse_name: string | null;
  token_note: string;
  token_hint: string;
  tier: RiskTier;
  allow_session: boolean;
  root: string;
  cwd: string;
  workspace_path: string;
  mode: ExecMode;
  command: string;
  sandboxed: boolean;
  risk_tags: string[];
  reason: string | null;
  created_at: string;
  expires_at_ms: number;
}
export type SwitchExposureChange = "expand_to_public" | "narrow_to_tailnet" | "same_public";
export interface ConnectionSwitchView {
  id: string;
  token_id: string;
  muse_name: string | null;
  previous_muse_name: string | null;
  token_note: string;
  token_hint: string;
  from_provider: "tailscale_funnel" | "tailscale_serve" | "cloudflare_named";
  from_exposure: "public" | "tailnet";
  from_https_port: number | null;
  to_provider: "tailscale_funnel" | "tailscale_serve" | "cloudflare_named";
  to_exposure: "public" | "tailnet";
  to_https_port: number | null;
  exposure_change: SwitchExposureChange;
  address_will_change: boolean;
  reason: string;
  created_at: string;
  expires_at_ms: number;
}
export interface SessionGrantView {
  token_id: string;
  token_label: string;
  workspace_path: string;
  expires_at_ms: number;
  expired?: boolean;
}
export interface RunningJobView {
  job_id: string;
  command: string;
  workspace_path: string;
  started_at_ms: number;
}
export interface TimedGrantView {
  grant_id: string;
  token_id: string;
  token_label: string;
  tier: TimedGrantTier;
  duration_sec: number;
  created_at: string;
  expires_at_ms: number;
  granted_by: string;
  running_jobs: number;
  running_preview?: string | null;
  running_job_items?: RunningJobView[];
  active_sessions: number;
}
export interface RevokeTimedOutcome {
  revoked_grants: number;
  skipped_grants: number;
  aborted_jobs: number;
  cleared_sessions: number;
}
export interface RecentExecView {
  job_id: string;
  token_id: string;
  token_label: string;
  command: string;
  workspace_path: string;
  sandboxed: boolean;
  tier: RiskTier;
  status: string;
  exit_code: number | null;
  approval_source: string;
  actor: string | null;
  created_at?: string | null;
  expired_at?: string | null;
  updated_at: string;
}
export type RemoteDeviceIcon = "phone" | "computer";
export interface RemoteApprovalDeviceView {
  id: string;
  label: string;
  platform: string;
  note: string;
  icon?: RemoteDeviceIcon | null;
  created_at: string;
  last_seen_at: string | null;
  online: boolean;
}
export interface PendingPairingView {
  label: string;
  created_at: string;
  expires_at_ms: number;
}
export interface IssuedPairingCode {
  code: string;
  label: string;
  expires_at_ms: number;
}
export interface RemoteApprovalSnapshot {
  enabled: boolean;
  mode: RemoteApprovalMode;
  has_pin: boolean;
  pin_locked_until_ms: number | null;
  active_clients: number;
  devices: RemoteApprovalDeviceView[];
  pending_pairing: PendingPairingView | null;
}
export type TailscalePreflightState = "not_installed" | "logged_out" | "out_of_sync" | "https_disabled" | "ready" | "unknown";
export interface TailscalePreflight {
  state: TailscalePreflightState;
  backend_state: string | null;
  health_warnings?: string[];
  coordination_issue?: boolean;
  checked_at: string;
}
export interface Snapshot {
  revision: number; server_now_ms: number; received_at?: number; received_tick?: number;
  run_id: string; profile: "development" | "production"; initialized: boolean; fresh_setup: boolean; setup_error: string | null;
  file_access_warnings?: string[];
  file_token_version: string | null;
  file_access: FileAccessPolicy | null;
  ntfs_search_service: boolean | null;
  everything_bundled?: boolean;
  index_status: IndexStatus;
  access_configured: boolean;
  connection_configured: boolean;
  agent_enabled: boolean;
  agent_ready: boolean;
  agent_token_version?: string | null;
  token_store_state: "loaded" | "invalid" | "missing";
  agent_tokens: AgentTokenView[];
  exec_supported: boolean;
  exec_enabled: boolean;
  exec_available: boolean;
  sandbox_backend?: SandboxBackend;
  legacy_api_enabled: boolean;
  legacy_api_can_enable: boolean;
  pending_approvals: ApprovalView[];
  pending_connection_switch?: ConnectionSwitchView | null;
  exec_sessions: SessionGrantView[];
  timed_grants: TimedGrantView[];
  recent_execs: RecentExecView[];
  remote_approval: RemoteApprovalSnapshot;
  home: string; config: BridgeConfig;
  desktop: { desired_enabled: boolean; provider: ProviderSettings; saved_cloudflare?: SavedCloudflareSettings | null; start_minimized: boolean; close_to_tray: boolean; update_notifications_enabled?: boolean; permission_mode: string; language: Language; device_name: string; device_name_update?: DeviceNameUpdate | null; exec_enabled?: boolean; remote_approval_enabled?: boolean; remote_approval_mode?: RemoteApprovalMode; legacy_api_enabled?: boolean; search_backend?: SearchBackendSettings };
  suggested_device_name: string | null;
  status: TunnelStatus;
  stats: ActivityStats & { file_activity: ActivityStats };
  dependencies: { tailscale: boolean; cloudflared: boolean; simulated: boolean };
  capabilities: { enabled: boolean; tools: string[] }; version: string;
  autostart: boolean | null; update_configured: boolean;
  platform?: "windows" | "macos" | "linux" | string;
  in_app_update_supported?: boolean;
  auto_update_check_enabled?: boolean;
  install_kind?: string;
  log_bytes: number;
  log_errors: string[];
}
export interface LegacyState {
  tasks: Array<{ name: string; exists: boolean; enabled: boolean; running: boolean }>;
  port_occupied: boolean; needs_takeover: boolean; can_restore: boolean; migration_phase: string | null;
}
export interface ActivityStats { total: number; authed: number; auth_failures: number; completed: number; errors: number; read_bytes: number; written_bytes: number; last_request: string | null; trend: Array<{ minute: number; requests: number; errors: number }> }
export interface LogRecord { seq: number; kind: "audit" | "runtime"; text: string; persisted: boolean }
export interface LogBatch { entries: LogRecord[]; last_seq: number; gap: boolean; truncated: boolean; error: string | null }

export function useBridge() {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [legacy, setLegacy] = useState<LegacyState | null>(null);
  const [tailscalePreflight, setTailscalePreflight] = useState<TailscalePreflight | null>(null);
  const [preflightChecking, setPreflightChecking] = useState(false);
  const [nativeVisible, setNativeVisible] = useState(false);
  const [documentVisible, setDocumentVisible] = useState(() => !document.hidden);
  const windowVisible = nativeVisible && documentVisible;
  const legacyRequest = useRef(0);
  const preflightRequest = useRef(0);
  const request = useRef(0);
  const current = useRef<Snapshot | null>(null);
  const retired = useRef(new Set<string>());
  const extrasRevision = useRef(-1);
  const accept = useCallback((next: Snapshot, pull: boolean, requestedRun?: string) => {
    const previous = current.current;
    if (retired.current.has(next.run_id)) return;
    const changed = previous && previous.run_id !== next.run_id;
    if (changed) {
      if (pull && requestedRun !== previous.run_id) return;
      retired.current.add(previous.run_id);
      extrasRevision.current = -1;
    }
    const base = changed ? null : previous;
    const newer = !base || next.revision >= base.revision;
    const extras = pull && next.revision >= extrasRevision.current;
    if (!newer && !extras) return;
    let merged = newer ? { ...base, ...next, received_at: Date.now(), received_tick: performance.now() } : base!;
    if (extras) {
      extrasRevision.current = next.revision;
      const {
        autostart,
        platform,
        update_configured,
        in_app_update_supported,
        auto_update_check_enabled,
        install_kind,
      } = next;
      merged = {
        ...merged,
        autostart,
        platform,
        update_configured,
        in_app_update_supported,
        auto_update_check_enabled,
        install_kind,
      };
    }
    current.current = merged;
    setSnapshot(merged);
  }, []);
  const operationId = useRef(0);
  const operations = useRef(new Map<number, string>());
  const legacyChecked = useRef(false);
  const refresh = useCallback(async (refreshDependencies = false) => {
    if (!isTauri()) { setError("请从 MuseLink 桌面程序打开。浏览器页面不会连接或操作本机服务。"); return; }
    const id = ++request.current;
    const requestedRun = current.current?.run_id;
    try {
      const result = await invoke<Snapshot>("get_snapshot", { refreshDependencies });
      accept(result, true, requestedRun);
      if (id === request.current) {
        setError((prev) => (prev?.startsWith("读取连接器状态失败：") ? null : prev));
      }
    } catch (e) { if (id === request.current) setError(`读取连接器状态失败：${String(e)}`); }
  }, [accept]);
  const refreshNow = useCallback(() => refresh(true), [refresh]);
  const checkTailscalePreflight = useCallback(async (force = false): Promise<TailscalePreflight | null> => {
    if (!isTauri()) return null;
    const id = ++preflightRequest.current;
    setPreflightChecking(true);
    try {
      const result = await invoke<TailscalePreflight | null>("check_tailscale_preflight", { force });
      if (id === preflightRequest.current) setTailscalePreflight(result);
      return result;
    } catch {
      return null;
    } finally {
      if (id === preflightRequest.current) setPreflightChecking(false);
    }
  }, []);
  const checkLegacy = useCallback(async () => {
    if (!isTauri()) return;
    const id = ++legacyRequest.current;
    try { const value = await invoke<LegacyState>("check_legacy"); if (id === legacyRequest.current) setLegacy(value); }
    catch { return; }
  }, []);
  useEffect(() => {
    if (!windowVisible || legacyChecked.current) return;
    legacyChecked.current = true;
    void checkLegacy();
  }, [checkLegacy, windowVisible]);

  useEffect(() => {
    if (!isTauri()) { void refresh(); return; }
    let disposed = false;
    let visibilityVersion = 0;
    const onDocumentVisibility = () => setDocumentVisible(!document.hidden);
    document.addEventListener("visibilitychange", onDocumentVisibility);
    onDocumentVisibility();
    const subscription = listen<boolean>("desktop-visibility", ({ payload }) => {
      visibilityVersion++;
      if (!disposed) setNativeVisible(payload);
    }).catch(() => undefined);
    void subscription.then(async () => {
      const version = visibilityVersion;
      const visible = await getCurrentWindow().isVisible().catch(() => !document.hidden);
      if (!disposed && version === visibilityVersion) setNativeVisible(visible);
    });
    return () => {
      disposed = true;
      document.removeEventListener("visibilitychange", onDocumentVisibility);
      void subscription.then(stop => stop?.());
    };
  }, [refresh]);
  useEffect(() => {
    let disposed = false;
    const subscriptions = isTauri() ? Promise.allSettled([
      listen<Snapshot>("bridge-snapshot", ({ payload }) => { if (!disposed) accept(payload, false); }),
    ]).then(results => {
      const stops = results.flatMap(result => result.status === "fulfilled" ? [result.value] : []);
      if (!disposed && results.some(result => result.status === "rejected")) setError("状态事件订阅失败，已使用定时刷新；请重启连接器恢复实时状态。");
      return stops;
    }) : Promise.resolve([]);
    return () => { disposed = true; void subscriptions.then(stops => stops.forEach(stop => stop())); };
  }, [accept]);
  const fastPoll = snapshot?.index_status?.state === "indexing"
    || Boolean(snapshot?.file_access && snapshot.file_access.search !== "off" && snapshot.index_status?.state === "waiting")
    || Boolean(snapshot?.pending_approvals?.length)
    || Boolean(snapshot?.remote_approval?.pending_pairing);
  const toolMissing = Boolean(
    snapshot
    && snapshot.profile === "production"
    && (snapshot.desktop.provider.kind === "cloudflare_named"
      ? !snapshot.dependencies.cloudflared
      : !snapshot.dependencies.tailscale),
  );
  const preflightNeedsRecheck = Boolean(
    snapshot
    && snapshot.profile === "production"
    && snapshot.dependencies.tailscale
    && tailscalePreflight
    && tailscalePreflight.state !== "ready",
  );
  useEffect(() => {
    if (!windowVisible) return;
    void refresh(toolMissing);
    if (preflightNeedsRecheck) void checkTailscalePreflight(true);
    const timer = setInterval(() => void refresh(toolMissing), fastPoll ? 1500 : 15000);
    return () => clearInterval(timer);
  }, [refresh, windowVisible, fastPoll, toolMissing, preflightNeedsRecheck, checkTailscalePreflight]);
  const run = useCallback(async <T,>(label: string, command: string, args?: Record<string, unknown>, success?: string, reportError = true): Promise<{ ok: true; data: T } | { ok: false; error: string }> => {
    const id = ++operationId.current;
    operations.current.set(id, label); setBusy(label); setError(null);
    try {
      const data = await invoke<T>(command, args);
      if (success) toast.success(success);
      await refresh();
      if (command === "takeover_legacy" || command === "restore_legacy") await checkLegacy();
      return { ok: true, data };
    } catch (e) { const message = String(e); if (reportError) setError(message); return { ok: false, error: message }; }
    finally { operations.current.delete(id); setBusy([...operations.current.values()][operations.current.size - 1] ?? null); }
  }, [refresh, checkLegacy]);
  return {
    snapshot,
    error,
    setError,
    busy,
    run,
    refresh: refreshNow,
    legacy,
    windowVisible,
    tailscalePreflight,
    preflightChecking,
    checkTailscalePreflight,
  };
}
export type BridgeModel = ReturnType<typeof useBridge>;
export const providerLabels = {
  tailscale: "Tailscale Funnel",
  tailscale_serve: "Tailscale Serve（仅 Tailnet 内网）",
  cloudflare_named: "Cloudflare 命名隧道（自有域名）",
} as const satisfies Record<ProviderKind, string>;
export const formatTime = (value: string, language: Language) => new Date(value).toLocaleString(language, { hour12: false });
export function formatBytes(value: number) { if (value < 1024) return `${value} B`; if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KiB`; return `${(value / 1024 / 1024).toFixed(2)} MiB`; }
