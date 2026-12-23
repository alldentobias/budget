# Budget Tracker

A comprehensive personal budgeting application with expense tracking, asset management, stock portfolio monitoring, and CSV import capabilities.

## Features

- **Dashboard**: Net worth, debt-to-asset ratio, stock portfolio overview
- **Monthly Expenses**: Track and categorize expenses per month
- **CSV Import**: Import bank statements with Python extraction scripts
- **Bank Sync**: Fetch transactions from DNB, SpareBank 1, Handelsbanken and SAS EuroBonus Mastercard with Enable Banking
- **Asset Tracking**: Stocks (with Yahoo Finance price updates), property, cash
- **Loan Management**: Track loans with ownership splits
- **Multi-user Auth**: JWT-based authentication
- **Data Export**: Full backup to JSON/CSV

## Tech Stack

| Component | Technology |
|-----------|------------|
| Frontend | React 18, Vite, shadcn/ui, Tailwind CSS, TanStack Query, Recharts |
| Backend | Deno, Hono, Drizzle ORM |
| Python Service | FastAPI, pandas, uvicorn |
| Database | PostgreSQL 16 |
| Stock Data | Yahoo Finance |

## Quick Start

### Prerequisites

- Docker & Docker Compose
- Node.js 20+ (for frontend development)
- Deno 1.40+ (for backend development)
- Python 3.11+ (for extractor service)

### Development Setup

1. **Start the database**:
   ```bash
   docker compose up postgres -d
   ```

2. **Start the Python service**:
   ```bash
   cd python-service
   pip install -r requirements.txt
   uvicorn app.main:app --reload --port 8001
   ```

3. **Start the backend**:
   ```bash
   cd backend
   deno task dev
   ```

4. **Start the frontend**:
   ```bash
   cd frontend
   npm install
   npm run dev
   ```

5. Open http://localhost:5173

### Production (Docker Compose)

```bash
docker compose up --build
```

Access at http://localhost:3000

## Project Structure

```
budget/
├── docker-compose.yml
├── frontend/           # React + Vite app
│   ├── src/
│   │   ├── components/ # UI components (shadcn/ui)
│   │   ├── pages/      # Page components
│   │   ├── lib/        # API client, utilities
│   │   └── hooks/      # Custom React hooks
├── backend/            # Deno + Hono API
│   └── src/
│       ├── routes/     # API endpoints
│       ├── db/         # Drizzle schema
│       └── middleware/ # Auth middleware
├── python-service/     # FastAPI extraction service
│   ├── app/
│   │   ├── extractors/ # Bank-specific parsers
│   │   └── schemas.py  # Pydantic models
│   └── scripts/        # Custom extraction scripts
└── scripts/
    └── init.sql        # DB initialization
```

## Bank Sync (Enable Banking)

The backend fetches transactions from your banks through [Enable Banking](https://enablebanking.com) in **restricted mode**. Restricted mode is free, and it is for the personal use of private individuals on accounts that you link yourself. New transactions go to the Import page, where you review and commit them as with a file upload.

### How it works

1. In **Settings → Bank Sync**, choose a bank and click **Connect bank**. The backend starts a consent (`POST /auth`) and sends you to the bank. You log in with BankID.
2. The bank sends you back to `/api/bank/callback`. The backend checks the `state` against the value that it stored for your login, gets the session (`POST /sessions`) and stores it. The private key and the session never go to the browser.
3. For each account, choose the **source** (for example `DNB Debit`) and the **import-from date**. Accounts without a source are not synced.
4. Click **Sync now**, or run the daily job (see below). The sync keeps booked outgoing transactions (`BOOK` + `DBIT`), the same rows that the file extractors keep. Amounts are stored in øre. A transaction is staged only once (key: source + account + `entry_reference`). A row that you remove from staging comes back on the next sync. Click **Skip** on a bank row to never import it.
5. After the sync, new rows get a suggested category: rules first, then your history, then the LLM if a key is set. Nothing is categorised until you accept a suggestion on the Import page, and nothing is an expense until you commit.

### One-time setup

1. Register at enablebanking.com. In the Control Panel, create a **production** application in restricted mode. Download the private key.
2. Add `https://budget.allden.dev/api/bank/callback` to the application's redirect URLs. Production applications do not accept localhost. For local development, create a separate **sandbox** application with `http://localhost:8000/api/bank/callback`, and use its app ID and key in your local `.env`. Sandbox connects only to mock banks.
3. Click **Activate by linking accounts**. Log in at each bank and link **every** account and card that you want to sync. The API returns only linked accounts.
4. Put the key on the server, outside git:
   ```bash
   mkdir -p secrets && cp ~/Downloads/<key>.pem secrets/enable-banking.pem && chmod 600 secrets/enable-banking.pem
   ```
   The key must be PKCS#8 (`-----BEGIN PRIVATE KEY-----`). If it starts with `BEGIN RSA PRIVATE KEY`, convert it:
   ```bash
   openssl pkcs8 -topk8 -nocrypt -in key.pem -out secrets/enable-banking.pem
   ```
5. Set the variables in `.env` (see `.env.example`), then run the migration and restart:
   ```bash
   ./deploy/manage.sh migrate
   docker compose -f docker-compose.hetzner.yml up -d --build backend
   ```
6. If Caddy writes access logs, remove `code` and `state` from the logged query (see the `format filter` block in `Caddyfile`).
7. Connect each bank in Settings. Set the import-from date of each account to the day after your last file import, so that the first sync does not duplicate file rows. Sync directly after you connect: many banks give only 90 days of history from about one hour after the consent.

### Daily sync (cron)

```bash
# crontab -e on the server
15 6 * * * cd /opt/budget && flock -n /tmp/budget-bank-sync.lock docker compose -f docker-compose.hetzner.yml exec -T backend deno run --allow-net --allow-env --allow-read src/scripts/bank-sync.ts >> /var/log/budget-bank-sync.log 2>&1
```

An account that was synced less than 6 hours ago is skipped. Banks allow about 4 unattended fetches per account per day, so this keeps "Sync now" and the cron job under the limit.

### Environment variables

| Variable | Description |
|----------|-------------|
| `ENABLE_BANKING_APP_ID` | Application ID from the Control Panel. Empty = bank sync is off. |
| `ENABLE_BANKING_PRIVATE_KEY_PATH` | Path to the PKCS#8 key in the container. Default `/run/secrets/budget/enable-banking.pem` (`./secrets/` is mounted there). |
| `ENABLE_BANKING_REDIRECT_URL` | `https://budget.allden.dev/api/bank/callback` in production. Must be on the application's redirect URL list. |
| `FRONTEND_URL` | Where the callback sends the browser. Empty in production (same host). In development, the UI URL: `http://localhost:3000` with `docker compose` (already set in `docker-compose.yml`), or `http://localhost:5173` with `npm run dev`. |

### Limits of restricted mode

- Only accounts that you link in the Control Panel are available.
- Use it only for yourself. Do not give other people access to the app with their own bank login unless you have a contract with Enable Banking.
- The number of linked accounts per application can be limited.
- A consent lasts about 180 days (the bank maximum). The app shows the expiry date and a **Reconnect** button 14 days before it. When you reconnect, the account mapping is kept.
- Credit cards are available only if the bank shows them in the account list. American Express and the SAS EuroBonus Mastercard stay manual (file import).

## Adding Custom Bank Extractors

1. Create a new file in `python-service/app/extractors/`
2. Use the `@register_extractor` decorator:

```python
from app.extractors import register_extractor
from app.schemas import ExtractedTransaction

@register_extractor(
    name="my_bank",
    description="My Bank CSV format",
    formats=["csv"]
)
def extract_my_bank(file_content: bytes, filename: str) -> List[ExtractedTransaction]:
    # Your extraction logic here
    pass
```

## Environment Variables

### Backend
- `DATABASE_URL`: PostgreSQL connection string
- `JWT_SECRET`: Secret key for JWT tokens
- `PYTHON_SERVICE_URL`: URL of the Python extraction service
- `ENABLE_BANKING_*`, `FRONTEND_URL`: bank sync (see [Bank Sync](#bank-sync-enable-banking))

### Frontend
- API calls proxied to backend via Vite config

## AI categorisation ("Analyze with AI")

On the Import page, after a file is extracted, **Analyze with AI** proposes a category for each
uncategorised row. Each proposal has a confidence and a one-line reason. You accept per row,
accept all ≥ 90 %, or override with the category select. Then commit as usual.

The order is:

1. **Rules** (Settings → Categorisation criteria). A case-insensitive pattern at the start of a word
   in the transaction text maps to a category, for example `kiwi` → Groceries. The longest
   matching pattern wins. Confidence is 100 %.
2. **History**. Earlier committed expenses at the same merchant ("KIWI 505 BISLETT" and
   "Kiwi Majorstuen" are both `kiwi`). If one category holds at least 80 % of them, it wins.
   One earlier purchase gives 70 %; two or more give up to 95 %.
3. **AI**, only for the rest. Each unique merchant goes once, in batches of up to 40.
   The model sees only the merchant text (card, account and reference numbers removed), the
   amount, the date, up to 3 of your similar earlier purchases, and your category names and
   descriptions. It never sees account names, notes or raw bank data.
   - Transfer, giro and salary lines ("Overføring", "Nettgiro", "Lønn", "… til …") are never
     sent, and only rules apply to them.
   - Payment-app lines (Vipps, MobilePay, PayPal, Swish, Zettle, "SQ *", … anywhere in the text)
     are treated as payments to a person unless the payee ends in a company suffix (AS, ASA, AB,
     Ltd, …) or names a web domain. They are not
     sent to the model, but rules and history still apply.
   - Limit: a bare person name with no app or transfer wording ("Ola Nordmann"), or a name that
     looks like a business ("Vipps*Ola Nordmann AS", "PayPal *olanordmann.com"), cannot be
     detected and can reach the model. Add a rule for such recurring payments.

Accepted categories become history after commit. The **Make rule** button on an accepted AI row
creates a rule for that merchant.

### Environment variables (backend)

| Variable | Default | Purpose |
|---|---|---|
| `AI_PROVIDER` | `anthropic` | `anthropic`, `openai` (any OpenAI-compatible endpoint) or `off` |
| `ANTHROPIC_API_KEY` | – | Key for `anthropic`. Without it, only rules and history run |
| `AI_MODEL` | `claude-opus-5-5` | Model id. Required for `openai` |
| `AI_API_KEY` | – | Key for `openai` |
| `AI_BASE_URL` | `https://api.openai.com/v1` | Base URL for `openai` (Azure, Ollama, vLLM, …) |

Keep keys in your shell or a secret store. Do not commit them.

Apply the migration `scripts/migrations/004_ai_categorize.sql` (the `migrations` service in
`docker-compose.yml` runs all migrations at startup).

### Run it locally

```bash
docker compose up postgres migrations -d
cd backend && ANTHROPIC_API_KEY=... deno task dev
cd frontend && npm run dev
```

### MCP server (use your budget data from Claude Code or Claude Desktop)

The backend serves an MCP server at `/api/mcp` (Streamable HTTP, stateless). It uses the same
login as the app, so the tools see only your own data:

| Tool | What it does |
|---|---|
| `list_categories` | Categories with your descriptions |
| `get_rules` | Active and proposed rules |
| `find_similar_transactions` | Earlier categorised expenses similar to a text (and amount) |
| `get_merchant_history` | Categories used for a merchant, with counts and recent purchases |
| `propose_rule` | Saves a rule as **proposed**. It does nothing until you accept it in Settings |

Get a token (valid 7 days) and add the server to Claude Code:

```bash
TOKEN=$(curl -s -X POST http://localhost:8000/api/auth/login \
  -H 'content-type: application/json' \
  -d '{"email":"you@example.com","password":"..."}' | jq -r .token)
claude mcp add --transport http budget http://localhost:8000/api/mcp \
  --header "Authorization: Bearer $TOKEN"
```

For Claude Desktop, add the same URL and header as a remote MCP server. When the token
expires, log in again and update the header.

### Tests

```bash
cd backend && deno task test   # matching, rules, privacy payload, MCP tools (no DB, no LLM calls)
cd frontend && npm test        # review table
```

## API Endpoints

| Endpoint | Description |
|----------|-------------|
| `POST /api/auth/register` | Create account |
| `POST /api/auth/login` | Login |
| `GET /api/dashboard/summary` | Dashboard data |
| `GET /api/assets` | List assets |
| `GET /api/loans` | List loans |
| `GET /api/expenses?yearMonth=202401` | Monthly expenses |
| `POST /api/import/upload` | Upload CSV for extraction |
| `GET /api/bank` | Bank sync status and accounts |
| `POST /api/bank/connect` | Start a bank consent (returns the bank URL) |
| `GET /api/bank/callback` | Bank redirect target |
| `POST /api/bank/sync` | Fetch new bank transactions into staging |
| `GET /api/export/all` | Export all data |

## License

This project is licensed under the **PolyForm Noncommercial License 1.0.0**.

### You CAN:
- ✅ Use for personal budgeting
- ✅ Modify and customize for yourself
- ✅ Share with attribution
- ✅ Use for educational purposes
- ✅ Use in non-profit organizations

### You CANNOT:
- ❌ Sell this software
- ❌ Use in commercial products
- ❌ Offer as a paid service
- ❌ Remove attribution

See [LICENSE](LICENSE) for full details.

© 2025 Tobias Alldén — [github.com/alldentobias](https://github.com/alldentobias)


