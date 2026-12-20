// Utility condivise per le Edge Functions FM Design Shop

export const CATALOG_URL =
  "https://scintillaanselmo0-cell.github.io/fm-design-catalogo/shop/shop-data/index.json";

export const SITE_OVERRIDES_URL =
  "https://scintillaanselmo0-cell.github.io/fm-design-catalogo/shop/shop-data/site-overrides.json";

export const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}

export function env(k: string): string {
  const v = Deno.env.get(k);
  if (!v) throw new Error(`Secret mancante: ${k}`);
  return v;
}

// Catalogo autoritativo: SKU -> { nome, prezzo (IVA incl.), stock, ... }
// Carica l'index pubblico del sito (fonte unica dei prezzi; MAI fidarsi del client).
// sup = fornitore ("activeshop" | "weelko" | ...); se assente si assume "activeshop".
// w   = peso in kg (presente sui prodotti ActiveShop; assente su Weelko) — usato per la spedizione.
export interface CatalogItem { k: string; n: string; p: number; s: number; i: string; b: string; sup?: string; w?: number; }
let _cache: { at: number; map: Map<string, CatalogItem> } | null = null;

// Spedizione Italia — tariffe REALI dell'account FM (calibrate via API ActiveShop), importi LORDI (IVA IT inclusa)
// per il PESO TOTALE di una spedizione (per fornitore). GLS International fino a 25kg, poi pallet Dachser.
// 0-2kg 7,32€ (6,00 netto) | 2.01-10kg 10,98€ (9,00) | 10.01-25kg 13,42€ (11,00) |
// Zona di spedizione dal CAP/provincia: nord-centro, sud, isole.
export function shipZone(postcode?: string, province?: string): "nord" | "sud" | "isole" {
  const prov = (province || "").toUpperCase().trim();
  const isole = new Set(["AG","CL","CT","EN","ME","PA","RG","SR","TP","CA","NU","OR","SS","SU","VS","CI","OG","OT"]);
  if (prov && isole.has(prov)) return "isole";
  const c = parseInt((postcode || "").trim().slice(0, 2), 10);
  if (!isNaN(c)) {
    if (c >= 7 && c <= 9) return "isole";    // Sardegna 07-09
    if (c >= 90 && c <= 98) return "isole";  // Sicilia 90-98
    if (c >= 64 && c <= 89) return "sud";    // Abruzzo/Molise/Campania/Puglia/Basilicata/Calabria
  }
  return "nord"; // Nord-Centro (00-63 e resto)
}

// Spedizione per ARTICOLO, a fasce di peso (kg) × zona. Tariffe calibrate sulle
// tariffe reali del corriere piu' economico. Il totale per fornitore e' la somma.
export function shipItemEur(kg: number, zone: "nord" | "sud" | "isole"): number {
  const bands: Record<string, Array<[number, number]>> = {
    nord:  [[10, 12], [25, 20], [45, 40], [65, 90], [90, 180], [130, 230]],
    sud:   [[10, 14], [25, 25], [45, 45], [65, 150], [90, 310], [130, 390]],
    isole: [[10, 22], [25, 45], [45, 75], [65, 175], [90, 335], [130, 430]],
  };
  const extra: Record<string, number> = { nord: 2.5, sud: 4, isole: 4.5 };
  const T = bands[zone];
  for (const [maxKg, price] of T) if (kg <= maxKg) return price;
  const last = T[T.length - 1];
  return last[1] + Math.ceil(kg - 130) * extra[zone];
}

// ActiveShop (Polonia): spedizione per ARTICOLO a FASCE DI PESO, tariffa UNICA NAZIONALE
// (misurata reale: identica per nord/sud/isole). GLS fino a ~25kg, poi Dachser.
export function shipActiveEur(kg: number): number {
  if (kg <= 2) return 8;
  if (kg <= 10) return 11;
  if (kg <= 25) return 14;
  if (kg <= 45) return 62;
  if (kg <= 75) return 125;
  if (kg <= 110) return 248;
  return 248 + Math.ceil(kg - 110) * 4;
}

export async function loadCatalog(): Promise<Map<string, CatalogItem>> {
  if (_cache && Date.now() - _cache.at < 5 * 60_000) return _cache.map;
  const res = await fetch(CATALOG_URL, { headers: { "cache-control": "no-cache" } });
  if (!res.ok) throw new Error(`Catalogo non raggiungibile: ${res.status}`);
  const arr = await res.json() as CatalogItem[];
  // Prezzi SITO: site-overrides.json (prezzo listino -10%, tranne <=20€). L'importo addebitato segue questo file.
  let siteOv: Record<string, number> = {};
  try {
    const r2 = await fetch(SITE_OVERRIDES_URL, { headers: { "cache-control": "no-cache" } });
    if (r2.ok) siteOv = await r2.json() as Record<string, number>;
  } catch (_) { /* fallback: prezzo da catalogo */ }
  for (const x of arr) { const o = siteOv[String(x.k)]; if (o != null) x.p = o; }
  const map = new Map(arr.map((x) => [String(x.k), x]));
  _cache = { at: Date.now(), map };
  return map;
}

// Numero ordine leggibile: FMD-AAAA-<timestamp base36>
export function makeExternalNumber(): string {
  const y = new Date().getFullYear();
  const t = Date.now().toString(36).toUpperCase().slice(-6);
  return `FMD-${y}-${t}`;
}
