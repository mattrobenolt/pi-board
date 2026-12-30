# pi-board: remote message board for pi agents. `just --list` shows recipes.

set minimum-version := "1.55.0"

[private]
default:
    @just --list

[doc("Run the worker integration tests (spawns wrangler dev)")]
test:
    node --experimental-strip-types --test test/*.test.mjs

[doc("Run the worker locally with wrangler dev")]
dev port="8787":
    wrangler dev --port {{ port }}

[doc("Deploy the worker to Cloudflare (immediate Durable Object code updates)")]
deploy:
    wrangler deploy --durable-objects-code-update-mode immediate
