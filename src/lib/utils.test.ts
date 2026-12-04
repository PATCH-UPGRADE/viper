// @vitest-environment node
import { describe, expect, it } from "vitest";
import { fileExtensionLabel, firstNameOf } from "./utils";

describe("firstNameOf", () => {
  it("takes the leading word of a full name", () => {
    expect(firstNameOf("Mark Hayter")).toBe("Mark");
    expect(firstNameOf("Ada B. Lovelace")).toBe("Ada");
  });

  it("returns the whole string when there is nothing to split on", () => {
    expect(firstNameOf("Mark")).toBe("Mark");
  });

  it("ignores surrounding and repeated whitespace", () => {
    expect(firstNameOf("   Mark   Hayter ")).toBe("Mark");
  });

  it("returns null rather than an empty string", () => {
    // Callers choose their own fallback wording; "brief for " reads as a bug.
    expect(firstNameOf(null)).toBeNull();
    expect(firstNameOf(undefined)).toBeNull();
    expect(firstNameOf("   ")).toBeNull();
  });
});

describe("fileExtensionLabel", () => {
  it("uppercases the filename extension", () => {
    expect(fileExtensionLabel("NPT-PSA-2026-014_Advisory.pdf")).toBe("PDF");
  });

  it("falls back to FILE, or the given fallback, when there is no extension", () => {
    expect(fileExtensionLabel("advisory")).toBe("FILE");
    expect(fileExtensionLabel(null)).toBe("FILE");
    expect(fileExtensionLabel(null, "SBOM")).toBe("SBOM");
  });

  it("treats a dot inside the name as part of the name, not an extension", () => {
    expect(fileExtensionLabel("Advisory v1.2 final")).toBe("FILE");
    expect(fileExtensionLabel("Siemens Rel. 4 notice")).toBe("FILE");
  });

  it("reads the last extension of a double-extension name", () => {
    expect(fileExtensionLabel("report.tar.gz")).toBe("GZ");
  });
});
