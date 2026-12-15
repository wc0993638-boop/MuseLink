import { useEffect, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { Check, CircleHelp, Copy, FileCode2 } from "lucide-react";
import { toast } from "sonner";
import { useLanguage } from "@/lib/i18n";
import type { Confirmation } from "@/components/feedback";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type {
  BridgeModel,
  ExternalSearchConfig,
  ExternalSearchTestResult,
  SearchBackendMode,
  SearchBackendSettings,
} from "@/lib/use-bridge";

const DEFAULT_EXTERNAL: ExternalSearchConfig = {
  executable: "",
  args: [],
  fallback_to_built_in: true,
};

const PYTHON_ADAPTER_EXAMPLE = `import json, os, sys

req = json.load(sys.stdin)
query = (req.get("query") or "").lower()
limit = int(req.get("limit") or 200)
roots = req.get("roots") or []

paths = []
for root in roots:
    for base, _, files in os.walk(root):
        for name in files:
            if query in name.lower():
                paths.append(os.path.join(base, name))
                if len(paths) >= limit:
                    print(json.dumps({"paths": paths, "complete": False}))
                    sys.exit(0)

print(json.dumps({"paths": paths, "complete": True}))`;

function serializeArgs(args: string[]): string {
  return args.join("\n");
}

function parseArgs(raw: string): string[] {
  return raw
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter(line => line.length > 0);
}

export default function SearchBackendSection({
  bridge,
  confirm,
}: {
  bridge: BridgeModel;
  confirm: (value: Confirmation) => void;
}) {
  const { t } = useLanguage();
  const { snapshot: s, busy, run } = bridge;

  const saved: SearchBackendSettings = s?.desktop.search_backend ?? {
    mode: "auto",
    external: DEFAULT_EXTERNAL,
  };
  const savedExternalKey = JSON.stringify(saved);

  const [selectedMode, setSelectedMode] = useState<SearchBackendMode>(saved.mode);
  const [executable, setExecutable] = useState(saved.external.executable);
  const [argsText, setArgsText] = useState(() => serializeArgs(saved.external.args));
  const [fallbackToBuiltIn, setFallbackToBuiltIn] = useState(saved.external.fallback_to_built_in);
  const [testQuery, setTestQuery] = useState("");
  const [testing, setTesting] = useState(false);
  const [picking, setPicking] = useState(false);
  const [testResult, setTestResult] = useState<ExternalSearchTestResult | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const [guideOpen, setGuideOpen] = useState(false);
  const [exampleCopied, setExampleCopied] = useState(false);
  const copyTimer = useRef<number | null>(null);
  const closeGuideButton = useRef<HTMLButtonElement>(null);
  const executableInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => () => {
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
  }, []);

  useEffect(() => {
    setSelectedMode(saved.mode);
    setExecutable(saved.external.executable);
    setArgsText(serializeArgs(saved.external.args));
    setFallbackToBuiltIn(saved.external.fallback_to_built_in);
    setTestResult(null);
    setTestError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedExternalKey]);

  if (!s) return null;

  const draftExternal: ExternalSearchConfig = {
    executable: executable.trim(),
    args: parseArgs(argsText),
    fallback_to_built_in: fallbackToBuiltIn,
  };

  const dirty = selectedMode !== saved.mode
    || draftExternal.executable !== saved.external.executable.trim()
    || JSON.stringify(draftExternal.args) !== JSON.stringify(saved.external.args)
    || draftExternal.fallback_to_built_in !== saved.external.fallback_to_built_in;

  const hasDraftExternal = Boolean(
    draftExternal.executable
    || draftExternal.args.length > 0
    || !draftExternal.fallback_to_built_in,
  );
  const hasSavedExternal = Boolean(
    saved.mode === "external_command"
    || saved.external.executable.trim()
    || saved.external.args.length > 0
    || !saved.external.fallback_to_built_in,
  );

  const autoDescription = s.platform === "windows" && s.everything_bundled
    ? t("自动选择（优先使用内置 Everything 快速索引）")
    : s.platform === "macos"
      ? t("自动选择（优先使用系统 Spotlight，未覆盖目录回退内置索引）")
      : t("自动选择（当前使用内置目录索引）");

  const modeDescription = selectedMode === "auto"
    ? autoDescription
    : selectedMode === "built_in"
      ? t("仅使用内置目录索引，不启动托管 Everything 后台进程。")
      : t("对接支持 MuseLink 搜索协议的外部程序或自定义脚本。");

  async function handleModeChange(next: SearchBackendMode) {
    setSelectedMode(next);
    setTestResult(null);
    setTestError(null);
    if (next === "auto" || next === "built_in") {
      const payload: SearchBackendSettings = {
        mode: next,
        external: saved.external,
      };
      const ok = (await run(t("正在更新搜索引擎"), "save_search_backend", { settings: payload }, t("搜索引擎设置已保存"))).ok;
      if (!ok) {
        setSelectedMode(saved.mode);
      }
    }
  }

  async function handlePickExecutable() {
    if (!isTauri() || picking || !!busy) return;
    setPicking(true);
    try {
      const picked = await invoke<string | null>("pick_executable");
      if (picked) {
        setExecutable(picked);
        setTestResult(null);
        setTestError(null);
      }
    } catch (error) {
      setTestError(String(error));
    } finally {
      setPicking(false);
    }
  }

  async function handleTestExternal() {
    if (!isTauri() || testing || !!busy) return;
    setTesting(true);
    setTestResult(null);
    setTestError(null);
    try {
      const res = await invoke<ExternalSearchTestResult>("test_external_search", {
        external: draftExternal,
        query: testQuery.trim() || null,
      });
      setTestResult(res);
    } catch (error) {
      setTestError(String(error));
    } finally {
      setTesting(false);
    }
  }

  async function handleSaveExternal() {
    if (!draftExternal.executable) {
      setTestResult(null);
      setTestError(t("请先填写程序路径，或点击「清除配置」重置。"));
      executableInputRef.current?.focus();
      return;
    }
    setTestError(null);
    const payload: SearchBackendSettings = {
      mode: "external_command",
      external: draftExternal,
    };
    await run(t("正在保存外部搜索配置"), "save_search_backend", { settings: payload }, t("搜索引擎设置已保存"));
  }

  function handleClearExternal() {
    confirm({
      title: t("清除外部搜索配置？"),
      description: hasSavedExternal
        ? t("将清空已保存的外部搜索程序路径与参数，并切换回「自动」模式。")
        : t("将清空当前填写的外部搜索路径与参数。"),
      action: t("清除配置"),
      execute: async () => {
        if (hasSavedExternal) {
          if (!isTauri() || !!busy || testing) return false;
          const nextMode: SearchBackendMode = saved.mode === "built_in" ? "built_in" : "auto";
          return (
            await run(
              t("正在清除外部搜索配置"),
              "save_search_backend",
              { settings: { mode: nextMode, external: DEFAULT_EXTERNAL } },
              t("外部搜索配置已清除"),
            )
          ).ok;
        }
        setExecutable("");
        setArgsText("");
        setFallbackToBuiltIn(true);
        setTestResult(null);
        setTestError(null);
        return true;
      },
    });
  }

  async function handleCopyExample() {
    try {
      await navigator.clipboard.writeText(PYTHON_ADAPTER_EXAMPLE);
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
      setExampleCopied(true);
      toast.success(t("示例代码已复制"));
      copyTimer.current = window.setTimeout(() => {
        copyTimer.current = null;
        setExampleCopied(false);
      }, 2000);
    } catch {
      toast.error(t("复制失败，请手动选中代码复制。"));
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 flex-col gap-1">
          <p className="text-sm font-medium text-foreground">{t("搜索引擎")}</p>
          <p className="text-caption text-muted-foreground">{modeDescription}</p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Select
            value={selectedMode}
            disabled={!!busy || !isTauri()}
            onValueChange={value => void handleModeChange(value as SearchBackendMode)}
          >
            <SelectTrigger id="search-backend-select" className="w-44">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="auto">{t("自动")}</SelectItem>
              <SelectItem value="built_in">{t("仅内置索引")}</SelectItem>
              <SelectItem value="external_command">{t("外部搜索命令")}</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>

      {selectedMode === "external_command" ? (
        <div className="flex flex-col gap-3 rounded-lg border border-border bg-muted/30 p-3.5">
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="external-search-executable" className="text-xs font-medium text-foreground">
                {t("程序或解释器路径")}
              </label>
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    aria-label={t("接入说明")}
                    onClick={() => setGuideOpen(true)}
                    className="inline-flex size-6 cursor-pointer items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline focus-visible:outline-ring"
                  >
                    <CircleHelp className="size-4" />
                  </button>
                </TooltipTrigger>
                <TooltipContent>{t("接入说明")}</TooltipContent>
              </Tooltip>
            </div>
            <div className="flex flex-col gap-2 sm:flex-row">
              <Input
                ref={executableInputRef}
                id="external-search-executable"
                value={executable}
                disabled={!!busy || testing}
                placeholder={s.platform === "windows" ? "C:\\Tools\\search-adapter.exe" : "/usr/local/bin/search-adapter"}
                className="font-mono text-xs"
                onChange={e => {
                  setExecutable(e.target.value);
                  setTestResult(null);
                  setTestError(null);
                }}
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-10 shrink-0"
                disabled={!!busy || picking || testing || !isTauri()}
                onClick={() => void handlePickExecutable()}
              >
                {t("选择文件")}
              </Button>
            </div>
            <p className="text-caption text-muted-foreground">
              {t("请选择实现 MuseLink 搜索协议的可执行文件，或 python.exe 等解释器（脚本路径填在下方第一行）；不能直接选用常规桌面软件主程序。")}
            </p>
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="external-search-args" className="text-xs font-medium text-foreground">
              {t("附加参数（可选，每行一项）")}
            </label>
            <textarea
              id="external-search-args"
              rows={2}
              value={argsText}
              disabled={!!busy || testing}
              placeholder={t("每行填写一项参数；运行脚本时第一行填写脚本绝对路径")}
              className="w-full min-w-0 rounded-md border border-input bg-transparent px-3 py-2 font-mono text-xs text-foreground outline-none transition-[border-color] placeholder:text-muted-foreground hover:border-ring/70 focus:border-ring disabled:cursor-not-allowed disabled:opacity-50"
              onChange={e => {
                setArgsText(e.target.value);
                setTestResult(null);
                setTestError(null);
              }}
            />
          </div>

          <div className="flex items-center justify-between gap-3">
            <label htmlFor="external-search-fallback" className="text-xs font-medium text-foreground">
              {t("失败或超时时自动回退内置索引")}
            </label>
            <Switch
              id="external-search-fallback"
              checked={fallbackToBuiltIn}
              disabled={!!busy || testing}
              onCheckedChange={checked => {
                setFallbackToBuiltIn(checked);
                setTestError(null);
              }}
            />
          </div>

          <div className="flex flex-col gap-2 pt-0.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <Input
                value={testQuery}
                disabled={!!busy || testing}
                placeholder={t("测试关键词（默认 test）")}
                className="h-8 max-w-52 text-xs"
                onChange={e => setTestQuery(e.target.value)}
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!!busy || testing || !draftExternal.executable || !isTauri()}
                onClick={() => void handleTestExternal()}
              >
                {testing ? t("正在测试…") : t("测试搜索")}
              </Button>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {hasDraftExternal || hasSavedExternal ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={!!busy || testing || (hasSavedExternal && !isTauri())}
                  onClick={handleClearExternal}
                >
                  {t("清除配置")}
                </Button>
              ) : null}
              <Button
                type="button"
                size="sm"
                disabled={!!busy || testing || (!dirty && saved.mode === "external_command") || !isTauri()}
                onClick={() => void handleSaveExternal()}
              >
                {t("保存外部搜索")}
              </Button>
            </div>
          </div>

          {testError ? (
            <p className="text-caption text-status-error">{testError}</p>
          ) : null}
          {testResult ? (
            <div className="rounded-md border border-border/70 bg-background/70 px-3 py-2 text-caption">
              {testResult.ok ? (
                <div className="flex flex-col gap-1">
                  <p className="text-foreground">
                    {t(
                      "测试通过（耗时 {0} ms）：外部返回 {1} 条，通过授权范围校验 {2} 条。",
                      testResult.duration_ms,
                      testResult.raw_count,
                      testResult.matched_count,
                    )}
                  </p>
                  {testResult.sample_paths.length > 0 ? (
                    <ul className="list-disc pl-4 font-mono text-[11px] text-muted-foreground">
                      {testResult.sample_paths.map(sample => (
                        <li key={sample} className="truncate">{sample}</li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              ) : (
                <p className="text-status-error">{testResult.error ?? t("外部搜索测试失败")}</p>
              )}
            </div>
          ) : null}
        </div>
      ) : null}

      <Dialog open={guideOpen} onOpenChange={setGuideOpen}>
        <DialogContent
          className="gap-4 sm:max-w-[680px]"
          onOpenAutoFocus={event => {
            event.preventDefault();
            closeGuideButton.current?.focus();
          }}
        >
          <DialogHeader className="gap-1.5">
            <DialogTitle>{t("外部搜索接入说明")}</DialogTitle>
            <DialogDescription className="text-caption">
              {t("用于对接实现 MuseLink 搜索协议的外部程序或脚本。")}
            </DialogDescription>
          </DialogHeader>

          <div className="flex flex-col gap-4 text-sm">
            <div className="flex flex-col gap-1.5">
              <p className="text-xs font-medium text-foreground">{t("填写方式")}</p>
              <ul className="flex list-disc flex-col gap-1 pl-4 text-caption text-muted-foreground">
                <li>{t("专用适配程序：路径选择实现协议的可执行文件，按需填写附加参数。")}</li>
                <li>{t("脚本包装：路径选择脚本解释器（如 python.exe），再将脚本绝对路径填在附加参数第一行。")}</li>
              </ul>
            </div>

            <div className="flex flex-col gap-1.5">
              <div className="flex flex-col gap-1.5 rounded-md border bg-muted/40 p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-caption text-muted-foreground">
                    <FileCode2 className="size-3.5" />
                    {t("Python 最小示例（search_adapter.py）")}
                  </span>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        aria-label={exampleCopied ? t("已复制") : t("复制代码")}
                        onClick={() => void handleCopyExample()}
                        className="inline-flex size-6 cursor-pointer items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline focus-visible:outline-ring"
                      >
                        {exampleCopied ? <Check className="size-4 text-status-success" /> : <Copy className="size-4" />}
                      </button>
                    </TooltipTrigger>
                    <TooltipContent>{exampleCopied ? t("已复制") : t("复制代码")}</TooltipContent>
                  </Tooltip>
                </div>
                <pre className="select-all overflow-x-auto font-mono text-xs leading-relaxed text-foreground">
                  {PYTHON_ADAPTER_EXAMPLE}
                </pre>
              </div>
              <p className="text-caption text-muted-foreground">
                {t("保存后路径选择 python.exe、首行参数填该脚本路径，即可点「测试搜索」验证；内部遍历可按需替换为其他命令行搜索工具。")}
              </p>
            </div>

            <div className="flex flex-col gap-1.5 rounded-md border border-border/70 bg-muted/20 px-3 py-2.5 text-caption text-muted-foreground">
              <p className="text-xs font-medium text-foreground">{t("JSON v1 协议约定")}</p>
              <p className="break-all font-mono text-[11px]">
                <span className="text-foreground">{t("stdin 输入：")}</span>
                {"{\"version\":1,\"query\":\"test\",\"regex\":false,\"case_sensitive\":false,\"extensions\":[],\"limit\":200,\"roots\":[\"...\"]}"}
              </p>
              <p className="break-all font-mono text-[11px]">
                <span className="text-foreground">{t("stdout 输出：")}</span>
                {"{\"paths\":[...],\"complete\":true} | {\"entries\":[{\"path\":\"...\"}]} | [...] | {\"error\":{\"code\":\"...\",\"message\":\"...\"}}"}
              </p>
              <p>
                {t("query 为文件/目录名关键词（空串匹配全部）；regex=false 时按字面子串匹配，case_sensitive=false 时不区分大小写。")}
              </p>
              <p>
                {t("直接以参数数组执行（无 Shell）并剥离敏感环境变量；普通搜索超时 2.5 秒（测试 5 秒），输出上限 8 MiB，结果按已授权目录严格过滤，所选程序与脚本自动纳入写保护。")}
              </p>
            </div>
          </div>

          <DialogFooter>
            <DialogClose asChild>
              <Button ref={closeGuideButton} variant="outline">{t("关闭")}</Button>
            </DialogClose>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
