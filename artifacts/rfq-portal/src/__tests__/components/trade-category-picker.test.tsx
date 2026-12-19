import { describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { TradeCategoryPicker } from "@/modules/users/pages/suppliers/TradeCategoryPicker";

/**
 * The Add/Edit supplier category picker. The live defect this replaces: ~50
 * pill buttons in one flat wrap, every grouping category stamped «Group», no
 * structure and no search.
 */
const options = [
  { id: 1, name: "كهرباء", parentId: null },
  { id: 2, name: "كابلات", parentId: 1 },
  { id: 3, name: "أدوات", parentId: null },
  { id: 4, name: "عدد وأدوات", parentId: 1 },
  { id: 5, name: "Dewalt", parentId: 1, isBrand: true },
];

describe("TradeCategoryPicker", () => {
  it("shows the number of selected categories and a removable chip for each", () => {
    const onToggle = vi.fn();
    render(
      <TradeCategoryPicker options={options} selected={["كهرباء", "أدوات"]} onToggle={onToggle} />,
    );
    expect(screen.getByText("sup.pick.selected")).toBeTruthy();
    // One remove control per chip (the label carries the category name).
    fireEvent.click(screen.getAllByRole("button", { name: "sup.pick.remove" })[0]);
    expect(onToggle).toHaveBeenCalled();
  });

  it("keeps a main category closed until it is expanded", () => {
    render(<TradeCategoryPicker options={options} selected={[]} onToggle={() => {}} />);
    // Only the root leaf «أدوات» is selectable while «كهرباء» is closed.
    expect(screen.getAllByRole("option")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "كهرباء" }));
    expect(screen.getByRole("option", { name: "كابلات" })).toBeTruthy();
    expect(screen.getByRole("option", { name: "عدد وأدوات" })).toBeTruthy();
  });

  it("never offers a main category as a choice — it only expands", () => {
    const onToggle = vi.fn();
    render(<TradeCategoryPicker options={options} selected={[]} onToggle={onToggle} />);
    fireEvent.click(screen.getByRole("button", { name: "كهرباء" }));
    expect(screen.queryByRole("option", { name: "كهرباء" })).toBeNull();
    expect(onToggle).not.toHaveBeenCalled();
  });

  it("opens the branch that already holds a pick, so the edit form shows it", () => {
    render(<TradeCategoryPicker options={options} selected={["كابلات"]} onToggle={() => {}} />);
    const leaf = screen.getByRole("option", { name: "كابلات" });
    expect(leaf.getAttribute("aria-selected")).toBe("true");
  });

  it("marks a brand as a brand and sorts it after the trades", () => {
    render(<TradeCategoryPicker options={options} selected={[]} onToggle={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "كهرباء" }));
    const names = screen.getAllByRole("option").map((el) => el.textContent ?? "");
    expect(names[names.length - 1]).toContain("Dewalt");
    expect(screen.getByText("sup.pick.brand")).toBeTruthy();
  });

  it("ranks a leaf whose own name matches above leaves that match only through the parent", () => {
    render(<TradeCategoryPicker options={options} selected={[]} onToggle={() => {}} />);
    fireEvent.change(screen.getByLabelText("sup.pick.search"), { target: { value: "عدد" } });
    const first = screen.getAllByRole("option")[0];
    expect(first.textContent).toContain("عدد وأدوات");
  });

  it("drops a brand that only matches through its parent", () => {
    render(<TradeCategoryPicker options={options} selected={[]} onToggle={() => {}} />);
    fireEvent.change(screen.getByLabelText("sup.pick.search"), { target: { value: "كهرباء" } });
    const names = screen.getAllByRole("option").map((el) => el.textContent ?? "");
    expect(names.some((n) => n.includes("Dewalt"))).toBe(false);
    expect(names.some((n) => n.includes("كابلات"))).toBe(true);
  });

  it("toggles a leaf from the list", () => {
    const onToggle = vi.fn();
    render(<TradeCategoryPicker options={options} selected={[]} onToggle={onToggle} />);
    fireEvent.click(screen.getByRole("option", { name: "أدوات" }));
    expect(onToggle).toHaveBeenCalledWith("أدوات");
  });
});
