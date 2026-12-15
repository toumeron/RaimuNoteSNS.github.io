import autoprefixer from 'autoprefixer';
import tailwindcss from 'tailwindcss';

const tokens = new Set([
  '--background', '--primary', '--ring', '--sidebar-background',
  '--sidebar-primary', '--sidebar-ring', '--theme-primary',
]);

// HEX remains the only authored color. RGB channels are derived at build time
// for Tailwind's existing opacity utilities, without color-mix/calc expressions.
  function hexChannels() {
  return {
    postcssPlugin: 'lime-hex-color-channels',
    Declaration(declaration) {
      if (!tokens.has(declaration.prop)) return;
      const hex = /^#([\da-f]{3}|[\da-f]{6})$/i.exec(declaration.value.trim());
      const alias = /^var\((--[\w-]+)\)$/.exec(declaration.value.trim());
      let channels;
      if (hex) {
        const expanded = hex[1].length === 3 ? [...hex[1]].map(c => c + c).join('') : hex[1];
        channels = [0, 2, 4].map(index => Number.parseInt(expanded.slice(index, index + 2), 16)).join(' ');
      } else if (alias && tokens.has(alias[1])) {
        channels = `var(${alias[1]}-rgb)`;
      } else return;
      const prop = `${declaration.prop}-rgb`;
      const next = declaration.next();
      if (next?.type === 'decl' && next.prop === prop && next.value === channels) return;
      declaration.cloneAfter({ prop, value: channels });
    },
  };
}

export default {
  plugins: [hexChannels(), tailwindcss(), autoprefixer()],
};
