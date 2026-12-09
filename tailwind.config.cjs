/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ['./src/renderer/**/*.{html,ts,tsx}'],
  theme: {
    extend: {
      colors: {
        // 默认浅色风（冷白）；深色主题靠 data-theme 覆盖（不用 Tailwind dark: 前缀，
        // 因为 HUD 需要独立于主界面的主题状态）
        ink: { DEFAULT: '#111827', soft: '#6b7280', mute: '#9ca3af' },
        surf: { DEFAULT: '#ffffff', sunken: '#f4f5f8', line: '#e5e7eb' },
        brand: { DEFAULT: '#2563eb', soft: '#dbe8ff' },
      },
      transitionDuration: { hud: '180ms' },
    },
  },
  plugins: [],
};
