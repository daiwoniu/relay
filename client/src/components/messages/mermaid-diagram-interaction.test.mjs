import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';

const require = createRequire(import.meta.url);
const { outputFiles } = buildSync({
  entryPoints: [fileURLToPath(new URL('./MermaidDiagram.tsx', import.meta.url))],
  bundle: true, platform: 'node', format: 'cjs', jsx: 'automatic', write: false,
  external: ['react', 'react/jsx-runtime', 'mermaid', '../../analytics/features'],
});

function mountDiagram() {
  const slots = [];
  let cursor = 0;
  const hooks = {
    useRef(value) { return slots[cursor++] ??= { current: value }; },
    useCallback(callback) { return callback; },
    useEffect() {},
    useState(value) {
      const index = cursor++;
      slots[index] ??= { value: index === 0 ? { url: 'blob:diagram', width: 800 } : value };
      return [slots[index].value, next => {
        slots[index].value = typeof next === 'function' ? next(slots[index].value) : next;
      }];
    },
  };
  const module = { exports: {} };
  const load = name => name === 'react' ? hooks
    : name === '../../analytics/features' ? { featureAction() {} } : require(name);
  new Function('require', 'module', 'exports', outputFiles[0].text)(load, module, module.exports);
  return () => {
    cursor = 0;
    const component = module.exports.default({ code: 'flowchart LR\nA --> B', source: '' });
    const panel = component.props.children[0].props;
    const [controls, viewport, handle] = panel.children;
    return { panel, buttons: controls.props.children.map(button => button.props), viewport: viewport.props, image: viewport.props.children.props, handle: handle.props };
  };
}

test('每张图独立缩放并能恢复原始大小，工具条位于复制和导出排除区', () => {
  const first = mountDiagram();
  const second = mountDiagram();
  assert.equal(first().panel['data-message-copy-exclude'], true);
  assert.equal(first().panel['data-static-share-exclude'], true);
  assert.ok(first().panel.children[0].props.className.split(/\s+/).includes('h-[20px]'));
  assert.match(first().buttons[0].className, /\bmin-w-11\b/);
  assert.equal(first().image.width, 800);
  first().buttons[2].onClick();
  assert.equal(first().image.width, 1000);
  assert.equal(first().buttons[1].children.join(''), '125%');
  assert.equal(second().image.width, 800);
  for (let i = 0; i < 12; i++) first().buttons[2].onClick();
  assert.equal(first().image.width, 2400);
  assert.equal(first().buttons[2].disabled, true);
  for (let i = 0; i < 16; i++) first().buttons[0].onClick();
  assert.equal(first().image.width, 200);
  assert.equal(first().buttons[0].disabled, true);
  first().buttons[1].onClick();
  assert.equal(first().image.width, 800);
});

test('鼠标拖动滚动超宽或超高的图表，取消拖动后停止滚动，触屏交给浏览器', () => {
  const { viewport, image } = mountDiagram()();
  const captures = [];
  const scrolls = [];
  const element = {
    scrollWidth: 800, clientWidth: 400, scrollHeight: 720, clientHeight: 360,
    setPointerCapture(id) { captures.push(id); },
    scrollBy(x, y) { scrolls.push([x, y]); },
  };
  const event = {
    currentTarget: element, pointerId: 1, pointerType: 'mouse', isPrimary: true,
    button: 0, clientX: 100, clientY: 120, preventDefault() {},
  };
  viewport.onPointerDown({ ...event, pointerType: 'touch' });
  assert.deepEqual(captures, []);
  viewport.onPointerDown(event);
  viewport.onPointerMove({ ...event, clientX: 75, clientY: 85 });
  assert.deepEqual(captures, [1]);
  assert.deepEqual(scrolls, [[25, 35]]);
  viewport.onLostPointerCapture(event);
  viewport.onPointerMove({ ...event, clientX: 50, clientY: 50 });
  assert.deepEqual(scrolls, [[25, 35]]);
  assert.equal(image.draggable, false);
});

test('底部拉手支持触屏拖动、键盘与复位，调整高度时保留缩放比例', (t) => {
  const previousWindow = globalThis.window;
  globalThis.window = { innerHeight: 600 };
  t.after(() => {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  });
  const chart = mountDiagram();
  chart().viewport.ref.current = { getBoundingClientRect: () => ({ height: chart().viewport.style.height ?? 160 }) };
  chart().buttons[2].onClick();
  const captures = [];
  const event = {
    currentTarget: { setPointerCapture(id) { captures.push(id); } },
    pointerId: 7, pointerType: 'touch', isPrimary: true, button: 0, clientY: 300, preventDefault() {},
  };
  chart().handle.onPointerDown(event);
  chart().handle.onPointerMove({ ...event, clientY: 400 });
  assert.deepEqual(captures, [7]);
  assert.equal(chart().viewport.style.height, 260);
  assert.equal(chart().image.width, 1000);
  chart().handle.onPointerMove({ ...event, clientY: 900 });
  assert.equal(chart().viewport.style.height, 510);
  chart().handle.onPointerUp(event);
  chart().handle.onPointerMove({ ...event, clientY: 400 });
  assert.equal(chart().viewport.style.height, 510);
  chart().handle.onKeyDown({ ...event, key: 'ArrowUp' });
  assert.equal(chart().viewport.style.height, 486);
  chart().handle.onKeyDown({ ...event, key: 'Home' });
  assert.equal(chart().viewport.style.height, undefined);
  assert.equal(chart().viewport.style.maxHeight, '65vh');
});
