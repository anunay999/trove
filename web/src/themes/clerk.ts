import { dark } from "@clerk/themes";

// Clerk derives color scales and radii from resolved values. Read the app
// tokens once when the dashboard bundle loads, including for portaled menus.
const styles = getComputedStyle(document.documentElement);
const token = (name: string) => styles.getPropertyValue(name).trim();

export const clerkDark: typeof dark = {
  ...dark,
  variables: {
    ...dark.variables,
    colorBackground: token("--card"),
    colorInput: token("--background"),
    colorBorder: token("--input"),
    colorForeground: token("--foreground"),
    colorMutedForeground: token("--muted-foreground"),
    colorPrimary: token("--primary"),
    colorPrimaryForeground: token("--primary-foreground"),
    colorRing: token("--ring"),
    borderRadius: token("--control-radius"),
  },
};
