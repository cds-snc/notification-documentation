import { createHash, X509Certificate } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const severities = ["Unknown", "Negligible", "Low", "Medium", "High", "Critical"];
const ecosystems = { alpine: "apk", "node-pkg": "npm", gobinary: "go-module" };
const marker = "<!-- documentation-security-monitor-v1 -->";
const readJSON = (path) => JSON.parse(readFileSync(path, "utf8"));
const unique = (values) => [...new Set(values)].sort();
const cell = (value) => String(value).replace(/[&<>|`[\]\\]/g, (c) =>
  `&#${c.charCodeAt(0)};`).replace(/[\r\n]/g, " ");
const high = (finding) => ["Critical", "High"].includes(finding.severity);
const attention = (finding) => finding.knownExploited || (high(finding) && finding.fixes.length > 0);

function required(value, label) {
  if (typeof value !== "string" || !value) throw new Error(`Missing ${label}`);
  return value;
}

function severity(value) {
  const result = severities.find((item) => item.toLowerCase() === String(value).toLowerCase());
  if (!result) throw new Error(`Unrecognized scanner severity: ${value}`);
  return result;
}

export function normalizeFindings(repository, image, grype) {
  if (!Array.isArray(image.Results) || !Array.isArray(grype.matches) ||
      (repository && !Array.isArray(repository.Results))) {
    throw new Error("Incomplete scanner reports: expected Trivy Results and Grype matches");
  }
  const aliases = new Map();
  for (const match of grype.matches) {
    const ids = unique([match.vulnerability.id, ...(match.relatedVulnerabilities ?? []).map((v) => v.id)]);
    const cves = ids.filter((id) => /^CVE-\d{4}-\d+$/.test(id));
    if (cves.length === 1) {
      for (const id of ids) {
        if (aliases.has(id) && aliases.get(id) !== cves[0]) {
          throw new Error(`Ambiguous advisory alias: ${id}`);
        }
        aliases.set(id, cves[0]);
      }
    }
  }
  const findings = new Map();
  function add(record) {
    record.advisory = aliases.get(record.advisory) ?? record.advisory;
    for (const name of ["scope", "ecosystem", "package", "advisory", "version"]) {
      required(record[name], name);
    }
    const key = JSON.stringify([record.scope, record.ecosystem, record.package, record.advisory]);
    const previous = findings.get(key);
    const result = previous ?? {
      key, scope: record.scope, ecosystem: record.ecosystem, package: record.package,
      advisory: record.advisory, severity: "Unknown", versions: [], fixes: [],
      scanners: [], knownExploited: false, exploitedProducts: [], epss: null,
    };
    if (severities.indexOf(record.severity) > severities.indexOf(result.severity)) {
      result.severity = record.severity;
    }
    result.versions = unique([...result.versions, record.version]);
    result.fixes = unique([...result.fixes, ...record.fixes]);
    result.scanners = unique([...result.scanners, record.scanner]);
    result.knownExploited ||= record.knownExploited;
    result.exploitedProducts = unique([...result.exploitedProducts, ...(record.exploitedProducts ?? [])]);
    if (record.epss !== null) result.epss = Math.max(result.epss ?? 0, record.epss);
    findings.set(key, result);
  }
  for (const [scope, report] of [["repository", repository], ["image", image]]) {
    for (const result of report?.Results ?? []) {
      if (result.Vulnerabilities != null && !Array.isArray(result.Vulnerabilities)) {
        throw new Error("Invalid Trivy vulnerability list");
      }
      for (const vulnerability of result.Vulnerabilities ?? []) {
        add({
          scope, ecosystem: ecosystems[result.Type] ?? result.Type,
          package: vulnerability.PkgName, version: vulnerability.InstalledVersion,
          advisory: vulnerability.VulnerabilityID, severity: severity(vulnerability.Severity),
          fixes: (vulnerability.FixedVersion ?? "").split(",").map((v) => v.trim()).filter(Boolean),
          scanner: "Trivy", knownExploited: false, epss: null,
        });
      }
    }
  }
  for (const match of grype.matches) {
    const vulnerability = match.vulnerability;
    const intelligence = [vulnerability, ...(match.relatedVulnerabilities ?? [])];
    for (const item of intelligence) {
      if ((item.knownExploited != null && !Array.isArray(item.knownExploited)) ||
          (item.epss != null && !Array.isArray(item.epss))) {
        throw new Error("Invalid Grype exploitation intelligence");
      }
    }
    const epss = intelligence.flatMap((item) => item.epss ?? []).map((item) => {
      if (typeof item.epss !== "number" || item.epss < 0 || item.epss > 1) {
        throw new Error("Invalid EPSS probability");
      }
      return item.epss;
    });
    add({
      scope: "image", ecosystem: match.artifact.type, package: match.artifact.name,
      version: match.artifact.version, advisory: vulnerability.id,
      severity: severity(vulnerability.severity),
      fixes: vulnerability.fix?.state === "fixed" ? vulnerability.fix.versions : [],
      scanner: "Grype", knownExploited: intelligence.some((item) => item.knownExploited?.length > 0),
      exploitedProducts: intelligence.flatMap((item) => item.knownExploited ?? [])
        .map((item) => [item.vendorProject, item.product].filter(Boolean).join(" ")).filter(Boolean),
      epss: epss.length ? Math.max(...epss) : null,
    });
  }
  return [...findings.values()];
}

export function certificates(pem) {
  const blocks = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g);
  if (!blocks?.length) throw new Error("Empty or invalid certificate bundle");
  return [...new Map(blocks.map((block) => {
    const certificate = new X509Certificate(block);
    const fingerprint = certificate.fingerprint256.replaceAll(":", "").toLowerCase();
    return [fingerprint, {
      fingerprint,
      subject: certificate.subject,
      name: certificate.subject.match(/^CN=(.+)$/m)?.[1] ?? certificate.subject,
      expires: new Date(certificate.validTo).toISOString(),
    }];
  })).values()];
}

export function inspectTrust(referencePEM, stores, now) {
  const reference = certificates(referencePEM);
  const fingerprints = new Set(reference.map((certificate) => certificate.fingerprint));
  const inventory = Object.entries(stores).flatMap(([store, pem]) =>
    certificates(pem).map((certificate) => ({
      ...certificate, store, key: `${store}:${certificate.fingerprint}`,
      outsideReference: !fingerprints.has(certificate.fingerprint),
      expired: Date.parse(certificate.expires) <= Date.parse(now),
    })));
  return {
    referenceURL: "https://curl.se/ca/cacert.pem",
    referenceSHA256: createHash("sha256").update(referencePEM).digest("hex"),
    referenceCertificates: reference.length,
    inventory,
    review: inventory.filter((certificate) => certificate.outsideReference || certificate.expired),
  };
}

export function compare(current, previous) {
  if (!previous) return null;
  if (previous.schema !== current.schema || previous.target !== current.target ||
      !Array.isArray(previous.findings) || !Array.isArray(previous.trust?.review)) {
    throw new Error("Baseline schema or target does not match this scan");
  }
  const old = new Map(previous.findings.map((finding) => [finding.key, finding]));
  const present = new Set(current.findings.map((finding) => finding.key));
  const oldTrust = new Map(previous.trust.review.map((certificate) => [certificate.key, certificate]));
  return {
    runURL: previous.context.runURL,
    scannedAt: previous.context.scannedAt,
    added: current.findings.filter((finding) => !old.has(finding.key)),
    gone: previous.findings.filter((finding) => !present.has(finding.key)),
    attention: current.findings.filter((finding) => {
      const prior = old.get(finding.key);
      return attention(finding) && (!prior || !attention(prior) ||
        (finding.knownExploited && !prior.knownExploited));
    }),
    trust: current.trust.review.filter((certificate) => {
      const prior = oldTrust.get(certificate.key);
      return !prior || (certificate.expired && !prior.expired) ||
        (certificate.outsideReference && !prior.outsideReference);
    }),
  };
}

function rank(a, b) {
  return Number(b.knownExploited) - Number(a.knownExploited) ||
    severities.indexOf(b.severity) - severities.indexOf(a.severity) ||
    (b.epss ?? 0) - (a.epss ?? 0) || a.key.localeCompare(b.key);
}

function location(finding) {
  return `${finding.scope}: ${finding.ecosystem === "apk" ? "OS" : finding.ecosystem}`;
}

function findingTable(findings, limit = 10) {
  const lines = [
    "| Advisory | Package | Where | Severity | Exploitation signal | Example fixed version* |",
    "| --- | --- | --- | --- | --- | --- |",
  ];
  for (const finding of [...findings].sort(rank).slice(0, limit)) {
    const signal = finding.knownExploited ? `KEV${finding.exploitedProducts.length ? `: ${finding.exploitedProducts.join(", ")}` : ""}; verify package match` :
      finding.epss === null ? "No EPSS supplied" : `EPSS ${(finding.epss * 100).toFixed(2)}%`;
    lines.push(`| ${cell(finding.advisory)} | ${cell(finding.package)} | ${cell(location(finding))} | ${finding.severity} | ${cell(signal)} | ${cell(finding.fixes[0] ?? "None listed")} |`);
  }
  if (findings.length > limit) lines.push("", `Showing ${limit} of ${findings.length}; complete details are in the report artifact.`);
  lines.push("", "*Fixed versions are advisory-specific alternatives, not a version guaranteed to fix the entire dependency tree.");
  return lines;
}

export function render(state, changes) {
  const findings = state.findings;
  const exploited = findings.filter((finding) => finding.knownExploited);
  const fixableHigh = findings.filter((finding) => high(finding) && finding.fixes.length > 0);
  const candidates = findings.filter(attention);
  const lines = [
    `# Documentation security monitor: ${state.target === "production" ? "production-manifest image" : "commit build"}`,
    "",
    `Scanned: ${cell(state.context.scannedAt)}. [Workflow run](${state.context.runURL}).`,
    `Image reference: \`${cell(state.context.reference)}\`.`,
    `Immutable local image ID: \`${cell(state.context.image)}\`.`,
    "",
    state.target === "production"
      ? `Production selection comes from notification-manifests commit \`${cell(state.context.manifestCommit)}\`; live cluster state was not queried.`
      : `Built from Documentation commit \`${cell(state.context.commit)}\`; this is not a deployed-image certification.`,
    "",
    "## What needs attention",
    "",
    `- **${exploited.length} package/advisory matches involve CVEs listed as exploited in the wild.** Check applicability first; this is not evidence that Notify was exploited.`,
    `- **${fixableHigh.length} Critical/High package/advisory matches list a fix.** These overlap with the line above.`,
    `- **${state.trust.review.length} certificate/store entries need review** against the reference below; differences are not automatically unsafe.`,
    "",
    "Counts collapse repeated package copies and shared advisory aliases where unambiguous. Repository and image matches remain separate. Highest scanner severity is shown; reachability and platform applicability are not established.",
    "",
    "## What changed",
    "",
  ];
  if (changes) {
    lines.push(
      `Compared with the [previous successful scan](${changes.runURL}) from ${cell(changes.scannedAt)}:`,
      `- ${changes.added.length} newly reported matches; ${changes.gone.length} no longer reported (not necessarily fixed).`,
      `- **${changes.attention.length} new or newly prioritized vulnerability review candidates**, including newly known-exploited matches or newly available fixes.`,
      `- **${changes.trust.length} new certificate review entries.**`,
      "Changes can come from the image, vulnerability databases, or the certificate reference; they are not necessarily newly disclosed vulnerabilities.",
    );
    if (changes.attention.length) lines.push("", ...findingTable(changes.attention));
  } else {
    lines.push("**No comparable retained baseline.** This is an initial snapshot, not evidence that there are no new findings. Artifacts expire after 3 days.");
  }
  lines.push("", "## Where to start", "");
  if (exploited.length) {
    lines.push("### Known-exploited CVEs to investigate", "", ...findingTable(exploited), "");
  }
  const groups = new Map();
  for (const finding of candidates) {
    const key = JSON.stringify([finding.scope, finding.ecosystem, finding.package]);
    const group = groups.get(key) ?? { ...finding, findings: [], versions: [] };
    group.findings.push(finding);
    group.versions = unique([...group.versions, ...finding.versions]);
    if (rank(finding, group) < 0) {
      group.knownExploited = finding.knownExploited;
      group.severity = finding.severity;
      group.epss = finding.epss;
    }
    groups.set(key, group);
  }
  if (groups.size) {
    lines.push(
      "### Upgrade candidates, grouped to avoid hundreds of repeated rows",
      "",
      "| Component | Where | Installed versions | Review candidates | Candidates with a fix |",
      "| --- | --- | --- | --- | --- |",
    );
    for (const group of [...groups.values()].sort(rank).slice(0, 12)) {
      const known = group.findings.filter((finding) => finding.knownExploited).length;
      lines.push(`| ${cell(group.package)} | ${cell(location(group))} | ${cell(group.versions.join(", "))} | ${group.findings.length}${known ? ` (${known} known-exploited)` : ""} | ${group.findings.filter((finding) => finding.fixes.length > 0).length} |`);
    }
    if (groups.size > 12) lines.push("", `Showing 12 of ${groups.size} component groups; see report-state.json for the rest.`);
  } else {
    lines.push("No known-exploited or fixable Critical/High matches were reported. Lower-severity and unfixed findings remain in the artifact.");
  }
  lines.push(
    "",
    "**Next steps:** verify applicable known-exploited matches first; refresh OS/base packages; update the dependencies bringing in old npm/Go build tools. A multi-stage build can remove unnecessary tools from the final image, but does not fix build-time or browser-bundled dependencies. Re-scan after changes.",
    "",
    "EPSS is an estimated probability of a CVE being exploited in the next 30 days, not the probability that Notify is vulnerable. Exploitation intelligence comes from Grype's database; Trivy-only matches may lack that enrichment.",
    `Grype database built: ${cell(state.databaseBuilt)}. Tools and database details are retained in the raw reports.`,
    "",
    "## Certificate-store review (not dependent on CVEs)",
    "",
    `Compared ${state.trust.inventory.length} certificate/store entries with ${state.trust.referenceCertificates} certificates from [curl's Mozilla-derived CA bundle](https://curl.se/docs/caextract.html), downloaded during this run.`,
    `Reference SHA-256: \`${state.trust.referenceSHA256}\`.`,
    "",
    "Checks cover the image's system CA bundle and Node's bundled roots, which are not necessarily its active roots. A certificate absent from the reference, or expired, is flagged for review only. Distro differences, cross-signing and legitimate private roots can explain differences. Mozilla trust constraints are not fully represented by a PEM bundle.",
  );
  if (state.trust.review.length) {
    lines.push("", "| Store | Certificate | Reason to review | SHA-256 prefix |", "| --- | --- | --- | --- |");
    for (const certificate of state.trust.review.slice(0, 12)) {
      const reasons = [certificate.outsideReference && "Not in reference", certificate.expired && "Expired"].filter(Boolean);
      lines.push(`| ${cell(certificate.store)} | ${cell(certificate.name)} | ${reasons.join("; ")} | ${certificate.fingerprint.slice(0, 12)} |`);
    }
    if (state.trust.review.length > 12) lines.push("", `Showing 12 of ${state.trust.review.length}; all certificates and differences are in report-state.json.`);
    lines.push("", "Complete fingerprints and all store entries are retained in report-state.json.");
  } else {
    lines.push("", "No out-of-reference or expired certificates were found in the two inspected stores.");
  }
  lines.push(
    "",
    "This can surface roots removed from the reference without waiting for a CVE, but it does not discover CA incidents before that reference changes or prove eMudhra remediation. Other embedded bundles, deployment-time mounts/overrides, conditional distrust rules and actual TLS rejection are **not assessed**.",
    "",
    "## Coverage and limitations",
    "",
    "- Trivy and Grype scan the same immutable image; Syft supplies its inventory. The commit-build target also scans repository dependencies, including development dependencies.",
    "- Daily runs recheck the production-manifest-selected public image even without a code push. They start only after this workflow is merged to the default branch.",
    "- Findings are informational. Collection/scanner/reporting errors fail visibly; a green run does not mean a clean image.",
    "- Full JSON reports, certificate bundles, image metadata, SBOM, and this readable report are in the scanner-pilot artifact for 3 days.",
  );
  return `${lines.join("\n")}\n`;
}

export function run(directory, baselinePath) {
  const context = readJSON(join(directory, "context.json"));
  if (!["build", "production"].includes(context.target) || !Number.isFinite(Date.parse(context.scannedAt))) {
    throw new Error("Invalid scan context");
  }
  const repository = context.target === "build" ? readJSON(join(directory, "trivy-repository.json")) : null;
  const grype = readJSON(join(directory, "grype-image.json"));
  const database = grype.descriptor?.db?.status;
  if (database?.valid !== true || !database.built) throw new Error("Grype database validity is not confirmed");
  if (!grype.descriptor.db.providers?.kev?.captured || !grype.descriptor.db.providers?.epss?.captured) {
    throw new Error("Grype KEV/EPSS feeds are missing; cannot report their absence as no exploitation");
  }
  const state = {
    schema: 1, target: context.target, context, databaseBuilt: database.built,
    findings: normalizeFindings(repository, readJSON(join(directory, "trivy-image.json")), grype),
    trust: inspectTrust(
      readFileSync(join(directory, "reference-ca.pem"), "utf8"),
      {
        system: readFileSync(join(directory, "system-ca.pem"), "utf8"),
        "Node bundled": readFileSync(join(directory, "node-ca.pem"), "utf8"),
      },
      context.scannedAt,
    ),
  };
  const previous = baselinePath && existsSync(baselinePath) ? readJSON(baselinePath) : null;
  const changes = compare(state, previous);
  const report = render(state, changes);
  writeFileSync(join(directory, "report-state.json"), `${JSON.stringify(state, null, 2)}\n`);
  writeFileSync(join(directory, "report.md"), report);
  writeFileSync(join(directory, "issue.md"), `${marker}\n${report}`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, [
      `attention_count=${state.findings.filter(attention).length + state.trust.review.length}`,
      `new_attention_count=${changes ? changes.attention.length + changes.trust.length : 0}`,
      `has_baseline=${changes !== null}`,
      "",
    ].join("\n"));
  }
  return { state, changes, report };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run(required(process.argv[2], "report directory"), process.argv[3]);
}
