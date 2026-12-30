import { useEffect, useRef, useState } from 'react';
import { newId } from '../editor/document';
import { emptyStyleDraft, importStyleReference, MAX_STYLE_PROFILES, MAX_STYLE_REFERENCES, MAX_STYLE_TRIALS, readStyleLibrary,
  removeStyleProfile, saveStyleProfile, styleReferenceImage, writeStyleDraft, writeStyleTrial,
  type CompletedStyleTrial, type StyleDraft, type StyleProfile, type StyleTrial } from '../editor/style-library';
import { prepareStyleTrial } from '../editor/style-transfer';
import { type useCodex } from './useCodex';

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export function useStyleStudio(enabled: boolean, codex: ReturnType<typeof useCodex>) {
  const [status, setStatus] = useState<'idle' | 'loading' | 'ready' | 'failed'>('idle');
  const [draft, setDraft] = useState<StyleDraft>(emptyStyleDraft);
  const [profiles, setProfiles] = useState<StyleProfile[]>([]);
  const [trials, setTrials] = useState<StyleTrial[]>([]);
  const [activeId, setActiveId] = useState('');
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const locked = useRef(false);

  useEffect(() => {
    if (!enabled || status !== 'idle') return;
    setStatus('loading');
    void readStyleLibrary().then(library => {
      setDraft(library.draft);
      setProfiles(library.profiles);
      setTrials(library.trials);
      setError('');
      setStatus('ready');
    }, failure => {
      setError(message(failure));
      setStatus('failed');
    });
  }, [enabled, status]);

  useEffect(() => {
    if (status !== 'ready') return;
    const pending = window.setTimeout(() => { void writeStyleDraft(draft).catch(failure => setError(message(failure))); }, 250);
    return () => window.clearTimeout(pending);
  }, [draft, status]);

  async function perform<T>(operation: () => Promise<T>) {
    if (locked.current || status !== 'ready') return;
    locked.current = true;
    setWorking(true);
    setError('');
    try { return await operation(); }
    catch (failure) { setError(message(failure)); }
    finally { locked.current = false; setWorking(false); }
  }

  function addReferences(files: readonly File[]) {
    return perform(async () => {
      if (files.length + draft.references.length > MAX_STYLE_REFERENCES) throw new Error(`最多添加 ${MAX_STYLE_REFERENCES} 张画风参考图。`);
      const imported = await Promise.all(files.map(importStyleReference));
      const next = { ...draft, references: [...draft.references, ...imported] };
      await writeStyleDraft(next);
      setDraft(next);
    });
  }

  function trial(candidate = draft) {
    return perform(async () => {
      if (!candidate.references.length && !candidate.direction.trim()) throw new Error('请先添加参考图或写下想要的画风。');
      const record = { id: newId(), at: Date.now(), draft: candidate, model: codex.model };
      const pending: StyleTrial = { ...record, state: 'running' };
      await writeStyleDraft(candidate);
      await writeStyleTrial(pending, trials.slice(MAX_STYLE_TRIALS - 1).map(item => item.id));
      setDraft(candidate);
      setTrials(previous => [pending, ...previous.slice(0, MAX_STYLE_TRIALS - 1)]);
      setActiveId(record.id);
      let finished: StyleTrial;
      try {
        finished = await codex.drawStyle(() => prepareStyleTrial(candidate), async (generated, _, check) => {
          const sample = await styleReferenceImage(generated.image);
          check();
          const recipe = generated.recipe.trim() || [candidate.direction, candidate.feedback].filter(Boolean).join('\n').trim()
            || '根据附带的画风参考和所选样张，保留其媒材、笔触、边缘、配色、光线和纸面质感。';
          return { ...record, state: 'complete', sample, recipe } as const;
        });
      } catch (failure) {
        finished = { ...record, state: failure instanceof DOMException && failure.name === 'AbortError' ? 'cancelled' : 'failed',
          error: message(failure) };
      } finally {
        setActiveId('');
      }
      setTrials(previous => previous.map(item => item.id === finished.id ? finished : item));
      await writeStyleTrial(finished);
      return finished;
    });
  }

  function useTrial(trial: CompletedStyleTrial) {
    setDraft({ ...trial.draft, direction: trial.recipe, feedback: '' });
  }

  function save(trial: CompletedStyleTrial, name: string) {
    return perform(async () => {
      const title = name.trim();
      if (!title) throw new Error('请填写画风名称。');
      if (profiles.some(profile => profile.name === title)) throw new Error('已有同名画风，请用新名称另存。');
      if (profiles.length >= MAX_STYLE_PROFILES) throw new Error(`画风库已满，请先移除一个自定义画风。`);
      const profile: StyleProfile = { id: newId(), name: title, direction: trial.recipe,
        references: trial.draft.references, sample: trial.sample };
      await saveStyleProfile(profile);
      setProfiles(previous => [...previous, profile]);
      return profile;
    });
  }

  function remove(id: string) {
    return perform(async () => {
      await removeStyleProfile(id);
      setProfiles(previous => previous.filter(profile => profile.id !== id));
    });
  }

  return { status, retry: () => setStatus('idle'), draft, setDraft, addReferences, profiles, trials, activeId, working, error,
    trial, useTrial, save, remove };
}
