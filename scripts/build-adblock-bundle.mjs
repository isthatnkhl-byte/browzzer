import fs from "node:fs";
import https from "node:https";
import path from "node:path";
import { ENGINE_VERSION, FiltersEngine } from "@ghostery/adblocker";

const EXTRA_LIST_URLS = [
  "https://adguardteam.github.io/AdGuardSDNSFilter/Filters/filter.txt",
  "https://raw.githubusercontent.com/hagezi/dns-blocklists/main/adblock/pro.plus.txt",
  "https://filters.adtidy.org/extension/ublock/filters/3.txt",
  "https://pgl.yoyo.org/adservers/serverlist.php?hostformat=adblockplus&showintro=0&mimetype=plaintext",
];

const COMPAT_RULES_PATH = path.resolve(process.cwd(), "assets", "compat-rules.txt");

function loadCompatRulesText() {
  return fs.existsSync(COMPAT_RULES_PATH) ? fs.readFileSync(COMPAT_RULES_PATH, "utf8") : "";
}

function fetchTextSafe(url, depth = 0) {
  return new Promise((resolve) => {
    if (depth > 4) return resolve("");
    const req = https.get(
      url,
      { headers: { "User-Agent": "Browzzer/1.1" }, timeout: 25000 },
      (res) => {
        if (
          res.statusCode &&
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          res.headers.location
        ) {
          res.resume();
          const nextUrl = new URL(res.headers.location, url).toString();
          resolve(fetchTextSafe(nextUrl, depth + 1));
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          resolve("");
          return;
        }
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
        res.on("error", () => resolve(""));
      },
    );
    req.on("timeout", () => {
      req.destroy();
      resolve("");
    });
    req.on("error", () => resolve(""));
  });
}

export async function buildCombinedAdblockEngine() {
  const prebuiltFull = await FiltersEngine.fromPrebuiltFull(fetch);
  const extraTexts = [];
  for (const url of EXTRA_LIST_URLS) {
    extraTexts.push(await fetchTextSafe(url));
  }

  const combinedExtraText = [...extraTexts, loadCompatRulesText()]
    .filter(Boolean)
    .join("\n");

  const extraEngine = FiltersEngine.parse(combinedExtraText, {
    loadCosmeticFilters: false,
  });
  extraEngine.resources = prebuiltFull.resources;

  return FiltersEngine.merge([prebuiltFull, extraEngine]);
}

async function main() {
  const outPath = path.resolve(process.cwd(), "assets", "adblock-engine.bin");
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const t0 = Date.now();
  const engine = await buildCombinedAdblockEngine();
  const binary = engine.serialize();
  fs.writeFileSync(outPath, binary);
  const { networkFilters, cosmeticFilters } = engine.getFilters();
  const metaPath = path.resolve(process.cwd(), "assets", "adblock-engine.meta.json");
  const meta = {
    engineVersion: ENGINE_VERSION,
    networkCount: networkFilters.length,
    cosmeticCount: cosmeticFilters.length,
    scriptletsCount: engine.resources.scriptlets.length || 4,
    updatedAt: new Date().toISOString().slice(0, 10),
  };
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));
  console.log(
    `Built ${outPath} (${(binary.byteLength / (1024 * 1024)).toFixed(2)} MB, ${meta.networkCount} network + ${meta.cosmeticCount} cosmetic rules in ${Date.now() - t0}ms)`,
  );
}

const isCli = process.argv[1] && path.resolve(process.argv[1]).endsWith("build-adblock-bundle.mjs");
if (isCli) {
  main().catch((err) => {
    console.error("Failed to build adblock bundle:", err);
    process.exit(1);
  });
}
