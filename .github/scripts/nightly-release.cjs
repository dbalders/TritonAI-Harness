const path = require("node:path");
const { readManagedPluginCatalog } = require("./managed-plugins/plugin-catalog.cjs");
const { parseGitHubRepository } = require("./managed-plugins/plugin-provenance.cjs");

const NIGHTLY_TAG = /^v\d+\.\d+\.\d+-nightly\.\d{8}\.[1-9]\d*$/;
// The downstream repository is moving from dbalders to the UCSD organization; accept
// both owners so the scheduled nightly keeps publishing across the transfer.
const NIGHTLY_REPOSITORIES = new Set(["dbalders/TritonAI-Harness", "UCSD/TritonAI-Harness"]);
const DEFAULT_NIGHTLY_CATALOG_PATH = path.resolve(
  __dirname,
  "../../config/managed-plugin-catalog.nightly.json",
);

function assertNightlyPublication({ repository, ref, defaultBranch, tag }) {
  if (!NIGHTLY_REPOSITORIES.has(repository))
    throw new Error("Nightly publication is restricted to the downstream repository.");
  if (ref !== `refs/heads/${defaultBranch}`)
    throw new Error("Publish nightlies only from the default branch.");
  if (!NIGHTLY_TAG.test(tag))
    throw new Error(
      "Only dated nightly tags can be published. Stable releases are forbidden here.",
    );
}

function parsePluginsCommit(body) {
  let lastMatch = null;
  for (const match of String(body || "").matchAll(/^Plugins commit:\s*([a-f0-9]{40})\s*$/gm)) {
    lastMatch = match[1];
  }
  return lastMatch;
}

async function resolveTrackedPluginsCommit({ github, catalogPath = DEFAULT_NIGHTLY_CATALOG_PATH }) {
  const catalog = readManagedPluginCatalog(catalogPath);
  const trackedRef = catalog.source.ref;
  if (!trackedRef || !trackedRef.startsWith("refs/heads/")) {
    return catalog.source.commit;
  }
  const parsed = parseGitHubRepository(catalog.source.repository);
  if (!parsed) {
    throw new Error("Nightly plugin catalog repository must be a GitHub URL.");
  }
  const { data: commit } = await github.rest.repos.getCommit({
    owner: parsed.owner,
    repo: parsed.repository,
    ref: trackedRef.slice("refs/heads/".length),
  });
  return typeof commit?.sha === "string" ? commit.sha.toLowerCase() : null;
}

async function resolveNightly({
  github,
  context,
  core,
  enabled,
  catalogPath = DEFAULT_NIGHTLY_CATALOG_PATH,
}) {
  const publish =
    context.eventName === "schedule" || String(context.payload.inputs?.publish) === "true";
  const repository = `${context.repo.owner}/${context.repo.repo}`;
  const defaultBranch = context.payload.repository.default_branch;
  if (publish)
    assertNightlyPublication({
      repository,
      ref: context.ref,
      defaultBranch,
      tag: "v0.0.0-nightly.20000101.1",
    });
  core.setOutput("ref", context.sha);
  core.setOutput("publish", String(publish));
  if (context.eventName === "schedule" && enabled !== "1") {
    core.setOutput("build", "false");
    core.notice("Scheduled nightly publishing is not enabled.");
    return;
  }
  const { data: stable } = await github.rest.repos.getLatestRelease(context.repo);
  if (!/^v\d+\.\d+\.\d+$/.test(stable.tag_name) || stable.prerelease || stable.draft)
    throw new Error("Expected a published stable baseline.");
  core.setOutput("stable_version", stable.tag_name.slice(1));
  if (context.eventName === "schedule") {
    const releases = await github.paginate(github.rest.repos.listReleases, {
      ...context.repo,
      per_page: 100,
    });
    const latest = releases
      .filter((r) => r.prerelease && !r.draft && NIGHTLY_TAG.test(r.tag_name))
      .sort((a, b) => Date.parse(b.published_at) - Date.parse(a.published_at))[0];
    if (latest) {
      const { data: commit } = await github.rest.repos.getCommit({
        ...context.repo,
        ref: latest.tag_name,
      });
      if (commit.sha === context.sha) {
        const currentPluginsCommit = await resolveTrackedPluginsCommit({ github, catalogPath });
        const previousPluginsCommit = parsePluginsCommit(latest.body);
        if (currentPluginsCommit && previousPluginsCommit === currentPluginsCommit) {
          core.setOutput("build", "false");
          core.notice("No Harness or Plugins changes since the last successful nightly.");
          return;
        }
      }
    }
  }
  core.setOutput("build", "true");
}

module.exports = {
  NIGHTLY_TAG,
  assertNightlyPublication,
  parsePluginsCommit,
  resolveNightly,
  resolveTrackedPluginsCommit,
};
