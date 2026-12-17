import { useLanguage } from "@/lib/i18n";
import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { ScrollText, Copy, Check, Pause, Play, Search, FoldVertical, UnfoldVertical, ChevronLeft, ChevronRight, Upload } from "lucide-react";
import { toast } from "sonner";
import { Card, CardHeader, CardTitle, CardContent, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableHeader, TableHead, TableBody, TableRow, TableCell } from "@/components/ui/table";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle, EmptyDescription } from "@/components/ui/empty";
import { Tooltip, TooltipTrigger, TooltipContent } from "@/components/ui/tooltip";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Notice } from "@/components/feedback";
import LogExportDialog, {
  LogTokenSelectItems,
  buildLogTokenOptions,
  filterLogRows,
  isApprovalEntry,
  isSteadyHealthProbe,
  logLimit,
  mergeCombinedLogs,
  parseLog,
  type LogKind,
  type LogScope,
  type ParsedLog,
} from "@/components/log-export-dialog";
import { formatBytes, formatTime, type BridgeModel, type LogRecord, type LogBatch } from "@/lib/use-bridge";

const kinds = ["audit", "runtime"] as const;
const clock = { en: logClock("en"), "zh-CN": logClock("zh-CN"), ja: logClock("ja"), ko: logClock("ko") };
const dateClock = { en: logDateClock("en"), "zh-CN": logDateClock("zh-CN"), ja: logDateClock("ja"), ko: logDateClock("ko") };

function logClock(language: string) {
  return new Intl.DateTimeFormat(language, { hour: "numeric", minute: "numeric", second: "numeric", hour12: false });
}

function logDateClock(language: string) {
  return new Intl.DateTimeFormat(language, { month: "2-digit", day: "2-digit", hour: "numeric", minute: "numeric", second: "numeric", hour12: false });
}

function startOfTodayMs(nowMs = Date.now()) {
  const start = new Date(nowMs);
  start.setHours(0, 0, 0, 0);
  return start.getTime();
}

type LogEntries = Record<LogKind, ParsedLog[]>;

function useLogFeed(active: boolean) {
  const { t, diagnostic } = useLanguage();
  const [records, setRecords] = useState<LogEntries>({ audit: [], runtime: [] });
  const [generation, setGeneration] = useState(0);
  const after = useRef<Record<LogKind, number | null>>({ audit: null, runtime: null });
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!active || !isTauri()) return;
    let disposed = false;
    let cleared = 0;
    let reading = false;
    let readAgain = false;
    let subscriptionFailed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pending: Record<LogKind, LogRecord[]> = { audit: [], runtime: [] };

    const merge = (kind: LogKind, incoming: LogRecord[], replaceThrough?: number) => {
      if (incoming.length === 0 && replaceThrough === undefined) return;
      setRecords(previous => {
        const before = previous[kind];
        const cache = new Map(before.map(entry => [entry.record.seq, entry]));
        const entries = new Map(cache);
        if (replaceThrough !== undefined) {
          for (const seq of entries.keys()) {
            if (seq <= replaceThrough) entries.delete(seq);
          }
        }
        for (const record of incoming) {
          const cached = cache.get(record.seq);
          entries.set(record.seq, cached?.record.text === record.text && cached.record.persisted === record.persisted
            ? cached : parseLog(record));
        }
        const next = [...entries.values()].sort((a, b) => a.record.seq - b.record.seq).slice(-logLimit);
        return next.length === before.length && next.every((entry, index) => entry === before[index])
          ? previous : { ...previous, [kind]: next };
      });
    };

    const refresh = async () => {
      if (disposed) return;
      if (reading) { readAgain = true; return; }
      reading = true;
      const boundary = cleared;
      try {
        const batches = await Promise.all(kinds.map(kind => invoke<LogBatch>("get_logs", { kind, after: after.current[kind] })));
        if (disposed || boundary !== cleared) return;
        batches.forEach((batch, index) => {
          const kind = kinds[index];
          // Buffered events may arrive before or after the batch that already
          // covers them. Never replay a cleared record into the new generation.
          pending[kind] = pending[kind].filter(row => row.seq > batch.last_seq);
          const replace = batch.gap || after.current[kind] === null;
          after.current[kind] = batch.last_seq;
          merge(kind, batch.entries, replace ? batch.last_seq : undefined);
        });
        const errors = batches.flatMap(batch => batch.error ? [diagnostic(batch.error)] : []);
        if (subscriptionFailed) errors.push(t("日志事件订阅失败，已使用定时补齐。"));
        setError(errors.join(" · ") || null);
      } catch (e) {
        if (!disposed) setError(t("读取日志失败：{0}", diagnostic(String(e))));
      } finally {
        reading = false;
        if (readAgain && !disposed) { readAgain = false; void refresh(); }
      }
    };

    const subscriptions = Promise.allSettled([
      listen<LogRecord>("bridge-log", ({ payload }) => {
        if (disposed) return;
        if (payload.seq <= (after.current[payload.kind] ?? 0)) return;
        const entries = pending[payload.kind];
        entries.push(payload);
        if (entries.length > logLimit) entries.shift();
        timer ??= setTimeout(() => {
          for (const kind of kinds) merge(kind, pending[kind]);
          pending = { audit: [], runtime: [] };
          timer = undefined;
        }, 100);
      }),
      listen<string | null>("bridge-log-gap", ({ payload }) => {
        if (disposed) return;
        if (payload === "cleared") {
          cleared++;
          after.current = { audit: null, runtime: null };
          pending = { audit: [], runtime: [] };
          setRecords({ audit: [], runtime: [] });
          setGeneration(value => value + 1);
        }
        void refresh();
      }),
    ]).then(results => {
      subscriptionFailed = results.some(result => result.status === "rejected");
      if (!disposed) void refresh();
      return results.flatMap(result => result.status === "fulfilled" ? [result.value] : []);
    });
    const fallback = setInterval(() => void refresh(), 15000);
    return () => {
      disposed = true;
      clearInterval(fallback);
      clearTimeout(timer);
      void subscriptions.then(stops => stops.forEach(stop => stop()));
    };
  }, [active, diagnostic, t]);
  return { records, error, generation };
}

type DisplayLogRow = {
  key: string;
  entry: ParsedLog;
  foldedHealthCount: number;
};

function formatDisplaySummary(entry: ParsedLog, foldedHealthCount: number, t: ReturnType<typeof useLanguage>["t"]) {
  if (foldedHealthCount > 0) {
    const endpoint = String(entry.object?.endpoint ?? "/agent/v1/health");
    return foldedHealthCount > 1
      ? t("{0} · 常规健康探测正常（已折叠 {1} 次）", endpoint, foldedHealthCount)
      : t("{0} · 常规健康探测正常", endpoint);
  }
  const endpoint = String(entry.object?.endpoint ?? "");
  if (endpoint === "/internal/approval-expired") {
    const root = entry.object?.root ? String(entry.object.root) : "";
    const detail = entry.object?.path ? String(entry.object.path) : "";
    const token = entry.object?.token_name ? `[${String(entry.object.token_name)}] ` : "";
    return `${token}${t("命令审批已超时")} ${[root, detail].filter(Boolean).join(" ")}`.trim();
  }
  if (endpoint === "/internal/timed-grant") {
    const token = entry.object?.token_name ? `[${String(entry.object.token_name)}] ` : "";
    const detail = entry.object?.path ? String(entry.object.path) : "";
    return `${token}${t("限时免审批变更")} ${detail}`.trim();
  }
  if (endpoint === "/internal/timed-grant-expired") {
    const token = entry.object?.token_name ? `[${String(entry.object.token_name)}] ` : "";
    const detail = entry.object?.path ? String(entry.object.path) : "";
    return `${token}${t("限时免审批已到期")} ${detail}`.trim();
  }
  if (endpoint === "/internal/exec-abort") {
    const token = entry.object?.token_name ? `[${String(entry.object.token_name)}] ` : "";
    const detail = entry.object?.path ? String(entry.object.path) : "";
    return `${token}${t("手动中止命令")} ${detail}`.trim();
  }
  if (endpoint.startsWith("/approval/api/approvals/decide")) {
    const detail = entry.object?.path ? String(entry.object.path) : "";
    const actor = entry.object?.actor ? ` (${String(entry.object.actor)})` : "";
    return `${t("远程命令审批")} ${detail}${actor}`.trim();
  }
  return entry.summary;
}

function runtimeCategoryLabel(entry: ParsedLog, t: ReturnType<typeof useLanguage>["t"]): string | null {
  if (entry.record.kind !== "runtime") return null;
  const category = typeof entry.object?.category === "string" ? entry.object.category : null;
  switch (category) {
    case "tunnel": return t("通道");
    case "index": return t("索引");
    case "health": return t("健康");
    case "service": return t("服务");
    case "internal": return t("内部");
    default: return null;
  }
}

function rowTag(
  entry: ParsedLog,
  showScopeTag: boolean,
  t: ReturnType<typeof useLanguage>["t"],
): { label: string; variant: "secondary" | "outline" } | null {
  if (entry.record.kind === "runtime") {
    const category = runtimeCategoryLabel(entry, t);
    if (category) return { label: category, variant: "secondary" };
    return showScopeTag ? { label: t("运行"), variant: "secondary" } : null;
  }
  if (!showScopeTag) return null;
  return { label: isApprovalEntry(entry) ? t("审批") : t("访问"), variant: "outline" };
}

function resultBadgeVariant(code: string): "danger" | "warning" | null {
  if (code === "error") return "danger";
  if (code === "warning" || code === "warn") return "warning";
  const num = Number(code);
  if (Number.isFinite(num)) {
    if (num >= 500 || num === 401 || num === 403) return "danger";
    if (num >= 400 && num < 500) return "warning";
  }
  return null;
}

function formatResultLabel(code: string, t: ReturnType<typeof useLanguage>["t"]): string {
  if (code === "info") return t("正常");
  if (code === "warning" || code === "warn") return t("警告");
  if (code === "error") return t("失败");
  const num = Number(code);
  if (Number.isFinite(num) && num >= 200 && num < 300) return t("正常");
  return code;
}

function formatDetailResult(code: string, t: ReturnType<typeof useLanguage>["t"]): string {
  const num = Number(code);
  if (Number.isFinite(num)) {
    if (num >= 200 && num < 300) return `${t("正常")} (${num})`;
    if (num >= 500 || num === 401 || num === 403) return `${t("失败")} (${num})`;
    if (num >= 400 && num < 500) return `${t("警告")} (${num})`;
    return String(num);
  }
  return formatResultLabel(code, t);
}

function buildDetailFields(entry: ParsedLog, t: ReturnType<typeof useLanguage>["t"]): {
  headline: string;
  errorText: string | null;
  items: Array<{ label: string; value: string; mono?: boolean; full?: boolean }>;
} {
  const obj = entry.object ?? {};
  const tag = rowTag(entry, true, t);
  const headline = typeof obj.message === "string" && obj.message.trim()
    ? obj.message.trim()
    : formatDisplaySummary(entry, 0, t);
  const errorText = typeof obj.error === "string" && obj.error.trim() ? obj.error.trim() : null;
  const items: Array<{ label: string; value: string; mono?: boolean; full?: boolean }> = [];
  if (tag) items.push({ label: t("类型"), value: tag.label });
  items.push({ label: t("结果"), value: formatDetailResult(entry.code, t) });

  const tokenName = typeof obj.token_name === "string" && obj.token_name.trim() ? obj.token_name.trim() : null;
  const actor = typeof obj.actor === "string" && obj.actor.trim() ? obj.actor.trim() : null;
  if (tokenName) items.push({ label: t("Muse"), value: tokenName });
  if (actor) items.push({ label: t("操作方"), value: actor, mono: true });

  const method = typeof obj.method === "string" && obj.method.trim() ? obj.method.trim() : null;
  const endpoint = typeof obj.endpoint === "string" && obj.endpoint.trim() ? obj.endpoint.trim() : null;
  if (endpoint) {
    items.push({ label: t("接口"), value: method ? `${method} ${endpoint}` : endpoint, mono: true, full: true });
  }

  const root = typeof obj.root === "string" && obj.root.trim() ? obj.root.trim() : null;
  const rawPath = typeof obj.path === "string" && obj.path.trim() ? obj.path.trim() : null;
  const path = rawPath && !(endpoint && endpoint.endsWith(`/${rawPath}`)) ? rawPath : null;
  const location = [root, path].filter(Boolean).join(" / ");
  if (location) {
    items.push({ label: t("路径"), value: location, mono: true, full: true });
  }

  const bytes = typeof obj.bytes === "number" && Number.isFinite(obj.bytes) && obj.bytes > 0 ? obj.bytes : null;
  if (bytes !== null) {
    items.push({ label: t("大小"), value: formatBytes(bytes) });
  }

  return { headline, errorText, items };
}

const LogTableRow = memo(function LogTableRow({
  row,
  showScopeTag,
  todayStartMs,
  show,
}: {
  row: DisplayLogRow;
  showScopeTag: boolean;
  todayStartMs: number;
  show: (entry: ParsedLog, trigger: HTMLButtonElement | null) => void;
}) {
  const { language, t } = useLanguage();
  const detailButton = useRef<HTMLButtonElement>(null);
  const { entry, foldedHealthCount } = row;
  const text = formatDisplaySummary(entry, foldedHealthCount, t);
  const tag = rowTag(entry, showScopeTag, t);
  const resultVariant = resultBadgeVariant(entry.code);
  const resultLabel = formatResultLabel(entry.code, t);
  const formattedTime = entry.time && Number.isFinite(entry.timeMs)
    ? (entry.timeMs >= todayStartMs ? clock[language].format(entry.timeMs) : dateClock[language].format(entry.timeMs))
    : "—";
  return (
    <TableRow className="log-row cursor-pointer" onClick={() => show(entry, detailButton.current)}>
      <TableCell className="w-[1%] whitespace-nowrap text-sm tabular-nums text-muted-foreground">{formattedTime}</TableCell>
      <TableCell className="w-full max-w-0 text-sm">
        <div className="flex min-w-0 items-center gap-2">
          {tag ? (
            <Badge variant={tag.variant} className="min-w-11 shrink-0 justify-center text-[11px]">
              {tag.label}
            </Badge>
          ) : null}
          <Tooltip>
            <TooltipTrigger asChild><span className="min-w-0 flex-1 truncate">{text}</span></TooltipTrigger>
            <TooltipContent className="max-w-sm break-all">{text}</TooltipContent>
          </Tooltip>
        </div>
      </TableCell>
      <TableCell className="w-[1%] whitespace-nowrap">
        <div className="flex items-center gap-1.5">
          <span
            className={`text-caption tabular-nums ${
              resultVariant === "danger"
                ? "text-danger-foreground"
                : resultVariant === "warning"
                  ? "text-warning-foreground"
                  : "text-muted-foreground"
            }`}
          >
            {resultLabel}
          </span>
          {foldedHealthCount > 1 ? <Badge variant="secondary">×{foldedHealthCount}</Badge> : null}
        </div>
      </TableCell>
      <TableCell className="w-[1%] whitespace-nowrap">
        <Button
          ref={detailButton}
          type="button"
          variant="outline"
          size="xs"
          onClick={event => {
            event.stopPropagation();
            show(entry, event.currentTarget);
          }}
          aria-label={t("查看日志 {0} 详情", entry.record.seq)}
        >
          {t("详情")}
        </Button>
      </TableCell>
    </TableRow>
  );
});

export default function Logs({
  bridge,
  selected,
  onOpenClearLogs,
}: {
  bridge: BridgeModel;
  selected: boolean;
  onOpenClearLogs?: () => void;
}) {
  const feed = useLogFeed(selected && bridge.windowVisible);
  return selected ? <LogView bridge={bridge} feed={feed} onOpenClearLogs={onOpenClearLogs} /> : null;
}

function LogView({
  bridge,
  feed,
  onOpenClearLogs,
}: {
  bridge: BridgeModel;
  feed: ReturnType<typeof useLogFeed>;
  onOpenClearLogs?: () => void;
}) {
  const { language, t } = useLanguage();
  const [scope, setScope] = useState<LogScope>("all");
  const [collapseHealth, setCollapseHealth] = useState(true);
  const [query, setQuery] = useState("");
  const search = useDeferredValue(query.toLocaleLowerCase());
  const [resultFilter, setResultFilter] = useState("all");
  const [tokenFilter, setTokenFilter] = useState("all");
  const [windowMinutes, setWindowMinutes] = useState("all");
  const [frozen, setFrozen] = useState<{ records: LogEntries; at: number } | null>(null);
  const [detail, setDetail] = useState<ParsedLog | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const detailTrigger = useRef<HTMLButtonElement | null>(null);
  const closeDetailButton = useRef<HTMLButtonElement | null>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  useEffect(() => {
    setPage(1);
  }, [scope, search, windowMinutes, resultFilter, tokenFilter, collapseHealth, pageSize]);
  useEffect(() => {
    setFrozen(null);
    setDetail(null);
    setExportOpen(false);
  }, [feed.generation]);
  const activeRecords = frozen?.records ?? feed.records;
  const storeTrusted = bridge.snapshot?.token_store_state !== "invalid" && !bridge.snapshot?.setup_error;
  const tokenOptions = useMemo(
    () => buildLogTokenOptions(bridge.snapshot?.agent_tokens, activeRecords.audit, storeTrusted),
    [bridge.snapshot?.agent_tokens, activeRecords.audit, storeTrusted],
  );
  const selectedTokenOption = tokenFilter === "all"
    ? null
    : tokenOptions.find(opt => opt.value === tokenFilter) ?? null;
  const invalidToken = tokenFilter !== "all" && !selectedTokenOption;
  const selectedArchivedToken = Boolean(selectedTokenOption?.archived);
  const filterTime = frozen?.at;
  const source = useMemo(() => {
    if (scope === "all") return mergeCombinedLogs(activeRecords.audit, activeRecords.runtime);
    if (scope === "runtime") return activeRecords.runtime;
    return activeRecords.audit;
  }, [activeRecords, scope]);
  const rows = useMemo<DisplayLogRow[]>(() => {
    if (invalidToken) return [];
    const filtered = filterLogRows(source, scope, search, windowMinutes, resultFilter, filterTime ?? Date.now(), tokenFilter).reverse();
    const shouldFoldHealth = collapseHealth && (scope === "all" || scope === "audit");
    if (!shouldFoldHealth) {
      return filtered.map(entry => ({
        key: `${entry.record.kind}:${entry.record.seq}`,
        entry,
        foldedHealthCount: 0,
      }));
    }
    const grouped: DisplayLogRow[] = [];
    for (const entry of filtered) {
      if (isSteadyHealthProbe(entry)) {
        const last = grouped[grouped.length - 1];
        if (last && last.foldedHealthCount > 0) {
          last.foldedHealthCount += 1;
        } else {
          grouped.push({
            key: `health:${entry.record.kind}:${entry.record.seq}`,
            entry,
            foldedHealthCount: 1,
          });
        }
      } else {
        grouped.push({
          key: `${entry.record.kind}:${entry.record.seq}`,
          entry,
          foldedHealthCount: 0,
        });
      }
    }
    return grouped;
  }, [source, scope, search, windowMinutes, resultFilter, tokenFilter, collapseHealth, invalidToken, filterTime]);
  const newCount = useMemo(() => {
    if (!frozen || invalidToken) return 0;
    const now = Date.now();
    const countKind = (kind: LogKind) => {
      const entries = frozen.records[kind];
      const lastSeq = entries[entries.length - 1]?.record.seq ?? 0;
      const added = feed.records[kind].filter(entry => entry.record.seq > lastSeq);
      return filterLogRows(added, scope, search, windowMinutes, resultFilter, now, tokenFilter).length;
    };
    if (scope === "all") return countKind("audit") + countKind("runtime");
    if (scope === "runtime") return countKind("runtime");
    return countKind("audit");
  }, [frozen, feed.records, scope, search, windowMinutes, resultFilter, tokenFilter, invalidToken]);
  const show = useCallback((entry: ParsedLog, trigger: HTMLButtonElement | null) => { detailTrigger.current = trigger; setDetail(entry); }, []);
  const showHealthToggle = scope === "all" || scope === "audit";
  const totalPages = Math.max(1, Math.ceil(rows.length / pageSize));
  const currentPage = Math.min(page, totalPages);
  const pagedRows = useMemo(
    () => rows.slice((currentPage - 1) * pageSize, currentPage * pageSize),
    [rows, currentPage, pageSize],
  );
  const todayStartMs = startOfTodayMs();

  const healthToggleLabel = collapseHealth
    ? t("已折叠连续健康探测，点击展开")
    : t("已展开全部健康探测，点击折叠");

  return <div className="flex h-full min-h-0 flex-col gap-4 overflow-hidden">
    {invalidToken ? (
      <Notice title={t("当前筛选的 Muse 已移除")} tone="warning">
        <p>{t("该 Muse 令牌已删除且暂无相关日志，可切换为「全部 Muse」。")}</p>
        <div className="flex flex-wrap gap-2 pt-1">
          <Button type="button" size="sm" variant="outline" onClick={() => setTokenFilter("all")}>
            {t("切换为全部 Muse")}
          </Button>
        </div>
      </Notice>
    ) : selectedTokenOption?.unknown ? (
      <Notice title={t("未关联 Muse")}>{t("这些记录未关联到具体 Muse 令牌，按已删除 Muse 清理时会保留。")}</Notice>
    ) : selectedArchivedToken ? (
      <Notice title={t("该 Muse 令牌已删除")}>
        <p>{t("当前展示的是保留在本机的历史记录。如需清理，可前往设置页清除已删除 Muse 的日志。")}</p>
        {onOpenClearLogs ? (
          <div className="flex flex-wrap gap-2 pt-1">
            <Button type="button" size="sm" variant="outline" onClick={onOpenClearLogs}>
              {t("前往清除日志")}
            </Button>
          </div>
        ) : null}
      </Notice>
    ) : null}
    {feed.error ? <Notice title={t("日志存储需要检查")} error>{feed.error}</Notice> : null}
    <Card className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <CardHeader className="shrink-0">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <CardTitle>{t("日志")}</CardTitle>
          <div className="flex items-center gap-2">
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-9"
                  aria-label={t("导出日志")}
                  onClick={() => setExportOpen(true)}
                >
                  <Upload />
                </Button>
              </TooltipTrigger>
              <TooltipContent>{t("导出日志")}</TooltipContent>
            </Tooltip>
            <Button size="sm" onClick={() => setFrozen(frozen ? null : { records: feed.records, at: Date.now() })}>
              {frozen ? <Play data-icon="inline-start" /> : <Pause data-icon="inline-start" />}
              {frozen ? t("继续同步") + (newCount > 0 ? ` (${newCount})` : "") : t("暂停同步")}
            </Button>
          </div>
        </div>
        <CardDescription>{t("访问日志和运行日志各取最近 1,000 条。时间和其他筛选仅在此范围内生效。")}</CardDescription>
      </CardHeader>
      <CardContent className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden">
        <div className="grid shrink-0 grid-cols-2 gap-3 min-[760px]:grid-cols-[auto_auto_auto_auto_minmax(0,1fr)]">
          <Select value={windowMinutes} onValueChange={setWindowMinutes}>
            <SelectTrigger id="log-time" aria-label={t("时间范围")} className="w-full min-[600px]:w-auto">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                <SelectItem value="all">{t("全部时间")}</SelectItem>
                <SelectItem value="5">{t("最近 5 分钟")}</SelectItem>
                <SelectItem value="15">{t("最近 15 分钟")}</SelectItem>
                <SelectItem value="60">{t("最近 1 小时")}</SelectItem>
                <SelectItem value="360">{t("最近 6 小时")}</SelectItem>
                <SelectItem value="today">{t("今天")}</SelectItem>
                <SelectItem value="1440">{t("最近 24 小时")}</SelectItem>
                <SelectItem value="10080">{t("最近 7 天")}</SelectItem>
              </SelectGroup>
            </SelectContent>
          </Select>
          <Select value={resultFilter} onValueChange={setResultFilter}>
            <SelectTrigger id="log-result" aria-label={t("结果")} className="w-full min-[600px]:w-auto">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                <SelectItem value="all">{t("所有结果")}</SelectItem>
                <SelectItem value="errors">{t("错误与警告")}</SelectItem>
                <SelectItem value="success">{t("正常记录")}</SelectItem>
              </SelectGroup>
            </SelectContent>
          </Select>
          <Select value={scope} onValueChange={value => setScope(value as LogScope)}>
            <SelectTrigger id="log-kind" aria-label={t("显示内容")} className="w-full min-[600px]:w-auto">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                <SelectItem value="all">{t("全部类型")}</SelectItem>
                <SelectItem value="files">{t("文件操作")}</SelectItem>
                <SelectItem value="exec">{t("命令执行")}</SelectItem>
                <SelectItem value="approvals">{t("审批记录")}</SelectItem>
                <SelectItem value="audit">{t("访问日志")}</SelectItem>
                <SelectItem value="runtime">{t("运行日志")}</SelectItem>
              </SelectGroup>
            </SelectContent>
          </Select>
          {tokenOptions.length > 0 || invalidToken ? (
            <Select value={tokenFilter} onValueChange={setTokenFilter}>
              <SelectTrigger id="log-token" aria-label={t("按 Muse 筛选")} className="w-full min-[760px]:w-auto">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <LogTokenSelectItems
                  tokenOptions={tokenOptions}
                  invalidToken={invalidToken}
                  currentValue={tokenFilter}
                />
              </SelectContent>
            </Select>
          ) : null}
          <div className="col-span-2 flex items-center gap-2 min-[760px]:col-span-1">
            <div className="relative min-w-0 flex-1">
              <Search aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                ref={searchInput}
                id="log-query"
                name="log_query"
                aria-label={t("检索")}
                autoComplete="off"
                spellCheck={false}
                className="pl-9"
                value={query}
                onChange={e => setQuery(e.target.value)}
                placeholder={t("查找记录…")}
              />
            </div>
            {showHealthToggle ? (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant={collapseHealth ? "secondary" : "outline"}
                    size="icon"
                    aria-pressed={collapseHealth}
                    aria-label={healthToggleLabel}
                    onClick={() => setCollapseHealth(value => !value)}
                  >
                    {collapseHealth ? <FoldVertical /> : <UnfoldVertical />}
                  </Button>
                </TooltipTrigger>
                <TooltipContent>{healthToggleLabel}</TooltipContent>
              </Tooltip>
            ) : null}
          </div>
        </div>
        {rows.length ? (
          <>
            <Table containerClassName="relative min-h-0 w-full flex-1 overflow-auto">
              <TableHeader className="sticky top-0 z-10 bg-card [&_tr]:border-b [&_tr]:border-border">
                <TableRow className="hover:bg-card">
                  <TableHead className="w-[1%] whitespace-nowrap">{t("时间")}</TableHead>
                  <TableHead>{t("事件")}</TableHead>
                  <TableHead className="w-[1%] whitespace-nowrap">{t("结果")}</TableHead>
                  <TableHead className="w-[1%] whitespace-nowrap">{t("操作")}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>{pagedRows.map(row => <LogTableRow key={row.key} row={row} showScopeTag={scope === "all" || scope === "exec" || scope === "approvals"} todayStartMs={todayStartMs} show={show} />)}</TableBody>
            </Table>
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-border pt-3">
              <div className="flex items-center gap-2 text-caption text-muted-foreground">
                <span className="tabular-nums">{t("共 {0} 条", rows.length)}</span>
                <Select value={String(pageSize)} onValueChange={value => setPageSize(Number(value))}>
                  <SelectTrigger aria-label={t("每页条数")} className="h-8 w-auto text-caption">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value="20">{t("{0} 条/页", 20)}</SelectItem>
                      <SelectItem value="50">{t("{0} 条/页", 50)}</SelectItem>
                      <SelectItem value="100">{t("{0} 条/页", 100)}</SelectItem>
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>
              <div className="flex items-center gap-2">
                <span className="text-caption tabular-nums text-muted-foreground">
                  {t("第 {0}/{1} 页", currentPage, totalPages)}
                </span>
                <Button
                  type="button"
                  variant="outline"
                  size="icon-sm"
                  disabled={currentPage <= 1}
                  aria-label={t("上一页")}
                  onClick={() => setPage(value => Math.max(1, value - 1))}
                >
                  <ChevronLeft className="size-4" />
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="icon-sm"
                  disabled={currentPage >= totalPages}
                  aria-label={t("下一页")}
                  onClick={() => setPage(value => Math.min(totalPages, value + 1))}
                >
                  <ChevronRight className="size-4" />
                </Button>
              </div>
            </div>
          </>
        ) : (
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon"><ScrollText /></EmptyMedia>
              <EmptyTitle>{t("暂无匹配记录")}</EmptyTitle>
              <EmptyDescription>{t("连接器收到请求或发生状态变化后会记录日志，也可以调整筛选条件。")}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        )}
      </CardContent>
    </Card>
    <Dialog open={detail !== null} onOpenChange={open => { if (!open) { setDetail(null); setCopied(false); } }}>
      <DialogContent
        className="max-w-2xl"
        onOpenAutoFocus={event => {
          event.preventDefault();
          closeDetailButton.current?.focus();
        }}
        onCloseAutoFocus={event => {
          event.preventDefault();
          (detailTrigger.current?.isConnected ? detailTrigger.current : searchInput.current)?.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle>{t("日志详情")}</DialogTitle>
          <DialogDescription>{detail?.time ? formatTime(detail.time, language) : t("尚无记录")} · {detail?.record.persisted ? t("已写入日志文件") : t("尚未写入文件，请检查存储")}</DialogDescription>
        </DialogHeader>
        {detail ? (() => {
          const summary = buildDetailFields(detail, t);
          const detailResultVariant = resultBadgeVariant(detail.code);
          return (
            <div className="flex flex-col gap-3">
              <p className="break-words text-sm leading-6 text-foreground">{summary.headline}</p>
              {summary.errorText ? (
                <div className="rounded-md border border-danger-border/60 bg-danger-surface/60 px-3 py-2 text-caption text-danger-foreground">
                  <span className="font-medium">{t("失败原因")}：</span>
                  <span className="break-words">{summary.errorText}</span>
                </div>
              ) : null}
              <dl className="grid grid-cols-2 gap-x-6 gap-y-2.5 border-t pt-3 text-caption">
                {summary.items.map(item => (
                  <div key={item.label} className={item.full ? "col-span-2 min-w-0" : "min-w-0"}>
                    <dt className="text-muted-foreground">{item.label}</dt>
                    <dd className={`mt-0.5 break-all text-foreground ${item.mono ? "font-mono text-xs" : ""}`}>
                      {item.label === t("结果") && detailResultVariant ? (
                        <Badge variant={detailResultVariant}>{item.value}</Badge>
                      ) : item.value}
                    </dd>
                  </div>
                ))}
              </dl>
              <div className="relative">
                <ScrollArea className="overflow-hidden rounded-md bg-muted [&>[data-slot=scroll-area-viewport]]:max-h-[30vh]" type="hover">
                  <pre className="whitespace-pre-wrap break-all p-3 pr-14 text-caption">{detail.object ? JSON.stringify(detail.object, null, 2) : detail.record.text}</pre>
                </ScrollArea>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={copied ? t("已复制") : t("复制日志")}
                      className="absolute right-4 top-2 bg-muted/80 text-muted-foreground hover:bg-background/80 hover:text-foreground"
                      onClick={async () => {
                        try {
                          await navigator.clipboard.writeText(detail.record.text ?? "");
                          setCopied(true);
                          toast.success(t("日志已复制"));
                        } catch {
                          toast.error(t("日志复制失败，请选择内容后手动复制。"));
                        }
                      }}
                    >
                      {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>{copied ? t("已复制") : t("复制日志")}</TooltipContent>
                </Tooltip>
              </div>
            </div>
          );
        })() : null}
        <DialogFooter>
          <Button ref={closeDetailButton} onClick={() => setDetail(null)}>{t("关闭")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <LogExportDialog
      paused={!!frozen}
      open={exportOpen}
      onOpenChange={setExportOpen}
      bridge={bridge}
      initialScope={scope}
      initialResult={resultFilter}
      initialWindow={windowMinutes}
      initialQuery={query}
      initialTokenFilter={tokenFilter}
    />
  </div>;
}
