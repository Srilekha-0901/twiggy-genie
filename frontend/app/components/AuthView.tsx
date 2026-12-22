"use client";

import { useState } from "react";
import { ShieldCheck, Sparkles, UtensilsCrossed } from "lucide-react";
import { apiRequest, type Diet, type UserProfile } from "../lib/api";

const CITIES = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Pune", "Chennai"];
const ALLERGENS = ["peanut", "tree_nut", "dairy", "gluten", "soy", "egg", "shellfish"];

export function AuthView({
  onAuth,
}: {
  onAuth: (user: UserProfile, token: string) => void;
}) {
  const [mode, setMode] = useState<"login" | "signup">("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [city, setCity] = useState("Bengaluru");
  const [diet, setDiet] = useState<Diet>("veg");
  const [allergens, setAllergens] = useState<string[]>(["peanut"]);
  const [budget, setBudget] = useState(500);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const toggleAllergen = (a: string) => {
    setAllergens((prev) =>
      prev.includes(a) ? prev.filter((x) => x !== a) : [...prev, a]
    );
  };

  const handleDemo = async () => {
    setError("");
    setBusy(true);
    try {
      const res = await apiRequest<{ user: UserProfile; token: string }>(
        "/api/auth/demo",
        { method: "POST" }
      );
      onAuth(res.user, res.token);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Demo login failed");
    } finally {
      setBusy(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    setBusy(true);
    try {
      if (mode === "login") {
        const res = await apiRequest<{ user: UserProfile; token: string }>(
          "/api/auth/login",
          {
            method: "POST",
            body: JSON.stringify({ email, password }),
          }
        );
        onAuth(res.user, res.token);
      } else {
        const res = await apiRequest<{ user: UserProfile; token: string }>(
          "/api/auth/signup",
          {
            method: "POST",
            body: JSON.stringify({
              email,
              password,
              name,
              city,
              diet,
              allergens,
              budget,
            }),
          }
        );
        onAuth(res.user, res.token);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Authentication failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-gradient-to-br from-[#0e291e] via-[#133829] to-[#1a4d38] p-4">
      <div className="grid w-full max-w-4xl overflow-hidden rounded-3xl bg-white shadow-2xl md:grid-cols-2">
        {/* Left brand panel */}
        <div className="flex flex-col justify-between bg-[#0e291e] p-8 text-white md:p-10">
          <div>
            <div className="inline-flex items-center gap-2 rounded-full bg-white/10 px-3 py-1 text-xs font-medium text-[#b7e4c7]">
              <Sparkles className="h-3.5 w-3.5" />
              MCP-Native AI Food Ordering
            </div>
            <h1 className="mt-5 flex items-center gap-2.5 text-3xl font-bold tracking-tight">
              <UtensilsCrossed className="h-7 w-7 text-[#6ee7b7]" />
              Twiggy Genie
            </h1>
            <p className="mt-3 text-sm leading-relaxed text-[#b8d4c3]">
              Order from 120 restaurants and 3,000 dishes across 6 Indian cities — from Genie chat or any MCP client like Claude Desktop, Cursor, or MCP Inspector.
            </p>
          </div>

          <div className="mt-8 space-y-3 text-xs text-[#cde5d6]">
            <div className="flex items-start gap-2.5 rounded-xl bg-white/5 p-3">
              <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-[#6ee7b7]" />
              <div>
                <div className="font-semibold text-white">Code-enforced guardrails</div>
                Allergens, diet (veg/Jain/egg), closed kitchens, ₹2,000 re-confirm, and prompt-injection defense enforced server-side.
              </div>
            </div>
            <div className="flex items-start gap-2.5 rounded-xl bg-white/5 p-3">
              <Sparkles className="mt-0.5 h-4 w-4 shrink-0 text-[#6ee7b7]" />
              <div>
                <div className="font-semibold text-white">Live streaming & MCP parity</div>
                Same Streamable HTTP <code className="text-[#a7f3d0]">/mcp</code> tools power Genie chat, voice ordering, Hinglish, and group orders.
              </div>
            </div>
          </div>
        </div>

        {/* Right form panel */}
        <div className="p-8 md:p-10">
          <div className="mb-5 flex rounded-xl bg-[#f1f6f3] p-1 text-xs font-semibold">
            <button
              type="button"
              onClick={() => setMode("login")}
              className={`flex-1 rounded-lg py-2 transition ${
                mode === "login"
                  ? "bg-white text-[#155d3b] shadow-sm"
                  : "text-[#63786b]"
              }`}
            >
              Sign In
            </button>
            <button
              type="button"
              onClick={() => setMode("signup")}
              className={`flex-1 rounded-lg py-2 transition ${
                mode === "signup"
                  ? "bg-white text-[#155d3b] shadow-sm"
                  : "text-[#63786b]"
              }`}
            >
              Create Account
            </button>
          </div>

          <button
            type="button"
            disabled={busy}
            onClick={handleDemo}
            className="mb-4 flex w-full items-center justify-center gap-2 rounded-xl border border-[#b7dcc6] bg-[#eef8f2] px-4 py-2.5 text-xs font-semibold text-[#155d3b] transition hover:bg-[#def2e6] disabled:opacity-50"
          >
            <Sparkles className="h-3.5 w-3.5" />
            Quick Start Demo (Aarav · Bengaluru · Veg · No Peanuts)
          </button>

          <form onSubmit={handleSubmit} className="space-y-3">
            {mode === "signup" && (
              <div>
                <label className="mb-1 block text-[11px] font-medium text-[#4d6255]">
                  Full Name
                </label>
                <input
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Priya Sharma"
                  className="w-full rounded-xl border border-[#d6e2da] px-3 py-2 text-sm outline-none focus:border-[#155d3b]"
                />
              </div>
            )}

            <div>
              <label className="mb-1 block text-[11px] font-medium text-[#4d6255]">
                Email
              </label>
              <input
                required
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@example.com"
                className="w-full rounded-xl border border-[#d6e2da] px-3 py-2 text-sm outline-none focus:border-[#155d3b]"
              />
            </div>

            <div>
              <label className="mb-1 block text-[11px] font-medium text-[#4d6255]">
                Password
              </label>
              <input
                required
                type="password"
                minLength={6}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Min 6 characters"
                className="w-full rounded-xl border border-[#d6e2da] px-3 py-2 text-sm outline-none focus:border-[#155d3b]"
              />
            </div>

            {mode === "signup" && (
              <>
                <div className="grid grid-cols-3 gap-2">
                  <div>
                    <label className="mb-1 block text-[11px] font-medium text-[#4d6255]">
                      City
                    </label>
                    <select
                      value={city}
                      onChange={(e) => setCity(e.target.value)}
                      className="w-full rounded-xl border border-[#d6e2da] bg-white px-2 py-2 text-xs outline-none focus:border-[#155d3b]"
                    >
                      {CITIES.map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] font-medium text-[#4d6255]">
                      Diet
                    </label>
                    <select
                      value={diet}
                      onChange={(e) => setDiet(e.target.value as Diet)}
                      className="w-full rounded-xl border border-[#d6e2da] bg-white px-2 py-2 text-xs outline-none focus:border-[#155d3b]"
                    >
                      <option value="veg">Veg</option>
                      <option value="jain">Jain</option>
                      <option value="eggetarian">Eggetarian</option>
                      <option value="nonveg">Non-veg</option>
                    </select>
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] font-medium text-[#4d6255]">
                      Budget (₹)
                    </label>
                    <input
                      type="number"
                      min={100}
                      value={budget}
                      onChange={(e) => setBudget(Number(e.target.value))}
                      className="w-full rounded-xl border border-[#d6e2da] px-2 py-2 text-xs outline-none focus:border-[#155d3b]"
                    />
                  </div>
                </div>

                <div>
                  <label className="mb-1 block text-[11px] font-medium text-[#4d6255]">
                    Allergens to block (enforced in code)
                  </label>
                  <div className="flex flex-wrap gap-1.5">
                    {ALLERGENS.map((a) => {
                      const active = allergens.includes(a);
                      return (
                        <button
                          key={a}
                          type="button"
                          onClick={() => toggleAllergen(a)}
                          className={`rounded-full border px-2.5 py-1 text-[11px] font-medium capitalize transition ${
                            active
                              ? "border-[#be123c] bg-[#fff1f2] text-[#be123c]"
                              : "border-[#d6e2da] bg-white text-[#5c6e63]"
                          }`}
                        >
                          {a.replace("_", " ")}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </>
            )}

            {error && (
              <div className="rounded-xl bg-[#fff1f2] px-3 py-2 text-xs text-[#be123c]">
                {error}
              </div>
            )}

            <button
              type="submit"
              disabled={busy}
              className="w-full rounded-xl bg-[#155d3b] px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-[#0f452c] disabled:opacity-50"
            >
              {busy
                ? "Please wait..."
                : mode === "login"
                ? "Sign In to Genie"
                : "Create Profile & Start Ordering"}
            </button>
          </form>
        </div>
      </div>
    </div>
  );
}
