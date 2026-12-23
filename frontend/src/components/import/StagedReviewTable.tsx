import { ArrowDownLeft, ArrowUpRight, Ban, Trash2 } from "lucide-react";
import { Category, StagedExpense } from "@/lib/api";
import { cn, formatCurrency, formatDate, fromMinorUnits } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

const HIGH_CONFIDENCE = 0.9;
const MEDIUM_CONFIDENCE = 0.6;

/**
 * Ids of uncategorised rows whose suggestion is at least `threshold` confident.
 * Rows the user already categorised (including overrides) are never bulk-changed.
 */
export function acceptableIds(
  rows: StagedExpense[],
  threshold: number,
): string[] {
  return rows
    .filter(
      (row) =>
        row.suggestedCategoryId !== null &&
        row.suggestionConfidence !== null &&
        row.suggestionConfidence >= threshold &&
        !row.categoryId,
    )
    .map((row) => row.id);
}

function confidenceClass(confidence: number): string {
  if (confidence >= HIGH_CONFIDENCE) {
    return "bg-emerald-500/15 text-emerald-600 border-emerald-500/30";
  }
  if (confidence >= MEDIUM_CONFIDENCE) {
    return "bg-amber-500/15 text-amber-600 border-amber-500/30";
  }
  return "bg-rose-500/15 text-rose-600 border-rose-500/30";
}

interface SuggestionCellProps {
  staged: StagedExpense;
  categories: Category[];
  onAccept: (id: string) => void;
  onMakeRule: (id: string) => void;
}

function SuggestionCell({
  staged,
  categories,
  onAccept,
  onMakeRule,
}: SuggestionCellProps) {
  const suggested = categories.find((c) => c.id === staged.suggestedCategoryId);
  if (!suggested) {
    return null;
  }
  const confidence = staged.suggestionConfidence ?? 0;
  const differs = (staged.categoryId ?? null) !== suggested.id;
  const overridden = differs && !!staged.categoryId;
  const canMakeRule = staged.suggestionSource === "llm" && !differs;

  return (
    <div
      className="flex items-center gap-2 min-w-[200px]"
      title={staged.suggestionReason ?? undefined}
    >
      <div className="space-y-0.5">
        <div className="flex items-center gap-2 text-sm">
          <span
            className="w-3 h-3 rounded-full"
            style={{ backgroundColor: suggested.color }}
          />
          <span>{suggested.name}</span>
          <Badge
            variant="outline"
            data-testid={`confidence-${staged.id}`}
            className={cn("text-xs", confidenceClass(confidence))}
          >
            {Math.round(confidence * 100)}%
          </Badge>
        </div>
        {staged.suggestionReason && (
          <p className="text-xs text-muted-foreground max-w-[220px] truncate">
            {staged.suggestionReason}
          </p>
        )}
        {overridden && (
          <p className="text-xs text-muted-foreground italic">overridden</p>
        )}
      </div>
      {differs && (
        <Button
          variant="outline"
          size="sm"
          aria-label={`Accept suggestion for ${staged.title}`}
          onClick={() => {
            onAccept(staged.id);
          }}
        >
          Accept
        </Button>
      )}
      {canMakeRule && (
        <Button
          variant="ghost"
          size="sm"
          aria-label={`Make rule from ${staged.title}`}
          onClick={() => {
            onMakeRule(staged.id);
          }}
        >
          Make rule
        </Button>
      )}
    </div>
  );
}

interface StagedReviewTableProps {
  rows: StagedExpense[];
  categories: Category[];
  selected: Set<string>;
  onToggle: (id: string) => void;
  onToggleAll: () => void;
  onCategoryChange: (id: string, categoryId: string) => void;
  onNotesChange: (id: string, value: string) => void;
  onIsSharedChange: (id: string, isShared: boolean) => void;
  onCollectToMeChange: (id: string, value: string) => void;
  onCollectFromMeChange: (id: string, value: string) => void;
  onDelete: (id: string) => void;
  onSkip: (id: string) => void;
  onAccept: (id: string) => void;
  onMakeRule: (id: string) => void;
}

export function StagedReviewTable({
  rows,
  categories,
  selected,
  onToggle,
  onToggleAll,
  onCategoryChange,
  onNotesChange,
  onIsSharedChange,
  onCollectToMeChange,
  onCollectFromMeChange,
  onDelete,
  onSkip,
  onAccept,
  onMakeRule,
}: StagedReviewTableProps) {
  if (rows.length === 0) {
    return (
      <div className="p-8 text-center text-muted-foreground">
        No transactions to review
      </div>
    );
  }

  return (
    <div className="overflow-x-auto">
      <table className="w-full">
        <thead>
          <tr className="border-b bg-muted/50">
            <th className="p-3 w-10">
              <Checkbox
                checked={selected.size === rows.length}
                onCheckedChange={onToggleAll}
              />
            </th>
            <th className="p-3 text-left text-sm font-medium text-muted-foreground">
              Index
            </th>
            <th className="p-3 text-left text-sm font-medium text-muted-foreground">
              Date
            </th>
            <th className="p-3 text-left text-sm font-medium text-muted-foreground">
              Title
            </th>
            <th className="p-3 text-left text-sm font-medium text-muted-foreground">
              Source
            </th>
            <th className="p-3 text-left text-sm font-medium text-muted-foreground">
              Category
            </th>
            <th className="p-3 text-left text-sm font-medium text-muted-foreground">
              Suggestion
            </th>
            <th className="p-3 text-left text-sm font-medium text-muted-foreground">
              Notes
            </th>
            <th
              className="p-3 text-center text-sm font-medium text-muted-foreground"
              title="Joint expense"
            >
              Shared
            </th>
            <th
              className="p-3 text-center text-sm font-medium text-muted-foreground"
              title="They owe me"
            >
              <span className="flex items-center gap-1 justify-center">
                <ArrowDownLeft className="h-3 w-3 text-emerald-500" />
                Collect
              </span>
            </th>
            <th
              className="p-3 text-center text-sm font-medium text-muted-foreground"
              title="I owe them"
            >
              <span className="flex items-center gap-1 justify-center">
                <ArrowUpRight className="h-3 w-3 text-rose-500" />
                Pay
              </span>
            </th>
            <th className="p-3 text-right text-sm font-medium text-muted-foreground">
              Amount
            </th>
            <th className="p-3 w-10"></th>
          </tr>
        </thead>
        <tbody>
          {rows.map((staged) => (
            <tr
              key={staged.id}
              className="border-b last:border-0 hover:bg-muted/30"
            >
              <td className="p-3">
                <Checkbox
                  checked={selected.has(staged.id)}
                  onCheckedChange={() => {
                    onToggle(staged.id);
                  }}
                />
              </td>
              <td className="p-3 text-sm tabular-nums">{staged.sortIndex}</td>
              <td className="p-3 text-sm tabular-nums whitespace-nowrap">
                {formatDate(staged.date)}
              </td>
              <td className="p-3">
                <div className="font-medium min-w-[200px]">{staged.title}</div>
              </td>
              <td className="p-3">
                {staged.source && (
                  <Badge variant="outline" className="text-xs">
                    {staged.source}
                  </Badge>
                )}
              </td>
              <td className="p-3">
                <Select
                  value={staged.categoryId || "uncategorized"}
                  onValueChange={(value) => {
                    onCategoryChange(staged.id, value);
                  }}
                >
                  <SelectTrigger className="w-[130px]">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="uncategorized">Uncategorized</SelectItem>
                    {categories.map((cat) => (
                      <SelectItem key={cat.id} value={cat.id}>
                        <span className="flex items-center gap-2">
                          <span
                            className="w-3 h-3 rounded-full"
                            style={{ backgroundColor: cat.color }}
                          />
                          {cat.name}
                        </span>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </td>
              <td className="p-3">
                <SuggestionCell
                  staged={staged}
                  categories={categories}
                  onAccept={onAccept}
                  onMakeRule={onMakeRule}
                />
              </td>
              <td className="p-3">
                <Input
                  className="w-[100px] h-8 text-xs"
                  placeholder="Notes..."
                  defaultValue={staged.notes || ""}
                  onBlur={(e) => {
                    onNotesChange(staged.id, e.target.value);
                  }}
                />
              </td>
              <td className="p-3 text-center">
                <Checkbox
                  checked={staged.isShared}
                  onCheckedChange={(checked) => {
                    onIsSharedChange(staged.id, !!checked);
                  }}
                />
              </td>
              <td className="p-3">
                <Input
                  type="number"
                  step="0.01"
                  min="0"
                  className="w-[80px] h-8 text-xs text-center"
                  placeholder="0"
                  defaultValue={fromMinorUnits(staged.collectToMe) || ""}
                  onBlur={(e) => {
                    onCollectToMeChange(staged.id, e.target.value);
                  }}
                />
              </td>
              <td className="p-3">
                <Input
                  type="number"
                  step="0.01"
                  min="0"
                  className="w-[80px] h-8 text-xs text-center"
                  placeholder="0"
                  defaultValue={fromMinorUnits(staged.collectFromMe) || ""}
                  onBlur={(e) => {
                    onCollectFromMeChange(staged.id, e.target.value);
                  }}
                />
              </td>
              <td
                className={`p-3 text-right font-medium tabular-nums ${
                  staged.amount < 0 ? "text-rose-500" : "text-emerald-500"
                }`}
              >
                {formatCurrency(staged.amount)}
              </td>
              <td className="p-3 whitespace-nowrap">
                <Button
                  variant="ghost"
                  size="icon"
                  title={
                    staged.fromBank
                      ? "Remove for now (the next sync brings it back)"
                      : "Remove"
                  }
                  aria-label="Remove"
                  onClick={() => {
                    onDelete(staged.id);
                  }}
                >
                  <Trash2 className="h-4 w-4 text-muted-foreground" />
                </Button>
                {staged.fromBank && (
                  <Button
                    variant="ghost"
                    size="icon"
                    title="Skip: never import this bank transaction"
                    aria-label="Skip"
                    onClick={() => {
                      onSkip(staged.id);
                    }}
                  >
                    <Ban className="h-4 w-4 text-muted-foreground" />
                  </Button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
