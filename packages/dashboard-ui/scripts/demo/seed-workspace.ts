/** The demo workspace's `workspace.toml` and `.env` (see `seed.ts`). */

import { QUIET_AUTOMATION, QUIET_CRON } from "./seed-advisor";
import { MODEL_SPLIT_TOML } from "./seed-model-split";

export const WORKSPACE_TOML = `[workspace]
worktrees_ttl_days = 7
dashboard = true

[workspace.execution]
isolation = "best_effort_host"
max_concurrency = 3
max_concurrency_per_repo = 1

[defaults]
worker_task_args = "--create-pr --auto-review"
poll_interval = 60
pr_labels = ["devintern"]

[[teams]]
name = "engineering"
tracker = "jira"
task_query = "project = PROJ AND labels = devintern AND statusCategory != Done"

[[teams]]
name = "product"
tracker = "linear"
task_query = '{"team":{"key":{"eq":"PRD"}}}'
repo = "web"

[[teams]]
name = "developer-tools"
tracker = "github"
task_query = "is:open label:devintern"
repo = "sdk"

[[repos]]
name = "api"
remote = "git@github.com:acme/api.git"
default_branch = "main"

[[repos]]
name = "web"
remote = "git@github.com:acme/web.git"
default_branch = "main"

[[repos]]
name = "infra"
remote = "git@github.com:acme/infra.git"
default_branch = "main"

[[repos]]
name = "sdk"
remote = "git@github.com:acme/sdk.git"
default_branch = "main"

[[routing.rules]]
team = "engineering"
repo = "api"
project = "PROJ"
components = ["api"]

[[routing.rules]]
team = "engineering"
repo = "infra"
project = "PROJ"
components = ["infra"]

[worker]
auto_update = true

[worker.schedule]
active = ["00:00-23:59"]
timezone = "UTC"

[[automations]]
id = "log-triage"
enabled = true
cron = "0 6 * * *"
repo = "api"
open_pr = true
allow_no_changes = true
prompt = "Review the last 24 hours of production error logs, group recurring failures, and fix the most frequent one that has a clear root cause."

[[automations]]
id = "repair-failing-main"
enabled = true
interval = "12h"
repo = "api"
open_pr = true
allow_no_changes = true
prompt = "If the latest CI run on main is red, find the failing job and open a pull request that repairs it. Make no changes when main is green."

[[automations]]
id = "dependency-updates"
enabled = true
cron = "0 9 * * 1"
repo = "web"
open_pr = true
allow_no_changes = true
prompt = "Update outdated dependencies with safe minor and patch releases, run the test suite, and open one pull request."

[[automations]]
id = "docs-drift"
enabled = true
cron = "0 10 * * 4"
repo = "web"
open_pr = true
allow_no_changes = true
prompt = "Compare the documentation with the current code and fix the pages that have drifted."

[[automations]]
id = "security-audit"
enabled = true
cron = "0 8 * * 3"
repo = "api"
open_pr = true
allow_no_changes = true
prompt = "Audit dependencies and configuration for known vulnerabilities and fix what can be fixed safely."

[[automations]]
id = "${QUIET_AUTOMATION}"
enabled = true
cron = "${QUIET_CRON}"
repo = "api"
allow_no_changes = true
prompt = "Run the test suite repeatedly, and report every test that fails only some of the time."

[[error_monitors]]
id = "api-production"
provider = "sentry"
repo = "api"
team = "engineering"
organization = "acme"
project = "api"
query = "environment:production level:error"
min_occurrences = 5
max_per_tick = 3
comment_on_action = true
${MODEL_SPLIT_TOML}`;

// Dummy values only: the dashboard shows variable names, never values.
export const WORKSPACE_ENV = `AGENT_HARNESS=claude-code,codex
GITHUB_TOKEN=ghp_demo_not_a_real_token
JIRA_BASE_URL=https://acme.atlassian.net
JIRA_EMAIL=worker@acme.example
JIRA_API_TOKEN=demo_not_a_real_token
LINEAR_API_KEY=lin_api_demo_not_a_real_key
SENTRY_AUTH_TOKEN=sntrys_demo_not_a_real_token
`;
