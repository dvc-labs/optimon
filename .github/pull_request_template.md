## What and why

<!-- What changes, and why. Link the issue it fixes, if there is one. -->

## How it was tested

<!-- The commands you ran and what you checked by hand. -->

- [ ] `npm ci --ignore-scripts --engine-strict`
- [ ] `npm run check`, `npm run lint` and `npm run format:check`
- [ ] `npm test`
- [ ] The Docker targets build and run as in CI (only for changes to the Dockerfile, a Compose file or a container entry point)

## Checklist

- [ ] User-visible changes are listed under **Unreleased** in `CHANGELOG.md`.
- [ ] The README, SECURITY.md, FALLBACK.md and BACKUPS.md still match the change.
- [ ] No secrets, real Discord IDs, IP addresses, internal host names or personal details in code, tests, docs, commits or screenshots.
- [ ] A new public reading or a database schema change is called out above.

<!-- Found a vulnerability? Report it privately first, as SECURITY.md describes. -->
