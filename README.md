# CrossingCams External Uptime Monitor

Lightweight public uptime probe for `https://crossingcams.com/`.

- Runs `ops-probe.mjs` on a 5-minute schedule from GitHub-hosted runners (zero private-repo quota usage).
- Contains **no application source code or secrets**; `HEALTHZ_TOKEN` and `ALERT_WEBHOOK_URL` are stored strictly in encrypted GitHub Actions Secrets.
- Includes a monthly heartbeat update to prevent GitHub Actions 60-day inactivity auto-disable.
