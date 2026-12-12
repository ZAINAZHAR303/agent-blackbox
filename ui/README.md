# ui

Owner: D (built by A while D was unavailable). Timeline UI for Agent Black Box.

No frontend build: `public/` is one static page (`index.html`, `app.js`, `style.css`) and
`src/` is a small Node API over the data dir that reuses the MCP server's timeline, verify,
replay and guard code.

```bash
npm run ui                                   # http://localhost:7420
npm run -s blackbox -- ui --read-only
npm run -s blackbox -- ui export ./site      # static, read-only copy (data/*.json frozen at export)
```

| File | What it does |
|---|---|
| `src/data.ts` | Session list, session view (timeline + review + latest replay + proposals), rules, approvals |
| `src/server.ts` | HTTP API + static page. Local only, custom header on writes, `--read-only` |
| `src/export.ts` | Static export for hosting the demo |
| `public/app.js` | The page. Recorded content is always inserted as text |

In a static export `index.html` carries `<meta name="abb-mode" content="static">`, and the page
reads `data/<path>.json` instead of `api/<path>`.
