const props = new Set('color background background-color border border-color border-width border-style border-radius font-size font-weight font-style letter-spacing text-decoration text-align width height justify-content box-shadow text-shadow fill stroke accent-color padding translate'.split(' '));
export const controlSize = { min: 16, max: 1200 };
export const controlShift = 40;
export const cssLimit = 16000;
const scope = ':is(.vigil-shell,.zen-backdrop,.finder,.drawer-panel,.modal-card)';
const protectedNodes = ':not(.look-editor,.look-editor *,.theme-tools,.theme-tools *,.emergency-modal,.emergency-modal *)';

export function scopedSelector(s: string) {
  const selector = s.trim();
  const plain = selector.replace(/\[data-(?:tour|view)="[\w-]+"\]|:nth-of-type\(\d+\)|:(?:hover|focus-visible|disabled)\b/g, '');
  if (!selector || selector.length > 500 || !/^[\w.#*> -]*$/.test(plain)
    || !CSS.supports('selector(' + selector + ')')) throw Error('不支持的选择器：' + selector.slice(0, 60));
  return scope + ' :is(' + selector + ')' + protectedNodes;
}

export function compileTheme(css: string) {
  if (typeof css !== 'string' || css.length > cssLimit) throw Error('CSS 最多 16000 个字符。');
  let source = css.replace(/\/\*[\s\S]*?\*\//g, '').trim();
  const rules: string[] = [];
  while (source) {
    const match = /^([^{}]+)\{([^{}]*)\}/.exec(source);
    if (!match || rules.length >= 100) throw Error('请检查 CSS 花括号，最多 100 条规则。');
    const selectors = match[1].split(',').map(scopedSelector);
    const body = match[2].split(';').filter(x => x.trim()).map(line => {
      const [name, raw = ''] = line.split(/:(.*)/s);
      const prop = name.trim().toLowerCase();
      const value = raw.replace(/!important\s*$/i, '').trim();
      if (!props.has(prop) || !/^[\w#.,%() /+-]+$/.test(value)
        || /(?:url|image|var|attr|env|paint|element|cross-fade|calc)\s*\(/i.test(value)
        || [...value.matchAll(/([\w-]+)\(/g)].some(m => !/^(rgba?|hsla?|linear-gradient|radial-gradient)$/i.test(m[1]))
        || !CSS.supports(prop, value)) throw Error('不支持的属性或值：' + line.trim().slice(0, 65));
      if ((prop === 'width' || prop === 'height') && (!/^[1-9]\d{1,3}px$/.test(value) ||
        parseInt(value) < controlSize.min || parseInt(value) > controlSize.max))
        throw Error('宽高请用 ' + controlSize.min + '–' + controlSize.max + 'px。');
      if (prop === 'translate' && (value.split(/\s+/).length > 2 || !value.split(/\s+/).every(v =>
        /^(0|-?[1-9]\d?px)$/.test(v) && Math.abs(parseInt(v)) <= controlShift)))
        throw Error('位置偏移请用 ±' + controlShift + 'px 以内。');
      if (prop === 'justify-content' && !['flex-start','center','flex-end'].includes(value))
        throw Error('内容对齐仅支持靠左、居中或靠右。');
      if (/^(font-size|padding|letter-spacing|border-width)$/.test(prop)
        && !value.split(/\s+/).every(v => /^(0|\d{1,2}px)$/.test(v) && (prop !== 'font-size' || parseInt(v) >= 10)))
        throw Error('字号请用 10–99px，间距与边框宽度请用 0–99px。');
      return prop + ':' + value + ' !important';
    });
    rules.push(selectors.join(',') + '{' + body.join(';') + '}');
    source = source.slice(match[0].length).trim();
  }
  return rules.join('\n');
}

const plainRules = (css: string) => [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .map(m => ({ selector: m[1].trim(), body: m[2] }));

/** Declarations of every rule written for exactly this selector, later rules winning. */
export function readControlRule(css: string, selector: string) {
  const out: Record<string, string> = {};
  for (const rule of plainRules(css)) {
    if (rule.selector !== selector) continue;
    for (const line of rule.body.split(';')) {
      const [name, raw = ''] = line.split(/:(.*)/s);
      const value = raw.replace(/!important\s*$/i, '').trim();
      if (name.trim() && value) out[name.trim().toLowerCase()] = value;
    }
  }
  return out;
}

/** CSS without the rules written for exactly this selector, so a re-edit replaces instead of piling up. */
export function withoutControlRule(css: string, selector: string) {
  const rules = plainRules(css);
  if (!rules.some(rule => rule.selector === selector)) return css;
  return rules.filter(rule => rule.selector !== selector)
    .map(rule => rule.selector + ' {' + rule.body + '}').join('\n');
}

export function writeControlRule(css: string, selector: string, fields: Record<string, string>) {
  const rest = withoutControlRule(css, selector).trim();
  const body = Object.entries(fields).map(([name, value]) => name + ': ' + value + ';').join(' ');
  if (!body) return rest;
  return (rest ? rest + '\n' : '') + selector + ' { ' + body + ' }';
}

export function controlSelector(el: Element) {
  const path: string[] = [];
  for (let node: Element | null = el; node && node !== document.body; node = node.parentElement) {
    const tour = node.getAttribute('data-tour');
    if (tour && /^[\w-]+$/.test(tour) && document.querySelectorAll('[data-tour="' + tour + '"]').length === 1) {
      path.unshift('[data-tour="' + tour + '"]');
      break;
    }
    const cls = [...node.classList].find(c => /^[a-z][\w-]*$/.test(c) && !/^(is-|active$|selected$|open$)/.test(c));
    let part = node.localName + (cls ? '.' + cls : '');
    const siblings = Array.from(node.parentElement?.children ?? []).filter(n => n.localName === node!.localName);
    if (siblings.filter(n => n.matches(part)).length > 1) part += ':nth-of-type(' + (siblings.indexOf(node) + 1) + ')';
    path.unshift(part);
    if (document.querySelectorAll(path.join(' > ')).length === 1) break;
  }
  return path.join(' > ');
}
