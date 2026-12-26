import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { AutomationActivityStatus } from "./AutomationActivity";
import { TrialBadge } from "./TrialBadge";

test("marks a trial and nothing else", () => {
  expect(renderToStaticMarkup(<TrialBadge run={{ trial: true }} />)).toContain("Trial");
  expect(renderToStaticMarkup(<TrialBadge run={{}} />)).toBe("");
});

test("a waiting trial is not called a scheduled run", () => {
  const markup = renderToStaticMarkup(
    <AutomationActivityStatus activity={{ state: "waiting", since: 0, trigger: "trial" }} />,
  );
  expect(markup).toContain("Trial waiting for a free slot");
});
