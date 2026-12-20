import { describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { RfqCellPicker } from "@/modules/customer-po/components/RfqCellPicker";

// Live case this guards (customer POs CPO-2026-000489 / CPO-2026-000491): the
// operator typed the RFQ number into the row's quote cell, the cell displayed
// it, the save posted `customerRfqId: null` and the record came back with a
// dash. The cell must never show a number that is not actually linked.
const rfqs = [
  { id: 5844, customerRfqNo: "26R015998", internalNo: "CRFQ-2026-004942", customerName: "EDC" },
  { id: 5800, customerRfqNo: "26R015520", internalNo: "CRFQ-2026-004700", customerName: "EDC" },
];

const openPicker = () => {
  fireEvent.click(screen.getByLabelText("تعديل طلب التسعير"));
  return screen.getByPlaceholderText("اكتب رقم طلب التسعير ثم Enter");
};

describe("RfqCellPicker", () => {
  it("shows the committed RFQ number and nothing else", () => {
    render(<RfqCellPicker rfqs={rfqs} rfqId={5844} rfqNo="26R015998" onPick={vi.fn()} />);
    expect(screen.getByLabelText("تعديل طلب التسعير")).toHaveTextContent("26R015998");
  });

  it("shows a dash when the line has no link", () => {
    render(<RfqCellPicker rfqs={rfqs} rfqId={null} rfqNo="" onPick={vi.fn()} />);
    expect(screen.getByLabelText("تعديل طلب التسعير")).toHaveTextContent("—");
  });

  it("commits a fully typed RFQ number on Enter", () => {
    const onPick = vi.fn();
    render(<RfqCellPicker rfqs={rfqs} rfqId={null} rfqNo="" onPick={onPick} />);
    const input = openPicker();
    fireEvent.change(input, { target: { value: "26R015520" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onPick).toHaveBeenCalledWith({ id: 5800, customerRfqNo: "26R015520" });
  });

  it("commits on the internal RFQ number too", () => {
    const onPick = vi.fn();
    render(<RfqCellPicker rfqs={rfqs} rfqId={null} rfqNo="" onPick={onPick} />);
    const input = openPicker();
    fireEvent.change(input, { target: { value: "crfq-2026-004942" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onPick).toHaveBeenCalledWith({ id: 5844, customerRfqNo: "26R015998" });
  });

  it("does NOT commit a partial or unknown number, and says so", () => {
    const onPick = vi.fn();
    render(<RfqCellPicker rfqs={rfqs} rfqId={null} rfqNo="" onPick={onPick} />);
    const input = openPicker();
    fireEvent.change(input, { target: { value: "26R0155" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onPick).not.toHaveBeenCalled();
    expect(screen.getByText(/لا يوجد طلب تسعير بهذا الرقم/)).toBeInTheDocument();
  });

  it("commits a fully typed number when focus leaves the field", () => {
    const onPick = vi.fn();
    render(<RfqCellPicker rfqs={rfqs} rfqId={null} rfqNo="" onPick={onPick} />);
    const input = openPicker();
    fireEvent.change(input, { target: { value: "26R015998" } });
    fireEvent.blur(input);
    expect(onPick).toHaveBeenCalledWith({ id: 5844, customerRfqNo: "26R015998" });
  });

  it("drops typed text that names no RFQ instead of leaving it on screen", () => {
    const onPick = vi.fn();
    render(<RfqCellPicker rfqs={rfqs} rfqId={null} rfqNo="" onPick={onPick} />);
    const input = openPicker();
    fireEvent.change(input, { target: { value: "26R0159989" } });
    fireEvent.blur(input);
    expect(onPick).not.toHaveBeenCalled();
    expect(screen.getByLabelText("تعديل طلب التسعير")).toHaveTextContent("—");
  });

  it("commits an option picked from the list", () => {
    const onPick = vi.fn();
    render(<RfqCellPicker rfqs={rfqs} rfqId={null} rfqNo="" onPick={onPick} />);
    openPicker();
    fireEvent.mouseDown(screen.getByText("26R015520"));
    expect(onPick).toHaveBeenCalledWith({ id: 5800, customerRfqNo: "26R015520" });
  });

  it("never submits the surrounding PO form from the quote cell", () => {
    const onSubmit = vi.fn((e: React.FormEvent) => e.preventDefault());
    const onPick = vi.fn();
    render(
      <form onSubmit={onSubmit}>
        <RfqCellPicker rfqs={rfqs} rfqId={null} rfqNo="" onPick={onPick} />
      </form>,
    );
    const input = openPicker();
    fireEvent.change(input, { target: { value: "26R015998" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("can clear an existing link", () => {
    const onPick = vi.fn();
    render(<RfqCellPicker rfqs={rfqs} rfqId={5844} rfqNo="26R015998" onPick={onPick} />);
    openPicker();
    fireEvent.mouseDown(screen.getByText("إزالة الربط"));
    expect(onPick).toHaveBeenCalledWith(null);
  });
});
