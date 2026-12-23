# Agent instructions

- Node 22+, ES modules, no runtime dependencies. Run `npm test` after every change.
- Everything lives in `.github/skills/copilot-cost-discovery/`: `discover.mjs` writes the JSON,
  `report.mjs` renders it, `publish-reviews.mjs` adds review costs to `gh-pages` from a user's machine. `lib/rollup.mjs` is also inlined into the page, so it cannot import anything.
- Never estimate a cost. Unknown stays `aic: null` with a `reason`.
- Get API clients from `lib/auth.mjs`. With an App configured, the user token may only reach the Copilot API.
- Text from repositories reaches the page through `textContent` only.
- Keep private repository names out of logs and output in `--public-only` mode.
- Pin actions to a commit SHA with the version as a comment.
