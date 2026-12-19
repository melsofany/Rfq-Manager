import type { ReactNode } from "react";

/**
 * PageShell — حاوية الصفحة الموحّدة.
 *
 * كل صفحة تاخد عرض الشاشة كله مع padding معقول، مش حاوية بعرض ثابت.
 * الحاجة الوحيدة اللي بتتحدد هي المسافة بين الأقسام؛ العرض دايمًا w-full.
 */
/** الصفحة كلها بعرض الشاشة — padding معقول ونفس المسافة بين الأقسام. */
export const PAGE_CLASS = "w-full p-3 sm:p-5 space-y-5";

export function PageShell({
  children,
  className = "",
}: {
  children: ReactNode;
  className?: string;
}) {
  return <div className={`w-full p-3 sm:p-5 space-y-5 ${className}`.trim()}>{children}</div>;
}

export default PageShell;
