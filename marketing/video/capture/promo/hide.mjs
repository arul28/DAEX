/** Extra hide rules for promo captures. Credits, usage, emails and update banners stay off camera. */
export const PROMO_HIDE = [
  { text: "^A newer version", up: "fixed" },
  { text: "^Studio Mac recovered", up: "fixed" },
  { text: "^Suggestion", up: "fixed" },
  { text: "^Send work to", up: "fixed" },
  { text: "^Import your chats", up: "pill" },
  { text: "Couldn.t refresh", up: "row" },
  { text: "credits", up: "self" },
  { text: "% left", up: "self" },
];

export const PROMO_CSS = `
  [data-video-promo-hide] { visibility: hidden !important; }
`;
