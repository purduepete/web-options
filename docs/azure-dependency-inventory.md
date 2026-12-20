# WebOptions Azure dependency inventory

Issue: [#7](https://github.com/purduepete/web-options/issues/7), part of the Azure exit [#6](https://github.com/purduepete/web-options/issues/6) (cutover target Sunday, February 21, 2027).
Taken 12/19/2026 from `main` at 57da68e and the live host jimbrownhome1. Values marked _proposed_ are inputs to #10 and #11, not decisions already applied.

## Summary

WebOptions has three live Azure connections and one indirect one:

| # | Connection | Configured in (host) | Used by |
| --- | --- | --- | --- |
| A1 | Azure SQL `sqlgkhw25ijhyzzy.database.windows.net` / `webportfolio` | `shared\secrets\settings.json` `DB_SERVER`, `DB_NAME`, `DB_USER`, `DB_PASSWORD` | Every backend route except health, `/me`, contract history and owned contracts |
| A2 | Same Azure SQL, separate login | `shared\secrets\collector\collector.json` `azure` block | Collector contract discovery (`collector/source.py` `discover`) |
| A3 | WebPortfolio API on Azure Container Apps `cagkhw25ijhyzzy-api.…eastus2.azurecontainerapps.io` | `settings.json` `WEBPORTFOLIO_API_URL`, `WEBPORTFOLIO_SERVICE_KEY` | `/api/owned-contracts` |
| A4 | Azure Function App `funcghdwfwlt5yb6u-price-flex` (`web-portfolio/azure-functions/price-updater`) | WebPortfolio-owned | Produces the entry quotes, close prices and outcomes WebOptions reads through A1 |

Not Azure, and unchanged by the exit:

- Local PostgreSQL `web_options` (collector history; contract history pages).
- Broker API (collector quotes).
- Yahoo Finance chart API (`backend/src/market/yahoo.ts`: underlying quotes, daily bars).
- Cloudflare Access and Tailscale (the access boundary; `WEBOPTIONS_AUTH_MODE=access`).

## Backend: page and API map

Every route below is mounted in `backend/src/routes/api.ts`. "Owner" is the repository whose migrations create the table.

| API route | Frontend use | Reads (A1 unless noted) | Writes | Owner | Producer today | Local replacement _(proposed)_ |
| --- | --- | --- | --- | --- | --- | --- |
| `/week-signals`, `/earliest-week`, `/signal-months`, `/signal-summary`, `/signal` | `/` (week), `/summary`, drill-in | `opt.telegram_signal`, `opt.telegram_entry_quote`, `opt.telegram_contract_price`, `opt.telegram_signal_outcome`, `dbo.option_transactions` (`signals/sql.ts`) | none | web-portfolio (migrations 088–094) | Signals: host task `SolutionDeploy-web-portfolio-telegram` (06:30 daily, `Run-TelegramPull.ps1` → `ingest_telegram.py`, `parse_signals.py`, `refresh_tracked_contracts.py`, writes A1). Entry quotes, close prices, outcomes: A4 timers | `public.vader_signal` + `vader_signal_revision` (already mirrored by the collector) extended with missing fields; new `public.signal_entry_quote`, `public.signal_close_price`, `public.signal_outcome` fed locally (web-portfolio#654 and the collector) |
| `/owned-contracts` | `/owned-contracts` | A3 `GET /api/option-transactions/open-positions/realtime` | none | web-portfolio | WebPortfolio backend on Azure Container Apps (reads A1 `dbo.option_transactions`) | Local WebPortfolio API (`http://192.168.2.14:8796`) once it no longer reads A1 for this endpoint (web-portfolio#654) |
| `/symbols/:symbol` | Drill-in | `optcfg.symbol_profile`, `optcfg.price_bar` (cache), `opt.telegram_signal`, `opt.telegram_signal_outcome`, `dbo.option_transactions` (`market/repository.ts`); Yahoo | `optcfg.symbol_profile`, `optcfg.price_bar` (cache refresh) | web-options (migration 010) | WebOptions itself, from Yahoo | `public.symbol_profile`, `public.price_bar` in `web_options` (cache, no history copy needed) |
| `/vix` | VIX display | `dbo.stock_price` VIX rows (`market/vix.ts`) | none | web-portfolio | A4 price timers | WebPortfolio local stock collector already captures VIX (`stock-collector/collector/model.py` `INDICES`) into its local PostgreSQL `public.stock_quote`; read it through a granted view or the local WebPortfolio API |
| `/calendars`, `/calendars/:publishDate` | `/calendars/*` | `opt.calendar_week`, `opt.calendar_day`, `opt.calendar_trade` | none (service) | web-options (004–006) | Operator tool `backend/tools/ingest-calendar.ts`, run by hand from the laptop | `public.calendar_week/day/trade`; sidecars in `data/calendars/` (17 files) are the source, so re-ingest instead of copying |
| `/caution-symbols` GET/PUT | `/settings/caution` | `optcfg.caution_symbol` | replace-all | web-options (008–009) | Users through the page | `public.caution_symbol`; copy rows |
| `/grade-settings` GET/PUT | `/settings/grading` | `optcfg.app_setting` | replace by key | web-options (011) | Users through the page | `public.app_setting`; copy rows |
| `/contract-history/*` | `/contract-history` | local PostgreSQL only (`history/repository.ts`) | none | web-options | Collector | none needed |
| `/me`, `/health`, `/healthz`, `/readyz` | Shell | none in access mode | none | — | — | none needed |

API keys: `opt.api_key` (`auth/*`, `middleware/apiKey.ts`) is only consulted when `WEBOPTIONS_AUTH_MODE` is not `access`. Production runs in access mode, so the keyring is unused there. _Proposed:_ drop api-key mode, `opt.api_key`, `tools/manage-keys.ts` `/me`'s key branch and the `/settings/key` page rather than migrate them, in line with the network-access model (Cloudflare Access plus Tailscale/LAN, no in-app sign-in).

## Collector

`collector/__main__.py` commands `dryrun`, `sync`, `tick` call `discover(config.azure, day)` (lines 66, 169, 193), which unions three A2 queries in `collector/source.py`:

| Query | Azure tables | Purpose | Local replacement _(proposed)_ |
| --- | --- | --- | --- |
| `QUERY` | `opt.telegram_signal` ⋈ `opt.telegram_tracked_contract` ⟕ `opt.telegram_entry_quote` | Current parsed CSP signals with entry quote | Same local tables as the signal routes |
| `TRACKED_QUERY` | `opt.telegram_tracked_contract` | Active tracked puts | Local tracked-contract list written by the local Telegram ingest (web-portfolio#654) |
| `POSITION_QUERY` | `dbo.option_transactions` | Open sell-to-open positions to capture as owners | Local WebPortfolio interface (same as `/owned-contracts`) |

Dead code: `COMPARATOR_QUERY` and `PORTFOLIO_COMPARATOR_QUERY` (`opt.telegram_contract_price`, `dbo.option_daily_price`) lost their only caller when `compare` was removed on 10/29/2026 (39bdb55). Delete them with #11. `public.azure_option_observation` keeps the recorded comparison history.

## Azure producers behind the data (A4 and host)

From `web-portfolio/azure-functions/price-updater/function_app.py` (Pacific times):

| Job | Schedule | Writes | Needed by WebOptions |
| --- | --- | --- | --- |
| `entry_quote_backstop` | 07:50 weekdays | `opt.telegram_entry_quote` | yes: signal entry prices |
| `manual_entry_quote_capture` (HTTP) | called by `Run-TelegramPull.ps1` after ingest | `opt.telegram_entry_quote` | yes |
| `daily_tracked_contract_capture` | 13:15 weekdays | `opt.telegram_contract_price` | yes: last close for the underlying |
| `morning_signal_outcomes_rollup`, `daily_signal_outcomes_rollup` | 07:55, 13:25 weekdays | `opt.telegram_signal_outcome` | yes: max profit captured |
| `telegram_ingest_health_check` | 12:45 weekdays | alert only | no |
| `daily_option_price_update(_early)` | 07:30–12:50 weekdays | `dbo.option_daily_price` | no (dead comparator only) |
| price, split, earnings, index jobs | various | `dbo.stock_price` and others | VIX only |

The WebOptions collector already captures broker quotes for the same contracts at entry/backstop, intraday, actual close and 13:15 (`collector/history_schedule.py`). So entry quotes, close prices and outcomes can be derived locally from `public.broker_option_quote`, rather than rebuilt from the Azure jobs. Matching the Azure business rules (`capture_entry_quotes`, `capture_tracked_contract_prices`, `compute_signal_outcomes` in `function_app.py`) is the validation step.

## Operator tools and scripts

| File | Azure use | Fate _(proposed)_ |
| --- | --- | --- |
| `backend/tools/ingest-calendar.ts` | writes `opt.calendar_*` | Point at local PostgreSQL |
| `backend/tools/migrate.ts`, `database/migrations/*.sql` (13 files) | Azure DDL for `opt`/`optcfg` | Replace with `database/postgres` migrations; keep the old files for the record until #13 |
| `backend/tools/manage-keys.ts`, `create-readonly-user.ts`, `verify-readonly.ts`, `operator.ts` | Azure keyring and login management | Delete with api-key mode |
| `backend/tools/extract-calendar.ts`, `render-calendar.ts` | none | Keep |
| `scripts/serve.ps1`, `scripts/weboptions.ps1`, `scripts/Start-Deployment.ps1`, `scripts/Install-CollectorTasks.ps1` | reference Azure settings | Remove the Azure settings in #11 |
| `collector/config.py`, `config.example.json` | `azure` block required | Make it absent in #11 |

## Decisions

Settled 12/19/2026; the design is in [web-portfolio documentation/weboptions-local-producers.md](https://github.com/purduepete/web-portfolio/blob/main/documentation/weboptions-local-producers.md) (web-portfolio#654).

1. **Owned positions (Jim):** read from the local WebPortfolio API. This is the one accepted exception: WebPortfolio keeps reading its own Azure trade data. Every direct `dbo.option_transactions` read moves to it: `POSITION_QUERY`, the owned join in `signals/sql.ts`, and the owned lookups in `market/repository.ts`.
2. **One interface:** WebOptions reads signals, tracked contracts, VIX and owned positions from the local WebPortfolio API (`/api/local-feed/*` on loopback). WebPortfolio's Telegram pull writes them to a new `signals` schema in the local `web_portfolio` database, beside its Azure writes. WebOptions never connects to `web_portfolio`, per the solution-deploy PostgreSQL policy. Where the tables above say "local replacement" for signals, tracked contracts or VIX, read "through `/api/local-feed/*`". The collector's `public.vader_signal` copy is then fed from that API instead of Azure.
3. **Derived prices and outcomes:** computed by the WebOptions collector from its broker quotes. Entry quote is the first observation at or after first-seen; close is the 13:10 `settle` observation. Both are validated against the Azure values for the readiness sessions in #12.

## Still to do for #7

- [ ] Row counts and date ranges for each Azure table above (SELECT-only), as the baseline for #10. Not taken on 12/19.
- [ ] Azure resource identities and other consumers: the Function App, the Container App and the SQL logins used by A1/A2. Confirm nothing else uses the WebOptions-only logins (#13).
- [ ] Confirm local backup/restore of `web_options` covers the new tables.
