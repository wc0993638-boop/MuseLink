import { Fragment, useState, type ReactNode } from "react";
import { Check, Copy } from "lucide-react";
import { toast } from "sonner";
import { useLanguage } from "@/lib/i18n";
import { cn } from "@/lib/utils";

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern = /(`[^`]+`|\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)|\*\*[^*]+\*\*|\*[^*\n]+\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith("`") && token.endsWith("`")) {
      nodes.push(
        <code
          key={`${keyPrefix}-c-${idx++}`}
          className="rounded bg-muted px-1 py-0.5 font-mono text-[0.92em] text-foreground"
        >
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith("[")) {
      const linkMatch = token.match(/^\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)$/);
      if (linkMatch) {
        nodes.push(
          <a
            key={`${keyPrefix}-a-${idx++}`}
            href={linkMatch[2]}
            target="_blank"
            rel="noopener noreferrer"
            className="text-link-accent underline underline-offset-2 hover:opacity-85"
          >
            {linkMatch[1]}
          </a>,
        );
      } else {
        nodes.push(token);
      }
    } else if (token.startsWith("**") && token.endsWith("**")) {
      nodes.push(
        <strong key={`${keyPrefix}-b-${idx++}`} className="font-semibold text-foreground">
          {token.slice(2, -2)}
        </strong>,
      );
    } else if (token.startsWith("*") && token.endsWith("*")) {
      nodes.push(
        <em key={`${keyPrefix}-i-${idx++}`} className="italic">
          {token.slice(1, -1)}
        </em>,
      );
    }
    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

function CodeBlock({ code, lang }: { code: string; lang: string }) {
  const { t } = useLanguage();
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      toast.success(t("代码已复制"));
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      toast.error(t("复制失败，请手动选中复制。"));
    }
  };

  return (
    <div className="relative my-1.5">
      {lang ? (
        <span className="pointer-events-none absolute top-1.5 left-2.5 font-mono text-[10px] uppercase tracking-wide text-muted-foreground/75">
          {lang}
        </span>
      ) : null}
      <pre
        className={cn(
          "max-h-64 overflow-auto rounded-md border bg-muted/50 px-3 py-2 pr-9 font-mono text-[11px] leading-relaxed text-foreground",
          lang ? "pt-6" : "",
        )}
      >
        {code}
      </pre>
      <button
        type="button"
        aria-label={t("复制代码")}
        onClick={() => void handleCopy()}
        className="absolute top-1.5 right-1.5 inline-flex size-6 cursor-pointer items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
      >
        {copied ? <Check className="size-3.5 text-status-success" /> : <Copy className="size-3.5" />}
      </button>
    </div>
  );
}

type Block =
  | { type: "code"; lang: string; content: string }
  | { type: "heading"; level: 1 | 2 | 3; text: string }
  | { type: "quote"; lines: string[] }
  | { type: "ul"; items: Array<{ text: string; checked?: boolean }> }
  | { type: "ol"; items: string[] }
  | { type: "table"; headers: string[]; rows: string[][] }
  | { type: "hr" }
  | { type: "p"; lines: string[] };

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return false;
  const cells = trimmed.replace(/^\|/, "").replace(/\|$/, "").split("|");
  return cells.length >= 2 && cells.every((cell) => /^:?-{2,}:?$/.test(cell.trim()));
}

function splitTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim());
}

function parseMarkdownBlocks(source: string): Block[] {
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const blocks: Block[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fence = trimmed.match(/^```([\w.+-]*)/);
    if (fence) {
      const lang = fence[1] ?? "";
      const buf: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        buf.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ type: "code", lang, content: buf.join("\n") });
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push({ type: "hr" });
      i += 1;
      continue;
    }

    // Heading (h1-h6)
    const heading = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (heading) {
      blocks.push({
        type: "heading",
        level: Math.min(3, heading[1].length) as 1 | 2 | 3,
        text: heading[2].trim(),
      });
      i += 1;
      continue;
    }

    // Blockquote
    if (trimmed.startsWith(">")) {
      const qLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith(">")) {
        qLines.push(lines[i].trim().replace(/^>\s?/, ""));
        i += 1;
      }
      blocks.push({ type: "quote", lines: qLines });
      continue;
    }

    // Table
    if (trimmed.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim().includes("|") && lines[i].trim() !== "") {
        rows.push(splitTableRow(lines[i]));
        i += 1;
      }
      blocks.push({ type: "table", headers, rows });
      continue;
    }

    // Unordered list / task checklist
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: Array<{ text: string; checked?: boolean }> = [];
      while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
        const raw = lines[i].trim().replace(/^[-*+]\s+/, "");
        const check = raw.match(/^\[([ xX])\]\s+([\s\S]*)$/);
        if (check) {
          items.push({ checked: check[1].toLowerCase() === "x", text: check[2] });
        } else {
          items.push({ text: raw });
        }
        i += 1;
      }
      blocks.push({ type: "ul", items });
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^\d+\.\s+/, ""));
        i += 1;
      }
      blocks.push({ type: "ol", items });
      continue;
    }

    // Paragraph
    const pLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !lines[i].trim().startsWith("```") &&
      !lines[i].trim().startsWith(">") &&
      !/^#{1,6}\s+/.test(lines[i].trim()) &&
      !/^[-*+]\s+/.test(lines[i].trim()) &&
      !/^\d+\.\s+/.test(lines[i].trim()) &&
      !/^(-{3,}|\*{3,}|_{3,})$/.test(lines[i].trim())
    ) {
      if (lines[i].trim().includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
        break;
      }
      pLines.push(lines[i]);
      i += 1;
    }
    if (pLines.length > 0) {
      blocks.push({ type: "p", lines: pLines });
    } else {
      i += 1;
    }
  }

  return blocks;
}

export function MarkdownView({
  content,
  className,
}: {
  content: string;
  className?: string;
}) {
  const blocks = parseMarkdownBlocks(content);

  return (
    <div className={cn("flex flex-col gap-2 text-xs leading-relaxed text-foreground", className)}>
      {blocks.map((block, bIdx) => {
        switch (block.type) {
          case "code":
            return <CodeBlock key={bIdx} code={block.content} lang={block.lang} />;
          case "hr":
            return <hr key={bIdx} className="my-1 border-border" />;
          case "heading":
            return (
              <div
                key={bIdx}
                className={cn(
                  "font-semibold text-foreground",
                  block.level === 1 ? "text-sm" : block.level === 2 ? "text-[13px]" : "text-xs",
                )}
              >
                {renderInline(block.text, `h-${bIdx}`)}
              </div>
            );
          case "quote":
            return (
              <blockquote
                key={bIdx}
                className="border-l-2 border-border pl-3 text-muted-foreground"
              >
                {block.lines.map((line, lIdx) => (
                  <p key={lIdx}>{renderInline(line, `q-${bIdx}-${lIdx}`)}</p>
                ))}
              </blockquote>
            );
          case "ul":
            return (
              <ul key={bIdx} className="space-y-1 pl-4">
                {block.items.map((item, iIdx) => (
                  <li
                    key={iIdx}
                    className={cn(
                      item.checked !== undefined ? "list-none -ml-4 flex items-start gap-1.5" : "list-disc",
                    )}
                  >
                    {item.checked !== undefined ? (
                      <span
                        className={cn(
                          "mt-0.5 inline-flex size-3.5 shrink-0 items-center justify-center rounded-[3px] border text-[10px]",
                          item.checked
                            ? "border-status-success bg-status-success/15 text-status-success"
                            : "border-input text-transparent",
                        )}
                        aria-hidden="true"
                      >
                        ✓
                      </span>
                    ) : null}
                    <span className="min-w-0 flex-1">{renderInline(item.text, `ul-${bIdx}-${iIdx}`)}</span>
                  </li>
                ))}
              </ul>
            );
          case "ol":
            return (
              <ol key={bIdx} className="list-decimal space-y-1 pl-4">
                {block.items.map((item, iIdx) => (
                  <li key={iIdx}>{renderInline(item, `ol-${bIdx}-${iIdx}`)}</li>
                ))}
              </ol>
            );
          case "table":
            return (
              <div key={bIdx} className="overflow-x-auto rounded-md border">
                <table className="w-full border-collapse text-left text-[11px]">
                  <thead className="bg-muted/50 text-muted-foreground">
                    <tr>
                      {block.headers.map((h, hIdx) => (
                        <th key={hIdx} className="border-b px-2 py-1 font-medium">
                          {renderInline(h, `th-${bIdx}-${hIdx}`)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {block.rows.map((row, rIdx) => (
                      <tr key={rIdx}>
                        {block.headers.map((_, cIdx) => (
                          <td key={cIdx} className="px-2 py-1 align-top">
                            {renderInline(row[cIdx] ?? "", `td-${bIdx}-${rIdx}-${cIdx}`)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          case "p":
            return (
              <p key={bIdx} className="whitespace-pre-wrap break-words">
                {block.lines.map((line, lIdx) => (
                  <Fragment key={lIdx}>
                    {lIdx > 0 ? <br /> : null}
                    {renderInline(line, `p-${bIdx}-${lIdx}`)}
                  </Fragment>
                ))}
              </p>
            );
        }
      })}
    </div>
  );
}
