import { StyleModule } from 'style-mod';

/**
 * 本番の CSP（style-src 'self'）の下で CodeMirror の見た目を効かせる。
 *
 * CodeMirror は自分の基本の CSS（white-space: break-spaces、.cm-editor の flex など）を style-mod で入れる。
 * style-mod は文書（document）には <style> 要素で入れ、constructable stylesheet を使うのは shadow root の
 * ときだけなので、本番では CSP がその <style> を止め、基本の CSS が丸ごと効いていなかった
 * （空白がつぶれ、表のセルや字下げで打った位置がずれる。2026-12-09 に本番の AI 記者の確かめで見つけた）。
 * 編集器の e2e の画面には CSP が無いので、テストでは見えなかった。
 *
 * ここでは style-mod の mount を包み、CodeMirror が渡した StyleModule の規則だけを、文書に adopt した
 * constructable stylesheet に写す（CSSOM の操作は CSP の style-src の対象外）。ページの任意の <style> は写さない。
 * 順序は style-mod の StyleSet と同じ決まり（後から渡されたものほど前、既にあるものは動かさない）で並べる。
 * 写せたら style-mod の <style> は作らない（CSP の無い開発・テストの画面も本番と同じ規則で描く）。
 */
type Mirror = { sheet: CSSStyleSheet; modules: StyleModule[] };
const mirrors = new WeakMap<Document, Mirror>();
const cellSheets = new WeakMap<Document, { sheet: CSSStyleSheet; added: Set<string> }>();

function adopted(doc: Document): CSSStyleSheet | null {
  const view = doc.defaultView as (Window & typeof globalThis) | null;
  if (!view?.CSSStyleSheet || !('adoptedStyleSheets' in doc)) return null;
  const sheet = new view.CSSStyleSheet();
  doc.adoptedStyleSheets = [...doc.adoptedStyleSheets, sheet];
  return sheet;
}

/** 写せたら true（文書に adopt できた）。shadow root と、adopt できない古いブラウザは false。 */
function mirror(
  root: DocumentOrShadowRoot,
  modules: StyleModule | readonly StyleModule[],
): boolean {
  // shadow root には style-mod 自身が constructable stylesheet で入れるので、写すのは文書だけ。
  if (!(root as Document).head) return false;
  const doc = root as Document;
  let entry = mirrors.get(doc);
  if (!entry) {
    const sheet = adopted(doc);
    if (!sheet) return false;
    entry = { sheet, modules: [] };
    mirrors.set(doc, entry);
  }
  const list = Array.isArray(modules) ? modules : [modules as StyleModule];
  let changed = false;
  let j = 0;
  for (const mod of list) {
    let index = entry.modules.indexOf(mod);
    if (index < j && index > -1) {
      entry.modules.splice(index, 1);
      changed = true;
      j--;
      index = -1;
    }
    if (index === -1) {
      entry.modules.splice(j++, 0, mod);
      changed = true;
    } else j = index + 1;
  }
  // style-mod は <style> を head の先頭に置き、サイトの CSS が同じ強さなら勝つようにしている。adopt した stylesheet は
  // 文書の stylesheet より後に並ぶので、そのままでは CodeMirror の規則が勝つ（本文が等幅になった）。cascade layer に
  // 入れて、layer の外にあるサイトの CSS が常に勝つようにする。
  if (changed)
    entry.sheet.replaceSync(
      `@layer codemirror {\n${entry.modules.map((m) => m.getRules()).join('\n')}\n}`,
    );
  return true;
}

let installed = false;
/** style-mod の mount を一度だけ包む。CodeMirror の EditorView を作る前に呼ぶ。 */
export function installCspStyles() {
  if (installed || typeof document === 'undefined') return;
  installed = true;
  const original = StyleModule.mount.bind(StyleModule);
  StyleModule.mount = (root, modules, options) => {
    // 写せたら style-mod の <style> は作らない（CSP が止めてコンソールに違反が出るだけで、効かない）。
    // CSP の無い開発・テストの画面も、本番と同じく写した規則（@layer codemirror）だけで描く。
    try {
      if (mirror(root, modules)) return;
    } catch {
      // 写せなければ style-mod の既定（<style>）に任せる。
    }
    original(root, modules, options);
  };
}

/**
 * 表の 1 列の幅のクラス。style 属性は CSP が止めるので、幅ごとのクラスと規則を作り、同じく adopt した
 * stylesheet に足す。幅は全角の文字数（0.5 刻み、3〜20）、表が欄を超えないよう列の数で割った幅で止める。
 */
export function cellWidthClass(width: number, columns: number): string {
  const em = Math.round(Math.min(Math.max(width, 3), 20) * 2) / 2;
  const cols = Math.min(Math.max(Math.round(columns), 1), 64);
  const name = `cm-live-w${String(em).replace('.', '_')}-c${cols}`;
  if (typeof document === 'undefined') return name;
  let entry = cellSheets.get(document);
  if (!entry) {
    const sheet = adopted(document);
    if (!sheet) return name;
    entry = { sheet, added: new Set() };
    cellSheets.set(document, entry);
  }
  if (!entry.added.has(name)) {
    entry.added.add(name);
    entry.sheet.insertRule(
      `.editor-body .${name} { width: min(calc(${em}em + 1.5rem), calc((100% - 2rem) / ${cols})); }`,
      entry.sheet.cssRules.length,
    );
  }
  return name;
}
