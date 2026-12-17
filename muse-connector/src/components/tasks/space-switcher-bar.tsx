import { useMemo, useState } from "react";
import {
  ArrowLeft,
  Folder,
  LayoutGrid,
  List,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
} from "lucide-react";
import { useLanguage } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { isArchivable, isTerminal } from "@/components/tasks/task-meta";
import { SpaceActionMenu } from "@/components/tasks/task-sidebar";
import type { TaskDetailView, TaskSpaceSummary } from "@/lib/use-bridge";
import { cn } from "@/lib/utils";

export function TaskTopToolbar({
  viewMode,
  spaces,
  allTasks,
  activeSpaceIds,
  selectedSpaceId,
  currentSpaceLabel,
  sidebarOpen,
  onToggleSidebar,
  onSelectSpace,
  onCreateSpace,
  onEditSpaceContext,
  onArchiveSpace,
  onDeleteSpace,
  onSwitchViewMode,
  onRefresh,
  refreshing = false,
  onBackToList,
}: {
  viewMode: "list" | "canvas";
  spaces: TaskSpaceSummary[];
  allTasks: TaskDetailView[];
  activeSpaceIds?: ReadonlySet<string>;
  selectedSpaceId: string;
  currentSpaceLabel: string;
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  onSelectSpace: (spaceId: string) => void;
  onCreateSpace: () => void;
  onEditSpaceContext: (space: TaskSpaceSummary) => void;
  onArchiveSpace: (space: TaskSpaceSummary, spaceLabel: string) => void;
  onDeleteSpace: (spaceId: string, spaceLabel: string) => void;
  onSwitchViewMode: () => void;
  onRefresh: () => void;
  refreshing?: boolean;
  onBackToList?: () => void;
}) {
  const { t } = useLanguage();
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [openMenuSpaceId, setOpenMenuSpaceId] = useState<string | null>(null);

  const spaceStats = useMemo(() => {
    const counts = new Map<string, number>();
    const archiveBlocked = new Set<string>();
    const active = new Set<string>();
    for (const item of allTasks) {
      counts.set(item.space_id, (counts.get(item.space_id) ?? 0) + 1);
      if (!isArchivable(item.status)) {
        archiveBlocked.add(item.space_id);
      }
      if (!isTerminal(item.status)) {
        active.add(item.space_id);
      }
    }
    return { counts, archiveBlocked, active };
  }, [allTasks]);

  const toggleLabel = sidebarOpen ? t("收起任务空间") : t("展开任务空间");

  return (
    <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border bg-surface-rail px-4">
      <div className="flex min-w-0 items-center gap-0.5">
        {viewMode === "list" && onBackToList ? (
          <Button
            size="sm"
            variant="ghost"
            className="h-7 gap-1 rounded-md px-1.5 text-xs text-muted-foreground hover:text-foreground sm:hidden"
            onClick={onBackToList}
          >
            <ArrowLeft className="size-3.5" />
            {t("列表")}
          </Button>
        ) : null}

        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              size="sm"
              variant="ghost"
              aria-label={toggleLabel}
              aria-expanded={sidebarOpen}
              onClick={onToggleSidebar}
              className={cn(
                "size-7 shrink-0 rounded-lg p-0 text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                viewMode === "list" && onBackToList && "hidden sm:inline-flex",
              )}
            >
              {sidebarOpen ? (
                <PanelLeftClose className="size-4" />
              ) : (
                <PanelLeftOpen className="size-4" />
              )}
            </Button>
          </TooltipTrigger>
          <TooltipContent side="bottom">{toggleLabel}</TooltipContent>
        </Tooltip>

        <Popover
          open={switcherOpen}
          onOpenChange={(next) => {
            setSwitcherOpen(next);
            if (!next) setOpenMenuSpaceId(null);
          }}
        >
          <PopoverTrigger asChild>
            <button
              type="button"
              aria-label={t("切换任务空间")}
              className="inline-flex h-7 max-w-[260px] cursor-pointer items-center rounded-md px-2 text-xs font-normal text-foreground transition-colors hover:bg-muted/60 focus-visible:outline focus-visible:outline-ring"
            >
              <span className="truncate">{currentSpaceLabel}</span>
            </button>
          </PopoverTrigger>
          <PopoverContent
            align="start"
            sideOffset={6}
            className="w-[260px] rounded-xl border border-border bg-card p-3 shadow-xl"
          >
            <div className="flex flex-col gap-2.5">
              <div className="flex items-center justify-between text-xs leading-[17px] text-muted-foreground">
                <span className="inline-flex items-center gap-1 font-medium">
                  <span>{t("任务空间")}</span>
                  <span className="tabular-nums">{spaces.length}</span>
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setSwitcherOpen(false);
                    setOpenMenuSpaceId(null);
                    onCreateSpace();
                  }}
                  className="cursor-pointer font-normal text-muted-foreground transition-colors hover:text-foreground"
                >
                  + {t("新建")}
                </button>
              </div>

              <div className="flex max-h-[280px] flex-col gap-2.5 overflow-y-auto">
                {spaces.map((space) => {
                  const isActive = space.space_id === selectedSpaceId;
                  const label = space.space_id === "default" ? t("默认空间") : space.name;
                  const count = spaceStats.counts.get(space.space_id) ?? 0;
                  const hasArchiveBlockingTasks = spaceStats.archiveBlocked.has(space.space_id);
                  const hasActiveTasks =
                    spaceStats.active.has(space.space_id) ||
                    Boolean(activeSpaceIds?.has(space.space_id)) ||
                    (space.active_tasks ?? 0) > 0;

                  return (
                    <div
                      key={space.space_id}
                      className={cn(
                        "flex w-full items-center justify-between gap-2 rounded-[6px] px-2 py-1.5 text-xs transition-colors",
                        isActive
                          ? "bg-muted text-foreground"
                          : "text-muted-foreground hover:bg-muted/50 hover:text-foreground",
                      )}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          onSelectSpace(space.space_id);
                          setSwitcherOpen(false);
                          setOpenMenuSpaceId(null);
                        }}
                        className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left"
                      >
                        <Folder className="size-3.5 shrink-0 opacity-85" />
                        <span
                          className={cn(
                            "truncate leading-[17px]",
                            isActive ? "font-medium text-foreground" : "font-normal",
                          )}
                        >
                          {label}
                        </span>
                      </button>

                      <div className="flex shrink-0 items-center gap-1">
                        <span className="text-[11px] leading-none text-muted-foreground tabular-nums">
                          {count}
                        </span>
                        <SpaceActionMenu
                          space={space}
                          spaceLabel={label}
                          hasArchiveBlockingTasks={hasArchiveBlockingTasks}
                          hasActiveTasks={hasActiveTasks}
                          alwaysVisible
                          compact
                          popoverSide="right"
                          open={openMenuSpaceId === space.space_id}
                          onOpenChange={(next) =>
                            setOpenMenuSpaceId(next ? space.space_id : null)
                          }
                          onEditSpaceContext={(s) => {
                            setSwitcherOpen(false);
                            setOpenMenuSpaceId(null);
                            onEditSpaceContext(s);
                          }}
                          onArchiveSpace={(s, l) => {
                            setSwitcherOpen(false);
                            setOpenMenuSpaceId(null);
                            onArchiveSpace(s, l);
                          }}
                          onDeleteSpace={(id, l) => {
                            setSwitcherOpen(false);
                            setOpenMenuSpaceId(null);
                            onDeleteSpace(id, l);
                          }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </PopoverContent>
        </Popover>
      </div>

      <div className="flex shrink-0 items-center gap-1">
        <Button
          size="sm"
          variant="ghost"
          className="h-7 gap-1.5 rounded-md px-2 text-xs font-normal text-foreground hover:bg-muted/60"
          onClick={onSwitchViewMode}
        >
          {viewMode === "list" ? (
            <>
              <LayoutGrid className="size-3.5 shrink-0" />
              {t("画布视图")}
            </>
          ) : (
            <>
              <List className="size-3.5 shrink-0" />
              {t("列表视图")}
            </>
          )}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          className="h-7 gap-1.5 rounded-md px-2 text-xs font-normal text-foreground hover:bg-muted/60"
          disabled={refreshing}
          onClick={onRefresh}
        >
          <RefreshCw className={cn("size-3.5 shrink-0", refreshing && "animate-spin")} />
          {t("刷新")}
        </Button>
      </div>
    </div>
  );
}
