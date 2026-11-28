import assert from "node:assert/strict";
import { test } from "node:test";
import React from "react";
import { act, create } from "react-test-renderer";
import { ReceiptLayoutPreview, previewPaperSideMarginPx } from "../components/ReceiptLayoutPreview";

test("補正プレビューは400pxのまま描画し、外側だけ縮小する。狭い画面でも折り返しを変えない", async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  let onResize: (() => void) | undefined;
  let available = 600;
  let bodyHeight = 1200;
  let bodyTop = 0;
  const frames: (() => void)[] = [];
  Object.defineProperty(globalThis, "window", { configurable: true, value: {
    addEventListener: (_: string, fn: () => void) => { onResize = fn; },
    removeEventListener() {},
    requestAnimationFrame: (fn: () => void) => { frames.push(fn); return frames.length; },
    cancelAnimationFrame() {},
  } });
  let view: ReturnType<typeof create> | undefined;
  try {
    await act(async () => { view = create(React.createElement(ReceiptLayoutPreview, {
      html: "<p>長い店舗名</p>", widthPx: 181, viewportPx: 400,
    }), { createNodeMock: (node) => node.type === "iframe"
      ? { contentDocument: { body: { get scrollHeight() { return bodyHeight; }, getBoundingClientRect: () => ({ bottom: bodyTop + bodyHeight }) } } }
      : { get clientWidth() { return available; } } }); });
    const frame = () => view!.root.findByType("iframe");
    const paper = () => view!.root.findByProps({ className: "RL-preview-paper" });
    assert.equal(frame().props.style.width, 400);
    assert.equal(paper().props.style.transform, "scale(0.4525)");
    await act(async () => { frame().props.onLoad(); });
    assert.equal(frame().props.style.height, 1204);
    bodyHeight = 2600;
    await act(async () => { view!.update(React.createElement(ReceiptLayoutPreview, { html: "<p>長い店舗名</p>", widthPx: 181, viewportPx: 181 })); });
    await act(async () => { frames.splice(0).forEach((fn) => fn()); });
    assert.equal(frame().props.style.height, 2604, "同じHTMLで補正解除しても末尾まで広げる");
    bodyHeight = 800;
    await act(async () => { view!.update(React.createElement(ReceiptLayoutPreview, { html: "<p>長い店舗名</p>", widthPx: 181, viewportPx: 400 })); });
    await act(async () => { frames.splice(0).forEach((fn) => fn()); });
    assert.equal(frame().props.style.height, 804, "補正を戻すと余分な高さも減らす");
    available = 100;
    await act(async () => { onResize?.(); });
    assert.equal(frame().props.style.width, 400);
    assert.ok(Number(paper().props.style.transform.match(/scale\((.*)\)/)[1]) < 0.4525);
    available = 600; bodyTop = 32;
    await act(async () => { onResize?.(); view!.update(React.createElement(ReceiptLayoutPreview, {
      html: "<h1>点検</h1><p>末尾の合計</p>", widthPx: 181, viewportPx: 600, horizontalScale: 2/3,
    })); });
    await act(async () => { frames.splice(0).forEach((fn) => fn()); });
    assert.equal(frame().props.style.width, 600);
    assert.equal(frame().props.style.height, 836, "相殺した先頭marginも含めて末尾を出す");
    const scales = paper().props.style.transform.match(/scale\((.*), (.*)\)/);
    assert.ok(Math.abs(Number(scales[1]) / Number(scales[2]) - 2/3) < 1e-10, "送信HTMLの横1.5倍に対してプリンター横2/3を模擬する");

  } finally {
    await act(async () => view?.unmount());
    if (original) Object.defineProperty(globalThis, "window", original);
    else Reflect.deleteProperty(globalThis, "window");
  }
});

test("プレビューだけに紙の左右の余白を出す（印字の HTML と折り返しの幅は変えない）", async () => {
  assert.equal(previewPaperSideMarginPx(80), 15, "80mm の紙は 72mm に印字。片側 4mm");
  assert.equal(previewPaperSideMarginPx(58), 19, "58mm の紙は 48mm に印字。片側 5mm");
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: {
    addEventListener() {}, removeEventListener() {}, requestAnimationFrame: () => 1, cancelAnimationFrame() {},
  } });
  let view: ReturnType<typeof create> | undefined;
  try {
    const html = "<p>点検</p>";
    const mock = { createNodeMock: (node: { type: unknown }) => node.type === "iframe"
      ? { contentDocument: { body: { scrollHeight: 300, getBoundingClientRect: () => ({ bottom: 300 }) } } }
      : { clientWidth: 600 } };
    await act(async () => { view = create(React.createElement(ReceiptLayoutPreview, { html, widthPx: 272, viewportPx: 272, paperWidthMm: 80 }), mock); });
    const sheet = () => view!.root.findByProps({ className: "RL-preview-sheet" });
    const frame = () => view!.root.findByType("iframe");
    assert.equal(sheet().props.style.padding, "0 15px", "紙の左右に余白");
    assert.equal(sheet().props.style.width, 272 + 15 * 2 + 2, "紙の幅は印字できる幅＋左右の余白");
    assert.equal(frame().props.style.width, 272, "中身を描く幅（折り返し）は変えない");
    assert.equal(frame().props.srcDoc, html, "印字の HTML はそのまま");
    await act(async () => { view!.update(React.createElement(ReceiptLayoutPreview, { html, widthPx: 272, viewportPx: 272 })); });
    assert.equal(sheet().props.style.padding, undefined, "用紙の幅を渡さなければ今までどおり");
    assert.equal(sheet().props.style.width, 274);
  } finally {
    await act(async () => view?.unmount());
    if (original) Object.defineProperty(globalThis, "window", original);
    else Reflect.deleteProperty(globalThis, "window");
  }
});
