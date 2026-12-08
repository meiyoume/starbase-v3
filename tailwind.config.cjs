/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ['./src/renderer/**/*.{html,ts,tsx}'],
  theme: {
    extend: {
      colors: {
        // 默认浅色风；深色主题靠 data-theme 覆盖（不用 Tailwind dark: 前缀，
        // 因为 HUD 需要独立于主界面的主题状态）
        ink: { DEFAULT: '#141922', soft: '#5a6473', mute: '#8b95a5' },
        surf: { DEFAULT: '#ffffff', sunken: '#f6f7fa', line: '#e6e9f0' },
        brand: { DEFAULT: '#2563eb', soft: '#dbe6ff' },
      },
      transitionDuration: { hud: '180ms' },
    },
  },
  plugins: [],
};
