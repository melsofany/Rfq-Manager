import { orderCategoryTree } from "@/lib/category-tree";
import { TradeCategoryPicker } from "./TradeCategoryPicker";
import { SupplierNotesCard, SupplierPurchasesCard } from "../../components/SupplierNotesCard";
import { useLanguage } from "@/contexts/LanguageContext";
import { validateEgyptianPhone } from "@/lib/phone";
import { useState, useMemo } from "react";
import { useParams, Link, useLocation } from "wouter";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  useGetSupplier,
  useGetSupplierScore,
  useUpdateSupplier,
  getGetSupplierQueryKey,
  getGetSupplierScoreQueryKey,
  getListSuppliersQueryKey,
  useListCategories,
  getListCategoriesQueryKey,
} from "@workspace/api-client-react";
import { Layout } from "@/components/Layout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { BankCombobox, BankLogoByName } from "@/components/BankCombobox";
import {
  ArrowLeft,
  Mail,
  Phone,
  MapPin,
  Pencil,
  Trash2,
  X,
  Check,
  CheckCircle,
  AlertCircle,
  FileText,
  ShoppingCart,
  ChevronRight,
  Landmark,
  Copy,
  ShieldCheck,
  Search,
  MessageCircle,
} from "lucide-react";
import { useAuth } from "@/contexts/AuthContext";
import { PAGE_CLASS } from "@/components/PageShell";

// The supplier API returns the item-category links the supplier can SUPPLY
// (not part of the generated Supplier type — the endpoints are outside the
// OpenAPI spec, same pattern as receipts/deliveries/accounts).
type SupplierWithItemCategories = {
  itemCategories?: Array<{
    id: number;
    name: string;
    /** Evidence for WHY the supplier has this item category. */
    quoted?: boolean;
    ordered?: boolean;
    manual?: boolean;
  }>;
};

// ── Helpers ──────────────────────────────────────────────────────────────────

const STANDING_STYLE: Record<string, string> = {
  preferred: "text-green-700 bg-green-50 border-green-200 dark:bg-green-950/30 dark:text-green-400",
  watch: "text-amber-700 bg-amber-50 border-amber-200 dark:bg-amber-950/30 dark:text-amber-400",
  restricted: "text-red-700 bg-red-50 border-red-200 dark:bg-red-950/30 dark:text-red-400",
  not_rated: "text-muted-foreground bg-muted border-border",
};

function ScoreBar({ label, value }: { label: string; value: number }) {
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between">
        <span className="text-xs text-muted-foreground">{label}</span>
        <span className="text-xs font-medium text-foreground">{value}</span>
      </div>
      <div className="h-1.5 bg-muted rounded-full overflow-hidden">
        <div
          className={`h-full rounded-full ${value >= 70 ? "bg-green-500" : value >= 50 ? "bg-amber-500" : "bg-red-500"}`}
          style={{ width: `${value}%` }}
        />
      </div>
    </div>
  );
}

function parseCategories(cat: string | null | undefined): string[] {
  if (!cat) return [];
  return cat
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

const RFQ_STATUS_STYLES: Record<string, string> = {
  DRAFT: "bg-muted text-muted-foreground",
  SENT: "bg-blue-50 text-blue-700",
  QUOTED: "bg-purple-50 text-purple-700",
  SUCCESS: "bg-green-50 text-green-700",
  FAILED: "bg-red-50 text-red-600",
};

const PO_STATUS_STYLES: Record<string, string> = {
  draft: "bg-muted text-muted-foreground",
  sent: "bg-blue-50 text-blue-700",
  confirmed: "bg-green-50 text-green-700",
};

const PO_PROGRESS_TONES: Record<string, string> = {
  fulfilled: "bg-emerald-50 text-emerald-700",
  partial: "bg-amber-50 text-amber-700",
  received: "bg-cyan-50 text-cyan-700",
  issued: "bg-blue-50 text-blue-700",
  default: "",
};

function fmtDate(iso: string | null | undefined) {
  if (!iso) return "—";
  return new Date(iso).toLocaleDateString("ar-EG", {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

// حقل للقراءة فقط مع زر نسخ — الأرقام البنكية والضريبية تُنسخ عادةً للاستخدام
function CopyField({ label, value, ltr }: { label: string; value: string; ltr?: boolean }) {
  const { t } = useLanguage();
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard غير متاح */
    }
  };
  return (
    <div className="flex items-start justify-between gap-2 group">
      <div className="min-w-0">
        <p className="text-muted-foreground text-xs">{label}</p>
        <p className="text-foreground text-sm font-medium break-all" dir={ltr ? "ltr" : "rtl"}>
          {value}
        </p>
      </div>
      <button
        type="button"
        onClick={copy}
        className="text-muted-foreground hover:text-primary opacity-0 group-hover:opacity-100 transition-opacity shrink-0 mt-0.5"
        title={t("supReg.copy")}
      >
        {copied ? <Check size={13} className="text-green-600" /> : <Copy size={13} />}
      </button>
    </div>
  );
}

// ── Types ─────────────────────────────────────────────────────────────────────

interface SupplierRfq {
  id: number;
  internalRfqNo: string;
  customerRfqNo: string;
  status: string;
  sentAt: string | null;
  hasOffer: boolean;
  createdAt: string;
}

interface SupplierPo {
  id: number;
  internalPoNo: string;
  sheetPoNo: string;
  status: string;
  progressStatus?: string;
  progressStatusLabel?: string;
  progressTone?: "fulfilled" | "partial" | "received" | "issued" | "default";
  itemCount: number;
  receipt: { total: number; received: number; rejected: number } | null;
  createdAt: string;
}

// ── Registration card ────────────────────────────────────────────────────────
// The operator side of the self-registration flow: shows whether the supplier
// can be paid, and (re)sends the one-time link. The link is what unblocks a PO
// that the dispatch gate withheld.

interface RegistrationRequestRow {
  id: number;
  status: string;
  createdAt: string;
  expiresAt: string;
  completedAt: string | null;
  attempts: number;
}

const REG_STATUS_STYLES: Record<string, string> = {
  pending: "bg-amber-50 text-amber-700",
  completed: "bg-green-50 text-green-700",
  expired: "bg-muted text-muted-foreground",
  cancelled: "bg-red-50 text-red-600",
};

const REG_STATUS_LABEL_KEYS: Record<string, string> = {
  pending: "supReg.st.pending",
  completed: "supReg.st.completed",
  expired: "supReg.st.expired",
  cancelled: "supReg.st.cancelled",
};

function RegistrationCard({
  supplier,
  supplierId,
}: {
  supplier: {
    registrationComplete?: boolean;
    registrationVerifiedAt?: string | null;
    registrationMissingFields?: string[];
  };
  supplierId: number;
}) {
  const { t } = useLanguage();
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const queryClient = useQueryClient();

  const { data: history } = useQuery<RegistrationRequestRow[]>({
    queryKey: ["registration-requests", supplierId],
    queryFn: async () => {
      const res = await fetch(`/api/suppliers/${supplierId}/registration-requests`, {
        credentials: "include",
      });
      if (!res.ok) return [];
      return res.json();
    },
  });

  const send = async () => {
    setSending(true);
    setError(null);
    setResult(null);
    try {
      const res = await fetch(`/api/suppliers/${supplierId}/registration-request`, {
        method: "POST",
        credentials: "include",
      });
      const body = await res.json();
      if (!res.ok) {
        setError(body?.error ?? t("supReg.sendFail"));
        return;
      }
      const channels: string[] = [];
      if (body.whatsappSent) channels.push(t("supReg.ch.whatsapp"));
      if (body.emailSent) channels.push(t("supReg.ch.email"));
      setResult(
        channels.length > 0
          ? t("supReg.sentVia", { channels: channels.join(t("supReg.ch.join")) })
          : t("supReg.notSent", {
              reason: body.whatsappError ?? body.emailError ?? t("supReg.noContact"),
            }),
      );
      queryClient.invalidateQueries({ queryKey: ["registration-requests", supplierId] });
    } catch {
      setError(t("supReg.connError"));
    } finally {
      setSending(false);
    }
  };

  const complete = supplier.registrationComplete ?? false;
  const missing = supplier.registrationMissingFields ?? [];

  return (
    <div className="bg-card border border-border rounded-lg p-5 space-y-4">
      <div className="flex items-center justify-between">
        <h2 className="font-semibold text-sm text-foreground flex items-center gap-2">
          <ShieldCheck size={15} className="text-muted-foreground" />
          {t("supReg.title")}
        </h2>
        <span
          className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-medium ${
            complete ? "bg-green-50 text-green-700" : "bg-red-50 text-red-600"
          }`}
        >
          {complete ? t("supReg.complete") : t("supReg.incomplete")}
        </span>
      </div>

      {!complete && (
        <>
          <p className="text-xs text-muted-foreground">
            {t("supReg.missingFields")}{" "}
            <span className="text-red-600">{missing.join("، ") || "—"}</span>
          </p>
          <p className="text-xs text-muted-foreground">{t("supReg.explain")}</p>
          <Button size="sm" onClick={() => void send()} disabled={sending}>
            {sending ? t("supReg.sending") : t("supReg.send")}
          </Button>
        </>
      )}

      {supplier.registrationVerifiedAt && (
        <p className="text-xs text-green-700 bg-green-50 border border-green-200 rounded p-2">
          {t("supReg.verified", { date: fmtDate(supplier.registrationVerifiedAt) })}
        </p>
      )}

      {result && (
        <p className="text-xs text-emerald-700 bg-emerald-50 border border-emerald-200 rounded p-2">
          {result}
        </p>
      )}
      {error && (
        <p className="text-xs text-red-700 bg-red-50 border border-red-200 rounded p-2">{error}</p>
      )}

      {history && history.length > 0 && (
        <div className="pt-3 border-t border-border space-y-2">
          <p className="text-xs text-muted-foreground font-semibold">{t("supReg.linksLog")}</p>
          {history.slice(0, 5).map((r) => (
            <div key={r.id} className="flex items-center justify-between text-xs">
              <span className="text-muted-foreground">{fmtDate(r.createdAt)}</span>
              <span className="flex items-center gap-2">
                {r.attempts > 0 && (
                  <span className="text-red-600">
                    {t("supReg.mismatchAttempts", { n: r.attempts })}
                  </span>
                )}
                <span
                  className={`inline-flex items-center px-2 py-0.5 rounded font-medium ${
                    REG_STATUS_STYLES[r.status] ?? "bg-muted text-muted-foreground"
                  }`}
                >
                  {REG_STATUS_LABEL_KEYS[r.status] ? t(REG_STATUS_LABEL_KEYS[r.status]) : r.status}
                </span>
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ── WhatsApp history ─────────────────────────────────────────────────────────
interface SupplierWhatsAppStats {
  messages: number;
  sent: number;
  replies: number;
  answeredSends: number;
  replyRate: number | null;
  avgReplySeconds: number | null;
  lastSentAt: string | null;
  lastReplyAt: string | null;
  rfqCount: number;
}

/** «3 ساعات» — a reply time in the unit a person would say it in. */
function formatReplyTime(
  seconds: number | null,
  t: (k: string, p?: Record<string, unknown>) => string,
) {
  if (seconds == null) return "—";
  if (seconds < 3600) return t("supD.wa.minutes", { n: Math.max(1, Math.round(seconds / 60)) });
  if (seconds < 86400) return t("supD.wa.hours", { n: Math.round(seconds / 3600) });
  return t("supD.wa.days", { n: Math.round(seconds / 86400) });
}

/**
 * What this supplier's WhatsApp conversation actually did: what we sent, what
 * came back, and how long the answer took. The RFQ list above says a request was
 * sent; this says whether the supplier engaged with it.
 */
function WhatsAppCard({ supplierId }: { supplierId: number }) {
  const { t } = useLanguage();
  const { data, isLoading } = useQuery<SupplierWhatsAppStats>({
    queryKey: ["supplier-whatsapp-stats", supplierId],
    queryFn: async () => {
      const res = await fetch(`/api/whatsapp/suppliers/${supplierId}/stats`, {
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to fetch WhatsApp stats");
      return res.json() as Promise<SupplierWhatsAppStats>;
    },
    enabled: !!supplierId,
    staleTime: 30_000,
  });

  return (
    <div className="bg-card border border-border rounded-lg overflow-hidden">
      <div className="flex items-center justify-between px-5 py-3 border-b border-border bg-muted/20">
        <div className="flex items-center gap-2">
          <MessageCircle size={15} className="text-muted-foreground" />
          <h2 className="font-semibold text-sm text-foreground">{t("supD.wa.heading")}</h2>
        </div>
        <Link href="/whatsapp">
          <a className="text-xs text-muted-foreground hover:text-primary flex items-center gap-0.5">
            {t("supD.wa.open")} <ChevronRight size={13} />
          </a>
        </Link>
      </div>
      {isLoading ? (
        <div className="p-6 text-center text-muted-foreground text-sm">{t("supD.loading")}</div>
      ) : !data || data.messages === 0 ? (
        <div className="p-6 text-center text-muted-foreground text-sm">{t("supD.wa.none")}</div>
      ) : (
        <div className="p-5 grid grid-cols-2 sm:grid-cols-4 gap-4 text-center">
          <div>
            <p className="text-lg font-bold text-foreground">{data.sent}</p>
            <p className="text-[11px] text-muted-foreground">{t("supD.wa.sent")}</p>
          </div>
          <div>
            <p className="text-lg font-bold text-foreground">{data.replies}</p>
            <p className="text-[11px] text-muted-foreground">{t("supD.wa.replies")}</p>
          </div>
          <div>
            <p className="text-lg font-bold text-foreground">
              {formatReplyTime(data.avgReplySeconds, t)}
            </p>
            <p className="text-[11px] text-muted-foreground">{t("supD.wa.avgReply")}</p>
          </div>
          <div>
            <p className="text-lg font-bold text-foreground">{data.rfqCount}</p>
            <p className="text-[11px] text-muted-foreground">{t("supD.wa.rfqs")}</p>
          </div>
        </div>
      )}
    </div>
  );
}

// ── Main Component ────────────────────────────────────────────────────────────

export default function SupplierDetailPage() {
  const { t } = useLanguage();
  const { id } = useParams<{ id: string }>();
  const supplierId = parseInt(id, 10);
  const [, navigate] = useLocation();
  const queryClient = useQueryClient();
  const { employee } = useAuth();

  const canDelete = employee?.role === "admin" || employee?.role === "manager";

  const [editing, setEditing] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [form, setForm] = useState<Record<string, string | boolean>>({});
  const [selectedCats, setSelectedCats] = useState<Set<string>>(new Set());
  // «المورد ده بيورّد إيه» — item categories the supplier can SUPPLY, distinct
  // from its trade categories. Optional and independent.
  const [selectedItemCats, setSelectedItemCats] = useState<Set<number>>(new Set());
  const { data: itemCategories = [] } = useQuery<
    Array<{ id: number; name: string; parentId?: number | null }>
  >({
    queryKey: ["item-categories-for-supplier"],
    queryFn: async () => {
      const res = await fetch("/api/item-categories", { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch item categories");
      return res.json();
    },
    staleTime: 60_000,
  });
  // The picker renders the hierarchy (a parent, then its children indented), so
  // «كهرباء ← كابلات» reads as one tree rather than a flat wall of chips.
  const orderedItemCats = useMemo(() => orderCategoryTree(itemCategories), [itemCategories]);
  const [itemCatSearch, setItemCatSearch] = useState("");
  const [serverError, setServerError] = useState<string | null>(null);
  const [phoneError, setPhoneError] = useState<string | null>(null);
  const [phone2Error, setPhone2Error] = useState<string | null>(null);

  const { data: categories = [] } = useListCategories({
    query: { queryKey: getListCategoriesQueryKey() },
  });

  const { data: supplier, isLoading } = useGetSupplier(supplierId, {
    query: { queryKey: getGetSupplierQueryKey(supplierId), enabled: !!supplierId },
  });
  const { data: score } = useGetSupplierScore(supplierId, {
    query: { queryKey: getGetSupplierScoreQueryKey(supplierId), enabled: !!supplierId },
  });

  // ── Supplier RFQs ──────────────────────────────────────────────────────────
  const { data: supplierRfqs = [], isLoading: rfqsLoading } = useQuery<SupplierRfq[]>({
    queryKey: ["supplier-rfqs", supplierId],
    queryFn: async () => {
      const res = await fetch(`/api/suppliers/${supplierId}/rfqs`);
      if (!res.ok) throw new Error("Failed to fetch supplier RFQs");
      return res.json() as Promise<SupplierRfq[]>;
    },
    enabled: !!supplierId,
    staleTime: 30_000,
  });

  // ── Supplier POs ───────────────────────────────────────────────────────────
  const { data: supplierPos = [], isLoading: posLoading } = useQuery<SupplierPo[]>({
    queryKey: ["supplier-pos", supplierId],
    queryFn: async () => {
      const res = await fetch(`/api/suppliers/${supplierId}/pos`);
      if (!res.ok) throw new Error("Failed to fetch supplier POs");
      return res.json() as Promise<SupplierPo[]>;
    },
    enabled: !!supplierId,
    staleTime: 30_000,
  });

  // ── Categories merge ───────────────────────────────────────────────────────
  const mergedCategories = useMemo(() => {
    const base = [...categories];
    const existingNames = new Set(base.map((c) => c.name));
    for (const catName of parseCategories(supplier?.category)) {
      if (!existingNames.has(catName)) {
        base.push({ id: -(existingNames.size + 1), name: catName });
        existingNames.add(catName);
      }
    }
    return base.sort((a, b) => a.name.localeCompare(b.name));
  }, [categories, supplier?.category]);

  const updateMutation = useUpdateSupplier({
    mutation: {
      onSuccess: (saved) => {
        queryClient.invalidateQueries({ queryKey: getGetSupplierQueryKey(supplierId) });
        queryClient.invalidateQueries({ queryKey: getListSuppliersQueryKey() });
        // The response carries the categories the SERVER now holds, read back
        // from the link table (the source of truth). A save that answered but
        // did not land must not close the form on the old value: the operator
        // would believe the move happened.
        const landed = ((saved as { categories?: string[] } | undefined)?.categories ?? [])
          .slice()
          .sort()
          .join(",");
        const wanted = Array.from(selectedCats).sort().join(",");
        if (wanted !== landed) {
          setServerError(t("supD.categoryNotSaved"));
          return;
        }
        setEditing(false);
        setServerError(null);
      },
      onError: (err: unknown) => {
        // ApiError carries the parsed body on `err.data` — see getApiErrorMessage.
        const msg = (err as { data?: { error?: string } })?.data?.error;
        setServerError(msg ?? t("supD.saveError"));
      },
    },
  });

  const startEdit = () => {
    if (!supplier) return;
    setForm({
      name: supplier.name,
      contactPerson: supplier.contactPerson ?? "",
      email: supplier.email ?? "",
      phone: supplier.phone ?? "",
      phone2: supplier.phone2 ?? "",
      address: supplier.address ?? "",
      isActive: supplier.isActive ?? false,
      invoiceHasVat: supplier.invoiceHasVat ?? true,
      commercialRegister: supplier.commercialRegister ?? "",
      taxRegistration: supplier.taxRegistration ?? "",
      bankName: supplier.bankName ?? "",
      bankAccountHolder: supplier.bankAccountHolder ?? "",
      bankAccountNumber: supplier.bankAccountNumber ?? "",
      iban: supplier.iban ?? "",
      swiftCode: supplier.swiftCode ?? "",
      bankBranch: supplier.bankBranch ?? "",
    });
    setPhoneError(null);
    setPhone2Error(null);
    setSelectedCats(new Set(parseCategories(supplier.category)));
    setSelectedItemCats(
      new Set(((supplier as SupplierWithItemCategories).itemCategories ?? []).map((c) => c.id)),
    );
    setServerError(null);
    setEditing(true);
  };

  const saveEdit = () => {
    if (selectedCats.size === 0) {
      setServerError(t("supD.needCategory"));
      return;
    }
    // Same rule as the Add Supplier form — the edit form must not accept a
    // number the create form refuses.
    const phoneCheck = validateEgyptianPhone(form.phone, "رقم واتساب");
    if (!phoneCheck.ok) {
      setPhoneError(phoneCheck.error);
      return;
    }
    const phone2Check = validateEgyptianPhone(form.phone2, "رقم الهاتف الإضافي");
    if (!phone2Check.ok) {
      setPhone2Error(phone2Check.error);
      return;
    }
    setPhoneError(null);
    setPhone2Error(null);
    setServerError(null);
    const category = Array.from(selectedCats).join(",");
    updateMutation.mutate({
      id: supplierId,
      data: {
        ...form,
        phone: phoneCheck.value,
        phone2: phone2Check.value,
        category,
        // Only when the record actually carried the list. Sending an empty
        // array would CLEAR every supplier↔item-category link as a side effect
        // of editing a phone number.
        ...(Array.isArray((supplier as SupplierWithItemCategories | undefined)?.itemCategories)
          ? { itemCategoryIds: Array.from(selectedItemCats) }
          : {}),
      } as Parameters<typeof updateMutation.mutate>[0]["data"],
    });
  };

  const toggleItemCat = (id: number) => {
    setSelectedItemCats((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleCat = (name: string) => {
    setSelectedCats((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const handleDelete = async () => {
    setDeleting(true);
    try {
      const response = await fetch(`/api/suppliers/${supplierId}`, { method: "DELETE" });
      if (!response.ok) {
        let msg = `فشل الحذف (${response.status})`;
        try {
          const body = await response.json();
          if (body?.error) msg = body.error;
        } catch {
          /* ignore */
        }
        setServerError(msg);
        setConfirmDelete(false);
        return;
      }
      queryClient.invalidateQueries({ queryKey: getListSuppliersQueryKey() });
      navigate("/suppliers");
    } catch {
      setServerError(t("supD.connError"));
      setConfirmDelete(false);
    } finally {
      setDeleting(false);
    }
  };

  const upd = (field: string, value: string | boolean) =>
    setForm((prev) => ({ ...prev, [field]: value }));

  if (isLoading) {
    return (
      <Layout>
        <div className="p-4 sm:p-6 text-muted-foreground text-sm">Loading...</div>
      </Layout>
    );
  }
  if (!supplier) {
    return (
      <Layout>
        <div className="p-4 sm:p-6 text-muted-foreground text-sm">Supplier not found.</div>
      </Layout>
    );
  }

  const supplierCategories = parseCategories(supplier.category);

  return (
    <Layout>
      <div className={PAGE_CLASS}>
        {/* Header */}
        <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
          <div className="flex items-center gap-3">
            <Link href="/suppliers">
              <a className="text-muted-foreground hover:text-foreground">
                <ArrowLeft size={18} />
              </a>
            </Link>
            <div>
              <h1 className="text-xl font-bold text-foreground">{supplier.name}</h1>
              <p className="text-muted-foreground text-xs font-mono">{supplier.supplierId}</p>
            </div>
          </div>
          {!editing && (
            <div className="flex items-center gap-2">
              <Button variant="outline" size="sm" className="gap-1.5" onClick={startEdit}>
                <Pencil size={13} /> Edit
              </Button>
              {canDelete && (
                <Button
                  variant="outline"
                  size="sm"
                  className="gap-1.5 text-destructive hover:bg-destructive/10 border-destructive/30"
                  onClick={() => {
                    setConfirmDelete(true);
                    setServerError(null);
                  }}
                >
                  <Trash2 size={13} /> Delete
                </Button>
              )}
            </div>
          )}
          {editing && (
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                className="gap-1.5"
                onClick={() => {
                  setEditing(false);
                  setServerError(null);
                }}
              >
                <X size={13} /> Cancel
              </Button>
              <Button
                size="sm"
                className="gap-1.5"
                onClick={saveEdit}
                disabled={updateMutation.isPending}
              >
                <Check size={13} /> {updateMutation.isPending ? "Saving..." : "Save"}
              </Button>
            </div>
          )}
        </div>

        {/* Delete confirmation */}
        {confirmDelete && canDelete && (
          <div className="bg-destructive/10 border border-destructive/30 rounded-lg p-4 flex items-center justify-between gap-4">
            <p className="text-sm text-destructive font-medium">
              {t("supD.deleteConfirm")} <strong>{supplier.name}</strong>
              {t("supD.deleteWarn")}
            </p>
            <div className="flex gap-2 shrink-0">
              <Button variant="outline" size="sm" onClick={() => setConfirmDelete(false)}>
                Cancel
              </Button>
              <Button size="sm" variant="destructive" disabled={deleting} onClick={handleDelete}>
                {deleting ? t("supD.deleting") : t("supD.yesDelete")}
              </Button>
            </div>
          </div>
        )}

        {/* Delete error */}
        {!editing && serverError && (
          <div className="flex items-center gap-2 text-sm text-destructive bg-destructive/10 border border-destructive/20 rounded-lg px-4 py-3">
            <AlertCircle size={14} />
            <span>{serverError}</span>
          </div>
        )}

        {/* Info + Scorecard */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
          {/* Info / Edit Form */}
          <div className="bg-card border border-border rounded-lg p-5 space-y-4">
            <h2 className="font-semibold text-sm text-foreground">{t("supD.contactInfo")}</h2>

            {editing ? (
              <div className="space-y-3">
                <div className="space-y-1">
                  <Label>{t("supF.companyName")} *</Label>
                  <Input
                    value={String(form.name ?? "")}
                    onChange={(e) => upd("name", e.target.value)}
                    required
                  />
                </div>
                <div className="space-y-1">
                  <Label>{t("supF.contactPerson")}</Label>
                  <Input
                    value={String(form.contactPerson ?? "")}
                    onChange={(e) => upd("contactPerson", e.target.value)}
                  />
                </div>
                <div className="space-y-1">
                  <Label>{t("supF.email")}</Label>
                  <Input
                    type="email"
                    value={String(form.email ?? "")}
                    onChange={(e) => upd("email", e.target.value)}
                  />
                </div>
                <div className="space-y-1">
                  <Label>{t("supF.phone")}</Label>
                  <Input
                    value={String(form.phone ?? "")}
                    onChange={(e) => {
                      upd("phone", e.target.value);
                      setPhoneError(null);
                    }}
                    placeholder={t("supF.phonePlaceholder")}
                    dir="ltr"
                    inputMode="tel"
                    aria-invalid={phoneError ? true : undefined}
                    className={phoneError ? "border-destructive" : undefined}
                  />
                  {phoneError && <p className="text-xs text-destructive">{phoneError}</p>}
                </div>
                <div className="space-y-1">
                  <Label>{t("supF.phone2")}</Label>
                  <Input
                    value={String(form.phone2 ?? "")}
                    onChange={(e) => {
                      upd("phone2", e.target.value);
                      setPhone2Error(null);
                    }}
                    placeholder={t("supF.phonePlaceholder")}
                    dir="ltr"
                    inputMode="tel"
                    aria-invalid={phone2Error ? true : undefined}
                    className={phone2Error ? "border-destructive" : undefined}
                  />
                  {phone2Error && <p className="text-xs text-destructive">{phone2Error}</p>}
                </div>
                <div className="space-y-1">
                  <Label>{t("supF.address")}</Label>
                  <Input
                    value={String(form.address ?? "")}
                    onChange={(e) => upd("address", e.target.value)}
                  />
                </div>
                <div className="space-y-1">
                  <Label>{t("supNew.commercialRegister")}</Label>
                  <Input
                    value={String(form.commercialRegister ?? "")}
                    onChange={(e) => upd("commercialRegister", e.target.value)}
                    dir="rtl"
                  />
                </div>
                <div className="space-y-1">
                  <Label>{t("supNew.taxRegistration")}</Label>
                  <Input
                    value={String(form.taxRegistration ?? "")}
                    onChange={(e) => upd("taxRegistration", e.target.value)}
                    dir="rtl"
                  />
                </div>
                <div className="space-y-1">
                  <Label>{t("supNew.bankName")}</Label>
                  <BankCombobox
                    value={String(form.bankName ?? "")}
                    onChange={(v) => upd("bankName", v)}
                  />
                </div>
                <div className="space-y-1">
                  <Label>{t("supNew.bankAccountHolder")}</Label>
                  <Input
                    value={String(form.bankAccountHolder ?? "")}
                    onChange={(e) => upd("bankAccountHolder", e.target.value)}
                    placeholder={t("supNew.holderHint")}
                    dir="rtl"
                  />
                </div>
                <div className="space-y-1">
                  <Label>{t("supNew.bankAccountNumber")}</Label>
                  <Input
                    value={String(form.bankAccountNumber ?? "")}
                    onChange={(e) => upd("bankAccountNumber", e.target.value)}
                    dir="ltr"
                  />
                </div>
                <div className="space-y-1">
                  <Label>{t("supNew.iban")}</Label>
                  <Input
                    value={String(form.iban ?? "")}
                    onChange={(e) => upd("iban", e.target.value)}
                    dir="ltr"
                  />
                </div>
                <div className="space-y-1">
                  <Label>{t("supNew.swift")}</Label>
                  <Input
                    value={String(form.swiftCode ?? "")}
                    onChange={(e) => upd("swiftCode", e.target.value.toUpperCase())}
                    dir="ltr"
                  />
                </div>
                <div className="space-y-1">
                  <Label>{t("supNew.bankBranch")}</Label>
                  <Input
                    value={String(form.bankBranch ?? "")}
                    onChange={(e) => upd("bankBranch", e.target.value)}
                    dir="rtl"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label>
                    {t("supF.categories")} *{" "}
                    <span className="text-muted-foreground font-normal text-xs">
                      {t("supNew.multiHint")}
                    </span>
                  </Label>
                  <TradeCategoryPicker
                    options={mergedCategories}
                    selected={Array.from(selectedCats)}
                    onToggle={toggleCat}
                  />
                  {serverError && (
                    <div className="mt-1 flex items-start gap-2 rounded border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                      <AlertCircle size={12} className="mt-0.5 shrink-0" />
                      <span>{serverError}</span>
                    </div>
                  )}
                </div>
                {/* «المورد ده بيورّد إيه» — item categories the supplier can SUPPLY.
                    Distinct from the trade categories above; optional. */}
                <div className="space-y-1.5">
                  <Label>
                    {t("supD.itemCatsHeading")}{" "}
                    <span className="text-muted-foreground font-normal text-xs">
                      {t("supD.itemCatsHint")}
                    </span>
                  </Label>
                  <p className="text-[11px] text-muted-foreground">{t("supD.itemCatsBody")}</p>
                  {itemCategories.length === 0 ? (
                    <div className="rounded border border-border p-3 text-xs text-muted-foreground">
                      {t("supD.noItemCats")}
                    </div>
                  ) : (
                    <div className="rounded border border-border">
                      <div className="relative border-b border-border">
                        <Search
                          size={13}
                          className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground"
                        />
                        <input
                          value={itemCatSearch}
                          onChange={(e) => setItemCatSearch(e.target.value)}
                          placeholder={t("supReg.searchItemCats")}
                          className="h-8 w-full bg-transparent pr-7 pl-2 text-xs text-foreground outline-none"
                        />
                      </div>
                      <div className="flex max-h-52 flex-wrap gap-1.5 overflow-y-auto p-2">
                        {orderedItemCats
                          .filter((c) =>
                            itemCatSearch.trim()
                              ? c.name.toLowerCase().includes(itemCatSearch.trim().toLowerCase())
                              : true,
                          )
                          .map((c) => {
                            const active = selectedItemCats.has(c.id);
                            return (
                              <button
                                key={c.id}
                                type="button"
                                onClick={() => toggleItemCat(c.id)}
                                title={
                                  c.depth > 0 ? t("supD.subcatTitle", { name: c.name }) : c.name
                                }
                                className={`rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ${
                                  active
                                    ? "border-emerald-600 bg-emerald-600 text-white"
                                    : "border-border bg-muted text-muted-foreground hover:border-emerald-500/50"
                                }`}
                              >
                                {c.depth > 0 ? "↳ " : ""}
                                {c.name}
                              </button>
                            );
                          })}
                      </div>
                      {selectedItemCats.size > 0 && (
                        <div className="border-t border-border px-2 py-1.5 text-[11px] text-muted-foreground">
                          {t("supD.selectedCount", { n: selectedItemCats.size })}
                        </div>
                      )}
                    </div>
                  )}
                </div>
                <div className="flex flex-col gap-3">
                  <div className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      id="isActive"
                      checked={Boolean(form.isActive)}
                      onChange={(e) => upd("isActive", e.target.checked)}
                      className="w-4 h-4 accent-primary"
                    />
                    <Label htmlFor="isActive">Active supplier</Label>
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      id="invoiceHasVat"
                      checked={Boolean(form.invoiceHasVat)}
                      onChange={(e) => upd("invoiceHasVat", e.target.checked)}
                      className="w-4 h-4 accent-primary"
                    />
                    <Label htmlFor="invoiceHasVat">
                      {t("supD.vatReg")}
                      <span className="block text-xs text-muted-foreground font-normal">
                        {t("supD.vatRegHint")}
                      </span>
                    </Label>
                  </div>
                </div>
                {serverError && (
                  <div className="flex items-center gap-2 text-xs text-destructive bg-destructive/10 border border-destructive/20 rounded px-3 py-2">
                    <AlertCircle size={12} />
                    <span>{serverError}</span>
                  </div>
                )}
              </div>
            ) : (
              <div className="space-y-3 text-sm">
                {supplier.contactPerson && (
                  <div>
                    <p className="text-muted-foreground text-xs">Contact Person</p>
                    <p className="text-foreground font-medium">{supplier.contactPerson}</p>
                  </div>
                )}
                {supplier.email && (
                  <div className="flex items-center gap-2 text-muted-foreground">
                    <Mail size={13} />
                    <a href={`mailto:${supplier.email}`} className="hover:text-primary text-xs">
                      {supplier.email}
                    </a>
                  </div>
                )}
                {supplier.phone && (
                  <div className="flex items-center gap-2 text-muted-foreground">
                    <Phone size={13} />
                    <span className="text-xs">{supplier.phone}</span>
                    {supplier.whatsappVerified === "verified" ? (
                      <span className="text-[10px] rounded bg-emerald-100 text-emerald-700 px-1.5 py-0.5">
                        {t("supF.waVerified")}
                      </span>
                    ) : (
                      <span className="text-[10px] rounded bg-amber-100 text-amber-800 px-1.5 py-0.5">
                        {t("supF.waUnconfirmed")}
                      </span>
                    )}
                  </div>
                )}
                {supplier.phone2 && (
                  <div className="flex items-center gap-2 text-muted-foreground">
                    <Phone size={13} />
                    <span className="text-xs">{supplier.phone2}</span>
                  </div>
                )}
                {supplier.address && (
                  <div className="flex items-center gap-2 text-muted-foreground">
                    <MapPin size={13} />
                    <span className="text-xs">{supplier.address}</span>
                  </div>
                )}
                <div>
                  <p className="text-muted-foreground text-xs mb-1">
                    {t("supF.categories")} ({supplierCategories.length})
                  </p>
                  <div className="flex flex-wrap gap-1">
                    {supplierCategories.length > 0 ? (
                      supplierCategories.map((cat) => (
                        <span
                          key={cat}
                          className="inline-flex items-center px-2 py-0.5 rounded-full text-xs bg-muted text-muted-foreground capitalize"
                        >
                          {cat}
                        </span>
                      ))
                    ) : (
                      <span className="text-xs text-muted-foreground">—</span>
                    )}
                  </div>
                </div>
                {((supplier as SupplierWithItemCategories).itemCategories?.length ?? 0) > 0 && (
                  <div>
                    <p className="text-muted-foreground text-xs mb-1">
                      {t("supD.itemCatsHeading")}
                    </p>
                    <div className="flex flex-wrap gap-1">
                      {((supplier as SupplierWithItemCategories).itemCategories ?? []).map((c) => {
                        // The badge names the evidence, so the column is not a
                        // mystery: quoted / purchase order / manual.
                        const badge = c.ordered
                          ? { label: t("sup.evidence.ordered"), cls: "bg-emerald-600 text-white" }
                          : c.quoted
                            ? { label: t("sup.evidence.quoted"), cls: "bg-sky-100 text-sky-800" }
                            : c.manual
                              ? {
                                  label: t("sup.evidence.manual"),
                                  cls: "bg-slate-200 text-slate-700",
                                }
                              : null;
                        return (
                          <span
                            key={c.id}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs bg-emerald-50 text-emerald-700"
                          >
                            {c.name}
                            {badge && (
                              <span
                                className={`rounded-full px-1.5 py-px text-[9px] font-semibold leading-none ${badge.cls}`}
                              >
                                {badge.label}
                              </span>
                            )}
                          </span>
                        );
                      })}
                    </div>
                    <p className="mt-1 text-[11px] text-muted-foreground">{t("supD.learnNote")}</p>
                  </div>
                )}
                <div>
                  <p className="text-muted-foreground text-xs">Status</p>
                  <span
                    className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-medium mt-0.5 ${
                      supplier.isActive
                        ? "bg-green-50 text-green-700"
                        : "bg-muted text-muted-foreground"
                    }`}
                  >
                    {supplier.isActive ? "Active" : "Inactive"}
                  </span>
                  {supplier.invoiceHasVat === false && (
                    <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium bg-amber-50 text-amber-700 mt-0.5">
                      {t("supD.unregistered")}
                    </span>
                  )}
                </div>

                {/* بيانات السجل التجاري والتسجيل الضريبي */}
                {(supplier.commercialRegister || supplier.taxRegistration) && (
                  <div className="pt-3 border-t border-border space-y-2">
                    <p className="text-muted-foreground text-xs font-semibold flex items-center gap-1.5">
                      <FileText size={12} /> {t("supD.registryHeading")}
                    </p>
                    {supplier.commercialRegister && (
                      <CopyField
                        label={t("supNew.commercialRegister")}
                        value={supplier.commercialRegister}
                      />
                    )}
                    {supplier.taxRegistration && (
                      <CopyField
                        label={t("supNew.taxRegistration")}
                        value={supplier.taxRegistration}
                      />
                    )}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* بيانات الدفع / الحساب البنكي */}
          <div className="bg-card border border-border rounded-lg p-5 space-y-4">
            <h2 className="font-semibold text-sm text-foreground flex items-center gap-2">
              <Landmark size={15} className="text-muted-foreground" />
              {t("supD.bankHeading")}
            </h2>
            {supplier.bankName ||
            supplier.bankAccountHolder ||
            supplier.bankAccountNumber ||
            supplier.iban ||
            supplier.swiftCode ||
            supplier.bankBranch ? (
              <div className="space-y-3">
                {supplier.bankName && (
                  <div>
                    <p className="text-muted-foreground text-xs">{t("supD.bankName")}</p>
                    <div className="flex items-center gap-2 mt-0.5">
                      <BankLogoByName name={supplier.bankName} />
                      <span className="text-foreground text-sm font-medium">
                        {supplier.bankName}
                      </span>
                    </div>
                  </div>
                )}
                {supplier.bankAccountHolder && (
                  <div>
                    <p className="text-muted-foreground text-xs">{t("supD.bankHolder")}</p>
                    <p className="text-foreground text-sm font-medium">
                      {supplier.bankAccountHolder}
                    </p>
                  </div>
                )}
                {supplier.bankAccountNumber && (
                  <CopyField
                    label={t("supNew.bankAccountNumber")}
                    value={supplier.bankAccountNumber}
                    ltr
                  />
                )}
                {supplier.iban && <CopyField label={t("supNew.iban")} value={supplier.iban} ltr />}
                {supplier.swiftCode && (
                  <CopyField label={t("supNew.swift")} value={supplier.swiftCode} ltr />
                )}
                {supplier.bankBranch && (
                  <div>
                    <p className="text-muted-foreground text-xs">{t("supD.bankBranch")}</p>
                    <p className="text-foreground text-sm font-medium">{supplier.bankBranch}</p>
                  </div>
                )}
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">{t("supD.noBank")}</p>
            )}
          </div>

          {/* استكمال بيانات المورد — the self-registration link */}
          <RegistrationCard supplier={supplier} supplierId={supplierId} />

          {/* Scorecard */}
          <div className="bg-card border border-border rounded-lg p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="font-semibold text-sm text-foreground">Supplier Scorecard</h2>
              {score && score.totalScore !== null && score.totalScore !== undefined && (
                <div className="flex items-center gap-3">
                  <span
                    className={`text-xs font-medium px-2 py-0.5 rounded border ${
                      STANDING_STYLE[score.standing ?? "not_rated"]
                    }`}
                  >
                    {t(`supD.standing.${score.standing ?? "not_rated"}`)}
                  </span>
                  <div className="text-2xl font-bold text-foreground">{score.totalScore}</div>
                </div>
              )}
            </div>
            {score && (
              <p className="text-xs text-muted-foreground">
                {t("supD.offersEvaluated")}: {score.sampleSize ?? 0}
              </p>
            )}
            {score ? (
              <div className="space-y-3">
                {[
                  { label: "Response Rate", value: score.commitmentScore },
                  { label: "Response Speed", value: score.responseSpeedScore },
                  { label: "Price Competitiveness", value: score.priceScore },
                  { label: "Win Rate", value: score.winScore },
                  { label: "Receipt Quality", value: score.receiptQualityScore },
                  { label: "Delivery Time", value: score.deliveryScore },
                  { label: "On Time In Full (OTIF)", value: score.otifScore },
                  { label: "Price Stability", value: score.escalationScore },
                ].map((m) =>
                  m.value !== null && m.value !== undefined ? (
                    <ScoreBar key={m.label} label={m.label} value={m.value ?? 0} />
                  ) : null,
                )}
                <div className="pt-2 border-t border-border grid grid-cols-2 gap-3 text-xs">
                  <div>
                    <p className="text-muted-foreground">RFQs Received</p>
                    <p className="font-medium text-foreground">{score.totalRfqsReceived ?? 0}</p>
                  </div>
                  <div>
                    <p className="text-muted-foreground">Offered Items</p>
                    <p className="font-medium text-foreground">{score.totalItemsOffered ?? 0}</p>
                  </div>
                  <div>
                    <p className="text-muted-foreground">Response Rate</p>
                    <p className="font-medium text-foreground">
                      {score.responseRate !== null && score.responseRate !== undefined
                        ? `${score.responseRate}%`
                        : "—"}
                    </p>
                  </div>
                  <div>
                    <p className="text-muted-foreground">OTIF Lines</p>
                    <p className="font-medium text-foreground">
                      {score.otifHits ?? 0} / {score.otifLines ?? 0}
                    </p>
                  </div>
                  <div>
                    <p className="text-muted-foreground">Win Rate</p>
                    <p className="font-medium text-foreground">
                      {score.wins ?? 0}/{score.totalItemsOffered ?? 0} items
                    </p>
                  </div>
                  <div>
                    <p className="text-muted-foreground">Accepted / Rejected</p>
                    <p className="font-medium text-foreground">
                      {typeof score.acceptedQty === "number" ||
                      typeof score.rejectedQty === "number"
                        ? `${score.acceptedQty ?? 0} / ${score.rejectedQty ?? 0}`
                        : "—"}
                    </p>
                  </div>
                  <div>
                    <p className="text-muted-foreground">Avg. delivery</p>
                    <p className="font-medium text-foreground">
                      {score.avgDeliveryDays !== null && score.avgDeliveryDays !== undefined
                        ? `${score.avgDeliveryDays} days`
                        : "—"}
                    </p>
                  </div>
                </div>
              </div>
            ) : (
              <div className="text-muted-foreground text-xs">{t("supD.noScore")}</div>
            )}
          </div>
        </div>

        <WhatsAppCard supplierId={supplierId} />

        <SupplierPurchasesCard supplierId={supplierId} />
        <SupplierNotesCard supplierId={supplierId} />

        {/* ── طلبات التسعير ──────────────────────────────────────────────────── */}
        <div className="bg-card border border-border rounded-lg overflow-hidden">
          <div className="flex items-center justify-between px-5 py-3 border-b border-border bg-muted/20">
            <div className="flex items-center gap-2">
              <FileText size={15} className="text-muted-foreground" />
              <h2 className="font-semibold text-sm text-foreground">{t("supD.rfqHeading")}</h2>
              {supplierRfqs.length > 0 && (
                <span className="bg-primary/10 text-primary text-xs font-medium px-1.5 py-0.5 rounded">
                  {supplierRfqs.length}
                </span>
              )}
            </div>
            <Link href="/rfq">
              <a className="text-xs text-muted-foreground hover:text-primary flex items-center gap-0.5">
                {t("supD.allRequests")} <ChevronRight size={13} />
              </a>
            </Link>
          </div>

          {rfqsLoading ? (
            <div className="p-6 text-center text-muted-foreground text-sm">{t("supD.loading")}</div>
          ) : supplierRfqs.length === 0 ? (
            <div className="p-8 text-center text-muted-foreground text-sm">{t("supD.noRfqs")}</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border text-right">
                    <th className="px-4 py-2.5 text-muted-foreground text-xs font-medium text-right">
                      {t("supD.col.requestNo")}
                    </th>
                    <th className="px-4 py-2.5 text-muted-foreground text-xs font-medium text-right">
                      {t("supD.col.customerNo")}
                    </th>
                    <th className="px-4 py-2.5 text-muted-foreground text-xs font-medium text-center">
                      {t("supD.col.status")}
                    </th>
                    <th className="px-4 py-2.5 text-muted-foreground text-xs font-medium text-center">
                      {t("supD.col.receipt")}
                    </th>
                    <th className="px-4 py-2.5 text-muted-foreground text-xs font-medium text-center">
                      {t("supD.col.quoted")}
                    </th>
                    <th className="px-4 py-2.5 text-muted-foreground text-xs font-medium text-right">
                      {t("supD.col.sentAt")}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {supplierRfqs.map((rfq) => (
                    <tr
                      key={rfq.id}
                      className="border-b border-border last:border-0 hover:bg-muted/20 cursor-pointer"
                      onClick={() => navigate(`/rfq/${rfq.id}`)}
                    >
                      <td className="px-4 py-3">
                        <span className="font-mono text-xs font-medium text-foreground">
                          {rfq.internalRfqNo}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-muted-foreground text-xs">
                        {rfq.customerRfqNo}
                      </td>
                      <td className="px-4 py-3 text-center">
                        <span
                          className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-medium ${RFQ_STATUS_STYLES[rfq.status] ?? "bg-muted text-muted-foreground"}`}
                        >
                          {rfq.status}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-center">
                        {rfq.hasOffer ? (
                          <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium bg-green-50 text-green-700">
                            ✓ {t("supD.yes")}
                          </span>
                        ) : (
                          <span className="text-xs text-muted-foreground">—</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-muted-foreground text-xs">
                        {fmtDate(rfq.sentAt ?? rfq.createdAt)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* ── أوامر الشراء ───────────────────────────────────────────────────── */}
        <div className="bg-card border border-border rounded-lg overflow-hidden">
          <div className="flex items-center justify-between px-5 py-3 border-b border-border bg-muted/20">
            <div className="flex items-center gap-2">
              <ShoppingCart size={15} className="text-muted-foreground" />
              <h2 className="font-semibold text-sm text-foreground">{t("supD.poHeading")}</h2>
              {supplierPos.length > 0 && (
                <span className="bg-primary/10 text-primary text-xs font-medium px-1.5 py-0.5 rounded">
                  {supplierPos.length}
                </span>
              )}
            </div>
            <Link href="/purchase-orders">
              <a className="text-xs text-muted-foreground hover:text-primary flex items-center gap-0.5">
                {t("supD.allOrders")} <ChevronRight size={13} />
              </a>
            </Link>
          </div>

          {posLoading ? (
            <div className="p-6 text-center text-muted-foreground text-sm">{t("supD.loading")}</div>
          ) : supplierPos.length === 0 ? (
            <div className="p-8 text-center text-muted-foreground text-sm">{t("supD.noPos")}</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border">
                    <th className="px-4 py-2.5 text-muted-foreground text-xs font-medium text-right">
                      {t("supD.col.poNo")}
                    </th>
                    <th className="px-4 py-2.5 text-muted-foreground text-xs font-medium text-right">
                      {t("supD.col.customerPo")}
                    </th>
                    <th className="px-4 py-2.5 text-muted-foreground text-xs font-medium text-center">
                      {t("supD.col.status")}
                    </th>
                    <th className="px-4 py-2.5 text-muted-foreground text-xs font-medium text-center">
                      {t("supD.col.receipt")}
                    </th>
                    <th className="px-4 py-2.5 text-muted-foreground text-xs font-medium text-center">
                      {t("supD.col.itemCount")}
                    </th>
                    <th className="px-4 py-2.5 text-muted-foreground text-xs font-medium text-right">
                      {t("supD.col.createdAt")}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {supplierPos.map((po) => (
                    <tr
                      key={po.id}
                      className="border-b border-border last:border-0 hover:bg-muted/20 cursor-pointer"
                      onClick={() => navigate(`/purchase-orders/${po.id}`)}
                    >
                      <td className="px-4 py-3">
                        <span className="font-mono text-xs font-medium text-foreground">
                          {po.internalPoNo}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-muted-foreground text-xs">{po.sheetPoNo}</td>
                      <td className="px-4 py-3 text-center">
                        <span
                          className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-medium ${(PO_PROGRESS_TONES[po.progressTone ?? "default"] || PO_STATUS_STYLES[po.progressStatus ?? po.status]) ?? "bg-muted text-muted-foreground"}`}
                        >
                          {po.progressStatusLabel ?? po.status}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-center text-xs font-medium">
                        {po.receipt == null ? (
                          <span className="text-muted-foreground">—</span>
                        ) : (
                          <span
                            className={`inline-flex items-center gap-1 ${po.receipt.rejected > 0 ? "text-amber-700" : po.receipt.total > 0 && po.receipt.received === po.receipt.total ? "text-emerald-700" : "text-foreground"}`}
                            title={`${t("supD.receivedTitle", { r: po.receipt.received, t: po.receipt.total })}${po.receipt.rejected > 0 ? t("supD.rejectedSuffix", { n: po.receipt.rejected }) : ""}`}
                          >
                            {po.receipt.total > 0 && po.receipt.received === po.receipt.total ? (
                              <CheckCircle className="h-3.5 w-3.5" />
                            ) : null}
                            {po.receipt.received}/{po.receipt.total}
                            {po.receipt.rejected > 0 ? (
                              <span className="text-amber-600">+{po.receipt.rejected}</span>
                            ) : null}
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-center text-xs text-foreground font-medium">
                        {po.itemCount}
                      </td>
                      <td className="px-4 py-3 text-muted-foreground text-xs">
                        {fmtDate(po.createdAt)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </Layout>
  );
}
