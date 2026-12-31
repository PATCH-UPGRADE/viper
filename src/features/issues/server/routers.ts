import "server-only";
import { z } from "zod";
import {
  toVulnerabilityResponse,
  vulnerabilityInclude,
} from "@/features/vulnerabilities/types";
import { AffectedStatus, IssueStatus } from "@/generated/prisma";
import prisma from "@/lib/db";
import { deviceIdentitySelect } from "@/lib/device-matching";
import {
  buildPaginationMeta,
  createPaginatedResponse,
  paginationInputSchema,
} from "@/lib/pagination";
import { createTRPCRouter, protectedProcedure } from "@/trpc/init";
import { requireExistence } from "@/trpc/middleware";
import { resolveEffectiveIssuesByAsset } from "./effective-issues";

const issuePaginationInput = paginationInputSchema.extend({
  assetId: z.string(),
  issueStatus: z.enum(AffectedStatus),
});

export const issuesRouter = createTRPCRouter({
  getOne: protectedProcedure
    .input(z.object({ id: z.string() }))
    .query(async ({ input }) => {
      const issue = await prisma.issue.findUnique({
        where: { id: input.id },
        include: {
          affected: {
            include: { vulnerability: { include: vulnerabilityInclude } },
          },
        },
      });
      const found = requireExistence(issue, "Issue");
      const { vulnerability, ...affected } = found.affected;
      return {
        ...found,
        affected,
        vulnerability: toVulnerabilityResponse(found.affected.vulnerability),
      };
    }),

  getManyByIds: protectedProcedure
    .input(
      z.object({
        ids: z.array(z.string()),
        type: z.enum(["assets", "vulnerabilities"]),
      }),
    )
    .query(async ({ input }) => {
      const { ids, type } = input;
      if (ids.length === 0) {
        return [];
      }
      return prisma.issue.findMany({
        where: { id: { in: ids } },
        include: {
          affected: { include: { vulnerability: true } },
        },
      });
    }),

  updateStatus: protectedProcedure
    .input(z.object({ id: z.string(), status: z.enum(IssueStatus).nullable() }))
    .mutation(({ input }) => {
      return prisma.issue.update({
        where: { id: input.id },
        data: { status: input.status },
        include: { affected: { select: { status: true } } },
      });
    }),

  getManyInternalByStatusAndAssetId: protectedProcedure
    .input(issuePaginationInput)
    .query(async ({ input }) => {
      const { assetId, issueStatus } = input;

      const asset = await prisma.asset.findUnique({
        where: { id: assetId },
        select: deviceIdentitySelect,
      });
      const found = requireExistence(asset, "Asset");

      const effectiveIssuesByAssetId = await resolveEffectiveIssuesByAsset(
        [found],
        { affected: { include: { vulnerability: true } } },
      );
      const effectiveIssues = (effectiveIssuesByAssetId.get(found.id) ?? [])
        .filter((issue) => issue.effectiveStatus === issueStatus)
        .sort(
          (a, b) =>
            b.createdAt.getTime() - a.createdAt.getTime() ||
            a.id.localeCompare(b.id),
        );

      const meta = buildPaginationMeta(input, effectiveIssues.length);
      const items = effectiveIssues.slice(meta.skip, meta.skip + meta.take);
      return createPaginatedResponse(items, meta);
    }),
});
