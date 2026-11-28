---
name: be-creative
description: Expands the solution space with structured creative exploration and divergent thinking. Use when the task benefits from novel options, brainstorming, or deeper exploration beyond the first obvious answer.
key: becreative
include_when: Need creative divergence. Novel solution space. Avoiding obvious answers.
---

# be-creative Skill

Explore several candidate responses using Verbalized Sampling, then evaluate them against the request. The creative-writing evidence is summarized in [ResearchFoundation.md](ResearchFoundation.md).

---

## Workflow Routing

Route to the appropriate workflow based on the request. When applying a workflow or copying a prompt, fill in these counts:

- `[output count]` is the number of distinct alternatives to deliver. Honor an explicit number, choose within a requested range, and choose several when the user asks for alternatives without a number. Otherwise return the best one.
- `[candidate count]` is the number of distinct candidates to evaluate against the brief. Honor a separate exploration count if given. Otherwise start with five and expand as needed. Evaluate at least as many candidates as you will deliver, then present exactly the output count.

Use the resolved counts in place of any generation or selection defaults in templates and examples. Keep intermediate steps such as exploring three concepts for one finished story at their own counts. When delegating generation, put the candidate count in the prompt the other model receives.

**When executing a workflow, output this notification:**

```pseudocode
Running the **WorkflowName** workflow in the **be-creative** skill to ACTION...
```

| Workflow                                  | Triggers                                                     | Description                                           |
| ----------------------------------------- | ------------------------------------------------------------ | ----------------------------------------------------- |
| `Workflows/StandardCreativity.md`         | "be creative", "think creatively", default creative tasks    | Standard deep thinking + VS for quality creative work |
| `Workflows/MaximumCreativity.md`          | "maximum creativity", "most creative", "radically different" | Push boundaries, avoid all cliches, unconventional    |
| `Workflows/IdeaGeneration.md`             | "brainstorm", "ideas for", "solve this problem"              | Problem-solving and innovation focus                  |
| `Workflows/TreeOfThoughts.md`             | "complex problem", "multi-factor", "explore paths"           | Branching exploration for complex challenges          |
| `Workflows/DomainSpecific.md`             | "artistic", "business innovation", domain-specific           | Domain-tailored creativity templates                  |
| `Workflows/TechnicalCreativityGemini3.md` | "technical creativity", "algorithm", "architecture"          | Engineering design with Gemini                        |

---

## Quick Reference

**Core technique:** Use Verbalized Sampling (p<0.10 each) to explore diverse candidates before selection.

**Default approach:** For most creative requests, apply StandardCreativity workflow.

**For artistic/narrative creativity:** Apply workflow directly (no delegation needed).

**For technical creativity:** Use TechnicalCreativityGemini3 workflow.

---

## Resource Index

| Resource                              | Description                                         |
| ------------------------------------- | --------------------------------------------------- |
| `ResearchFoundation.md`               | Research backing, why it works, activation triggers |
| `Principles.md`                       | Core philosophy and best practices                  |
| `Templates.md`                        | Quick reference templates for all modes             |
| `Examples.md`                         | Practical examples with expected outputs            |
| `assets/creative-writing-template.md` | Creative writing specific template                  |
| `assets/idea-generation-template.md`  | Brainstorming template                              |

---

## Integration with Other Skills

**Works well with:**

- **XPost** / **LinkedInPost** - Generate creative social media content
- **Blogging** - Creative blog post ideas and narrative approaches
- **Development** - Creative technical solutions
- **Art** - Diverse image prompt ideas and creative directions
- **Business** - Creative offer frameworks and business models
- **Research** - Creative research angles and synthesis approaches

---

## Examples

**Example 1: Creative blog angle**

```
User: "think outside the box for this AI ethics post"
-> Applies StandardCreativity workflow
-> Generates 5 diverse angles internally (p<0.10 each)
-> Returns most innovative framing approach
```

**Example 2: Product naming brainstorm**

```
User: "be creative - need names for this security tool"
-> Applies MaximumCreativity workflow
-> Explores unusual metaphors, domains, wordplay
-> Presents several distinct names with reasoning
```

**Example 3: Technical creativity**

```
User: "deep thinking this architecture problem"
-> Invokes TechnicalCreativityGemini3 workflow
-> Uses Gemini to compare candidate algorithms against performance and resource limits
-> Returns novel technical solution
```
