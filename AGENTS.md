# Instructions for coding agents

Read docs/DEVELOPMENT.md before changing code.

- Keep the Worker upstream fixed to api.telegram.org. Never accept caller-selected URLs or hosts.
- Authenticate backend routes with X-Proxy-Key and webhooks with X-Telegram-Bot-Api-Secret-Token.
- Treat bot tokens, proxy keys, webhook secrets, backup keys and update payloads as sensitive. Never commit or log them.
- Bound request bodies, validate inputs, parameterize D1 SQL, disable redirects and return generic errors.
- Preserve ordered inbox reads, idempotent update_id insertion and acknowledge-only-after-success behavior.
- Add numbered migrations for schema changes. Never edit a deployed migration.
- Add regression tests. Update both READMEs when setup or user-facing behavior changes.
- Keep examples/python_connection.py aligned with the connection behavior.
- Use readable JavaScript and SQLite SQL. Avoid unrelated changes and dependencies.

Validate from the repository root:

    node --test worker.test.mjs backup_transport.test.mjs
    git diff --check

Tests do not deploy or call Telegram. State this distinction when reporting validation.
