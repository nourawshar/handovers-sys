/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  // Phase 19 FE-19B — dark mode is class-driven, not media-driven: the ThemeSwitcher writes `.dark`
  // on <html> (and an inline script in index.html does it before the first paint), so Light / Dark /
  // System are all one class apart and `dark:` utilities work everywhere.
  darkMode: ['class'],
  theme: {
    extend: {
      fontFamily: {
        sans: ['Inter', 'ui-sans-serif', 'system-ui', '-apple-system', 'Segoe UI', 'Roboto', 'sans-serif'],
        mono: ['ui-monospace', 'SFMono-Regular', 'Menlo', 'monospace'],
      },
      colors: {
        brand: {
          50: '#effcfa', 100: '#d5f7f1', 200: '#aeeee4', 300: '#7ddfd2', 400: '#4ac9bc',
          500: '#2aada3', 600: '#1f8b86', 700: '#1e6f6d', 800: '#1d5959', 900: '#1c4a4a',
        },
      },
      /* Phase 19 FE-19B — `border` / `divide` with no colour used to fall back to Tailwind's
         grey-200, which is a light-mode value baked into Preflight. Pointing the default at the
         theme token means a border with no colour is correct in BOTH themes. */
      borderColor: { DEFAULT: 'var(--border)' },
      divideColor: { DEFAULT: 'var(--border)' },
      boxShadow: { card: '0 1px 2px rgba(15,23,42,.04), 0 1px 3px rgba(15,23,42,.06)' },
    },
  },
  plugins: [],
}
