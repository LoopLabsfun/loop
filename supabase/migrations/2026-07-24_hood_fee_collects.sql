-- Dedupe store for Hood (Pons) fee collects (app/api/hood/collect-fees POST).
-- One row per collect tx recorded into fee_ledger.
--
-- Why: the POST re-derives the amount from the chain, so a caller can't invent
-- fees — but WITHOUT this it could replay the same real tx hash repeatedly, and
-- each replay added the same ETH to the ledger again. The route is unauthenticated
-- (the tx is already public on-chain), so an inflated treasury figure was one
-- curl loop away. The unique tx_hash makes recording idempotent: the second
-- attempt is rejected before it touches fee_ledger.

create table if not exists public.hood_fee_collects (
  tx_hash      text primary key,
  project_key  text not null,
  eth          double precision not null default 0,
  recorded_at  timestamptz not null default now()
);

-- Service-role only (the API writes with the service key). No public access.
alter table public.hood_fee_collects enable row level security;
