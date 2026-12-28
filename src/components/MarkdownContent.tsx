import React, { useEffect, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';

interface MarkdownContentProps {
  content: string;
}

function renderInline(text: string): React.ReactNode[] {
  // Safely tokenize inline **bold**, `code`, and *italic* without raw HTML injection
  const tokens: React.ReactNode[] = [];
  const pattern = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*]+\*)/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let keyIdx = 0;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIdx) {
      tokens.push(text.slice(lastIdx, match.index));
    }
    const token = match[0];
    if (token.startsWith('**') && token.endsWith('**')) {
      tokens.push(
        <strong key={keyIdx++} className="font-semibold text-slate-900">
          {token.slice(2, -2)}
        </strong>
      );
    } else if (token.startsWith('`') && token.endsWith('`')) {
      tokens.push(
        <code
          key={keyIdx++}
          className="font-mono text-[13px] bg-slate-100 text-slate-800 px-1.5 py-0.5 rounded"
        >
          {token.slice(1, -1)}
        </code>
      );
    } else if (token.startsWith('*') && token.endsWith('*')) {
      tokens.push(
        <em key={keyIdx++} className="italic text-slate-700">
          {token.slice(1, -1)}
        </em>
      );
    }
    lastIdx = pattern.lastIndex;
  }

  if (lastIdx < text.length) {
    tokens.push(text.slice(lastIdx));
  }
  return tokens;
}

function CodeBlock({ language, code }: { language: string; code: string }) {
  const [copied, setCopied] = useState(false);
  const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (resetTimer.current) clearTimeout(resetTimer.current);
  }, []);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      if (resetTimer.current) clearTimeout(resetTimer.current);
      resetTimer.current = setTimeout(() => {
        setCopied(false);
        resetTimer.current = null;
      }, 1600);
    } catch {
      // Clipboard unavailable
    }
  };

  return (
    <div className="my-3 rounded-lg border border-slate-200 bg-slate-50 overflow-hidden">
      <div className="flex items-center justify-between px-3 py-1.5 border-b border-slate-200 bg-white">
        <span className="font-mono text-xs text-slate-500">{language || 'text'}</span>
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 hover:text-slate-900 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
        >
          {copied ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
          <span>{copied ? 'Copied' : 'Copy'}</span>
        </button>
      </div>
      <pre className="p-3.5 overflow-x-auto text-[13px] leading-relaxed font-mono text-slate-800">
        <code>{code}</code>
      </pre>
    </div>
  );
}

export function MarkdownContent({ content }: MarkdownContentProps) {
  if (!content) return null;

  // Split by fenced code blocks first
  const segments = content.split(/(```[a-zA-Z0-9_-]*\n[\s\S]*?(?:```|$))/g);

  return (
    <div className="space-y-2.5 text-[15px] leading-[1.6] text-slate-700 max-w-[70ch]">
      {segments.map((seg, segIdx) => {
        if (seg.startsWith('```')) {
          const firstNewline = seg.indexOf('\n');
          const language = seg.slice(3, firstNewline).trim();
          const closed = seg.endsWith('```');
          const code = seg.slice(firstNewline + 1, closed ? -3 : undefined).replace(/\n$/, '');
          return <CodeBlock key={segIdx} language={language} code={code} />;
        }

        const lines = seg.split('\n');
        const elements: React.ReactNode[] = [];
        let listItems: { ordered: boolean; text: string }[] = [];

        const flushList = (keyBase: string) => {
          if (listItems.length === 0) return;
          const ordered = listItems[0].ordered;
          const Tag = ordered ? 'ol' : 'ul';
          elements.push(
            <Tag
              key={keyBase}
              className={`space-y-1 pl-5 ${ordered ? 'list-decimal' : 'list-disc'} text-slate-700`}
            >
              {listItems.map((item, i) => (
                <li key={i} className="leading-relaxed">
                  {renderInline(item.text)}
                </li>
              ))}
            </Tag>
          );
          listItems = [];
        };

        lines.forEach((rawLine, lineIdx) => {
          const line = rawLine.trimEnd();
          const trimmed = line.trim();
          const key = `${segIdx}-${lineIdx}`;

          if (!trimmed) {
            flushList(`${key}-flush`);
            return;
          }

          if (trimmed.startsWith('### ')) {
            flushList(`${key}-flush`);
            elements.push(
              <h4 key={key} className="font-display text-[15px] font-semibold text-slate-900 pt-1.5">
                {renderInline(trimmed.slice(4))}
              </h4>
            );
            return;
          }
          if (trimmed.startsWith('## ')) {
            flushList(`${key}-flush`);
            elements.push(
              <h3 key={key} className="font-display text-base font-semibold text-slate-900 pt-2">
                {renderInline(trimmed.slice(3))}
              </h3>
            );
            return;
          }
          if (trimmed.startsWith('# ')) {
            flushList(`${key}-flush`);
            elements.push(
              <h2 key={key} className="font-display text-lg font-semibold text-slate-900 pt-2">
                {renderInline(trimmed.slice(2))}
              </h2>
            );
            return;
          }

          const ulMatch = trimmed.match(/^[-*]\s+(.+)$/);
          if (ulMatch) {
            if (listItems.length > 0 && listItems[0].ordered) {
              flushList(`${key}-switch`);
            }
            listItems.push({ ordered: false, text: ulMatch[1] });
            return;
          }

          const olMatch = trimmed.match(/^\d+\.\s+(.+)$/);
          if (olMatch) {
            if (listItems.length > 0 && !listItems[0].ordered) {
              flushList(`${key}-switch`);
            }
            listItems.push({ ordered: true, text: olMatch[1] });
            return;
          }

          flushList(`${key}-flush`);
          elements.push(
            <p key={key} className="leading-relaxed">
              {renderInline(trimmed)}
            </p>
          );
        });

        flushList(`${segIdx}-end`);
        return <React.Fragment key={segIdx}>{elements}</React.Fragment>;
      })}
    </div>
  );
}
