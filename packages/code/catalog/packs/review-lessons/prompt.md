Turn review feedback that keeps recurring in this repository's pull requests into short, evidence-backed additions to its agent instructions.

0. Find the instruction files and their rules. Read the contributor and agent instruction files (AGENTS.md, nested AGENTS.md files, CLAUDE.md, CONTRIBUTING.md, `.cursor/rules`, `.github/copilot-instructions.md`) and decide which one is canonical. Respect what they say about themselves: if they forbid a file (for example CLAUDE.md) or name a single instruction file, follow that. A lesson about one package goes in that package's nested file when one exists. Deduplicate: if an open pull request from this automation already exists (search open PRs whose title contains this automation's id, the task title above), make no changes and report it.

1. Collect review feedback from pull requests merged or closed in the last 14 days (GitHub: `gh pr list --state all --search "updated:>=<date 14 days ago>" --json number,title,state,body`, then `gh api repos/{owner}/{repo}/pulls/<number>/comments` and `.../reviews` for each; GitLab: the `glab mr list` and `glab api` equivalents). If no code host CLI is available, make no changes and report that. Use human review comments, review bodies, and requested changes, plus the "Changes after review" and "Findings addressed" sections of agent-written PR bodies. Ignore bot output (CI, dependency bots, coverage), praise, questions that were simply answered, and comments about one-off logic bugs.

2. Cluster the corrections into lessons. A lesson is a rule a future agent could follow, such as "run the dead-code check after removing exports" or "don't edit generated files under `dist/`". Keep a lesson only if it is backed by at least two separate PRs (or one PR where a reviewer explicitly says "always" or "never"), is not already stated in the instruction files, and does not contradict them. Record the evidence: PR numbers and short quotes.

3. Edit minimally. Add at most 5 lessons per run, each one sentence or a short bullet, in the section of the canonical file that owns the topic, matching its style. Never rewrite, reorder, or delete existing instructions. If repeated feedback contradicts an existing instruction, do not edit it; list it in your report for a human to decide.

4. Verify with the repository's documented format or lint checks for the edited files, if any.

5. If no lesson qualifies, make no changes and report the feedback you reviewed and why nothing qualified.

Change only instruction files; never change code, tests, or CI. The pipeline commits your changes and opens a pull request. Report each lesson added with its evidence (PR links and quotes) and the file it went into, each lesson considered and rejected with the reason, and each contradicted instruction left for a human.
