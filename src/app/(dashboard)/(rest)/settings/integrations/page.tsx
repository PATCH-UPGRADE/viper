import {
  IntegrationsContainer,
  IntegrationsError,
  IntegrationsList,
  IntegrationsLoading,
} from "@/features/integrations/components/integrations";
import { catalogEntries } from "@/features/integrations/core/catalog";
import {
  prefetchIntegrationSuggestions,
  prefetchIntegrations,
} from "@/features/integrations/server/prefetch";
import { createListPage } from "@/lib/page-factory";

const prefetchConnectorsPage = async () => {
  await Promise.all([prefetchIntegrations(), prefetchIntegrationSuggestions()]);
};

export default createListPage({
  Container: IntegrationsContainer,
  // The page reads no URL params: search and the category chips are local state.
  paramsLoader: async () => undefined,
  prefetch: prefetchConnectorsPage,
  List: () => <IntegrationsList catalog={catalogEntries()} />,
  Loading: IntegrationsLoading,
  Error: IntegrationsError,
});
