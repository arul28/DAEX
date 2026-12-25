import { formatCount, type PricingSize } from "../../lib/cloudPricing";
import { adPriceRuleLines, hourPriceOf, type LivePricing, type Machine } from "../../lib/pricingView";
import { MachineMark } from "./MachineMark";

/** `per` stands right after the value; `note` is the line under it. */
type Rate = { value: string; per?: string; note?: string };
type Row = { id: string; kind: Machine["kind"]; step?: number; name: string; specs: string[]; more: string[]; rates: Rate[] };

/** "4 CPUs · 8 GB · Full VM · Docker, Android"; a phone leaves out `more` when something stands before it. */
function Specs({ specs, more }: { specs: string[]; more: string[] }) {
  if (!specs.length) return more.length ? <span>{more.join(" · ")}</span> : null;
  return (
    <span>
      {specs.join(" · ")}
      {more.length ? <i> · {more.join(" · ")}</i> : null}
    </span>
  );
}

/** Every machine's exact rate: with ads and with no ads where the visitor's country has ads, else one column. */
export function MachineRates({ pricing }: { pricing: LivePricing }) {
  const { full, withAds } = pricing;
  const views = withAds ? [withAds, full] : [full];
  const columns = withAds ? ["With ads", "No ads"] : ["Credits"];
  /** By the hour, bare as its table's head says; by the minute, with its unit and its hour, so it never reads as an hour's price. */
  const rate = (machine: Machine): Rate => machine.per === "minute"
    ? { value: formatCount(machine.price.now), per: "/ min", note: `(${formatCount(hourPriceOf(machine))}/h)` }
    : { value: formatCount(machine.price.now) };
  const linuxRow = (size: PricingSize, step: number, split: boolean): Row => {
    const shape = [`${size.cpu} CPUs`, `${size.memoryGb} GB`];
    return {
      id: size.id,
      kind: "linux",
      step,
      // Two lists of sizes go by CPU and memory, where most have no other name.
      name: split ? shape.join(" · ") : size.label,
      specs: split ? (size.named ? [size.label] : []) : [...shape, ...(size.full ? ["Full VM"] : [])],
      more: size.full ? ["Docker, Android"] : [],
      rates: views.map((view): Rate => {
        const machine = view.machines.find((item) => item.id === size.id);
        if (machine) return rate(machine);
        // Small is free on paid plans; only the Free plan pays for it, and only with no ads.
        return view.freeSmall.now > 0 ? { value: formatCount(view.freeSmall.now), note: "Free on paid\u00a0plans" } : { value: "Free" };
      }),
    };
  };
  const split = full.linux.length > 1;
  const groups = [
    ...full.linux.map((group) => ({
      id: group.id as string,
      title: group.title,
      unit: "per hour",
      rows: group.sizes.map((size, step) => linuxRow(size, step, split)),
    })),
    {
      id: "apple",
      title: full.mac ? "Mac & iPhone" : "iPhone",
      unit: "per minute",
      rows: full.machines.flatMap((machine): Row[] => {
        if (machine.kind === "linux") return [];
        const mac = machine.kind === "mac";
        const [cpu, memory, ...more] = machine.specs.split(", ");
        return [{
          id: machine.id,
          kind: machine.kind,
          name: mac ? "Cloud Mac" : "Cloud iPhone",
          specs: mac ? [cpu!, memory!] : [machine.name],
          more: mac ? more : [],
          rates: views.map((view) => rate(view.machines.find((item) => item.id === machine.id) ?? machine)),
        }];
      }),
    },
  ];
  return (
    <section className="machine-rates" aria-labelledby="machine-rates">
      <header>
        <h2 id="machine-rates">Machine rates</h2>
        <p>Credits each machine uses while awake.</p>
      </header>
      <div className="machine-rates-cards" data-split={split || undefined}>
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
                        <MachineMark kind={row.kind} step={row.step} />
                        <b>{row.name}</b>
                        <Specs specs={row.specs} more={row.more} />
                      </span>
                    </th>
                    {row.rates.map((rate, index) => (
                      <td key={columns[index]}>
                        {rate.value}
                        {rate.per ? <span> {rate.per}</span> : null}
                        {rate.note ? <small>{rate.note}</small> : null}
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
