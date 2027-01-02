import fs from "node:fs";

const ROOT_INDEX_TXT = "index.txt";
const OUTPUT_INDEX_JSON = "index.json";

const FETCH_TIMEOUT_MS = 15000;
const FETCH_RETRIES = 3;
const MAX_CONCURRENCY = 6;
const MAX_FAILURE_RATIO = 0.1;
const MIN_PLUGINS_RATIO = 0.9;

function normalizeRawRepoBase(repo) {
  const trimmed = String(repo || "").trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("https://raw.githubusercontent.com/")) {
    return trimmed.replace(/\/+$/, "") + "/";
  }
  if (trimmed.startsWith("https://github.com/")) {
    return (
      trimmed
        .replace(/\/+$/, "")
        .replace(
          "https://github.com/",
          "https://raw.githubusercontent.com/",
        ) + "/refs/heads/main/"
    );
  }
  return trimmed.replace(/\/+$/, "") + "/";
}

function buildFileUrl(repoRaw, folder, file) {
  const normalizedRepo = repoRaw.replace(/\/+$/, "") + "/";
  const normalizedFolder = String(folder || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
  const normalizedFile = String(file || "").replace(/^\/+/, "");

  if (!normalizedFolder) {
    return normalizedFile
      ? normalizedRepo + normalizedFile
      : normalizedRepo;
  }

  return normalizedFile
    ? `${normalizedRepo}${normalizedFolder}/${normalizedFile}`
    : `${normalizedRepo}${normalizedFolder}/`;
}

function parseLines(text) {
  return String(text || "")
    .split(/\r?\n/g)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}

async function fetchText(url) {
  let lastError;
  for (let attempt = 1; attempt <= FETCH_RETRIES; attempt++) {
    try {
      const response = await fetch(url, {
        headers: {
          "User-Agent": "astrobox-plugin-index-bot",
          "Accept": "text/plain,application/json;q=0.9,*/*;q=0.8",
        },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (response.ok) {
        return await response.text();
      }
      const error = new Error(`HTTP ${response.status} for ${url}`);
      // 4xx (except 429 rate limit) will not succeed on retry.
      if (response.status >= 400 && response.status < 500 && response.status !== 429) {
        error.permanent = true;
      }
      throw error;
    } catch (error) {
      lastError = error;
      if (error.permanent || attempt === FETCH_RETRIES) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** (attempt - 1)));
    }
  }
  throw lastError;
}

async function fetchJson(url) {
  return JSON.parse(await fetchText(url));
}

function normalizeManifest(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const manifest = {
    id: typeof raw.id === "string" && raw.id.length <= 128 &&
        /^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/.test(raw.id)
      ? raw.id
      : undefined,
    i18n: raw.i18n && typeof raw.i18n === "object" && !Array.isArray(raw.i18n)
      ? Object.fromEntries(Object.entries(raw.i18n)
          .filter(([locale, entry]) => /^[a-z]{2,3}(?:[-_][a-z0-9]{2,8})*$/i.test(locale) && entry && typeof entry === "object")
          .slice(0, 32).map(([locale, entry]) => [locale, {
            name: typeof entry.name === "string" ? entry.name.trim().slice(0, 128) : undefined,
            description: typeof entry.description === "string" ? entry.description.trim().slice(0, 2000) : undefined,
          }]))
      : undefined,
    name: typeof raw.name === "string" ? raw.name : "",
    icon: typeof raw.icon === "string" ? raw.icon : "",
    version: typeof raw.version === "string" ? raw.version : "",
    description:
      typeof raw.description === "string" ? raw.description : "",
    author: typeof raw.author === "string" ? raw.author : "",
    website: typeof raw.website === "string" ? raw.website : "",
    entry: typeof raw.entry === "string" ? raw.entry : "",
    wasi_version:
      typeof raw.wasi_version === "number"
        ? raw.wasi_version
        : Number(raw.wasi_version || 0),
    api_level:
      typeof raw.api_level === "number"
        ? raw.api_level
        : Number(raw.api_level || 0),
    permissions: Array.isArray(raw.permissions)
      ? raw.permissions.filter((item) => typeof item === "string")
      : [],
    additional_files: Array.isArray(raw.additional_files)
      ? raw.additional_files.filter((item) => typeof item === "string")
      : [],
  };
  return manifest.name ? manifest : null;
}

async function loadRepoEntries(repo, stats) {
  const repoRaw = normalizeRawRepoBase(repo);
  if (!repoRaw) return [];

  const folders = parseLines(await fetchText(`${repoRaw}index.txt`));
  const entries = [];

  for (const folder of folders) {
    try {
      const manifest = normalizeManifest(
        await fetchJson(buildFileUrl(repoRaw, folder, "manifest.json")),
      );
      if (!manifest) {
        stats.failedManifests++;
        console.warn(`[index] invalid manifest in ${repoRaw} :: ${folder}`);
        continue;
      }
      stats.okManifests++;
      entries.push({
        repo,
        folder,
        manifest,
      });
    } catch (error) {
      stats.failedManifests++;
      console.warn(
        `[index] failed to load manifest for ${repoRaw} :: ${folder}: ${error.message}`,
      );
    }
  }

  return entries;
}

function readPreviousPluginCount() {
  try {
    const previous = JSON.parse(fs.readFileSync(OUTPUT_INDEX_JSON, "utf8"));
    return Array.isArray(previous.plugins) ? previous.plugins.length : null;
  } catch {
    return null;
  }
}

async function main() {
  if (!fs.existsSync(ROOT_INDEX_TXT)) {
    throw new Error(`${ROOT_INDEX_TXT} not found`);
  }

  const repos = parseLines(fs.readFileSync(ROOT_INDEX_TXT, "utf8"));
  const results = new Array(repos.length);
  const stats = { failedRepos: 0, okManifests: 0, failedManifests: 0 };
  let next = 0;

  async function worker() {
    while (next < repos.length) {
      const index = next++;
      const repo = repos[index];
      try {
        results[index] = await loadRepoEntries(repo, stats);
      } catch (error) {
        results[index] = [];
        stats.failedRepos++;
        console.warn(`[index] failed to process repo ${repo}: ${error.message}`);
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(MAX_CONCURRENCY, repos.length) }, worker),
  );

  const plugins = results.flat();
  const totalManifests = stats.okManifests + stats.failedManifests;

  if (stats.failedRepos / repos.length > MAX_FAILURE_RATIO) {
    throw new Error(
      `Too many repos failed (${stats.failedRepos}/${repos.length}); refusing to overwrite ${OUTPUT_INDEX_JSON}`,
    );
  }
  if (totalManifests > 0 && stats.failedManifests / totalManifests > MAX_FAILURE_RATIO) {
    throw new Error(
      `Too many manifests failed (${stats.failedManifests}/${totalManifests}); refusing to overwrite ${OUTPUT_INDEX_JSON}`,
    );
  }
  const previousCount = readPreviousPluginCount();
  if (
    previousCount !== null &&
    plugins.length < previousCount * MIN_PLUGINS_RATIO &&
    process.env.ALLOW_INDEX_SHRINK !== "1"
  ) {
    throw new Error(
      `Plugin count dropped from ${previousCount} to ${plugins.length}; refusing to overwrite ${OUTPUT_INDEX_JSON} (set ALLOW_INDEX_SHRINK=1 to allow intentional removals)`,
    );
  }

  const output = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    source: ROOT_INDEX_TXT,
    plugins,
  };

  fs.writeFileSync(
    OUTPUT_INDEX_JSON,
    JSON.stringify(output, null, 2) + "\n",
    "utf8",
  );

  console.log(`Generated ${OUTPUT_INDEX_JSON} with ${plugins.length} plugin entries.`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
