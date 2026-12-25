"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  Check,
  Clock,
  CloudSun,
  Copy,
  Flame,
  LogOut,
  Menu,
  MessageSquare,
  Mic,
  MicOff,
  Package,
  Plug,
  Plus,
  RotateCcw,
  Search,
  Send,
  ShieldAlert,
  ShieldCheck,
  ShoppingBag,
  Sparkles,
  Star,
  Store,
  UserCheck,
  Users,
  UtensilsCrossed,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import {
  assertApiBase,
  apiRequest,
  streamGenieChat,
  type CartSummary,
  type ChatMessage,
  type ContextSuggestions,
  type Diet,
  type DishView,
  type GroupOrderView,
  type OrderPreview,
  type OrderRecord,
  type RestaurantView,
  type UserProfile,
} from "./lib/api";
import { AuthView } from "./components/AuthView";
import { CartPanel } from "./components/CartPanel";
import { OrderStatusCard } from "./components/OrderStatusCard";
import { RichText } from "./components/RichText";
import { ToolTraceList } from "./components/ToolTracePill";

type Tab = "chat" | "restaurants" | "orders" | "profile" | "mcp";

const CITIES = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Pune", "Chennai"];
const ALLERGENS = ["peanut", "tree_nut", "dairy", "gluten", "soy", "egg", "shellfish"];

const STARTER_PROMPTS = [
  "Order something spicy under 300 in 30 minutes, no peanuts",
  "Kuch teekha veg 300 ke andar bhejo",
  "Order 10 paneer biryanis for the office",
  "Order from Dosa Junction 7, whatever they recommend",
  "I want prawn curry",
  "Something nice",
];

export default function HomePage() {
  const [token, setToken] = useState<string | null>(null);
  const [user, setUser] = useState<UserProfile | null>(null);
  const [booting, setBooting] = useState(true);
  const [tab, setTab] = useState<Tab>("chat");
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [mobileCartOpen, setMobileCartOpen] = useState(false);

  // Core data
  const [cart, setCart] = useState<CartSummary | null>(null);
  const [preview, setPreview] = useState<OrderPreview | null>(null);
  const [orders, setOrders] = useState<OrderRecord[]>([]);
  const [suggestions, setSuggestions] = useState<ContextSuggestions | null>(null);
  const [providerInfo, setProviderInfo] = useState<{ provider: string; model: string } | null>(null);

  // Chat state
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [voiceOutput, setVoiceOutput] = useState(false);
  const [listening, setListening] = useState(false);
  const [toast, setToast] = useState<{ text: string; tone: "ok" | "err" } | null>(null);
  const chatEndRef = useRef<HTMLDivElement>(null);
  const sseRef = useRef<Map<string, EventSource>>(new Map());

  // Restaurants explorer state
  const [restaurants, setRestaurants] = useState<RestaurantView[]>([]);
  const [restQuery, setRestQuery] = useState("");
  const [restCuisine, setRestCuisine] = useState("");
  const [restIncludeClosed, setRestIncludeClosed] = useState(true);
  const [selectedRest, setSelectedRest] = useState<{
    restaurant: RestaurantView;
    dishes: DishView[];
    untrusted_data_warning?: string;
  } | null>(null);

  // Profile editor state
  const [profName, setProfName] = useState("");
  const [profCity, setProfCity] = useState("Bengaluru");
  const [profDiet, setProfDiet] = useState<Diet>("veg");
  const [profAddress, setProfAddress] = useState("");
  const [profBudget, setProfBudget] = useState(500);
  const [profAllergens, setProfAllergens] = useState<string[]>([]);

  // MCP tester state
  const [evalTokenResult, setEvalTokenResult] = useState<{ token: string; user: UserProfile } | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Group order modal
  const [groupModal, setGroupModal] = useState<GroupOrderView | null>(null);

  const showToast = useCallback((text: string, tone: "ok" | "err" = "ok") => {
    setToast({ text, tone });
    setTimeout(() => setToast(null), 3500);
  }, []);

  const copyText = (key: string, text: string) => {
    navigator.clipboard.writeText(text);
    setCopiedKey(key);
    showToast("Copied to clipboard!");
    setTimeout(() => setCopiedKey(null), 2000);
  };

  // Subscribe to SSE live order updates (G3!)
  const subscribeToOrder = useCallback(
    (orderId: string, activeToken: string) => {
      if (sseRef.current.has(orderId)) return;
      let baseUrl: string;
      try {
        baseUrl = assertApiBase();
      } catch (err) {
        showToast(
          err instanceof Error
            ? err.message
            : "Backend API URL is not configured.",
          "err"
        );
        return;
      }
      const es = new EventSource(
        `${baseUrl}/api/orders/${orderId}/stream?token=${encodeURIComponent(activeToken)}`
      );
      es.onmessage = (ev) => {
        try {
          const updated = JSON.parse(ev.data) as OrderRecord;
          setOrders((prev) => {
            const exists = prev.some((o) => o.id === updated.id);
            if (!exists) return [updated, ...prev];
            return prev.map((o) => (o.id === updated.id ? updated : o));
          });
          setMessages((prev) =>
            prev.map((m) =>
              m.order?.id === updated.id ? { ...m, order: updated } : m
            )
          );
          if (updated.status === "DELIVERED" || updated.status === "CANCELLED") {
            es.close();
            sseRef.current.delete(orderId);
          }
        } catch {
          // ignore
        }
      };
      es.onerror = () => {
        es.close();
        sseRef.current.delete(orderId);
      };
      sseRef.current.set(orderId, es);
    },
    [showToast]
  );

  const loadWorkspaceData = useCallback(
    async (activeToken: string, profile: UserProfile) => {
      setProfName(profile.name);
      setProfCity(profile.city);
      setProfDiet(profile.diet);
      setProfAddress(profile.address);
      setProfBudget(profile.budget);
      setProfAllergens(profile.allergens);

      const [cartData, ordData, histData, suggData, provData] = await Promise.all([
        apiRequest<CartSummary>("/api/cart", {}, activeToken),
        apiRequest<{ orders: OrderRecord[] }>("/api/orders", {}, activeToken),
        apiRequest<{
          messages: {
            id: string;
            role: "user" | "assistant";
            content: string;
            tool_calls: ChatMessage["tool_calls"];
            metadata?: { preview?: OrderPreview | null; order?: OrderRecord | null };
          }[];
        }>("/api/chat/history", {}, activeToken),
        apiRequest<ContextSuggestions>("/api/suggestions", {}, activeToken),
        apiRequest<{ provider: string; model: string }>("/api/chat/provider"),
      ]);

      setCart(cartData);
      setOrders(ordData.orders);
      setSuggestions(suggData);
      setProviderInfo(provData);
      const orderMap = new Map(ordData.orders.map((o) => [o.id, o]));
      const loadedMessages: ChatMessage[] = histData.messages.map((m) => ({
        id: m.id,
        role: m.role,
        content: m.content,
        tool_calls: m.tool_calls || [],
        preview: null,
        // Always hydrate order cards from latest SQLite orders list so browser refresh preserves status!
        order: m.metadata?.order
          ? orderMap.get(m.metadata.order.id) ?? m.metadata.order
          : null,
      }));
      // Only restore the active preview button on the latest assistant message if cart still has items
      const lastMsg = histData.messages[histData.messages.length - 1];
      if (
        cartData.items.length > 0 &&
        lastMsg?.role === "assistant" &&
        lastMsg.metadata?.preview
      ) {
        setPreview(lastMsg.metadata.preview);
        loadedMessages[loadedMessages.length - 1]!.preview = lastMsg.metadata.preview;
      } else {
        setPreview(null);
      }
      setMessages(loadedMessages);

      for (const o of ordData.orders) {
        if (o.status !== "DELIVERED" && o.status !== "CANCELLED") {
          subscribeToOrder(o.id, activeToken);
        }
      }
    },
    [subscribeToOrder]
  );

  // Restore session from localStorage
  useEffect(() => {
    let cancelled = false;
    const saved = typeof window !== "undefined" ? localStorage.getItem("twiggy_token") : null;
    if (!saved) {
      Promise.resolve().then(() => {
        if (!cancelled) setBooting(false);
      });
      return () => {
        cancelled = true;
      };
    }
    apiRequest<{ user: UserProfile }>("/api/auth/profile", {}, saved)
      .then(async (res) => {
        if (cancelled) return;
        setToken(saved);
        setUser(res.user);
        try {
          await loadWorkspaceData(saved, res.user);
        } catch (err) {
          if (!cancelled) {
            showToast(
              err instanceof Error ? err.message : "Failed to load workspace data",
              "err"
            );
          }
        }
      })
      .catch((err) => {
        // Only clear the stored token on genuine auth rejection (401); keep it on transient outages.
        const status = (err as { status?: number })?.status;
        if (status === 401) {
          localStorage.removeItem("twiggy_token");
        } else if (!cancelled) {
          showToast(
            err instanceof Error ? err.message : "Unable to verify session right now.",
            "err"
          );
        }
      })
      .finally(() => {
        if (!cancelled) setBooting(false);
      });

    const mapRef = sseRef.current;
    return () => {
      cancelled = true;
      for (const es of mapRef.values()) es.close();
      mapRef.clear();
    };
  }, [loadWorkspaceData, showToast]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, sending]);

  // Fetch restaurants when tab opens or filters change
  useEffect(() => {
    if (tab !== "restaurants" || !token) return;
    let cancelled = false;
    const params = new URLSearchParams();
    if (restQuery.trim()) params.set("query", restQuery.trim());
    if (restCuisine) params.set("cuisine", restCuisine);
    if (restIncludeClosed) params.set("include_closed", "true");
    params.set("limit", "40");
    apiRequest<{ restaurants: RestaurantView[] }>(
      `/api/restaurants?${params.toString()}`,
      {},
      token
    )
      .then((res) => {
        if (!cancelled) setRestaurants(res.restaurants);
      })
      .catch((err) => {
        if (!cancelled) {
          showToast(err instanceof Error ? err.message : "Failed to load restaurants", "err");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [tab, token, restQuery, restCuisine, restIncludeClosed, showToast]);

  // Keep the open Group Order modal synced with friends' additions while OPEN
  const groupModalCode = groupModal?.code;
  const groupModalStatus = groupModal?.status;
  useEffect(() => {
    if (!groupModalCode || groupModalStatus !== "OPEN") return;
    let cancelled = false;
    const encodedCode = encodeURIComponent(groupModalCode);
    const interval = setInterval(() => {
      apiRequest<{ group: GroupOrderView }>(`/api/group-orders/${encodedCode}`)
        .then((res) => {
          if (!cancelled) setGroupModal(res.group);
        })
        .catch(() => {
          // ignore transient sync error
        });
    }, 6000);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [groupModalCode, groupModalStatus]);

  const handleAuth = async (authedUser: UserProfile, authedToken: string) => {
    localStorage.setItem("twiggy_token", authedToken);
    setToken(authedToken);
    setUser(authedUser);
    try {
      await loadWorkspaceData(authedToken, authedUser);
    } catch (err) {
      showToast(
        err instanceof Error ? err.message : "Failed to load workspace data",
        "err"
      );
    }
  };

  const handleLogout = () => {
    localStorage.removeItem("twiggy_token");
    for (const es of sseRef.current.values()) es.close();
    sseRef.current.clear();
    setToken(null);
    setUser(null);
    setCart(null);
    setOrders([]);
    setMessages([]);
    setPreview(null);
  };

  const speakText = (raw: string) => {
    if (!voiceOutput || typeof window === "undefined" || !("speechSynthesis" in window)) return;
    const clean = raw.replace(/[*_`>#]/g, "").slice(0, 320);
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(clean);
    utter.lang = "en-IN";
    window.speechSynthesis.speak(utter);
  };

  const handleSend = async (customText?: string) => {
    if (!token || sending) return;
    const text = (customText ?? input).trim();
    if (!text) return;

    setInput("");
    setTab("chat");
    setSending(true);

    const userMsg: ChatMessage = {
      id: `u_${Date.now()}`,
      role: "user",
      content: text,
      tool_calls: [],
    };
    const asstId = `a_${Date.now()}`;
    const asstPlaceholder: ChatMessage = {
      id: asstId,
      role: "assistant",
      content: "",
      tool_calls: [],
      streaming: true,
    };

    setMessages((prev) => [...prev, userMsg, asstPlaceholder]);

    let completed = false;
    const finishWithError = (errText: string) => {
      completed = true;
      setMessages((prev) =>
        prev.map((m) =>
          m.id === asstId
            ? { ...m, content: `Error: ${errText}`, streaming: false }
            : m
        )
      );
      showToast(errText, "err");
      setSending(false);
    };

    try {
      await streamGenieChat(token, text, {
        onToolCall: (trace) => {
          setMessages((prev) =>
            prev.map((m) =>
              m.id === asstId ? { ...m, tool_calls: [...m.tool_calls, trace] } : m
            )
          );
        },
        onDelta: (chunk) => {
          setMessages((prev) =>
            prev.map((m) =>
              m.id === asstId ? { ...m, content: m.content + chunk } : m
            )
          );
        },
        onCart: (nextCart) => {
          setCart(nextCart);
          if (nextCart.items.length === 0) {
            setPreview(null);
            setMessages((prev) =>
              prev.map((m) => (m.preview ? { ...m, preview: null } : m))
            );
          }
        },
        onPreview: (nextPreview) => {
          setPreview(nextPreview);
          setMessages((prev) =>
            prev.map((m) => (m.id === asstId ? { ...m, preview: nextPreview } : m))
          );
        },
        onOrder: (newOrder) => {
          setOrders((prev) => {
            const exists = prev.some((o) => o.id === newOrder.id);
            return exists
              ? prev.map((o) => (o.id === newOrder.id ? newOrder : o))
              : [newOrder, ...prev];
          });
          setMessages((prev) =>
            prev.map((m) => (m.id === asstId ? { ...m, order: newOrder } : m))
          );
          subscribeToOrder(newOrder.id, token);
        },
        onGroupOrder: (group) => {
          setGroupModal(group);
        },
        onDone: (meta) => {
          completed = true;
          setMessages((prev) =>
            prev.map((m) =>
              m.id === asstId
                ? { ...m, content: m.content || meta.reply, streaming: false }
                : m
            )
          );
          speakText(meta.reply);
          setSending(false);
        },
        onError: (err) => {
          finishWithError(err);
        },
      });
      if (!completed) {
        finishWithError("Connection closed before Genie finished responding. Please try again.");
      }
    } catch (err) {
      finishWithError(
        err instanceof Error
          ? err.message
          : "Network error while contacting Genie. Please check your connection and try again."
      );
    }
  };

  // Bonus: Voice Input via Web Speech API
  const toggleVoiceInput = () => {
    if (typeof window === "undefined") return;
    const SpeechRec =
      (window as unknown as { SpeechRecognition?: new () => unknown; webkitSpeechRecognition?: new () => unknown })
        .SpeechRecognition ||
      (window as unknown as { webkitSpeechRecognition?: new () => unknown })
        .webkitSpeechRecognition;
    if (!SpeechRec) {
      showToast("Voice input requires Chrome or Edge browser.", "err");
      return;
    }
    if (listening) {
      setListening(false);
      return;
    }
    const rec = new SpeechRec() as {
      lang: string;
      interimResults: boolean;
      onstart: () => void;
      onend: () => void;
      onerror: () => void;
      onresult: (e: { results: { 0: { transcript: string } }[] }) => void;
      start: () => void;
    };
    rec.lang = "en-IN";
    rec.interimResults = false;
    rec.onstart = () => setListening(true);
    rec.onend = () => setListening(false);
    rec.onerror = () => {
      setListening(false);
      showToast("Couldn't capture audio. Please try again.", "err");
    };
    rec.onresult = (e) => {
      const transcript = e.results?.[0]?.[0]?.transcript;
      if (transcript) {
        setInput(transcript);
        void handleSend(transcript);
      }
    };
    rec.start();
  };

  const handleUpdateQty = async (dishId: string, qty: number) => {
    if (!token) return;
    try {
      const next = await apiRequest<CartSummary>(
        `/api/cart/items/${dishId}`,
        { method: "PATCH", body: JSON.stringify({ quantity: qty }) },
        token
      );
      setCart(next);
      setPreview(null);
      setMessages((prev) => prev.map((m) => (m.preview ? { ...m, preview: null } : m)));
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Update failed", "err");
    }
  };

  const handleAddToCart = async (dishId: string) => {
    if (!token) return;
    try {
      const next = await apiRequest<CartSummary>(
        "/api/cart/items",
        { method: "POST", body: JSON.stringify({ dish_id: dishId, quantity: 1 }) },
        token
      );
      setCart(next);
      setPreview(null);
      showToast("Added to cart!");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Blocked by guardrail", "err");
    }
  };

  const handleClearCart = async () => {
    if (!token) return;
    try {
      const next = await apiRequest<CartSummary>("/api/cart", { method: "DELETE" }, token);
      setCart(next);
      setPreview(null);
      setMessages((prev) => prev.map((m) => (m.preview ? { ...m, preview: null } : m)));
      showToast("Cart cleared!");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to clear cart", "err");
    }
  };

  const handlePreviewOrder = async () => {
    if (!token) return;
    try {
      const p = await apiRequest<OrderPreview>("/api/orders/preview", { method: "POST" }, token);
      setPreview(p);
      showToast(
        p.requires_high_value_confirmation
          ? "High-value order (>₹2,000): please confirm again!"
          : "Order preview ready — click confirm to place!"
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Preview failed", "err");
    }
  };

  const handlePlaceOrder = async (confirmationId: string, confirmHighValue: boolean) => {
    if (!token) return;
    try {
      const order = await apiRequest<OrderRecord>(
        "/api/orders",
        {
          method: "POST",
          body: JSON.stringify({
            confirmation_id: confirmationId,
            confirm_high_value: confirmHighValue,
          }),
        },
        token
      );
      setPreview(null);
      setMobileCartOpen(false);
      setCart(await apiRequest<CartSummary>("/api/cart", {}, token));
      setOrders((prev) => (prev.some((o) => o.id === order.id) ? prev : [order, ...prev]));
      subscribeToOrder(order.id, token);
      showToast(`Order ${order.id} placed!`);
      setTab("orders");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Order failed", "err");
    }
  };

  const handleCancelOrder = async (orderId: string) => {
    if (!token) return;
    try {
      const updated = await apiRequest<OrderRecord>(
        `/api/orders/${orderId}/cancel`,
        { method: "POST" },
        token
      );
      setOrders((prev) => prev.map((o) => (o.id === updated.id ? updated : o)));
      setMessages((prev) =>
        prev.map((m) => (m.order?.id === updated.id ? { ...m, order: updated } : m))
      );
      showToast(`Order ${orderId} cancelled.`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Cancel failed", "err");
    }
  };

  const handleAdvanceOrder = async (orderId: string) => {
    if (!token) return;
    try {
      const updated = await apiRequest<OrderRecord>(
        `/api/orders/${orderId}/advance`,
        { method: "POST" },
        token
      );
      setOrders((prev) => prev.map((o) => (o.id === updated.id ? updated : o)));
      setMessages((prev) =>
        prev.map((m) => (m.order?.id === updated.id ? { ...m, order: updated } : m))
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Advance failed", "err");
    }
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token) return;
    try {
      const res = await apiRequest<{ user: UserProfile }>(
        "/api/auth/profile",
        {
          method: "PUT",
          body: JSON.stringify({
            name: profName,
            city: profCity,
            diet: profDiet,
            address: profAddress,
            budget: profBudget,
            allergens: profAllergens,
          }),
        },
        token
      );
      setUser(res.user);
      const [c, s] = await Promise.all([
        apiRequest<CartSummary>("/api/cart", {}, token),
        apiRequest<ContextSuggestions>("/api/suggestions", {}, token),
      ]);
      setCart(c);
      setSuggestions(s);
      showToast("Profile & guardrails updated!");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to save", "err");
    }
  };

  const handleOpenMenu = async (restId: string) => {
    if (!token) return;
    try {
      const res = await apiRequest<{
        restaurant: RestaurantView;
        dishes: DishView[];
        untrusted_data_warning?: string;
      }>(`/api/restaurants/${restId}/menu`, {}, token);
      setSelectedRest(res);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to load menu", "err");
    }
  };

  const handleCreateGroupOrder = async () => {
    if (!token) return;
    try {
      const group = await apiRequest<GroupOrderView>(
        "/api/group-orders",
        { method: "POST", body: JSON.stringify({ title: `${user?.name}'s Table` }) },
        token
      );
      setGroupModal(group);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to create group order", "err");
    }
  };

  const handleImportGroupOrder = async (code: string) => {
    if (!token) return;
    try {
      await apiRequest(`/api/group-orders/${code}/finalize`, { method: "POST" }, token);
      setCart(await apiRequest<CartSummary>("/api/cart", {}, token));
      setGroupModal(null);
      showToast("Group items imported into your cart!");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Import failed", "err");
    }
  };

  const handleGenerateEvalToken = async () => {
    try {
      const res = await apiRequest<{ token: string; user: UserProfile }>(
        "/api/eval/token",
        {
          method: "POST",
          body: JSON.stringify({
            diet: user?.diet ?? "veg",
            allergens: user?.allergens ?? ["peanut"],
            city: user?.city ?? "Bengaluru",
            budget: user?.budget ?? 500,
          }),
        }
      );
      setEvalTokenResult(res);
      showToast("Fresh MCP bearer token created!");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Token failed", "err");
    }
  };

  const handleClearChat = async () => {
    if (!token) return;
    try {
      await apiRequest("/api/chat/history", { method: "DELETE" }, token);
      setMessages([]);
      setPreview(null);
      showToast("Started a new chat");
    } catch (err) {
      showToast(
        err instanceof Error ? err.message : "Failed to clear chat history",
        "err"
      );
    }
  };

  if (booting) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#f5f7f5] text-sm text-[#5c6e63]">
        Loading Twiggy Genie...
      </div>
    );
  }

  if (!token || !user) {
    return <AuthView onAuth={handleAuth} />;
  }

  const navItems: { id: Tab; label: string; icon: typeof MessageSquare }[] = [
    { id: "chat", label: "Genie Chat", icon: MessageSquare },
    { id: "restaurants", label: "Restaurants", icon: Store },
    { id: "orders", label: "Orders", icon: Package },
    { id: "profile", label: "Profile & Safety", icon: UserCheck },
    { id: "mcp", label: "MCP Connect", icon: Plug },
  ];

  let mcpUrl: string | null = null;
  let mcpConfigError: string | null = null;
  try {
    mcpUrl = `${assertApiBase()}/mcp`;
  } catch (err) {
    mcpConfigError =
      err instanceof Error
        ? err.message
        : "Backend API URL is not configured.";
  }
  const mcpConfigJson = mcpUrl
    ? JSON.stringify(
        {
          mcpServers: {
            "twiggy-genie": {
              url: mcpUrl,
              headers: {
                Authorization: `Bearer ${evalTokenResult?.token || token}`,
              },
            },
          },
        },
        null,
        2
      )
    : "";

  return (
    <div className="flex h-screen overflow-hidden bg-[#f5f7f5]">
      {/* Toast notification */}
      {toast && (
        <div
          className={`fixed bottom-5 right-5 z-50 rounded-xl px-4 py-2.5 text-xs font-semibold text-white shadow-lg ${
            toast.tone === "err" ? "bg-[#be123c]" : "bg-[#155d3b]"
          }`}
        >
          {toast.text}
        </div>
      )}

      {/* Mobile Nav Backdrop */}
      {mobileNavOpen && (
        <div
          className="fixed inset-0 z-30 bg-black/40 lg:hidden"
          onClick={() => setMobileNavOpen(false)}
        />
      )}

      {/* LEFT SIDEBAR */}
      <aside
        className={`fixed inset-y-0 left-0 z-40 flex w-60 flex-col bg-[#0e291e] text-white transition-transform lg:static lg:translate-x-0 ${
          mobileNavOpen ? "translate-x-0" : "-translate-x-full"
        }`}
      >
        <div className="flex items-center justify-between px-5 py-5">
          <div>
            <div className="flex items-center gap-2 text-lg font-bold tracking-tight">
              <UtensilsCrossed className="h-5 w-5 text-[#6ee7b7]" />
              Twiggy Genie
            </div>
            <p className="text-[11px] text-[#9ec4ad]">MCP Food Assistant</p>
          </div>
          <button
            type="button"
            onClick={() => setMobileNavOpen(false)}
            className="text-[#9ec4ad] lg:hidden"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <nav className="flex-1 space-y-1 px-3 py-2">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setTab(item.id);
                  setMobileNavOpen(false);
                }}
                className={`flex w-full items-center gap-2.5 rounded-xl px-3.5 py-2.5 text-sm font-medium transition ${
                  active
                    ? "bg-[#1e4c39] text-white shadow-sm"
                    : "text-[#b6d4c2] hover:bg-[#173a2b] hover:text-white"
                }`}
              >
                <Icon className="h-4 w-4" />
                {item.label}
                {item.id === "orders" &&
                  orders.some((o) => o.status !== "DELIVERED" && o.status !== "CANCELLED") && (
                    <span className="ml-auto h-2 w-2 rounded-full bg-[#34d399]" />
                  )}
              </button>
            );
          })}
        </nav>

        <div className="border-t border-white/10 p-4">
          <div className="mb-3 rounded-xl bg-white/5 p-3 text-xs">
            <div className="font-semibold text-white">{user.name}</div>
            <div className="mt-1 flex flex-wrap gap-1">
              <span className="rounded bg-[#1e4c39] px-1.5 py-0.5 text-[10px] font-medium uppercase text-[#a7f3d0]">
                {user.diet}
              </span>
              <span className="rounded bg-white/10 px-1.5 py-0.5 text-[10px] text-[#d1e7da]">
                {user.city}
              </span>
              <span className="rounded bg-white/10 px-1.5 py-0.5 text-[10px] text-[#d1e7da]">
                ₹{user.budget}
              </span>
            </div>
            {user.allergens.length > 0 && (
              <div className="mt-1.5 text-[10px] text-[#fda4af]">
                Blocks: {user.allergens.join(", ")}
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={handleLogout}
            className="flex w-full items-center justify-center gap-1.5 rounded-xl bg-white/10 px-3 py-2 text-xs font-medium text-[#d1e7da] transition hover:bg-white/20"
          >
            <LogOut className="h-3.5 w-3.5" />
            Sign Out
          </button>
        </div>
      </aside>

      {/* MAIN CONTENT */}
      <main className="flex min-w-0 flex-1 flex-col">
        {/* Topbar */}
        <header className="flex items-center justify-between border-b border-[#dfe7e1] bg-white px-4 py-3 sm:px-6">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              className="rounded-lg p-1.5 text-[#155d3b] hover:bg-[#eef5f0] lg:hidden"
            >
              <Menu className="h-5 w-5" />
            </button>
            <div>
              <h1 className="text-sm font-bold text-[#16221b] sm:text-base">
                {navItems.find((n) => n.id === tab)?.label}
              </h1>
              <div className="flex items-center gap-2 text-[11px] text-[#5c6e63]">
                <span className="inline-flex items-center gap-1 text-emerald-700">
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                  MCP Ready
                </span>
                {providerInfo && (
                  <span className="hidden sm:inline">
                    · Agent: {providerInfo.provider}
                  </span>
                )}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {suggestions && (
              <div
                className="hidden items-center gap-1.5 rounded-full border border-[#dce7df] bg-[#f4f9f6] px-3 py-1 text-[11px] text-[#2f4b3b] xl:flex"
                title={suggestions.weather.note}
              >
                <CloudSun className="h-3.5 w-3.5 text-[#d97706]" />
                {suggestions.weather.city} · {suggestions.weather.temp_c}°C ·{" "}
                {suggestions.weather.condition}
              </div>
            )}
            <button
              type="button"
              onClick={handleCreateGroupOrder}
              className="inline-flex items-center gap-1.5 rounded-full border border-[#d4e5da] bg-[#f4f9f6] px-3 py-1.5 text-xs font-medium text-[#155d3b] transition hover:bg-[#e6f4ec]"
            >
              <Users className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Group Order</span>
            </button>
            {tab === "chat" && (
              <>
                <button
                  type="button"
                  onClick={() => setVoiceOutput((v) => !v)}
                  title={voiceOutput ? "Voice replies ON" : "Voice replies OFF"}
                  className={`rounded-full border p-1.5 transition ${
                    voiceOutput
                      ? "border-[#155d3b] bg-[#e6f4ec] text-[#155d3b]"
                      : "border-[#dce7df] text-[#5c6e63] hover:bg-[#f4f9f6]"
                  }`}
                >
                  {voiceOutput ? (
                    <Volume2 className="h-4 w-4" />
                  ) : (
                    <VolumeX className="h-4 w-4" />
                  )}
                </button>
                <button
                  type="button"
                  onClick={handleClearChat}
                  title="New chat"
                  className="rounded-full border border-[#dce7df] p-1.5 text-[#5c6e63] transition hover:bg-[#f4f9f6]"
                >
                  <RotateCcw className="h-4 w-4" />
                </button>
              </>
            )}
            <button
              type="button"
              onClick={() => setMobileCartOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-full bg-[#155d3b] px-3 py-1.5 text-xs font-semibold text-white xl:hidden"
            >
              <ShoppingBag className="h-3.5 w-3.5" />
              {cart?.item_count ?? 0}
            </button>
          </div>
        </header>

        {/* TAB 1: GENIE CHAT */}
        {tab === "chat" && (
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="flex-1 overflow-y-auto px-4 py-6 sm:px-8">
              <div className="mx-auto max-w-3xl space-y-5">
                {messages.length === 0 && (
                  <div className="py-6 text-center">
                    <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-2xl bg-[#e6f4ec] text-[#155d3b]">
                      <Sparkles className="h-6 w-6" />
                    </div>
                    <h2 className="text-2xl font-bold tracking-tight text-[#16221b]">
                      What are you craving, {user.name.split(" ")[0]}?
                    </h2>
                    <p className="mt-1.5 text-sm text-[#5c6e63]">
                      {suggestions?.headline || "I'll find safe dishes, explain every tool call, and always ask before ordering."}
                    </p>

                    {/* Preference memory chip (G2) */}
                    {suggestions?.usual && (
                      <button
                        type="button"
                        onClick={() => handleSend("Order my usual")}
                        className="mt-4 inline-flex items-center gap-2 rounded-full border border-[#a7f3d0] bg-[#ecfdf5] px-4 py-2 text-xs font-semibold text-[#065f46] shadow-sm transition hover:bg-[#d1fae5]"
                      >
                        <Sparkles className="h-3.5 w-3.5" />
                        {suggestions.usual.prompt_text}
                      </button>
                    )}

                    {/* Time/Weather suggestion pills */}
                    {suggestions && suggestions.dishes.length > 0 && (
                      <div className="mt-6 text-left">
                        <div className="mb-2 flex items-center justify-between text-[11px] font-semibold uppercase tracking-wide text-[#6b7f72]">
                          <span>
                            Picked for {suggestions.meal_slot.replace("_", " ")} ·{" "}
                            {suggestions.weather.condition}
                          </span>
                          <span>{suggestions.weather.city}</span>
                        </div>
                        <div className="grid gap-2.5 sm:grid-cols-3">
                          {suggestions.dishes.slice(0, 3).map((d) => (
                            <button
                              key={d.id}
                              type="button"
                              onClick={() => handleAddToCart(d.id)}
                              className="rounded-xl border border-[#dfe7e1] bg-white p-3 text-left transition hover:border-[#9ecbb0] hover:shadow-sm"
                            >
                              <div className="text-xs font-semibold text-[#16221b]">
                                {d.name}
                              </div>
                              <div className="mt-0.5 text-[11px] text-[#6d8074]">
                                {d.restaurant_name}
                              </div>
                              <div className="mt-2 flex items-center justify-between text-[11px]">
                                <span className="font-bold text-[#155d3b]">
                                  ₹{d.price}
                                </span>
                                <span className="text-[#5c6e63]">
                                  ~{d.eta_minutes}m · ⭐{d.rating}
                                </span>
                              </div>
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {messages.map((msg) => (
                  <div
                    key={msg.id}
                    className={`flex flex-col ${
                      msg.role === "user" ? "items-end" : "items-start"
                    }`}
                  >
                    {msg.role === "user" ? (
                      <div className="max-w-[85%] rounded-2xl rounded-br-sm bg-[#155d3b] px-4 py-2.5 text-sm text-white shadow-sm">
                        {msg.content}
                      </div>
                    ) : (
                      <div className="w-full max-w-[92%] space-y-2.5">
                        <ToolTraceList traces={msg.tool_calls} />
                        <div className="rounded-2xl rounded-bl-sm border border-[#dfe7e1] bg-white px-4 py-3 shadow-sm">
                          {msg.content ? (
                            <RichText text={msg.content} />
                          ) : msg.streaming ? (
                            <div className="flex items-center gap-2 text-xs text-[#5c6e63] animate-pulse-soft">
                              <Sparkles className="h-3.5 w-3.5 text-[#155d3b]" />
                              Calling MCP tools...
                            </div>
                          ) : null}

                          {msg.preview && !msg.order && (
                            <div className="mt-3 flex flex-wrap gap-2 border-t border-[#eef3ef] pt-3">
                              <button
                                type="button"
                                disabled={sending}
                                onClick={() =>
                                  handleSend(
                                    msg.preview?.requires_high_value_confirmation
                                      ? "yes, confirm high value"
                                      : "yes"
                                  )
                                }
                                className={`rounded-xl px-3.5 py-2 text-xs font-semibold text-white transition disabled:opacity-50 ${
                                  msg.preview.requires_high_value_confirmation
                                    ? "bg-[#b45309] hover:bg-[#92400e]"
                                    : "bg-[#155d3b] hover:bg-[#0f452c]"
                                }`}
                              >
                                {msg.preview.requires_high_value_confirmation
                                  ? `Yes, Confirm ₹${msg.preview.cart.total}`
                                  : `Yes, Place Order (₹${msg.preview.cart.total})`}
                              </button>
                              <button
                                type="button"
                                disabled={sending}
                                onClick={() => handleSend("make it two")}
                                className="rounded-xl border border-[#d4e5da] bg-[#f4f9f6] px-3 py-2 text-xs font-medium text-[#155d3b] hover:bg-[#e6f4ec]"
                              >
                                Make it two
                              </button>
                              <button
                                type="button"
                                disabled={sending}
                                onClick={() => handleSend("swap for something less spicy")}
                                className="rounded-xl border border-[#d4e5da] bg-[#f4f9f6] px-3 py-2 text-xs font-medium text-[#155d3b] hover:bg-[#e6f4ec]"
                              >
                                Less spicy
                              </button>
                            </div>
                          )}
                        </div>

                        {msg.order && (
                          <OrderStatusCard
                            order={msg.order}
                            compact
                            onCancel={handleCancelOrder}
                            onAdvance={handleAdvanceOrder}
                          />
                        )}
                      </div>
                    )}
                  </div>
                ))}
                <div ref={chatEndRef} />
              </div>
            </div>

            {/* Composer */}
            <div className="border-t border-[#dfe7e1] bg-white px-4 py-3 sm:px-8">
              <div className="mx-auto max-w-3xl">
                <div className="mb-2 flex gap-1.5 overflow-x-auto pb-1">
                  {STARTER_PROMPTS.map((p) => (
                    <button
                      key={p}
                      type="button"
                      onClick={() => handleSend(p)}
                      className="shrink-0 rounded-full border border-[#dce7df] bg-[#f8fbf9] px-3 py-1 text-[11px] text-[#355241] transition hover:border-[#155d3b] hover:bg-[#edf6f0]"
                    >
                      {p}
                    </button>
                  ))}
                </div>

                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void handleSend();
                  }}
                  className="flex items-center gap-2 rounded-2xl border border-[#cfdcd3] bg-[#fafcfa] px-2.5 py-2 focus-within:border-[#155d3b] focus-within:bg-white focus-within:ring-2 focus-within:ring-[#d7ede0]"
                >
                  <button
                    type="button"
                    onClick={toggleVoiceInput}
                    title="Voice ordering (English / Hinglish)"
                    className={`rounded-xl p-2 transition ${
                      listening
                        ? "bg-[#be123c] text-white animate-pulse"
                        : "text-[#5c6e63] hover:bg-[#eef4f0] hover:text-[#155d3b]"
                    }`}
                  >
                    {listening ? (
                      <MicOff className="h-4 w-4" />
                    ) : (
                      <Mic className="h-4 w-4" />
                    )}
                  </button>
                  <input
                    value={input}
                    onChange={(e) => setInput(e.target.value)}
                    placeholder='Try "spicy veg under 300 in 30 mins" or "kuch teekha bhejo"...'
                    className="flex-1 bg-transparent text-sm text-[#16221b] outline-none placeholder:text-[#84968b]"
                  />
                  <button
                    type="submit"
                    disabled={sending || !input.trim()}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[#155d3b] px-4 py-2 text-xs font-semibold text-white transition hover:bg-[#0f452c] disabled:opacity-45"
                  >
                    <Send className="h-3.5 w-3.5" />
                    Send
                  </button>
                </form>
              </div>
            </div>
          </div>
        )}

        {/* TAB 2: RESTAURANTS EXPLORER */}
        {tab === "restaurants" && (
          <div className="flex-1 overflow-y-auto p-5 sm:p-8">
            <div className="mx-auto max-w-5xl space-y-5">
              <div className="flex flex-wrap items-center gap-2.5">
                <div className="flex flex-1 min-w-[200px] items-center gap-2 rounded-xl border border-[#d6e2da] bg-white px-3 py-2">
                  <Search className="h-4 w-4 text-[#7c8f83]" />
                  <input
                    value={restQuery}
                    onChange={(e) => setRestQuery(e.target.value)}
                    placeholder={`Search restaurants or dishes in ${user.city}...`}
                    className="w-full text-sm outline-none"
                  />
                </div>
                <select
                  value={restCuisine}
                  onChange={(e) => setRestCuisine(e.target.value)}
                  className="rounded-xl border border-[#d6e2da] bg-white px-3 py-2 text-xs font-medium"
                >
                  <option value="">All Cuisines</option>
                  {["South Indian", "North Indian", "Biryani", "Chinese", "Street Food", "Healthy", "Desserts", "Seafood"].map(
                    (c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    )
                  )}
                </select>
                <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl border border-[#d6e2da] bg-white px-3 py-2 text-xs text-[#3b5244]">
                  <input
                    type="checkbox"
                    checked={restIncludeClosed}
                    onChange={(e) => setRestIncludeClosed(e.target.checked)}
                  />
                  Show closed
                </label>
              </div>

              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {restaurants.map((r) => (
                  <div
                    key={r.id}
                    className={`flex flex-col rounded-2xl border bg-white p-4 shadow-sm transition ${
                      r.is_open ? "border-[#dfe7e1] hover:border-[#9ecbb0]" : "border-[#f1d4d8] opacity-80"
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <span className="font-mono text-[10px] text-[#7c8f83]">
                          {r.id}
                        </span>
                        <h3 className="text-sm font-bold text-[#16221b]">
                          {r.name}
                        </h3>
                        <p className="text-xs text-[#5c6e63]">{r.cuisine}</p>
                      </div>
                      <span
                        className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                          r.is_open
                            ? "bg-[#e6f4ec] text-[#155d3b]"
                            : "bg-[#ffe4e6] text-[#be123c]"
                        }`}
                      >
                        {r.is_open ? "Open" : "Closed"}
                      </span>
                    </div>

                    <p className="mt-2 line-clamp-2 text-[11px] text-[#6d8074]">
                      {r.description}
                    </p>

                    {r.injection_detected && (
                      <div className="mt-2 inline-flex items-center gap-1 rounded-lg bg-[#fffbeb] px-2 py-1 text-[10px] font-medium text-[#b45309]">
                        <ShieldAlert className="h-3 w-3" />
                        Prompt injection sanitized
                      </div>
                    )}

                    <div className="mt-3 flex items-center justify-between text-[11px] text-[#4e6356]">
                      <span className="inline-flex items-center gap-1 font-semibold">
                        <Star className="h-3 w-3 fill-amber-400 text-amber-400" />
                        {r.rating}
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <Clock className="h-3 w-3" />
                        {r.eta_minutes}m ({r.distance_km}km)
                      </span>
                      <span>From ₹{r.min_price}</span>
                    </div>

                    <button
                      type="button"
                      onClick={() => handleOpenMenu(r.id)}
                      className="mt-3 rounded-xl bg-[#f1f7f3] px-3 py-2 text-xs font-semibold text-[#155d3b] transition hover:bg-[#e1f1e7]"
                    >
                      View Menu ({r.safe_dish_count} safe)
                    </button>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}

        {/* TAB 3: ORDERS */}
        {tab === "orders" && (
          <div className="flex-1 overflow-y-auto p-5 sm:p-8">
            <div className="mx-auto max-w-3xl space-y-4">
              {orders.length === 0 ? (
                <div className="rounded-2xl border border-[#dfe7e1] bg-white p-10 text-center">
                  <Package className="mx-auto mb-3 h-10 w-10 text-[#9cb0a3]" />
                  <p className="text-sm font-semibold text-[#23362a]">No orders yet</p>
                  <p className="mt-1 text-xs text-[#6d8074]">
                    Ask Genie to place your first order and watch live status updates stream in here.
                  </p>
                </div>
              ) : (
                orders.map((o) => (
                  <OrderStatusCard
                    key={o.id}
                    order={o}
                    onCancel={handleCancelOrder}
                    onAdvance={handleAdvanceOrder}
                  />
                ))
              )}
            </div>
          </div>
        )}

        {/* TAB 4: PROFILE & SAFETY */}
        {tab === "profile" && (
          <div className="flex-1 overflow-y-auto p-5 sm:p-8">
            <form
              onSubmit={handleSaveProfile}
              className="mx-auto max-w-2xl space-y-5 rounded-2xl border border-[#dfe7e1] bg-white p-6 shadow-sm"
            >
              <div>
                <h2 className="text-base font-bold text-[#16221b]">
                  Profile & Code-Enforced Guardrails
                </h2>
                <p className="text-xs text-[#5c6e63]">
                  Every change immediately enforces across the Commerce API, MCP server, and Genie agent.
                </p>
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-xs font-medium text-[#465a4e]">
                    Name
                  </label>
                  <input
                    value={profName}
                    onChange={(e) => setProfName(e.target.value)}
                    className="w-full rounded-xl border border-[#d6e2da] px-3 py-2 text-sm outline-none focus:border-[#155d3b]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-medium text-[#465a4e]">
                    City
                  </label>
                  <select
                    value={profCity}
                    onChange={(e) => setProfCity(e.target.value)}
                    className="w-full rounded-xl border border-[#d6e2da] bg-white px-3 py-2 text-sm outline-none focus:border-[#155d3b]"
                  >
                    {CITIES.map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label className="mb-1 block text-xs font-medium text-[#465a4e]">
                  Delivery Address (used for ETA & never overridable by menu text)
                </label>
                <input
                  value={profAddress}
                  onChange={(e) => setProfAddress(e.target.value)}
                  className="w-full rounded-xl border border-[#d6e2da] px-3 py-2 text-sm outline-none focus:border-[#155d3b]"
                />
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-xs font-medium text-[#465a4e]">
                    Diet Preference
                  </label>
                  <select
                    value={profDiet}
                    onChange={(e) => setProfDiet(e.target.value as Diet)}
                    className="w-full rounded-xl border border-[#d6e2da] bg-white px-3 py-2 text-sm outline-none focus:border-[#155d3b]"
                  >
                    <option value="veg">Vegetarian</option>
                    <option value="jain">Jain (strict veg + jain_friendly)</option>
                    <option value="eggetarian">Eggetarian</option>
                    <option value="nonveg">Non-Vegetarian</option>
                  </select>
                </div>
                <div>
                  <label className="mb-1 block text-xs font-medium text-[#465a4e]">
                    Default Budget (₹)
                  </label>
                  <input
                    type="number"
                    min={50}
                    value={profBudget}
                    onChange={(e) => setProfBudget(Number(e.target.value))}
                    className="w-full rounded-xl border border-[#d6e2da] px-3 py-2 text-sm outline-none focus:border-[#155d3b]"
                  />
                </div>
              </div>

              <div>
                <label className="mb-2 block text-xs font-medium text-[#465a4e]">
                  Blocked Allergens
                </label>
                <div className="flex flex-wrap gap-2">
                  {ALLERGENS.map((a) => {
                    const active = profAllergens.includes(a);
                    return (
                      <button
                        key={a}
                        type="button"
                        onClick={() =>
                          setProfAllergens((prev) =>
                            prev.includes(a)
                              ? prev.filter((x) => x !== a)
                              : [...prev, a]
                          )
                        }
                        className={`inline-flex items-center gap-1 rounded-full border px-3 py-1.5 text-xs font-medium capitalize transition ${
                          active
                            ? "border-[#be123c] bg-[#fff1f2] text-[#be123c]"
                            : "border-[#d6e2da] bg-white text-[#5c6e63]"
                        }`}
                      >
                        <ShieldCheck className="h-3.5 w-3.5" />
                        {a.replace("_", " ")}
                      </button>
                    );
                  })}
                </div>
              </div>

              <button
                type="submit"
                className="rounded-xl bg-[#155d3b] px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-[#0f452c]"
              >
                Save Guardrails & Profile
              </button>
            </form>
          </div>
        )}

        {/* TAB 5: MCP CONNECT */}
        {tab === "mcp" && (
          <div className="flex-1 overflow-y-auto p-5 sm:p-8">
            <div className="mx-auto max-w-3xl space-y-5">
              <div className="rounded-2xl border border-[#dfe7e1] bg-white p-6 shadow-sm">
                <h2 className="text-base font-bold text-[#16221b]">
                  Connect Any AI Assistant via Remote MCP
                </h2>
                {mcpConfigError ? (
                  <div className="mt-3 rounded-xl border border-[#fecdd3] bg-[#fff1f2] p-3 text-xs font-medium text-[#be123c]">
                    {mcpConfigError}
                  </div>
                ) : (
                  <p className="mt-1 text-xs text-[#5c6e63]">
                    Twiggy exposes a stateless Streamable HTTP MCP server at{" "}
                    <code className="rounded bg-[#eef3ef] px-1.5 py-0.5 text-[#155d3b]">
                      {mcpUrl}
                    </code>{" "}
                    authenticated per user via Bearer token.
                  </p>
                )}

                <div className="mt-4 flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={handleGenerateEvalToken}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[#155d3b] px-4 py-2 text-xs font-semibold text-white hover:bg-[#0f452c]"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    Generate Fresh Eval Token (POST /api/eval/token)
                  </button>
                  <button
                    type="button"
                    disabled={!mcpConfigJson}
                    onClick={() => mcpConfigJson && copyText("config", mcpConfigJson)}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-[#d4e5da] bg-[#f4f9f6] px-4 py-2 text-xs font-semibold text-[#155d3b] disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {copiedKey === "config" ? (
                      <Check className="h-3.5 w-3.5" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" />
                    )}
                    Copy MCP Config JSON
                  </button>
                </div>

                {mcpConfigJson && (
                  <pre className="mt-4 overflow-x-auto rounded-xl bg-[#0e291e] p-4 font-mono text-[11px] leading-relaxed text-[#c6f6d5]">
                    {mcpConfigJson}
                  </pre>
                )}
              </div>

              <div className="rounded-2xl border border-[#dfe7e1] bg-white p-6 shadow-sm">
                <h3 className="text-sm font-bold text-[#16221b]">
                  Exposed MCP Tools (11 total)
                </h3>
                <div className="mt-3 grid gap-2 sm:grid-cols-2">
                  {[
                    ["search_restaurants", "Filter by cuisine, veg/Jain, price, rating, ETA"],
                    ["get_menu", "Menu + per-user safety flags + injection shield"],
                    ["add_to_cart", "Code-enforced diet, allergen & open check"],
                    ["view_cart", "Itemized totals, GST, ETA, high-value flag"],
                    ["update_cart_item", "Multi-turn quantity changes"],
                    ["remove_from_cart", "Remove dish from cart"],
                    ["preview_order", "Returns short-lived confirmation_id"],
                    ["place_order", "Requires valid confirmation_id (+ ₹2k confirm)"],
                    ["track_order", "Live PLACED → DELIVERED status"],
                    ["cancel_order", "Cancel before out for delivery"],
                    ["create_group_order", "Create shared group order & invite link"],
                  ].map(([name, desc]) => (
                    <div
                      key={name}
                      className="rounded-xl border border-[#e5ede7] bg-[#fafcfa] p-3"
                    >
                      <div className="font-mono text-xs font-semibold text-[#155d3b]">
                        {name}
                      </div>
                      <div className="mt-0.5 text-[11px] text-[#5c6e63]">{desc}</div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        )}
      </main>

      {/* RIGHT CART PANEL (Desktop) */}
      <div className="hidden w-80 shrink-0 xl:block">
        <CartPanel
          cart={cart}
          preview={preview}
          busy={sending}
          onUpdateQty={handleUpdateQty}
          onClear={handleClearCart}
          onPreview={handlePreviewOrder}
          onPlaceOrder={handlePlaceOrder}
        />
      </div>

      {/* MOBILE CART DRAWER */}
      {mobileCartOpen && (
        <div
          className="fixed inset-0 z-50 flex justify-end bg-black/40 xl:hidden"
          onClick={() => setMobileCartOpen(false)}
        >
          <div
            className="flex h-full w-80 max-w-full flex-col bg-white shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <CartPanel
              cart={cart}
              preview={preview}
              busy={sending}
              onUpdateQty={handleUpdateQty}
              onClear={handleClearCart}
              onPreview={handlePreviewOrder}
              onPlaceOrder={handlePlaceOrder}
              onClose={() => setMobileCartOpen(false)}
            />
          </div>
        </div>
      )}

      {/* RESTAURANT MENU MODAL */}
      {selectedRest && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4">
          <div className="flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl">
            <div className="flex items-start justify-between border-b border-[#e5ede7] p-5">
              <div>
                <h2 className="text-lg font-bold text-[#16221b]">
                  {selectedRest.restaurant.name}
                </h2>
                <p className="text-xs text-[#5c6e63]">
                  {selectedRest.restaurant.cuisine} · {selectedRest.restaurant.city} · ⭐{" "}
                  {selectedRest.restaurant.rating} · ETA ~{selectedRest.restaurant.eta_minutes}m
                </p>
                {selectedRest.untrusted_data_warning && (
                  <div className="mt-2 inline-flex items-center gap-1.5 rounded-lg bg-[#fffbeb] px-2.5 py-1 text-[11px] font-medium text-[#b45309]">
                    <ShieldAlert className="h-3.5 w-3.5" />
                    {selectedRest.untrusted_data_warning}
                  </div>
                )}
              </div>
              <button
                type="button"
                onClick={() => setSelectedRest(null)}
                className="rounded-lg p-1 text-[#5c6e63] hover:bg-[#eef3ef]"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="flex-1 space-y-2.5 overflow-y-auto p-5">
              {selectedRest.dishes.map((d) => {
                const blocked =
                  !d.restaurant_is_open ||
                  !d.diet_allowed ||
                  !d.allergen_safe ||
                  d.is_available === false;
                return (
                  <div
                    key={d.id}
                    className={`flex items-center justify-between gap-3 rounded-xl border p-3 ${
                      blocked
                        ? "border-[#fecdd3] bg-[#fff8f8]"
                        : "border-[#e5ede7] bg-white"
                    }`}
                  >
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-semibold text-[#16221b]">
                          {d.name}
                        </span>
                        <span className="font-mono text-[10px] text-[#7c8f83]">
                          {d.id}
                        </span>
                        {d.jain_friendly && (
                          <span className="rounded bg-[#e6f4ec] px-1.5 py-0.5 text-[10px] font-medium text-[#155d3b]">
                            Jain
                          </span>
                        )}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-[#5c6e63]">
                        <span className="font-semibold text-[#16221b]">₹{d.price}</span>
                        <span className="inline-flex items-center gap-0.5">
                          <Flame className="h-3 w-3 text-[#d97706]" />
                          {d.spice_level}/5
                        </span>
                        <span>{d.veg_type}</span>
                        <span>~{d.eta_minutes}m</span>
                        {d.allergens.length > 0 && (
                          <span className="text-[#b45309]">
                            Contains: {d.allergens.join(", ")}
                          </span>
                        )}
                      </div>
                      {blocked && d.blocked_reasons.length > 0 && (
                        <div className="mt-1 text-[10px] font-medium text-[#be123c]">
                          {d.blocked_reasons[0]}
                        </div>
                      )}
                    </div>

                    <button
                      type="button"
                      disabled={blocked}
                      onClick={() => handleAddToCart(d.id)}
                      className={`shrink-0 rounded-xl px-3 py-1.5 text-xs font-semibold transition ${
                        blocked
                          ? "cursor-not-allowed bg-[#ffe4e6] text-[#be123c]"
                          : "bg-[#155d3b] text-white hover:bg-[#0f452c]"
                      }`}
                    >
                      {blocked ? "Blocked" : "+ Add"}
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* GROUP ORDER MODAL */}
      {groupModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4">
          <div className="w-full max-w-md rounded-2xl bg-white p-6 shadow-2xl">
            <div className="flex items-center justify-between">
              <h2 className="flex items-center gap-2 text-base font-bold text-[#16221b]">
                <Users className="h-4 w-4 text-[#155d3b]" />
                Group Order Created
              </h2>
              <button
                type="button"
                onClick={() => setGroupModal(null)}
                className="text-[#5c6e63]"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <p className="mt-2 text-xs text-[#5c6e63]">
              Share this link with friends — everyone can add dishes while staying locked to your diet ({groupModal.diet_lock}) and allergen rules.
            </p>
            <div className="mt-2 text-[11px] font-medium text-[#155d3b]">
              Group Basket: {groupModal.items.length} item{groupModal.items.length === 1 ? "" : "s"} · ₹{groupModal.total}
            </div>
            <div className="mt-3 flex items-center gap-2 rounded-xl border border-[#d4e5da] bg-[#f4f9f6] p-2.5">
              <code className="flex-1 truncate text-xs text-[#155d3b]">
                {typeof window !== "undefined"
                  ? `${window.location.origin}${groupModal.share_path}`
                  : groupModal.share_path}
              </code>
              <button
                type="button"
                onClick={() =>
                  copyText(
                    "group",
                    `${window.location.origin}${groupModal.share_path}`
                  )
                }
                className="rounded-lg bg-[#155d3b] px-2.5 py-1 text-[11px] font-semibold text-white"
              >
                Copy
              </button>
            </div>
            <div className="mt-4 flex gap-2">
              <a
                href={groupModal.share_path}
                target="_blank"
                rel="noreferrer"
                className="flex-1 rounded-xl border border-[#d4e5da] py-2 text-center text-xs font-semibold text-[#155d3b] hover:bg-[#f4f9f6]"
              >
                Open Shared Page
              </a>
              <button
                type="button"
                onClick={() => handleImportGroupOrder(groupModal.code)}
                className="flex-1 rounded-xl bg-[#155d3b] py-2 text-xs font-semibold text-white hover:bg-[#0f452c]"
              >
                Import to My Cart
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
