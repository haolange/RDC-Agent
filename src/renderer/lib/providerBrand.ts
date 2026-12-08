import presentation from '@shared/provider-catalog/manifests/presentation.json';

const families = new Map(presentation.families.flatMap((family) => family.ids.map((id) => [id, family] as const)));
const brands = new Map(Object.entries(presentation.brands));

export function providerBrand(id: string): string | undefined {
  return brands.get(id) ?? families.get(id)?.brand;
}
