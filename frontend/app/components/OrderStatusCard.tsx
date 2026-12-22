"use client";

import {
  CheckCircle2,
  ChefHat,
  Clock,
  MapPin,
  PackageCheck,
  SkipForward,
  Truck,
  XCircle,
} from "lucide-react";
import type { OrderRecord, OrderStatus } from "../lib/api";

const STEPS: { status: OrderStatus; label: string; icon: typeof CheckCircle2 }[] = [
  { status: "PLACED", label: "Placed", icon: PackageCheck },
  { status: "ACCEPTED", label: "Accepted", icon: CheckCircle2 },
  { status: "PREPARING", label: "Preparing", icon: ChefHat },
  { status: "OUT_FOR_DELIVERY", label: "On the way", icon: Truck },
  { status: "DELIVERED", label: "Delivered", icon: CheckCircle2 },
];

export function OrderStatusCard({
  order,
  onCancel,
  onAdvance,
  compact = false,
}: {
  order: OrderRecord;
  onCancel?: (orderId: string) => void;
  onAdvance?: (orderId: string) => void;
  compact?: boolean;
}) {
  const isCancelled = order.status === "CANCELLED";
  const currentIdx = STEPS.findIndex((s) => s.status === order.status);
  const canCancel =
    !isCancelled &&
    order.status !== "OUT_FOR_DELIVERY" &&
    order.status !== "DELIVERED";
  const canAdvance = !isCancelled && order.status !== "DELIVERED";

  return (
    <div
      className={`rounded-2xl border bg-white ${
        isCancelled ? "border-[#fecdd3]" : "border-[#cfe3d6]"
      } ${compact ? "p-3.5" : "p-5"} shadow-sm`}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <div className="flex items-center gap-2">
            <span className="font-mono text-xs font-semibold text-[#155d3b]">
              {order.id}
            </span>
            <span
              className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                isCancelled
                  ? "bg-[#ffe4e6] text-[#be123c]"
                  : order.status === "DELIVERED"
                  ? "bg-[#dcfce7] text-[#15803d]"
                  : "bg-[#e6f4ec] text-[#155d3b]"
              }`}
            >
              {order.status.replaceAll("_", " ")}
            </span>
          </div>
          <p className="mt-1 flex items-center gap-1.5 text-xs text-[#5c6e63]">
            <MapPin className="h-3.5 w-3.5" />
            {order.delivery_address}
          </p>
        </div>

        <div className="text-right">
          <div className="text-sm font-bold text-[#16221b]">₹{order.total}</div>
          <div className="flex items-center justify-end gap-1 text-[11px] text-[#5c6e63]">
            <Clock className="h-3 w-3" />
            ETA ~{order.eta_minutes}m
          </div>
        </div>
      </div>

      {/* Progress stepper */}
      {isCancelled ? (
        <div className="mt-3 flex items-center gap-2 rounded-xl bg-[#fff1f2] px-3 py-2 text-xs text-[#be123c]">
          <XCircle className="h-4 w-4 shrink-0" />
          Order was cancelled.
        </div>
      ) : (
        <div className="mt-4 grid grid-cols-5 gap-1">
          {STEPS.map((step, i) => {
            const Icon = step.icon;
            const active = i <= currentIdx;
            const isCurrent = i === currentIdx;
            return (
              <div key={step.status} className="flex flex-col items-center gap-1">
                <div
                  className={`flex h-7 w-7 items-center justify-center rounded-full transition ${
                    active
                      ? isCurrent
                        ? "bg-[#155d3b] text-white ring-4 ring-[#d4ebdd]"
                        : "bg-[#1e7a4e] text-white"
                      : "bg-[#eef3ef] text-[#8ea195]"
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                </div>
                <span
                  className={`text-center text-[10px] font-medium leading-tight ${
                    active ? "text-[#155d3b]" : "text-[#8ea195]"
                  }`}
                >
                  {step.label}
                </span>
              </div>
            );
          })}
        </div>
      )}

      {/* Items */}
      <div className="mt-3 border-t border-[#eef3ef] pt-2.5 text-xs text-[#465a4e]">
        {order.items.map((item) => (
          <div key={item.dish_id} className="flex justify-between py-0.5">
            <span>
              {item.quantity}× {item.dish_name}{" "}
              <span className="text-[#84968b]">({item.restaurant_name})</span>
            </span>
            <span className="font-medium">₹{item.line_total}</span>
          </div>
        ))}
      </div>

      {(canCancel || canAdvance) && (
        <div className="mt-3 flex flex-wrap justify-end gap-2">
          {canAdvance && onAdvance && (
            <button
              type="button"
              onClick={() => onAdvance(order.id)}
              className="inline-flex items-center gap-1 rounded-lg border border-[#d4e5da] bg-[#f4f9f6] px-2.5 py-1.5 text-[11px] font-medium text-[#155d3b] transition hover:bg-[#e6f4ec]"
            >
              <SkipForward className="h-3 w-3" />
              Next Stage
            </button>
          )}
          {canCancel && onCancel && (
            <button
              type="button"
              onClick={() => onCancel(order.id)}
              className="inline-flex items-center gap-1 rounded-lg border border-[#fecdd3] bg-[#fff1f2] px-2.5 py-1.5 text-[11px] font-medium text-[#be123c] transition hover:bg-[#ffe4e6]"
            >
              <XCircle className="h-3 w-3" />
              Cancel
            </button>
          )}
        </div>
      )}
    </div>
  );
}
