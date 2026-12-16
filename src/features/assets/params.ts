import type { SingleParserBuilder } from "nuqs";
import { parseAsInteger, parseAsString, parseAsStringEnum } from "nuqs/server";
import { PAGINATION } from "@/config/constants";
import { AffectedStatus } from "@/generated/prisma";
import { createPaginationParams } from "@/lib/url-state";

export const assetsParams = {
  ...createPaginationParams(),
  source: parseAsString.withDefault("").withOptions({ clearOnDefault: true }),
};

const issueStatusPageParams: Record<string, SingleParserBuilder<number>> = {};
for (const status of Object.values(AffectedStatus)) {
  const key = `${status.toLowerCase()}Page`;
  issueStatusPageParams[key] = parseAsInteger
    .withDefault(PAGINATION.DEFAULT_PAGE)
    .withOptions({ clearOnDefault: true });
}

export const assetDetailParams = {
  ...issueStatusPageParams,
  issueStatus: parseAsStringEnum<AffectedStatus>(Object.values(AffectedStatus))
    .withDefault(AffectedStatus.AFFECTED)
    .withOptions({ clearOnDefault: true }),
};
