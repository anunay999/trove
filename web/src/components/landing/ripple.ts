/** Ask the landing hero's water to ripple. The early-access form calls this as you type. */
export function rippleHero(strength = 0.5) {
  window.dispatchEvent(new CustomEvent("trove:ripple", { detail: { strength } }));
}
