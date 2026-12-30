/** `devintern worker connect --help` text. */

export const WORKER_CONNECT_HELP = `Usage: devintern worker connect [target] [options]

Connect an integration to the workspace worker. Code-host and tracker targets use
the DevIntern relay; Sentry and Datadog add directly polled error monitors.

Targets:
  github             Verify unpaired GitHub repositories through the App
  gitlab             Install relay hooks for GitLab.com or self-managed projects
  linear             Authorize Linear with OAuth (or a webhook with --api-key)
  asana              Register an Asana webhook
  trello             Register a Trello webhook
  azure-devops       Register Azure DevOps hooks
  jira                Authorize Jira Cloud with OAuth (or an ingest-URL webhook with --api-token)
  sentry              Add and validate Sentry auto-fix projects (integration or auth token)
  datadog             Add and validate Datadog auto-fix services (access token)
  status              Show relay status and unverified workspace repositories

Options:
  --workspace <path>   Use this workspace.toml
  --team <name>        Use one team's tracker credentials
  --repo <name>        Repository that owns a Sentry project or Datadog service
  --disconnect         Remove managed GitLab hooks (polling remains enabled), the
                       Jira OAuth connection and its stored credential, or the
                       Sentry integration's connection (--org <slug> when
                       several organizations are connected)
  --takeover           Move registrations another worker on this account serves
                       to this worker (it then receives their events alone)
  --json               Print one JSON document on stdout (text goes to stderr)
  -h, --help           Display this help message

GitHub (App pairing, then "Sign in with GitHub" unless GITHUB_TOKEN is set; pull
requests, comments and commits appear as the GitHub account that approves):
  --no-wait            Print the App install URL, record the pairing, and exit 0.
                       Already paired: print the sign-in URL and exit 2
  --status             Check the recorded pairing or sign-in once and finish it
                       when it is complete (alias: --resume). Exits 2 when the
                       pairing just finished and the sign-in still needs approval
  --pat                Skip the sign-in and use a personal access token
  --reauthorize        Sign in again, for example as another GitHub account
  --team <name>        Store the sign-in for one team

Linear (OAuth by default; a workspace admin approves it):
  --no-wait            Print the authorize URL, record it, and exit 2
  --status             Finish the recorded authorization (alias: --resume)
  --complete <address> Finish from the pasted address of the page Linear sent
                       you to, when that page does not load
  --api-key            Register a webhook with LINEAR_API_KEY instead (used
                       automatically when the relay has no Linear sign-in)

Jira Cloud (OAuth by default; comments and status changes appear as the Atlassian
account that approves):
  --no-wait            Print the authorize URL, record it, and exit 2
  --status             Finish the recorded authorization (alias: --resume)
  --complete <address> Finish from the pasted address of the page Atlassian sent
                       you to, when that page does not load
  --site <url>         Atlassian site to connect when the account has several
  --api-token          Print the manual webhook setup with JIRA_API_TOKEN instead
                       (used automatically for relays without Jira sign-in).
                       Jira Data Center and Server are not supported

Sentry (installs the DevIntern integration by default when the relay offers it):
  --no-wait            Print the install URL, record it, and exit 2
  --status             Finish the recorded authorization (alias: --resume)
  --claim <code>       Connect an install started in Sentry, using the code its
                       page showed
  --token              Use an auth token instead (used automatically with
                       SENTRY_AUTH_TOKEN, --env-file, a self-hosted --sentry-url,
                       or a relay without the integration)

Sentry without a terminal (a token comes from SENTRY_AUTH_TOKEN or --env-file, never a flag):
  --org <slug>         Sentry organization slug
  --project <slug>     Sentry project slug (repeat or comma-separate for several)
  --sentry-url <url>   Self-hosted or regional Sentry URL (default https://sentry.io)
  --query <filter>     Sentry issue search filter (optional)
  --env-file <path>    File with SENTRY_AUTH_TOKEN; must be mode 0600
  --yes                Refresh the token of a monitor that already exists
  --non-interactive    Never prompt (implied by --json and the Sentry flags above)

Datadog (asks for the settings and an access token with only error_tracking_read;
without a terminal the token comes from DATADOG_ACCESS_TOKEN or --env-file, never a flag):
  --service <name>     Datadog service to watch (repeat or comma-separate for several)
  --site <site>        Datadog site (default datadoghq.com)
  --query <filter>     Extra Datadog search terms, such as env:production (optional)
  --env-file <path>    File with DATADOG_ACCESS_TOKEN; must be mode 0600
  --yes                Replace the token of a monitor that already exists
  --non-interactive    Never prompt (implied by --json and the Datadog flags above)

Tracker targets use the selected team's env_file/inline env over the workspace
.env. Team-scoped registrations let multiple teams use the same tracker. With no
target, GitHub and GitLab code hosts are connected.`;
