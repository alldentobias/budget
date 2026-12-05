# Budget Tracker

A comprehensive personal budgeting application with expense tracking, asset management, stock portfolio monitoring, and CSV import capabilities.

## Features

- **Dashboard**: Net worth, debt-to-asset ratio, stock portfolio overview
- **Monthly Expenses**: Track and categorize expenses per month
- **CSV Import**: Import bank statements with Python extraction scripts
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


