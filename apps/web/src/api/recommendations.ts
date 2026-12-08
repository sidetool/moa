import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import type { RecommendationsResponse } from "@moa/shared";
import { api } from "../lib/api";

export const recommendationsKey = ["recommendations"] as const;

/** Profile-based picks. The server owns history, matching and kids rules; the client only shows them. */
export const recommendationQuery = (profileId: string) => queryOptions({
  queryKey: [...recommendationsKey, profileId] as const,
  queryFn: ({ signal }) => api<RecommendationsResponse>("/recommendations", { signal, profileId }),
  staleTime: 0,
  refetchInterval: query => query.state.data?.refreshAfterMs ?? false,
  retry: false
});

export const useRecommendations = (profileId: string, enabled: boolean) => useQuery({ ...recommendationQuery(profileId), enabled });

const dismissalPath = (key: string) => `/recommendations/dismissals/${encodeURIComponent(key)}`;
export const dismissRecommendation = (profileId: string, key: string) => api<void>(dismissalPath(key), { method: "PUT", body: {}, profileId });
export const undoDismissRecommendation = (profileId: string, key: string) => api<void>(dismissalPath(key), { method: "DELETE", profileId });

export function useResetDismissals() {
  const client = useQueryClient();
  return async () => {
    await api<void>("/recommendations/dismissals", { method: "DELETE" });
    await client.invalidateQueries({ queryKey: recommendationsKey });
  };
}

/** Only in-app destinations; anything else falls back to a title search. */
export function recommendationTarget(href: string, title: string) {
  return href.startsWith("/") && !href.startsWith("//") && !href.startsWith("/\\") ? href : `/search?q=${encodeURIComponent(title)}`;
}
