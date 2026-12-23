import { useCallback, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useDropzone } from "react-dropzone";
import {
  AlertTriangle,
  Calendar,
  Check,
  FileText,
  Sparkles,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { categoriesApi, importApi, rulesApi } from "@/lib/api";
import {
  formatCurrency,
  formatDate,
  getMonthName,
  getYearMonth,
  parseYearMonth,
  toMinorUnits,
} from "@/lib/utils";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { toast } from "@/components/ui/use-toast";
import {
  acceptableIds,
  StagedReviewTable,
} from "@/components/import/StagedReviewTable";

type Step = "upload" | "review" | "done";

export function ImportPage() {
  const queryClient = useQueryClient();
  const [step, setStep] = useState<Step>("upload");
  const [selectedExtractor, setSelectedExtractor] = useState<string>("");
  const [uploadedFile, setUploadedFile] = useState<File | null>(null);
  const [importResult, setImportResult] = useState<{
    staged: number;
    duplicates: number;
    filteredByMonth?: number;
  } | null>(null);
  const [targetYearMonth, setTargetYearMonth] =
    useState<number>(getYearMonth());
  const [selectedStaged, setSelectedStaged] = useState<Set<string>>(new Set());

  // Queries
  const { data: extractorsData } = useQuery({
    queryKey: ["extractors"],
    queryFn: importApi.getExtractors,
  });

  const { data: categories = [] } = useQuery({
    queryKey: ["categories"],
    queryFn: categoriesApi.getAll,
  });

  // Check for existing staged expenses across all months (even on upload step)
  const { data: stagedSummary = [] } = useQuery({
    queryKey: ["staged-expenses-summary"],
    queryFn: importApi.getStagedSummary,
    enabled: step === "upload",
  });

  // Find if there are staged expenses for any month
  // Bank sync stages rows in the month of each booking, so several months can be pending.
  const stagedMonths = [...stagedSummary].sort(
    (a, b) => a.yearMonth - b.yearMonth,
  );

  const { data: stagedExpenses = [], refetch: refetchStaged } = useQuery({
    queryKey: ["staged-expenses", targetYearMonth],
    queryFn: () => importApi.getStaged(targetYearMonth),
    enabled: step === "review",
  });

  // Mutations
  const uploadMutation = useMutation({
    mutationFn: ({
      file,
      extractor,
      yearMonth,
    }: {
      file: File;
      extractor: string;
      yearMonth: number;
    }) => importApi.upload(file, extractor, yearMonth),
    onSuccess: (result) => {
      setImportResult({
        staged: result.staged,
        duplicates: result.duplicates,
        filteredByMonth: (result as any).filteredByMonth || 0,
      });
      setStep("review");
      refetchStaged();
      toast({ title: "File processed successfully!" });
    },
    onError: (error) => {
      toast({
        title: "Upload failed",
        description:
          error instanceof Error ? error.message : "Please try again",
        variant: "destructive",
      });
    },
  });

  const updateStagedMutation = useMutation({
    mutationFn: ({
      id,
      update,
    }: {
      id: string;
      update: Parameters<typeof importApi.updateStaged>[1];
    }) => importApi.updateStaged(id, update),
    onMutate: async ({ id, update }) => {
      // Cancel any outgoing refetches
      await queryClient.cancelQueries({
        queryKey: ["staged-expenses", targetYearMonth],
      });

      // Snapshot the previous value
      const previousStaged = queryClient.getQueryData([
        "staged-expenses",
        targetYearMonth,
      ]);

      // Optimistically update the cache (preserves array order)
      queryClient.setQueryData(
        ["staged-expenses", targetYearMonth],
        (old: typeof stagedExpenses) =>
          old?.map((s) => (s.id === id ? { ...s, ...update } : s)),
      );

      return { previousStaged };
    },
    onError: (_err, _variables, context) => {
      // Rollback on error
      if (context?.previousStaged) {
        queryClient.setQueryData(
          ["staged-expenses", targetYearMonth],
          context.previousStaged,
        );
      }
    },
    // Don't refetch on success - optimistic update is sufficient
    // Only refetch on error (handled above by rollback)
  });

  const deleteStagedMutation = useMutation({
    mutationFn: importApi.deleteStaged,
    onSuccess: (_data, { skip }) => {
      refetchStaged();
      toast({ title: skip ? "Skipped for good" : "Removed from staging" });
    },
  });

  const commitMutation = useMutation({
    mutationFn: () => importApi.commit(targetYearMonth),
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: ["expenses"] });
      queryClient.invalidateQueries({ queryKey: ["expense-stats"] });
      setStep("done");
      toast({ title: `Committed ${result.committed} expenses!` });
    },
  });

  const analyzeMutation = useMutation({
    mutationFn: () => importApi.analyze(targetYearMonth),
    onSuccess: async (result) => {
      await refetchStaged();
      const notes: string[] = [];
      if (!result.llmEnabled) {
        notes.push(
          "AI is not configured, so only rules and history were used.",
        );
      }
      if (result.llmFailedBatches > 0) {
        notes.push(
          `The AI call failed for ${result.llmFailedBatches} batch(es); try again later.`,
        );
      }
      if (result.skippedPrivate > 0) {
        notes.push(
          `${result.skippedPrivate} private-looking transactions were not sent to the AI.`,
        );
      }
      toast({
        title: `Analyzed ${result.analyzed} transactions`,
        description: [
          `Rules ${result.byRule}, history ${result.byHistory}, AI ${result.byLlm}, unresolved ${result.unresolved}.`,
          ...notes,
        ].join(" "),
      });
    },
    onError: (error) => {
      toast({
        title: "Analysis failed",
        description:
          error instanceof Error ? error.message : "Please try again",
        variant: "destructive",
      });
    },
  });

  const acceptMutation = useMutation({
    mutationFn: (ids: string[]) => importApi.acceptSuggestions(ids),
    onSuccess: async (result) => {
      await refetchStaged();
      toast({ title: `Accepted ${result.accepted} suggestions` });
    },
    onError: (error) => {
      toast({
        title: "Accept failed",
        description:
          error instanceof Error ? error.message : "Please try again",
        variant: "destructive",
      });
    },
  });

  const makeRuleMutation = useMutation({
    mutationFn: (stagedId: string) => rulesApi.createFromStaged(stagedId),
    onSuccess: (rule) => {
      void queryClient.invalidateQueries({ queryKey: ["rules"] });
      toast({ title: `Rule created for "${rule.pattern}"` });
    },
    onError: (error) => {
      toast({
        title: "Could not create rule",
        description:
          error instanceof Error ? error.message : "Please try again",
        variant: "destructive",
      });
    },
  });

  const clearStagedMutation = useMutation({
    mutationFn: (yearMonth: number) => importApi.clearStaged(yearMonth),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["staged-expenses-summary"] });
      queryClient.invalidateQueries({ queryKey: ["staged-expenses"] });
      toast({ title: "Cleared staged expenses" });
    },
  });

  // Dropzone
  const onDrop = useCallback((acceptedFiles: File[]) => {
    if (acceptedFiles.length > 0) {
      setUploadedFile(acceptedFiles[0]);
    }
  }, []);

  const { getRootProps, getInputProps, isDragActive } = useDropzone({
    onDrop,
    accept: {
      "text/csv": [".csv"],
      "text/txt": [".txt"],
      "application/vnd.ms-excel": [".xls"],
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": [
        ".xlsx",
      ],
    },
    maxFiles: 1,
  });

  // Handlers
  const handleUpload = () => {
    if (!uploadedFile || !selectedExtractor) {
      toast({
        title: "Missing information",
        description: "Please select a file and extractor",
        variant: "destructive",
      });
      return;
    }
    uploadMutation.mutate({
      file: uploadedFile,
      extractor: selectedExtractor,
      yearMonth: targetYearMonth,
    });
  };

  const handleCategoryChange = (stagedId: string, categoryId: string) => {
    updateStagedMutation.mutate({
      id: stagedId,
      update: {
        categoryId: categoryId === "uncategorized" ? null : categoryId,
      },
    });
  };

  const handleBulkCategoryChange = (categoryId: string) => {
    const ids = Array.from(selectedStaged);
    ids.forEach((id) => {
      updateStagedMutation.mutate({
        id,
        update: {
          categoryId: categoryId === "uncategorized" ? null : categoryId,
        },
      });
    });
    setSelectedStaged(new Set());
  };

  const handleBulkDelete = () => {
    const ids = Array.from(selectedStaged);
    ids.forEach((id) => {
      deleteStagedMutation.mutate({ id });
    });
    setSelectedStaged(new Set());
  };

  // Update settlement amounts (input is in major units, convert to minor units)
  const handleCollectToMeChange = (stagedId: string, value: string) => {
    const majorUnits = parseFloat(value) || 0;
    updateStagedMutation.mutate({
      id: stagedId,
      update: { collectToMe: toMinorUnits(majorUnits) },
    });
  };

  const handleCollectFromMeChange = (stagedId: string, value: string) => {
    const majorUnits = parseFloat(value) || 0;
    updateStagedMutation.mutate({
      id: stagedId,
      update: { collectFromMe: toMinorUnits(majorUnits) },
    });
  };

  // Handle notes change
  const handleNotesChange = (stagedId: string, value: string) => {
    updateStagedMutation.mutate({
      id: stagedId,
      update: { notes: value || undefined },
    });
  };

  // Handle isShared toggle
  const handleIsSharedChange = (stagedId: string, isShared: boolean) => {
    updateStagedMutation.mutate({
      id: stagedId,
      update: { isShared },
    });
  };

  const nonDuplicateStaged = stagedExpenses.filter((s) => !s.isDuplicate);
  const duplicateStaged = stagedExpenses.filter((s) => s.isDuplicate);

  const acceptAllIds = acceptableIds(nonDuplicateStaged, 0.9);
  // Only uncategorised rows: a bulk action never overwrites a manual choice.
  const acceptSelectedIds = acceptableIds(
    nonDuplicateStaged.filter((s) => selectedStaged.has(s.id)),
    0,
  );

  const toggleSelectAll = () => {
    if (selectedStaged.size === nonDuplicateStaged.length) {
      setSelectedStaged(new Set());
    } else {
      setSelectedStaged(new Set(nonDuplicateStaged.map((s) => s.id)));
    }
  };

  const toggleStaged = (id: string) => {
    const newSelection = new Set(selectedStaged);
    if (newSelection.has(id)) {
      newSelection.delete(id);
    } else {
      newSelection.add(id);
    }
    setSelectedStaged(newSelection);
  };

  const { year, month } = parseYearMonth(targetYearMonth);

  // Generate month options (current month and 12 months back)
  const monthOptions = useMemo(() => {
    const options = [];
    const now = new Date();
    for (let i = 0; i < 13; i++) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const ym = d.getFullYear() * 100 + (d.getMonth() + 1);
      options.push({
        value: ym,
        label: `${getMonthName(d.getMonth() + 1)} ${d.getFullYear()}`,
      });
    }
    return options;
  }, []);

  return (
    <div className="space-y-6 animate-fade-in">
      <div>
        <h1 className="text-3xl font-bold tracking-tight">
          Import Transactions
        </h1>
        <p className="text-muted-foreground mt-1">
          Upload bank statements to import your transactions
        </p>
      </div>

      {/* Steps indicator */}
      <div className="flex items-center gap-4">
        <div
          className={cn(
            "flex items-center gap-2 px-3 py-1.5 rounded-full text-sm font-medium",
            step === "upload"
              ? "bg-primary text-primary-foreground"
              : "bg-muted text-muted-foreground",
          )}
        >
          <span className="w-5 h-5 rounded-full bg-current/20 flex items-center justify-center text-xs">
            1
          </span>
          Upload
        </div>
        <div className="h-px w-8 bg-border" />
        <div
          className={cn(
            "flex items-center gap-2 px-3 py-1.5 rounded-full text-sm font-medium",
            step === "review"
              ? "bg-primary text-primary-foreground"
              : "bg-muted text-muted-foreground",
          )}
        >
          <span className="w-5 h-5 rounded-full bg-current/20 flex items-center justify-center text-xs">
            2
          </span>
          Review & Categorize
        </div>
        <div className="h-px w-8 bg-border" />
        <div
          className={cn(
            "flex items-center gap-2 px-3 py-1.5 rounded-full text-sm font-medium",
            step === "done"
              ? "bg-primary text-primary-foreground"
              : "bg-muted text-muted-foreground",
          )}
        >
          <span className="w-5 h-5 rounded-full bg-current/20 flex items-center justify-center text-xs">
            3
          </span>
          Done
        </div>
      </div>

      {/* Upload Step */}
      {step === "upload" && (
        <div className="space-y-6">
          {/* Existing staged expenses prompt */}
          {stagedMonths.map((existingStaged) => (
            <Card
              key={existingStaged.yearMonth}
              className="border-primary/50 bg-primary/5"
            >
              <CardContent className="py-6">
                <div className="flex items-start gap-4">
                  <div className="w-12 h-12 rounded-full bg-primary/20 flex items-center justify-center flex-shrink-0">
                    <FileText className="h-6 w-6 text-primary" />
                  </div>
                  <div className="flex-1">
                    <h3 className="font-semibold text-lg">
                      You have {existingStaged.count} staged transaction
                      {existingStaged.count !== 1 ? "s" : ""}
                    </h3>
                    <p className="text-muted-foreground mt-1">
                      There are staged transactions for{" "}
                      {getMonthName(existingStaged.yearMonth % 100)}{" "}
                      {Math.floor(existingStaged.yearMonth / 100)}. Would you
                      like to continue reviewing them or start fresh?
                    </p>
                    <div className="flex gap-3 mt-4">
                      <Button
                        onClick={() => {
                          setTargetYearMonth(existingStaged.yearMonth);
                          setStep("review");
                        }}
                      >
                        Continue reviewing
                      </Button>
                      <Button
                        variant="outline"
                        onClick={() => {
                          clearStagedMutation.mutate(existingStaged.yearMonth);
                        }}
                        disabled={clearStagedMutation.isPending}
                      >
                        {clearStagedMutation.isPending
                          ? "Clearing..."
                          : "Start fresh"}
                      </Button>
                    </div>
                  </div>
                </div>
              </CardContent>
            </Card>
          ))}

          <div className="grid gap-6 lg:grid-cols-2">
            <Card>
              <CardHeader>
                <CardTitle>Upload File</CardTitle>
                <CardDescription>
                  Select a CSV or Excel file from your bank
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <div
                  {...getRootProps()}
                  className={cn(
                    "border-2 border-dashed rounded-lg p-8 text-center cursor-pointer transition-colors",
                    isDragActive
                      ? "border-primary bg-primary/5"
                      : "border-muted-foreground/25 hover:border-primary/50",
                  )}
                >
                  <input {...getInputProps()} />
                  <Upload className="h-10 w-10 mx-auto mb-4 text-muted-foreground" />
                  {uploadedFile ? (
                    <div className="flex items-center justify-center gap-2">
                      <FileText className="h-5 w-5 text-primary" />
                      <span className="font-medium">{uploadedFile.name}</span>
                    </div>
                  ) : isDragActive ? (
                    <p>Drop the file here...</p>
                  ) : (
                    <div>
                      <p className="font-medium">Drop your file here</p>
                      <p className="text-sm text-muted-foreground mt-1">
                        or click to browse
                      </p>
                    </div>
                  )}
                </div>

                <div className="space-y-2">
                  <label className="text-sm font-medium">
                    Extraction Script
                  </label>
                  <Select
                    value={selectedExtractor}
                    onValueChange={setSelectedExtractor}
                  >
                    <SelectTrigger>
                      <SelectValue placeholder="Select an extractor..." />
                    </SelectTrigger>
                    <SelectContent>
                      {extractorsData?.extractors.map((ext) => (
                        <SelectItem key={ext.name} value={ext.name}>
                          <div>
                            <div className="font-medium">{ext.name}</div>
                            <div className="text-xs text-muted-foreground">
                              {ext.description}
                            </div>
                          </div>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-2">
                  <label className="text-sm font-medium flex items-center gap-2">
                    <Calendar className="h-4 w-4" />
                    Import to Month
                  </label>
                  <Select
                    value={targetYearMonth.toString()}
                    onValueChange={(v) => {
                      setTargetYearMonth(parseInt(v));
                    }}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {monthOptions.map((opt) => (
                        <SelectItem
                          key={opt.value}
                          value={opt.value.toString()}
                        >
                          {opt.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <p className="text-xs text-muted-foreground">
                    Transactions not in this month will be filtered out
                  </p>
                </div>

                <Button
                  onClick={handleUpload}
                  disabled={
                    !uploadedFile ||
                    !selectedExtractor ||
                    uploadMutation.isPending
                  }
                  className="w-full"
                >
                  {uploadMutation.isPending ? "Processing..." : "Process File"}
                </Button>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle>Available Extractors</CardTitle>
                <CardDescription>
                  Choose the one that matches your bank's format
                </CardDescription>
              </CardHeader>
              <CardContent>
                <div className="space-y-3">
                  {extractorsData?.extractors.map((ext) => (
                    <div
                      key={ext.name}
                      className={cn(
                        "p-3 rounded-lg border cursor-pointer transition-colors",
                        selectedExtractor === ext.name
                          ? "border-primary bg-primary/5"
                          : "hover:bg-muted/50",
                      )}
                      onClick={() => {
                        setSelectedExtractor(ext.name);
                      }}
                    >
                      <div className="font-medium">{ext.name}</div>
                      <div className="text-sm text-muted-foreground">
                        {ext.description}
                      </div>
                      <div className="flex gap-1 mt-2">
                        {ext.supported_formats.map((format) => (
                          <Badge
                            key={format}
                            variant="secondary"
                            className="text-xs"
                          >
                            {format}
                          </Badge>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              </CardContent>
            </Card>
          </div>
        </div>
      )}

      {/* Review Step */}
      {step === "review" && (
        <div className="space-y-6">
          {importResult && (
            <Card className="bg-primary/5 border-primary/20">
              <CardContent className="py-4">
                <div className="flex items-center gap-4">
                  <Check className="h-8 w-8 text-primary" />
                  <div>
                    <p className="font-medium">
                      Extracted {importResult.staged} transactions for{" "}
                      {getMonthName(month)} {year}
                    </p>
                    <div className="text-sm text-muted-foreground space-y-0.5">
                      {importResult.duplicates > 0 && (
                        <p>
                          {importResult.duplicates} potential duplicates found
                        </p>
                      )}
                      {importResult.filteredByMonth &&
                        importResult.filteredByMonth > 0 && (
                          <p>
                            {importResult.filteredByMonth} transactions filtered
                            out (different month)
                          </p>
                        )}
                    </div>
                  </div>
                </div>
              </CardContent>
            </Card>
          )}

          {/* Toolbar */}
          <Card>
            <CardContent className="p-4">
              <div className="flex items-center justify-between flex-wrap gap-4">
                <div className="flex items-center gap-4">
                  <span className="text-sm text-muted-foreground">
                    Importing to: {getMonthName(month)} {year}
                  </span>
                </div>
                <div className="flex items-center gap-2 flex-wrap">
                  <Button
                    variant="outline"
                    onClick={() => {
                      analyzeMutation.mutate();
                    }}
                    disabled={
                      analyzeMutation.isPending ||
                      nonDuplicateStaged.length === 0
                    }
                  >
                    <Sparkles className="h-4 w-4 mr-2" />
                    {analyzeMutation.isPending
                      ? "Analyzing..."
                      : "Analyze with AI"}
                  </Button>
                  <Button
                    variant="outline"
                    onClick={() => {
                      acceptMutation.mutate(acceptAllIds);
                    }}
                    disabled={
                      acceptMutation.isPending || acceptAllIds.length === 0
                    }
                  >
                    Accept all ≥ 90%
                  </Button>
                  {selectedStaged.size > 0 && (
                    <>
                      <span className="text-sm text-muted-foreground">
                        {selectedStaged.size} selected
                      </span>
                      <Button
                        variant="outline"
                        onClick={() => {
                          acceptMutation.mutate(acceptSelectedIds, {
                            onSuccess: () => {
                              setSelectedStaged(new Set());
                            },
                          });
                        }}
                        disabled={
                          acceptMutation.isPending ||
                          acceptSelectedIds.length === 0
                        }
                      >
                        Accept selected
                      </Button>
                      <Select onValueChange={handleBulkCategoryChange}>
                        <SelectTrigger className="w-[150px]">
                          <SelectValue placeholder="Set category" />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="uncategorized">
                            Uncategorized
                          </SelectItem>
                          {categories.map((cat) => (
                            <SelectItem key={cat.id} value={cat.id}>
                              {cat.name}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      <Button
                        variant="destructive"
                        size="sm"
                        onClick={handleBulkDelete}
                      >
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    </>
                  )}
                  <Button
                    onClick={() => {
                      commitMutation.mutate();
                    }}
                    disabled={
                      commitMutation.isPending ||
                      nonDuplicateStaged.length === 0
                    }
                  >
                    {commitMutation.isPending
                      ? "Committing..."
                      : `Commit ${nonDuplicateStaged.length} Expenses`}
                  </Button>
                </div>
              </div>
            </CardContent>
          </Card>

          {/* Staged Transactions */}
          <Card>
            <CardHeader>
              <CardTitle>Staged Transactions</CardTitle>
              <CardDescription>
                Review and categorize before committing. Set notes, shared
                status, and settlement amounts.
              </CardDescription>
            </CardHeader>
            <CardContent className="p-0">
              <StagedReviewTable
                rows={nonDuplicateStaged}
                categories={categories}
                selected={selectedStaged}
                onToggle={toggleStaged}
                onToggleAll={toggleSelectAll}
                onCategoryChange={handleCategoryChange}
                onNotesChange={handleNotesChange}
                onIsSharedChange={handleIsSharedChange}
                onCollectToMeChange={handleCollectToMeChange}
                onCollectFromMeChange={handleCollectFromMeChange}
                onDelete={(id) => {
                  deleteStagedMutation.mutate({ id });
                }}
                onSkip={(id) => {
                  deleteStagedMutation.mutate({ id, skip: true });
                }}
                onAccept={(id) => {
                  acceptMutation.mutate([id]);
                }}
                onMakeRule={(id) => {
                  makeRuleMutation.mutate(id);
                }}
              />
            </CardContent>
          </Card>

          {/* Duplicates */}
          {duplicateStaged.length > 0 && (
            <Card className="border-amber-500/50">
              <CardHeader>
                <div className="flex items-center gap-2">
                  <AlertTriangle className="h-5 w-5 text-amber-500" />
                  <CardTitle>Potential Duplicates</CardTitle>
                </div>
                <CardDescription>
                  These transactions match existing expenses. They will not be
                  imported.
                </CardDescription>
              </CardHeader>
              <CardContent className="p-0">
                <div className="overflow-x-auto">
                  <table className="w-full">
                    <thead>
                      <tr className="border-b bg-muted/50">
                        <th className="p-3 text-left text-sm font-medium text-muted-foreground">
                          Date
                        </th>
                        <th className="p-3 text-left text-sm font-medium text-muted-foreground">
                          Title
                        </th>
                        <th className="p-3 text-left text-sm font-medium text-muted-foreground">
                          Source
                        </th>
                        <th className="p-3 text-right text-sm font-medium text-muted-foreground">
                          Amount
                        </th>
                        <th className="p-3 w-10"></th>
                      </tr>
                    </thead>
                    <tbody>
                      {duplicateStaged.map((staged) => (
                        <tr
                          key={staged.id}
                          className="border-b last:border-0 opacity-60"
                        >
                          <td className="p-3 text-sm tabular-nums">
                            {formatDate(staged.date)}
                          </td>
                          <td className="p-3">
                            <div className="font-medium min-w-[200px]">
                              {staged.title}
                            </div>
                          </td>
                          <td className="p-3">
                            {staged.source && (
                              <Badge variant="outline" className="text-xs">
                                {staged.source}
                              </Badge>
                            )}
                          </td>
                          <td className="p-3 text-right font-medium tabular-nums">
                            {formatCurrency(staged.amount)}
                          </td>
                          <td className="p-3">
                            <Button
                              variant="ghost"
                              size="icon"
                              onClick={() => {
                                deleteStagedMutation.mutate({ id: staged.id });
                              }}
                            >
                              <X className="h-4 w-4 text-muted-foreground" />
                            </Button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </CardContent>
            </Card>
          )}

          <div className="flex justify-between">
            <Button
              variant="outline"
              onClick={() => {
                setStep("upload");
              }}
            >
              Back to Upload
            </Button>
          </div>
        </div>
      )}

      {/* Done Step */}
      {step === "done" && (
        <Card className="max-w-md mx-auto text-center">
          <CardContent className="py-12">
            <div className="w-16 h-16 rounded-full bg-primary/20 flex items-center justify-center mx-auto mb-6">
              <Check className="h-8 w-8 text-primary" />
            </div>
            <h2 className="text-2xl font-bold mb-2">Import Complete!</h2>
            <p className="text-muted-foreground mb-6">
              Your transactions have been added to your monthly expenses.
            </p>
            <div className="flex gap-4 justify-center">
              <Button
                variant="outline"
                onClick={() => {
                  setStep("upload");
                  setUploadedFile(null);
                  setImportResult(null);
                }}
              >
                Import More
              </Button>
              <Button onClick={() => (window.location.href = "/monthly")}>
                View Monthly
              </Button>
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
