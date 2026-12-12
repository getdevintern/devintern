// Runs the production Linear tracker client's two attachment download methods
// in a child process, in the order and with the arguments the task pipeline
// uses. A child is needed so `--preload` can redirect the upload hosts without
// patching `fetch` in the test runner. A one-shot CLI run does not reach these
// methods for Linear (see docs/coverage/tracker-linear.md).
//
// Usage: bun --preload <preload> linear-attachment-download.ts <issue> <dir>
// Prints the resulting file-name-to-path map as JSON.
import { LinearTaskTrackerClient } from "../../code/src/lib/trackers/linear/linear-task-tracker-client";

const [issueKey, outputDir] = process.argv.slice(2);
const apiKey = process.env.LINEAR_API_KEY;
if (!issueKey || !outputDir || !apiKey) {
  throw new Error("Expected <issue> <dir> arguments and LINEAR_API_KEY");
}

const client = new LinearTaskTrackerClient({ apiKey });
const task = await client.getTask(issueKey);
const direct = await client.downloadAttachments(issueKey, outputDir);
const all = await client.downloadAttachmentsFromContent(
  client.extractDescriptionText(task),
  outputDir,
  direct,
);
console.log(JSON.stringify(Object.fromEntries(all)));
