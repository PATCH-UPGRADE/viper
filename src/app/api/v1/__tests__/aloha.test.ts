import request from "supertest";
import { describe, expect, it, onTestFinished } from "vitest";
import { ArtifactType } from "@/generated/prisma";
import prisma from "@/lib/db";
import { authHeader, BASE_URL, generateDevice } from "./test-config";

describe("Aloha Endpoints", () => {
  const vulnPayload = {
    affected: [generateDevice("aloha_vuln_v1")],
    details: "Mock -- Aloha test vulnerability",
    ta3Submission: { sarif: { tool: { driver: { name: "TestScanner" } } } },
  };

  const remPayload = {
    description: "Mock -- Aloha test remediation",
    artifacts: [
      {
        name: "Aloha patch",
        artifactType: ArtifactType.Firmware,
        downloadUrl: "https://vendor.example.com/aloha-patch.bin",
      },
    ],
  };

  describe("TA3 Submission Aloha (/ta3Submissions/{id}/aloha)", () => {
    it("GET without auth returns 401", async () => {
      const res = await request(BASE_URL).get(
        "/ta3Submissions/nonexistent/aloha",
      );
      expect(res.status).toBe(401);
      expect(res.body.code).toBe("UNAUTHORIZED");
    });

    it("PUT without auth returns 401", async () => {
      const res = await request(BASE_URL)
        .put("/ta3Submissions/nonexistent/aloha")
        .send({ data: { status: "Confirmed" } });
      expect(res.status).toBe(401);
      expect(res.body.code).toBe("UNAUTHORIZED");
    });

    it("GET with nonexistant id returns 404", async () => {
      const res = await request(BASE_URL)
        .get("/ta3Submissions/nonexistent/aloha")
        .set(authHeader);
      expect(res.status).toBe(404);
      expect(res.body.code).toBe("NOT_FOUND");
    });

    it("PUT with nonexistant id returns 404", async () => {
      const res = await request(BASE_URL)
        .put("/ta3Submissions/nonexistent/aloha")
        .set(authHeader)
        .send({ data: { status: "Unsure" } });
      expect(res.status).toBe(404);
      expect(res.body.code).toBe("NOT_FOUND");
    });

    it("GET/PUT aloha integration test", async () => {
      const startedAt = new Date().toISOString();
      const createRes = await request(BASE_URL)
        .post("/vulnerabilityRecords")
        .set(authHeader)
        .send(vulnPayload);

      expect(createRes.status).toBe(200);
      const { vulnerabilityId } = createRes.body;
      const submissionId = createRes.body.ta3Submission.id;

      onTestFinished(async () => {
        await prisma.vulnerability
          .delete({ where: { id: vulnerabilityId } })
          .catch(() => {});
      });

      // ALOHA finds new submissions by listing the ones changed since a webhook fired.
      const listRes = await request(BASE_URL)
        .get("/ta3Submissions")
        .query({ page: 1, pageSize: 100, lastUpdatedStartTime: startedAt })
        .set(authHeader);
      expect(listRes.status).toBe(200);
      expect(listRes.body.items).toContainEqual(
        expect.objectContaining({ id: submissionId, vulnerabilityId }),
      );

      // GET aloha - default state
      const getDefault = await request(BASE_URL)
        .get(`/ta3Submissions/${submissionId}/aloha`)
        .set(authHeader);

      expect(getDefault.status).toBe(200);
      expect(getDefault.body.ta3Submission.id).toBe(submissionId);
      expect(getDefault.body.ta3Submission.vulnerabilityId).toBe(
        vulnerabilityId,
      );
      expect(getDefault.body.aloha.status).toBeNull();
      expect(getDefault.body.aloha.log).toEqual({});

      // PUT aloha - update to Confirmed
      const putRes = await request(BASE_URL)
        .put(`/ta3Submissions/${submissionId}/aloha`)
        .set(authHeader)
        .send({ data: { status: "Confirmed", log: { note: "verified" } } });

      expect(putRes.status).toBe(200);
      expect(putRes.body.ta3Submission.id).toBe(submissionId);
      expect(putRes.body.aloha.status).toBe("Confirmed");
      expect(putRes.body.aloha.log).toEqual({ note: "verified" });

      // GET aloha - reflects update
      const getUpdated = await request(BASE_URL)
        .get(`/ta3Submissions/${submissionId}/aloha`)
        .set(authHeader);

      expect(getUpdated.status).toBe(200);
      expect(getUpdated.body.aloha.status).toBe("Confirmed");
      expect(getUpdated.body.aloha.log).toEqual({ note: "verified" });
    });
  });

  describe("Remediation Aloha (/remediations/{id}/aloha)", () => {
    it("GET without auth returns 401", async () => {
      const res = await request(BASE_URL).get(
        "/remediations/nonexistent/aloha",
      );
      expect(res.status).toBe(401);
      expect(res.body.code).toBe("UNAUTHORIZED");
    });

    it("PUT without auth returns 401", async () => {
      const res = await request(BASE_URL)
        .put("/remediations/nonexistent/aloha")
        .send({ data: { status: "Unsure" } });
      expect(res.status).toBe(401);
      expect(res.body.code).toBe("UNAUTHORIZED");
    });

    it("GET with nonexistant id returns 404", async () => {
      const res = await request(BASE_URL)
        .get("/remediations/nonexistent/aloha")
        .set(authHeader);
      expect(res.status).toBe(404);
      expect(res.body.code).toBe("NOT_FOUND");
    });

    it("PUT with nonexistant id returns 404", async () => {
      const res = await request(BASE_URL)
        .put("/remediations/nonexistent/aloha")
        .set(authHeader)
        .send({ data: { status: "Unsure" } });
      expect(res.status).toBe(404);
      expect(res.body.code).toBe("NOT_FOUND");
    });

    it("GET/PUT aloha integration test", async () => {
      const createRes = await request(BASE_URL)
        .post("/remediations")
        .set(authHeader)
        .send(remPayload);

      expect(createRes.status).toBe(200);
      const remId = createRes.body.remediation.id;

      onTestFinished(async () => {
        await prisma.remediation
          .delete({ where: { id: remId } })
          .catch(() => {});
      });

      // GET aloha - default state
      const getDefault = await request(BASE_URL)
        .get(`/remediations/${remId}/aloha`)
        .set(authHeader);

      expect(getDefault.status).toBe(200);
      expect(getDefault.body).toHaveProperty("remediation");
      expect(getDefault.body).toHaveProperty("aloha");
      expect(getDefault.body.remediation.id).toBe(remId);
      expect(getDefault.body.aloha.status).toBeNull();
      expect(getDefault.body.aloha.log).toEqual({});

      // PUT aloha - update to Unsure
      const putRes = await request(BASE_URL)
        .put(`/remediations/${remId}/aloha`)
        .set(authHeader)
        .send({
          data: { status: "Unsure", log: { reason: "needs review" } },
        });

      expect(putRes.status).toBe(200);
      expect(putRes.body.remediation.id).toBe(remId);
      expect(putRes.body.aloha.status).toBe("Unsure");
      expect(putRes.body.aloha.log).toEqual({ reason: "needs review" });

      // GET aloha - reflects update
      const getUpdated = await request(BASE_URL)
        .get(`/remediations/${remId}/aloha`)
        .set(authHeader);

      expect(getUpdated.status).toBe(200);
      expect(getUpdated.body.aloha.status).toBe("Unsure");
      expect(getUpdated.body.aloha.log).toEqual({ reason: "needs review" });
    });
  });
});
