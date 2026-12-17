/** Parsers for the ad-hoc task detail and task-options responses. */

import type { TaskOptionsResponse } from "@/lib/api-create-task";
import type { TaskDetails } from "@/lib/api-tasks";
import { count, flag, list, must, num, object, response, section, str, text } from "@/lib/parse";

export const parseTaskDetails = response(
  object<TaskDetails>({
    taskKey: must(str),
    status: text,
    title: text,
    body: text,
    repo: text,
    editCount: count,
    resumable: flag,
    resumableReason: text,
    dependsOn: list(object<TaskDetails["dependsOn"][number]>({ key: must(str), state: text })),
    runs: list(
      object<TaskDetails["runs"][number]>({ id: must(num), status: text, branch: str, prUrl: str }),
    ),
    parentRunId: num,
  }),
);

export const parseTaskOptionsResponse = response(
  object<TaskOptionsResponse>({
    harnesses: list(
      object<TaskOptionsResponse["harnesses"][number]>({
        name: must(str),
        displayName: text,
        installed: flag,
        supportsEffort: flag,
      }),
    ),
    defaultHarness: text,
    efforts: list(str),
    limits: section<TaskOptionsResponse["limits"]>({
      maxAttachments: count,
      maxAttachmentBytes: count,
      maxAttachmentsTotalBytes: count,
    }),
  }),
);
