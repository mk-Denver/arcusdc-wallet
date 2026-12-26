-- ArcPay gateway schema. Money columns are integer micro-USDC (bigint).
-- chain_id / source_chain_id store the EVM chain id from the chain registry
-- (Arc testnet 5042002, Arc mainnet 5042 today). Keep these columns when adding
-- another chain; do not collapse them into Arc-only constants.

create table if not exists api_keys (
  id text primary key,
  kind text not null check (kind in ('secret', 'publishable')),
  key_hash text not null unique,
  key_prefix text,
  label text,
  created_at timestamptz not null default now(),
  revoked_at timestamptz
);
alter table api_keys add column if not exists key_prefix text;

create table if not exists invoices (
  id text primary key,
  external_id text,
  amount_micro bigint not null,
  currency text not null default 'USDC',
  status text not null default 'open',
  description text,
  metadata jsonb not null default '{}'::jsonb,
  success_url text,
  cancel_url text,
  mobile_deep_link text,
  deposit_address text not null,
  salt text not null,
  address_mode text not null default 'demo',
  amount_paid_micro bigint not null default 0,
  source_chain_id integer,
  payer_address text,
  payment_tx_hash text,
  expires_at timestamptz not null,
  paid_at timestamptz,
  cancelled_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table invoices add column if not exists cancelled_at timestamptz;
create index if not exists invoices_status_idx on invoices (status);
create index if not exists invoices_deposit_idx on invoices (deposit_address);
create unique index if not exists invoices_external_id_idx on invoices (external_id) where external_id is not null;

create table if not exists payments (
  id text primary key,
  invoice_id text not null references invoices(id) on delete cascade,
  chain_id integer not null,
  asset text not null default 'USDC',
  amount_micro bigint not null,
  tx_hash text,
  log_index integer,
  block_number bigint,
  from_address text,
  status text not null default 'detected',
  confirmations integer not null default 0,
  detected_at timestamptz not null default now(),
  confirmed_at timestamptz,
  swept_block_number bigint,
  unique (chain_id, tx_hash, log_index)
);
alter table payments add column if not exists swept_block_number bigint;
create index if not exists payments_invoice_idx on payments (invoice_id);

create table if not exists sweeps (
  id text primary key,
  invoice_id text not null references invoices(id) on delete cascade,
  source_chain_id integer not null,
  amount_micro bigint not null,
  status text not null default 'pending',
  tx_hashes jsonb not null default '[]'::jsonb,
  error text,
  block_number bigint,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table sweeps add column if not exists block_number bigint;

create table if not exists webhook_endpoints (
  id text primary key,
  url text not null,
  secret text not null,
  enabled boolean not null default true,
  created_at timestamptz not null default now()
);

create table if not exists webhook_deliveries (
  id text primary key,
  endpoint_id text not null references webhook_endpoints(id) on delete cascade,
  event_id text not null,
  event_type text not null,
  payload jsonb not null,
  status text not null default 'pending',
  attempts integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  last_http_status integer,
  last_error text,
  created_at timestamptz not null default now(),
  delivered_at timestamptz
);
create index if not exists webhook_deliveries_due_idx on webhook_deliveries (status, next_attempt_at);

create table if not exists idempotency_keys (
  key text primary key,
  request_hash text not null,
  status_code integer not null,
  response jsonb not null,
  state text not null default 'completed',
  created_at timestamptz not null default now()
);
-- Upgrade older installs created before the `state` column existed.
alter table idempotency_keys add column if not exists state text not null default 'completed';

create table if not exists checkout_sessions (
  id text primary key,
  invoice_id text not null references invoices(id) on delete cascade,
  token_hash text not null unique,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create table if not exists chain_cursors (
  chain_id integer primary key,
  last_block bigint not null default 0,
  updated_at timestamptz not null default now()
);

create table if not exists events (
  id text primary key,
  type text not null,
  object_id text,
  payload jsonb not null,
  created_at timestamptz not null default now()
);
create index if not exists events_object_idx on events (object_id);

-- Self-hosted wallet account. One row: the owner's USDC wallet on the active chain.
create table if not exists wallet_accounts (
  id text primary key,
  address text not null,
  address_mode text not null default 'demo',
  simulated_balance_micro bigint not null default 0,
  ledger_ready boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table wallet_accounts add column if not exists ledger_ready boolean not null default false;

create table if not exists wallet_transfers (
  id text primary key,
  chain_id integer not null,
  direction text not null check (direction in ('in', 'out')),
  kind text not null,
  amount_micro bigint not null,
  fee_micro bigint not null default 0,
  counterparty text,
  tx_hash text,
  log_index integer,
  block_number bigint,
  status text not null default 'pending',
  memo text,
  invoice_id text,
  error text,
  created_at timestamptz not null default now(),
  confirmed_at timestamptz
);
create index if not exists wallet_transfers_created_idx on wallet_transfers (created_at desc);
create unique index if not exists wallet_transfers_chain_tx_idx
  on wallet_transfers (chain_id, tx_hash, log_index)
  where tx_hash is not null and log_index is not null;
create unique index if not exists wallet_transfers_invoice_idx
  on wallet_transfers (invoice_id)
  where invoice_id is not null and kind = 'invoice';

create table if not exists wallet_cursors (
  chain_id integer primary key,
  last_block bigint not null default 0,
  updated_at timestamptz not null default now()
);
