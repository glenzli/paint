import { appendClips, cloneLayer, clipRecipient, findLayer, isAdjustment, listLayers, MAX_LAYERS } from './layers';
import { type Layer, type PaintDocument } from './document';
import { type Rect } from './geometry';
import { type Mask } from './mask';

export const MAX_PLANS = 16;
export const MAX_PLAN_LAYERS = 32;
export const REPAIR_SAMPLE_EDGE = 512;
export const REPAIR_SAMPLE_TYPE = 'application/x-paint-repair-sample';

export interface RepairSource {
  work: Rect;
  sample: Blob;
}

export interface SavedPlan {
  id: string;
  frame: Rect;
  name: string;
  layers: Layer[];
  selected: string[];
  adopted: { candidateId: string; layerId: string }[];
  activeLayerId?: string;
  turnId?: string;
  selection?: Mask;
  clipTargetId?: string;
  repairSource?: RepairSource;
  styleSource?: string;
}

export function sameFrame(a: Rect, b: Rect) {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

export function styleSourceStale(doc: PaintDocument, plan: SavedPlan) {
  return Boolean(plan.styleSource && plan.styleSource !== doc.artworkRevision);
}

export function checkPlans(layers: Layer[], plans: readonly SavedPlan[]) {
  if (plans.length > MAX_PLANS) throw new Error(`每个项目最多保存 ${MAX_PLANS} 套方案，请先删除一套。`);
  const ids = new Set(listLayers(layers).map(layer => layer.id));
  const planIds = new Set<string>();
  const adoptedIds = new Set<string>();
  let count = 0;
  for (const plan of plans) {
    if (planIds.has(plan.id)) throw new Error('方案标识重复。');
    planIds.add(plan.id);
    const candidates = new Set(plan.layers.map(layer => layer.id));
    const adopted = new Set<string>();
    if (!plan.layers.length || plan.layers.length > MAX_PLAN_LAYERS
      || (plan.activeLayerId && !candidates.has(plan.activeLayerId))
      || new Set(plan.selected).size !== plan.selected.length || plan.selected.some(id => !candidates.has(id))
      || (plan.clipTargetId && !plan.layers.every(isAdjustment))
      || (plan.styleSource && (plan.repairSource || plan.layers.length !== 1 || plan.layers[0]?.kind !== 'raster'))) {
      throw new Error('方案图层清单无效。');
    }
    for (const { candidateId, layerId } of plan.adopted) {
      if (!candidates.has(candidateId) || adopted.has(candidateId) || adoptedIds.has(layerId)) throw new Error('方案采纳记录无效。');
      adopted.add(candidateId);
      adoptedIds.add(layerId);
    }
    for (const layer of listLayers(plan.layers)) {
      if (ids.has(layer.id)) throw new Error('图层标识重复。');
      ids.add(layer.id);
      if (++count > MAX_LAYERS) throw new Error('方案图层数量超过上限，请先删除一套方案。');
    }
  }
  if (plans.some(plan => listLayers(plan.layers).some(layer => adoptedIds.has(layer.id)))) throw new Error('方案采纳记录无效。');
}

export function appliedPlanLayers(layers: Layer[], plan?: SavedPlan) {
  return new Map(plan?.adopted.filter(record => findLayer(layers, record.layerId)).map(record => [record.candidateId, record.layerId]));
}

export function acceptedPlanSummary(doc: PaintDocument) {
  const lines = (doc.plans ?? []).flatMap(plan => {
    const applied = appliedPlanLayers(doc.layers, plan);
    return applied.size ? [plan.name + ' · ' + plan.layers.filter(layer => applied.has(layer.id)).map(layer => layer.name).join('、')] : [];
  });
  return lines.length ? ('当前画布已采纳 ' + lines.join('；')).slice(0, 900) : null;
}

export function selectedPlanLayers(doc: PaintDocument, plan: SavedPlan) {
  const applied = appliedPlanLayers(doc.layers, plan);
  return plan.layers.filter(layer => plan.selected.includes(layer.id) && !applied.has(layer.id));
}

export function previewPlan(doc: PaintDocument, plan?: SavedPlan): PaintDocument {
  if (!plan || !sameFrame(plan.frame, doc.frame)) return doc;
  const layers = selectedPlanLayers(doc, plan);
  if (!layers.length) return doc;
  if (!plan.clipTargetId) return { ...doc, layers: [...doc.layers, ...layers] };
  const target = clipRecipient(doc.layers, plan.clipTargetId);
  return target ? { ...doc, layers: appendClips(doc.layers, target.id, layers.filter(isAdjustment)) } : doc;
}

export function adoptPlanLayers(doc: PaintDocument, plan: SavedPlan) {
  if (!sameFrame(plan.frame, doc.frame)) throw new Error('画布范围已改变，请先恢复方案的原始画布范围。');
  const selected = selectedPlanLayers(doc, plan);
  if (!selected.length) return null;
  if (styleSourceStale(doc, plan)) throw new Error('画布已有新编辑。请重新生成画风候选，以保留后续笔画。');
  const target = plan.clipTargetId ? clipRecipient(doc.layers, plan.clipTargetId) : null;
  if (plan.clipTargetId && !target) throw new Error('剪贴目标不可用。请取消剪贴或恢复目标图层。');
  const layers = selected.map(cloneLayer);
  const records = selected.map((candidate, index) => ({ candidateId: candidate.id, layerId: layers[index].id }));
  const adopted = [...plan.adopted.filter(record => !selected.some(layer => layer.id === record.candidateId)), ...records];
  const plans = doc.plans?.map(item => item.id === plan.id ? { ...item, adopted } : item);
  const next = { ...doc, plans, layers: target ? appendClips(doc.layers, target.id, layers.filter(isAdjustment)) : [...doc.layers, ...layers] };
  const primary = records.find(record => record.candidateId === plan.activeLayerId)?.layerId;
  return { doc: next, layers, target, primary };
}
