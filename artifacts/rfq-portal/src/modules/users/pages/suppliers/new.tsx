import { useEffect, useRef, useState } from "react";
import { Link, useLocation } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import {
  useCreateSupplier,
  getListSuppliersQueryKey,
  useListCategories,
  getListCategoriesQueryKey,
} from "@workspace/api-client-react";
import { Layout } from "@/components/Layout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { BankCombobox } from "@/components/BankCombobox";
import { ArrowLeft, AlertCircle, Landmark, FileText } from "lucide-react";
import { useLanguage } from "@/contexts/LanguageContext";
import { cleanPhoneInput, validateEgyptianPhone } from "@/lib/phone";
import { TradeCategoryPicker } from "./TradeCategoryPicker";
import { PAGE_CLASS } from "@/components/PageShell";

export default function NewSupplierPage() {
  const { t } = useLanguage();
  const [, navigate] = useLocation();
  const queryClient = useQueryClient();

  const { data: categories = [] } = useListCategories({
    query: { queryKey: getListCategoriesQueryKey() },
  });

  const [form, setForm] = useState({
    supplierId: "",
    name: "",
    contactPerson: "",
    email: "",
    phone: "",
    phone2: "",
    address: "",
    commercialRegister: "",
    taxRegistration: "",
    bankName: "",
    bankAccountHolder: "",
    bankAccountNumber: "",
    iban: "",
    swiftCode: "",
    bankBranch: "",
  });
  const [invoiceHasVat, setInvoiceHasVat] = useState(true);
  const [selectedCats, setSelectedCats] = useState<Set<string>>(new Set());
  const [serverError, setServerError] = useState<string | null>(null);
  // Beside the field, not at the top of the form: the message names the number's
  // defect (length, prefix, stray characters) so the operator can fix it there.
  const [phoneError, setPhoneError] = useState<string | null>(null);
  const [phone2Error, setPhone2Error] = useState<string | null>(null);
  // The number is verified as soon as it is complete — before the save, not on
  // it. The save stays locked until the provider answers.
  const [waState, setWaState] = useState<
    "idle" | "checking" | "verified" | "unconfirmed" | "not_on_whatsapp" | "error"
  >("idle");
  // One send per distinct number in this form session: a number already checked
  // answers from here instead of sending a second welcome.
  const checkedNumbers = useRef(new Map<string, "verified" | "unconfirmed" | "not_on_whatsapp">());

  const createMutation = useCreateSupplier({
    mutation: {
      onSuccess: (supplier) => {
        queryClient.invalidateQueries({ queryKey: getListSuppliersQueryKey() });
        navigate(`/suppliers/${supplier.id}`);
      },
      onError: (err: unknown) => {
        // The generated client throws ApiError, whose parsed body is `err.data`;
        // `err.response` is the raw Response, so the Axios-shaped read that used to
        // be here always came back empty and every refusal rendered as the generic
        // English fallback. The server's own Arabic reason — the number is not on
        // WhatsApp, the category is a parent, the email is taken — never reached the
        // operator.
        const data = (err as { data?: { error?: string; field?: string; whatsapp?: string } })
          ?.data;
        const msg = data?.error;
        // The create re-reads the number's welcome row, so it can refuse a number
        // the form had just accepted: say so beside the field, not only in the banner.
        if (data?.whatsapp === "not_on_whatsapp") setWaState("not_on_whatsapp");
        // A number the provider says is not on WhatsApp belongs beside the field.
        if (data?.field === "phone" || data?.field === "phone2") {
          if (data.field === "phone") {
            setPhoneError(msg ?? t("supNew.saveError"));
            setWaState("not_on_whatsapp");
          } else {
            setPhone2Error(msg ?? t("supNew.saveError"));
          }
          return;
        }
        setServerError(msg ?? t("supNew.saveError"));
      },
    },
  });

  const update = (field: string, value: string) => setForm((prev) => ({ ...prev, [field]: value }));

  useEffect(() => {
    const raw = form.phone;
    if (!raw.trim()) {
      setWaState("idle");
      return;
    }
    const check = validateEgyptianPhone(raw, "رقم واتساب");
    if (!check.ok) {
      // Incomplete or malformed: no send, no verdict.
      setWaState("idle");
      return;
    }
    const number = check.value;
    const known = checkedNumbers.current.get(number);
    if (known) {
      setWaState(known);
      return;
    }
    setWaState("checking");
    // Debounced: typing must not fire mid-number, and a re-render must not fire
    // a second send for the same number.
    const timer = setTimeout(async () => {
      if (checkedNumbers.current.has(number)) return;
      try {
        const res = await fetch("/api/suppliers/whatsapp-check", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ phone: number, name: form.name }),
        });
        const data = (await res.json()) as {
          status?: "verified" | "unconfirmed" | "not_on_whatsapp";
        };
        if (!res.ok || !data.status) {
          setWaState("error");
          return;
        }
        checkedNumbers.current.set(number, data.status);
        setWaState(data.status);
      } catch {
        setWaState("error");
      }
    }, 700);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form.phone]);

  const toggleCat = (name: string) => {
    setSelectedCats((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setServerError(null);
    if (selectedCats.size === 0) {
      setServerError(t("supNew.needCategory"));
      return;
    }
    // «رقم واتساب» / «رقم هاتف إضافي» — the same rule the server applies, run
    // here first so the answer is immediate. The labels are Arabic on purpose:
    // the message is read by the operator, not by the interface language.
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
    if (waState !== "verified" && waState !== "unconfirmed") {
      setPhoneError(
        waState === "not_on_whatsapp"
          ? "الرقم مش مسجل على واتساب — صحّحه الأول."
          : "لسه بنتحقق من الرقم على واتساب…",
      );
      return;
    }
    setPhoneError(null);
    setPhone2Error(null);
    const category = Array.from(selectedCats).join(",");
    createMutation.mutate({
      data: {
        ...form,
        phone: phoneCheck.value,
        phone2: phone2Check.value,
        category,
        invoiceHasVat,
      } as Parameters<typeof createMutation.mutate>[0]["data"],
    });
  };

  return (
    <Layout>
      <div className={PAGE_CLASS}>
        <div className="flex items-center gap-3">
          <Link href="/suppliers">
            <a className="text-muted-foreground hover:text-foreground">
              <ArrowLeft size={18} />
            </a>
          </Link>
          <div>
            <h1 className="text-xl font-bold text-foreground">{t("supNew.title")}</h1>
            <p className="text-muted-foreground text-sm">{t("supNew.subtitle")}</p>
          </div>
        </div>

        <form
          onSubmit={handleSubmit}
          className="bg-card border border-border rounded-lg p-6 space-y-5"
        >
          <div className="space-y-1.5 col-span-2">
            <Label>{t("supNew.vatQuestion")}</Label>
            <div className="flex gap-4 pt-1">
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="radio"
                  name="invoiceHasVat"
                  checked={invoiceHasVat === true}
                  onChange={() => setInvoiceHasVat(true)}
                  className="accent-primary"
                />
                {t("supNew.vatYes")}
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="radio"
                  name="invoiceHasVat"
                  checked={invoiceHasVat === false}
                  onChange={() => setInvoiceHasVat(false)}
                  className="accent-primary"
                />
                {t("supNew.vatNo")}
              </label>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <Label>{t("supF.supplierId")}</Label>
              <Input
                value={form.supplierId}
                onChange={(e) => update("supplierId", e.target.value)}
                placeholder="SUP-001"
              />
            </div>
            <div className="space-y-1.5">
              <Label>{t("supF.companyName")} *</Label>
              <Input
                value={form.name}
                onChange={(e) => update("name", e.target.value)}
                placeholder="Al-Noor Electric Co."
                required
              />
            </div>
            <div className="space-y-1.5">
              <Label>{t("supF.contactPerson")}</Label>
              <Input
                value={form.contactPerson}
                onChange={(e) => update("contactPerson", e.target.value)}
                placeholder="John Smith"
              />
            </div>
            <div className="space-y-1.5">
              <Label>{t("supF.email")}</Label>
              <Input
                value={form.email}
                onChange={(e) => update("email", e.target.value)}
                type="email"
                placeholder="contact@supplier.com"
              />
            </div>
            <div className="space-y-1.5">
              <Label>{t("supF.phone")}</Label>
              <Input
                value={form.phone}
                onChange={(e) => {
                  // The space disappears as he types, not later: the field holds
                  // what will actually be sent.
                  update("phone", cleanPhoneInput(e.target.value));
                  setPhoneError(null);
                }}
                placeholder={t("supF.phonePlaceholder")}
                dir="ltr"
                inputMode="tel"
                aria-invalid={phoneError ? true : undefined}
                className={phoneError ? "border-destructive" : undefined}
              />
              {waState === "checking" && (
                <p className="text-xs text-muted-foreground">جاري التحقق من الرقم على واتساب…</p>
              )}
              {waState === "verified" && (
                <p className="text-xs text-emerald-700">الرقم مسجل على واتساب ✓</p>
              )}
              {waState === "not_on_whatsapp" && (
                <p className="text-xs text-destructive">
                  الرقم مش مسجل على واتساب — اتأكد من الرقم أو اكتب رقم تاني.
                </p>
              )}
              {(waState === "unconfirmed" || waState === "error") && (
                <p className="text-xs text-amber-700">
                  تعذر التحقق من الرقم — هنسجّله بحالة «لسه ما اتأكدش» ونعيد المحاولة بعدين.
                </p>
              )}
              {phoneError && <p className="text-xs text-destructive">{phoneError}</p>}
            </div>
            <div className="space-y-1.5">
              <Label>{t("supF.phone2")}</Label>
              <Input
                value={form.phone2}
                onChange={(e) => {
                  update("phone2", e.target.value);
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
            <div className="space-y-1.5 col-span-2">
              <Label>{t("supF.address")}</Label>
              <Input
                value={form.address}
                onChange={(e) => update("address", e.target.value)}
                placeholder={t("supF.addressPlaceholder")}
              />
            </div>
          </div>

          {/* بيانات السجل التجاري والتسجيل الضريبي */}
          <div className="space-y-3 border-t border-border pt-4">
            <h3 className="text-sm font-semibold text-foreground flex items-center gap-2">
              <FileText size={15} className="text-muted-foreground" />
              {t("supNew.registryHeading")}
            </h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <Label>{t("supNew.commercialRegister")}</Label>
                <Input
                  value={form.commercialRegister}
                  onChange={(e) => update("commercialRegister", e.target.value)}
                  placeholder={t("supNew.regPlaceholder")}
                  dir="rtl"
                />
              </div>
              <div className="space-y-1.5">
                <Label>{t("supNew.taxRegistration")}</Label>
                <Input
                  value={form.taxRegistration}
                  onChange={(e) => update("taxRegistration", e.target.value)}
                  placeholder={t("supNew.taxPlaceholder")}
                  dir="rtl"
                />
              </div>
            </div>
          </div>

          {/* بيانات الحساب البنكي / الدفع */}
          <div className="space-y-3 border-t border-border pt-4">
            <h3 className="text-sm font-semibold text-foreground flex items-center gap-2">
              <Landmark size={15} className="text-muted-foreground" />
              {t("supNew.bankHeading")}
            </h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1.5 sm:col-span-2">
                <Label>{t("supNew.bankName")}</Label>
                <BankCombobox value={form.bankName} onChange={(v) => update("bankName", v)} />
              </div>
              <div className="space-y-1.5 sm:col-span-2">
                <Label>{t("supNew.bankAccountHolder")}</Label>
                <Input
                  value={form.bankAccountHolder}
                  onChange={(e) => update("bankAccountHolder", e.target.value)}
                  placeholder={t("supNew.holderHint")}
                  dir="rtl"
                />
              </div>
              <div className="space-y-1.5">
                <Label>{t("supNew.bankAccountNumber")}</Label>
                <Input
                  value={form.bankAccountNumber}
                  onChange={(e) => update("bankAccountNumber", e.target.value)}
                  placeholder="1234567890"
                  dir="ltr"
                />
              </div>
              <div className="space-y-1.5">
                <Label>{t("supNew.iban")}</Label>
                <Input
                  value={form.iban}
                  onChange={(e) => update("iban", e.target.value)}
                  placeholder="EG380019000500000000263180002"
                  dir="ltr"
                />
              </div>
              <div className="space-y-1.5">
                <Label>{t("supNew.swift")}</Label>
                <Input
                  value={form.swiftCode}
                  onChange={(e) => update("swiftCode", e.target.value.toUpperCase())}
                  placeholder="NBEGEGCX"
                  dir="ltr"
                />
              </div>
              <div className="space-y-1.5">
                <Label>{t("supNew.bankBranch")}</Label>
                <Input
                  value={form.bankBranch}
                  onChange={(e) => update("bankBranch", e.target.value)}
                  placeholder={t("supNew.branchPlaceholder")}
                  dir="rtl"
                />
              </div>
            </div>
          </div>

          {/* Trade categories — the same tree the Categories screen shows.
              It used to be a flat cloud of ~50 pills, every branch stamped
              «Group», with no structure and no search. */}
          <div className="space-y-2">
            <Label>
              {t("supF.categories")} *{" "}
              <span className="text-muted-foreground font-normal text-xs">
                {t("supNew.multiHint")}
              </span>
            </Label>
            {categories.length === 0 ? (
              <p className="text-xs text-muted-foreground">{t("supF.noCategories")}</p>
            ) : (
              <TradeCategoryPicker
                options={categories}
                selected={Array.from(selectedCats)}
                onToggle={toggleCat}
              />
            )}
          </div>

          {serverError && (
            <div className="flex items-center gap-2 text-sm text-destructive bg-destructive/10 border border-destructive/20 rounded px-3 py-2">
              <AlertCircle size={14} />
              <span>{serverError}</span>
            </div>
          )}

          <div className="flex gap-3 justify-end pt-2">
            <Link href="/suppliers">
              <a className="inline-flex items-center px-4 py-2 text-sm rounded border border-border text-muted-foreground hover:text-foreground">
                {t("supF.cancel")}
              </a>
            </Link>
            <Button
              type="submit"
              disabled={
                createMutation.isPending ||
                !form.name ||
                (waState !== "verified" && waState !== "unconfirmed")
              }
            >
              {createMutation.isPending ? t("supNew.saving") : t("supNew.title")}
            </Button>
          </div>
        </form>
      </div>
    </Layout>
  );
}
