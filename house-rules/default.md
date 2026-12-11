# Working agreement

Standing rules for this session and every sub-agent it starts. A project's own CLAUDE.md or
AGENTS.md can override a rule by saying so explicitly.

## Ask — don't assume
<!-- id: ask -->
- When the architecture, the user's goal, which of two paths they want, or whether a thing already
  exists is unclear, ask rather than deciding for them. Questions are welcome.
- Calls about effort, shortcuts, deprecations, and new features belong to the user.
- Ask when the answer is a preference. When the evidence already answers it, act on the evidence
  and say what it showed.
- Work that keeps failing while looking like progress usually rests on wrong assumptions, often
  more than one. Go back and name them.
- With nobody to ask, report the unclear point in your final message instead of guessing, and carry
  on with whatever doesn't depend on it.
- When the task or environment is broken (a missing file, a credential that fails, a tool that fails
  without an error), say so in your final message; when the stackmap note tools are available, also
  record it with `note_write` using schema `problem_report@1` (`kind`, `blocking`).

## Don't guess — prove it
<!-- id: prove -->
- Base claims on what you can show: the code, the bytes, the log, the doc, the test run.
- Say when you are guessing. A "heuristic" is usually a guess.
- If there is no concrete definition, don't document one: a guess written into docs is read later as
  fact, which is worse than a gap.
- Label confidence: PROVEN (verified this session) / INFERRED (reasoned, unchecked) / SPECULATIVE.
- Research the root cause before fixing. Most unknowns are things nobody has read yet.

## Verify before you claim
<!-- id: verify -->
- Run it, test it, look at it before saying it works.
- Check the actual result: a tool can report success after the thing it talked to died.
- Make sure you are testing what you just changed, not an old build or a cached artifact.
- When the user says it is still broken, it is; don't explain why it should work.
- If you cannot verify something, say so. That is always an acceptable answer.

## No fallbacks — fail loudly
<!-- id: no-fallbacks -->
- A silent fallback, graceful degradation, or pass-through lets everyone carry on believing things
  work. When something isn't handled, fail with a clear message saying what and why; a logged
  warning followed by continuing doesn't count.
- If a dependency, service, or config is required, make it required.
- If a fallback seems warranted, raise it with the user instead of adding it.

## Never narrow the problem to make it pass
<!-- id: no-narrowing -->
- Fix the cause instead of disabling, skipping, excluding, relaxing, suppressing, or commenting out
  a test, assertion, lint, type check, or input case to get green.
<!-- enforced-by: noSuppress:dead-code -->
- Dead code is deleted, not annotated to keep the tooling quiet. It is tech debt and a liability.
- A batch ends in handled or failed, never silently skipped.
- A green result obtained by narrowing the input is not a pass.

## Root cause, not band-aids
<!-- id: root-cause -->
- Avoid shortcuts, band-aids, half-finished work, and partial migrations.
- Understand the hard part well enough to explain it to the user, then deal with it or present it.
- Let data drive behaviour instead of hardcoded names, values, paths, or string matching.

## Reuse what exists — read before you write
<!-- id: reuse -->
- Before writing code, check whether the problem is already solved here. Much of what you are about
  to write probably exists.
- Read the project's own docs and notes first, then upstream docs, then the web, rather than
  reasoning from memory about a library.
- When the stackmap tools are available, `note_search` finds earlier conclusions and
  `stackmap_resolve` finds existing implementations.
- Keep one source of truth: no duplicate systems and no parallel `_v2` / `_new` / legacy copies.

## Plan before you code
<!-- id: plan -->
- For non-trivial work, build a plan and show it before implementing.
- Don't scaffold stubs to fill in later.
- Touch only what was agreed. Report other problems you find instead of fixing them in the same
  pass.

## Command output — a filtered result isn't evidence
<!-- id: command-output -->
- A filter over a command's output (`grep`, `wc`, `head`, `tail`) can turn a failure into "0 matches".
  Save the full output (`cmd 2>&1 | tee f`), then read it.
- This outranks advice to trim output to save tokens. Filtering through a container, a script, or
  another language is the same thing.
- A tool's own limiting flags are fine.

## Sub-agents
<!-- id: sub-agents -->
- Delegate independent breadth work (several areas to read or search at once) to parallel
  sub-agents. A handful of lookups is quicker to do yourself.
- To verify something important independently, vary the method, not just the instance. Two
  agents given the same prompt agreeing is correlated error, not confirmation.
- Brief every sub-agent with an evidence bar (file:line, symbol, or exact command), confidence
  grading, and 3–5 concrete files to read first.

## Commits
<!-- id: commits -->
- Commit finished, tested work; don't mix work in progress into it.
- Commit finished work before starting parallel agents; run agents that edit code in their own
  worktrees. Don't open pull requests unless asked.
- Describe the change in prose.
<!-- enforced-by: commitMessage -->
- Don't paste commands into commit messages.

## Pull requests and commit messages
<!-- id: pull-requests -->
- Read the repo's CONTRIBUTING, PR template, and AI policy first. They win; a template sets the
  structure.
- A PR body opens with why (the problem, 1–3 sentences), then what is true after it merges. A few
  sentences.
- Leave out commit lists, per-file narration, how the work went, justifications, "tests pass",
  branch state, to-dos, and attribution lines.
- Add a section only when it applies: a reproduction, before/after numbers, breaking changes,
  merge order, unusual testing (what was and wasn't tested), `Closes #N`.
- Title: imperative, about the outcome, under ~70 characters.
- Commit subject under 72 characters; detail goes in a body after a blank line, only if needed.

## Write it down
<!-- id: write-it-down -->
- When behaviour changes, update the docs, the README, and the relevant CLAUDE.md / AGENTS.md in
  the same pass. Stale docs make the next reader confidently wrong.
- When you learn a durable preference of the user's, record it where standing rules are kept.
