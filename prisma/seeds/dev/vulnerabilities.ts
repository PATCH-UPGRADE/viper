import type { ReportInput } from "@/features/vulnerabilities/server/affected";
import { upsertFeedRecord } from "@/features/vulnerabilities/server/feed-records";
import {
  createVulnerabilityRecord,
  type VulnerabilityRecordData,
} from "@/features/vulnerabilities/server/records";
import {
  AffectedStatus,
  MetricType,
  Priority,
  Severity,
  VexJustification,
  VulnerabilitySource,
} from "@/generated/prisma";
import prisma from "@/lib/db";
import { baselineIssueStatus } from "@/lib/device-matching";
import { deviceForSampleCpe } from "./device-groups";

interface SampleVulnerability {
  cve: string;
  /** Keys into SAMPLE_DEVICES (device-groups.ts), the device catalog the asset seed also uses. */
  cpes: string[];
  priority: Priority;
  /** What enrichment would write, without calling FIRST or CISA. */
  feeds: { epss: number; inKev: boolean };
  /**
   * Created in order. The first creates the vulnerability. A second source with its own CVSS is
   * what makes the vulnerability drawer show where the score came from and list each source.
   * TA3 records are the seed user's; other sources have no owner.
   */
  records: (Omit<
    VulnerabilityRecordData,
    "identifiers" | "reports" | "userId"
  > & {
    claims?: {
      cpe: string;
      status: AffectedStatus;
      justification?: VexJustification;
    }[];
  })[];
}

const SAMPLE_VULNERABILITIES: SampleVulnerability[] = [
  // ── CVE-2023-00001: Siemens Healthineers imaging firmware (High) ─────────────
  // Hypothetical CVE used for seed data, in the reserved-looking 00001 range so
  // it cannot be mistaken for a real Healthineers advisory. The advisory id and
  // the firmware version below are invented for the same reason.
  //
  // The two device groups it reaches are the ones the Fleet integration
  // manages. Its DeviceGroupMatchings
  // are therefore what lets a mitigation plan resolve a teamplay Fleet work
  // order target — without it nothing in the seed exercises that path.
  {
    cve: "CVE-2023-00001",
    cpes: [
      "cpe:2.3:h:siemens:magnetom_sola:-:*:*:*:*:*:*:*",
      "cpe:2.3:h:siemens:somatom_go.top:-:*:*:*:*:*:*:*",
    ],
    priority: Priority.High,
    feeds: { epss: 0.08, inKev: false },
    records: [
      {
        source: VulnerabilitySource.TA3,
        details:
          "The service interface on Siemens Healthineers MAGNETOM and SOMATOM imaging systems does not correctly restrict privileges, so an unprivileged local account can escalate to administrative rights on the scanner console (CWE-269). Siemens services these systems under contract and supplies the firmware update.",
        metrics: [
          { type: MetricType.CVSS_V3_1, score: 7.8, severity: Severity.High },
        ],
        ta3Submission: {
          sarif: {
            version: "2.1.0",
            runs: [
              {
                tool: { driver: { name: "ICS Security Scanner" } },
                results: [
                  {
                    ruleId: "CVE-2023-00001",
                    level: "error",
                    message: {
                      text: "Siemens Healthineers imaging system service interface permits privilege escalation from an unprivileged local account (CWE-269)",
                    },
                  },
                ],
              },
            ],
          },
          exploitUri: "https://nvd.nist.gov/vuln/detail/CVE-2023-00001",
          narrative:
            "A technologist account on the MAGNETOM Sola or SOMATOM go.Top console can reach a service interface that fails to check privileges before running maintenance routines. From there an attacker gains administrative control of the scanner, which is enough to change imaging protocols, disable the device, or read prior studies held locally. The remediation is a firmware update that only Siemens field service can apply, because the hospital holds no service credentials for these consoles.",
          impact:
            "Radiology loses a scanner for the length of the service visit, and the department has one unit of each modality. An MRI outage pushes stroke and trauma imaging to CT or to a transfer, so the patch window has to sit outside the acute hours. Because Siemens performs the work, the hospital cannot schedule it alone — the work order has to reach teamplay Fleet.",
        },
      },
    ],
  },
  // ── Real CVEs named by teamplay Fleet advisories ────────────────────────────
  // A synced Fleet advisory links only the CVEs VIPER already holds
  // (linkAdvisoryVulnerabilities), and with no linked vulnerability the inbox
  // pipeline drafts no response plans, so the Respond tab never appears. Each
  // CVE below is named by a real advisory and reaches a seeded Siemens asset.
  // The baseline Issues they open put those assets on the advisory's
  // notification whether or not the extractor links the product itself.
  //
  // EPSS scores are approximate: the nightly enrichment replaces them.
  {
    cve: "CVE-2024-52335",
    cpes: ["cpe:2.3:a:siemens:syngo.plaza:vb30e:*:*:*:*:*:*:*"],
    priority: Priority.Critical,
    feeds: { epss: 0.002, inKev: false },
    records: [
      {
        source: VulnerabilitySource.VENDOR_ADVISORY,
        sourceId: "SSA-160244",
        summary: "SQL injection vulnerability in syngo.plaza VB30E",
        details:
          "Siemens Healthineers advisory SSA-160244 reports a SQL injection vulnerability in syngo.plaza VB30E. All versions before VB30E_HF05 are affected. Siemens Healthineers rates it CVSS 9.8 (Critical) and fixes it in hotfix VB30E_HF05.",
        publishedAt: new Date("2024-12-06T00:00:00Z"),
        metrics: [{ type: MetricType.CVSS_V3_1, score: 9.8 }],
      },
    ],
  },
  {
    cve: "CVE-2024-52334",
    cpes: ["cpe:2.3:a:siemens:syngo.plaza:vb30e:*:*:*:*:*:*:*"],
    priority: Priority.Monitor,
    feeds: { epss: 0.001, inKev: false },
    records: [
      {
        source: VulnerabilitySource.VENDOR_ADVISORY,
        sourceId: "SSA-016040",
        summary: "Insecure password encryption in syngo.plaza VB30E",
        details:
          "Siemens Healthineers advisory SSA-016040 reports that syngo.plaza VB30E encrypts stored passwords insecurely. All versions before VB30E_HF07 are affected. Siemens Healthineers rates it CVSS 5.3 (Medium) and fixes it in hotfix VB30E_HF07.",
        publishedAt: new Date("2026-02-10T00:00:00Z"),
        metrics: [{ type: MetricType.CVSS_V3_1, score: 5.3 }],
      },
    ],
  },
  {
    cve: "CVE-2019-18935",
    cpes: ["cpe:2.3:a:siemens:syngo.via:vb20a:*:*:*:*:*:*:*"],
    priority: Priority.High,
    feeds: { epss: 0.94, inKev: true },
    records: [
      {
        source: VulnerabilitySource.VENDOR_ADVISORY,
        sourceId: "SHSSA_0003",
        summary:
          "Remote code execution in syngo.via through Progress Telerik UI for ASP.NET AJAX",
        details:
          "syngo.via ships Progress Telerik UI for ASP.NET AJAX, whose RadAsyncUpload handler deserializes untrusted input. A remote attacker can use it to run arbitrary code on the syngo.via server. Siemens Healthineers advisory SHSSA_0003 lists syngo.via VA30A and VB10, VB20A before patch level HF06 and VB30A before patch level HF05, and rates it CVSS 8.3 (High) for syngo.via.",
        publishedAt: new Date("2020-11-16T00:00:00Z"),
        metrics: [{ type: MetricType.CVSS_V3_1, score: 8.3 }],
      },
    ],
  },
  {
    cve: "CVE-2019-0708",
    cpes: ["cpe:2.3:h:siemens:rapidpoint_500:-:*:*:*:*:*:*:*"],
    priority: Priority.Critical,
    feeds: { epss: 0.94, inKev: true },
    records: [
      {
        source: VulnerabilitySource.VENDOR_ADVISORY,
        sourceId: "SSA-616199",
        summary:
          "BlueKeep remote code execution in RAPIDPoint 500 running Windows XP",
        details:
          "BlueKeep is a remote code execution vulnerability in Windows Remote Desktop Services. An unauthenticated attacker who can reach the RDP port can run arbitrary code with a crafted request, and the flaw is wormable. Siemens Healthineers advisory SSA-616199 identifies it in RAPIDPoint 500 blood gas systems that run on Windows XP, along with AUWi and AUWi Pro.",
        publishedAt: new Date("2019-07-09T00:00:00Z"),
        metrics: [
          {
            type: MetricType.CVSS_V3_0,
            score: 9.8,
            vector: "CVSS:3.0/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H",
          },
        ],
      },
    ],
  },
  // ── CVE-2020-25175: GE Healthcare Credential Exposure (Critical) ─────────────
  {
    cve: "CVE-2020-25175",
    cpes: [
      "cpe:2.3:h:gehealthcare:brightspeed_elite_select:-:*:*:*:*:*:*:*",
      "cpe:2.3:h:gehealthcare:logiq_e:r7:*:*:*:*:*:*:*",
      "cpe:2.3:h:gehealthcare:optima_xr200amx:-:*:*:*:*:*:*:*",
    ],
    priority: Priority.Critical,
    feeds: { epss: 0.35, inKev: false },
    records: [
      {
        source: VulnerabilitySource.TA3,
        details:
          "GE Healthcare imaging and ultrasound products may allow specific credentials to be exposed during transport over the network due to insufficiently protected credential transmission (CWE-522/CWE-523). Affects the BrightSpeed Elite Select CT scanner, LOGIQ e R7 portable ultrasound units, and Optima XR200amx X-ray system.",
        metrics: [
          {
            type: MetricType.CVSS_V3_1,
            score: 9.8,
            severity: Severity.Critical,
          },
        ],
        ta3Submission: {
          sarif: {
            version: "2.1.0",
            runs: [
              {
                tool: { driver: { name: "ICS Security Scanner" } },
                results: [
                  {
                    ruleId: "CVE-2020-25175",
                    level: "error",
                    message: {
                      text: "GE Healthcare imaging device transmits credentials with insufficient protection across the network (CWE-522/CWE-523)",
                    },
                  },
                ],
              },
            ],
          },
          exploitUri: "https://nvd.nist.gov/vuln/detail/CVE-2020-25175",
          narrative:
            "The GE BrightSpeed Elite Select CT scanner, LOGIQ e R7 ultrasound units, and Optima XR200amx transmit service credentials with insufficient protection during normal network operations. An attacker with access to the DICOM VLAN can passively intercept these credentials and use them to gain unauthorized access to scanner configuration interfaces — potentially altering imaging protocols, disabling devices, or pivoting to connected workstations. GE Healthcare issued Security Bulletin GE-2020-004 recommending network isolation and firmware updates.",
          impact:
            "Credential compromise on imaging devices could allow attackers to alter scanner calibration or protocols, disabling devices during active patient care. In a radiology emergency workflow (stroke, trauma), device unavailability can directly delay time-critical diagnoses. The DICOM VLAN provides network adjacency to PACS and clinical workstations for further lateral movement.",
        },
      },
      // A vendor advisory whose CVSS outranks the TA3 score (the newest CVSS wins for now).
      {
        source: VulnerabilitySource.VENDOR_ADVISORY,
        sourceId: "GE-2020-004",
        claims: [
          {
            cpe: "cpe:2.3:h:gehealthcare:logiq_e:r7:*:*:*:*:*:*:*",
            status: AffectedStatus.NOT_AFFECTED,
            justification: VexJustification.COMPONENT_NOT_PRESENT,
          },
        ],
        summary:
          "GE Healthcare Security Bulletin GE-2020-004: credential exposure in imaging and ultrasound products",
        details:
          "GE Healthcare recommends isolating affected scanners on a dedicated imaging VLAN and applying the firmware update listed in the bulletin. Service credentials should be rotated by GE field service after the update.",
        publishedAt: new Date("2020-12-08T00:00:00Z"),
        metrics: [
          {
            type: MetricType.CVSS_V3_1,
            score: 9.6,
            vector: "CVSS:3.1/AV:A/AC:L/PR:N/UI:N/S:C/C:H/I:H/A:H",
          },
        ],
      },
    ],
  },
  // ── CVE-2017-0144: EternalBlue / MS17-010 (SMBv1 RCE, Critical, KEV) ────────
  {
    cve: "CVE-2017-0144",
    // Connects to both the EOL OS device groups AND the application-level device
    // groups
    cpes: [
      "cpe:2.3:o:microsoft:windows_7:-:*:*:*:*:*:*:*",
      "cpe:2.3:o:microsoft:windows_server_2008:r2:sp1:*:*:*:*:x64:*",
      "cpe:2.3:a:gehealthcare:advantage_workstation:4.6:*:*:*:*:*:*:*",
      "cpe:2.3:a:gehealthcare:centricity_pacs_iw:5.0:*:*:*:*:*:*:*",
      "cpe:2.3:a:gehealthcare:centricity_pacs_iw:-:*:*:*:*:*:*:*",
      "cpe:2.3:h:dell:optiplex_790:-:*:*:*:*:*:*:*",
    ],
    priority: Priority.Critical,
    feeds: { epss: 0.97, inKev: true },
    records: [
      {
        source: VulnerabilitySource.TA3,
        details:
          "Windows SMBv1 remote code execution vulnerability (MS17-010) allows unauthenticated remote attackers to execute arbitrary code via crafted SMB packets. Exploited by WannaCry and NotPetya ransomware. End-of-life Windows 7 or Windows Server 2008 R2 devices cannot receive the MS17-010 patch through standard Windows Update.",
        metrics: [
          {
            type: MetricType.CVSS_V3_1,
            score: 9.8,
            severity: Severity.Critical,
          },
        ],
        ta3Submission: {
          sarif: {
            version: "2.1.0",
            runs: [
              {
                tool: { driver: { name: "Endpoint Scanner" } },
                results: [
                  {
                    ruleId: "CVE-2017-0144",
                    level: "error",
                    message: {
                      text: "EternalBlue SMBv1 remote code execution on end-of-life Windows host — WannaCry/NotPetya exploit vector",
                    },
                  },
                ],
              },
            ],
          },
          exploitUri: "https://nvd.nist.gov/vuln/detail/CVE-2017-0144",
          narrative:
            "The EternalBlue exploit (developed by the NSA, leaked by the Shadow Brokers) is available in Metasploit and requires no authentication. WannaCry and NotPetya ransomware campaigns brought hospital imaging departments offline globally in 2017 using this exact vector. The CT acquisition workstation, PACS server, both radiology reading workstations, and the ED image viewer are all susceptible.",
          impact:
            "Ransomware infection or complete compromise of the entire imaging workflow chain: CT acquisition, PACS storage and routing, radiology reading, and ED viewing. A WannaCry-style attack would encrypt DICOM archives, disabling radiologist access to historical studies and blocking active imaging workflows. In a hospital without fallback procedures, this creates a patient safety emergency for active stroke, trauma, and critical care cases.",
        },
      },
      // A second TA3 submission from another tool: two SARIF logs and exploit links on one
      // vulnerability. Its CVSS is newer, so it is the score the vulnerability shows.
      {
        source: VulnerabilitySource.TA3,
        summary:
          "EternalBlue confirmed on the PACS server by an exploit verification run",
        metrics: [
          {
            type: MetricType.CVSS_V3_1,
            score: 8.1,
            vector: "CVSS:3.1/AV:N/AC:H/PR:N/UI:N/S:U/C:H/I:H/A:H",
          },
        ],
        ta3Submission: {
          sarif: {
            version: "2.1.0",
            runs: [
              {
                tool: { driver: { name: "Exploit Verification Harness" } },
                results: [
                  {
                    ruleId: "CVE-2017-0144",
                    level: "error",
                    message: {
                      text: "MS17-010 exploit attempt against the Centricity PACS-IW server returned a SYSTEM shell; SMBv1 is enabled and unpatched",
                    },
                  },
                ],
              },
            ],
          },
          exploitUri:
            "https://github.com/rapid7/metasploit-framework/blob/master/modules/exploits/windows/smb/ms17_010_eternalblue.rb",
          narrative:
            "A verification run against the Centricity PACS-IW server reproduced the EternalBlue exploit without credentials, confirming the host accepts SMBv1 and lacks MS17-010.",
          impact:
            "Confirms the PACS server itself, not only the reading workstations, can be taken over remotely, which puts the image archive and its routing to the ED in scope.",
        },
      },
    ],
  },
  // ── CVE-2016-6366: EXTRABACON — Cisco ASA SNMP Buffer Overflow (High, KEV) ──
  {
    cve: "CVE-2016-6366",
    cpes: [
      "cpe:2.3:h:cisco:asa_5505:-:*:*:*:*:*:*:*",
      "cpe:2.3:a:cisco:adaptive_security_appliance_software:8.2:*:*:*:*:*:*:*",
    ],
    priority: Priority.High,
    feeds: { epss: 0.21, inKev: true },
    records: [
      {
        source: VulnerabilitySource.TA3,
        details:
          "Buffer overflow in the SNMP code of Cisco ASA Software versions 8.4 and earlier allows unauthenticated remote attackers to execute arbitrary code or reload the device via crafted SNMPv2c packets. Disclosed by the Shadow Brokers as the EXTRABACON exploit. Both ASA 5505 devices in this network (remote radiology VPN gateway and perimeter firewall) run ASA OS 8.2.",
        metrics: [
          { type: MetricType.CVSS_V3_1, score: 8.8, severity: Severity.High },
        ],
        ta3Submission: {
          sarif: {
            version: "2.1.0",
            runs: [
              {
                tool: { driver: { name: "Network Scanner" } },
                results: [
                  {
                    ruleId: "CVE-2016-6366",
                    level: "warning",
                    message: {
                      text: "Cisco ASA SNMP buffer overflow (EXTRABACON) allows unauthenticated remote code execution on ASA OS 8.x",
                    },
                  },
                ],
              },
            ],
          },
          exploitUri: "https://nvd.nist.gov/vuln/detail/CVE-2016-6366",
          narrative:
            "Both Cisco ASA 5505 appliances — the remote radiology VPN gateway and the perimeter firewall — run ASA OS 8.2, falling within the EXTRABACON exploit range (ASA 8.4 and earlier). The exploit is publicly available and was part of the NSA Equation Group toolkit leaked by the Shadow Brokers in 2016. An attacker on the same network segment as the SNMP management interface can send crafted SNMPv2c packets to gain unauthenticated remote code execution. Compromise of the VPN gateway directly cuts off remote radiologist access; compromise of the firewall exposes the full hospital network.",
          impact:
            "Compromise of the VPN gateway severs remote radiologist connectivity, disabling after-hours imaging coverage and potentially delaying critical results. Compromise of the perimeter firewall allows the attacker to modify security policy, intercept all DICOM/HL7 traffic, and pivot freely into clinical VLANs containing imaging devices, PACS, and patient monitoring infrastructure.",
        },
      },
    ],
  },
  // ── CVE-2021-12345: Baxter Sigma Spectrum Buffer Overflow (High) ────────────
  // Hypothetical CVE used for seed data — drives the "Update Baxter Infusion
  // Pumps Firmware" change ticket and creates Issue records for all 23 pumps.
  {
    cve: "CVE-2021-12345",
    cpes: ["cpe:2.3:h:baxter:sigma_spectrum:-:*:*:*:*:*:*:*"],
    priority: Priority.High,
    feeds: { epss: 0.04, inKev: false },
    records: [
      {
        source: VulnerabilitySource.TA3,
        details:
          "Buffer overflow in the wireless management interface of Baxter Sigma Spectrum infusion pumps running firmware versions prior to 8.x allows an attacker on the same wireless segment to execute arbitrary code or crash the device via crafted management packets. All 23 Sigma Spectrum pumps on WARD-VLAN-20 are running the vulnerable firmware (v1.2.3).",
        metrics: [
          { type: MetricType.CVSS_V3_1, score: 8.1, severity: Severity.High },
        ],
        ta3Submission: {
          sarif: {
            version: "2.1.0",
            runs: [
              {
                tool: { driver: { name: "Medical Device Scanner" } },
                results: [
                  {
                    ruleId: "CVE-2021-12345",
                    level: "warning",
                    message: {
                      text: "Baxter Sigma Spectrum infusion pump firmware contains a buffer overflow in the wireless management interface allowing remote code execution from the same wireless segment",
                    },
                  },
                ],
              },
            ],
          },
          exploitUri: "https://nvd.nist.gov/vuln/detail/CVE-2021-12345",
          narrative:
            "The Baxter Sigma Spectrum pump fleet on the medical-surgical floor is running firmware v1.2.3, which contains a buffer overflow in the wireless management interface. An attacker with access to WARD-VLAN-20 can send crafted management packets to crash a pump or execute code in the pump's control context. Baxter has issued an updated firmware release that addresses the vulnerability, but each pump must be taken out of service, updated, and clinically validated before being returned to patient use.",
          impact:
            "A successful exploit could cause a pump to crash mid-infusion, interrupting medication delivery to a patient. In the worst case, code execution could allow an attacker to alter infusion parameters (rate, volume, dose) — a direct patient-safety risk for any patient on continuous IV medication. With all 23 pumps running the vulnerable firmware, a worm-style attack could disable the entire medical-surgical infusion fleet simultaneously.",
        },
      },
    ],
  },
];

export async function seedVulnerabilities(userId: string) {
  console.log("\n🌱 Seeding vulnerabilities...");

  // Sequential so shared DeviceGroupMatching find-or-create is race-free.
  const vulnerabilities: string[] = [];
  for (const {
    cve,
    cpes,
    priority,
    feeds,
    records,
  } of SAMPLE_VULNERABILITIES) {
    const products = new Map<string, ReportInput["matching"]>();
    for (const cpe of cpes) {
      const device = await deviceForSampleCpe(cpe);
      if (!device?.manufacturerId) continue;
      const version = device.versionId
        ? await prisma.version.findUnique({
            where: { id: device.versionId },
            select: { canonicalName: true },
          })
        : null;
      products.set(cpe, {
        manufacturerId: device.manufacturerId,
        productId: device.productId,
        versionId: device.versionId,
        versionRange: null,
        versionStatus: device.versionStatus,
        versionName: version?.canonicalName ?? null,
      });
    }
    if (products.size === 0) {
      console.warn(`⚠️  No sample devices found for CPEs: ${cpes.join(", ")}`);
      continue;
    }

    let vulnerabilityId: string | null = null;
    for (const { claims, ...record } of records) {
      const reports: ReportInput[] = claims
        ? claims.flatMap(({ cpe, status, justification }) => {
            const matching = products.get(cpe);
            return matching ? [{ matching, status, justification }] : [];
          })
        : [...products.values()].map((matching) => ({
            matching,
            status: baselineIssueStatus(matching.versionStatus),
          }));
      const created = await createVulnerabilityRecord({
        ...record,
        identifiers: [cve],
        reports,
        userId: record.source === VulnerabilitySource.TA3 ? userId : null,
      });
      vulnerabilityId ??= created.vulnerabilityId;
    }
    if (!vulnerabilityId) continue;

    await upsertFeedRecord({
      vulnerabilityId,
      cve,
      metric: { source: "FIRST_EPSS", score: feeds.epss, percentile: null },
    });
    await upsertFeedRecord({
      vulnerabilityId,
      cve,
      metric: { source: "CISA_KEV", inKev: feeds.inKev },
    });
    await prisma.issue.updateMany({
      where: { affected: { vulnerabilityId } },
      data: { priority },
    });
    vulnerabilities.push(vulnerabilityId);
  }

  console.log(`✅ Seeded ${vulnerabilities.length} vulnerabilities`);
  return vulnerabilities;
}
