import type { Plugin } from "vite";
import { DEFINITION, FAQ, SITE } from "./src/content/landing.js";
import { RULE } from "./src/content/policy.js";
import { SOURCES, USE_CASES, USE_CASES_HEADING } from "./src/content/useCases.js";
import { foundingOffer, MB, OFFERS } from "./src/content/pricing.js";

/**
 * Writes the landing's search and answer-engine layer into index.html at
 * build (and dev) time, from the same content module the page renders:
 *
 * - title and description
 * - JSON-LD: Organization, WebSite, SoftwareApplication and FAQPage
 * - the page as plain text inside #root. Most AI crawlers never run the bundle
 *   and drop <noscript>, so without this they receive only the title.
 */
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function jsonLd(): string {
  const graph = {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "Organization",
        "@id": `${SITE.url}#org`,
        name: SITE.name,
        url: SITE.url,
        logo: `${SITE.url}favicon.svg`,
        sameAs: [SITE.github],
      },
      {
        "@type": "WebSite",
        "@id": `${SITE.url}#site`,
        name: SITE.name,
        url: SITE.url,
        description: SITE.description,
        publisher: { "@id": `${SITE.url}#org` },
      },
      {
        "@type": "SoftwareApplication",
        "@id": `${SITE.url}#app`,
        name: SITE.name,
        description: DEFINITION,
        url: SITE.url,
        applicationCategory: "DeveloperApplication",
        applicationSubCategory: "Company brain and shared memory for AI agents",
        operatingSystem: "Any",
        license: "https://opensource.org/licenses/MIT",
        isAccessibleForFree: true,
        codeRepository: SITE.github,
        featureList: Object.values(USE_CASES).map((use) => `${use.name}: ${use.pitch}`),
        keywords: "company brain, AI agent memory, shared memory, context API, retrieval receipts, source citations, knowledge graph, MCP server, Claude Code, Codex, Cursor",
        publisher: { "@id": `${SITE.url}#org` },
      },
      {
        "@type": "FAQPage",
        mainEntity: FAQ.map((f) => ({
          "@type": "Question",
          name: f.q,
          acceptedAnswer: { "@type": "Answer", text: f.a },
        })),
      },
    ],
  };
  // JSON inside <script> must not be able to close the tag.
  return `<script type="application/ld+json">${JSON.stringify(graph).replace(/</g, "\\u003c")}</script>`;
}

function fallback(): string {
  const li = (s: string) => `<li>${s}</li>`;
  const { free, pro } = OFFERS;
  const examples = [...SOURCES, ...Object.values(USE_CASES).slice(1)];
  const limits = (plan: typeof free | typeof pro) =>
    `${plan.monthlyRecallLimit.toLocaleString("en-US")} monthly lookups, ${plan.monthlyChatLimit.toLocaleString("en-US")} monthly AI graph chats, ` +
    `${plan.noteLimit.toLocaleString("en-US")} active notes and ${plan.importBytesLimit / MB} MB of imported text`;
  return [
    `<main class="page-text">`,
    `<h1>${esc(SITE.tagline.join(" "))}</h1>`,
    `<p>${esc(SITE.lead)}</p>`,
    `<h2>Sample receipts</h2><p>${esc(RULE.question)} Before: ${esc(RULE.before)} After: ${esc(RULE.after)}</p>`,
    `<h2>What is Trove?</h2><p>${esc(DEFINITION)}</p>`,
    `<h2>${esc(USE_CASES_HEADING)}</h2><p>Trove supplies the notes. Your model writes the answer. Every example here uses sample data.</p><ul>${examples.map((use) => li(`<strong>${esc("name" in use ? use.name : use.source)}.</strong> ${"pitch" in use ? esc(use.pitch) + " " : ""}Ask: &ldquo;${esc(use.ask)}&rdquo; Trove returned: ${esc(use.answer)} Source: ${esc(use.note)}`)).join("")}</ul>`,
    `<h2>Common questions</h2>${FAQ.map((f) => `<h3>${esc(f.q)}</h3><p>${esc(f.a)}</p>`).join("")}`,
    `<h2 id="pricing">Pricing</h2><ul>`,
    li(`Free includes ${limits(free)} for US$${free.priceUsdMonthly}.`),
    li(`Pro includes ${limits(pro)} for US$${pro.priceUsdMonthly} per month or US$${pro.priceUsdYearly} per year. Paid plans renew until cancelled. Tax is calculated at checkout.`),
    li("Enterprise is custom, for shared team spaces, higher limits or help with self-hosting. Send an enquiry from the pricing section."),
    li(esc(foundingOffer)),
    li("Self-host the MIT-licensed server on your own PostgreSQL database."),
    `</ul>`,
    `<h2>Connect Claude Code</h2><pre><code>${esc(SITE.connect)}</code></pre>`,
    `<ul>${li(`<a href="${SITE.github}">Source code on GitHub</a>`)}${li(`<a href="${SITE.docs}">Docs</a>`)}${li(`<a href="${SITE.api}">API reference</a>`)}${li(`<a href="/llms.txt">llms.txt</a>`)}</ul>`,
    `<p><a href="/terms">Terms of Service</a> &middot; <a href="/privacy">Privacy Policy</a> &middot; <a href="/refund-policy">Refund and Cancellation Policy</a> &middot; Contact: <a href="mailto:${SITE.contact}">${SITE.contact}</a></p>`,
    `</main>`,
  ].join("");
}

export function seo(): Plugin {
  return {
    name: "trove-seo",
    transformIndexHtml(html) {
      return html
        .replaceAll("%SEO_TITLE%", esc(SITE.title))
        .replaceAll("%SEO_DESCRIPTION%", esc(SITE.description))
        .replace("<!--seo:jsonld-->", jsonLd())
        .replace("<!--seo:fallback-->", fallback());
    },
  };
}
