-- Monthly graph-chat (LLM prose) allowance per plan, live-configurable in
-- billing_plan so Free accounts cannot burn unbounded LLM tokens.

alter table billing_plan
  add column if not exists monthly_chat_limit integer;

update billing_plan
  set monthly_chat_limit = 30
  where id = 'free' and monthly_chat_limit is null;

update billing_plan
  set monthly_chat_limit = 1000
  where id = 'pro' and monthly_chat_limit is null;

alter table billing_monthly_usage
  add column if not exists chats integer not null default 0;
