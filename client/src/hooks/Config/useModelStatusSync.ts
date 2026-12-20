import { useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { QueryKeys, applyModelStatus, dataService } from 'librechat-data-provider';
import type { TModelStatusReport, TStartupConfig } from 'librechat-data-provider';

/** How often the picker's model states are read again while the page is open. */
export const MODEL_STATUS_INTERVAL_MS = 30_000;
/** States older than this show as unknown: what the page cannot read now, it does not know. */
export const MODEL_STATUS_STALE_MS = 300_000;
const NO_REPORT: TModelStatusReport = { models: {} };

/**
 * Keeps each picker entry's state (ready, at its limit until, unknown) current: the
 * server's report is read every 30 s and when the window gets focus, and put on the
 * cached startup config's model specs, so the picker, its groups and the spec a new chat
 * starts on all read it from the one list.
 */
export default function useModelStatusSync(isAuthenticated: boolean) {
  const queryClient = useQueryClient();
  const { data, dataUpdatedAt, errorUpdatedAt } = useQuery<TModelStatusReport>(
    [QueryKeys.modelStatus],
    () => dataService.getModelStatus(),
    {
      enabled: isAuthenticated,
      refetchInterval: MODEL_STATUS_INTERVAL_MS,
      refetchOnWindowFocus: true,
      refetchOnReconnect: true,
      staleTime: 0,
      retry: false,
    },
  );

  useEffect(() => {
    if (!data) {
      return;
    }
    const report = errorUpdatedAt - dataUpdatedAt > MODEL_STATUS_STALE_MS ? NO_REPORT : data;
    queryClient.setQueriesData<TStartupConfig | undefined>([QueryKeys.startupConfig], (config) => {
      if (!config?.modelSpecs?.list?.length) {
        return config;
      }
      const next = applyModelStatus(config.modelSpecs, report);
      const same = next.list.every((spec, i) => {
        const was = config.modelSpecs?.list[i];
        return (
          was != null &&
          was.default === spec.default &&
          was.status?.state === spec.status?.state &&
          was.status?.until === spec.status?.until &&
          was.status?.reason === spec.status?.reason
        );
      });
      // An unchanged answer keeps the cached object, so nothing reading the config re-renders.
      return same ? config : { ...config, modelSpecs: next };
    });
  }, [data, dataUpdatedAt, errorUpdatedAt, queryClient]);
}
