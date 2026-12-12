import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../.."
);
const EXT_DIR = path.join(REPO_ROOT, "clients/extension");
const UI_DIR = path.join(REPO_ROOT, "clients/ui/public");

function stripHtmlComments(html) {
  return html.replace(/<!--[\s\S]*?-->/g, "");
}

function findStylesheetHrefs(html) {
  const clean = stripHtmlComments(html);
  const hrefs = [];
  for (const m of clean.matchAll(/<link\b([^>]*)>/gi)) {
    const attrs = m[1];
    if (!/\brel\s*=\s*["']stylesheet["']/i.test(attrs)) continue;
    const hrefMatch = attrs.match(/\bhref\s*=\s*["']([^"']+)["']/i);
    if (hrefMatch) hrefs.push(hrefMatch[1]);
  }
  return hrefs;
}

function parseHexColor(hex) {
  const m = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function relativeLuminance([r, g, b]) {
  const toLinear = (c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

function contrastRatio(hexA, hexB) {
  const l1 = relativeLuminance(parseHexColor(hexA));
  const l2 = relativeLuminance(parseHexColor(hexB));
  const [hi, lo] = l1 >= l2 ? [l1, l2] : [l2, l1];
  return (hi + 0.05) / (lo + 0.05);
}

function extractVarsFromBlock(cssBlock) {
  const vars = {};
  for (const m of cssBlock.matchAll(/(--gador-[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    vars[m[1]] = m[2].trim();
  }
  return vars;
}

function extractThemeTokenSets(cssText) {
  const rootMatch = cssText.match(/:root\s*\{([\s\S]*?)\}/);
  assert.ok(rootMatch, "未找到 :root 令牌块");
  const lightMediaMatch = cssText.match(
    /@media\s*\(prefers-color-scheme:\s*light\)\s*\{\s*:root\s*\{([\s\S]*?)\}\s*\}/
  );
  assert.ok(lightMediaMatch, "未找到 light 媒体查询令牌块");
  const dark = extractVarsFromBlock(rootMatch[1]);
  const light = { ...dark, ...extractVarsFromBlock(lightMediaMatch[1]) };
  return { dark, light };
}

test("gador-theme.css: 扩展副本与设置桥副本逐字节一致", () => {
  const extTheme = fs.readFileSync(path.join(EXT_DIR, "gador-theme.css"));
  const uiTheme = fs.readFileSync(path.join(UI_DIR, "gador-theme.css"));

  assert.ok(extTheme.length > 0, "clients/extension/gador-theme.css is empty");
  assert.equal(
    Buffer.compare(extTheme, uiTheme),
    0,
    "clients/extension/gador-theme.css and clients/ui/public/gador-theme.css differ"
  );
});

for (const [label, filePath, themeHref, pageHref] of [
  ["newtab.html", path.join(EXT_DIR, "newtab.html"), "gador-theme.css", "newtab.css"],
  ["popup.html", path.join(EXT_DIR, "popup.html"), "gador-theme.css", "popup.css"],
  ["index.html", path.join(UI_DIR, "index.html"), "/gador-theme.css", "/styles.css"],
]) {
  test(`${label} 先于页面样式引用 ${themeHref}（忽略注释且不依赖属性顺序）`, () => {
    const html = fs.readFileSync(filePath, "utf8");
    const hrefs = findStylesheetHrefs(html);
    const themeIdx = hrefs.indexOf(themeHref);
    const pageIdx = hrefs.indexOf(pageHref);

    assert.ok(themeIdx >= 0, `${label} 未引用 ${themeHref}，实际: ${hrefs.join(", ")}`);
    assert.ok(pageIdx >= 0, `${label} 未引用 ${pageHref}，实际: ${hrefs.join(", ")}`);
    assert.ok(
      themeIdx < pageIdx,
      `${label} 中 ${themeHref} 必须排在 ${pageHref} 之前`
    );
  });
}

test("gador-theme.css: 深/浅色语义文字与弱文字在表面色上均满足 WCAG >= 4.5:1", () => {
  const css = fs.readFileSync(path.join(EXT_DIR, "gador-theme.css"), "utf8");
  const { dark, light } = extractThemeTokenSets(css);

  const textTokens = [
    "--gador-text",
    "--gador-text-dim",
    "--gador-text-faint",
    "--gador-aura-text",
    "--gador-ok-text",
    "--gador-paused-text",
    "--gador-danger-text",
  ];
  const bgTokens = ["--gador-surface", "--gador-surface-2"];

  for (const [modeName, vars] of [
    ["dark", dark],
    ["light", light],
  ]) {
    for (const fg of textTokens) {
      assert.ok(vars[fg], `${modeName} 缺少令牌 ${fg}`);
      assert.ok(parseHexColor(vars[fg]), `${modeName} ${fg} 不是十六进制色值: ${vars[fg]}`);
      for (const bg of bgTokens) {
        const ratio = contrastRatio(vars[fg], vars[bg]);
        assert.ok(
          ratio >= 4.5,
          `${modeName} 对比度不足: ${fg}(${vars[fg]}) / ${bg}(${vars[bg]}) = ${ratio.toFixed(2)}:1 < 4.5:1`
        );
      }
    }
  }
});

test("gador-settings-bridge.js: 内联关键令牌与 gador-theme.css 同步且含 prefers-reduced-motion", () => {
  const themeCss = fs.readFileSync(path.join(UI_DIR, "gador-theme.css"), "utf8");
  const bridgeJs = fs.readFileSync(path.join(UI_DIR, "gador-settings-bridge.js"), "utf8");
  const { dark, light } = extractThemeTokenSets(themeCss);

  const hostDarkMatch = bridgeJs.match(
    /function injectHostStyles[\s\S]*?:host\s*\{([\s\S]*?)\}/
  );
  const hostLightMatch = bridgeJs.match(
    /function injectHostStyles[\s\S]*?@media\s*\(prefers-color-scheme:\s*light\)\s*\{\s*:host\s*\{([\s\S]*?)\}\s*\}/
  );
  assert.ok(hostDarkMatch && hostLightMatch, "设置桥缺少 :host 深/浅色令牌块");

  const bridgeDark = extractVarsFromBlock(hostDarkMatch[1]);
  const bridgeLight = { ...bridgeDark, ...extractVarsFromBlock(hostLightMatch[1]) };

  const syncedTokens = [
    "--gador-aura",
    "--gador-aura-strong",
    "--gador-bg",
    "--gador-surface",
    "--gador-surface-2",
    "--gador-text",
    "--gador-text-dim",
    "--gador-text-faint",
    "--gador-aura-text",
    "--gador-ok-text",
    "--gador-paused-text",
    "--gador-danger-text",
  ];
  for (const tok of syncedTokens) {
    assert.equal(bridgeDark[tok], dark[tok], `设置桥深色 ${tok} 漂移`);
    assert.equal(bridgeLight[tok], light[tok], `设置桥浅色 ${tok} 漂移`);
  }

  assert.match(
    bridgeJs,
    /function injectHostStyles[\s\S]*?@media\s*\(prefers-reduced-motion:\s*reduce\)/,
    "injectHostStyles 缺少 @media (prefers-reduced-motion: reduce)"
  );
  assert.match(
    bridgeJs,
    /const GADOR_NATIVE_UNIFY_CSS[\s\S]*?@media\s*\(prefers-reduced-motion:\s*reduce\)/,
    "GADOR_NATIVE_UNIFY_CSS 缺少 @media (prefers-reduced-motion: reduce)"
  );
});

test("styles.css: 语义文字不直接使用低对比度的 --light-warm / --light-ok", () => {
  const styles = fs.readFileSync(path.join(UI_DIR, "styles.css"), "utf8");
  assert.doesNotMatch(
    styles,
    /\.cap-btn\.warm\s*\{\s*color:\s*var\(--light-warm\)/,
    ".cap-btn.warm 仍使用低对比度 --light-warm"
  );
  assert.doesNotMatch(
    styles,
    /\.cap-btn\.cool\s*\{\s*color:\s*var\(--light-ok\)/,
    ".cap-btn.cool 仍使用低对比度 --light-ok"
  );
  assert.doesNotMatch(
    styles,
    /\.dialog-type\s*\{[^}]*color:\s*var\(--light-warm\)/,
    ".dialog-type 仍使用低对比度 --light-warm"
  );
});

test("扩展页面 CSS 不引用已删除的 --gador-page-* 变量", () => {
  for (const name of ["newtab.css", "popup.css"]) {
    const css = fs.readFileSync(path.join(EXT_DIR, name), "utf8");
    assert.doesNotMatch(css, /--gador-page-/, `${name} 残留未定义的 --gador-page-* 变量`);
  }
});

test("newtab 提供使用 Google 账号登录入口并跳转到 accounts.google.com", () => {
  const html = fs.readFileSync(path.join(EXT_DIR, "newtab.html"), "utf8");
  const js = fs.readFileSync(path.join(EXT_DIR, "newtab.js"), "utf8");
  assert.match(html, /id="btn-google-login"/, "newtab.html 缺少 Google 账号登录按钮");
  assert.match(js, /btn-google-login/, "newtab.js 未绑定 Google 登录按钮");
  assert.match(js, /https:\/\/accounts\.google\.com\//, "newtab.js 未跳转到 https://accounts.google.com/");
});

test("gador-settings-bridge.js 统一原生 Chromium 设置页壳体与 Material 3 全局令牌", () => {
  const bridgeJs = fs.readFileSync(path.join(UI_DIR, "gador-settings-bridge.js"), "utf8");
  assert.match(bridgeJs, /id:\s*"gador-document-theme"/, "缺少根文档主题注入 gador-document-theme");
  for (const token of [
    "--color-sys-base: var(--gador-bg)",
    "--color-sys-surface: var(--gador-surface)",
    "--cr-card-background-color: var(--gador-surface)",
    "--cr-toolbar-background-color: var(--gador-surface)",
    "--cr-drawer-background-color: var(--gador-surface)",
    "--cr-menu-background-color: var(--gador-surface)",
  ]) {
    assert.ok(bridgeJs.includes(token), `缺少原生 Chromium 令牌统一映射: ${token}`);
  }
  assert.match(
    bridgeJs,
    /settingsUi\.shadowRoot\.querySelectorAll\("\*"\)/,
    "unifyNativeSettingsUi 必须遍历整个 settings-ui 壳体（含顶栏与左侧导航）"
  );
  assert.match(bridgeJs, /slot:\s*"header-icon"/, "cr-drawer 必须替换默认 Chromium 轮子 Logo");
  assert.match(bridgeJs, /cr-drawer-opening/, "必须监听 cr-drawer-opening 以改造懒加载的窄屏抽屉菜单");
});
