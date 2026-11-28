/**
 * List active links that are dangling or mis-scoped, with the repair each
 * would get. Read-only: it changes nothing, so the list can be reviewed first.
 *
 *   DATABASE_URL=... npm run links:audit [-- --json]
 *
 * The rule the list is judged against (src/agentOps.ts, remember):
 * an edge belongs to the space it was written in, and a viewer sees it only
 * when they can see that space and both of its ends. A private space sees
 * itself and its tenant's shared space; a shared space sees only itself.
 *
 * Categories, and the repair each would get (every repair supersedes or
 * expires the edge; none deletes it, so history keeps it):
 * - dangling: an end is missing or tombstoned -> expire it (reason
 *   tombstoned).
 * - team_edge_private_end: a team-owned edge touches a private note, so
 *   teammates see a link to a note they cannot open -> supersede it with the
 *   same link owned by the private end's space.
 * - outside_owner_view: an end sits where the edge's owner cannot see it
 *   (another tenant, or another person's private space) -> expire it.
 * - private_edge_team_ends: a person's own edge between two team notes,
 *   usually left behind by share ("its links stay private") -> no repair by
 *   default; listed because promoting it to the team is a decision.
 * - owner_not_a_space: the edge predates spaces and its owner is no space
 *   row -> no repair; listed so the count is known.
 */
import pg from "pg";
import { LINK_AUDIT_SQL } from "../src/linkAudit.js";



const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error("DATABASE_URL is required.");
  process.exit(2);
}
const pool = new pg.Pool({ connectionString });
try {
  const result = await pool.query(LINK_AUDIT_SQL);
  const active = await pool.query("select count(*)::int as n from edge where deleted_at is null and expired_at is null");
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify({ activeEdges: active.rows[0].n, findings: result.rows }, null, 2));
  } else {
    for (const row of result.rows) {
      console.log(`${row.category.padEnd(24)} edge ${row.id} ${row.from_slug ?? row.from_node_id} -[${row.predicate}]-> ${row.to_slug ?? row.to_node_id} | repair: ${row.repair}`);
    }
    const counts = new Map<string, number>();
    for (const row of result.rows) counts.set(row.category, (counts.get(row.category) ?? 0) + 1);
    console.log(`\n${result.rows.length} of ${active.rows[0].n} active edges need a look: ${[...counts].map(([key, n]) => `${key} ${n}`).join(", ") || "none"}`);
  }
} finally {
  await pool.end();
}
