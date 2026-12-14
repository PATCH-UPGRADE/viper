import { serve } from "inngest/next";
import { inngest } from "@/inngest/client";
import { analyzeRemediation } from "@/inngest/functions/analyze-remediation";
import { applyCsvImportFn } from "@/inngest/functions/apply-csv-import";
import {
  enrichAllVulnerabilities,
  enrichVulnerability,
} from "@/inngest/functions/enrich-vulnerabilities";
import { extractArtifactNotesFn } from "@/inngest/functions/extract-artifact-notes";
import {
  generateAllDebriefs,
  generateDepartmentDebrief,
} from "@/inngest/functions/generate-debriefs";
import { actionNotesFn } from "@/inngest/functions/notes-action";
import { processInboxEmail } from "@/inngest/functions/process-inbox-email";
import { processSourceRecord } from "@/inngest/functions/process-source-record";
import { purgeExpiredTokensFn } from "@/inngest/functions/purge-expired-tokens";
import { reevaluateIssueOnAnswer } from "@/inngest/functions/reevaluate-issue-on-answer";
import {
  resolveAllEntityFilters,
  resolveEntityFilterFn,
} from "@/inngest/functions/resolve-entity-filters";
import { resumeSkippedSourceRecords } from "@/inngest/functions/resume-skipped-source-records";
import { resumeSourceRecord } from "@/inngest/functions/resume-source-record";
import { sendEscalationEmailFn } from "@/inngest/functions/send-escalation-email";
import { submitWorkOrder } from "@/inngest/functions/submit-work-order";
import {
  syncAllIntegrations,
  syncIntegration,
} from "@/inngest/functions/sync-integrations";

export const { GET, POST, PUT } = serve({
  client: inngest,
  functions: [
    syncAllIntegrations,
    syncIntegration,
    enrichVulnerability,
    enrichAllVulnerabilities,
    purgeExpiredTokensFn,
    processInboxEmail,
    processSourceRecord,
    analyzeRemediation,
    resolveAllEntityFilters,
    resolveEntityFilterFn,
    extractArtifactNotesFn,
    reevaluateIssueOnAnswer,
    actionNotesFn,
    sendEscalationEmailFn,
    generateAllDebriefs,
    generateDepartmentDebrief,
    submitWorkOrder,
    applyCsvImportFn,
    resumeSkippedSourceRecords,
    resumeSourceRecord,
  ],
});
