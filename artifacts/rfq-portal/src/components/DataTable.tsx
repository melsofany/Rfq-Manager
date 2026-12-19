import type { ReactNode } from "react";

/**
 * DataTable — جدول موحّد بعرض كامل.
 *
 * الشكل: الجدول بياخد عرض الحاوية، والأعمدة بتتوزع بالنِسب، والسكرول الأفقي
 * بيظهر بس لما الشاشة تبقى أضيق من الحد الأدنى. `minWidth` بيمنع الأعمدة إنها
 * تتكسر على الشاشات الضيقة.
 */
export function DataTable({
  children,
  minWidth = 1000,
  fixed = false,
  className = "",
}: {
  children: ReactNode;
  minWidth?: number;
  /** Fixed layout: columns follow the <colgroup> widths instead of the content. */
  fixed?: boolean;
  className?: string;
}) {
  return (
    <div className="w-full overflow-x-auto">
      <table
        className={`w-full text-sm ${fixed ? "table-fixed" : ""} ${className}`.trim()}
        style={{ minWidth }}
      >
        {children}
      </table>
    </div>
  );
}

export default DataTable;
