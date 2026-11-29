/swarm Build <tính năng> in 3 stages, in this order, do not skip review:

1. Planner on Gemini 4 Neon (read-only, no code edits):
   - Read the repo, write a plan in PLAN.md: goal, files to change, exact steps, acceptance criteria, tests to run.
   - Wait for my approval of the plan before building.

2. Builder on Gemini 4 Hydrogen:
   - Implement ONLY the files listed in PLAN.md, no scope creep.
   - Run the tests / build listed in the plan and fix failures.

3. Reviewer on Gemini 4 Neon:
   - Review the diff against PLAN.md, cross-check every file path and line number, run the tests again.
   - If issues found, send them back to the Builder on Gemini 4 Hydrogen to fix. Max 2 fix rounds.
   - Only sign off when all acceptance criteria pass.