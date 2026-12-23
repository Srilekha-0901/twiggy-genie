"use client";

import {
  AlertTriangle,
  Clock,
  Flame,
  Minus,
  Plus,
  ShieldCheck,
  ShoppingBag,
  Trash2,
  X,
} from "lucide-react";
import type { CartSummary, OrderPreview } from "../lib/api";

function VegDot({ type }: { type: "veg" | "egg" | "nonveg" }) {
  const color =
    type === "veg"
      ? "border-emerald-600 bg-emerald-600"
      : type === "egg"
      ? "border-amber-600 bg-amber-600"
      : "border-rose-600 bg-rose-600";
  return (
    <span
      className={`inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[3px] border ${color.split(" ")[0]}`}
      title={type}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${color.split(" ")[1]}`} />
    </span>
  );
}

export function CartPanel({
  cart,
  preview,
  busy,
  onUpdateQty,
  onClear,
  onPreview,
  onPlaceOrder,
  onClose,
}: {
  cart: CartSummary | null;
  preview: OrderPreview | null;
  busy: boolean;
  onUpdateQty: (dishId: string, qty: number) => void;
  onClear: () => void;
  onPreview: () => void;
  onPlaceOrder: (confirmationId: string, confirmHighValue: boolean) => void;
  onClose?: () => void;
}) {
  const items = cart?.items ?? [];

  return (
    <aside className="flex h-full flex-col border-l border-[#dfe7e1] bg-white">
      <div className="flex items-center justify-between gap-2 border-b border-[#e8efea] px-5 py-4">
        <div className="flex min-w-0 items-center gap-2">
          <ShoppingBag className="h-4 w-4 shrink-0 text-[#155d3b]" />
          <h2 className="truncate text-sm font-semibold text-[#16221b]">Live Cart</h2>
          {cart && cart.item_count > 0 && (
            <span className="shrink-0 rounded-full bg-[#e6f4ec] px-2 py-0.5 text-[11px] font-semibold text-[#155d3b]">
              {cart.item_count}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {items.length > 0 && (
            <button
              type="button"
              onClick={onClear}
              className="rounded-lg px-2 py-1 text-[11px] font-medium text-[#7c8f83] transition hover:bg-[#fff1f2] hover:text-[#be123c]"
            >
              Clear
            </button>
          )}
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              aria-label="Close cart"
              className="rounded-lg p-1 text-[#5c6e63] transition hover:bg-[#eef3ef]"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto px-4 py-4">
        {items.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center px-4 text-center">
            <div className="mb-3 flex h-14 w-14 items-center justify-center rounded-2xl bg-[#f0f6f2] text-[#5e826e]">
              <ShoppingBag className="h-6 w-6" />
            </div>
            <p className="text-sm font-medium text-[#2c3f34]">Your cart is empty</p>
            <p className="mt-1 text-xs leading-relaxed text-[#718579]">
              Ask Genie for something spicy, Jain, or quick — every item is checked against your diet and allergen rules.
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            {items.map((item) => (
              <div
                key={item.dish_id}
                className="rounded-xl border border-[#e5ede7] bg-[#fafcfa] p-3"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-start gap-2">
                    <div className="mt-0.5">
                      <VegDot type={item.veg_type} />
                    </div>
                    <div>
                      <div className="text-[13px] font-semibold leading-snug text-[#16221b]">
                        {item.dish_name}
                      </div>
                      <div className="text-[11px] text-[#6d8074]">
                        {item.restaurant_name}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-2 text-[10px] text-[#5c6e63]">
                        <span className="inline-flex items-center gap-0.5">
                          <Flame className="h-3 w-3 text-[#d97706]" />
                          {item.spice_level}/5
                        </span>
                        <span className="inline-flex items-center gap-0.5">
                          <Clock className="h-3 w-3" />
                          {item.eta_minutes}m
                        </span>
                        {item.jain_friendly && (
                          <span className="rounded bg-[#e6f4ec] px-1.5 py-0.5 font-medium text-[#155d3b]">
                            Jain
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => onUpdateQty(item.dish_id, 0)}
                    className="text-[#99aba0] transition hover:text-[#be123c]"
                    title="Remove item"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>

                <div className="mt-2.5 flex items-center justify-between">
                  <div className="inline-flex items-center rounded-lg border border-[#d6e3da] bg-white">
                    <button
                      type="button"
                      onClick={() => onUpdateQty(item.dish_id, item.quantity - 1)}
                      className="px-2 py-1 text-[#155d3b] hover:bg-[#f0f7f3]"
                    >
                      <Minus className="h-3 w-3" />
                    </button>
                    <span className="min-w-[24px] text-center text-xs font-semibold">
                      {item.quantity}
                    </span>
                    <button
                      type="button"
                      onClick={() => onUpdateQty(item.dish_id, item.quantity + 1)}
                      className="px-2 py-1 text-[#155d3b] hover:bg-[#f0f7f3]"
                    >
                      <Plus className="h-3 w-3" />
                    </button>
                  </div>
                  <span className="text-xs font-semibold text-[#16221b]">
                    ₹{item.line_total}
                  </span>
                </div>
              </div>
            ))}

            {cart?.warnings && cart.warnings.length > 0 && (
              <div className="space-y-1.5">
                {cart.warnings.map((w, i) => (
                  <div
                    key={i}
                    className="flex gap-2 rounded-xl border border-[#fde68a] bg-[#fffbeb] p-2.5 text-[11px] leading-snug text-[#92400e]"
                  >
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>{w}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Footer */}
      {cart && items.length > 0 && (
        <div className="border-t border-[#e8efea] bg-[#fbfdfb] px-5 py-4">
          <div className="space-y-1.5 text-xs text-[#516459]">
            <div className="flex justify-between">
              <span>Subtotal</span>
              <span>₹{cart.subtotal}</span>
            </div>
            <div className="flex justify-between">
              <span>GST (5%)</span>
              <span>₹{cart.tax}</span>
            </div>
            <div className="flex justify-between">
              <span>Delivery</span>
              <span className={cart.delivery_fee === 0 ? "font-medium text-emerald-700" : ""}>
                {cart.delivery_fee === 0 ? "FREE" : `₹${cart.delivery_fee}`}
              </span>
            </div>
            <div className="flex justify-between border-t border-[#e5ede7] pt-2 text-sm font-bold text-[#16221b]">
              <span>Total</span>
              <span>₹{cart.total}</span>
            </div>
            <div className="flex items-center justify-between pt-0.5 text-[11px] text-[#6d8074]">
              <span className="inline-flex items-center gap-1">
                <ShieldCheck className="h-3.5 w-3.5 text-[#155d3b]" />
                Guardrails verified
              </span>
              <span>ETA ~{cart.eta_minutes} min</span>
            </div>
          </div>

          <div className="mt-3 space-y-2">
            {preview ? (
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  onPlaceOrder(
                    preview.confirmation_id,
                    preview.requires_high_value_confirmation
                  )
                }
                className={`w-full rounded-xl px-4 py-2.5 text-xs font-semibold text-white shadow-sm transition disabled:opacity-50 ${
                  preview.requires_high_value_confirmation
                    ? "bg-[#b45309] hover:bg-[#92400e]"
                    : "bg-[#155d3b] hover:bg-[#0f452c]"
                }`}
              >
                {preview.requires_high_value_confirmation
                  ? `Confirm High-Value Order (₹${cart.total})`
                  : `Confirm & Place Order (₹${cart.total})`}
              </button>
            ) : (
              <button
                type="button"
                disabled={busy}
                onClick={onPreview}
                className="w-full rounded-xl bg-[#155d3b] px-4 py-2.5 text-xs font-semibold text-white shadow-sm transition hover:bg-[#0f452c] disabled:opacity-50"
              >
                Preview Order
              </button>
            )}
          </div>
        </div>
      )}
    </aside>
  );
}
