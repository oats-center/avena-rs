/** @type {import('tailwindcss').Config} */
export default {
  content: ['./src/**/*.{html,js,svelte,ts}'],
  theme: {
    extend: {
      colors: { line: "#262c35", edge: "#2c333d", muted: "#9aa3af", soft: "#c9ced6" },
      fontFamily: {
        sans: ["Inter", "system-ui", "-apple-system", "Segoe UI", "sans-serif"],
        mono: ["IBM Plex Mono", "ui-monospace", "SFMono-Regular", "Menlo", "monospace"],
      },
    },
  },
  plugins: [require('daisyui')],
  daisyui: {
    themes: [
      {
        dark: {
          "primary": "#f5b301",
          "primary-content": "#16130a",
          "secondary": "#2c333d",
          "accent": "#4c9aff",
          "neutral": "#171b21",
          "base-100": "#171b21",
          "base-200": "#13171c",
          "base-300": "#0f1216",
          "base-content": "#e8eaed",
          "info": "#4c9aff",
          "success": "#2fbf8f",
          "warning": "#f5b301",
          "error": "#f2685e",
        },
      },
    ],
    darkTheme: "dark",
    base: true,
    styled: true,
    utils: true,
    prefix: "",
    logs: false,
    themeRoot: ":root",
  },
}

