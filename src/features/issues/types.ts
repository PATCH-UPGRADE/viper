import type { Prisma } from "@/generated/prisma";

export type IssueWithRelations = Prisma.IssueGetPayload<{
  include: { affected: { include: { vulnerability: true } } };
}>;
