# Plant tracker
Watering reminders with photo recognition. One Cloudflare Worker (free plan) + D1 + Workers AI.

- `npm test` runs the tests; `npm run dev` runs it locally (first make a file `.dev.vars` with `ACCESS_CODE=test-code`).
- To deploy: `npx wrangler d1 create plants`, put the id in `wrangler.jsonc`, `npx wrangler secret put ACCESS_CODE`, `npm run deploy`.
- Tables and notification keys are created automatically on first use.
- A job every 10 minutes sends at most one reminder a day, at the time chosen in the app.

Watering intervals come from [Plantfolio common plants](https://github.com/Luminoid/plantfolio-common-plants) by Luminoid, CC BY-NC-SA 4.0 (personal, non-commercial use). The phone downloads the list weekly. Plants not in it use the AI's estimate or your own number.

New database columns go in both `SCHEMA` and `ADDED` in `src/worker.js`; they're added automatically.

Friends: the `homes` table holds one row per friend, with their own code. Plants and phones carry a `home`; the owner's is `main` and uses the `ACCESS_CODE` secret. Every query in `api()` must filter on `home`.
