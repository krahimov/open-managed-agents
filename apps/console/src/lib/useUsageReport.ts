import { useMemo } from "react";

import type { UsageReport } from "../pages/usage/parts";
import { dayKeysBetween, usageWindow } from "./usage-window";
import { useApiQuery } from "./useApiQuery";

const PATH = "/v1/usage";
const PREVIOUS_FRESH_FOR = 5 * 60_000;

/**
 * The usage report for the last `days` days, and the one for the period of
 * the same length before it. Every read (first load, poll, refresh) asks for
 * the window as it is at that moment; `dayKeys` are the days the report on
 * screen covers, so a chart and its numbers always agree.
 */
export function useUsageReport(days: number, opts: { enabled: boolean; refetchInterval?: number; staleTime?: number }) {
  const path = opts.enabled ? PATH : null;
  const current = useApiQuery<UsageReport>(path, useMemo(() => ({ window: `${days}d` }), [days]), {
    requestParams: () => usageWindow(days).params,
    refetchInterval: opts.refetchInterval,
    staleTime: opts.staleTime,
  });
  const previous = useApiQuery<UsageReport>(path, useMemo(() => ({ window: `${days}d before` }), [days]), {
    requestParams: () => usageWindow(days).previousParams,
    // A page that polls keeps the baseline moving too, only less often.
    refetchInterval: opts.refetchInterval ? PREVIOUS_FRESH_FOR : undefined,
    staleTime: PREVIOUS_FRESH_FOR,
  });
  const range = current.data?.range;
  const dayKeys = useMemo(() => (range ? dayKeysBetween(range.since, range.until) : usageWindow(days).dayKeys), [range, days]);
  return { current, previous, dayKeys };
}
