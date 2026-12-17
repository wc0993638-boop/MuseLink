import { useEffect, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import appIcon from "../../src-tauri/icons/128x128.png";
import { detectBrowserLanguage, LanguageProvider, useLanguage, type Language } from "@/lib/i18n";
import type { Snapshot } from "@/lib/use-bridge";

// 桌面悬浮图标：小乖人物（透明背景，无圆底）。待机播休闲动画，有真实活动（命令执行、待审批、
// 文件活动、协作任务进行中）时切工作动画；单击打开主窗口，拖动移动，右键菜单。
const IDLE_VIDEO = `${import.meta.env.BASE_URL}assets/avatar-idle.webm`;
const WORKING_VIDEO = `${import.meta.env.BASE_URL}assets/avatar-working.webm`;
// 文件活动是瞬时的，活动后保持工作动画几秒再回待机，避免频繁闪烁。
const ACTIVITY_HOLD_MS = 4000;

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
          if (last && (position.x !== last.x || position.y !== last.y)) {
            void invoke("float_save_position", { x: position.x, y: position.y }).catch(() => {});
          }
          last = { x: position.x, y: position.y };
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
  const press = useRef<{ x: number; y: number; at: number; dragged: boolean } | null>(null);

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
  const title = [
    t("打开 MuseLink"),
    working ? t("小乖正在工作") : t("小乖待机中"),
    permanent ? t("永久授权") : null,
    updateVersion ? t("发现新版本 v{0}", updateVersion) : null,
  ]
    .filter(Boolean)
    .join(" · ");

  const markFailed = (name: string) =>
    setFailedVideos(previous => new Set(previous).add(name));

  return (
    <div
      role="button"
      aria-label={title}
      title={title}
      style={{
        width: "100%",
        height: "100%",
        display: "grid",
        placeItems: "center",
        background: "transparent",
        cursor: "pointer",
        userSelect: "none",
        WebkitUserSelect: "none",
        touchAction: "none",
      }}
      onPointerDown={event => {
        if (event.button !== 0) return;
        press.current = { x: event.clientX, y: event.clientY, at: Date.now(), dragged: false };
      }}
      onPointerMove={event => {
        const current = press.current;
        if (!current || current.dragged) return;
        if (Math.hypot(event.clientX - current.x, event.clientY - current.y) > 4) {
          current.dragged = true;
          if (isTauri()) void getCurrentWindow().startDragging().catch(() => {});
        }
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
    >
      <div
        style={{
          position: "relative",
          width: 68,
          height: 68,
          background: "transparent",
          filter: "drop-shadow(0 3px 8px rgb(0 0 0 / 0.35))",
        }}
      >
        <div style={{ position: "absolute", inset: 0, background: "transparent" }}>
          {failedVideos.has("idle") && failedVideos.has("working") ? (
            <img
              src={appIcon}
              alt=""
              draggable={false}
              style={{ width: "100%", height: "100%", objectFit: "contain", pointerEvents: "none", background: "transparent" }}
            />
          ) : (
            <>
              <video
                src={IDLE_VIDEO}
                muted
                loop
                autoPlay
                playsInline
                preload="auto"
                draggable={false}
                onError={() => markFailed("idle")}
                style={{
                  position: "absolute",
                  inset: 0,
                  width: "100%",
                  height: "100%",
                  objectFit: "contain",
                  pointerEvents: "none",
                  background: "transparent",
                  opacity: working && !failedVideos.has("working") ? 0 : 1,
                  transition: "opacity 0.25s ease",
                }}
              />
              <video
                src={WORKING_VIDEO}
                muted
                loop
                autoPlay
                playsInline
                preload="auto"
                draggable={false}
                onError={() => markFailed("working")}
                style={{
                  position: "absolute",
                  inset: 0,
                  width: "100%",
                  height: "100%",
                  objectFit: "contain",
                  pointerEvents: "none",
                  background: "transparent",
                  opacity: working && !failedVideos.has("working") ? 1 : 0,
                  transition: "opacity 0.25s ease",
                }}
              />
            </>
          )}
        </div>
        <span
          aria-hidden
          style={{
            position: "absolute",
            right: 1,
            bottom: 1,
            width: 14,
            height: 14,
            borderRadius: "50%",
            background: dotColor,
            border: "2px solid var(--background)",
            pointerEvents: "none",
          }}
        />
        {updateVersion ? (
          <span
            aria-hidden
            style={{
              position: "absolute",
              right: 0,
              top: 0,
              minWidth: 16,
              height: 16,
              padding: "0 4px",
              borderRadius: 999,
              background: "var(--status-error)",
              color: "#fff",
              fontSize: 11,
              fontWeight: 700,
              lineHeight: "16px",
              textAlign: "center",
              border: "2px solid var(--background)",
              pointerEvents: "none",
            }}
          >
            ↑
          </span>
        ) : permanent ? (
          <span
            aria-hidden
            style={{
              position: "absolute",
              right: 1,
              top: 1,
              width: 12,
              height: 12,
              borderRadius: "50%",
              background: "var(--status-warning)",
              border: "2px solid var(--background)",
              pointerEvents: "none",
            }}
          />
        ) : null}
      </div>
    </div>
  );
}
