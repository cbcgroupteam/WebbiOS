/** @type {import('tailwindcss').Config} */
export default {
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
    "../../packages/ui/src/**/*.{js,ts,jsx,tsx}"
  ],
  darkMode: 'class',
  safelist: [
    'dark:border-green-800',
  ],
  theme: {
    extend: {
      colors: {
        primary: '#176ac4', // WebbiOS Primary Blue
        secondary: '#656565',
        background: '#f3f4f6', // legacy cf-bg kept for App compatibility
        surface: '#ffffff',
        'cf-border': '#e5e7eb',
        'cf-text': '#1f2937',
        'cf-gray-text': '#6b7280',
        'cf-hover': '#f9fafb'
      },
      fontFamily: {
        sans: ['Hanken Grotesk Variable', 'Hanken Grotesk', 'Segoe UI', 'system-ui', '-apple-system', 'sans-serif'],
      },
      fontWeight: {
        medium: '450',
        semibold: '500',
        bold: '600',
      },
      keyframes: {
        'slide-in-right': {
          '0%': { transform: 'translateX(100%)' },
          '100%': { transform: 'translateX(0)' },
        },
        'fade-in': {
          '0%': { opacity: '0' },
          '100%': { opacity: '1' },
        }
      },
      animation: {
        'slide-in-right': 'slide-in-right 0.3s cubic-bezier(0.16, 1, 0.3, 1)',
        'fade-in': 'fade-in 0.2s ease-out',
      }
    },
  },
  plugins: [],
}
