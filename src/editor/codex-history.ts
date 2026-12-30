import { type CodexTurn } from './codex';
import { type PaintDocument } from './document';
import { appliedPlanLayers } from './plans';

interface ProjectHistory { projectId: string; turns: CodexTurn[] }

const storageKey = 'paint-codex-history-v1';
const maxProjects = 24;
const maxTurns = 80;
const maxProjectLength = 128_000;
const maxArchiveLength = 640_000;

function readArchive(): ProjectHistory[] {
  const saved = JSON.parse(localStorage.getItem(storageKey) ?? '[]');
  return Array.isArray(saved) ? saved.filter(project => typeof project?.projectId === 'string' && Array.isArray(project.turns)) : [];
}

export function restoreCodexHistory(doc: PaintDocument): CodexTurn[] {
  try {
    const turns = readArchive().find(project => project.projectId === doc.projectId)?.turns ?? [];
    return turns.slice(-maxTurns).filter(turn =>
      typeof turn?.id === 'string' && typeof turn.user === 'string' && typeof turn.scope === 'string'
    ).map(turn => {
      const plan = doc.plans?.find(item => item.turnId === turn.id);
      const applied = appliedPlanLayers(doc.layers, plan);
      let review = typeof turn.review === 'string' ? turn.review : undefined;
      if (plan) review = applied.size ? '已采纳 ' + plan.layers.filter(layer => applied.has(layer.id)).map(layer => layer.name).join('、') : '提案待选';
      else if (review === '提案待选') review = '上次会话的预览已结束';
      return {
        id: turn.id, user: turn.user, scope: turn.scope,
        reply: typeof turn.reply === 'string' ? turn.reply : undefined,
        error: typeof turn.error === 'string' ? turn.error : turn.reply ? undefined : '上次回复未完成。',
        review,
        acceptedLayers: plan ? [...applied.values()] : Array.isArray(turn.acceptedLayers) ? turn.acceptedLayers.filter(id => typeof id === 'string') : undefined,
      };
    });
  } catch {
    return [];
  }
}

export function persistCodexHistory(projectId: string, turns: CodexTurn[]) {
  try {
    let archive: ProjectHistory[];
    try { archive = readArchive(); }
    catch { archive = []; }
    if (turns.length === 0 && !archive.some(project => project.projectId === projectId)) return true;
    archive = archive.filter(project => project.projectId !== projectId);
    if (turns.length) {
      const bounded = turns.slice(-maxTurns).map(turn => ({
        ...turn, user: turn.user.slice(0, 5000), reply: turn.reply?.slice(0, 6000),
        error: turn.error?.slice(0, 1000), review: turn.review?.slice(0, 1000),
      }));
      while (JSON.stringify(bounded).length > maxProjectLength) bounded.shift();
      archive.unshift({ projectId, turns: bounded });
    }
    archive = archive.slice(0, maxProjects);
    while (JSON.stringify(archive).length > maxArchiveLength) archive.pop();
    localStorage.setItem(storageKey, JSON.stringify(archive));
    return true;
  } catch {
    return false;
  }
}
