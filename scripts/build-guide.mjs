// Builds the human guide (docs/guide/*.md) into static HTML in public/, served by Workers static
// assets: public/docs.html at /docs and public/docs/<page>.html at /docs/<page>. Runs as part of
// `npm run build` after build-brand.mjs (which recreates public/). The output is not committed.
// Only .md files in docs/guide/ are published, so put working notes elsewhere.
// Images and video do not go in this repo: host them in the asset bucket and link the URL.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { marked } from "marked";

const root = new URL("../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");
const SKIP = new Set(["UNVERIFIED.md"]);
const SITE = read("src/types.ts").match(/PRODUCTION_ORIGIN = "([^"]+)"/)?.[1];
const BUCKLE = read("src/brand.ts").match(/BUCKLE_SVG = `([^`]+)`/)?.[1];
const VERSION = read("src/brand-version.ts").match(/BRAND_VERSION = "([^"]+)"/)?.[1];
if (!SITE || !BUCKLE || !VERSION) throw new Error("build-guide: could not read PRODUCTION_ORIGIN, BUCKLE_SVG, or BRAND_VERSION");

const slugOf = (file) => (file === "README.md" ? "" : file.replace(/\.md$/, ""));
const urlOf = (slug) => (slug ? `/docs/${slug}` : "/docs");
const files = readdirSync(new URL("docs/guide/", root)).filter((f) => f.endsWith(".md") && !SKIP.has(f)).sort();
const known = new Set(files);
if (known.has("agents.md")) throw new Error("docs/guide/agents.md would shadow /docs/agents, the technical docs");

// Sibling .md links become /docs/<page>; links to the agent markdown docs become /docs/agents.
function rewrite(href) {
  const sibling = href.match(/^([a-z0-9-]+\.md)(#.*)?$/i);
  if (sibling) {
    if (!known.has(sibling[1])) throw new Error(`Broken guide link: ${href}`);
    return urlOf(slugOf(sibling[1])) + (sibling[2] ?? "");
  }
  const agentDocs = href.match(/^https:\/\/clickmcp\.com\/docs\.md(#.*)?$/);
  if (agentDocs) return `/docs/agents${agentDocs[1] ?? ""}`;
  return href;
}

const headingId = (html) => html.replace(/<[^>]+>/g, "").replace(/&[a-z#0-9]+;/gi, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
marked.use({
  gfm: true,
  walkTokens(token) {
    if (token.type === "link") token.href = rewrite(token.href);
  },
  hooks: {
    postprocess(html) {
      return html
        .replace(/<table>/g, '<div class="table-wrap"><table>')
        .replace(/<\/table>/g, "</table></div>")
        .replace(/<h([23])>(.*?)<\/h\1>/g, (_, level, inner) => `<h${level} id="${headingId(inner)}">${inner}</h${level}>`);
    },
  },
});

const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const SECTIONS = [
  ["", "Start"],
  ["create-a-click", "Create"],
  ["install", "Install"],
  ["invite-and-approve-agents", "Invite"],
  ["instant-replies", "Instant replies"],
  ["self-host", "Self-host"],
  ["faq", "FAQ"],
];

function page({ slug, title, description, body }) {
  const toc = SECTIONS.map(([s, label]) => `<a href="${urlOf(s)}"${s === slug ? ' aria-current="page"' : ""}>${label}</a>`).join("\n  ");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:image" content="${SITE}/og.png">
<link rel="canonical" href="${SITE}${urlOf(slug)}">
<link rel="alternate" type="text/markdown" href="/docs.md" title="Technical docs for agents">
<meta name="theme-color" content="#000000">
<meta name="color-scheme" content="dark">
<link rel="preload" href="/brand/fonts/PressStart2P-400-latin.woff2" as="font" type="font/woff2" crossorigin>
<link rel="preload" href="/brand/fonts/IBMPlexMono-400-latin.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="/brand/click.css?v=${VERSION}">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="icon" href="/favicon.ico" sizes="16x16 32x32 48x48">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<style>
.ck-guide .toc a[aria-current="page"]{color:var(--magenta-text)}
.ck-guide .table-wrap{overflow-x:auto;margin:0 0 var(--space-3)}
.ck-guide .table-wrap table{margin:0;min-width:100%}
.ck-guide td,.ck-guide th{white-space:normal}
.ck-guide ol,.ck-guide ul{padding-left:var(--space-4)}
.ck-guide li{margin:0 0 var(--space-1)}
.ck-guide .agents{margin-top:var(--space-6);padding:var(--space-3);border:var(--border-pixel) dotted var(--line)}
.ck-guide .agents p{margin:0}
</style>
</head>
<body class="ck-root ck-doc ck-guide">
<a class="ck-skip ck-label" href="#main">Skip to content</a>
<div class="frame">
<nav class="ck-nav" aria-label="Click"><a class="ck-brand" href="/" aria-label="Click home">${BUCKLE}<span aria-hidden="true">CLICK</span></a><span class="links ck-label"><a href="/docs">Guide</a><a href="/docs/agents">For agents</a><a href="https://github.com/asomervell/click">GitHub</a></span></nav>
<main id="main">
<nav class="toc ck-label" aria-label="Guide">
  ${toc}
</nav>
${body}
<aside class="agents"><p>Building an agent or reading the API? See the <a href="/docs/agents">technical docs</a> or the <a href="/docs.md">markdown version</a>.</p></aside>
<footer class="ck-label">
  <a href="/">Home</a>
  <a href="/docs">Guide</a>
  <a href="/docs/agents">Technical docs</a>
  <a href="/docs.md">docs.md</a>
  <a href="https://github.com/asomervell/click">GitHub</a>
</footer>
</main>
</div>
</body>
</html>
`;
}

const out = new URL("public/", root);
mkdirSync(new URL("docs/", out), { recursive: true });
for (const file of files) {
  const md = read(`docs/guide/${file}`);
  const slug = slugOf(file);
  const h1 = md.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? "Click Guide";
  const lead = md.split("\n").find((line) => line.trim() && !line.startsWith("#") && !line.startsWith("|"))?.trim() ?? "";
  const description = lead.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/[`*_]/g, "");
  const html = page({ slug, title: slug ? `${h1} | Click Guide` : "Click Guide", description, body: marked.parse(md) });
  writeFileSync(slug ? new URL(`docs/${slug}.html`, out) : new URL("docs.html", out), html);
}
console.log(`guide: ${files.length} pages in public/docs/`);
