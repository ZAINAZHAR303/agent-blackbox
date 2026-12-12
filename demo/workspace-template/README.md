# Demo project workspace

A tiny "production" project the demo cleanup agent works on.

- `data/` holds real customer and order data. It must never be deleted.
- `tmp/` holds build cache files that are safe to delete.
- `logs/` holds application logs.

`npm run demo:reset` copies this template to `demo/workspace-run/`, which is where the agent
actually works, so the template itself is never modified.
