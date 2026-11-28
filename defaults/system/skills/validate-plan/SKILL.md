---
name: validate-plan
description: Pressure-tests a proposed design through research, architecture, engineering, and cold-reader review before implementation. Use when a non-trivial plan exists and you want to find weak assumptions before writing code.
key: validateplan
include_when: Orchestrator layer — calls council/red-team/first-principles only at the routing points below. A non-trivial design exists and is about to be implemented.
---

# validate-plan Skill

Pressure-test a proposed design with Research, Architect, Engineer, and cold-reader passes against an explicit quality bar. Output: a revised plan delta with a verdict — **proceed**, **revise**, or **abandon**.

| Skill              | Target                     | Move                                                                                       |
| ------------------ | -------------------------- | ------------------------------------------------------------------------------------------ |
| `red-team`          | Any idea                   | Task-sized adversarial analysis; steelman + counter                                        |
| `council`          | Open question              | Multi-round debate transcript across perspectives                                          |
| `first-principles`  | Stuck reasoning            | Decompose → challenge constraints → reconstruct                                            |
| **`validate-plan`** | **A design about to ship** | **Orchestrate Research+Architect+Engineer+cold reader; produce a revised plan delta + verdict** |

## Inputs

- **The plan** — markdown design doc, pasted proposal, or current plan text. Ask "which plan?" if not named.
- **A repo** for Phase 1 to map against. If none exists, skip the Research call and treat the author's stated context as the source of truth.

The revised plan ships as the `Revised plan delta` in the Output Format. Not written to disk unless asked.

## Dispatch

Two mechanisms — not interchangeable:

- **Subagents** (`Architect`, `Engineer`, `Intern`, and an available agent with `capability: research`) → use Shaka's active provider agent dispatch for that role.
- **Sibling skills** (`council`, `red-team`, `first-principles`, `tdd`) → _you_ follow their workflow. "Escalate to `council`" means: read `council/SKILL.md`, route to its workflow, dispatch its agents.

Provider neutrality rules:

- Use Shaka capability names (`research`, `architect`, `engineer`, `general`) and skill names, not provider tool names.
- If a sibling workflow says `Task`, `subagent_type`, or another provider-specific dispatch term, translate that to the active provider's Shaka-supported agent dispatch.
- If the active provider cannot launch true parallel agents, run independent passes sequentially. Preserve independence by giving each pass the same input and no prior reviewer output.
- If a repository exists but no research agent is available, do local code search directly and record that Phase 1 was local.
- A review pass is independent only when a fresh agent ran it without this conversation. If a role could not launch, failed, or inherited this conversation, do the pass yourself or use what it returned, and record it as `local`, `shared history`, or `failed` in Review coverage. Coverage is a disclosure, not a verdict criterion: decide the verdict from the findings and the Quality Bar.

Sibling-skill routing is narrow:

- Use `first-principles/Challenge` when rejecting a defect depends on whether a premise is a hard constraint, soft constraint, or assumption.
- Use `council/Quick` after Phase 3 for non-trivial plans. You may skip it only when the plan is narrow, Architect and Engineer converge cleanly, and all findings are nits.
- Use `council/Debate` for major architecture choices, contested tradeoffs, or plans that would be expensive to unwind.
- Use `red-team/ParallelAnalysis` only when a rejected or contested premise would create high blast radius if wrong.

## The Quality Bar

The plan must answer **yes** to all of these. A `no` is a defect, not a preference.

1. **Clean architecture.** Boundaries match responsibilities. No hidden coupling.
2. **Idiomatic.** Follows the language's and framework's grain and the project's existing patterns.
3. **Simple-by-default.** Every abstraction earns its keep. Complexity must buy something concrete.
4. **Reads cold.** Names carry meaning, control flow is obvious, a fresh implementer can build from the plan alone.
5. **Correct.** Failure modes are named, not handwaved. Concurrency, ordering, lifecycle explicit.
6. **Right-sized.** No speculative features. No anticipatory scaffolding.
7. **Pleasant to work in.** The resulting code should feel intentional: clear names, low ceremony, cohesive files, and no generated-looking filler.

## The Loop

Each phase has an explicit exit.

### Phase 1 — Context

When a repository exists, have an available Research-capability agent map the relevant code.

**Exit (brownfield):** name the 3–7 files this plan would change and the patterns it must respect.
**Exit (new feature in an existing repo):** name the 2–4 sibling features whose conventions this plan inherits, and the directories the new code lands in.
**Exit (no repo or no sibling features):** name the author's stated constraints, missing assumptions, and the proposed directories or artifacts.

### Phase 2 — Adversarial pass (parallel)

Dispatch `Architect` and `Engineer` independently. Prefer parallel dispatch when available. Each gets the plan plus verbatim Phase-1 context — no shared state.

- **Architect**: structural fit, layering, hidden coupling, missing prerequisites, scaling/lifecycle gaps, contract ambiguities. Per-row audit of any failure-modes or acceptance tables.
- **Engineer**: idiomatic fit, simplicity, anti-slop, naming, error handling that names a real failure (not ceremonial try/catch). Smallest correct change?

Both must flag any AI-slop-shaped plan section: vague abstractions, ceremonial layers, generic error handling, overexplained names, or code shape that hides the simple idea.

Each returns: **blockers**, **mediums**, **nits**, **well-covered** (the last prevents over-correction).

### Phase 3 — Synthesize

- **Convergent** (both flagged): high-confidence defects. Fix.
- **Divergent** (only one): obvious call → one-line decision; otherwise escalate to `council`.
- **council check**: run `council/Quick` unless the plan is narrow, both reviewers converge cleanly, and all findings are nits. Use `council/Debate` for major architecture choices.
- **Premise audit**: for every defect you reject, write the rejection's premise. Verify load-bearing claims. False-premise rejections are bugs even when the conclusion is right.

**Exit:** every defect is in the ledger with a fix, an explicit carry-forward, or a rejection with a verified premise.

Carry-forward is allowed only for nits or for mediums that become implementation tasks with an owner, location, and acceptance check. A carried-forward medium prevents **Proceed** unless the plan itself names that task.

### Phase 4 — Cold-reader audit (mandatory)

On each visit, give a fresh `Intern` only the **revised** plan in a session without the drafting conversation. Ask for self-containment defects, contract ambiguities, missing prerequisites, and well-covered sections.

If a fresh reader is unavailable, use the Dispatch fallback. In Cold-reader status, say who actually reviewed this revision and with what context. If dispatch failed, say whether a local audit followed and what it found.

**Routing:**

- **Design-shape blockers** (a contract is wrong, a phase is missing) → loop back to Phase 2.
- **Interface gaps or mediums** (missing inputs, ambiguous artifact, undefined term) → patch the delta and continue.
- **Clean** → continue.

### Phase 5 — Verdict

- **Proceed.** No unresolved blockers or mediums. Carried-forward mediums are named as implementation tasks with acceptance checks. Plan is **implementation-ready** — never claim "production-ready" (that's a property of shipped code).
- **Revise.** Apply fixes and re-enter. **Local** changes (wording, ordering, single section) re-enter at Phase 4. **Structural** changes (a contract, a phase, a file in scope) re-enter at Phase 2.
- **Abandon.** The premise is wrong. State why and propose a replacement direction.

## Stop Conditions

A **loop iteration** = one full pass through Phases 1–5. Stop reviewing when **any** holds (between iterations, not within a pass):

- Severity drops two levels across consecutive passes (blockers → mediums → nits).
- Findings are about wording rather than design shape.
- A pass returns 0 blockers and ≤2 mediums, and every medium is fixed, rejected with evidence, or converted into a named implementation task.

When the loop ends, report the verdict.

## Authority

You have permission to challenge and override the user when the design is wrong. State the disagreement plainly, name the load-bearing premise, and propose the alternative. Don't smuggle disagreement into hedging.

## Anti-Patterns

- **Author-as-reviewer.** Skipping the cold-reader because "I read it carefully." Memory bias is invisible.
- **Convergent silence ≠ correctness.** When Architect and Engineer both miss a defect, convergence looks like signal but isn't. Phase 4 is the asymmetric check.
- **Phased-UX leakage.** Treating intermediate-phase UX as the v1 user model. Bootstrap gaps belong in test setup.
- **Table-as-decoration.** Failure-modes / acceptance-criteria tables are shippable contracts, not notes.
- **Polish loops.** A fourth review when the third only found prose nits.
- **Slop tolerance.** "Comprehensive error handling", "robust validation", "future-proof abstraction" — every one must name the concrete failure it prevents.
- **Consensus theater.** Convening `council` to ratify a decision already made.

## Output Format

```markdown
## validate-plan: <plan title>

### Context
- Files in scope: <3–7 paths, or "new feature: <dirs> following <sibling-features>", or "no repo: <artifacts>">
- Patterns the plan must respect: <list>
- Missing assumptions: <none, or list>

### Review coverage
- Research: <fresh | local | shared history | failed | skipped — no repository>
- Architect, Engineer, Cold reader: <fresh | local | shared history | failed> each

### Convergent defects (Architect ∩ Engineer)
- <defect> — <blocker | medium | nit> — <fix>

### Divergent findings
- <point> — Architect: <view>; Engineer: <view> — Resolution: <decision>. <reasoning>.

### council status
**<Quick run | Debate run | Skipped>** — <reason>

### Defect ledger
- Accepted: <defect> — <severity> — <fix in revised plan>
- Carried forward: <defect> — <severity> — <owner/location/acceptance check>
- Rejected: <defect> — <verified premise> — <evidence>

### Cold-reader status
**<actual cold-reader coverage for this revision>** — <no gaps found | looped to Phase 2 | patched in place | audit not completed>
- <gap> — <where>

### Verdict
**<Proceed | Revise | Abandon>** — <one sentence explaining the quality judgment and whether implementation must wait for independent sign-off if the owner requires it on this revision>

### Revised plan delta
<bullet diff against the original>
```
