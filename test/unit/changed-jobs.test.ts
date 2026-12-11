import { expect, it } from "vitest";
import { jobsForPath } from "../../scripts/ci-lib/changed-jobs";

it("runs worker, app, and browser jobs for the http upgrade module", () => {
  expect(jobsForPath("app/src/server/http-upgrade.ts")).toEqual(["worker", "app", "appBrowser"]);
});

it("runs the worker route-pairing test when the frontend route file changes", () => {
  expect(jobsForPath("app/wrangler.jsonc")).toEqual(["worker", "app"]);
});

// reading-lite-pa4e: the app's copy follows the backend's embedding model, so a
// change to where that is set has to run the app's checks too.
it.each(["wrangler.toml", "src/modules/embeddings/models.ts"])("runs the app jobs when %s changes", (path) => {
  expect(jobsForPath(path)).toEqual(["worker", "app", "appBrowser"]);
});
