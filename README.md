# Copilot hidden costs

Find out what GitHub Copilot spends on your repositories outside the editor. Copilot code review,
agentic workflows and AI security scans all use AI Credits and Actions minutes, and GitHub's billing
pages do not show that per pull request.

Point this skill at one or more repositories and you get a JSON file and an HTML report with:

- what stands out, in a few sentences based on your own data
- every Copilot code review as a dot, per pull request: how big the cost was and which effort level it had
- your repositories side by side: what a review costs on average, per effort level and per pull request
- cost per repository, pull request, week, month, model and source
- the number of review rounds per pull request
- which effort level (Lite, Balanced or Max) and reviewer models Copilot code review chose, and what each level cost
- cost and number of pull requests over time: the last 6 months, 12 weeks or 14 days, with average and trend lines
- the expected cost at the end of the month
- Copilot code review next to agentic workflows and your own AI review workflows
- what the data does not cover, and why

## How it works

This is an agent skill, not a GitHub Action: there is nothing to add to your workflows with `uses:`. You run the skill
on your own machine. This repository also has a workflow that keeps a published report up to date.

You need your own machine for the reviews. GitHub only gives the cost of a Copilot code review to a signed-in user,
not to a workflow. Even then it has no cost for some reviews: the report counts those separately.

| | Skill, on your machine | Workflow, in GitHub Actions |
|---|---|---|
| Agentic workflows, your own AI workflows, AI security scan: cost and model | yes | yes |
| Copilot code review: number of reviews, rounds and Actions minutes | yes | yes |
| Copilot code review: **cost, model and effort level** | **yes** | **no**, unless you [store a user token](#which-access-do-i-need) |
| Creates the `gh-pages` branch and updates it every night | no | yes |

- **Only want to see the numbers?** [Run the skill](#run-the-skill-on-your-machine). You don't need the workflow.
- **Want a published report?** [Set up the workflow](#publish-the-report-with-github-actions) once, and then
  [add the review costs from your machine](#add-the-review-costs-from-your-machine) as often as you like.

## Run the skill on your machine

You need Node 22 or later and the [GitHub CLI](https://cli.github.com/), signed in. Clone this repository, open it in
Copilot and ask, for example:


> What did Copilot code review cost in owner/name in the last 30 days?

To ask the same question from another repository, or in Claude Code,
[install the skill](#install-the-skill-in-another-repository) there. Claude Code does not read `.github/skills`.

You can also run the scripts yourself:

```bash
node .github/skills/copilot-cost-discovery/discover.mjs --repo owner/name --days 30
node .github/skills/copilot-cost-discovery/report.mjs
```

Open `site/index.html`. It includes the review costs, because the scripts use your `gh` login. Nothing is published.
Repeat `--repo` for more repositories, or use `owner/*` for all of them.

The filters are part of the address, so you can share a view of a published report by copying the link.

### Keep your settings

Copy [config.example.json](config.example.json) to `config.local.json` and put your own repositories in it. Git
ignores that file in this repository. Then run:

```bash
npm run discover
npm run report
```

`workflows` lists [your own AI workflows](#compare-with-your-own-ai-review-workflow); leave it empty if you have
none. Per setting, a flag wins over an environment variable, and that wins over the file. The workflow does not read
this file: it uses the repository variables below.

## Install the skill in another repository

This works for GitHub Copilot and for Claude Code. The skill is one folder with a `SKILL.md` and the scripts it runs. It has no dependencies, so there is nothing
to build. Install it by hand or with Microsoft's [APM](https://microsoft.github.io/apm/) (Agent Package Manager).

### By hand

Copy the folder [.github/skills/copilot-cost-discovery](.github/skills/copilot-cost-discovery/SKILL.md) to
`.github/skills/copilot-cost-discovery` in your repository. Run this in the root of your repository:

```bash
git clone --depth 1 https://github.com/devex-metrics/copilot-hidden-costs /tmp/copilot-hidden-costs
mkdir -p .github/skills
cp -r /tmp/copilot-hidden-costs/.github/skills/copilot-cost-discovery .github/skills/
```

Or in PowerShell:

```powershell
git clone --depth 1 https://github.com/devex-metrics/copilot-hidden-costs $env:TEMP\copilot-hidden-costs
New-Item -ItemType Directory -Force .github\skills | Out-Null
Copy-Item -Recurse $env:TEMP\copilot-hidden-costs\.github\skills\copilot-cost-discovery .github\skills\
```

Copy the whole folder, not only `SKILL.md`: the scripts and `lib/` belong to it. To update, copy it again.

For Claude Code, copy the folder to `.claude/skills/copilot-cost-discovery` instead: replace `.github` with
`.claude` in the last two commands. To have the skill in all your repositories, copy it to
`~/.claude/skills/copilot-cost-discovery`. Then ask Claude the same question, or type `/copilot-cost-discovery`.

### With APM

[Install APM](https://microsoft.github.io/apm/getting-started/installation/) and run this in the root of your
repository:

```bash
apm install devex-metrics/copilot-hidden-costs/.github/skills/copilot-cost-discovery
```

APM copies the whole folder to `.agents/skills/copilot-cost-discovery/`, adds the skill to `apm.yml` and records
the commit in `apm.lock.yaml`. Commit those. It adds its download folder `apm_modules/` to `.gitignore`.

- **For Claude Code**, APM installs to `.claude/skills/copilot-cost-discovery/` instead. It does that by itself
  when your repository has a `.claude` folder or a `CLAUDE.md`. Otherwise add `--target claude`.
- **`No harness detected`** means that APM could not tell which agent you use. Add `--target copilot`,
  `--target claude`, or another name from `apm targets`.
- **The scripts are in another folder** than the examples in this README show. Use
  `node .agents/skills/copilot-cost-discovery/discover.mjs`, and the same for `report.mjs`. For Claude Code
  that is `.claude/skills/copilot-cost-discovery/`.
- **To stay on one version**, add a commit to the end, such as `#7cbf12a`. Without it, `apm.lock.yaml` keeps you
  on the commit you installed until you update.
- **To install it for all your repositories**, add `-g`. APM then installs to your user folder instead.

The `npm run` commands and the workflow are part of this repository, not of the skill. For a published report,
[fork this repository](#publish-the-report-with-github-actions).

## Publish the report with GitHub Actions

[cost-report.yml](.github/workflows/cost-report.yml) runs every night and on demand. It finds the AI runs and reviews,
and publishes the report to the `gh-pages` branch, which also stores the history. The reviews show without a cost until
you [add it from your machine](#add-the-review-costs-from-your-machine). A merge that changes the page
publishes it again with the data it already has.

1. Fork this repository, with **Copy the `main` branch only** selected. Otherwise your report starts with our data.
   Then open **Copilot cost report** in the **Actions** tab and enable it: GitHub turns nightly runs off in a fork.
2. Under **Settings > Secrets and variables > Actions > Variables**, set `COPILOT_COST_REPOS`. Without repositories the
   workflow fails before it scans anything.
3. Configure access, see [below](#which-access-do-i-need).
4. Run the workflow **Copilot cost report** once. It creates the `gh-pages` branch.
5. Under **Settings > Pages**, choose **Deploy from a branch** and `gh-pages`.
6. In a clone of your fork, run `npm run publish-reviews` to add the review costs.

| Setting | Type | Use |
|---|---|---|
| `COPILOT_COST_REPOS` | variable | Repositories, comma separated: `owner/name` or `owner/*`. Required, unless you only set `COPILOT_COST_WORKFLOWS` |
| `COPILOT_COST_WORKFLOWS` | variable | Your own AI workflows, comma separated: `owner/repo/.github/workflows/review.yml` |
| `COPILOT_COST_PRICES` | variable | Other prices than the list prices, [as JSON](#use-other-prices) |
| `COPILOT_COST_APP_ID` | variable | GitHub App ID or client ID |
| `COPILOT_COST_APP_PRIVATE_KEY` | secret | Private key of the App |
| `COPILOT_COST_TOKEN` | secret | User token. With an App it is only used for the Copilot API, which does not accept a PAT |
| `COPILOT_COST_ALLOW_PRIVATE` | variable | `true` to include private repositories |

Pull requests build the report as an artifact. They get no App or token and only scan the repository they are in.

A link to the report shows an image of your own reviews in chat apps. That image needs the address of the page. The
workflow uses the `github.io` address of the repository. When you host the report somewhere else, add
`--url https://example.com/costs/` to `report.mjs`.

### Which access do I need?

| | GitHub App | PAT | OAuth user token |
|---|---|---|---|
| Agentic workflows, own AI workflows, AI security scan | yes | yes | yes |
| Reviews: count, rounds and Actions minutes | yes | yes | yes |
| Reviews: **AI Credits, model and effort level** | **no** | **no** | yes |

The cost of your own workflows, agentic workflows and the AI security scan is in the log or artifacts of
the run. Copilot code review does not write its cost to the log: that only comes from the Copilot API
(`api.githubcopilot.com`). That API answers `Personal Access Tokens are not supported for this endpoint`.
The documented [agent tasks API](https://docs.github.com/en/rest/agent-tasks/agent-tasks) has the
same cost, but needs a task ID that we only found in the Copilot API, and does not accept App installation tokens.

GitHub gives no cost for its AI security scans on pull requests ("AI Scan for pull requests" and "Scan for AI
applications"), with any of these. With an OAuth user token the report shows which of the two ran on a pull request, and
with which model. The AI security scan of the default branch does have a cost.

For the complete picture, use an App for the workflow and
[add the review costs from your machine](#add-the-review-costs-from-your-machine). You can also store an OAuth
user token in `COPILOT_COST_TOKEN`, so the workflow does everything. Each call then uses the credential
with the least access that works:

| Calls | App and user token | Only a token |
|---|---|---|
| `api.github.com`: pull requests, runs, logs, artifacts | App | token |
| `api.githubcopilot.com`: agent sessions and their cost | user token | token, if it is not a PAT |

The user token is never sent to `api.github.com` when an App is configured. Pull requests without changes
since the last scan are not requested from the Copilot API again. Every scan logs the number of calls per credential.

- **App permissions** (read-only): Actions, Contents, Metadata and Pull requests. Add Administration to
  show the log retention period. One installation, on any owner, is enough to read public repositories.
  Private repositories and `owner/*` need the App installed on that owner.
- **OAuth user token**: tested with the token of the GitHub CLI (`gh auth token`). That token can do
  everything your `gh` login can, so think twice before you store it as a secret. `publish-reviews`
  uses it without storing it. A user token of your GitHub App (`ghu_`) may work too, but is not tested.

The first scan of a busy repository is slow: about 14 minutes and up to 5,000 API calls for 35 days
and 2,000 AI runs. That is a user token's limit for an hour, and it is shared with everything else that uses
your account, so prefer an App for busy repositories. Later scans only read what is new. Without an App or token the workflow scans only 3 days: its own token
has 1,000 API calls an hour, shared with all other workflows in the repository.

### Add the review costs from your machine

The workflow knows which reviews there were, but not what they cost. This adds the cost, model and effort level to the
report that the workflow published. In a clone of the repository with that report, run:

```bash
npm run publish-reviews -- --dry-run   # writes the report to site/, pushes nothing
npm run publish-reviews
```

This uses your `gh` login, only reads pull requests that changed since the last time, and pushes the data
to `gh-pages`. It then starts the workflow **Copilot cost report** with **render only**, which publishes the page from
that data without a new scan. So the page always comes from the `main` branch, also when your clone is older. The
nightly workflow keeps these costs. Newer reviews show without a cost until you run it again, and the report says until
when they were read.

- **It publishes without asking.** Everyone can see the result when the repository is public. It first says
  where it publishes to, and which repositories it reads as which login. Private names are not printed.
- **You need** push access to the repository, and a `gh-pages` branch that the workflow **Copilot cost report**
  made. It checks this before it reads any review. Without push access, use `--dry-run`, or run the workflow in
  your own fork and publish there from a clone of it.
- **It reads** the repositories in the published report. To add more, list them under `repos` in
  `config.local.json`, which git ignores, or pass another file with `--config`.
- **Exit code 1** means that nothing was published, or that some reviews could not be read. What could be
  read is still published. The last message says which.

To run it every day on Windows, run this once in PowerShell, in a clone that you keep. It catches up when
the machine was off:

```powershell
$node = (Get-Command node).Source
$action = New-ScheduledTaskAction -Execute $node -Argument '.github/skills/copilot-cost-discovery/publish-reviews.mjs' -WorkingDirectory $PWD.Path
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Hours 1)
Register-ScheduledTask -TaskName 'Copilot review costs' -Action $action -Trigger (New-ScheduledTaskTrigger -Daily -At 9:00) -Settings $settings
```

Remove it with `Unregister-ScheduledTask -TaskName 'Copilot review costs'`.

### Private repositories

A GitHub Pages site is public unless your plan supports access control, and so are the logs and
artifacts of a public repository. The workflow therefore skips private repositories, and `publish-reviews` skips
those that are not in the published report. A repository that was made private later is also removed from the
data that was already stored, but the history of the `gh-pages` branch still has it. To include private repositories,
run this from a private copy, check who can see its Pages site, and then set
`COPILOT_COST_ALLOW_PRIVATE` to `true`.

## Compare with your own AI review workflow

A workflow that runs the Copilot CLI can print its usage in the log, in the format described in
[SKILL.md](.github/skills/copilot-cost-discovery/SKILL.md#your-own-ai-workflows). List it in
`COPILOT_COST_WORKFLOWS` and it shows up next to Copilot code review. Workflows in scanned repositories
that use a Copilot token are found without listing them. If they report no cost, the report names them.

## What to know about the numbers

- AI Credits are exact values from GitHub or the run. Only the forecast is an estimate.
- Runs without a reported cost are counted separately, so totals are a minimum.
- Runs of your own workflows that ended before calling a model are counted apart: they have no cost to report.
- GitHub deletes logs and artifacts after the retention period, 90 days by default. The first scan cannot
  look back further for costs that are stored there. Later scans keep what was already found.
- GitHub has no cost for Copilot code reviews from before early November 2026. In the repositories we scan, the
  last completed review without a cost is from October 27, the first one with a cost from November 5. On
  November 6, GitHub announced that [review sessions now show the AI Credits they used](https://blog.github.com/changelog/2026-11-06-copilot-code-review-api-management-and-review-overview-updates/).
  Agentic workflows and your own AI workflows get their cost from artifacts and logs, so this does not affect them.
- The report opens on the current month. Choose "All data" on top of the page for everything that was collected.
  "Cost over time" does not follow that choice: it always shows the latest months, weeks or days.
- Prices are list prices: $0.01 per AI Credit, and Actions minutes at the rate for standard hosted
  runners in private repositories. Credits and minutes included in your plan are not subtracted. You can
  [use other prices](#use-other-prices).
- Copilot in the IDE, chat and the CLI on a developer's machine is not included. GitHub does not link
  that to a repository.

### Use other prices

Set what differs from the list prices, in US dollars. In GitHub Actions, put this in the variable `COPILOT_COST_PRICES`:

```json
{ "creditUsd": 0.01, "actionsMinuteUsd": { "linux": 0.006, "windows": 0.01, "macos": 0.062 } }
```

On your machine, add the same keys to `config.local.json`.

## Development

`npm test` runs the tests. There are no dependencies to install.
