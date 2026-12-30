# Security Policy

## Reporting a vulnerability

Please report security issues privately through GitHub's private vulnerability
reporting for this repository (Security tab -> "Report a vulnerability"), rather
than opening a public issue. Include steps to reproduce and the affected URL or
endpoint. Please do not include real student CVs or other personal data in a
report; use synthetic examples.

## Scope notes

- AI provider keys live server-side (Cloudflare AI proxy) and are never shipped
  to the browser. Never commit real keys; use `.env.example` as the template
  for server environment variables.
- The production server (`server.cjs`) serves only built frontend assets and
  named public files; repository source, scripts and reports are not public
  downloads.
