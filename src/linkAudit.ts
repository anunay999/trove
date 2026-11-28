/**
 * The read-only audit behind scripts/linkAudit.ts: every active edge that is
 * dangling or mis-scoped, with the repair it would get. See the script for the
 * rule and the categories. Kept in src so tests run the same statement.
 */
export const LINK_AUDIT_SQL = `
with active as (
  select e.id, e.predicate, e.owner_id, e.from_node_id, e.to_node_id
  from edge e
  where e.deleted_at is null and e.expired_at is null
), ends as (
  select a.*, nf.slug as from_slug, nt.slug as to_slug,
         nf.deleted_at is not null or nf.id is null as from_gone,
         nt.deleted_at is not null or nt.id is null as to_gone,
         so.id is not null as owner_is_space, so.kind as owner_kind, so.tenant_id as owner_tenant,
         sf.id as from_space, sf.kind as from_kind, sf.tenant_id as from_tenant,
         st.id as to_space, st.kind as to_kind, st.tenant_id as to_tenant
  from active a
  left join node nf on nf.id = a.from_node_id
  left join node nt on nt.id = a.to_node_id
  left join space so on so.id = a.owner_id
  left join space sf on sf.id = nf.owner_id
  left join space st on st.id = nt.owner_id
), judged as (
  select *,
    case
      when from_gone or to_gone then 'dangling'
      when not owner_is_space then 'owner_not_a_space'
      when owner_kind = 'shared' and (from_kind = 'private' or to_kind = 'private') then 'team_edge_private_end'
      when (from_space is distinct from owner_id and not (owner_kind = 'private' and from_kind = 'shared' and from_tenant = owner_tenant))
        or (to_space is distinct from owner_id and not (owner_kind = 'private' and to_kind = 'shared' and to_tenant = owner_tenant))
        then 'outside_owner_view'
      when owner_kind = 'private' and from_kind = 'shared' and to_kind = 'shared' then 'private_edge_team_ends'
      else null
    end as category
  from ends
)
select id, predicate, from_node_id, to_node_id, from_slug, to_slug, owner_id, owner_kind, category,
  case category
    when 'dangling' then 'expire (reason tombstoned); history keeps it'
    when 'team_edge_private_end' then 'supersede with the same link owned by the private end''s space'
    when 'outside_owner_view' then 'expire (reason invalidated); history keeps it'
    when 'private_edge_team_ends' then 'none by default: promoting it to the team is a decision'
    when 'owner_not_a_space' then 'none: pre-spaces row, listed for the count'
  end as repair
from judged
where category is not null
order by category, id`;
