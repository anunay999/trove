/**
 * Broad-question retrieval eval: the synthetic half.
 *
 * Shape of the 2026-11-28 hosted report. "Where are we hitting limits in our
 * agent workflows and how we operate as a company?" came back as notes about
 * workbench agents, entity agent inputs, signal dispatch and a production
 * database: they share "agent" and "workflows" with the question and none of
 * its meaning. This corpus rebuilds that trap on purpose.
 *
 * - TRAP notes repeat the question's common words, hang off a busy hub and are
 *   read often (degree and activation both favour them).
 * - ANSWER notes share only the question's rarer words.
 * - Two questions have no answer in the corpus; the pack must say the match is
 *   weak instead of returning a confident list.
 *
 * Expected notes are named by hand. Keep the corpus deterministic: no model,
 * no network, so CI runs it on both drivers.
 */

export type EvalNote = {
  key: string;
  title: string;
  summary: string;
  content?: string;
  /** Keys this note links to (relates_to). */
  links?: string[];
  /** How many times to read it before the eval, to build activation. */
  reads?: number;
};

export type EvalQuestion = {
  id: string;
  question: string;
  /** Notes that answer it. Empty means the corpus has no answer: the pack must be flagged weak. */
  expected: string[];
};

const trap = (key: string, title: string, summary: string, content: string): EvalNote => ({
  key,
  title,
  summary,
  content,
  links: ["agent-platform-hub"],
  reads: 25,
});

export const notes: EvalNote[] = [
  // ---- hubs -----------------------------------------------------------------
  {
    key: "agent-platform-hub",
    title: "Agent platform",
    summary: "Hub for every agent workflow the company runs: workbench agents, entity agents, dispatch agents and their database.",
    content: "The agent platform is how the company runs agent workflows. Each agent workflow has an owner, a schedule and a database table.",
    reads: 60,
  },
  {
    key: "company-handbook",
    title: "Company handbook",
    summary: "Hub for how the company works: planning, reviews, onboarding, customers and money.",
    content: "Start here to find how the company works day to day.",
    reads: 40,
  },

  // ---- traps: common words, no meaning ----------------------------------------
  trap("workbench-agent-people-rows", "Workbench agent fills People rows",
    "The workbench agent workflow writes enrichment into People rows for the company.",
    "Workbench agent workflow: read the People table, call the agent, write the agent output back to the row. The agent workflow runs per company."),
  trap("entity-agent-inputs", "Entity agent inputs",
    "Which columns the entity agent workflow reads as inputs for each company record.",
    "Entity agent workflow inputs: company name, domain, address. The agent workflow validates each input before the agent runs."),
  trap("signal-dispatch-workflow", "Digital-signal dispatch workflow",
    "The dispatch agent workflow routes digital signals to the right company account.",
    "Dispatch agent workflow: signals arrive, the agent scores them, the workflow dispatches them to the company owner."),
  trap("agent-production-database", "Production database for agent workflows",
    "The production database that every agent workflow writes to, one schema per company.",
    "Agent workflows write to the production database. The company schema holds agent runs and workflow state."),
  trap("agent-workflow-template", "Agent workflow template",
    "Copy this template when the company adds a new agent workflow.",
    "Agent workflow template: name the agent, the workflow trigger, the company it serves, and the database table."),
  trap("shipping-label-agent", "Shipping label agent",
    "The fulfilment agent workflow prints shipping labels for each company order.",
    "Shipping label agent workflow: read the order, call the carrier, print the shipping label."),
  trap("build-pipeline-agents", "Build pipeline for agent workflows",
    "How the company builds and packages agent workflow images.",
    "Build pipeline: each agent workflow is built into an image and pushed for the company registry."),
  trap("billing-agent-invoice-rows", "Billing agent fills invoice rows",
    "The billing agent workflow copies usage into invoice rows for each company.",
    "Billing agent workflow: read usage, write invoice rows, mark the company account as billed."),
  trap("customer-data-sync-agent", "Customer data sync agent",
    "The sync agent workflow copies customer data rows between the company CRM and the database.",
    "Customer data sync agent workflow: pull customer rows, diff them, write them to the company database."),
  trap("messaging-queue-agent", "Messaging queue agent workflow",
    "The messaging agent workflow drains the company message queue into the database.",
    "Messaging queue agent workflow: read the queue, write each message to the database, ack it."),
  trap("cost-center-agent", "Cost center agent workflow",
    "The cost center agent workflow tags each company expense with a cost center.",
    "Cost center agent workflow: read expenses, call the agent, write the cost center to the database."),
  trap("product-usage-agent", "Product usage agent workflow",
    "The usage agent workflow counts product events per company into the database.",
    "Product usage agent workflow: read events, aggregate per company, write daily usage rows."),
  trap("deploy-agent-workflow", "Deploy agent workflow",
    "The deploy agent workflow rolls new agent images out to the company cluster.",
    "Deploy agent workflow: pull the image, roll the agent pods, record the workflow run."),
  trap("engineer-agent-assistant", "Engineer assistant agent",
    "The engineer assistant agent workflow drafts code for the company's engineers each week.",
    "Engineer assistant agent workflow: read the ticket, draft code, open a pull request for the engineer."),

  // ---- answers --------------------------------------------------------------
  {
    key: "model-rate-limits",
    title: "Model rate limits stall the overnight enrichment run",
    summary: "We keep hitting the provider's tokens-per-minute limit at 02:00, so the overnight run stalls for about 40 minutes.",
    content: "Limits we hit: tokens per minute on the model provider, and the 3 concurrent call cap on the dialer vendor.",
    links: ["company-handbook"],
  },
  {
    key: "context-window-handoffs",
    title: "Context window limits force session handoffs",
    summary: "Long sessions hit the context window limit; we hand off through notes and start a fresh session.",
    links: ["company-handbook"],
  },
  {
    key: "one-writer-per-checkout",
    title: "How we operate: one writer per checkout",
    summary: "We operate with one writing session per checkout; two writers in one tree overwrote each other twice.",
    links: ["company-handbook"],
  },
  {
    key: "ci-forty-minutes",
    title: "CI takes 40 minutes on every pull request",
    summary: "Shipping code is slowed most by CI: the full suite runs 40 minutes on every pull request.",
    links: ["company-handbook"],
  },
  {
    key: "single-reviewer-wait",
    title: "Pull requests wait days for one reviewer",
    summary: "Code review slows shipping: one reviewer approves everything, so pull requests wait two to three days.",
    links: ["company-handbook"],
  },
  {
    key: "monthly-planning",
    title: "The roadmap is set in the monthly planning review",
    summary: "We decide what to build next in the monthly planning review, from the ranked request list.",
    links: ["company-handbook"],
  },
  {
    key: "requests-ranked-in-linear",
    title: "Customer requests are logged and ranked in Linear",
    summary: "Every customer request goes into Linear with a count of who asked; planning picks from the top.",
    links: ["company-handbook"],
  },
  {
    key: "migrations-lock-tables",
    title: "Migrations that lock tables break deploys at peak",
    summary: "What goes wrong when we deploy: a migration that locks a hot table stalls the app during peak hours.",
    links: ["company-handbook"],
  },
  {
    key: "deploys-skip-queue-drain",
    title: "Deploys forget to drain the job queue",
    summary: "Deploys go wrong when the job queue is not drained first: half-run jobs restart and double-send.",
    links: ["company-handbook"],
  },
  {
    key: "finance-owns-refunds",
    title: "Finance owns invoices and refunds",
    summary: "Talk to Priya in finance about billing, invoices, refunds and anything to do with money.",
    links: ["company-handbook"],
  },
  {
    key: "dev-stack-needs-docker",
    title: "New engineers: the dev stack needs Docker running first",
    summary: "The first-week trip-up for new engineers: setup fails with a port error unless Docker is already running.",
    links: ["company-handbook"],
  },
  {
    key: "no-prod-access-until-day-three",
    title: "New hires get production read access on day three",
    summary: "New engineers trip over missing production access in their first week; it is granted on day three.",
    links: ["company-handbook"],
  },
  {
    key: "credentials-never-in-notes",
    title: "Credentials never go into shared notes",
    summary: "To keep customer data safe, passwords and keys never go into shared notes or tickets.",
    links: ["company-handbook"],
  },
  {
    key: "replica-reads-approved-writes",
    title: "Production reads use the replica; writes need approval",
    summary: "Customer data stays safe: reads go to the read replica, and every production write needs a typed approval.",
    links: ["company-handbook"],
  },
  {
    key: "human-go-before-customer-email",
    title: "Every customer email needs a human go before sending",
    summary: "Rule for messaging customers: drafts are fine, but nothing is sent to a customer without a person's go.",
    links: ["company-handbook"],
  },
  {
    key: "no-posts-in-shared-channels",
    title: "Never post in shared customer Slack channels",
    summary: "Rule for messaging customers in Slack: shared channels are read-only for agents.",
    links: ["company-handbook"],
  },
  {
    key: "embedding-reruns-doubled-bill",
    title: "Embedding re-runs doubled the October cloud bill",
    summary: "Our cloud costs went up because a backfill re-embedded every note twice in October.",
    links: ["company-handbook"],
  },
  {
    key: "idle-dev-stacks-cost",
    title: "Idle dev stacks cost $900 a month",
    summary: "Costs keep going up from dev stacks left running overnight; stop them when nobody is watching.",
    links: ["company-handbook"],
  },
  {
    key: "customers-only-use-search",
    title: "Most customers only use search, not the dashboard",
    summary: "What we learned about how customers use the product: four in five sessions are search only.",
    links: ["company-handbook"],
  },
  {
    key: "power-users-export-csv",
    title: "Power users export to CSV every week",
    summary: "Customers who use the product most export results to CSV weekly and work in spreadsheets.",
    links: ["company-handbook"],
  },
];

export const questions: EvalQuestion[] = [
  {
    id: "limits-agent-workflows",
    question: "Where are we hitting limits in our agent workflows and how we operate as a company?",
    expected: ["model-rate-limits", "context-window-handoffs", "one-writer-per-checkout"],
  },
  { id: "slows-shipping", question: "What slows down shipping code here?", expected: ["ci-forty-minutes", "single-reviewer-wait"] },
  { id: "decide-build-next", question: "How do we decide what to build next?", expected: ["monthly-planning", "requests-ranked-in-linear"] },
  { id: "deploy-goes-wrong", question: "What tends to go wrong when we deploy?", expected: ["migrations-lock-tables", "deploys-skip-queue-drain"] },
  { id: "billing-money-owner", question: "Who should I talk to about billing and money?", expected: ["finance-owns-refunds"] },
  {
    id: "first-week-engineers",
    question: "What do new engineers trip over in their first week?",
    expected: ["dev-stack-needs-docker", "no-prod-access-until-day-three"],
  },
  {
    id: "customer-data-safe",
    question: "How do we keep customer data safe?",
    expected: ["credentials-never-in-notes", "replica-reads-approved-writes"],
  },
  {
    id: "messaging-customers-rules",
    question: "What are the rules for messaging customers?",
    expected: ["human-go-before-customer-email", "no-posts-in-shared-channels"],
  },
  { id: "costs-going-up", question: "Why do our cloud costs keep going up?", expected: ["embedding-reruns-doubled-bill", "idle-dev-stacks-cost"] },
  {
    id: "how-customers-use-product",
    question: "What have we learned about how customers actually use the product?",
    expected: ["customers-only-use-search", "power-users-export-csv"],
  },
  { id: "unanswerable-office-pets", question: "What is our policy on bringing pets to the office?", expected: [] },
  { id: "unanswerable-eu-vat", question: "How do we handle VAT for EU invoices?", expected: [] },
];
