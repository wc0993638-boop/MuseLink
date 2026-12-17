import { useEffect, useState } from "react";
import { AlertTriangle, ArrowRight, Clock, KeyRound, Network } from "lucide-react";
import { useLanguage, type Translate } from "@/lib/i18n";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Separator } from "@/components/ui/separator";
import type { BridgeModel, ConnectionSwitchView } from "@/lib/use-bridge";

function formatProviderDisplay(
  t: Translate,
  provider: ConnectionSwitchView["from_provider"],
  port: number | null,
) {
  const base =
    provider === "tailscale_serve"
      ? "Tailscale Serve"
      : provider === "cloudflare_named"
        ? t("Cloudflare 命名隧道")
        : "Tailscale Funnel";
  if (provider !== "cloudflare_named" && typeof port === "number" && port !== 443) {
    return `${base} :${port}`;
  }
  return base;
}

export default function ConnectionSwitchDialog({ bridge }: { bridge: BridgeModel }) {
  const { t } = useLanguage();
  const current = bridge.snapshot?.pending_connection_switch ?? null;
  const [now, setNow] = useState(() => Date.now());
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!current) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [current?.id]);

  if (!current) return null;

  const remaining = Math.max(0, Math.ceil((current.expires_at_ms - now) / 1000));
  const expired = remaining <= 0;
  const disabled = submitting || !!bridge.busy || expired;
  const expandingPublic = current.exposure_change === "expand_to_public";
  const narrowingTailnet = current.exposure_change === "narrow_to_tailnet";

  const resolve = async (approve: boolean) => {
    if (disabled) return;
    setSubmitting(true);
    try {
      await bridge.run(
        t("正在处理通道切换确认"),
        "resolve_connection_switch",
        { id: current.id, approve },
        approve ? t("已确认，即将切换连接方式") : t("已拒绝通道切换请求"),
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open onOpenChange={() => undefined}>
      <DialogContent
        showCloseButton={false}
        onOpenAutoFocus={(event) => event.preventDefault()}
        onEscapeKeyDown={(event) => {
          event.preventDefault();
          void resolve(false);
        }}
        onPointerDownOutside={(event) => event.preventDefault()}
        className="max-w-xl gap-4 rounded-xl"
      >
        <DialogHeader className="gap-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <Network className="size-4 shrink-0" />
            <DialogTitle className="text-base font-bold">
              {t("确认切换连接方式？")}
            </DialogTitle>
          </div>
          <DialogDescription className="text-caption">
            {t("通道切换仅允许在本机确认，AI 无法静默修改。请核对目标方式与暴露面变化后再决定。")}
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-3.5 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={expandingPublic ? "danger" : "warning"}>
              {expandingPublic
                ? t("暴露面扩大：内网 → 公网")
                : narrowingTailnet
                  ? t("暴露面收窄：公网 → 仅内网")
                  : t("公网通道切换")}
            </Badge>
            <span className="ml-auto inline-flex items-center gap-1 text-caption tabular-nums text-muted-foreground">
              <Clock className="size-3.5" />
              {t("剩余 {0} 秒", remaining)}
            </span>
          </div>

          <div className="flex flex-col gap-1.5 rounded-md border bg-muted/40 p-3">
            <span className="inline-flex items-center gap-1.5 text-caption text-muted-foreground">
              <KeyRound className="size-3.5" />
              {t("发起请求的 Muse")}
            </span>
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium text-foreground">
                {current.muse_name ?? t("未上报名称")}
              </span>
              {current.token_note ? (
                <Badge variant="secondary">{current.token_note}</Badge>
              ) : null}
              <code className="font-mono text-caption text-muted-foreground">{current.token_hint}</code>
            </div>
            {current.previous_muse_name ? (
              <span className="text-caption text-status-warning">
                {t("提示：此令牌最近曾用名为「{0}」，请结合 Muse 备注核对身份。", current.previous_muse_name)}
              </span>
            ) : null}
          </div>

          <div className="flex flex-col gap-1.5 rounded-md border bg-muted/40 p-3">
            <span className="text-caption text-muted-foreground">{t("切换变更")}</span>
            <div className="flex flex-wrap items-center gap-2 text-sm font-medium text-foreground">
              <span>{formatProviderDisplay(t, current.from_provider, current.from_https_port)}</span>
              <ArrowRight className="size-4 shrink-0 text-muted-foreground" />
              <span>{formatProviderDisplay(t, current.to_provider, current.to_https_port)}</span>
            </div>
          </div>

          <div
            role="alert"
            className={
              expandingPublic
                ? "flex items-start gap-2 rounded-md border border-danger-border bg-danger-surface/65 p-3 text-caption text-danger-foreground"
                : "flex items-start gap-2 rounded-md border border-status-warning/45 bg-banner-sandbox-bg/30 p-3 text-caption text-foreground"
            }
          >
            <AlertTriangle
              className={
                expandingPublic
                  ? "mt-0.5 size-4 shrink-0 text-status-error"
                  : "mt-0.5 size-4 shrink-0 text-status-warning"
              }
            />
            <div className="flex flex-col gap-1">
              <span>
                {expandingPublic
                  ? t("切换后将转为公网入口（仍需有效令牌）；如开启了远程审批，请保持独立 PIN 开启。")
                  : narrowingTailnet
                    ? t("切换后将关闭公网入口，仅同一 Tailnet 内设备可访问；Muse 云电脑若未加入同一 Tailnet 将会断开。")
                    : t("切换期间当前连接会短暂中断并重新建立。")}
              </span>
              <span className={expandingPublic ? "text-danger-foreground/85" : "text-muted-foreground"}>
                {current.address_will_change
                  ? t("切换后连接地址会改变，请前往「连接」页复制新地址并更新到 Muse。")
                  : t("连接地址不变，切换期间连接会短暂中断。")}
              </span>
            </div>
          </div>

          {current.reason.trim() ? (
            <>
              <Separator />
              <div className="flex flex-col gap-1 text-caption">
                <span className="text-muted-foreground">{t("切换原因")}</span>
                <p className="break-words text-foreground">{current.reason}</p>
              </div>
            </>
          ) : null}
        </div>

        <DialogFooter className="gap-2">
          <Button type="button" variant="outline" disabled={disabled} onClick={() => void resolve(false)}>
            {t("拒绝")}
          </Button>
          <Button
            type="button"
            variant={expandingPublic ? "danger" : "warning"}
            disabled={disabled}
            onClick={() => void resolve(true)}
          >
            {t("确认并切换")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
