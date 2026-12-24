"use client";

import { Suspense, useCallback, useEffect, useState } from "react";
import { useParams } from "next/navigation";
import Link from "next/link";
import { ArrowLeft, Plus, RefreshCw, ShieldCheck, Users } from "lucide-react";
import {
  apiRequest,
  type DishView,
  type GroupOrderView,
} from "../../lib/api";

function GroupOrderContent() {
  const params = useParams();
  const code = String(params?.code || "");
  const [group, setGroup] = useState<GroupOrderView | null>(null);
  const [dishes, setDishes] = useState<DishView[]>([]);
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [syncing, setSyncing] = useState(false);

  const syncGroup = useCallback(async () => {
    if (!code) return;
    setSyncing(true);
    try {
      const res = await apiRequest<{
        group: GroupOrderView;
        available_dishes: DishView[];
      }>(`/api/group-orders/${encodeURIComponent(code)}`);
      setGroup(res.group);
      setDishes(res.available_dishes);
      setError("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to sync group order");
    } finally {
      setSyncing(false);
    }
  }, [code]);

  useEffect(() => {
    if (!code) return;
    let cancelled = false;
    const encodedCode = encodeURIComponent(code);
    let interval: ReturnType<typeof setInterval> | null = null;

    const stopPolling = () => {
      if (interval !== null) {
        clearInterval(interval);
        interval = null;
      }
    };

    apiRequest<{
      group: GroupOrderView;
      available_dishes: DishView[];
    }>(`/api/group-orders/${encodedCode}`)
      .then((res) => {
        if (cancelled) return;
        setGroup(res.group);
        setDishes(res.available_dishes);
        setError("");
        if (res.group.status !== "OPEN") {
          stopPolling();
        }
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : "Group order not found");
      });

    // Keep the group basket synchronized across participants while OPEN
    interval = setInterval(() => {
      apiRequest<{
        group: GroupOrderView;
        available_dishes: DishView[];
      }>(`/api/group-orders/${encodedCode}`)
        .then((res) => {
          if (cancelled) return;
          setGroup(res.group);
          setDishes(res.available_dishes);
          if (res.group.status !== "OPEN") {
            stopPolling();
          }
        })
        .catch(() => {
          // transient polling failure; keep current view until user retries
        });
    }, 8000);

    return () => {
      cancelled = true;
      stopPolling();
    };
  }, [code]);

  const handleAdd = async (dishId: string) => {
    if (!code || (group && group.status !== "OPEN")) return;
    setNotice("");
    setError("");
    try {
      const res = await apiRequest<{ group: GroupOrderView }>(
        `/api/group-orders/${encodeURIComponent(code)}/items`,
        {
          method: "POST",
          body: JSON.stringify({
            participant_name: name.trim() || "Friend",
            dish_id: dishId,
            quantity: 1,
          }),
        }
      );
      setGroup(res.group);
      setNotice("Added to group order!");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not add dish");
    }
  };

  return (
    <div className="min-h-screen bg-[#f5f7f5] px-4 py-8">
      <div className="mx-auto max-w-4xl space-y-6">
        <Link
          href="/"
          className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#155d3b] hover:underline"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          Back to Twiggy Genie
        </Link>

        {error && (
          <div className="rounded-xl border border-[#fecdd3] bg-[#fff1f2] p-3 text-xs text-[#be123c]">
            {error}
          </div>
        )}
        {notice && (
          <div className="rounded-xl border border-[#a7f3d0] bg-[#ecfdf5] p-3 text-xs text-[#065f46]">
            {notice}
          </div>
        )}

        {group && (
          <>
            {group.status !== "OPEN" && (
              <div className="rounded-xl border border-[#fde68a] bg-[#fffbeb] p-3 text-xs font-medium text-[#92400e]">
                This group order is {group.status.toLowerCase()} and no longer accepts new items.
              </div>
            )}
            <div className="rounded-2xl bg-[#0e291e] p-6 text-white shadow-md">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <div className="inline-flex items-center gap-1.5 rounded-full bg-white/10 px-3 py-1 text-[11px] font-semibold text-[#a7f3d0]">
                    <Users className="h-3.5 w-3.5" />
                    Group Code: {group.code}
                  </div>
                  <h1 className="mt-2 text-2xl font-bold">{group.title}</h1>
                  <p className="mt-1 flex items-center gap-1.5 text-xs text-[#c7e1d1]">
                    <ShieldCheck className="h-3.5 w-3.5 text-[#6ee7b7]" />
                    {group.city} · Diet lock: {group.diet_lock || "none"} · Blocked allergens:{" "}
                    {group.blocked_allergens.join(", ") || "none"}
                  </p>
                </div>
                <div className="rounded-xl bg-white/10 px-4 py-2 text-right">
                  <div className="text-[11px] text-[#b8d4c3]">Current Total</div>
                  <div className="text-xl font-bold">₹{group.total}</div>
                </div>
              </div>
            </div>

            <div className="grid gap-6 md:grid-cols-3">
              <div className="space-y-4 md:col-span-2">
                <div className="rounded-2xl border border-[#dfe7e1] bg-white p-4">
                  <label className="mb-1.5 block text-xs font-semibold text-[#314a3b]">
                    Your Name
                  </label>
                  <input
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="e.g. Rohan"
                    className="w-full rounded-xl border border-[#d6e2da] px-3 py-2 text-sm outline-none focus:border-[#155d3b]"
                  />
                </div>

                <div className="grid gap-3 sm:grid-cols-2">
                  {dishes.map((d) => (
                    <div
                      key={d.id}
                      className="flex flex-col justify-between rounded-2xl border border-[#dfe7e1] bg-white p-4"
                    >
                      <div>
                        <div className="text-sm font-semibold text-[#16221b]">
                          {d.name}
                        </div>
                        <div className="text-[11px] text-[#5c6e63]">
                          {d.restaurant_name} · {d.cuisine}
                        </div>
                      </div>
                      <div className="mt-3 flex items-center justify-between">
                        <span className="text-sm font-bold text-[#155d3b]">
                          ₹{d.price}
                        </span>
                        <button
                          type="button"
                          disabled={group.status !== "OPEN"}
                          onClick={() => handleAdd(d.id)}
                          className="inline-flex items-center gap-1 rounded-xl bg-[#155d3b] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#0f452c] disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          <Plus className="h-3.5 w-3.5" />
                          {group.status === "OPEN" ? "Add" : "Closed"}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              <div className="rounded-2xl border border-[#dfe7e1] bg-white p-5 h-fit">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-sm font-bold text-[#16221b]">
                    Group Basket ({group.items.length})
                  </h2>
                  <button
                    type="button"
                    onClick={() => void syncGroup()}
                    disabled={syncing}
                    title="Sync group cart"
                    className="inline-flex items-center gap-1 rounded-lg border border-[#d4e5da] px-2 py-1 text-[10px] font-semibold text-[#155d3b] transition hover:bg-[#f4f9f6] disabled:opacity-50"
                  >
                    <RefreshCw className={`h-3 w-3 ${syncing ? "animate-spin" : ""}`} />
                    Sync
                  </button>
                </div>
                {group.items.length === 0 ? (
                  <p className="mt-3 text-xs text-[#6d8074]">
                    No items added yet. Pick a safe dish to join!
                  </p>
                ) : (
                  <div className="mt-3 space-y-2.5">
                    {group.items.map((i) => (
                      <div
                        key={i.id}
                        className="flex justify-between border-b border-[#eef3ef] pb-2 text-xs"
                      >
                        <div>
                          <div className="font-semibold text-[#16221b]">
                            {i.dish_name}
                          </div>
                          <div className="text-[10px] text-[#6d8074]">
                            Added by {i.participant_name} · {i.quantity}×
                          </div>
                        </div>
                        <div className="font-semibold">₹{i.line_total}</div>
                      </div>
                    ))}
                    <div className="flex justify-between pt-1 text-sm font-bold text-[#16221b]">
                      <span>Total</span>
                      <span>₹{group.total}</span>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

export default function GroupOrderPage() {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-screen items-center justify-center bg-[#f5f7f5] text-sm text-[#5c6e63]">
          Loading group order...
        </div>
      }
    >
      <GroupOrderContent />
    </Suspense>
  );
}
