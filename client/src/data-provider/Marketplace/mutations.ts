import { v4 as uuid } from 'uuid';
import { QueryKeys, dataService } from 'librechat-data-provider';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { TListingInstall, TReportListingRequest } from 'librechat-data-provider';
import type { QueryClient } from '@tanstack/react-query';

/** Everything an install, update or uninstall can change: the listing views and the copy it made. */
export function invalidate(queryClient: QueryClient, id: string) {
  const keys = [
    [QueryKeys.listings],
    [QueryKeys.listing],
    [QueryKeys.promotedListings],
    [QueryKeys.listingInstall, id],
    [QueryKeys.agents],
    [QueryKeys.marketplaceAgents],
    [QueryKeys.skills],
    [QueryKeys.skillStates],
    [QueryKeys.mcpServers],
    [QueryKeys.agent],
    [QueryKeys.mcpTools],
    [QueryKeys.promptGroups],
    [QueryKeys.allPromptGroups],
  ];
  return Promise.all(keys.map((queryKey) => queryClient.invalidateQueries(queryKey)));
}

/** A fresh key per click: a retry of the same request makes no second copy, a new click may. */
export const useInstallListingMutation = () => {
  const queryClient = useQueryClient();
  return useMutation(
    ({ id, idempotencyKey }: { id: string; idempotencyKey?: string }) =>
      dataService.installListing(id, { idempotencyKey: idempotencyKey ?? uuid() }),
    {
      onSuccess: (data: TListingInstall, { id }) => {
        queryClient.setQueryData([QueryKeys.listingInstall, id], data);
        return invalidate(queryClient, id);
      },
    },
  );
};

export const useUninstallListingMutation = () => {
  const queryClient = useQueryClient();
  return useMutation(
    ({ id, deleteCopy }: { id: string; deleteCopy?: boolean }) =>
      dataService.uninstallListing(id, { deleteCopy: deleteCopy === true }),
    { onSuccess: (_data, { id }) => invalidate(queryClient, id) },
  );
};

export const useUpdateListingInstallMutation = () => {
  const queryClient = useQueryClient();
  return useMutation(({ id }: { id: string }) => dataService.updateListingInstall(id), {
    onSuccess: (data: TListingInstall, { id }) => {
      queryClient.setQueryData([QueryKeys.listingInstall, id], data);
      return invalidate(queryClient, id);
    },
  });
};

export const useReportListingMutation = () =>
  useMutation(({ id, ...body }: { id: string } & TReportListingRequest) =>
    dataService.reportListing(id, body),
  );
