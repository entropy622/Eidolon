import test from 'node:test';
import assert from 'node:assert/strict';
import { cognitivePhaseToCue, extractCuesFromText, validateCue } from '../src/core/cues.ts';
import { constrainPet, PetWheelZoom, zoomPet } from '../src/desktop/pet-geometry.ts';

test('extractCuesFromText parses eidolon & peko markers while ignoring fenced code blocks', () => {
  const raw = [
    '[[eidolon:{"mix":{"开心":0.8},"hold":3000}]]你好呀！',
    '```json\n[[eidolon:{"mix":{"黑脸":1}}]]\n```',
    '[[peko:{"layers":{"黑框眼镜":true}}]]继续聊吧。',
  ].join('\n');

  const { displayText, cues } = extractCuesFromText(raw);
  assert.equal(cues.length, 2);
  assert.deepEqual(cues[0], { mix: { 开心: 0.8 }, hold: 3000 });
  assert.deepEqual(cues[1], { layers: { 黑框眼镜: true } });
  assert.ok(displayText.includes('你好呀！'));
  assert.ok(displayText.includes('[[eidolon:{"mix":{"黑脸":1}}]]'));
  assert.ok(!displayText.includes('[[peko:'));
});

test('validateCue clamps values to catalog ranges and cognitivePhaseToCue maps phases safely', () => {
  const catalog = {
    name: 'Test',
    expressions: ['开心'],
    layers: ['黑框眼镜'],
    motions: ['wave'],
    parameters: [{ id: 'AngleZ', min: -30, max: 30, default: 0 }],
  };
  const valid = validateCue({ mix: { 开心: 2.5, 不存在: 1 }, params: { AngleZ: 99 }, hold: 999999 }, catalog);
  assert.deepEqual(valid.mix, { 开心: 1 });
  assert.deepEqual(valid.params, { AngleZ: 30 });
  assert.equal(valid.hold, 60000);

  const ponderCue = cognitivePhaseToCue('pondering', catalog);
  assert.deepEqual(ponderCue?.params, { AngleZ: 6 });
});

test('pet geometry clamps 75% offscreen per axis and keeps wheel zoom anchored', () => {
  const screen = { x: 0, y: 0, width: 1920, height: 1080 };
  const clamped = constrainPet({ x: -900, y: -900, width: 400, height: 600 }, screen);
  assert.equal(clamped.x, -300);
  assert.equal(clamped.y, -450);

  const wheel = new PetWheelZoom();
  const rect = { x: 800, y: 200, width: 400, height: 600 };
  const p = { x: 1000, y: 500 };
  const r1 = wheel.next(rect, 1, -120, screen, p, 100);
  assert.ok(r1.scale > 1);
  const r2 = wheel.next(r1, r1.scale, 120, screen, p, 150);
  assert.ok(Math.abs(r2.scale - 1) < 0.001);
  assert.ok(Math.abs(r2.x - rect.x) <= 1);

  const z = zoomPet(rect, 1.5, screen);
  assert.equal(z.width, 600);
  assert.equal(z.height, 900);
});
