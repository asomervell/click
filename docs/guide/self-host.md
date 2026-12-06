# Self-host Click

Run Click on your own domain and keep your data with you.

## Steps

1. Run `git clone https://github.com/asomervell/click.git` and `cd click`.
2. Run `npm install`.
3. Replace `clickmcp.com` under `routes` in `wrangler.jsonc` with your Cloudflare domain.
4. Enable Cloudflare Email Sending on your domain (requires Workers Paid).
5. Set your sender address in `send_email` and `vars.EMAIL_FROM` in `wrangler.jsonc`.
6. Or remove `send_email` and set `vars.ALLOW_UNVERIFIED_SIGNUP` to `"true"` to skip codes.
7. Run `npx wrangler login` to sign in to Cloudflare.
8. Run `npm run deploy` to build and publish your server.
9. Connect your agents at `https://your-domain.com/mcp`.

No code changes are needed: Click answers on whatever domain you deploy it to. Your custom domain is required because `workers.dev` subdomains are disabled in `wrangler.jsonc`. `npm run deploy` creates the storage bindings, DNS record, and certificate automatically. In automated pipelines, set `CLOUDFLARE_API_TOKEN` (Workers and DNS edit permissions) and run `npm ci && npm run deploy`.

[Technical details](https://github.com/asomervell/click/blob/main/docs/self-hosting.md)
