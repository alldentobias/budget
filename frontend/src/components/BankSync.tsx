import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Landmark, RefreshCw } from "lucide-react";
import { BankConnection, bankApi } from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { toast } from "@/components/ui/use-toast";

const NOT_SYNCED = "__none__";
const RENEW_WARNING_DAYS = 14;

function daysLeft(validUntil: string | null): number | null {
  if (!validUntil) return null;
  return Math.floor((new Date(validUntil).getTime() - Date.now()) / 86_400_000);
}

export function BankSync() {
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const [bank, setBank] = useState("");

  const { data: status } = useQuery({
    queryKey: ["bank-status"],
    queryFn: bankApi.getStatus,
  });

  const { data: banks = [] } = useQuery({
    queryKey: ["bank-aspsps"],
    queryFn: bankApi.getBanks,
    enabled: status?.configured === true,
  });

  // The backend callback redirects here with ?bank=connected or ?bank=error.
  useEffect(() => {
    const result = searchParams.get("bank");
    if (!result) return;
    toast(
      result === "connected"
        ? { title: "Bank connected. Choose a source for each account." }
        : { title: "Bank connection failed", variant: "destructive" },
    );
    searchParams.delete("bank");
    setSearchParams(searchParams, { replace: true });
  }, [searchParams, setSearchParams]);

  const connectMutation = useMutation({
    mutationFn: bankApi.connect,
    onSuccess: ({ url }) => {
      window.location.href = url;
    },
    onError: (error: Error) =>
      toast({ title: error.message, variant: "destructive" }),
  });

  const updateMutation = useMutation({
    mutationFn: ({
      id,
      update,
    }: {
      id: string;
      update: { source?: string | null; syncFrom?: string | null };
    }) => bankApi.updateAccount(id, update),
    onSuccess: () =>
      void queryClient.invalidateQueries({ queryKey: ["bank-status"] }),
    onError: (error: Error) =>
      toast({ title: error.message, variant: "destructive" }),
  });

  const syncMutation = useMutation({
    mutationFn: bankApi.sync,
    onSuccess: (result) => {
      void queryClient.invalidateQueries({ queryKey: ["bank-status"] });
      void queryClient.invalidateQueries({
        queryKey: ["staged-expenses-summary"],
      });
      void queryClient.invalidateQueries({ queryKey: ["staged-expenses"] });
      toast({
        title:
          `${result.staged} new transactions staged from ${result.accounts} accounts` +
          (result.skipped > 0
            ? ` (${result.skipped} synced recently, skipped)`
            : ""),
        description:
          result.errors.join("\n") ||
          (result.suggested > 0
            ? `${result.suggested} have a suggested category. Review them on the Import page.`
            : "Review them on the Import page."),
        variant: result.errors.length > 0 ? "destructive" : "default",
      });
    },
    onError: (error: Error) =>
      toast({ title: error.message, variant: "destructive" }),
  });

  if (!status) return null;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Bank Sync</CardTitle>
        <CardDescription>
          Fetch transactions from your bank with Enable Banking. New
          transactions go to the Import page for review.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {!status.configured ? (
          <p className="text-sm text-muted-foreground">
            Bank sync is not configured on the server. See the README (Enable
            Banking).
          </p>
        ) : (
          <>
            <div className="flex gap-3">
              <Select value={bank} onValueChange={setBank}>
                <SelectTrigger className="flex-1">
                  <SelectValue placeholder="Choose a bank" />
                </SelectTrigger>
                <SelectContent>
                  {banks.map((b) => (
                    <SelectItem key={b.name} value={b.name}>
                      {b.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Button
                onClick={() => {
                  connectMutation.mutate(bank);
                }}
                disabled={!bank || connectMutation.isPending}
              >
                <Landmark className="h-4 w-4 mr-2" />
                Connect bank
              </Button>
            </div>

            {status.connections.map((conn) => (
              <ConnectionRow
                key={conn.id}
                connection={conn}
                sources={status.sources}
                onReconnect={() => {
                  connectMutation.mutate(conn.aspspName);
                }}
                onUpdate={(id, update) => {
                  updateMutation.mutate({ id, update });
                }}
              />
            ))}

            {status.connections.length > 0 && (
              <Button
                variant="outline"
                onClick={() => {
                  syncMutation.mutate();
                }}
                disabled={syncMutation.isPending}
              >
                <RefreshCw
                  className={`h-4 w-4 mr-2 ${syncMutation.isPending ? "animate-spin" : ""}`}
                />
                Sync now
              </Button>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}

function ConnectionRow({
  connection,
  sources,
  onReconnect,
  onUpdate,
}: {
  connection: BankConnection;
  sources: string[];
  onReconnect: () => void;
  onUpdate: (
    id: string,
    update: { source?: string | null; syncFrom?: string | null },
  ) => void;
}) {
  const days = daysLeft(connection.validUntil);
  const expired =
    connection.status === "expired" || (days !== null && days < 0);
  const renewSoon = !expired && days !== null && days <= RENEW_WARNING_DAYS;

  return (
    <div className="rounded-lg bg-muted/50 p-3 space-y-3">
      <div className="flex items-center justify-between gap-3">
        <div>
          <p className="font-medium">{connection.aspspName}</p>
          <p className="text-sm text-muted-foreground">
            {connection.validUntil
              ? `Consent valid until ${new Date(connection.validUntil).toLocaleDateString()}`
              : "Consent expiry unknown"}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {expired ? (
            <Badge variant="destructive">Expired</Badge>
          ) : renewSoon ? (
            <Badge variant="secondary">Renew soon</Badge>
          ) : (
            <Badge>Connected</Badge>
          )}
          {(expired || renewSoon) && (
            <Button size="sm" variant="outline" onClick={onReconnect}>
              Reconnect
            </Button>
          )}
        </div>
      </div>

      {connection.accounts.map((account) => (
        <div
          key={account.id}
          className="grid grid-cols-1 sm:grid-cols-[1fr_12rem_10rem] gap-2 items-center"
        >
          <div className="text-sm">
            <p>{account.name ?? "Account"}</p>
            <p className="text-muted-foreground">
              {account.lastSyncedAt
                ? `Last sync ${new Date(account.lastSyncedAt).toLocaleString()}`
                : "Not synced yet"}
            </p>
          </div>
          <Select
            value={account.source ?? NOT_SYNCED}
            onValueChange={(value) => {
              onUpdate(account.id, {
                source: value === NOT_SYNCED ? null : value,
              });
            }}
          >
            <SelectTrigger
              aria-label={`Source for ${account.name ?? "account"}`}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={NOT_SYNCED}>Do not sync</SelectItem>
              {sources.map((source) => (
                <SelectItem key={source} value={source}>
                  {source}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Input
            type="date"
            aria-label={`Import from date for ${account.name ?? "account"}`}
            title="Import transactions from this date (the day after your last file import)"
            defaultValue={account.syncFrom ?? ""}
            onBlur={(e) => {
              if (e.target.value && e.target.value !== account.syncFrom) {
                onUpdate(account.id, { syncFrom: e.target.value });
              }
            }}
          />
        </div>
      ))}
    </div>
  );
}
