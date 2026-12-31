# A tour of Job Seeker

Job Seeker brings the decisions, documents, and follow-through of a job search into one private workspace. Use it as a manual tracker, connect an assistant through MCP, or add a background worker when you want queued automation.

**Every screenshot below is the real application with fictional demo data.** Alex Morgan, the organisations, vacancies, assessments, and agent results are invented. Screenshots illustrate the interface; the preloaded agent results are not evidence of a live model run. You can [recreate this workspace](../examples/demo/README.md) yourself.

## Start with what needs your attention

Home brings together your weekly application target, roles to review, upcoming interviews, follow-ups, and CV changes awaiting a decision. Pending and failed requests remain visible so you can act on them.

Each role to review shows its best reason and main concern. Shortlist, Later, or Pass it with one tap; Undo stays on the row while you are on Home, and a pass can take a reason for Insights. After you open a role's original posting, Home asks whether you applied, so one more tap records the application.

![Home: weekly progress, decisions waiting for you, scored roles, and upcoming interviews](screenshots/dashboard.png)

## Keep the whole pipeline in view

Add a vacancy manually, find a role by title or company, filter by fit score, and move between review, shortlist, application, screening, interview, and offer stages. Closed roles retain their history. Before each search the assistant re-checks the postings of roles still waiting for a decision: a role whose posting has closed, or that has not been seen open for 30 days, moves to Closed with its reason, and **Bring back** on its page returns it. LinkedIn postings are not fetched, so LinkedIn roles move only after 30 days unseen; roles you added yourself move only when their posting is confirmed closed. Role pages say when the posting was last seen open, and rows warn after 7 days. A board view is also available.

![Pipeline: active roles with fit scores, companies, locations, and current stages](screenshots/pipeline.png)

![Pipeline board: roles arranged by stage with move controls](screenshots/pipeline-board.png)

## Understand the fit before deciding

A role has a fit score, supporting factors, concerns, practical details, and a suggested CV variant. Expand the description, full analysis, or company research; ask a role-specific question and keep private notes. Assessments are saved information to review, not a guarantee that a role is suitable.

![Role detail: fit assessment, concerns, salary and location, and workflow actions](screenshots/job-detail.png)

## Tailor a CV while keeping control of the wording

Maintain several factual CV variants, edit their sections, and keep an original PDF alongside the text. **Tailor my CV** on a role asks the assistant for a proposal against that role's Best CV. The proposal shows the current wording, suggested replacement, and rationale, on a copy of the CV made for that role. Accepted wording goes into the copy, so the original stays general; once every change is decided, the role offers **CV for this role** with Copy text and Print / PDF. If the assistant cannot finish, the role and Home offer Retry; if nothing needs changing, the role shows why.

![CV: factual document alongside proposed changes with individual accept and reject controls](screenshots/cv.png)

## Prepare for each interview

The interview list brings together dates, companies, stages, and outcomes. Each interview opens into a preparation workspace with a checklist, questions to ask, notes, an assistant brief, and interviewer research. Reschedule or record the outcome from that same page.

![Interviews: upcoming conversations linked to their roles](screenshots/interviews.png)

![Interview preparation: checklist, questions, and a saved briefing](screenshots/interview-prep.png)

## See what agents are doing

Activity shows what the assistant is doing in plain words: its status, a timeline, each search with its outcome (such as “Done · 13 roles checked”), and your requests. Open **Web search** under a search to see which roles and places it looked for, which it could not finish and why, how many postings it opened, also among those it skipped, and what became of the vacancies it saw: new, already known, or skipped and for what reason. When the same search also saved jobs from Watchlist sites, its row counts those on a line of their own. What was left over goes first next time, and the older search then says so, its report naming the later search that checked it. “Done” means it finished its sample of the web; it can still miss jobs. When the assistant stops at its subscription usage limit, **Resume** on the status row starts it again and reruns the held search, unless retry checks refuse it (for example when LinkedIn browser usage is unconfirmed); that search stays on hold for the operator in **Operator → Tasks**.

![Agent activity: each search with its outcome, and one opened to show what its web search covered](screenshots/activity.png)

The person who runs the installation uses **More → Operator**. Its task list exposes status, executor, attempts, worker pauses and relevant errors; available actions depend on the task state. The demo keeps scheduling paused and executors unassigned.

![Operator: task statuses and execution details](screenshots/operator.png)

Ask a question from the general requests page or from an individual role. A configured worker processes it in the background and saves the answer in the app. Requests remain usable as a visible queue when a worker is unavailable.

![Requests: a saved answer, a waiting question, and a failed request with retry](screenshots/requests.png)

The operator's run log preserves summaries and counts of runs an outside assistant reported. These records help explain what happened; they do not establish that every job board or employer was exhaustively scanned. See [capability status](project-status.md) for the current discovery limitations.

![Run log: a saved run summary and search counts](screenshots/search-history.png)

## Learn from progress and outcomes

Insights shows the application funnel, applications in each of the last eight weeks against the weekly target set in Settings, and the reasons recorded in those weeks for skipped or rejected roles. A week before any target, or with the target set to 0, shows its count alone. Use those signals to revisit your priorities and search preferences.

![Insights: application funnel, weekly progress, and recorded feedback](screenshots/insights.png)

## Keep your network and sources organised

Agencies holds recruiter contacts, specialisms, outreach status, and notes. It is a directory and tracking tool; adding an agency does not send a message.

![Agencies: contact details and outreach tracking for fictional recruiting firms](screenshots/agencies.png)

Watchlist keeps companies, job boards, and alerts together, each with a daily or weekly check. With **Watchlist sites** switched on, every search first checks the sites that are due and each row reports what it found: when it was checked, what was new, which roles were saved, and what went wrong. Sites on Greenhouse, Lever or Ashby, or careers pages linking to one, are read as a full list by the app itself; the assistant reads other sites, and their rows say they may miss roles. A first check treats every open role as new; roles that do not fit in one search wait for the next.

![Watchlist: each site's last check, new roles, saved roles and problems](screenshots/watchlist.png)

## Make the search yours

Settings separates factual CV content from search preferences. Set target roles, minimum fit, languages, exclusions, locations, work arrangements, and weekly targets. Workspace identity and timezone are configurable too.

When what you are looking for changes, **Review my search** on the Search tab asks the assistant to act as a career advisor. It reads your CVs, settings and recent decisions, asks three to eight tap questions, then proposes changes to the Search and Where settings, each shown as the value now, the proposed value and a one-line reason. You accept or skip each change and apply them together; nothing changes until you do, a proposal is refused if you edited those settings in the meantime, and **Undo** restores the earlier values until the settings change again. Questions and proposals wait on Home under **Needs you**. A review needs the Codex assistant for searches and questions. Roles already waiting keep their state; the new settings apply from the next search.

![Search preferences: role targets, fit threshold, languages, and exclusions](screenshots/search-preferences.png)

![Location preferences: office locations, travel radius, and remote-work scope](screenshots/locations.png)

When LinkedIn is one of the search sources, **Settings → Search** also has a LinkedIn card. **Connect LinkedIn** opens LinkedIn's own sign-in page in a hosted browser, in a new tab that fits a phone. Sign in before the time shown and the card changes to "Connected as" the account name by itself. If LinkedIn later signs you out, searches carry on with public sites, the card and Home's Needs you ask you to sign in again, and the next search catches up on the days missed (up to 30). The [browser connector notes](agents.md#browser-connector) describe the worker setup.

Schedule settings control when searches are due and whether CV suggestions are prepared. **Operator → Setup** shows which executor handles each kind of work (Codex on a ChatGPT subscription by default; an installation can offer Hermes or the direct API with `COMPASS_SELECTABLE_EXECUTORS`), the sources, and the search limits. A separate scheduler clock must be installed to act on this configuration. The [complete hosted-stack example](reference-stack.md) connects those pieces.

![Schedule: paused automation and CV suggestions](screenshots/schedule.png)

![Operator setup: executors, sources, and search limits](screenshots/operator-setup.png)

Notifications turns on phone notifications for the device you are holding, with a test message to check it works. Each device gets everything switched on under **What to send**, or only automation problems. A finished search sends one message with its new and high-fit roles; answers, CV suggestions, watchlist news and problems are sent as they happen, and a tap opens what the message is about. See [phone notifications](installation.md#phone-notifications) for what the operator configures.

![Notifications: this device turned on, and the kinds of message to send](screenshots/notifications.png)

## Use the same workspace on your phone

The layout adapts to a narrow screen, with primary navigation at the bottom and the remaining sections under More. The mobile view uses the same data and decisions as desktop.

<img src="screenshots/mobile-dashboard.png" alt="Mobile Home: weekly progress and pending decisions above bottom navigation" width="390">

## Try it or build on it

- [Local installation](installation.md): Node.js and PostgreSQL, with automation optional.
- [Complete Neon, Vercel, and Hermes example](reference-stack.md): configuration, adapters, a queue clock, and verification.
- [Recreate these screenshots](../examples/demo/README.md): safe fictional data and the browser capture command.
- [Agent contributor guide](../AGENTS.md): where the code and contracts live.
