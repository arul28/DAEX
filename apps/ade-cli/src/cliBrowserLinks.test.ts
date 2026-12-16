import { expect, it } from "vitest";
import { formatBrowserObservation, formatAppControlObservation } from "./cliObservationFormat";

it("shows later link destinations without disclosing URL credentials, tokens or fragments", () => {
  const elements = Array.from({ length: 20 }, (_, index) => ({
    index, tagName: "a", href: "https://user:secret@news.example/item?id=" + index + "&token=secret#secret",
  }));
  for (const format of [formatBrowserObservation, formatAppControlObservation]) {
    const result = format({ dom: { elements } });
    expect(result).toContain("news.example/item?id=19");
    expect(result).not.toContain("secret");
  }
});
