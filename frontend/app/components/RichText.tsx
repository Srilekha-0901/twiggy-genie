"use client";

import React from "react";

/**
 * Safe markdown-lite renderer for Genie replies (no dangerouslySetInnerHTML).
 * Supports **bold**, *italic*, `code`, bullet lists, and blockquotes.
 */
export function RichText({ text }: { text: string }) {
  const lines = text.split("\n");

  const renderInline = (line: string, keyPrefix: string) => {
    const tokens = line.split(/(\*\*[^*]+\*\*|`[^`]+`|\*[^*]+\*|_[^_]+_)/g);
    return tokens.map((tok, i) => {
      const k = `${keyPrefix}-${i}`;
      if (tok.startsWith("**") && tok.endsWith("**")) {
        return (
          <strong key={k} className="font-semibold text-[#112419]">
            {tok.slice(2, -2)}
          </strong>
        );
      }
      if (tok.startsWith("`") && tok.endsWith("`")) {
        return (
          <code
            key={k}
            className="rounded bg-[#edf3ef] px-1.5 py-0.5 font-mono text-[12px] text-[#155d3b]"
          >
            {tok.slice(1, -1)}
          </code>
        );
      }
      if (
        (tok.startsWith("*") && tok.endsWith("*") && tok.length > 2) ||
        (tok.startsWith("_") && tok.endsWith("_") && tok.length > 2)
      ) {
        return (
          <em key={k} className="italic text-[#4f6156]">
            {tok.slice(1, -1)}
          </em>
        );
      }
      return <React.Fragment key={k}>{tok}</React.Fragment>;
    });
  };

  return (
    <div className="space-y-1.5 text-[14px] leading-relaxed text-[#223228]">
      {lines.map((raw, idx) => {
        const line = raw.trim();
        if (!line) return <div key={idx} className="h-1" />;
        if (line.startsWith(">")) {
          return (
            <blockquote
              key={idx}
              className="rounded-r-lg border-l-2 border-[#be123c] bg-[#fff1f2] px-3 py-1.5 text-[13px] text-[#881337]"
            >
              {renderInline(line.slice(1).trim(), `q-${idx}`)}
            </blockquote>
          );
        }
        if (line.startsWith("•") || line.startsWith("- ")) {
          const content = line.replace(/^[•-]\s*/, "");
          return (
            <div key={idx} className="flex gap-2 pl-1">
              <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-[#155d3b]" />
              <span>{renderInline(content, `li-${idx}`)}</span>
            </div>
          );
        }
        return <p key={idx}>{renderInline(line, `p-${idx}`)}</p>;
      })}
    </div>
  );
}
