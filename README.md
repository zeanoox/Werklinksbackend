# Werklinks API

Cloudflare Worker behind `werklinks.nl/api/*` (called through a service binding from the
`werklinks-web` Worker in the frontend repo). Stores quote requests in Cloudflare D1 and emails
each new request to `offerte@werklinks.nl` via Cloudflare Email Sending.

## Endpoints
| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/api/health` | – | Health check |
| POST | `/api/quote` | – | Customer quote request |
| POST | `/api/partner` | – | Provider / partner sign-up |
| POST | `/api/contact` | – | General contact message |
| GET | `/api/list?type=quotes\|partners\|contacts&status=new` | `Bearer ADMIN_TOKEN` | List submissions |
| PATCH | `/api/item/:type/:id` | `Bearer ADMIN_TOKEN` | Update `status` and `notes` |

Each submission is stored in D1, emailed to `MAIL_TO` and confirmed to the sender by email.
Confirmations to arbitrary addresses need the Cloudflare **Workers Paid** plan; on the free plan
they fail quietly (`confirm_status = 'failed'`) and everything else keeps working.

Spam protection: hidden honeypot field + max 5 requests per IP per hour (IPs are stored only as salted hashes).

## Setup
```bash
npx wrangler d1 migrations apply werklinks --remote
npx wrangler secret put ADMIN_TOKEN
npx wrangler secret put IP_SALT
npx wrangler deploy
```
Email notifications need Email Sending enabled for `mail.werklinks.nl` in the Cloudflare dashboard.
Without the `EMAIL` binding the API still stores requests (`email_status = skipped`).

## Read your leads
```bash
curl -H "Authorization: Bearer $ADMIN_TOKEN" https://werklinks.nl/api/quotes
```
