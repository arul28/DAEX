import { ProviderHero } from "../ProviderHero";
import { providerBrand, providerThemeVars } from "../providerBrand";
import type { ProviderDescriptor } from "../types";
import type { AdeCloudTile } from "./adeCloudSignInModel";
import type { OpenProjectBinding } from "../../../../../shared/types";

const identity = (id: string) => id;

export function AdeCloudClaudePage({ descriptor, tile, accountPin }: {
  descriptor: ProviderDescriptor;
  tile: AdeCloudTile;
  accountPin: OpenProjectBinding | null;
}) {
  const brand = providerBrand(descriptor.id);
  return (
    <div className="ade-pv-provider" style={providerThemeVars(brand)} data-place="ade-cloud" data-provider="claude">
      <ProviderHero
        descriptor={descriptor}
        status={{ state: tile.state, label: tile.chipLabel, account: null }}
        version={null}
        pin={accountPin}
        modelLabel={identity}
        tagline={null}
        accountUsageOnly
      />
    </div>
  );
}
