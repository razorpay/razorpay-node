# razorpay-node

Official Node.js SDK for the Razorpay API (npm `razorpay`, MIT). Plain JavaScript in `lib/`, built with Babel into `dist/`, with hand-written TypeScript typings. HTTP goes through axios.

## Layout

- `lib/razorpay.js`: the client. `addResources()` registers each resource.
- `lib/resources/<name>.js`: one `function(api)` returning methods that call `api.get/post/put/patch/delete`, or `api.postFormData` for file uploads. Model: `lib/resources/items.js`.
- `lib/api.js`: axios wrapper, auth and error normalising. `lib/utils/razorpay-utils.js`: signature checks.
- `lib/types/<name>.d.ts` and `lib/razorpay.d.ts`: typings.
- `documents/<name>.md`: per-resource docs, linked from `README.md`.
- `dist/`: build output. It is tracked but has been stale since 2022. `npm install`, `npm ci` and `npm test` all rebuild it, so it shows as changed after any of them. Do not commit it: run `git checkout -- dist` and leave the new untracked files in `dist/` out of the commit.

## Commands

```bash
npm install
npm test
npx tsc --noEmit -p .
```

`npm test` builds first, then runs mocha with nock mocks and nyc. `npm install` runs it as well, through the `prepublish` script. The specs import from `dist/`, so after editing `lib/` always go through `npm test` or run `npm run build`, or you are testing stale code. `npx tsc --noEmit -p .` type-checks the hand-written typings. CI does not run it, so run it yourself after changing `lib/types/` or `lib/razorpay.d.ts`. CI runs Node 12 to 19.

## Add a resource

1. `lib/resources/<name>.js`. For a v2 route pass `version: 'v2'` (see `webhooks.js`).
2. Register it in `addResources()` in `lib/razorpay.js`.
3. `lib/types/<name>.d.ts`, imported in `lib/razorpay.d.ts`.
4. `test/resources/<name>.spec.js` using `runCommonTests` (see `test/resources/items.spec.js`).
5. `documents/<name>.md` and a link in `README.md`.

## Gotchas

- A method that destructures named params silently drops the rest. `lib/resources/paymentLink.js` spreads `...params`; copy that.
- Pass `callback` into every `api.*` call. `lib/utils/nodeify.js` only calls it when it is given.
- `validateWebhookSignature` needs the raw request body, not a re-stringified object.

## Compatibility

Changes must not break existing users. Merchants upgrade on their own schedule, so a release has to be safe to install over the previous one.

- Keep every public method, parameter name, return shape and exception type working as before.
- Add new parameters as optional, with defaults that keep the old behaviour.
- To retire something, deprecate it and keep it working. Do not remove or rename it.
- Do not raise the minimum supported runtime or dependency versions.
- Keep both the callback and the promise forms of every method, and keep `lib/types/` in step with any change.

## Pull requests

- Branch: `<TICKET>-short-slug` (for example `CEPF-1767-node-sdk-cancel-subscription-validation-bug`), or `bump_version-vX.Y.Z` for a release.
- Title: a plain sentence, with an optional `feat:` or `fix:` prefix.
- A feature or fix PR holds the code, typings, tests and `documents/` only. Leave `CHANGELOG.md` and the version to the release PR.
- A release is its own PR titled `bump version vX.Y.Z`. It changes `package.json`, `package-lock.json` and `CHANGELOG.md` (a dated entry). Then tag `vX.Y.Z` and create the GitHub release. The tag push runs the `publish-npm` job in `.github/workflows/ci.yml`. That job failed for v2.9.7 and v2.9.8, so after tagging check that the version is on npm (`npm view razorpay version`). If it is not, a maintainer publishes it by hand from a fresh `npm ci`, which rebuilds `dist/`.
- Link the Razorpay API doc page in the description and keep the template's test-case-document table.
