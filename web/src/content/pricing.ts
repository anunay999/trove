// The web build is isolated from the server. The public pricing test checks
// these offers against the billing defaults without bundling billing code.
export const MB = 1024 * 1024;

export const OFFERS = {
  free: {
    id: "free",
    name: "Free",
    priceUsdMonthly: 0,
    priceUsdYearly: 0,
    monthlyRecallLimit: 1_000,
    monthlyChatLimit: 30,
    noteLimit: 250,
    importBytesLimit: 5 * MB,
    storageBytesLimit: 50 * MB,
    maxFileBytes: 5 * MB,
    monthlyMediaIngestLimit: 15,
  },
  pro: {
    id: "pro",
    name: "Pro",
    priceUsdMonthly: 15,
    priceUsdYearly: 144,
    monthlyRecallLimit: 25_000,
    monthlyChatLimit: 1_000,
    noteLimit: 5_000,
    importBytesLimit: 250 * MB,
    storageBytesLimit: 500 * MB,
    maxFileBytes: 15 * MB,
    monthlyMediaIngestLimit: 200,
  },
} as const;

export const yearlySaving = OFFERS.pro.priceUsdMonthly * 12 - OFFERS.pro.priceUsdYearly;
export const foundingOffer =
  "Eligible founding members keep Pro free through March 31, 2027 and can then subscribe for $10/month.";

export function estimateUsage(tickets: number, days: number, lookupsPerTicket: number, chats: number) {
  // The input accepts two decimal places. Round once, after totaling all tickets.
  const lookups = Math.ceil(tickets * days * Math.round(lookupsPerTicket * 100) / 100) + chats;
  const plan = Object.values(OFFERS).find(
    (offer) => lookups <= offer.monthlyRecallLimit && chats <= offer.monthlyChatLimit,
  );
  return { lookups, chats, plan };
}
