import {
  WorkflowsContainer,
  WorkflowsError,
  WorkflowsList,
  WorkflowsLoading,
} from "@/features/workflows/components/workflows";
import { workflowsParamsLoader } from "@/features/workflows/server/params-loader";
import { prefetchWorkflows } from "@/features/workflows/server/prefetch";
import { requireFeature } from "@/lib/features/server";
import { createListPage } from "@/lib/page-factory";
import type { SearchParamsPageProps } from "@/lib/page-types";

const WorkflowsListPage = createListPage({
  paramsLoader: workflowsParamsLoader,
  prefetch: prefetchWorkflows,
  Container: WorkflowsContainer,
  List: WorkflowsList,
  Loading: WorkflowsLoading,
  Error: WorkflowsError,
});

export default function Page(props: SearchParamsPageProps) {
  requireFeature("workflows");
  return <WorkflowsListPage {...props} />;
}
