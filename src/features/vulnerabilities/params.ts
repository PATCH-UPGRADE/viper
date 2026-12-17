import { parseAsStringEnum } from "nuqs/server";
import { createPaginationParams } from "@/lib/url-state";
import { SEVERITY_TABS } from "./types";

export const vulnerabilitiesParams = createPaginationParams();

export const vulnerabilitiesByPriorityParams = {
  ...createPaginationParams(),
  priority: parseAsStringEnum([...SEVERITY_TABS])
    .withDefault("Critical")
    .withOptions({ clearOnDefault: true }),
};
