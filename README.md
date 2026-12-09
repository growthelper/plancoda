# Plancoda — Plans that survive change

Plancoda turns a one-day event brief into a schedule, budget, and checklist that stay connected as plans change. Organizers can compare affordable alternatives, see which activities and tasks move, and approve a reviewed revision.

## Try Plancoda

Run with Node.js 22.

~~~sh
npm ci
npm run dev
~~~

Open [localhost:3000](http://localhost:3000) and choose **Explore a sample event**. The labeled Northstar Product Summit demo works without an API key. Try a budget of ₹85,000 to compare a feasible change, then ₹70,000 to see why the entered catalog cannot cover the event and its reserve. [25-second walkthrough](docs/media/plancoda-sample.mp4) · [Demo script](docs/demo-script.md)

## Live event planning

1. **Mastermind** turns the organizer’s brief into a work order with planning priorities and acceptance checks.
2. **Workhorse** drafts the schedule, budget, and checklist. Plancoda verifies entered costs, venue access, dependencies, and task timing before a candidate can advance.
3. **Devil’s Advocate** reviews the exact candidate independently. A material correction requires another review, and an approved audit is bound to the exact revision by a SHA-256 digest.

The UI shows role activity and validation findings. Organizers review changes before applying a revision. Saved revisions and export data stay in the browser. [Executed prompts](src/server/prompts.ts) · [Orchestration](src/server/orchestrate.ts) · [Deterministic validation](src/domain/validate.ts)

## Connect Gemini

Set these values in `.env.local` for local development or as server-only environment variables on your deployment. Enable live calls only for an authorized endpoint and spending window. Live requests send the event brief and relevant plan state to the configured model provider.

~~~dotenv
AI_PROVIDER=gemini
AI_MODEL=gemini-4-neon
AI_MASTERMIND_EFFORT=medium
AI_WORKHORSE_EFFORT=medium
AI_DEVIL_EFFORT=medium
AI_STREAM_OUTPUT=false
AI_MAX_COMPLETION_TOKENS=8192
AI_MASTERMIND_MAX_COMPLETION_TOKENS=8192
AI_DRAFT_MAX_COMPLETION_TOKENS=8192
AI_REPAIR_MAX_COMPLETION_TOKENS=8192
AI_DEVIL_MAX_COMPLETION_TOKENS=8192
AI_ENABLED=false
~~~

Supply `GEMINI_API_KEY` on the server. Keep the API key and private run evidence outside version control. [Gemini provider](src/server/provider.ts) · [Qwen and hosting configuration](docs/deployment.md)

## Validate and submit

~~~sh
npm run check
npm test
npm run build
~~~

[Public source](https://github.com/growthelper/plancoda) · [Submission details](docs/submission.md) · [Verification notes](docs/verification.md)
