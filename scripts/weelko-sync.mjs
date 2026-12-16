#!/usr/bin/env node
/**
 * Sincronizzazione catalogo Weelko -> shop statico FM Design.
 *
 * Modalità (env SYNC_MODE):
 *   review  -> scarica tutto e scrive solo il file di revisione CSV (NON tocca il catalogo live)
 *   apply   -> aggiorna index.json + cat/*.json sostituendo i prodotti Weelko (sup=weelko)
 *
 * Gate di sicurezza: in modalità "apply" NON va live finché non esiste il file
 *   shop/shop-data/.weelko-live  (altrimenti forza "review").
 *
 * Prezzo di vendita sito = price_retail (PVP consigliato Weelko) * 1.22 (IVA 22%).
 * Fallback se manca il retail: price_dealer * 1.9 (lordo).
 *
 * Secret richiesti: WEELKO_EMAIL, WEELKO_PASSWORD.
 * Ambiente consultazione: prod.
 */

import fs from "fs";
import path from "path";

const BASE = "https://api.weelko.com/";
const ENVIRONMENT = "prod";
const DATA = "shop/shop-data";
const CAT = `${DATA}/cat`;
// I file con i COSTI (cache dettaglio + CSV di revisione) stanno FUORI dal repo pubblico
// (cartella .weelko/ ignorata da git). Nel repo finiscono solo i prezzi di VENDITA.
const CACHE_FILE = `.weelko/cache.json`;
const REVIEW_FILE = `.weelko/review.csv`;
// Override manuali per-prodotto (nel repo, niente costi): chiave=reference, campi opzionali
//   nameSuffix (aggiunto al nome), note (aggiunta in fondo alla descrizione),
//   cat+cs (forza il reparto), hide (true per nascondere il prodotto).
const OVERRIDES_FILE = `${DATA}/weelko-overrides.json`;
// Flag marcatore (vuoto, nessun costo): sta nel repo e abilita la modalità apply live.
const LIVE_FLAG = `${DATA}/.weelko-live`;

const IVA = 1.22;              // retail -> prezzo lordo
const FALLBACK_DEALER = 1.9;   // se manca retail: costo * 1.9 (lordo)
const WEELKO_DISCOUNT = 0.15;  // sconto applicato a tutti i prezzi Weelko (-15%)
const DETAIL_CONCURRENCY = 6;

const EMAIL = process.env.WEELKO_EMAIL;
const PASSWORD = process.env.WEELKO_PASSWORD;
let MODE = (process.env.SYNC_MODE || "review").trim();

if (!EMAIL || !PASSWORD) {
  console.error("ERRORE: WEELKO_EMAIL / WEELKO_PASSWORD non impostati (secret GitHub).");
  process.exit(1);
}
if (MODE === "apply" && !fs.existsSync(LIVE_FLAG)) {
  console.log(`[gate] manca ${LIVE_FLAG}: forzo modalità review (niente modifiche live).`);
  MODE = "review";
}
console.log(`[weelko-sync] modalità=${MODE} env=${ENVIRONMENT}`);

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const low = (s) => (s || "").toString().toLowerCase();

// ---- mappatura categoria ufficiale Weelko -> reparto shop (riempita dopo aver visto le categorie reali) ----
const WEELKO_CAT_MAP = [
  // [regex sulla categoria Weelko (display_name, minuscolo), nome reparto, slug] — prima corrispondenza vince
  [/spare part|spare parts|ricambi/, "Ricambi e accessori", "ricambi-e-accessori"],
  [/myjnie|wash/, "Poltrone lavaggio", "poltrone-lavaggio"],
  [/barber chair/, "Poltrone barber", "poltrone-barber"],
  [/styling chair/, "Poltrone da parrucchiere", "poltrone-parrucchiere"],
  [/razor|clipper/, "Styling e ferri", "styling-e-ferri"],
  [/straightener/, "Styling e ferri", "styling-e-ferri"],
  [/dryer/, "Caschi e asciugatura", "caschi-e-asciugatura"],
  [/trolley/, "Carrelli e sgabelli", "carrelli-e-sgabelli"],
  [/stool/, "Carrelli e sgabelli", "carrelli-e-sgabelli"],
  [/bed/, "SPA e lettini", "spa-e-lettini"],
  [/waiting|desk/, "Mobili e reception", "mobili-e-reception"],
  [/styling unit/, "Mobili e reception", "mobili-e-reception"],
  [/mirror/, "Mobili e reception", "mobili-e-reception"],
  [/medical|pressotherapy|cryotherapy|red light|ultrasound|hyperbaric/, "Apparecchi estetici", "apparecchi-estetici"],
  [/accessor/, "Accessori", "accessori"],
];
function fromWeelkoCat(wcat) {
  const s = low(wcat);
  for (const [re, c, cs] of WEELKO_CAT_MAP) if (re.test(s)) return { c, cs };
  return null;
}

// ---- classificazione nelle nuove sezioni (coerente con lo shop) ----
function classify(name, wcat) {
  const byCat = wcat ? fromWeelkoCat(wcat) : null;
  if (byCat) return byCat;
  const s = low(name);
  const R = (c, cs) => ({ c, cs });
  if (/tatuagg|pro ink/.test(s)) return R("Attrezzatura studio tatuaggi", "attrezzatura-studio-tatuaggi");
  if (/lavatesta|lavaggio|lavabo|bacinella|shampoo/.test(s)) return R("Poltrone lavaggio", "poltrone-lavaggio");
  if (/barbier|barber/.test(s)) return R("Poltrone barber", "poltrone-barber");
  if (/poltrona/.test(s) && /parrucchier/.test(s)) return R("Poltrone da parrucchiere", "poltrone-parrucchiere");
  if (/sgabello|poggiapiedi|carrello/.test(s)) return R("Carrelli e sgabelli", "carrelli-e-sgabelli");
  if (/lettino|spa|massaggi|idromassaggio|vaschetta|pedicure/.test(s)) return R("SPA e lettini", "spa-e-lettini");
  if (/poltrona/.test(s) && /estetic/.test(s)) return R("Poltrone estetiche", "poltrone-estetiche");
  if (/casco|asciugacapelli|infrazon|climazon|sauna per capelli|vaporizzatore|phon/.test(s)) return R("Caschi e asciugatura", "caschi-e-asciugatura");
  if (/piastra|tagliacapelli|rifinitore|rasoio|arricciacapelli|clipper|regolabarba/.test(s)) return R("Styling e ferri", "styling-e-ferri");
  if (/reception|consolle|mobile|mobili|specchio|cassettiera|banco|armadio|vetrina|tavolino/.test(s)) return R("Mobili e reception", "mobili-e-reception");
  if (/poltrona|sedia/.test(s)) return R("Poltrone estetiche", "poltrone-estetiche");
  // Weelko è attrezzatura estetica: default agli apparecchi estetici, non ad Accessori
  return R("Apparecchi estetici", "apparecchi-estetici");
}

async function api(action, token, params = {}, { method = "GET", body = null } = {}) {
  const u = new URL(BASE);
  u.searchParams.set("env", ENVIRONMENT);
  u.searchParams.set("action", action);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) u.searchParams.set(k, v);
  const headers = {};
  if (token) headers["Authorization"] = `Bearer ${token}`;
  if (body) headers["Content-Type"] = "application/json";
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const res = await fetch(u, { method, headers, body: body ? JSON.stringify(body) : undefined });
      const txt = await res.text();
      let json; try { json = JSON.parse(txt); } catch { json = { success: false, message: txt.slice(0, 200) }; }
      if (res.ok && json.success !== false) return json;
      if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status}`);
      throw new Error(`${action} fallito: ${json.message || res.status}`);
    } catch (e) {
      if (attempt === 4) throw e;
      await new Promise((r) => setTimeout(r, attempt * 1500));
    }
  }
}

async function login() {
  const j = await api("login", null, { auth: "v2" }, { method: "POST", body: { email: EMAIL, password: PASSWORD } });
  const token = j.data && j.data.token;
  if (!token) throw new Error("login: token mancante");
  console.log(`[login] ok, partner=${JSON.stringify(j.data.user && j.data.user.partner_id)}`);
  return token;
}

// scarica tutte le pagine di un endpoint che ritorna data.{total,products}
async function pagedProducts(action, token, extra = {}) {
  const out = [];
  let offset = 0; const limit = 4000;
  while (true) {
    const j = await api(action, token, { ...extra, limit, offset });
    const d = j.data || {};
    const arr = d.products || [];
    out.push(...arr);
    const total = d.total || arr.length;
    offset += arr.length;
    if (arr.length === 0 || offset >= total) break;
    if (offset > 100000) break;
  }
  return out;
}

async function productDetail(ref, token) {
  const j = await api("product_detail", token, { reference: ref, lang: "it" });
  return (j.data && j.data.product) || null;
}

async function mapLimit(items, limit, fn) {
  const res = new Array(items.length);
  let i = 0;
  async function worker() { while (i < items.length) { const idx = i++; res[idx] = await fn(items[idx], idx); } }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return res;
}

function loadJSON(p, fallback) { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return fallback; } }
function writeJSON(p, obj) { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(obj)); }

function priceFrom(retail, dealer) {
  const disc = 1 - WEELKO_DISCOUNT;
  if (retail && retail > 0) { const full = round2(retail * IVA); return { price: round2(full * disc), full, basis: "retail+IVA -15%" }; }
  if (dealer && dealer > 0) { const full = round2(dealer * FALLBACK_DEALER); return { price: round2(full * disc), full, basis: "dealer*1.9 -15% (no retail)" }; }
  return { price: 0, full: 0, basis: "n/d" };
}

async function main() {
  const token = await login();

  // 1) elenco varianti + prezzi dealer + stock (bulk)
  const products = await pagedProducts("products", token);
  const prices = await pagedProducts("products_prices", token);
  const stock = await pagedProducts("products_stock", token);
  console.log(`[fetch] products=${products.length} prices=${prices.length} stock=${stock.length}`);

  const dealerByRef = new Map(prices.map((p) => [p.reference, p.price]));
  const stockByRef = new Map(stock.map((s) => [s.reference, s.qty_available]));

  // 2) cache dettaglio (nome/foto/retail/peso/categoria) per non richiamare product_detail ogni volta
  const cache = loadJSON(CACHE_FILE, {});
  const refs = products.map((p) => p.reference).filter(Boolean);

  // rifai il dettaglio solo per ref nuovi o con costo dealer cambiato
  const toFetch = refs.filter((ref) => {
    const c = cache[ref];
    if (!c) return true;
    if (!("wcat" in c)) return true; // manca la categoria ufficiale Weelko: rifai il dettaglio
    if (!c.imgs || !c.imgs.length) return true; // senza immagine: riprova (fallback variante/sito)
    const d = dealerByRef.get(ref);
    return c.dealer !== d;
  });
  console.log(`[detail] da aggiornare: ${toFetch.length}/${refs.length}`);

  await mapLimit(toFetch, DETAIL_CONCURRENCY, async (ref) => {
    try {
      const d = await productDetail(ref, token);
      if (!d) return;
      const wcat = (d.categories || []).map((c) => c.display_name || c.name).join(" | ");
      const cls = classify(d.name, wcat);
      // immagini: variante -> fallback a una variante sorella -> fallback all'immagine prodotto dal sito
      let imgs = [d.primary_image, ...(d.images || [])].filter(Boolean);
      if (!imgs.length) {
        for (const v of (d.other_variants || [])) { if (v.images && v.images.length) { imgs = [v.images[0]]; break; } }
      }
      // nessun web/image: Odoo restituisce un segnaposto generico. Meglio nessuna immagine
      // -> la card mostra il placeholder pulito "FM DESIGN".
      cache[ref] = {
        id: d.id,
        name: d.name,
        brand: d.brand || "Weelko",
        imgs,
        retail: d.price_retail || 0,
        dealer: dealerByRef.get(ref) ?? (d.price_dealer || 0),
        weight: (d.dimensions && d.dimensions.weight) || 0,
        ean: d.barcode || "",
        desc: d.description_sale || d.short_description || d.description || "",
        wcat,
        cat: cls.c,
        cs: cls.cs,
      };
    } catch (e) { console.warn(`[detail] ${ref}: ${e.message}`); }
  });

  // tieni in cache solo i ref ancora presenti nel catalogo
  for (const ref of Object.keys(cache)) if (!refs.includes(ref)) delete cache[ref];
  writeJSON(CACHE_FILE, cache);

  // 3) costruisci le schede Weelko (index + dettaglio)
  const overrides = loadJSON(OVERRIDES_FILE, {});
  const idxEntries = [];
  const detailEntries = [];
  const review = [["reference", "nome", "categoria_shop", "categoria_weelko", "costo_dealer", "pvp_retail", "prezzo_sito_IVA_incl", "base", "stock"]];
  for (const ref of refs) {
    const c = cache[ref];
    if (!c) continue;
    const ov = overrides[ref] || {};
    if (ov.hide) continue; // prodotto nascosto dal catalogo
    let name = ov.name || c.name;
    if (ov.nameSuffix) name = `${name} ${ov.nameSuffix}`;
    let desc = c.desc || "";
    if (ov.note) desc += `<p><strong>Nota FM:</strong> ${ov.note}</p>`;
    const cat = ov.cat || c.cat;
    const cs = ov.cs || c.cs;
    const dealer = dealerByRef.get(ref) ?? c.dealer ?? 0;
    const { price, full, basis } = priceFrom(c.retail, dealer);
    const qty = Math.max(0, Math.floor(Number(stockByRef.get(ref) ?? 0)));
    idxEntries.push({ k: ref, n: name, b: c.brand, p: price, pf: full, i: c.imgs[0] || "", s: qty, c: cat, cs, sup: "weelko", w: c.weight });
    detailEntries.push({ k: ref, n: name, b: c.brand, p: price, pf: full, s: qty, imgs: c.imgs, d: desc, cat, w: c.weight, ean: c.ean });
    review.push([ref, `"${(name || "").replace(/"/g, "'")}"`, cat, `"${(c.wcat || "").replace(/"/g, "'")}"`, dealer, c.retail, price, basis, qty]);
  }
  console.log(`[build] schede Weelko: ${idxEntries.length}`);

  // log categorie ufficiali Weelko (per costruire la mappatura verso i reparti)
  const wc = {};
  for (const ref of refs) { const c = cache[ref]; if (!c) continue; const k = c.wcat || "(vuota)"; wc[k] = (wc[k] || 0) + 1; }
  console.log("[weelko-cat] categorie ufficiali Weelko (conteggio):");
  for (const [k, v] of Object.entries(wc).sort((a, b) => b[1] - a[1])) console.log(`  ${v}\t${k}`);

  // file di revisione sempre scritto
  fs.writeFileSync(REVIEW_FILE, review.map((r) => r.join(",")).join("\n"));
  console.log(`[review] scritto ${REVIEW_FILE}`);

  if (MODE !== "apply") {
    console.log("[review] modalità review: catalogo live NON modificato.");
    return;
  }

  // 4) APPLY: merge nel catalogo (sostituisci i prodotti sup=weelko)
  const index = loadJSON(`${DATA}/index.json`, []);
  const weelkoKeys = new Set(index.filter((x) => x.sup === "weelko").map((x) => String(x.k)));

  // dizionario dettaglio da tutti i cat, togliendo i weelko esistenti
  const detailMap = {};
  for (const f of fs.readdirSync(CAT)) {
    if (!f.endsWith(".json")) continue;
    for (const o of loadJSON(path.join(CAT, f), [])) {
      if (weelkoKeys.has(String(o.k))) continue;
      detailMap[String(o.k)] = o;
    }
  }
  // nuovo index = non-weelko + nuovi weelko
  const newIndex = index.filter((x) => x.sup !== "weelko").concat(idxEntries);
  for (const d of detailEntries) detailMap[String(d.k)] = d;

  // rigenera tutti i cat/*.json per slug corrente
  const bycs = {};
  for (const x of newIndex) {
    const dd = detailMap[String(x.k)] || { k: x.k, n: x.n, b: x.b, p: x.p, s: x.s, imgs: x.i ? [x.i] : [], d: "", cat: x.c };
    (bycs[x.cs] ||= []).push(dd);
  }
  for (const f of fs.readdirSync(CAT)) if (f.endsWith(".json")) fs.unlinkSync(path.join(CAT, f));
  for (const [cs, arr] of Object.entries(bycs)) writeJSON(path.join(CAT, `${cs}.json`), arr);
  writeJSON(`${DATA}/index.json`, newIndex);
  console.log(`[apply] catalogo aggiornato: ${newIndex.length} prodotti totali, ${idxEntries.length} Weelko.`);
}

main().catch((e) => { console.error("SYNC FALLITO:", e.message); process.exit(1); });
