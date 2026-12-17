import type { Artifact, RunState } from '../types.ts';
import type { MemoryEntryInput } from '../storage/MemoryStore.ts';

const MAX_SUMMARY = 240;
const MAX_DETAIL = 260;

function clip(text: string, max: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();

  return clean.length > max ? `${ clean.slice(0, max - 1) }…` : clean;
}

function asStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];

  return value.flatMap((item) => {
    if (typeof item === 'string') return item.trim() ? [item.trim()] : [];
    if (item && typeof item === 'object') {
      const o = item as Record<string, unknown>;
      const text = [o.summary, o.decision, o.message, o.reason].find((v) => typeof v === 'string' && v.trim()) as string | undefined;

      return text ? [text.trim()] : [];
    }

    return [];
  });
}

/**
 * Distills a finished run into short, reusable memory entries:
 * - user instructions (`inputs.notes`) and rerun prompts (`reruns[].prompt`)
 * - LLM decisions / conventions / open questions recorded in step artifacts
 * - pitfalls from failed iterations or failed steps
 * - a concise summary of the run's outcome (changed files, pull request, step summaries)
 */
export class MemoryExtractor {
  static extract(state: RunState, readArtifact: (rel: string) => Artifact | null): MemoryEntryInput[] {
    if (state.status === 'cancelled') return [];
    const entries: MemoryEntryInput[] = [];
    const base = { sourceRun: state.id, ...(state.inputs.issue ? { issue: state.inputs.issue } : {}) };

    // 1. User instructions & rerun prompts
    const initialNotes = (state.reruns?.length ? state.reruns[0].previousPrompt : state.inputs.notes)?.trim();

    if (initialNotes) {
      entries.push({ ...base, id: `run:${ state.id }:notes`, category: 'user-decision', summary: clip(`User prompt: ${ initialNotes }`, MAX_SUMMARY) });
    }
    const seenPrompts = new Set<string>(initialNotes ? [initialNotes] : []);

    for (const r of state.reruns || []) {
      const prompt = r.prompt?.trim();

      if (!prompt || seenPrompts.has(prompt)) continue;
      seenPrompts.add(prompt);
      entries.push({
        ...base,
        id:       `run:${ state.id }:rerun:${ r.pass }`,
        category: 'user-decision',
        summary:  clip(`User rerun from "${ r.from }": ${ prompt }`, MAX_SUMMARY)
      });
    }

    const doneSteps = Object.values(state.steps).filter((st) => st.status === 'done');

    // 2. Structured decisions/conventions from completed step artifacts
    for (const st of doneSteps) {
      const artifact = st.artifact ? readArtifact(st.artifact) : null;

      if (!artifact) continue;
      const items = [
        ...asStrings(artifact.decisions),
        ...asStrings(artifact.conventions),
        ...asStrings(artifact.lessons)
      ].slice(0, 3);

      items.forEach((text, i) => {
        entries.push({
          ...base,
          id:       `run:${ state.id }:decision:${ st.id }:${ i }`,
          category: 'decision',
          summary:  clip(`${ st.title }: ${ text }`, MAX_SUMMARY)
        });
      });
    }

    // 3. Pitfalls from failed iterations (later fixed) or failed steps
    for (const st of Object.values(state.steps)) {
      const failedAttempts = st.history.filter((h) => h.result === 'fail');

      if (failedAttempts.length) {
        const lastFail = failedAttempts.at(-1)!;
        const failArtifact = lastFail.artifact ? readArtifact(lastFail.artifact) : null;
        const reasons = asStrings(failArtifact?.failures).slice(0, 2);
        const text = reasons.length ? reasons.join('; ') : (lastFail.summary || 'failed before passing');

        entries.push({
          ...base,
          id:       `run:${ state.id }:pitfall:${ st.id }`,
          category: 'pitfall',
          summary:  clip(`${ st.title } failure to avoid: ${ text }`, MAX_SUMMARY)
        });
      } else if (st.status === 'failed' && st.error) {
        entries.push({
          ...base,
          id:       `run:${ state.id }:pitfall:${ st.id }`,
          category: 'pitfall',
          summary:  clip(`${ st.title } failed: ${ st.error }`, MAX_SUMMARY)
        });
      }
    }

    // 4. Concise run outcome
    if (doneSteps.length) {
      const files: string[] = [];
      let pr: string | undefined;
      const highlights: string[] = [];

      for (const st of doneSteps) {
        const artifact = st.artifact ? readArtifact(st.artifact) : null;

        if (artifact) {
          for (const f of asStrings(artifact.changedFiles)) if (!files.includes(f)) files.push(f);
          if (!pr && typeof artifact.pullRequest === 'string' && artifact.pullRequest) pr = artifact.pullRequest;
          if (!pr && artifact.pullRequest && typeof artifact.pullRequest === 'object') {
            const url = (artifact.pullRequest as Record<string, unknown>).url;

            if (typeof url === 'string' && url) pr = url;
          }
        }
        if (st.summary) highlights.push(`${ st.title }: ${ st.summary }`);
      }

      const detailParts: string[] = [];

      if (files.length) detailParts.push(`files: ${ files.slice(0, 6).join(', ') }${ files.length > 6 ? ` (+${ files.length - 6 })` : '' }`);
      if (pr) detailParts.push(`PR: ${ pr }`);

      entries.push({
        ...base,
        id:       `run:${ state.id }:outcome`,
        category: 'outcome',
        summary:  clip(`Run ${ state.status } (${ state.pipeline }): ${ highlights.slice(-3).join(' | ') }`, MAX_SUMMARY),
        ...(detailParts.length ? { detail: clip(detailParts.join('; '), MAX_DETAIL) } : {})
      });
    }

    return entries;
  }
}
