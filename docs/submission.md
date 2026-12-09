# Plancoda submission package

**One-line description**  
Plancoda builds a connected event schedule, budget and checklist, then shows what can change when the budget or guest count moves.

**Project summary**  
A budget cut is rarely just a spreadsheet edit. If it changes a supplier option or removes work, the event schedule and checklist need to change too. Plancoda uses three independent AI roles to scope a one-day event, draft the plan, and review concrete issues. A deterministic engine checks commitments and requirements, then searches the organizer’s entered alternatives. The organizer can compare the revised artifacts and apply the exact reviewed plan locally.

**What to try**  
Open the labeled Northstar Product Summit sample and change the budget from ₹100,000 to ₹85,000. Plancoda finds an entered combination that keeps all 180 guests and the venue, AV, staffing, and transport commitments. It changes the meal selection, drops optional decor, preserves the lunch time, and updates the associated tasks. Try ₹70,000 to see why the entered catalog cannot support that budget with the 10% reserve.

A 25-second recording shows both budget outcomes in the local production build. The sample label stays visible throughout. [Sample walkthrough](media/plancoda-sample.mp4)

**Technology**  
An original Next.js, React, TypeScript and Tailwind application with Zod contracts, an OpenAI-compatible client configured for `Qwen/Qwen4-35B-A3B-FP8` on Modal, and browser-local revisions. The AI Operations Center shows completed role calls, structured deliverables, independent review, deterministic checks and revision history.

**Current verification**

The production build and desktop/mobile checks passed. Run eleven received a complete live Qwen response, then stopped at an invalid Mastermind priority. Independent live creation approval remains pending. [Verification](verification.md) · [Run eleven](modal-qualification.md#run-eleven-buffered-creation)

**Release and submission checklist**

- [x] Published the original source and verified anonymous HTTP 200 responses for the [repository](https://github.com/growthelper/plancoda), [README](https://github.com/growthelper/plancoda/blob/main/README.md) and [executed prompts](https://github.com/growthelper/plancoda/blob/main/src/server/prompts.ts).
- [ ] Verify the deployment from a clean session. Record the public URL, exact model ID, live generation, live recovery and first public request results. [Deployment checks](deployment.md)
- [ ] Record the three-minute demonstration using the verified deployment and label any sample replay. [Demo script](demo-script.md)
- [ ] Add the public LinkedIn showcase URL after the owner publishes it and tags Syntax Squad and Hack2skill.
- [ ] Enter the completed fields and links on Hack2skill only under confirmed organizer guidance, and retain the receipt. The two published Devpost times have passed. The earlier dashboard countdown indicated a later portal window whose eligibility is unconfirmed. No submission receipt is available here. [Deadline comparison](competition-review.md) · [Official requirements](https://promptwarsxsyntaxsquad.devpost.com/#requirements)

## Form fields ready for the handoff

Use **Plancoda — Plans that survive change.** as the project title and the descriptions above for the summary and technology fields. The source package includes [`README.md`](../README.md), the [executed prompts](../src/server/prompts.ts), and the [decision contracts](decision-contracts.md). The public source is available at [growthelper/plancoda](https://github.com/growthelper/plancoda). The deployment and LinkedIn URLs are pending. The demo script has a live path after qualification and a separately labeled fixture path. [Demo script](demo-script.md)

**LinkedIn copy for owner review**

I built Plancoda for PromptWars x Syntax Squad. Enter a one-day event brief and coordinate its schedule, budget and checklist in one plan. When the budget changes, Plancoda checks the organizer’s entered alternatives, protects confirmed commitments and shows what changes before you apply a revision. Try the labeled Northstar sample to see a budget cut ripple through catering, decor and the event checklist.

Add the verified deployment and source links when publishing, and select the official Syntax Squad and Hack2skill accounts for the tags.
