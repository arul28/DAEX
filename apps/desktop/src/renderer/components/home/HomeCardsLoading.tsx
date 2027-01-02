/** Three quiet rows, as tall as the first page's real ones. */
export function RowsLoading() {
  return <div className="ade-home-rows-loading" aria-hidden><i /><i /><i /></div>;
}

/** One card of the new first page while it loads, in its own size. */
export function HomeCardLoading() {
  return <section className="kit-card ade-home-card" aria-busy><div className="kit-card-head" /><RowsLoading /></section>;
}

/** Both cards, while their code loads. */
export function SimpleHomeCardsLoading() {
  return <div className="ade-home-simple-cards"><HomeCardLoading /><HomeCardLoading /></div>;
}
