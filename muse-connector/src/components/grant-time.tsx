import { useEffect, useRef, useState } from "react";
import { useLanguage } from "@/lib/i18n";
import type { BridgeModel } from "@/lib/use-bridge";

type Snapshot = BridgeModel["snapshot"];

export function formatTimedRemaining(msLeft: number, t: ReturnType<typeof useLanguage>["t"]) {
  const totalSec = Math.max(0, Math.ceil(msLeft / 1000));
  if (totalSec > 86400) {
    const totalHours = Math.ceil(totalSec / 3600);
    const days = Math.floor(totalHours / 24);
    const hours = totalHours % 24;
    return hours > 0 ? t("{0}天 {1}小时", days, hours) : t("{0}天", days);
  }
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(h)}:${pad(m)}:${pad(s)}`;
}

export function useServerTime(snapshot: Snapshot, active = true) {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [active]);
  if (snapshot?.received_at == null || snapshot.server_now_ms == null) return Date.now();
  return snapshot.server_now_ms + Math.max(
    0,
    Date.now() - snapshot.received_at,
    performance.now() - (snapshot.received_tick ?? performance.now()),
  );
}

export function GrantTime({
  snapshot,
  expires,
  mode,
}: {
  snapshot: Snapshot;
  expires: number;
  mode?: "remaining" | "next";
}) {
  const { t } = useLanguage();
  const now = useServerTime(snapshot);
  if (!expires) return <span role="timer" aria-live="off">{t("永久授权")}</span>;
  const text = formatTimedRemaining(expires - now, t);
  return (
    <span role="timer" aria-live="off">
      {mode === "remaining" ? t("剩余 {0}", text) : mode === "next" ? t("最早结束 · {0}", text) : text}
    </span>
  );
}

export function GrantAnnouncements({ snapshot }: { snapshot: Snapshot }) {
  const { t } = useLanguage();
  const grants = snapshot?.timed_grants ?? [];
  const now = useServerTime(snapshot, grants.length > 0);
  const previous = useRef(new Map<string, { label: string; ending: boolean }>());
  const [message, announce] = useState("");
  useEffect(() => {
    const changes: string[] = [];
    const current = new Map<string, { label: string; ending: boolean }>();
    for (const grant of grants) {
      const label = [grant.token_label, t(grant.tier === "full" ? "完全放行" : "沙箱内免审批")].join(" · ");
      const ending = grant.expires_at_ms > 0 && grant.expires_at_ms - now <= 60000;
      const old = previous.current.get(grant.grant_id);
      if (!old || (ending && !old.ending)) {
        changes.push(`${label} · ${t(ending ? "授权将在一分钟内结束" : "授权已生效")}`);
      }
      current.set(grant.grant_id, { label, ending: ending || !!old?.ending });
    }
    for (const [id, old] of previous.current) {
      if (!current.has(id)) changes.push(`${old.label} · ${t("授权已结束")}`);
    }
    previous.current = current;
    if (changes.length) announce(changes.join(", "));
  }, [grants, now, t]);
  return <span role="status" aria-atomic="true" className="sr-only">{message}</span>;
}
