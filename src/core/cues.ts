import type { AvatarCatalog, CognitivePhase, Cue } from './types.ts';

const PREFIXES = ['[[eidolon:', '[[peko:'];
const MAX_BUFFER = 8192;

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

export function validateCue(input: Cue, catalog?: AvatarCatalog | null): Cue {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('角色指令必须为对象');
  }
  const cat: AvatarCatalog = catalog ?? {
    name: '',
    expressions: [],
    layers: [],
    motions: [],
    parameters: [],
  };
  const cue: Cue = {
    hold: clamp(Number.isFinite(input.hold) ? Number(input.hold) : 2500, 100, 60000),
    clear: input.clear === true ? true : undefined,
  };
  if (input.mix && typeof input.mix === 'object') {
    const mix: Record<string, number> = {};
    for (const [k, v] of Object.entries(input.mix)) {
      if (cat.expressions.includes(k) && typeof v === 'number' && Number.isFinite(v)) {
        mix[k] = clamp(v, 0, 1);
      }
    }
    if (Object.keys(mix).length) cue.mix = mix;
  }
  if (input.layers && typeof input.layers === 'object') {
    const layers: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(input.layers)) {
      if (cat.layers.includes(k) && typeof v === 'boolean') {
        layers[k] = v;
      }
    }
    if (Object.keys(layers).length) cue.layers = layers;
  }
  if (input.params && typeof input.params === 'object') {
    const params: Record<string, number> = {};
    for (const [k, v] of Object.entries(input.params)) {
      const def = cat.parameters.find((p) => p.id === k);
      if (def && typeof v === 'number' && Number.isFinite(v)) {
        params[k] = clamp(v, def.min, def.max);
      }
    }
    if (Object.keys(params).length) cue.params = params;
  }
  if (typeof input.motion === 'string' && cat.motions.includes(input.motion)) {
    cue.motion = input.motion;
  }
  return cue;
}

/** Extract all [[eidolon:{...}]] and [[peko:{...}]] markers from prose text and return clean display text + parsed cues. */
export function extractCuesFromText(text: string): { displayText: string; cues: Cue[] } {
  const cues: Cue[] = [];
  let out = '';
  let i = 0;
  let inCodeFence = false;

  while (i < text.length) {
    if (text.startsWith('```', i)) {
      inCodeFence = !inCodeFence;
      out += '```';
      i += 3;
      continue;
    }
    if (!inCodeFence) {
      const matched = PREFIXES.find((p) => text.startsWith(p, i));
      if (matched) {
        const startJson = i + matched.length;
        let depth = 0;
        let inStr = false;
        let esc = false;
        let end = -1;
        for (let j = startJson; j < text.length && j - startJson < MAX_BUFFER; j++) {
          const ch = text[j];
          if (inStr) {
            if (esc) esc = false;
            else if (ch === '\\') esc = true;
            else if (ch === '"') inStr = false;
          } else {
            if (ch === '"') inStr = true;
            else if (ch === '{') depth++;
            else if (ch === '}') {
              depth--;
              if (depth === 0 && text.startsWith(']]', j + 1)) {
                end = j + 3;
                break;
              }
            }
          }
        }
        if (end !== -1) {
          const rawJson = text.slice(startJson, end - 2);
          try {
            const parsed = JSON.parse(rawJson);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              cues.push(parsed as Cue);
            }
          } catch {
            // Ignore malformed cue JSON safely without throwing during display.
          }
          i = end;
          continue;
        }
      }
    }
    out += text[i];
    i++;
  }

  return { displayText: out.trim(), cues };
}

/** Subtly map Eidolon's cognitive phase to a non-intrusive Live2D posture cue using actual catalog parameters. */
export function cognitivePhaseToCue(
  phase: CognitivePhase,
  catalog?: AvatarCatalog | null,
): Cue | null {
  if (!catalog || !catalog.parameters.length) return null;
  const angleZ = catalog.parameters.find((p) => p.id === 'ParamAngleZ' || p.id === 'AngleZ');
  const angleY = catalog.parameters.find((p) => p.id === 'ParamAngleY' || p.id === 'AngleY');
  const params: Record<string, number> = {};

  if (phase === 'pondering' || phase === 'exploring') {
    if (angleZ) params[angleZ.id] = clamp(angleZ.default + 6, angleZ.min, angleZ.max);
    if (angleY) params[angleY.id] = clamp(angleY.default + 3, angleY.min, angleY.max);
  } else if (phase === 'consolidating') {
    if (angleZ) params[angleZ.id] = clamp(angleZ.default - 4, angleZ.min, angleZ.max);
    if (angleY) params[angleY.id] = clamp(angleY.default - 4, angleY.min, angleY.max);
  } else if (phase === 'sleeping') {
    if (angleZ) params[angleZ.id] = clamp(angleZ.default - 2, angleZ.min, angleZ.max);
  } else {
    return null;
  }

  if (!Object.keys(params).length) return null;
  return { params, hold: 8000 };
}
