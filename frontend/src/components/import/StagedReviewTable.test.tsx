import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Category, StagedExpense } from "@/lib/api";
import { acceptableIds, StagedReviewTable } from "./StagedReviewTable";

afterEach(cleanup);

const categories: Category[] = [
  {
    id: "c1",
    userId: "u",
    name: "Groceries",
    color: "#00ff00",
    isDefault: false,
    description: null,
  },
  {
    id: "c2",
    userId: "u",
    name: "Transport",
    color: "#0000ff",
    isDefault: false,
    description: null,
  },
];

function row(
  id: string,
  overrides: Partial<StagedExpense> = {},
): StagedExpense {
  return {
    id,
    userId: "u",
    date: "2026-11-01",
    amount: -10000,
    title: `Title ${id}`,
    isDuplicate: false,
    isShared: false,
    collectToMe: 0,
    collectFromMe: 0,
    yearMonth: 202611,
    sortIndex: 1,
    suggestedCategoryId: "c1",
    suggestionConfidence: 0.95,
    suggestionReason: "because",
    suggestionSource: "history",
    ...overrides,
  };
}

function renderTable(
  rows: StagedExpense[],
  onAccept: (id: string) => void = () => undefined,
  onSkip: (id: string) => void = () => undefined,
): void {
  render(
    <StagedReviewTable
      rows={rows}
      categories={categories}
      selected={new Set()}
      onToggle={() => undefined}
      onToggleAll={() => undefined}
      onCategoryChange={() => undefined}
      onNotesChange={() => undefined}
      onIsSharedChange={() => undefined}
      onCollectToMeChange={() => undefined}
      onCollectFromMeChange={() => undefined}
      onDelete={() => undefined}
      onSkip={onSkip}
      onAccept={onAccept}
      onMakeRule={() => undefined}
    />,
  );
}

describe("StagedReviewTable", () => {
  it("colours the confidence badge by level", () => {
    renderTable([
      // Exact boundaries: 0.9 is high, 0.6 is medium, just below 0.6 is low.
      row("high", { suggestionConfidence: 0.9 }),
      row("medium", { suggestionConfidence: 0.6 }),
      row("low", { suggestionConfidence: 0.59 }),
    ]);
    expect(screen.getByTestId("confidence-high").className).toContain(
      "text-emerald-600",
    );
    expect(screen.getByTestId("confidence-medium").className).toContain(
      "text-amber-600",
    );
    expect(screen.getByTestId("confidence-low").className).toContain(
      "text-rose-600",
    );
    expect(screen.getByTestId("confidence-high").textContent).toBe("90%");
  });

  it("calls onAccept with the row id", () => {
    const onAccept = vi.fn();
    renderTable([row("r1")], onAccept);
    fireEvent.click(
      screen.getByRole("button", { name: "Accept suggestion for Title r1" }),
    );
    expect(onAccept).toHaveBeenCalledWith("r1");
  });

  it("hides Accept when the suggestion equals the current category", () => {
    renderTable([row("r1", { categoryId: "c1" })]);
    expect(
      screen.queryByRole("button", { name: /Accept suggestion/ }),
    ).toBeNull();
  });

  it("offers Make rule only for accepted AI suggestions", () => {
    renderTable([
      row("ai", { categoryId: "c1", suggestionSource: "llm" }),
      row("hist", { categoryId: "c1", suggestionSource: "history" }),
      row("open", { suggestionSource: "llm" }),
    ]);
    expect(
      screen
        .getAllByRole("button", { name: /Make rule from/ })
        .map((b) => b.getAttribute("aria-label")),
    ).toEqual(["Make rule from Title ai"]);
  });

  it("shows an overridden hint when the category differs from the suggestion", () => {
    renderTable([row("r1", { categoryId: "c2" })]);
    expect(screen.getByText("overridden")).toBeTruthy();
  });
});

describe("StagedReviewTable skip", () => {
  it("offers Skip only on bank rows and calls onSkip with the row id", () => {
    const onSkip = vi.fn();
    renderTable(
      [row("file"), row("bank", { fromBank: true })],
      () => undefined,
      onSkip,
    );
    const skips = screen.getAllByRole("button", { name: "Skip" });
    expect(skips).toHaveLength(1);
    fireEvent.click(skips[0]);
    expect(onSkip).toHaveBeenCalledWith("bank");
  });
});

describe("acceptableIds", () => {
  const rows = [
    row("a", { suggestionConfidence: 0.95 }),
    row("b", { suggestionConfidence: 0.9 }),
    row("c", { suggestionConfidence: 0.89 }),
    row("d", { suggestionConfidence: 0.99, categoryId: "c1" }),
    // Manual override: never changed by a bulk accept.
    row("f", { suggestionConfidence: 0.99, categoryId: "c2" }),
    row("e", { suggestedCategoryId: null, suggestionConfidence: null }),
  ];

  it("includes uncategorised rows at or above the threshold", () => {
    expect(acceptableIds(rows, 0.9)).toEqual(["a", "b"]);
  });

  it("lowers the cutoff with the threshold", () => {
    expect(acceptableIds(rows, 0.5)).toEqual(["a", "b", "c"]);
  });
});
