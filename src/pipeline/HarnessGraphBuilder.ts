import {
  Annotation, END, START, StateGraph, type BaseCheckpointSaver, type LangGraphRunnableConfig
} from '@langchain/langgraph';
import { AgentFailure, CancelledError, StepTimeout } from '../errors.ts';
import { directDependencies, downstream } from './dag.ts';
import type {
  Artifact, Feedback, HarnessConfig, Limits, RunInputs, StepConfig
} from '../types.ts';

export const LOOP_GATE = 'loop-gate';

export type Verdict = 'pass' | 'retry' | 'exhausted' | null;

/** Shared LangGraph state. Parallel nodes write disjoint keys of `outputs`/`statuses`, merged by reducers. */
export const HarnessState = Annotation.Root({
  inputs:    Annotation<RunInputs>(),
  outputs:   Annotation<Record<string, Artifact>>({
    reducer: (a, b) => ({
      ...a,
      ...b
    }),
    default: () => ({})
  }),
  statuses:  Annotation<Record<string, 'done' | 'skipped'>>({
    reducer: (a, b) => ({
      ...a,
      ...b
    }),
    default: () => ({})
  }),
  iteration: Annotation<number>({
    reducer: (_, b) => b,
    default: () => 1
  }),
  feedback:  Annotation<Feedback | null>({
    reducer: (_, b) => b,
    default: () => null
  }),
  verdict:   Annotation<Verdict>({
    reducer: (_, b) => b,
    default: () => null
  }),
  // A rerun pass keeps the results of these steps: their nodes pass through without running the agent.
  reuse:     Annotation<string[]>({
    reducer: (_, b) => b,
    default: () => []
  })
});

export type HarnessGraphState = typeof HarnessState.State;

/** Side effects the graph delegates to (the Orchestrator implements them). */
export interface GraphHooks {
  /** Runs ONE attempt of a step; throws on failure (LangGraph's retryPolicy decides whether to retry). */
  executeStep(step: StepConfig, state: HarnessGraphState, signal: AbortSignal): Promise<Artifact>;
  /** Called when an optional step exhausted its retries; returns the artifact to store instead. */
  skipStep(step: StepConfig, error: Error): Artifact;
  /** Called by the loop gate when another iteration starts. */
  startIteration(iteration: number, feedback: Feedback, resetSteps: string[]): void;
  /** Called by the loop gate when the loop ends ('pass' or 'exhausted'). */
  onVerdict?(verdict: 'pass' | 'exhausted'): void;
}

/** Hooks, or a resolver picking hooks per invocation (LangGraph Studio: one session per thread). */
export type HooksSource = GraphHooks | ((cfg: LangGraphRunnableConfig) => GraphHooks);

type HarnessStateGraph = StateGraph<typeof HarnessState.spec, HarnessGraphState, Partial<HarnessGraphState>, string>;

/**
 * Builds the LangGraph StateGraph for a harness pipeline:
 *
 *   START → roots → … (parallel fan-out, fan-in joins) … → loop.from → loop-gate ─pass→ after-loop steps → END
 *                                         ▲                                │  └─exhausted→ END
 *                                         └──────────── retry ─────────────┘
 *
 * Steps that depend on loop.from run once, after the loop passed (fanned out in parallel from the gate).
 */
export class HarnessGraphBuilder {
  readonly config: HarnessConfig;
  readonly limits: Limits;

  constructor(config: HarnessConfig, limits: Limits) {
    this.config = config;
    this.limits = limits;
  }

  /** Steps whose only direct dependency is loop.from: they run once the loop passed. */
  static afterLoop(config: HarnessConfig): string[] {
    const { steps, loop } = config;

    return loop ? steps.filter((s) => directDependencies(steps, s).includes(loop.from)).map((s) => s.id) : [];
  }

  /**
   * Steps outside the loop that steps inside it wait for, besides the loop target (e.g. a test environment prepared in
   * parallel with it). A join fires only when all its sources fired again, so on a retry the loop gate fires these
   * too – reusing their result, without running their agent again.
   */
  static loopInputs(config: HarnessConfig): string[] {
    const { steps, loop } = config;

    if (!loop) {
      return [];
    }
    const inLoop = downstream(steps, loop.to);
    const afterLoop = HarnessGraphBuilder.afterLoop(config);
    const inputs = steps
      .filter((s) => inLoop.has(s.id) && s.id !== loop.to && !afterLoop.includes(s.id))
      .flatMap((s) => directDependencies(steps, s).filter((d) => !inLoop.has(d)));

    return [...new Set(inputs)];
  }

  /** Upper bound of node executions, used as LangGraph's recursionLimit safety net. */
  get recursionLimit(): number {
    const { config, limits } = this;
    const loopSize = config.loop ? downstream(config.steps, config.loop.to).size + 1 + HarnessGraphBuilder.loopInputs(config).length : 0;

    return config.steps.length + 1 + loopSize * limits.maxIterations + 5;
  }

  compile(hooks: HooksSource, checkpointer?: BaseCheckpointSaver) {
    return this.build(hooks).compile({
      checkpointer,
      name: `rancher-harness:${ this.config.name }`
    });
  }

  build(hooks: HooksSource): HarnessStateGraph {
    const resolve = typeof hooks === 'function' ? hooks : () => hooks;
    const graph = new StateGraph(HarnessState) as unknown as HarnessStateGraph;

    for (const step of this.config.steps) {
      this.#addStep(graph, step, resolve);
    }
    this.#addEdges(graph, resolve);

    return graph;
  }

  #addStep(graph: HarnessStateGraph, step: StepConfig, resolve: (cfg: LangGraphRunnableConfig) => GraphHooks): void {
    const maxAttempts = this.limits.retries + 1;
    const options = {
      retryPolicy: {
        maxAttempts,
        initialInterval: 1000,
        jitter:          false,
        retryOn:         (e: unknown) => !(e instanceof CancelledError) && !(e instanceof AgentFailure && !e.retryable)
      },
      // No LangGraph `timeout`: the Orchestrator enforces stepTimeoutSec, on a clock that stops while a step waits for an answer.
      metadata:    {
        agent:    step.agent,
        optional: !!step.optional
      }
    };

    graph.addNode(step.id, async(state: HarnessGraphState, runtime: LangGraphRunnableConfig) => {
      if (state.reuse.includes(step.id)) {
        return {};
      }
      const hooks = resolve(runtime);

      try {
        const artifact = await hooks.executeStep(step, state, runtime.signal as AbortSignal);
        const status = artifact.status === 'skipped' ? 'skipped' : 'done';

        return {
          outputs:  { [step.id]: artifact },
          statuses: { [step.id]: status }
        };
      } catch (err) {
        // Optional steps are skipped *inside* their own node on the last attempt. LangGraph's errorHandler
        // runs as a separate node, which never satisfies fan-in joins such as [design, components] → implement.
        const lastAttempt = (runtime.executionInfo?.nodeAttempt ?? maxAttempts) >= maxAttempts;

        if (!step.optional || !lastAttempt || err instanceof CancelledError || err instanceof AgentFailure || err instanceof StepTimeout || runtime.signal?.aborted) {
          throw err;
        }

        return {
          outputs:  { [step.id]: hooks.skipStep(step, err as Error) },
          statuses: { [step.id]: 'skipped' as const }
        };
      }
    }, options as never);
  }

  #addEdges(graph: HarnessStateGraph, resolve: (cfg: LangGraphRunnableConfig) => GraphHooks): void {
    const { steps, loop } = this.config;
    const afterLoop = HarnessGraphBuilder.afterLoop(this.config);
    const loopInputs = HarnessGraphBuilder.loopInputs(this.config);

    for (const step of steps) {
      const deps = directDependencies(steps, step);

      if (afterLoop.includes(step.id)) {
        continue;
      }
      if (!deps.length) {
        graph.addEdge(START, step.id);
      } else {
        graph.addEdge(deps.length === 1 ? deps[0] : deps, step.id);
      }
    }

    const leaves = steps.filter((s) => !steps.some((o) => (o.dependsOn || []).includes(s.id)));

    if (!loop) {
      for (const leaf of leaves) {
        graph.addEdge(leaf.id, END);
      }

      return;
    }

    graph.addNode(LOOP_GATE, (state: HarnessGraphState, runtime: LangGraphRunnableConfig) => {
      const out = state.outputs[loop.from];
      const hooks = resolve(runtime);
      const end = (verdict: 'pass' | 'exhausted') => {
        hooks.onVerdict?.(verdict);

        return { verdict };
      };

      // A loop source that is off or skipped its work found nothing to fix: another iteration would change nothing.
      // An optional one that crashed checked nothing either, but nobody decided so: it does not pass.
      if (out?.[loop.until.field] === loop.until.equals || (out?.status === 'skipped' && !out.crashed)) {
        return end('pass');
      }
      if (state.iteration >= this.limits.maxIterations) {
        return end('exhausted');
      }

      const items = out?.[loop.feedbackField];
      const feedback: Feedback = {
        fromStep:  loop.from,
        iteration: state.iteration,
        summary:   out?.summary,
        items:     Array.isArray(items) ? items : []
      };
      const iteration = state.iteration + 1;
      const loopSteps = downstream(steps, loop.to);

      hooks.startIteration(iteration, feedback, [...loopSteps]);

      // A rerun that started after loop.to (e.g. from loop.from) kept its result; the next iteration must run it again.
      return {
        verdict: 'retry' as const,
        iteration,
        feedback,
        reuse:   [...state.reuse.filter((id) => !loopSteps.has(id)), ...loopInputs]
      };
    });
    graph.addEdge(loop.from, LOOP_GATE);
    graph.addConditionalEdges(LOOP_GATE, (state: HarnessGraphState) => {
      if (state.verdict === 'retry') {
        return loopInputs.length ? [loop.to, ...loopInputs] : loop.to;
      }

      return state.verdict === 'pass' && afterLoop.length ? afterLoop : END;
    }, [loop.to, ...loopInputs, ...afterLoop, END]);
    for (const leaf of leaves) {
      if (leaf.id !== loop.from) {
        graph.addEdge(leaf.id, END);
      }
    }
  }
}
