import type { Plugin } from "vite";
import { DEFINITION, FAQ, SITE, STEPS } from "./src/content/landing.js";

/**
 * Writes the landing's search and answer-engine layer into index.html at
 * build (and dev) time, from the same content module the page renders:
 *
 * - title and description
 * - JSON-LD: Organization, WebSite, SoftwareApplication, FAQPage and HowTo
 * - a full-text fallback inside <noscript>, so a crawler that never runs the
 *   bundle still reads the definition, the steps and every
 *   FAQ answer.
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
        applicationSubCategory: "Agent memory API and MCP server",
        operatingSystem: "Any",
        license: "https://opensource.org/licenses/MIT",
        isAccessibleForFree: true,
        codeRepository: SITE.github,
        featureList: STEPS.map((step) => step.title),
        keywords: "MCP memory server, AI agent memory, long-term memory for Claude Code, Codex, Cursor, knowledge graph, Model Context Protocol",
        publisher: { "@id": `${SITE.url}#org` },
      },
      {
        "@type": "HowTo",
        name: "Trace a policy change with Trove",
        step: STEPS.map((s, i) => ({ "@type": "HowToStep", position: i + 1, name: s.title, text: s.body })),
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
  return [
    `<main>`,
    `<h1>${esc(SITE.tagline)}</h1>`,
    `<p>${esc(SITE.description)}</p>`,
    `<h2>What is Trove?</h2><p>${esc(DEFINITION)}</p>`,
    `<h2>How it works</h2><ol>${STEPS.map((s) => li(`<strong>${esc(s.title)}</strong> ${esc(s.body)}`)).join("")}</ol>`,
    `<h2>Questions, answered</h2>${FAQ.map((f) => `<h3>${esc(f.q)}</h3><p>${esc(f.a)}</p>`).join("")}`,
    `<h2>Pricing</h2><ul>${li("Free: US$0, with usage limits.")}${li("Pro: US$15 per month, or US$144 per year. Renews automatically until cancelled; tax calculated at checkout.")}${li("Founding members: Pro free until 31 March 2027, then US$10 per month.")}</ul>`,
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
