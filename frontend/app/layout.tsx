import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: "Twiggy Genie — Order Food Over MCP",
  description:
    "AI-powered food ordering assistant with code-enforced diet & allergen guardrails, remote MCP server, streaming tool traces, and live order tracking.",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen bg-[#f5f7f5] text-[#16221b] antialiased">
        {children}
      </body>
    </html>
  );
}
