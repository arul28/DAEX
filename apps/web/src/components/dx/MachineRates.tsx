import { PRICING_SIZES, SMALL_SIZE, formatCount } from "../../lib/cloudPricing";
import { adPriceRuleLines, type LivePricing, type Machine } from "../../lib/pricingView";
import { MachineMark } from "./MachineMark";

type Rate = { value: string; note?: string };
type Row = { id: string; kind: Machine["kind"]; name: string; specs: string; rates: Rate[] };

/** "4 CPUs · 8 GB · Full VM · Docker, Android"; a phone leaves out what comes after the size and "Full VM". */
function Specs({ specs, vm }: { specs: string; vm: boolean }) {
  const [cpu, memory, ...more] = specs.split(", ");
  return (
    <span>
      {[cpu, memory, vm ? "Full VM" : null].filter(Boolean).join(" · ")}
      {more.length ? <i> · {more.join(" · ").replace(" and ", ", ")}</i> : null}
    </span>
  );
}

/** Every machine's exact rate: with ads and with no ads where the visitor's country has ads, else one column. */
export function MachineRates({ pricing }: { pricing: LivePricing }) {
  const { full, withAds } = pricing;
  const views = withAds ? [withAds, full] : [full];
  const columns = withAds ? ["With ads", "No ads"] : ["Credits"];
  const machines: Row[] = full.machines.map((machine, index) => ({
    id: machine.id,
    kind: machine.kind,
    name:
      machine.kind === "mac"
        ? "Cloud Mac"
        : machine.kind === "iphone"
          ? "Cloud iPhone"
          : (PRICING_SIZES.find((size) => size.id === machine.id)?.label ?? machine.name),
    specs: machine.kind === "iphone" ? machine.name : machine.specs,
    rates: views.map((view) => ({ value: formatCount((view.machines[index] ?? machine).price.now) })),
  }));
  // Small is free on paid plans; only the Free plan pays for it, and only with no ads.
  const small: Row = {
    id: SMALL_SIZE.id,
    kind: "linux",
    name: SMALL_SIZE.label,
    specs: SMALL_SIZE.specs,
    rates: views.map((view) => ({
      value: "Free",
      note: view.freeSmall.now > 0 ? `${formatCount(view.freeSmall.now)} on Free` : undefined,
    })),
  };
  const groups = [
    { id: "linux", title: "Linux", unit: "per hour", rows: [small, ...machines.filter((row) => row.kind === "linux")] },
    { id: "apple", title: full.mac ? "Mac & iPhone" : "iPhone", unit: "per minute", rows: machines.filter((row) => row.kind !== "linux") },
  ];
  return (
    <section className="machine-rates" aria-labelledby="machine-rates">
      <header>
        <h2 id="machine-rates">Machine rates</h2>
        <p>Credits each machine uses while awake.</p>
      </header>
      <div className="machine-rates-cards">
        {groups.map((group) => (
          <div key={group.id} data-group={group.id}>
            <table>
              <thead>
                <tr>
                  <th scope="col">
                    {group.title} <small>{group.unit}</small>
                  </th>
                  {columns.map((column) => (
                    <th key={column} scope="col">
                      {column}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {group.rows.map((row) => (
                  <tr key={row.id}>
                    <th scope="row">
                      <span className="machine-rates-name">
                        <MachineMark kind={row.kind} size={row.id} />
                        <b>{row.name}</b>
                        <Specs specs={row.specs} vm={PRICING_SIZES.some((size) => size.id === row.id && size.full)} />
                      </span>
                    </th>
                    {row.rates.map((rate, index) => (
                      <td key={columns[index]}>
                        {rate.value}
                        {rate.note ? <small>{rate.note}<i> plan</i></small> : null}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ))}
      </div>
      {withAds?.ads ? (
        <p>
          {adPriceRuleLines(withAds.ads).map((line) => (
            <span key={line}>{line} </span>
          ))}
        </p>
      ) : null}
    </section>
  );
}
