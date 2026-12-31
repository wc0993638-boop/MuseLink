import { useEffect, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow, LogicalSize, PhysicalPosition } from "@tauri-apps/api/window";
import appIcon from "../../src-tauri/icons/128x128.png";
import { detectBrowserLanguage, LanguageProvider, useLanguage, type Language } from "@/lib/i18n";
import type { Snapshot } from "@/lib/use-bridge";

// 桌面悬浮图标：小乖原始头像（原样圆形裁切，不抠背景）。待机播休闲动画，有真实活动（命令执行、待审批、
// 文件活动、协作任务进行中）时切工作动画；单击打开主窗口，拖动移动，右键菜单。
const IDLE_VIDEO = `${import.meta.env.BASE_URL}assets/avatar-idle.mp4`;
const WORKING_VIDEO = `${import.meta.env.BASE_URL}assets/avatar-working.mp4`;
// 文件活动是瞬时的，活动后保持工作动画几秒再回待机，避免频繁闪烁。
const ACTIVITY_HOLD_MS = 4000;
// 阴影边距（逻辑像素）：窗口比胶囊大一圈透明边，B 版阴影（0 4px 18px）才不会被窗口裁掉。
// 左右 20 / 上 16 / 下 24 覆盖阴影扩散范围；胶囊贴边、保存位置都按胶囊本身算（见 float_icon.rs）。
const SHADOW_PAD_X = 20;
const SHADOW_PAD_TOP = 16;
const SHADOW_PAD_BOTTOM = 24;

function snapshotBusy(snapshot: Snapshot): boolean {
  return (
    snapshot.pending_approvals.length > 0
    || Boolean(snapshot.pending_connection_switch)
    || snapshot.timed_grants.some(grant => grant.running_jobs > 0)
    || snapshot.recent_execs.some(exec => exec.status === "running" || exec.status === "awaiting_approval")
    || (snapshot.agent_tasks?.in_progress_count ?? 0) > 0
    || (snapshot.agent_tasks?.pending_approvals.length ?? 0) > 0
  );
}

export default function FloatBall() {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [working, setWorking] = useState(false);
  const [updateVersion, setUpdateVersion] = useState<string | null>(null);
  const lastFileTotal = useRef<number | null>(null);
  const lastActivityAt = useRef(0);
  const busyNow = useRef(false);

  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    const accept = (next: Snapshot) => {
      if (disposed) return;
      const fileTotal = next.stats?.file_activity?.total ?? 0;
      if (lastFileTotal.current !== null && fileTotal > lastFileTotal.current) {
        lastActivityAt.current = Date.now();
      }
      lastFileTotal.current = fileTotal;
      busyNow.current = snapshotBusy(next);
      setSnapshot(next);
      setWorking(busyNow.current || Date.now() - lastActivityAt.current < ACTIVITY_HOLD_MS);
    };
    const refresh = () => {
      void invoke<Snapshot>("get_snapshot", {})
        .then(accept)
        .catch(() => {});
    };
    refresh();
    const poll = setInterval(refresh, 2000);
    const holdTick = setInterval(() => {
      setWorking(busyNow.current || Date.now() - lastActivityAt.current < ACTIVITY_HOLD_MS);
    }, 1000);
    const subscription = listen<Snapshot>("bridge-snapshot", ({ payload }) => accept(payload))
      .catch(() => null);
    return () => {
      disposed = true;
      clearInterval(poll);
      clearInterval(holdTick);
      void subscription.then(stop => stop?.());
    };
  }, []);

  // 记住拖到的位置，下次启动回到原处（首次读到的位置只作基准，不回写）。
  useEffect(() => {
    if (!isTauri()) return;
    let last: { x: number; y: number } | null = null;
    const timer = setInterval(() => {
      void getCurrentWindow()
        .outerPosition()
        .then(position => {
          // 保存胶囊本身的位置（窗口位置 + 阴影边距），旧版保存的也是胶囊位置，升级后不跳位。
          const scale = window.devicePixelRatio || 1;
          const pill = {
            x: position.x + Math.round(SHADOW_PAD_X * scale),
            y: position.y + Math.round(SHADOW_PAD_TOP * scale),
          };
          if (last && (pill.x !== last.x || pill.y !== last.y)) {
            void invoke("float_save_position", { x: pill.x, y: pill.y }).catch(() => {});
          }
          last = pill;
        })
        .catch(() => {});
    }, 2000);
    return () => clearInterval(timer);
  }, []);

  // 有新版本时悬浮图标右上角亮红点提示，单击打开主窗口即可看到更新提示并升级。
  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    const accept = (result: { available?: boolean; version?: string | null } | null) => {
      if (!disposed) setUpdateVersion(result?.available && result.version ? result.version : null);
    };
    const refresh = () => {
      void invoke<{ result: { available?: boolean; version?: string | null } | null }>(
        "get_update_state",
        { consumePrompt: false },
      )
        .then(state => accept(state.result))
        .catch(() => {});
    };
    refresh();
    const poll = setInterval(refresh, 60000);
    const subscription = listen<{ available?: boolean; version?: string | null }>(
      "update-status-changed",
      ({ payload }) => accept(payload),
    ).catch(() => null);
    return () => {
      disposed = true;
      clearInterval(poll);
      void subscription.then(stop => stop?.());
    };
  }, []);

  const language: Language = snapshot?.desktop.language ?? detectBrowserLanguage();
  return (
    <LanguageProvider language={language}>
      <Ball snapshot={snapshot} working={working} updateVersion={updateVersion} />
    </LanguageProvider>
  );
}

function Ball({ snapshot, working, updateVersion }: { snapshot: Snapshot | null; working: boolean; updateVersion: string | null }) {
  const { t } = useLanguage();
  const [failedVideos, setFailedVideos] = useState<ReadonlySet<string>>(new Set());
  const press = useRef<{ x: number; y: number; at: number; dragged: boolean; winX: number; winY: number } | null>(null);
  const pillRef = useRef<HTMLDivElement | null>(null);

  // 窗口 = 胶囊 + 一圈透明阴影边距；贴边按胶囊算（后端弹回时扣除边距），胶囊仍贴边零间隙。
  useEffect(() => {
    if (!isTauri() || !pillRef.current) return;
    let lastWidth = 0;
    const observer = new ResizeObserver(entries => {
      const width = Math.ceil(entries[0].borderBoxSize?.[0]?.inlineSize ?? entries[0].contentRect.width);
      if (width > 0 && Math.abs(width - lastWidth) > 1) {
        lastWidth = width;
        void getCurrentWindow()
          .setSize(new LogicalSize(width + SHADOW_PAD_X * 2, 40 + SHADOW_PAD_TOP + SHADOW_PAD_BOTTOM))
          .catch(() => {});
      }
    });
    observer.observe(pillRef.current);
    return () => observer.disconnect();
  }, []);

  const health = snapshot?.status.health;
  const dotColor =
    health === "Up"
      ? "var(--status-success)"
      : health === "Down" || health === "Conflict"
        ? "var(--status-error)"
        : health === "Paused"
          ? "var(--muted-foreground)"
          : "var(--status-warning)";
  const permanent = snapshot?.timed_grants.some(grant => grant.duration_sec === 0) ?? false;
  // 显示名：设置里手动填的优先；否则用连接的 Muse 同步过来的名字（最近用过的令牌）；都没有才显示小乖。
  const connectedName = [...(snapshot?.agent_tokens ?? [])]
    .filter(token => token.enabled && token.muse_name?.trim())
    .sort((a, b) => (b.last_used_at ?? "").localeCompare(a.last_used_at ?? ""))[0]?.muse_name?.trim();
  const displayName = snapshot?.desktop.floating_name_override?.trim() || connectedName || "小乖";
  const title = [
    t("打开 MuseLink"),
    working ? t("{0}正在工作", displayName) : t("{0}待机中", displayName),
    permanent ? t("永久授权") : null,
    updateVersion ? t("发现新版本 v{0}", updateVersion) : null,
  ]
    .filter(Boolean)
    .join(" · ");

  const markFailed = (name: string) =>
    setFailedVideos(previous => new Set(previous).add(name));

  return (
    <div
      style={{
        width: "100%",
        height: "100%",
        display: "grid",
        justifyItems: "center",
        alignContent: "start",
        paddingTop: SHADOW_PAD_TOP,
        paddingBottom: SHADOW_PAD_BOTTOM,
        boxSizing: "border-box",
        background: "transparent",
        pointerEvents: "none",
      }}
    >
      <div
        ref={pillRef}
        role="button"
        aria-label={title}
        title={title}
        onPointerDown={event => {
        if (event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        press.current = { x: event.screenX, y: event.screenY, at: Date.now(), dragged: false, winX: 0, winY: 0 };
        if (isTauri()) {
          void getCurrentWindow().outerPosition().then(position => {
            if (press.current) { press.current.winX = position.x; press.current.winY = position.y; }
          }).catch(() => {});
        }
      }}
        onPointerMove={event => {
        const current = press.current;
        if (!current || !isTauri()) return;
        const scale = window.devicePixelRatio || 1;
        const dx = (event.screenX - current.x) * scale;
        const dy = (event.screenY - current.y) * scale;
        if (!current.dragged && Math.hypot(dx, dy) <= 4) return;
        current.dragged = true;
        void getCurrentWindow().setPosition(new PhysicalPosition(Math.round(current.winX + dx), Math.round(current.winY + dy))).catch(() => {});
      }}
        onPointerUp={event => {
        const current = press.current;
        press.current = null;
        if (!current || current.dragged || event.button !== 0) return;
        if (Date.now() - current.at < 500 && isTauri()) {
          void invoke("float_open_main").catch(() => {});
        }
      }}
        onContextMenu={event => {
        event.preventDefault();
        if (isTauri()) void invoke("float_menu").catch(() => {});
      }}
        style={{
          position: "relative",
          width: "fit-content",
          minWidth: 96,
          maxWidth: 196,
          height: 40,
          borderRadius: 999,
          background: "#fff",
          display: "flex",
          alignItems: "center",
          gap: 7,
          padding: "0 14px 0 4px",
          overflow: "hidden",
          boxSizing: "border-box",
          cursor: "pointer",
          userSelect: "none",
          WebkitUserSelect: "none",
          touchAction: "none",
          pointerEvents: "auto",
          boxShadow:
            "0 4px 18px rgba(0,0,0,.28), 0 1px 4px rgba(0,0,0,.18), 0 0 0 1px rgba(0,0,0,.06)",
        }}
      >
        <div style={{ position: "relative", width: 32, height: 32, flex: "none", borderRadius: "50%", overflow: "hidden", background: "transparent" }}>
          <div style={{ position: "absolute", inset: 0, borderRadius: "50%", overflow: "hidden", background: "transparent" }}>
            {failedVideos.has("idle") && failedVideos.has("working") ? (
              <img src={appIcon} alt="" draggable={false} style={{ width: "100%", height: "100%", objectFit: "cover", pointerEvents: "none" }} />
            ) : (
              <>
                <video src={IDLE_VIDEO} muted loop autoPlay playsInline preload="auto" draggable={false} onError={() => markFailed("idle")} style={{ position: "absolute", inset: 0, width: "100%", height: "100%", objectFit: "cover", pointerEvents: "none", opacity: working && !failedVideos.has("working") ? 0 : 1, transition: "opacity 0.25s ease" }} />
                <video src={WORKING_VIDEO} muted loop autoPlay playsInline preload="auto" draggable={false} onError={() => markFailed("working")} style={{ position: "absolute", inset: 0, width: "100%", height: "100%", objectFit: "cover", pointerEvents: "none", opacity: working && !failedVideos.has("working") ? 1 : 0, transition: "opacity 0.25s ease" }} />
              </>
            )}
          </div>
          <span aria-hidden style={{ position: "absolute", right: 0, bottom: 0, width: 10, height: 10, borderRadius: "50%", background: dotColor, border: "2px solid #fff", pointerEvents: "none", boxSizing: "border-box" }} />
        </div>
        <span style={{ fontSize: 15, lineHeight: 1, color: "#222", fontFamily: '"Microsoft YaHei", "Segoe UI", system-ui, sans-serif', pointerEvents: "none", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{displayName}</span>
        {updateVersion ? (
          <span aria-hidden style={{ position: "absolute", right: 2, top: 2, minWidth: 16, height: 16, padding: "0 4px", borderRadius: 999, background: "var(--status-error)", color: "#fff", fontSize: 11, fontWeight: 700, lineHeight: "16px", textAlign: "center", border: "2px solid #fff", pointerEvents: "none", boxSizing: "border-box" }}>↑</span>
        ) : permanent ? (
          <span aria-hidden style={{ position: "absolute", right: 4, top: 4, width: 10, height: 10, borderRadius: "50%", background: "var(--status-warning)", border: "2px solid #fff", pointerEvents: "none", boxSizing: "border-box" }} />
        ) : null}
      </div>
    </div>
  );
}
