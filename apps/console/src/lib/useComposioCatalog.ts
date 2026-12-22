import { useEffect, useMemo, useState } from "react";
import { useInfiniteQuery, type InfiniteData } from "@tanstack/react-query";

import { useApi } from "./api";
import {
  COMPOSIO_MANAGED_AGENT_INTEGRATIONS,
  composioEntriesFromCatalog,
  filterComposioEntries,
  type ComposioIntegrationEntry,
  type ComposioToolkitCatalogResponse,
} from "./composio-integrations";
import { buildUrl } from "./useApiQuery";

const PATH = "/v1/composio/toolkits";
const PAGE_SIZE = 500;
const SEARCH_DELAY = 300;

export interface ComposioCatalog {
  entries: ComposioIntegrationEntry[];
  /** How many apps match in the whole catalog, loaded or not. */
  total: number;
  /** Category names, from the apps read so far. */
  categories: string[];
  hasMore: boolean;
  loadMore: () => void;
  isLoadingMore: boolean;
  /** Nothing to show yet, and an answer is on its way. */
  isLoading: boolean;
  error: Error | null;
  retry: () => void;
}

/**
 * The Composio catalog, a page at a time. It holds thousands of apps, so the
 * search and the category are the server's to answer: narrowing only what was
 * loaded would say "No apps match" about an app on a later page. While an
 * answer is on its way, what is already here is narrowed in place.
 */
export function useComposioCatalog({ enabled, search, category = "" }: { enabled: boolean; search: string; category?: string }): ComposioCatalog {
  const { api } = useApi();
  const wanted = search.trim();
  const [q, setQ] = useState(wanted);
  useEffect(() => {
    const timer = window.setTimeout(() => setQ(wanted), wanted ? SEARCH_DELAY : 0);
    return () => window.clearTimeout(timer);
  }, [wanted]);

  const read = (filters: { q?: string; category?: string }) => ({
    queryKey: [PATH, filters],
    queryFn: ({ pageParam, signal }: { pageParam: string | undefined; signal: AbortSignal }) =>
      api<ComposioToolkitCatalogResponse>(buildUrl(PATH, { limit: String(PAGE_SIZE), ...filters, cursor: pageParam }), { signal, silentErrors: true }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last: ComposioToolkitCatalogResponse) => last.next_cursor || undefined,
  });
  const all = useInfiniteQuery({ ...read({}), enabled });
  const allItems = useMemo(() => itemsOf(all.data), [all.data]);

  // The server filters by a category's id; the apps we list ourselves have
  // only a name, and so has a category that no catalog app belongs to.
  const categoryIds = useMemo(() => {
    const ids = new Map<string, string | undefined>();
    for (const item of allItems) {
      const first = item.meta?.categories?.[0];
      if (first?.name) ids.set(first.name, ids.get(first.name) ?? first.id);
    }
    for (const app of COMPOSIO_MANAGED_AGENT_INTEGRATIONS) if (!ids.has(app.category)) ids.set(app.category, undefined);
    return ids;
  }, [allItems]);
  const categoryId = category ? categoryIds.get(category) : undefined;

  const asksServer = !!q || !!categoryId;
  const narrowed = useInfiniteQuery({ ...read({ q: q || undefined, category: categoryId }), enabled: enabled && asksServer });
  const source = asksServer ? narrowed : all;
  const settled = !enabled || (q === wanted && !source.isPending);

  const entries = useMemo(() => {
    const inCategory = (list: ComposioIntegrationEntry[]) => (category ? list.filter((e) => e.category === category) : list);
    if (asksServer && q === wanted && narrowed.data) {
      const own = inCategory(filterComposioEntries(COMPOSIO_MANAGED_AGENT_INTEGRATIONS, q));
      const found = composioEntriesFromCatalog({ items: itemsOf(narrowed.data) }, own);
      // An app can be in several categories: the one asked for is the one it is shown under.
      return categoryId ? found.map((e) => ({ ...e, category })) : inCategory(found);
    }
    return inCategory(filterComposioEntries(composioEntriesFromCatalog({ items: allItems }), wanted));
  }, [allItems, asksServer, category, categoryId, narrowed.data, q, wanted]);

  const hasMore = enabled && settled && !!source.hasNextPage;
  const total = hasMore ? Math.max(entries.length, source.data?.pages[0]?.total_items ?? 0) : entries.length;
  return {
    entries,
    total,
    categories: useMemo(() => [...categoryIds.keys()], [categoryIds]),
    hasMore,
    loadMore: () => void source.fetchNextPage(),
    isLoadingMore: source.isFetchingNextPage,
    isLoading: enabled && (all.isPending || (!settled && entries.length === 0)),
    error: enabled ? (source.error ?? all.error) : null,
    retry: () => {
      if (source.isFetchNextPageError) void source.fetchNextPage();
      else void source.refetch();
      if (source !== all && all.error) void all.refetch();
    },
  };
}

function itemsOf(data: InfiniteData<ComposioToolkitCatalogResponse> | undefined) {
  return data?.pages.flatMap((page) => page.items ?? []) ?? [];
}
