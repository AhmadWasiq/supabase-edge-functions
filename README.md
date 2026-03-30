# Supabase Edge Functions — AI Email Automation

Supabase Edge Functions backend for an AI-powered email automation and scheduling system with Google OAuth integration.

## Features

- Google OAuth 2.0 integration (Gmail & Google Calendar)
- Encrypted token storage and management
- Gmail proxy for email operations (list, read, send)
- Google Calendar proxy for calendar operations
- AI-powered email responder using OpenAI
- Scheduled email monitoring via pg_cron
- Agent configuration management

## Tech Stack

- **Runtime**: Deno (Supabase Edge Functions)
- **Database**: PostgreSQL (Supabase)
- **Auth**: Google OAuth 2.0
- **AI**: OpenAI API
- **Encryption**: AES-256-GCM for token storage

## Setup

1. Create a Supabase project
2. Set the required secrets in your Supabase dashboard:
   - `GOOGLE_CLIENT_ID`
   - `GOOGLE_CLIENT_SECRET`
   - `OPENAI_API_KEY`
   - `TOKEN_ENCRYPTION_KEY`
3. Run the database migrations in `migrations/`
4. Deploy edge functions: `supabase functions deploy`

## Note

All API keys and secrets are managed through Supabase environment variables — nothing is hardcoded. The `config.toml` contains only the project reference ID.

## License

MIT — see [LICENSE](./LICENSE) for details.
