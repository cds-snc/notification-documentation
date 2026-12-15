# GC Notify documentation

This is the repository holding the technical documentation for GC Notify at https://notification.canada.ca.

## Content sources 
Content is largely based on [GOV.UK's Notify REST API Documentation](https://github.com/alphagov/notifications-tech-docs/tree/master/source/documentation) and [Australia's Notify Documentation by the Digital Transformation Agency](https://github.com/govau/notify/tree/master/docs/src/content). It is being adapted to the Canadian context.

## Documentation files
This repository holds documentation in various Markdown files:
- in English in [`src/en`](src/en)
- in French in [`src/fr`](src/fr)

## VuePress theme
The VuePress configuration is in [`src/.vuepress/config.js`](src/.vuepress/config.js). We use the default theme and the associated documentation [can be seen online](https://vuepress.vuejs.org/theme/default-theme-config.html).

## Sidebar
The sidebar is defined in [`src/.vuepress/config.js`](src/.vuepress/config.js). It's different in English and in French.

If you want to add pages or groups of pages, you should tweak the `sidebar` object.

This example sidebar defines a menu for 3 pages: `callbacks.md`, `limits.md` and then `api.md` in the `en` folder. If you created a new Markdown file and want to see it in the menu, it should be added in this object.

This example code also defines a group of pages, under the name "Clients" that is collapsable. The order of pages and their name works the same way.

```js
sidebar: {
  '/en/': [
    '/en/',
    '/en/callbacks',
    '/en/limits',
    '/en/api',
    {
     title: 'Clients',
     collapsable: true,
     children: [
      '/en/python',
      '/en/java',
     ]
   }
  ]
}
```
## Scanner pilot

The separate [pilot workflow](.github/workflows/scanner-pilot.yml) runs on branch
pushes (except `gh-pages`), manual dispatches, and daily at 12:30 UTC after merge
to the default branch. The existing [scheduled scan](.github/workflows/docker-vulnerability-scan.yml)
is unchanged. Nothing is published or deployed, and no AWS credentials are used.

Pushes evaluate both a fresh build of the commit and the public image selected
by `notification-manifests`' production configuration. Daily runs evaluate only
the production-manifest image; manual runs can select either target. The workflow
pins the manifests commit before resolving the image tag and records registry
digests and the local immutable image ID. It does not query live cluster state.

Trivy scans the image's OS/application packages and, for commit builds, repository
dependencies including development dependencies. Syft generates an image SBOM;
Grype scans it and supplies known-exploited vulnerability and EPSS intelligence.
Scanner versions are pinned; vulnerability databases refresh at scan time.

The readable Actions summary answers:

- **What needs attention?** Known-exploited CVE matches first, then fixable
  Critical/High findings grouped by component instead of hundreds of repeated rows.
  Findings are candidates for review, not confirmed exploitable paths.
- **What changed?** Newly reported findings, newly known-exploited matches,
  newly available fixes and certificate differences compared with the previous
  successful run on the same branch and target. A missing baseline is explicitly
  reported, never interpreted as "no new findings."
- **What about non-CVE certificate incidents?** The image's system CA bundle and
  Node's bundled roots are compared by SHA-256 fingerprint with a freshly downloaded
  [Mozilla-derived CA bundle](https://curl.se/docs/caextract.html). Expired or
  out-of-reference certificates are listed for review. Node's bundled roots are
  not necessarily its active roots. Legitimate distro/private-root differences
  are possible; this is not a universal allowlist, a live TLS rejection test, or
  proof of eMudhra remediation. Other embedded bundles, deployment-time
  overrides and Mozilla's additional distrust constraints are not assessed.

On default-branch production scans, one bot-owned tracking issue holds the latest
report. It is created when review candidates exist, updated without creating
duplicate issues, and receives a notification comment when a comparable baseline
shows new review candidates. Existing findings do not trigger daily comments.
Branch runs only preview reports. GitHub notification delivery depends on issue
subscription settings. Workflow failures remain visible in Actions.

The `scanner-pilot-build` and `scanner-pilot-production` artifacts contain
`report.md`, normalized `report-state.json`, raw scanner JSON, image metadata,
certificate bundles and the SBOM for **3 days**, the repository's retention limit.
This also limits change detection after prolonged gaps. Full normalized findings
retain their sources; shared advisory aliases and repeated package copies are
collapsed where unambiguous. Repository and image findings stay separate, and
scanner severity disagreements use the highest severity for review.
Trivy image SARIF is uploaded to GitHub Security under distinct target categories.

Findings are informational; build, collection, scanner and reporting errors still
fail the job. The pilot is not org-wide incident monitoring and cannot discover a
CA incident before its reference changes. The old scanner and production build's
SBOM publication are unchanged. Evaluate the prototype before replacing either.

The report generator has no npm dependencies. Run its focused tests with:

```sh
node --test scripts/security-monitor.test.mjs
```

## Local deployment using VuePress
For quick editing and hot reload a light-weight solution is to use VuePress. Listed below are instructions to run a local server for viewing the documentation content. 
1. Download packages and their dependencies
```commandline
npm install
```
2. Run the VuePress
```commandline
npm run dev
```

## Local deployment using Docker
A [`Dockerfile`](Dockerfile) is provided to anyone that wants to leverage Docker for deploying a webserver `nginx` for serving the documentation content.

**Prerequisites**
- Install Docker from https://www.docker.com

**Instructions**
1. Launch a terminal and navigate to the notification-documentation project root directory
2. Build the container with a tag, an example is listed below
```commandline
docker build -t cds/notification-documentation:0.1 .
```
3. Check that the image has been built successfully
```commandline
docker images
```
4. Launch the image on your local machine, the example below serves the pages at port 8000
```commandline
docker run -p 8000:80 cds/notification-documentation:0.1
```
5. Open up a web browser and navigate to http://localhost:8000 to view the content
