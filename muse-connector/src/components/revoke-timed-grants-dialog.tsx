import { useEffect, useMemo, useState } from "react";
import { AlertTriangle } from "lucide-react";
import { toast } from "sonner";
import { useLanguage } from "@/lib/i18n";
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
import { ScrollArea } from "@/components/ui/scroll-area";
import type { BridgeModel, RevokeTimedOutcome } from "@/lib/use-bridge";

import { GrantTime } from "./grant-time";

export function reportRevocation(result: RevokeTimedOutcome, t: ReturnType<typeof useLanguage>["t"]) {
  const notify = result.skipped_grants ? toast.warning : toast.success;
  notify([
    result.revoked_grants && t("已收回 {0} 项授权", result.revoked_grants),
    result.skipped_grants && t("已跳过 {0} 项已变更或失效的授权", result.skipped_grants),
    result.aborted_jobs && t("已中止 {0} 个运行中命令", result.aborted_jobs),
    result.cleared_sessions && t("已清除 {0} 个会话", result.cleared_sessions),
  ].filter(Boolean).join(" · ") || t("没有可收回的授权"));
}

export default function RevokeTimedGrantsDialog({
  open,
  onOpenChange,
  bridge,
  preselectedIds,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  bridge: BridgeModel;
  preselectedIds?: string[] | null;
}) {
  const { t } = useLanguage();
  const grants = bridge.snapshot?.timed_grants ?? [];
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [abortRunning, setAbortRunning] = useState(true);
  const [clearSessions, setClearSessions] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    // 仅在打开弹窗时初始化默认勾选；运行中命令数量波动时绝不重置用户的勾选状态。
    setAbortRunning(true);
    setClearSessions(false);
    const valid = new Set(grants.map((g) => g.grant_id));
    if (preselectedIds) {
      const next = preselectedIds.filter((id) => valid.has(id));
      setSelectedIds(next);
    } else {
      setSelectedIds(grants.map((g) => g.grant_id));
    }
  }, [open, preselectedIds]);

  useEffect(() => {
    if (!open) return;
    if (grants.length === 0) {
      onOpenChange(false);
      return;
    }
    const valid = new Set(grants.map((g) => g.grant_id));
    setSelectedIds(prev => prev.every(id => valid.has(id)) ? prev : prev.filter(id => valid.has(id)));
  }, [open, grants, onOpenChange]);

  const selectedGrants = useMemo(
    () => grants.filter((g) => selectedIds.includes(g.grant_id)),
    [grants, selectedIds],
  );
  const isMultiMode = grants.length > 1;
  const allSelected = grants.length > 0 && selectedGrants.length === grants.length;
  const runningGrants = useMemo(() => grants.filter((g) => g.running_jobs > 0), [grants]);
  const hasMixedRunning = runningGrants.length > 0 && runningGrants.length < grants.length;

  const selectedRunningJobs = useMemo(
    () => selectedGrants.reduce((sum, g) => sum + g.running_jobs, 0),
    [selectedGrants],
  );
  const selectedSessions = useMemo(
    () => selectedGrants.reduce((sum, g) => sum + g.active_sessions, 0),
    [selectedGrants],
  );

  const willAbort = abortRunning && selectedRunningJobs > 0;

  const toggleGrant = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
  };

  const submit = async () => {
    if (selectedGrants.length === 0 || submitting) return;
    setSubmitting(true);
    try {
      const res = await bridge.run<RevokeTimedOutcome>(
        t("正在收回限时免审批"),
        "revoke_timed_auto_approve_batch",
        {
          grantIds: selectedGrants.map((g) => g.grant_id),
          abortRunning: willAbort,
          clearSessions: selectedSessions > 0 && clearSessions,
        },
      );
      if (res.ok) {
        reportRevocation(res.data, t);
        onOpenChange(false);
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[90dvh] max-w-xl flex-col gap-4 overflow-hidden rounded-2xl border-border bg-card p-6">
        <DialogHeader className="gap-1.5">
          <DialogTitle className="flex items-center gap-2 text-[17px] leading-6 font-bold text-foreground">
            <AlertTriangle className={willAbort ? "size-[18px] shrink-0 text-status-error" : "size-[18px] shrink-0 text-status-warning"} />
            <span>{t("收回限时免审批")}</span>
          </DialogTitle>
          <DialogDescription className="text-caption leading-[21px] text-muted-foreground">
            {isMultiMode
              ? t("勾选要收回免审批权限的 Muse；正在运行的命令可按需一并中止。")
              : t("确认收回该 Muse 的限时免审批权限；正在运行的命令可按需一并中止。")}
          </DialogDescription>
        </DialogHeader>

        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto pr-1 text-sm">
          <div className="flex flex-col gap-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-caption font-medium text-muted-foreground">{t("活跃的限时免审批")}</span>
              {isMultiMode ? (
                <div className="flex items-center gap-2.5 text-xs">
                  <button
                    type="button"
                    onClick={() => setSelectedIds(allSelected ? [] : grants.map((g) => g.grant_id))}
                    className="cursor-pointer font-medium text-foreground underline underline-offset-2 hover:opacity-80"
                  >
                    {allSelected ? t("取消全选") : t("全选")}
                  </button>
                  {hasMixedRunning ? (
                    <button
                      type="button"
                      onClick={() => setSelectedIds(runningGrants.map((g) => g.grant_id))}
                      className="cursor-pointer font-medium text-status-warning underline underline-offset-2 hover:opacity-80"
                    >
                      {t("仅选运行中")}
                    </button>
                  ) : null}
                  <span className="tabular-nums text-muted-foreground">
                    {t("已选 {0}/{1}", selectedGrants.length, grants.length)}
                  </span>
                </div>
              ) : null}
            </div>

            <div className="overflow-hidden rounded-xl border border-border bg-segmented-bg p-1.5">
              <ScrollArea
                type="hover"
                scrollHideDelay={150}
                className="[&>[data-slot=scroll-area-viewport]]:max-h-[350px]"
              >
                <div className="flex flex-col gap-1.5">
                  {grants.map((grant) => {
                    const checked = selectedIds.includes(grant.grant_id);
                    return (
                      <label
                        key={grant.grant_id}
                        className={`flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2.5 transition-colors ${
                          checked ? "border-ring/70 bg-accent/60" : "border-border bg-card/70 hover:bg-accent/40"
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleGrant(grant.grant_id)}
                          className={`mt-0.5 size-4 shrink-0 cursor-pointer rounded ${
                            grant.tier === "full" ? "accent-checkbox-danger" : "accent-checkbox-info"
                          }`}
                        />
                        <div className="flex min-w-0 flex-1 flex-col gap-1">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex min-w-0 items-center gap-2">
                              <span className="truncate text-sm font-medium text-foreground">
                                {grant.token_label}
                              </span>
                              <Badge variant={grant.tier === "full" ? "danger" : "warning"}>
                                {grant.tier === "full" ? t("完全放行") : t("沙箱内免审批")}
                              </Badge>
                            </div>
                            {grant.running_jobs > 0 ? (
                              <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
                                <span className="size-1.5 rounded-full bg-status-success" aria-hidden="true" />
                                {t("{0} 个命令执行中", grant.running_jobs)}
                              </span>
                            ) : (
                              <span className="shrink-0 text-xs text-muted-foreground">{t("空闲")}</span>
                            )}
                          </div>
                          <div className="font-mono text-xs tabular-nums text-muted-foreground">
                            <GrantTime snapshot={bridge.snapshot} expires={grant.expires_at_ms} mode="remaining" />
                          </div>
                        </div>
                      </label>
                    );
                  })}
                </div>
              </ScrollArea>
            </div>
          </div>

          {(selectedRunningJobs > 0 || selectedSessions > 0) ? (
            <div className="flex flex-col gap-2.5">
              {selectedRunningJobs > 0 ? (
                <label className="flex cursor-pointer items-center gap-2 text-caption text-foreground">
                  <input
                    type="checkbox"
                    checked={abortRunning}
                    onChange={(e) => setAbortRunning(e.target.checked)}
                    className="size-4 shrink-0 cursor-pointer rounded accent-checkbox-danger"
                  />
                  <span>{t("同时中止所选 Muse 正在运行的所有命令（{0} 个）", selectedRunningJobs)}</span>
                </label>
              ) : null}

              {selectedSessions > 0 ? (
                <label className="flex cursor-pointer items-center gap-2 text-caption text-muted-foreground">
                  <input
                    type="checkbox"
                    checked={clearSessions}
                    onChange={(e) => setClearSessions(e.target.checked)}
                    className="size-4 shrink-0 cursor-pointer rounded accent-checkbox-info"
                  />
                  <span>{t("同时清空关联的 4 小时项目会话的临时授权（{0} 项）", selectedSessions)}</span>
                </label>
              ) : null}
            </div>
          ) : null}
        </div>

        <DialogFooter className="shrink-0 gap-2 pt-1">
          <Button type="button" variant="secondary" onClick={() => onOpenChange(false)}>
            {t("取消")}
          </Button>
          <Button
            type="button"
            variant={willAbort ? "danger" : "warning"}
            disabled={selectedGrants.length === 0 || submitting}
            onClick={() => void submit()}
          >
            {selectedGrants.length === 0
              ? t("收回授权")
              : willAbort
                ? t("收回并中止 {0} 个命令", selectedRunningJobs)
                : t("收回 {0} 项授权", selectedGrants.length)}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
