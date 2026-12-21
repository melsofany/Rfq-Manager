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
  maxHeight,
}: {
  children: ReactNode;
  minWidth?: number;
  /** Fixed layout: columns follow the <colgroup> widths instead of the content. */
  fixed?: boolean;
  className?: string;
  /**
   * Bound the table's height (e.g. "65vh") and scroll inside it. Without this
   * the wrapper only scrolls sideways, so a sticky <th> has nothing to stick to
   * and a long table pushes the page's own header away.
   */
  maxHeight?: string;
}) {
  return (
    <div
      className={`data-table-scroll w-full overflow-x-auto ${maxHeight ? "overflow-y-auto" : ""}`.trim()}
      style={maxHeight ? { maxHeight } : undefined}
    >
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
