import type { Config } from "tailwindcss";
import tailwindcssAnimate from "tailwindcss-animate"; // 1. importを追加

// HEX values stay in CSS; build-derived RGB channels preserve opacity utilities.
const themeColor = (name: string) =>
  `rgb(var(--${name}-rgb) / <alpha-value>)`;

export default {
  darkMode: "class",
  content: ["./pages/**/*.{ts,tsx}", "./components/**/*.{ts,tsx}", "./app/**/*.{ts,tsx}", "./src/**/*.{ts,tsx}"],
  prefix: "",
  theme: {
    // ... (既存の theme 設定は一切いじらずそのまま)
    extend: {
      // ... (既存の extend 設定もそのまま)
      colors: {
        border: "hsl(var(--border))",
        input: "hsl(var(--input))",
        ring: themeColor("ring"),
        background: themeColor("background"),
        foreground: "hsl(var(--foreground))",
        primary: {
          DEFAULT: themeColor("primary"),
          foreground: "hsl(var(--primary-foreground))",
          soft: "hsl(var(--primary-soft))",
        },
        secondary: {
          DEFAULT: "hsl(var(--secondary))",
          foreground: "hsl(var(--secondary-foreground))",
        },
        destructive: {
          DEFAULT: "hsl(var(--destructive))",
          foreground: "hsl(var(--destructive-foreground))",
        },
        muted: {
          DEFAULT: "hsl(var(--muted))",
          foreground: "hsl(var(--muted-foreground))",
        },
        accent: {
          DEFAULT: "hsl(var(--accent))",
          foreground: "hsl(var(--accent-foreground))",
          soft: "hsl(var(--accent-soft))",
        },
        popover: {
          DEFAULT: "hsl(var(--popover))",
          foreground: "hsl(var(--popover-foreground))",
        },
        card: {
          DEFAULT: "hsl(var(--card))",
          foreground: "hsl(var(--card-foreground))",
        },
        sidebar: {
          DEFAULT: themeColor("sidebar-background"),
          foreground: "hsl(var(--sidebar-foreground))",
          primary: themeColor("sidebar-primary"),
          "primary-foreground": "hsl(var(--sidebar-primary-foreground))",
          accent: "hsl(var(--sidebar-accent))",
          "accent-foreground": "hsl(var(--sidebar-accent-foreground))",
          border: "hsl(var(--sidebar-border))",
          ring: themeColor("sidebar-ring"),
        },
      },
      borderRadius: {
        lg: "var(--radius)",
        md: "calc(var(--radius) - 2px)",
        sm: "calc(var(--radius) - 4px)",
      },
      fontFamily: {
        display: ['"Zen Maru Gothic"', '"M PLUS Rounded 1c"', 'sans-serif'],
        body: ['"M PLUS Rounded 1c"', 'system-ui', 'sans-serif'],
      },
      backgroundImage: {
        'gradient-primary': 'var(--gradient-primary)',
        'gradient-accent': 'var(--gradient-accent)',
        'gradient-cream': 'var(--gradient-cream)',
      },
      boxShadow: {
        'soft': 'var(--shadow-soft)',
        'card-soft': 'var(--shadow-card)',
        'pop': 'var(--shadow-pop)',
      },
      keyframes: {
        "accordion-down": {
          from: { height: "0" },
          to: { height: "var(--radix-accordion-content-height)" },
        },
        "accordion-up": {
          from: { height: "var(--radix-accordion-content-height)" },
          to: { height: "0" },
        },
        "heart-pop": {
          "0%": { transform: "scale(1)" },
          "30%": { transform: "scale(1.35)" },
          "100%": { transform: "scale(1)" },
        },
        "float-up": {
          "0%": { opacity: "0", transform: "translateY(8px)" },
          "100%": { opacity: "1", transform: "translateY(0)" },
        },
      },
      animation: {
        "accordion-down": "accordion-down 0.2s ease-out",
        "accordion-up": "accordion-up 0.2s ease-out",
        "heart-pop": "heart-pop 0.4s ease-out",
        "float-up": "float-up 0.3s ease-out",
      },
    },
  },
  // 2. require ではなく import した変数を使用する
  plugins: [tailwindcssAnimate],
} satisfies Config;