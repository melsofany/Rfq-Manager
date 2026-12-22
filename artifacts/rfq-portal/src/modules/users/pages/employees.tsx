import { useState, useEffect, useCallback, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Tags } from "lucide-react";
import {
  useListEmployees,
  useCreateEmployee,
  useUpdateEmployee,
  getListEmployeesQueryKey,
} from "@workspace/api-client-react";
import { Layout } from "@/components/Layout";
import RepresentativesPanel from "./representatives-panel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useAuth } from "@/contexts/AuthContext";
import { useLanguage } from "@/contexts/LanguageContext";
import { canOwnCategories, hasPermission } from "@/lib/permissions";
import { EmployeeKpiPanel } from "@/modules/reports/components/EmployeeKpiPanel";
import PermissionsEditor, { type PermissionsValue } from "./permissions-editor";
import {
  Plus,
  X,
  UserCog,
  Pencil,
  Trash2,
  ToggleLeft,
  ToggleRight,
  AlertTriangle,
  ChevronDown,
  ChevronLeft,
} from "lucide-react";

const ROLES = ["admin", "manager", "purchasing", "data_entry"];

type EmpForm = {
  /** Appointed HR employee the account is created for (required on create). */
  hrEmployeeId?: string;
  name: string;
  email: string;
  password: string;
  role: string;
  phone: string;
  permissions: PermissionsValue;
};
const EMPTY_FORM: EmpForm = {
  hrEmployeeId: "",
  name: "",
  email: "",
  password: "",
  role: "purchasing",
  phone: "",
  permissions: null,
};

export default function EmployeesPage() {
  const { employee: me } = useAuth();
  const { t } = useLanguage();
  const queryClient = useQueryClient();

  const canManageEmps = me?.role === "admin";
  // Category ownership is set by an admin OR a manager — a manager assigns a
  // category to themselves or to any team member from here.
  const canSetCatOwners = canOwnCategories(me?.role, me?.permissions);
  const allowedTabs = ["employees", "representatives"] as const;
  const [activeTab, setActiveTab] = useState<"employees" | "representatives">(
    allowedTabs[0] ?? "employees",
  );
  const [showCreate, setShowCreate] = useState(false);
  const [createForm, setCreateForm] = useState<EmpForm>(EMPTY_FORM);
  const [createError, setCreateError] = useState<string | null>(null);
  // Appointed HR employees that can still be added (active, not linked yet).
  const [hrCandidates, setHrCandidates] = useState<
    Array<{ id: number; fullName: string; phone: string | null }>
  >([]);

  const [editId, setEditId] = useState<number | null>(null);
  const [editForm, setEditForm] = useState<EmpForm>(EMPTY_FORM);
  const [editError, setEditError] = useState<string | null>(null);

  const [deleteId, setDeleteId] = useState<number | null>(null);
  const [deleteLoading, setDeleteLoading] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  // Item-category responsibility editor (employee → categories).
  const [catsFor, setCatsFor] = useState<{ id: number; name: string } | null>(null);
  const [allCats, setAllCats] = useState<
    Array<{
      id: number;
      name: string;
      isActive: boolean;
      parentId: number | null;
      kind?: string;
      supplierCount?: number;
    }>
  >([]);
  // «تصنيفات الموظف» picker: a search box, a collapsible tree, and a running
  // count — a flat list of 300 categories was unusable.
  const [catSearch, setCatSearch] = useState("");
  const [expandedCats, setExpandedCats] = useState<Record<number, boolean>>({});
  const [empCats, setEmpCats] = useState<Array<{ categoryId: number; isPrimary: boolean }>>([]);
  const [catsLoading, setCatsLoading] = useState(false);
  const [catsSaving, setCatsSaving] = useState(false);
  // A failed save used to write into `deleteError`, which only renders inside
  // the delete-confirmation dialog — so a rejected save looked like a dead
  // button. The message belongs in this dialog.
  const [catsError, setCatsError] = useState<string | null>(null);
  // Employee → owned categories, for the table column. Loaded in ONE request so
  // listing the team never becomes an N+1.
  const [empCatsByEmployee, setEmpCatsByEmployee] = useState<
    Record<number, Array<{ categoryId: number; name: string; isPrimary: boolean }>>
  >({});
  const loadAllEmpCats = useCallback(async () => {
    try {
      const res = await fetch("/api/employees/categories", { credentials: "include" });
      if (res.ok) setEmpCatsByEmployee((await res.json()) as typeof empCatsByEmployee);
    } catch {
      /* the column is informational — a failure must not blank the page */
    }
  }, []);

  useEffect(() => {
    void loadAllEmpCats();
  }, [loadAllEmpCats]);

  async function loadHrCandidates() {
    try {
      const res = await fetch("/api/employees/hr-candidates", { credentials: "include" });
      if (res.ok) setHrCandidates(await res.json());
    } catch {
      setHrCandidates([]);
    }
  }

  // The search can hide categories that are already ticked. Saying so in the
  // footer keeps the count honest: the number never looks wrong while a filter
  // is on.
  const selectedHiddenBySearch = (() => {
    const q = catSearch.trim().toLowerCase();
    if (!q) return 0;
    const visible = new Set<number>();
    for (const segment of allCats.filter((c) => c.parentId == null)) {
      const families = allCats.filter((c) => c.parentId === segment.id);
      const matchingFamilies = families.filter(
        (f) =>
          f.name.toLowerCase().includes(q) ||
          allCats.some((b) => b.parentId === f.id && b.name.toLowerCase().includes(q)),
      );
      const segmentMatches = segment.name.toLowerCase().includes(q);
      if (!segmentMatches && matchingFamilies.length === 0) continue;
      visible.add(segment.id);
      const segmentOpen = !!expandedCats[segment.id] || (!!q && matchingFamilies.length > 0);
      if (!segmentOpen) continue;
      for (const family of matchingFamilies) {
        visible.add(family.id);
        const branches = allCats.filter((b) => b.parentId === family.id);
        const matchingBranches = branches.filter((b) => b.name.toLowerCase().includes(q));
        const familyOpen = !!expandedCats[family.id] || (!!q && matchingBranches.length > 0);
        if (familyOpen) for (const branch of matchingBranches) visible.add(branch.id);
      }
    }
    return empCats.filter((e) => !visible.has(e.categoryId)).length;
  })();

  async function openCats(emp: { id: number; name: string }) {
    setCatsFor(emp);
    setCatsError(null);
    setCatSearch("");
    setExpandedCats({});
    setCatsLoading(true);
    try {
      const [catRes, ownRes] = await Promise.all([
        fetch("/api/item-categories/tree", { credentials: "include" }),
        fetch(`/api/employees/${emp.id}/categories`, { credentials: "include" }),
      ]);
      if (catRes.ok) {
        // Segment → family → branch, flattened with parentId so one shape drives
        // the whole tree.
        const { segments } = (await catRes.json()) as {
          segments: Array<{
            id: number;
            name: string;
            families: Array<{
              id: number;
              name: string;
              isActive: boolean;
              supplierCount: number;
              branches: Array<{
                id: number;
                name: string;
                isActive: boolean;
                supplierCount: number;
              }>;
            }>;
          }>;
        };
        const flat: typeof allCats = [];
        for (const seg of segments) {
          flat.push({
            id: seg.id,
            name: seg.name,
            isActive: true,
            parentId: null,
            kind: "segment",
          });
          for (const fam of seg.families) {
            flat.push({
              id: fam.id,
              name: fam.name,
              isActive: fam.isActive,
              parentId: seg.id,
              kind: "functional",
              supplierCount: fam.supplierCount,
            });
            for (const br of fam.branches) {
              flat.push({
                id: br.id,
                name: br.name,
                isActive: br.isActive,
                parentId: fam.id,
                kind: "subcategory",
                supplierCount: br.supplierCount,
              });
            }
          }
        }
        setAllCats(flat);
      }
      if (ownRes.ok) {
        const rows = (await ownRes.json()) as Array<{
          categoryId: number;
          isPrimary: boolean;
        }>;
        setEmpCats(rows.map((r) => ({ categoryId: r.categoryId, isPrimary: !!r.isPrimary })));
      } else {
        setEmpCats([]);
      }
    } finally {
      setCatsLoading(false);
    }
  }

  async function saveCats() {
    if (!catsFor) return;
    setCatsSaving(true);
    setCatsError(null);
    try {
      const res = await fetch(`/api/employees/${catsFor.id}/categories`, {
        method: "PUT",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          categories: empCats.map((c) => ({ categoryId: c.categoryId, isPrimary: c.isPrimary })),
        }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error ?? `HTTP ${res.status}`);
      }
      setCatsFor(null);
      void loadAllEmpCats();
    } catch (e) {
      setCatsError(e instanceof Error ? e.message : String(e));
    } finally {
      setCatsSaving(false);
    }
  }

  const { data: employees, isLoading } = useListEmployees({
    query: { queryKey: getListEmployeesQueryKey() },
  });

  const refetch = () => queryClient.invalidateQueries({ queryKey: getListEmployeesQueryKey() });

  const createMutation = useCreateEmployee({
    mutation: {
      onSuccess: () => {
        refetch();
        setShowCreate(false);
        setCreateForm(EMPTY_FORM);
        setCreateError(null);
      },
      onError: (err: unknown) => {
        const apiData = (err as { data?: { error?: string } })?.data;
        setCreateError(apiData?.error ?? t("employees.errorAdd"));
      },
    },
  });

  const updateMutation = useUpdateEmployee({
    mutation: {
      onSuccess: () => {
        refetch();
        setEditId(null);
        setEditError(null);
      },
      onError: (err: unknown) => {
        const apiData = (err as { data?: { error?: string } })?.data;
        setEditError(apiData?.error ?? t("employees.errorUpdate"));
      },
    },
  });

  function openEdit(emp: NonNullable<typeof employees>[number]) {
    setEditId(emp.id);
    setEditForm({
      name: emp.name,
      email: emp.email,
      password: "",
      role: emp.role,
      phone: emp.phone ?? "",
      permissions: emp.permissions ?? null,
    });
    setEditError(null);
  }

  function handleEditSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!editId) return;
    const payload: Record<string, unknown> = {
      name: editForm.name,
      email: editForm.email,
      role: editForm.role,
      phone: editForm.phone || null,
      permissions: editForm.role === "admin" ? null : editForm.permissions,
    };
    if (editForm.password) payload.password = editForm.password;
    updateMutation.mutate({
      id: editId,
      data: payload as Parameters<typeof updateMutation.mutate>[0]["data"],
    });
  }

  function handleToggleActive(emp: NonNullable<typeof employees>[number]) {
    updateMutation.mutate({
      id: emp.id,
      data: { isActive: !emp.isActive } as Parameters<typeof updateMutation.mutate>[0]["data"],
    });
  }

  async function handleDelete() {
    if (!deleteId) return;
    setDeleteLoading(true);
    setDeleteError(null);
    try {
      const r = await fetch(`/api/employees/${deleteId}`, {
        method: "DELETE",
        credentials: "include",
      });
      const data = await r.json();
      if (!r.ok) {
        setDeleteError(data.error ?? t("employees.errorDelete"));
        return;
      }
      refetch();
      setDeleteId(null);
    } catch {
      setDeleteError(t("employees.errorConnection"));
    } finally {
      setDeleteLoading(false);
    }
  }

  if (!hasPermission(me?.role, me?.permissions, "employees")) {
    return (
      <Layout>
        <div className="p-6 text-muted-foreground text-sm">{t("employees.accessDenied")}</div>
      </Layout>
    );
  }

  const up =
    (form: EmpForm, set: (f: (p: EmpForm) => EmpForm) => void) =>
    (field: keyof EmpForm, value: string) =>
      set((prev) => ({ ...prev, [field]: value }));

  const updateCreate = up(createForm, setCreateForm);
  const updateEdit = up(editForm, setEditForm);

  return (
    <Layout>
      <div className="p-4 sm:p-6 space-y-5">
        {/* Header */}
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-xl font-bold text-foreground">{t("employees.title")}</h1>
            <p className="text-muted-foreground text-sm">{t("employees.subtitle")}</p>
          </div>
          {canManageEmps && allowedTabs.includes("employees") && (
            <Button
              onClick={() => {
                setShowCreate(true);
                setCreateError(null);
                void loadHrCandidates();
              }}
              size="sm"
              className="gap-1.5"
            >
              <Plus size={15} /> {t("employees.addEmployee")}
            </Button>
          )}
        </div>

        <div className="flex gap-2 border-b border-border">
          {allowedTabs.includes("employees") && (
            <button
              onClick={() => setActiveTab("employees")}
              className={`px-4 py-2 text-sm font-medium border-b-2 ${activeTab === "employees" ? "border-primary text-primary" : "border-transparent text-muted-foreground"}`}
            >
              {t("employees.tab")}
            </button>
          )}
          {allowedTabs.includes("representatives") && (
            <button
              onClick={() => setActiveTab("representatives")}
              className={`px-4 py-2 text-sm font-medium border-b-2 ${activeTab === "representatives" ? "border-primary text-primary" : "border-transparent text-muted-foreground"}`}
            >
              {t("representatives.tab")}
            </button>
          )}
        </div>
        {activeTab === "representatives" ? (
          <RepresentativesPanel />
        ) : (
          <>
            {/* Create Form */}
            {showCreate && (
              <div className="bg-card border border-border rounded-lg p-5 space-y-4">
                <div className="flex items-center justify-between">
                  <h2 className="font-semibold text-sm text-foreground">
                    {t("employees.newEmployee")}
                  </h2>
                  <button
                    onClick={() => {
                      setShowCreate(false);
                      setCreateError(null);
                    }}
                    className="text-muted-foreground hover:text-foreground"
                  >
                    <X size={16} />
                  </button>
                </div>
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    const payload = {
                      ...createForm,
                      hrEmployeeId: Number(createForm.hrEmployeeId),
                      permissions: createForm.role === "admin" ? null : createForm.permissions,
                    };
                    createMutation.mutate({
                      data: payload as Parameters<typeof createMutation.mutate>[0]["data"],
                    });
                  }}
                  className="grid grid-cols-1 sm:grid-cols-2 gap-4"
                >
                  <div className="space-y-1.5">
                    <Label>{t("employees.fullName")}</Label>
                    <select
                      value={createForm.hrEmployeeId}
                      onChange={(e) => {
                        const picked = hrCandidates.find((c) => String(c.id) === e.target.value);
                        setCreateForm((p) => ({
                          ...p,
                          hrEmployeeId: e.target.value,
                          name: picked?.fullName ?? "",
                          phone: picked?.phone ?? p.phone,
                        }));
                      }}
                      className="w-full h-9 px-3 rounded border border-input bg-background text-sm text-foreground"
                      required
                    >
                      <option value="">
                        {hrCandidates.length
                          ? "— اختار من الموظفين المعينين —"
                          : "— مفيش موظفين معينين متاحين —"}
                      </option>
                      {hrCandidates.map((c) => (
                        <option key={c.id} value={String(c.id)}>
                          {c.fullName}
                        </option>
                      ))}
                    </select>
                    <p className="text-xs text-muted-foreground">
                      الموظف لازم يكون معين في الموارد البشرية الأول
                    </p>
                  </div>
                  <div className="space-y-1.5">
                    <Label>{t("employees.email")}</Label>
                    <Input
                      value={createForm.email}
                      onChange={(e) => updateCreate("email", e.target.value)}
                      type="email"
                      placeholder="ahmed@cortoba-supplies.com"
                      required
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label>{t("employees.password")}</Label>
                    <Input
                      value={createForm.password}
                      onChange={(e) => updateCreate("password", e.target.value)}
                      type="password"
                      placeholder="••••••••"
                      required
                      minLength={6}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label>{t("employees.role")}</Label>
                    <select
                      value={createForm.role}
                      onChange={(e) => updateCreate("role", e.target.value)}
                      className="w-full h-9 px-3 rounded border border-input bg-background text-sm text-foreground"
                      required
                    >
                      {ROLES.map((r) => (
                        <option key={r} value={r}>
                          {t(`employees.role.${r}`)}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="space-y-1.5">
                    <Label>{t("employees.phone")}</Label>
                    <Input
                      value={createForm.phone}
                      onChange={(e) => updateCreate("phone", e.target.value)}
                      placeholder="+966-50-000-0000"
                    />
                  </div>
                  <div className="col-span-2">
                    <PermissionsEditor
                      role={createForm.role}
                      value={createForm.permissions}
                      onChange={(v) => setCreateForm((p) => ({ ...p, permissions: v }))}
                    />
                  </div>
                  <div className="col-span-2 space-y-2">
                    {createError && (
                      <div className="rounded-md bg-red-50 border border-red-200 px-3 py-2 text-sm text-red-700">
                        ⚠ {createError}
                      </div>
                    )}
                    <div className="flex gap-3 justify-end">
                      <Button
                        type="button"
                        variant="ghost"
                        onClick={() => setShowCreate(false)}
                        size="sm"
                      >
                        {t("employees.cancel")}
                      </Button>
                      <Button
                        type="submit"
                        size="sm"
                        disabled={createMutation.isPending || !createForm.hrEmployeeId}
                      >
                        {createMutation.isPending
                          ? t("employees.saving")
                          : t("employees.createEmployee")}
                      </Button>
                    </div>
                  </div>
                </form>
              </div>
            )}

            {/* Edit Modal */}
            {editId !== null && (
              <div className="fixed inset-0 z-50 flex items-start sm:items-center justify-center bg-black/40 p-3 sm:p-4 overflow-y-auto">
                <div className="bg-card border border-border rounded-xl shadow-xl w-full max-w-lg my-4 sm:my-0 p-4 sm:p-6 space-y-4 max-h-[92vh] sm:max-h-[88vh] overflow-y-auto">
                  <div className="flex items-center justify-between gap-3 sticky -top-4 sm:-top-6 bg-card pt-1 z-10">
                    <h2 className="font-semibold text-foreground">{t("employees.editEmployee")}</h2>
                    <button
                      onClick={() => setEditId(null)}
                      className="text-muted-foreground hover:text-foreground p-1 -mr-1"
                      aria-label={t("employees.cancel")}
                    >
                      <X size={18} />
                    </button>
                  </div>
                  <form
                    onSubmit={handleEditSubmit}
                    className="grid grid-cols-1 sm:grid-cols-2 gap-4"
                  >
                    <div className="space-y-1.5">
                      <Label>{t("employees.fullName")}</Label>
                      <Input
                        value={editForm.name}
                        onChange={(e) => updateEdit("name", e.target.value)}
                        required
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label>{t("employees.email")}</Label>
                      <Input
                        value={editForm.email}
                        onChange={(e) => updateEdit("email", e.target.value)}
                        type="email"
                        required
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label>
                        {t("employees.newPassword")}{" "}
                        <span className="text-muted-foreground text-xs">
                          {t("employees.leaveBlank")}
                        </span>
                      </Label>
                      <Input
                        value={editForm.password}
                        onChange={(e) => updateEdit("password", e.target.value)}
                        type="password"
                        placeholder="••••••••"
                        minLength={6}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label>{t("employees.role")}</Label>
                      <select
                        value={editForm.role}
                        onChange={(e) => updateEdit("role", e.target.value)}
                        className="w-full h-9 px-3 rounded border border-input bg-background text-sm text-foreground"
                        required
                      >
                        {ROLES.map((r) => (
                          <option key={r} value={r}>
                            {t(`employees.role.${r}`)}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="space-y-1.5 col-span-2">
                      <Label>{t("employees.phone")}</Label>
                      <Input
                        value={editForm.phone}
                        onChange={(e) => updateEdit("phone", e.target.value)}
                        placeholder="+966-50-000-0000"
                      />
                    </div>
                    <div className="col-span-2">
                      <PermissionsEditor
                        role={editForm.role}
                        value={editForm.permissions}
                        onChange={(v) => setEditForm((p) => ({ ...p, permissions: v }))}
                      />
                    </div>
                    <div className="col-span-2 space-y-2">
                      {editError && (
                        <div className="rounded-md bg-red-50 border border-red-200 px-3 py-2 text-sm text-red-700">
                          ⚠ {editError}
                        </div>
                      )}
                      <div className="flex gap-3 justify-end">
                        <Button
                          type="button"
                          variant="ghost"
                          onClick={() => setEditId(null)}
                          size="sm"
                        >
                          {t("employees.cancel")}
                        </Button>
                        <Button type="submit" size="sm" disabled={updateMutation.isPending}>
                          {updateMutation.isPending
                            ? t("employees.saving")
                            : t("employees.saveChanges")}
                        </Button>
                      </div>
                    </div>
                  </form>
                </div>
              </div>
            )}

            {/* Delete Confirmation */}
            {deleteId !== null && (
              <div className="fixed inset-0 z-50 flex items-start sm:items-center justify-center bg-black/40 p-3 sm:p-4 overflow-y-auto">
                <div className="bg-card border border-border rounded-xl shadow-xl w-full max-w-sm my-4 sm:my-0 p-4 sm:p-6 space-y-4">
                  <div className="flex items-center gap-3">
                    <div className="w-10 h-10 rounded-full bg-red-100 flex items-center justify-center flex-shrink-0">
                      <AlertTriangle size={18} className="text-red-600" />
                    </div>
                    <div>
                      <h3 className="font-semibold text-foreground">
                        {t("employees.confirmDelete")}
                      </h3>
                      <p className="text-sm text-muted-foreground">
                        {t("employees.deleteWarning")}
                      </p>
                    </div>
                  </div>
                  {deleteError && (
                    <div className="rounded-md bg-red-50 border border-red-200 px-3 py-2 text-sm text-red-700">
                      ⚠ {deleteError}
                    </div>
                  )}
                  <div className="flex gap-2 justify-end">
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setDeleteId(null);
                        setDeleteError(null);
                      }}
                    >
                      {t("employees.cancel")}
                    </Button>
                    <Button
                      variant="destructive"
                      size="sm"
                      onClick={handleDelete}
                      disabled={deleteLoading}
                    >
                      {deleteLoading ? t("employees.deleting") : t("employees.confirmDeleteBtn")}
                    </Button>
                  </div>
                </div>
              </div>
            )}

            {/* عدادات الموظفين على الإسناد الموجود */}
            <EmployeeKpiPanel />

            {/* Employees Table */}
            <div className="bg-card border border-border rounded-lg overflow-hidden">
              {isLoading ? (
                <div className="p-8 text-center text-muted-foreground text-sm">
                  {t("employees.loading")}
                </div>
              ) : !employees?.length ? (
                <div className="p-12 text-center">
                  <UserCog size={40} className="mx-auto text-muted-foreground/30 mb-3" />
                  <p className="text-muted-foreground text-sm">{t("employees.noEmployees")}</p>
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="bg-muted/30 border-b border-border text-left">
                        <th className="px-4 py-2.5 text-muted-foreground text-xs font-medium">
                          {t("employees.name")}
                        </th>
                        <th className="px-4 py-2.5 text-muted-foreground text-xs font-medium">
                          {t("employees.emailCol")}
                        </th>
                        <th className="px-4 py-2.5 text-muted-foreground text-xs font-medium">
                          {t("employees.phoneCol")}
                        </th>
                        <th className="px-4 py-2.5 text-muted-foreground text-xs font-medium">
                          {t("employees.roleCol")}
                        </th>
                        <th className="px-4 py-2.5 text-muted-foreground text-xs font-medium">
                          تصنيفات البنود المسؤول عنها
                        </th>
                        <th className="px-4 py-2.5 text-muted-foreground text-xs font-medium text-center">
                          {t("employees.statusCol")}
                        </th>
                        <th className="px-4 py-2.5 text-muted-foreground text-xs font-medium text-center">
                          {t("employees.actionsCol")}
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {employees.map((emp) => {
                        const isSelf = emp.id === me?.id;
                        return (
                          <tr
                            key={emp.id}
                            className="border-b border-border last:border-0 hover:bg-muted/20 transition-colors"
                          >
                            <td className="px-4 py-3">
                              <div className="flex items-center gap-2">
                                <div className="w-7 h-7 rounded-full bg-primary/10 flex items-center justify-center text-primary text-xs font-bold flex-shrink-0">
                                  {emp.name[0]?.toUpperCase()}
                                </div>
                                <div>
                                  <span className="font-medium text-foreground">{emp.name}</span>
                                  {isSelf && (
                                    <span className="text-xs text-muted-foreground ml-1">
                                      {t("employees.you")}
                                    </span>
                                  )}
                                </div>
                              </div>
                            </td>
                            <td className="px-4 py-3 text-muted-foreground text-xs">{emp.email}</td>
                            <td className="px-4 py-3 text-muted-foreground text-xs">
                              {emp.phone ?? "—"}
                            </td>
                            <td className="px-4 py-3">
                              <span
                                className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-medium ${
                                  emp.role === "admin"
                                    ? "bg-purple-50 text-purple-700"
                                    : emp.role === "manager"
                                      ? "bg-blue-50 text-blue-700"
                                      : emp.role === "data_entry"
                                        ? "bg-teal-50 text-teal-700"
                                        : "bg-muted text-muted-foreground"
                                }`}
                              >
                                {t(`employees.role.${emp.role}`) || emp.role}
                              </span>
                            </td>
                            <td className="px-4 py-3">
                              {(() => {
                                const mine = empCatsByEmployee[emp.id] ?? [];
                                return (
                                  <div className="flex flex-wrap items-center gap-1">
                                    {mine.length === 0 ? (
                                      <span className="text-xs text-amber-600 dark:text-amber-400">
                                        بلا تصنيفات
                                      </span>
                                    ) : (
                                      mine.map((c) => (
                                        <span
                                          key={c.categoryId}
                                          title={c.isPrimary ? "أساسي" : undefined}
                                          className={`inline-flex items-center px-1.5 py-0.5 rounded text-[11px] ${
                                            c.isPrimary
                                              ? "bg-teal-100 text-teal-800 dark:bg-teal-950/50 dark:text-teal-300"
                                              : "bg-muted text-muted-foreground"
                                          }`}
                                        >
                                          {c.name}
                                          {c.isPrimary && " ★"}
                                        </span>
                                      ))
                                    )}
                                    {canSetCatOwners && (
                                      <button
                                        onClick={() => void openCats(emp)}
                                        className="text-[11px] text-teal-700 dark:text-teal-400 hover:underline ms-1"
                                      >
                                        تعديل
                                      </button>
                                    )}
                                  </div>
                                );
                              })()}
                            </td>
                            <td className="px-4 py-3 text-center">
                              <span
                                className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-medium ${
                                  emp.isActive
                                    ? "bg-green-50 text-green-700"
                                    : "bg-red-50 text-red-500"
                                }`}
                              >
                                {emp.isActive ? t("employees.active") : t("employees.suspended")}
                              </span>
                            </td>
                            <td className="px-4 py-3">
                              <div className="flex items-center justify-center gap-1">
                                {canManageEmps && (
                                  <button
                                    onClick={() => openEdit(emp)}
                                    title={t("employees.edit")}
                                    className="p-1.5 rounded hover:bg-blue-50 text-muted-foreground hover:text-blue-600 transition-colors"
                                  >
                                    <Pencil size={14} />
                                  </button>
                                )}
                                {canSetCatOwners && (
                                  <button
                                    onClick={() => void openCats(emp)}
                                    title="تصنيفات البند المسؤول عنها"
                                    className="p-1.5 rounded hover:bg-teal-50 text-muted-foreground hover:text-teal-600 transition-colors"
                                  >
                                    <Tags size={14} />
                                  </button>
                                )}
                                {canManageEmps && (
                                  <button
                                    onClick={() => handleToggleActive(emp)}
                                    disabled={isSelf || updateMutation.isPending}
                                    title={
                                      emp.isActive
                                        ? t("employees.deactivate")
                                        : t("employees.activate")
                                    }
                                    className={`p-1.5 rounded transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
                                      emp.isActive
                                        ? "hover:bg-amber-50 text-muted-foreground hover:text-amber-600"
                                        : "hover:bg-green-50 text-muted-foreground hover:text-green-600"
                                    }`}
                                  >
                                    {emp.isActive ? (
                                      <ToggleRight size={15} />
                                    ) : (
                                      <ToggleLeft size={15} />
                                    )}
                                  </button>
                                )}
                                {canManageEmps && !isSelf && (
                                  <button
                                    onClick={() => {
                                      setDeleteId(emp.id);
                                      setDeleteError(null);
                                    }}
                                    title={t("employees.delete")}
                                    className="p-1.5 rounded hover:bg-red-50 text-muted-foreground hover:text-red-600 transition-colors"
                                  >
                                    <Trash2 size={14} />
                                  </button>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </>
        )}
      </div>

      {catsFor && (
        <div className="fixed inset-0 z-50 flex items-start sm:items-center justify-center bg-black/40 p-3 sm:p-4 overflow-y-auto">
          <div className="bg-card border border-border rounded-xl shadow-xl w-full max-w-3xl my-4 sm:my-0 flex flex-col max-h-[85vh]">
            {/* header — fixed */}
            <div className="flex items-center justify-between px-4 sm:px-6 py-3 border-b border-border">
              <h3 className="font-semibold text-foreground flex items-center gap-2">
                <Tags size={16} className="text-teal-600" />
                تصنيفات «{catsFor.name}»
              </h3>
              <button onClick={() => setCatsFor(null)} className="text-muted-foreground">
                <X size={18} />
              </button>
            </div>

            <p className="px-4 sm:px-6 pt-3 text-xs text-muted-foreground">
              الإسناد بيتسجل على العيلة، وكل فروعها بتورث المسؤول عنها — علّم العيلة وخلاص. الفروع
              بتتفصّل تحت العيلة للعرض بس، مش للاختيار. عيّن تصنيفًا واحدًا على الأكثر كـ«أساسي»
              ليحصل على الإسناد أولًا.
            </p>

            {/* search — fixed */}
            <div className="px-4 sm:px-6 py-3">
              <Input
                value={catSearch}
                onChange={(e) => setCatSearch(e.target.value)}
                placeholder="ابحث بالعربي أو الإنجليزي…"
                aria-label="بحث في التصنيفات"
              />
            </div>

            {/* the tree — the only scrolling area */}
            <div className="flex-1 overflow-y-auto px-4 sm:px-6 pb-2 space-y-1">
              {catsLoading ? (
                <div className="text-sm text-muted-foreground py-4">جارٍ التحميل…</div>
              ) : allCats.length === 0 ? (
                <div className="text-sm text-muted-foreground py-4">
                  لا توجد تصنيفات بعد. أنشئها من صفحة «تصنيفات البنود».
                </div>
              ) : (
                (() => {
                  const q = catSearch.trim().toLowerCase();
                  const isSelected = (id: number) => empCats.some((e) => e.categoryId === id);
                  const toggleOne = (id: number) =>
                    setEmpCats((prev) =>
                      prev.some((e) => e.categoryId === id)
                        ? prev.filter((e) => e.categoryId !== id)
                        : [...prev, { categoryId: id, isPrimary: false }],
                    );
                  const setPrimary = (id: number) =>
                    setEmpCats((prev) =>
                      prev.map((e) => ({ ...e, isPrimary: e.categoryId === id })),
                    );
                  const segments = allCats
                    .filter((c) => c.parentId == null)
                    .sort((a, b) => a.name.localeCompare(b.name, "ar"));
                  const childrenOf = (id: number) =>
                    allCats
                      .filter((c) => c.parentId === id)
                      .sort((a, b) => a.name.localeCompare(b.name, "ar"));
                  const matches = (name: string) => !q || name.toLowerCase().includes(q);

                  const primaryButton = (id: number) =>
                    isSelected(id) ? (
                      <button
                        type="button"
                        onClick={() => setPrimary(id)}
                        className={`shrink-0 text-xs px-2 py-0.5 rounded ${
                          empCats.find((e) => e.categoryId === id)?.isPrimary
                            ? "bg-primary text-primary-foreground"
                            : "bg-muted text-muted-foreground"
                        }`}
                      >
                        {empCats.find((e) => e.categoryId === id)?.isPrimary
                          ? "أساسي"
                          : "تعيين أساسي"}
                      </button>
                    ) : null;

                  const supplierBadge = (count: number | undefined) =>
                    (count ?? 0) > 0 ? (
                      <span className="shrink-0 text-[10px] rounded bg-muted px-1.5 py-0.5 text-muted-foreground">
                        {count} مورد
                      </span>
                    ) : null;

                  const rows: ReactNode[] = [];
                  for (const segment of segments) {
                    const families = childrenOf(segment.id);
                    // A segment is a grouping, never a responsibility: it has no
                    // checkbox, and a search shows it only when something under
                    // it matches.
                    const matchingFamilies = families.filter(
                      (f) => matches(f.name) || childrenOf(f.id).some((b) => matches(b.name)),
                    );
                    if (q && !matches(segment.name) && matchingFamilies.length === 0) continue;
                    const segmentOpen =
                      !!expandedCats[segment.id] || (!!q && matchingFamilies.length > 0);

                    rows.push(
                      <div
                        key={`s-${segment.id}`}
                        className="flex items-center gap-1 rounded-md px-2 py-1.5 bg-muted/40 mt-2"
                      >
                        <button
                          type="button"
                          aria-label={segmentOpen ? "طيّ" : "فتح"}
                          onClick={() =>
                            setExpandedCats((prev) => ({ ...prev, [segment.id]: !segmentOpen }))
                          }
                          className={`shrink-0 text-muted-foreground ${families.length === 0 ? "invisible" : ""}`}
                        >
                          {segmentOpen ? <ChevronDown size={14} /> : <ChevronLeft size={14} />}
                        </button>
                        <span
                          className="text-[13px] font-semibold text-foreground truncate"
                          title={segment.name}
                        >
                          {/* The stored name is «English — العربية»; the row keeps the
                              Arabic short, the official English name lives in the tooltip. */}
                          {segment.name.includes(" — ")
                            ? segment.name.split(" — ").slice(-1)[0]
                            : segment.name}
                        </span>
                        <span className="shrink-0 text-[10px] text-muted-foreground">
                          {families.length} عيلة
                        </span>
                      </div>,
                    );

                    if (!segmentOpen) continue;
                    for (const family of matchingFamilies) {
                      const branches = childrenOf(family.id);
                      const matchingBranches = branches.filter((b) => matches(b.name));
                      const familyOpen =
                        !!expandedCats[family.id] || (!!q && matchingBranches.length > 0);

                      rows.push(
                        <div
                          key={`f-${family.id}`}
                          className="flex items-center justify-between gap-2 rounded-md px-2 py-1.5 ms-4 hover:bg-muted/40"
                        >
                          <div className="flex items-center gap-1 min-w-0">
                            <button
                              type="button"
                              aria-label={familyOpen ? "طيّ" : "فتح"}
                              onClick={() =>
                                setExpandedCats((prev) => ({ ...prev, [family.id]: !familyOpen }))
                              }
                              className={`shrink-0 text-muted-foreground ${branches.length === 0 ? "invisible" : ""}`}
                            >
                              {familyOpen ? <ChevronDown size={14} /> : <ChevronLeft size={14} />}
                            </button>
                            <input
                              type="checkbox"
                              aria-label={`إسناد ${family.name} بكل فروعه`}
                              checked={isSelected(family.id)}
                              onChange={() => toggleOne(family.id)}
                            />
                            <span className="text-sm font-medium text-foreground truncate">
                              {family.name}
                            </span>
                            {branches.length > 0 && (
                              <span className="shrink-0 text-[10px] text-muted-foreground">
                                يشمل فروعه
                              </span>
                            )}
                            {supplierBadge(family.supplierCount)}
                          </div>
                          {primaryButton(family.id)}
                        </div>,
                      );

                      if (!familyOpen) continue;
                      for (const branch of matchingBranches) {
                        // A branch never carries its own owner: responsibility
                        // sits on the family and every branch inherits it (the
                        // server's rule, and what resolveOwnershipCategoryId
                        // does). Ticking a branch here used to send a
                        // subcategory id and 400 the whole save — the row is
                        // read-only now, shown so the family's coverage is
                        // visible.
                        rows.push(
                          <div
                            key={`b-${branch.id}`}
                            className="flex items-center gap-2 rounded-md px-2 py-1.5 ms-12 text-sm"
                          >
                            <span className="text-muted-foreground truncate">{branch.name}</span>
                            <span className="shrink-0 text-[10px] text-muted-foreground">
                              بيورث من العيلة
                            </span>
                            {!branch.isActive && (
                              <span className="text-[10px] text-muted-foreground">(موقوف)</span>
                            )}
                            {supplierBadge(branch.supplierCount)}
                          </div>,
                        );
                      }
                    }
                  }
                  if (rows.length === 0) {
                    return (
                      <div className="text-sm text-muted-foreground py-4">
                        لا يوجد تصنيف يطابق «{catSearch}».
                      </div>
                    );
                  }
                  return rows;
                })()
              )}
            </div>

            {catsError && (
              <div className="mx-4 sm:mx-6 mb-2 rounded-md bg-red-50 border border-red-200 px-3 py-2 text-sm text-red-700">
                ⚠ {catsError}
              </div>
            )}

            {/* footer — fixed, with the running count */}
            <div className="border-t border-border px-4 sm:px-6 py-3 flex items-center justify-between gap-3">
              <span className="text-xs text-muted-foreground">
                <span className="font-semibold text-foreground">{empCats.length}</span> تصنيف محدد
                {selectedHiddenBySearch > 0 && (
                  <span className="text-[10px]"> ({selectedHiddenBySearch} مخفي بالبحث)</span>
                )}
              </span>
              <div className="flex gap-2">
                <Button variant="ghost" size="sm" onClick={() => setCatsFor(null)}>
                  إلغاء
                </Button>
                <Button size="sm" onClick={saveCats} disabled={catsSaving}>
                  {catsSaving ? "جارٍ الحفظ…" : "حفظ التغييرات"}
                </Button>
              </div>
            </div>
          </div>
        </div>
      )}
    </Layout>
  );
}
