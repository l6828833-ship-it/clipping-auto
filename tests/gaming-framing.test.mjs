import assert from "node:assert/strict";
import test from "node:test";
import { gamingPanelFilter, gamingSplitPlan } from "../server/montage.mjs";

const width = 1280, height = 720;
const panelAspect = 1080 / 960;
const checkAspect = region => {
  assert.ok(Math.abs(width * region.w / (height * region.h) - panelAspect) < 1e-9);
};

test("the camera zoom keeps both people inside the panel, even with a wide overlay", () => {
  const first = { cx: 0.17, cy: 0.25, w: 0.052, h: 0.11, share: 0.95 };
  const second = { cx: 0.3, cy: 0.256, w: 0.05, h: 0.1, share: 0.75 };
  const box = { x: 0.08, y: 0.15, w: 0.39, h: 0.25 };
  const { top } = gamingSplitPlan([{ ...first, box, companion: second }], width, height);
  checkAspect(top);
  for (const face of [first, second]) {
    assert.ok(top.x <= face.cx - face.w / 2);
    assert.ok(top.x + top.w >= face.cx + face.w / 2);
    assert.ok(top.y <= face.cy - face.h / 2);
    assert.ok(top.y + top.h >= face.cy + face.h / 2);
  }
  assert.ok(top.w < box.w);
});

test("the gameplay panel fills the frame inside the active picture", () => {
  const face = { cx: 0.13, cy: 0.24, w: 0.04, h: 0.08, share: 0.95 };
  const picture = { x: 0, y: 0.12, w: 1, h: 0.76 };
  const { bottom } = gamingSplitPlan([face], width, height, { picture });
  checkAspect(bottom);
  assert.ok(bottom.x > face.cx + face.w / 2);
  assert.equal(bottom.y, picture.y);
  assert.equal(bottom.h, picture.h);
  const filter = gamingPanelFilter(bottom, width, height);
  assert.match(filter, /force_original_aspect_ratio=increase/);
  assert.doesNotMatch(filter, /\bpad=/);
});
