# Technical Creativity with Gemini

Running **TechnicalCreativityGemini3** in **be-creative**...

---

## Overview

**Complementary workflow to be-creative skill for TECHNICAL creativity.**

Use a separate Gemini model to explore algorithms, architectures and engineering trade-offs. Use the requested model when specified. Otherwise select an available Gemini Pro model. With the `llm` CLI, pass its configured model ID with `-m` and send the chosen prompt on stdin.

When an explicitly requested model or independent run is unavailable, give the requester the prepared prompt and explain what is needed to run it. For a general technical request, generate and compare the alternatives in the current session if Gemini is unavailable. Identify the model that produced the results and present the requested number of alternatives with their trade-offs.

## When to Use This Workflow

**Use be-creative skill (main):**

- "Creative blog post ideas"
- "Diverse narrative approaches"
- "Creative marketing angles"
- "Write a story about..."
- "Generate innovative product names"
- "Brainstorm content ideas"

**Use technical creativity (this workflow):**

- "Creative sorting algorithms for this problem"
- "Novel database architecture approaches"
- "Innovative caching strategies"
- "Creative API design patterns"
- "Non-obvious performance optimizations"
- "Elegant mathematical solutions"

## Workflow Structure

### Step 1: Problem Definition

Clearly articulate the technical challenge:

```markdown
**Problem:** [Clear technical problem statement]

**Current Approach:** [Existing solution if any]

**Pain Points:** [What's wrong with current approach]

**Context:** [Technical environment, constraints, scale]
```

### Step 2: Constraint Analysis

Identify requirements and limitations:

```markdown
**Hard Constraints:**

- Performance: [latency/throughput requirements]
- Scale: [data volume, user count, request rate]
- Resources: [memory, CPU, storage limits]
- Compatibility: [system requirements, dependencies]

**Soft Constraints:**

- Maintainability: [team size, expertise level]
- Cost: [infrastructure budget]
- Timeline: [development time available]

**Success Criteria:**

- [Measurable outcome 1]
- [Measurable outcome 2]
- [Measurable outcome 3]
```

### Step 3: Generate alternatives

Fill in the technical problem, requirements and success criteria. Resolve `[candidate count]` and `[output count]` using the [skill's count instructions](../SKILL.md#workflow-routing). Put the candidate count in the prompt sent to Gemini or used in the current session, including when adapting an example or a staged prompt to generate the deliverable.

```text
Generate [candidate count] distinct creative technical solutions for this problem:

PROBLEM:
[Your technical challenge here]

CONSTRAINTS:
[Your requirements and limitations]

SUCCESS CRITERIA:
[Your success metrics]

For each solution, provide:

1. **Core Technical Approach** - Clear description of the algorithm/architecture
2. **Key Innovation** - What makes this approach creative/non-obvious
3. **Trade-offs** - Performance vs complexity vs cost vs maintainability
4. **Implementation Difficulty** - Scale of 1-10 with explanation
5. **Why Creative** - Explain the non-obvious insight or cross-domain connection

Focus on:
- Technical elegance and algorithmic innovation
- Non-obvious approaches that challenge conventional thinking
- Cross-domain pattern applications
- Mathematical beauty and efficiency
- Engineering creativity with solid technical foundations

Provide diverse solutions ranging from:
- Radical rethinks of the problem space
- Hybrid approaches combining multiple paradigms
- Counter-intuitive optimizations
- Novel data structure applications
- Creative protocol designs
```

### Step 4: Evaluation and Selection

Compare approaches across dimensions:

```markdown
**Evaluation Matrix:**

| Solution  | Performance | Complexity | Cost | Maintainability | Innovation | Score |
| --------- | ----------- | ---------- | ---- | --------------- | ---------- | ----- |
| 1. [Name] | 8/10        | 6/10       | 7/10 | 8/10            | 9/10       | 38/50 |
| 2. [Name] | 9/10        | 4/10       | 6/10 | 7/10            | 7/10       | 33/50 |

...

**Recommendation:** [Selected approach with justification]
```

## Example Use Cases

### Example 1: Creative Caching Strategy

**Problem:**
Need to cache API responses, but:

- 1M+ unique endpoints
- Highly dynamic data (frequent updates)
- Limited memory (2GB cache budget)
- Sub-10ms cache lookup requirement

**Prompt:**

```text
Generate 5 diverse creative caching strategies for this problem:

PROBLEM:
API gateway needs to cache responses for 1M+ unique endpoints. Data updates frequently but follows patterns (time-of-day, user-cohort, region). Traditional LRU cache wastes memory on rarely-accessed endpoints.

CONSTRAINTS:
- 2GB RAM limit for cache
- Sub-10ms lookup latency required
- 1M+ unique endpoints possible
- Updates follow temporal and geographic patterns
- 70% of traffic hits 5% of endpoints (power law distribution)

SUCCESS CRITERIA:
- 90%+ hit rate for hot data
- Sub-10ms P99 latency
- Memory usage under 2GB
- Handle 50K requests/sec

For each solution:
1. Core technical approach
2. Key innovation/insight
3. Trade-offs (memory/speed/complexity)
4. Implementation difficulty (1-10)
5. Why this approach is creative/non-obvious

Focus on creative uses of data structures, probabilistic algorithms, predictive caching, multi-tier strategies, and non-obvious optimizations.
```

**Expected Creative Solutions:**

- Predictive cache with ML-based prefetch
- Bloom filter + tiered storage hybrid
- Geographic sharding with temporal eviction
- Probabilistic data structures (Count-Min Sketch)
- Content-addressable cache with deduplication

### Example 2: Novel Sorting Algorithm

**Problem:**
Sort streaming data where:

- Elements arrive continuously
- Need top-K results at any time
- Memory constraint prevents storing all elements
- Data has temporal locality (similar values cluster in time)

**Prompt:**

```text
Generate 5-10 creative sorting/selection algorithms for this streaming top-K problem:

PROBLEM:
Continuously process incoming stream of numerical values, maintain top-K (K=1000) elements at all times. Incoming rate: 100K elements/sec. Must support 'get current top-K' query in under 1ms.

CONSTRAINTS:
- Cannot store all elements (unbounded stream)
- Must maintain exactly top-K elements
- Sub-1ms query latency for current top-K
- Memory budget: O(K) or O(K log K)
- Temporal locality: similar values often cluster together

SUCCESS CRITERIA:
- Correct top-K maintained
- Sub-1ms query response
- Handle 100K insertions/sec
- Memory stays bounded

For each solution:
1. Core algorithm approach
2. Key innovation (data structure, optimization, insight)
3. Trade-offs (accuracy vs speed vs memory)
4. Implementation difficulty
5. Why creative/non-obvious

Consider: Skip lists, probabilistic structures, approximate algorithms, hybrid approaches, temporal caching, adaptive thresholds.
```

**Expected Creative Solutions:**

- Adaptive threshold with reservoir sampling
- Skip list with lazy eviction
- Approximate top-K with Count-Min Sketch
- Hierarchical buckets with temporal pruning
- Hybrid deterministic/probabilistic structure

### Example 3: Creative Database Architecture

**Problem:**
Time-series database for IoT sensors:

- 100M sensors reporting every 10 seconds
- Need last 30 days accessible, rest archived
- 99th percentile query: last 24hrs for specific sensor
- Write-heavy (1B writes/sec), read-light (10K reads/sec)

**Prompt:**

```text
Generate 5 creative database architectures for this IoT time-series problem:

PROBLEM:
Store and query time-series data from 100M IoT sensors. Each sensor reports every 10 seconds. Need to support fast queries for recent data (last 24hrs) while archiving older data (30+ days) to cheaper storage.

CONSTRAINTS:
- 1B writes/second during peak
- 100M unique sensor IDs
- Queries: 99% are last 24hrs, single sensor
- Must retain 30 days hot, archive rest
- Sub-100ms P99 query latency
- Cost-effective storage scaling

SUCCESS CRITERIA:
- Handle 1B writes/sec sustained
- Sub-100ms queries for recent data
- Automatic archival after 30 days
- Linear cost scaling with data volume
- Support sensor-specific and aggregate queries

For each solution:
1. Core architectural approach (storage engine, partitioning, indexing)
2. Key innovation (non-obvious design choice)
3. Trade-offs (write throughput vs query speed vs cost vs complexity)
4. Implementation difficulty
5. Why creative/non-obvious

Consider: Time-bucketed partitioning, LSM trees, columnar storage, tiered storage, compression strategies, distributed architectures, creative indexing.
```

**Expected Creative Solutions:**

- Time-bucketed LSM with sensor-sharded writes
- Hierarchical time ranges with different storage tiers
- Write-optimized columnar store with late materialization
- Delta-encoded compression with temporal indexing
- Distributed ring with consistent hashing by sensor+time

### Example 4: Innovative API Rate Limiting

**Problem:**
Rate limit API without traditional token bucket:

- Per-user limits, but users have burst patterns
- Want to reward consistent users, penalize abusers
- Global rate limit plus per-user limits
- Distributed across multiple servers

**Prompt:**

```text
Generate 5-10 creative rate limiting algorithms beyond traditional token bucket:

PROBLEM:
API rate limiting that rewards good behavior and adapts to usage patterns. Traditional token bucket is too rigid - good users hit limits during legitimate bursts, abusers game the system.

CONSTRAINTS:
- Distributed system (10+ API servers)
- Per-user limits with global ceiling
- Need to detect burst vs sustained abuse
- Sub-1ms rate limit check
- Minimal cross-server coordination

SUCCESS CRITERIA:
- Legitimate bursts allowed for good users
- Sustained abuse blocked quickly
- Fair resource allocation
- Minimal false positives (blocking good users)
- Distributed consistency

For each solution:
1. Core rate limiting approach
2. Key innovation (how it's smarter than token bucket)
3. Trade-offs (fairness vs complexity vs latency)
4. Implementation difficulty
5. Why creative/non-obvious

Consider: Adaptive algorithms, reputation systems, predictive allowances, sliding windows with decay, multi-tier limits, behavioral analysis, probabilistic fairness.
```

**Expected Creative Solutions:**

- Reputation-based adaptive limits
- Sliding log with exponential decay
- Predictive allowance based on historical patterns
- Leaky bucket with burst credit system
- Distributed rate limiter with gossip protocol

## Integration with be-creative Skill

This workflow is part of the be-creative skill ecosystem but serves a specialized purpose:

**When invoking from be-creative skill:**

```markdown
For technical creativity challenges, use the technical creativity workflow:

1. Load workflow: `read Workflows/TechnicalCreativityGemini3.md`
2. Follow the workflow structure (Problem → Constraints → Generation → Evaluation)
3. Generate the candidate pool using the problem, constraints and success criteria
4. Present [output count] distinct approaches with their trade-offs
```

**Complementary Usage:**

- **be-creative skill** handles creative vision, problem framing, narrative
- **technical creativity** handles algorithmic solutions, architecture, implementation
- Can be used in sequence: creative framing → technical solutions

**Example Combined Usage:**

```
User: "I need a creative approach to user authentication"

Step 1 (be-creative): Generate creative high-level concepts
→ "Passwordless magic links", "Biometric trust scores", "Social proof authentication"

Step 2 (technical creativity): Design technical implementation
→ Use this workflow to generate 5 creative technical architectures for selected concept
```

## Output Format

Use one solution section per selected alternative. Recommend one of those presented.

```markdown
## Creative Technical Solutions for: [Problem Name]

### Solution 1: [Descriptive Name]

**Core Approach:**
[Clear technical description of algorithm/architecture]

**Key Innovation:**
[What makes this creative/non-obvious - the insight or cross-domain connection]

**Trade-offs:**

- Performance: [assessment]
- Complexity: [assessment]
- Cost: [assessment]
- Maintainability: [assessment]

**Implementation Difficulty:** [1-10 with explanation]

**Why Creative:**
[Explain the non-obvious thinking, cross-domain pattern, or novel combination]

---

[Repeat the solution section for each remaining selection.]

---

## Recommendation

**Selected Approach:** [Name]

**Justification:** [Why this solution best balances constraints and goals]

**Next Steps:**

1. [Action item 1]
2. [Action item 2]
3. [Action item 3]
```

## Best Practices

### 1. Problem Clarity

**Do:**

- Provide specific constraints (numbers, limits, requirements)
- Include context (scale, environment, existing systems)
- Define success criteria measurably

**Don't:**

- Be vague ("make it faster")
- Omit critical constraints
- Forget to mention existing solutions

### 2. Constraint Specification

**Hard Constraints:**

- Must satisfy these or solution is invalid
- Performance requirements (latency, throughput)
- Resource limits (memory, CPU, storage)
- Compatibility requirements

**Soft Constraints:**

- Preferences, not requirements
- Nice-to-have optimizations
- Team/organizational preferences

### 3. Encouraging Creativity

**Effective prompts:**

- "Generate radically different approaches"
- "Question conventional assumptions about X"
- "Apply patterns from other domains"
- "What would a breakthrough solution look like?"
- "Consider counter-intuitive optimizations"

**Less effective:**

- "Give me the best solution" (leads to conventional thinking)
- "Standard approaches to X" (limits creativity)

### 4. Evaluation

**Multi-dimensional scoring:**

- Don't optimize single metric (e.g., just performance)
- Consider: performance, complexity, cost, maintainability, innovation
- Weight dimensions based on project priorities

**Trade-off awareness:**

- Every solution has trade-offs
- Make trade-offs explicit
- Choose based on context and priorities

## Advanced Techniques

### Multi-Stage Creativity

For complex problems, use iterative refinement. Fill in the count for each stage separately. Use five by default and the resolved candidate count at the stage producing the requested alternatives.

```text
# Stage 1: Generate high-level architectural approaches
Generate [architecture count] high-level architectural approaches for [problem]...

# Stage 2: For selected approach, generate detailed component designs
For this architecture: [selected approach]
Generate [implementation count] creative implementations for the [specific component]...

# Stage 3: For critical component, generate algorithmic variations
For this component: [selected component]
Generate [variation count] algorithmic variations optimizing for [specific goal]...
```

### Cross-Domain Pattern Mining

Explicitly prompt for patterns from other fields:

```text
Generate [candidate count] distinct solutions for [technical problem] by applying patterns from:
- Biological systems (evolution, immune systems, neural networks)
- Economics (markets, auctions, game theory)
- Physics (thermodynamics, quantum mechanics, relativity)
- Social systems (cooperation, reputation, governance)
- Mathematics (graph theory, topology, category theory)

For each domain-inspired solution, explain the source pattern and technical mapping.
```

### Constraint Relaxation

Explore solutions if constraints were different:

```text
Generate [candidate count] distinct solutions for [problem] under different constraint scenarios:

1. Unlimited memory (relax memory constraint)
2. Relaxed latency (100ms instead of 10ms)
3. Approximate results acceptable (99% accuracy instead of 100%)
4. Distributed system (multiple servers available)
5. Quantum computing available (future-forward thinking)

This helps identify which constraints are driving complexity and potential future optimizations.
```

## Quick Reference

**Basic Prompt Template:**

```text
Generate [candidate count] distinct creative technical solutions for:

PROBLEM: [technical challenge]
CONSTRAINTS: [requirements]
SUCCESS CRITERIA: [metrics]

For each solution provide:
1. Core technical approach
2. Key innovation
3. Trade-offs
4. Implementation difficulty
5. Why creative/non-obvious
```

**When to use this workflow:**

- ✅ Algorithm design
- ✅ System architecture
- ✅ Performance optimization
- ✅ Data structure selection
- ✅ Protocol design
- ✅ Engineering trade-off analysis

**When to use main be-creative:**

- ✅ Creative writing
- ✅ Marketing/content ideas
- ✅ Narrative approaches
- ✅ Product naming
- ✅ Artistic creativity

---

**Last Updated:** 2025-11-18
