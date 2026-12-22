"use client";

import { useState } from "react";
import { ChevronDown, ChevronRight, ShieldAlert, Wrench } from "lucide-react";
import type { ToolTraceEvent } from "../lib/api";

export function ToolTraceList({ traces }: { traces: ToolTraceEvent[] }) {
  const [openId, setOpenId] = useState<string | null>(null);
  if (!traces || traces.length === 0) return null;

  return (
    <div className="mb-2.5 flex flex-wrap gap-1.5">
      {traces.map((t) => {
        const expanded = openId === t.id;
        return (
          <div key={t.id} className="w-full sm:w-auto">
            <button
              type="button"
              onClick={() => setOpenId(expanded ? null : t.id)}
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium transition ${
                t.blocked
                  ? "border-[#fecdd3] bg-[#fff1f2] text-[#be123c] hover:bg-[#ffe4e6]"
                  : "border-[#d4e5da] bg-[#f0f7f3] text-[#155d3b] hover:bg-[#e3f2e9]"
              }`}
            >
              {t.blocked ? (
                <ShieldAlert className="h-3 w-3 shrink-0" />
              ) : (
                <Wrench className="h-3 w-3 shrink-0" />
              )}
              <span className="font-mono">{t.tool}</span>
              <span className="opacity-65">{t.duration_ms}ms</span>
              {expanded ? (
                <ChevronDown className="h-3 w-3" />
              ) : (
                <ChevronRight className="h-3 w-3" />
              )}
            </button>

            {expanded && (
              <div className="mt-1.5 w-full max-w-md rounded-xl border border-[#dfe7e1] bg-[#fafcfa] p-2.5 text-[11px] text-[#32463a]">
                <div className="mb-1 font-medium">{t.output_summary}</div>
                <pre className="overflow-x-auto rounded-lg bg-[#eef3ef] p-2 font-mono text-[10px] text-[#223228]">
                  {JSON.stringify(t.input, null, 2)}
                </pre>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
