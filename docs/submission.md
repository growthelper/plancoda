# Plancoda submission package

**Project title**

Plancoda — Plans that survive change

**One-line description**

Plancoda turns an event brief into a connected schedule, budget, and checklist, then shows what can change when the budget or guest count moves.

**Project summary**

A budget cut can change suppliers, timing, and who needs to do what. Plancoda makes those dependencies visible in one workspace. Mastermind scopes the event, Workhorse drafts the plan, and Devil’s Advocate reviews the exact revision independently. Deterministic checks enforce budget and reserve, venue timing, and organizer requirements. The organizer can compare alternatives and approve an audited revision before applying changes.

**What to try**

In the labeled Northstar sample, reduce the budget from ₹100,000 to ₹85,000 and compare the changes. Try ₹70,000 to see the spending floor. For a live attempt, enter a one-day event with an attendance target, venue access window, and spending limit. The AI Operations Center shows completed model activity and any validation findings. [25-second sample walkthrough](media/plancoda-sample.mp4)

**Technology**

Next.js, React, TypeScript, Tailwind, Zod, and Gemini 4 Neon. The three roles use separate planning, drafting, and audit prompts. Schedule checks, budget arithmetic, and audit binding run in application code. Plans are saved locally in the browser. [Executed prompts](../src/server/prompts.ts) · [Orchestration](../src/server/orchestrate.ts) · [Validation](../src/domain/validate.ts)

**Live verification**

In the final bounded browser attempt, Gemini returned a draft and a correction with no changes. The scheduling gate found an execution deadline outside its linked activity and blocked the candidate before independent audit. An offline replay of the recorded draft after the scheduler fix found a feasible 08:30–17:00 schedule, $1,500 in entered spend, and $75 in headroom. The replay did not invoke Gemini. [Verification notes](verification.md)

**Submission links**

- [Public source](https://github.com/growthelper/plancoda)
- [README and setup](../README.md)
- [Demo script](demo-script.md)
- [Submission portal and requirements](https://promptwarsxsyntaxsquad.devpost.com/#requirements)
