// Next's build-only font fixture. Font bytes come from the installed Next package.
const { dirname, join, parse, relative, sep } = require('node:path');
const next = dirname(require.resolve('next/package.json'));
const assetDir = join(next, 'dist', 'next-devtools', 'server', 'font');
const fixture = {};
for (const [family, filename] of [['Geist', 'geist-latin.woff2'], ['Geist Mono', 'geist-mono-latin.woff2']]) {
  const file = join(assetDir, filename);
  const localUrl = '/' + relative(parse(file).root, file).split(sep).join('/');
  const url = 'https://fonts.googleapis.com/css2?family=' + family.replace(' ', '+') + ':wght@100..900&display=swap';
  Object.defineProperty(fixture, url, {
    get() {
      globalThis[Symbol.for('rotta.offline.mock')]?.('Google Fonts: build');
      return "/* latin */\n@font-face {\n  font-family: '" + family +
        "';\n  font-style: normal;\n  font-weight: 100 900;\n  font-display: swap;\n  src: url(" + localUrl +
        ") format('woff2');\n  unicode-range: U+0000-00FF;\n}";
    },
  });
}
module.exports = fixture;
