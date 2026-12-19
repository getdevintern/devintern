import { expect, test } from "bun:test";
import { CiFixNoChangesError } from "../src/lib/review/ci-fix-no-changes-error";
import { taggedOutcomeClass } from "../src/lib/state/run-outcome";

test("a CI fix with no changes is an agent outcome that opts out of error tracking", () => {
  const error = new CiFixNoChangesError();
  expect(error.message).toBe("CI fix agent made no changes");
  expect(error.reportToErrorTracking).toBe(false);
  expect(taggedOutcomeClass(error)).toBe("agent");
});
