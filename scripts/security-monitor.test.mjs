import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rootCertificates } from "node:tls";
import { test } from "node:test";
import { compare, inspectTrust, normalizeFindings, render, run } from "./security-monitor.mjs";

const trivy = (findings = []) => ({
  Results: [{ Type: "node-pkg", Vulnerabilities: findings.map((finding) => ({
    VulnerabilityID: "CVE-2025-1234", PkgName: "example", InstalledVersion: "1.0.0",
    Severity: "HIGH", FixedVersion: "1.0.1", ...finding,
  })) }],
});
const grype = (findings = []) => ({
  matches: findings.map((finding) => ({
    artifact: { name: "example", version: "1.0.0", type: "npm" },
    relatedVulnerabilities: [{ id: "CVE-2025-1234" }],
    vulnerability: {
      id: "GHSA-abcd-efgh-ijkl", severity: "Critical",
      knownExploited: [], epss: [], fix: { state: "fixed", versions: ["1.0.1"] },
      ...finding,
    },
  })),
});
const context = {
  target: "production", runURL: "https://github.com/example/repo/actions/runs/1",
  scannedAt: "2026-12-02T14:00:00Z", image: "sha256:example",
  reference: "public.example/docs:abc1234", manifestCommit: "abc1234",
};
const emptyTrust = { review: [], inventory: [], referenceCertificates: 1, referenceSHA256: "abc123" };
const state = (findings = []) => ({ schema: 1, target: "production", findings, context, trust: emptyTrust });

test("deduplicates aliases and nested copies, but preserves repository/image separation", () => {
  const findings = normalizeFindings(trivy([{}]), trivy([{}, {}, { InstalledVersion: "1.0.2" }]), grype([{
    knownExploited: [{ cve: "CVE-2025-1234" }], epss: [{ epss: 0.75 }],
  }]));
  assert.equal(findings.length, 2);
  const image = findings.find((finding) => finding.scope === "image");
  assert.equal(image.advisory, "CVE-2025-1234");
  assert.equal(image.severity, "Critical");
  assert.deepEqual(image.versions, ["1.0.0", "1.0.2"]);
  assert.deepEqual(image.scanners, ["Grype", "Trivy"]);
  assert.equal(image.knownExploited, true);
  assert.equal(image.epss, 0.75);
});

test("does not collapse ambiguous multi-CVE aliases into one CVE", () => {
  const report = grype([{}]);
  report.matches[0].relatedVulnerabilities.push({ id: "CVE-2025-5678" });
  const findings = normalizeFindings(null, trivy([{}]), report);
  assert.equal(findings.length, 2);
});

test("rejects incomplete scanner data instead of reporting clean results", () => {
  assert.throws(() => normalizeFindings(null, {}, grype()), /Incomplete/);
  assert.throws(() => normalizeFindings(null, trivy(), grype([{ knownExploited: "unavailable" }])), /Invalid Grype/);
  assert.throws(() => normalizeFindings(null, trivy(), grype([{ epss: [{ epss: 2 }] }])), /Invalid EPSS/);
});

test("tracks new matches and newly exploited matches without declaring version changes resolved", () => {
  const old = normalizeFindings(null, trivy([{}]), grype([{}]));
  const now = normalizeFindings(null, trivy([{ InstalledVersion: "1.0.2" }, {
    PkgName: "another", VulnerabilityID: "CVE-2025-5678",
  }]), grype([{ knownExploited: [{ cve: "CVE-2025-1234" }] }]));
  const changes = compare(state(now), state(old));
  assert.equal(changes.added.length, 1);
  assert.equal(changes.gone.length, 0);
  assert.equal(changes.attention.length, 2);
  assert.equal(compare(state(now), state(now)).attention.length, 0);
  assert.equal(compare(state(now), null), null);
  assert.throws(() => compare(state(now), { ...state(old), target: "build" }), /Baseline/);
});

test("a newly published fix becomes a review candidate even without a new advisory", () => {
  const old = normalizeFindings(null, trivy([{ FixedVersion: "" }]), grype());
  const now = normalizeFindings(null, trivy([{}]), grype());
  assert.equal(compare(state(now), state(old)).attention.length, 1);
});

test("flags certificate drift without hardcoding CA names and rejects missing bundles", () => {
  assert.ok(rootCertificates.length >= 2);
  const reference = rootCertificates[0];
  const trust = inspectTrust(reference, { system: rootCertificates.slice(0, 2).join("\n") }, "2000-01-01");
  assert.equal(trust.inventory.length, 2);
  assert.equal(trust.review.length, 1);
  assert.equal(trust.review[0].outsideReference, true);
  assert.equal(trust.review[0].expired, false);
  const expired = inspectTrust(reference, { system: reference }, "2200-01-01");
  assert.equal(expired.review.length, 1);
  assert.equal(expired.review[0].outsideReference, false);
  assert.equal(expired.review[0].expired, true);
  assert.throws(() => inspectTrust("", { system: reference }, "2000-01-01"), /invalid certificate bundle/);
  assert.throws(() => inspectTrust(reference, { system: "" }, "2000-01-01"), /invalid certificate bundle/);
});

test("detects newly removed roots and new expiry separately from existing drift", () => {
  const certificate = { key: "system:123", outsideReference: true, expired: false };
  const old = { ...state(), trust: { ...emptyTrust, review: [certificate] } };
  const now = { ...state(), trust: { ...emptyTrust, review: [{ ...certificate, expired: true }] } };
  assert.equal(compare(now, old).trust.length, 1);
  assert.equal(compare(now, now).trust.length, 0);
});

test("readable output highlights exploitation before severity, escapes metadata and states limitations", () => {
  const findings = normalizeFindings(null, trivy([{
    PkgName: "<script>|package", VulnerabilityID: "CVE-2025-5678", Severity: "CRITICAL",
  }]), grype([{ severity: "Medium", knownExploited: [{ cve: "CVE-2025-1234" }], fix: { state: "not-fixed", versions: [] } }]));
  const report = render({ ...state(findings), databaseBuilt: "2026-12-01" }, null);
  assert.match(report, /1 package\/advisory matches involve CVEs listed as exploited/);
  assert.match(report, /No comparable retained baseline/);
  assert.match(report, /&#60;script&#62;&#124;package/);
  assert.match(report, /not evidence that Notify was exploited/);
  assert.match(report, /not necessarily its active roots/);
  assert.match(report, /does not.*prove eMudhra remediation/);
  assert.ok(report.indexOf("### Known-exploited") < report.indexOf("### Upgrade candidates"));
  assert.ok(Buffer.byteLength(report) < 65536);
});

test("writes a persistent readable report and requires usable exploitation feeds", () => {
  const directory = mkdtempSync(join(tmpdir(), "documentation-monitor-test-"));
  try {
    const database = {
      status: { valid: true, built: "2026-12-01T00:00:00Z" },
      providers: { kev: { captured: "2026-12-01" }, epss: { captured: "2026-12-01" } },
    };
    const report = { ...grype(), descriptor: { db: database } };
    for (const [file, value] of Object.entries({
      "context.json": context, "trivy-image.json": trivy(), "grype-image.json": report,
    })) writeFileSync(join(directory, file), JSON.stringify(value));
    for (const file of ["reference-ca.pem", "system-ca.pem", "node-ca.pem"]) {
      writeFileSync(join(directory, file), rootCertificates[0]);
    }
    const first = run(directory);
    assert.equal(first.changes, null);
    assert.match(readFileSync(join(directory, "report.md"), "utf8"), /No comparable retained baseline/);
    assert.match(readFileSync(join(directory, "issue.md"), "utf8"), /^<!-- documentation-security-monitor-v1 -->/);
    const second = run(directory, join(directory, "report-state.json"));
    assert.equal(second.changes.attention.length, 0);
    assert.match(second.report, /0 newly reported matches/);
    delete database.providers.kev;
    writeFileSync(join(directory, "grype-image.json"), JSON.stringify(report));
    assert.throws(() => run(directory), /KEV\/EPSS feeds are missing/);
  } finally {
    rmSync(directory, { recursive: true });
  }
});
