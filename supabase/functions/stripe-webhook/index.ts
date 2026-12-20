/**
 * stripe-webhook — riceve gli eventi Stripe.
 * Su 'checkout.session.completed': segna l'ordine PAGATO, genera l'XML EasyFatt,
 * invia l'email di conferma. L'invio ad ActiveShop resta MANUALE (vedi submit-to-supplier)
 * finché SUBMIT_AUTO non è "true" (default: spento, per sicurezza — niente ordini reali nei test).
 *
 * Secret:
 *   STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET
 *   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY   (automatici)
 *
 * Stripe Connect (direct charges): quando FM è onboardato, l'evento checkout.session.completed
 * arriva DAL connected account (event.account = acct_... di FM). Serve quindi un endpoint webhook
 * di tipo "Connect" sulla piattaforma, e STRIPE_WEBHOOK_SECRET dev'essere il signing secret DI QUEL
 * endpoint. La sessione porta i metadata (order_id, external_number, platform_fee_eur) → nessuna
 * chiamata extra a Stripe, il resto della logica resta identico.
 *   RESEND_API_KEY        (per email; opzionale)
 *   ADMIN_EMAIL           (dove ricevi la notifica ordine)
 *   SHOP_FROM             (mittente verificato su Resend per le email AI CLIENTI; se assente, email cliente disattivata)
 *   SUBMIT_AUTO           ("true" per inviare automaticamente ad ActiveShop; default spento)
 *
 * Multi-fornitore: ogni prodotto del catalogo ha un campo "sup" (default "activeshop").
 * L'email all'admin elenca i prodotti DIVISI per fornitore; l'inoltro automatico tocca
 * solo gli articoli ActiveShop; gli altri (es. Weelko) restano da ordinare a mano.
 */
import Stripe from "https://esm.sh/stripe@17.5.0?target=deno";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.47.10?target=deno";
import { env, loadCatalog, type CatalogItem } from "../_shared/util.ts";
import { buildEasyfattXml, EasyfattRow } from "../_shared/easyfatt.ts";

Deno.serve(async (req) => {
  const sig = req.headers.get("stripe-signature");
  if (!sig) return new Response("no signature", { status: 400 });

  const stripe = new Stripe(env("STRIPE_SECRET_KEY"), { apiVersion: "2024-12-18.acacia" });
  const supa = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"));

  let event: Stripe.Event;
  const raw = await req.text();
  try {
    event = await stripe.webhooks.constructEventAsync(raw, sig, env("STRIPE_WEBHOOK_SECRET"));
  } catch (e) {
    console.error("Firma webhook non valida:", e);
    return new Response("bad signature", { status: 400 });
  }

  // Idempotenza: se già visto, esci
  const { error: dupErr } = await supa.from("webhook_events")
    .insert({ id: event.id, type: event.type });
  if (dupErr) return new Response("ok (duplicato)", { status: 200 });

  if (event.type === "checkout.session.completed") {
    const session = event.data.object as Stripe.Checkout.Session;
    const orderId = session.metadata?.order_id;
    const platformFee = session.metadata?.platform_fee_eur; // commissione piattaforma (solo se Connect attivo)
    if (orderId) {
      await supa.from("orders").update({
        status: "paid",
        paid_at: new Date().toISOString(),
        stripe_payment_intent: String(session.payment_intent ?? ""),
      }).eq("id", orderId);

      // Carica ordine + righe per EasyFatt / email
      const { data: order } = await supa.from("orders").select("*").eq("id", orderId).single();
      const { data: items } = await supa.from("order_items").select("*").eq("order_id", orderId);

      if (order && items) {
        // ===== Fornitori: raggruppa gli articoli per fornitore (campo "sup" del catalogo; default ActiveShop) =====
        let catalog: Map<string, CatalogItem> | null = null;
        try { catalog = await loadCatalog(); }
        catch (e) { console.error("Catalogo non caricato (fornitore=default ActiveShop):", e); }
        const SUPPLIERS: Record<string, { name: string; mode: "auto" | "manual" }> = {
          activeshop: { name: "ActiveShop", mode: "auto" },
          weelko: { name: "Weelko", mode: "manual" },
        };
        const supOf = (sku: string): string => {
          const s = catalog?.get(String(sku))?.sup;
          return s && SUPPLIERS[s] ? s : "activeshop";
        };
        const groups = new Map<string, any[]>();
        for (const it of items) {
          const s = supOf(it.sku);
          if (!groups.has(s)) groups.set(s, []);
          groups.get(s)!.push(it);
        }
        const supplierKeys = [...groups.keys()];
        const nShipments = supplierKeys.length;

        // XML EasyFatt (I = fattura se richiesta, C = corrispettivo) — documento fiscale COMPLETO (tutti i fornitori)
        const rows: EasyfattRow[] = items.map((it) => ({
          code: it.sku, description: it.name, qty: it.qty,
          price: Number(it.unit_price_eur), vatPercent: 22,
        }));
        const xml = buildEasyfattXml({
          documentType: order.wants_invoice ? "I" : "C",
          date: new Date().toISOString().slice(0, 10),
          customerName: order.company_name ||
            [order.customer_first, order.customer_last].filter(Boolean).join(" ") || order.customer_email,
          customerAddress: order.ship_street, customerPostcode: order.ship_postcode,
          customerCity: order.ship_city, customerProvince: order.ship_province,
          customerCountry: order.ship_country, customerVat: order.vat_number,
          customerTaxCode: order.tax_code, customerEmail: order.customer_email,
          customerSdi: order.sdi_code, customerPec: order.pec,
          rows, shippingCost: Number(order.shipping_eur), shippingVatPercent: 22,
          externalNumber: order.external_number,
        });
        // Salva l'XML come nota (recupero manuale) — in futuro: upload su Storage / invio a EasyFatt
        await supa.from("orders").update({ notes: xml }).eq("id", orderId);

        // ===== Email ADMIN (Resend): articoli DIVISI per fornitore + XML allegato =====
        const resendKey = Deno.env.get("RESEND_API_KEY");
        const adminEmail = Deno.env.get("ADMIN_EMAIL");
        if (resendKey && adminEmail) {
          // --- helper per l'email HTML (brand FM Design: nero/oro, spigoli vivi) ---
          const esc = (v: unknown) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
          const eur = (n: unknown) => Number(n).toFixed(2).replace(".", ",") + " \u20AC";
          const SUP_UI: Record<"auto" | "manual", { color: string; badge: string }> = {
            auto: { color: "#2e7d4f", badge: "INOLTRO AUTOMATICO" },
            manual: { color: "#a23a2a", badge: "DA ORDINARE A MANO" },
          };

          // versione TESTO (fallback per client senza HTML)
          const sections = supplierKeys.map((s) => {
            const meta = SUPPLIERS[s];
            const head = meta.mode === "auto"
              ? `=== ${meta.name} — INOLTRO AUTOMATICO AL FORNITORE (nessuna azione) ===`
              : `=== ${meta.name} — DA ORDINARE A MANO su ${meta.name}, spedizione al cliente ===`;
            const body = groups.get(s)!.map((i) => `   ${i.qty}x ${i.name} (${i.sku})`).join("\n");
            return `${head}\n${body}`;
          }).join("\n\n");
          const mixNote = nShipments > 1
            ? `\n\n/!\\ ORDINE MISTO: ${nShipments} fornitori -> ${nShipments} spedizioni separate al cliente.`
            : "";
          // base64 UTF-8 sicuro dell'XML da allegare
          const bytes = new TextEncoder().encode(xml);
          let bin = "";
          for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
          const xmlB64 = btoa(bin);
          const docLabel = order.wants_invoice ? "fattura" : "corrispettivo";
          const fRow = (l: string, v: string) => v ? `<tr><td style="font:400 12px Arial,Helvetica,sans-serif;color:#8a6d35;padding:3px 16px 3px 0;white-space:nowrap;vertical-align:top;">${l}</td><td style="font:700 13px Arial,Helvetica,sans-serif;color:#111;padding:3px 0;">${esc(v)}</td></tr>` : "";
          const fName = [order.customer_first, order.customer_last].filter(Boolean).join(" ");
          const fatturaBlock = order.wants_invoice ? `<tr><td style="padding:16px 24px 0;"><table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="border-collapse:collapse;background:#fbf3e2;border:2px solid #c8a96e;"><tr><td style="padding:15px 18px;"><div style="font:800 15px Arial,Helvetica,sans-serif;letter-spacing:.5px;color:#8a6d35;text-transform:uppercase;">&#128203; Il cliente ha richiesto la FATTURA</div><div style="font:400 12px Arial,Helvetica,sans-serif;color:#9a7b3f;margin-top:2px;">Dati per l'emissione in EasyFatt</div><table cellpadding="0" cellspacing="0" role="presentation" style="border-collapse:collapse;margin-top:11px;">${fRow("Ragione sociale", order.company_name)}${fRow("P.IVA", order.vat_number)}${fRow("Codice Fiscale", order.tax_code)}${fRow("Codice SDI", order.sdi_code)}${fRow("PEC", order.pec)}${fRow("Intestatario", fName)}${fRow("Email", order.customer_email)}</table></td></tr></table></td></tr>` : "";
          const fatturaText = order.wants_invoice ? `\n===== FATTURA RICHIESTA =====\n${[["Ragione sociale", order.company_name], ["P.IVA", order.vat_number], ["Codice Fiscale", order.tax_code], ["Codice SDI", order.sdi_code], ["PEC", order.pec], ["Intestatario", fName]].filter(([, v]) => v).map(([l, v]) => `  ${l}: ${v}`).join("\n")}\n=============================\n` : "";

          // versione HTML brandizzata (header nero + fascia oro; card fornitore colorate)
          const supplierCards = supplierKeys.map((s) => {
            const meta = SUPPLIERS[s];
            const ui = SUP_UI[meta.mode];
            const sub = meta.mode === "auto"
              ? "Nessuna azione: l'ordine viene inoltrato in automatico al fornitore."
              : `Da ordinare a mano su ${esc(meta.name)} e spedire al cliente.`;
            const prodRows = groups.get(s)!.map((i) =>
              `<tr><td style="padding:9px 0;border-bottom:1px solid #e6e3de;font:400 14px Arial,Helvetica,sans-serif;color:#111;"><strong>${esc(i.qty)}&#215;</strong> ${esc(i.name)}<div style="font:400 11px Arial,Helvetica,sans-serif;color:#9a9a9a;letter-spacing:1px;margin-top:2px;">COD. ${esc(i.sku)}</div></td><td align="right" style="padding:9px 0;border-bottom:1px solid #e6e3de;font:700 14px Arial,Helvetica,sans-serif;color:#111;white-space:nowrap;vertical-align:top;">${eur(i.line_total_eur)}</td></tr>`
            ).join("");
            return `<table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="border-collapse:collapse;margin:0 0 16px;background:#ffffff;border:1px solid #e0ddd8;border-left:5px solid ${ui.color};"><tr><td style="background:${ui.color};padding:11px 16px;"><span style="font:700 13px Arial,Helvetica,sans-serif;letter-spacing:2px;color:#ffffff;text-transform:uppercase;">${esc(meta.name)}</span><span style="float:right;font:700 10px Arial,Helvetica,sans-serif;letter-spacing:1px;color:${ui.color};background:#ffffff;padding:4px 8px;text-transform:uppercase;">${ui.badge}</span></td></tr><tr><td style="padding:8px 16px;background:#faf9f7;font:600 11px Arial,Helvetica,sans-serif;letter-spacing:.3px;color:#6a6a6a;border-bottom:1px solid #eceae6;">${sub}</td></tr><tr><td style="padding:2px 16px 12px;"><table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="border-collapse:collapse;">${prodRows}</table></td></tr></table>`;
          }).join("");

          const mixBanner = nShipments > 1
            ? `<table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="border-collapse:collapse;margin:0 0 16px;"><tr><td style="background:#f6ecd0;border:1px solid #e0c97a;padding:12px 16px;font:700 13px Arial,Helvetica,sans-serif;letter-spacing:.5px;color:#7a5f30;">ORDINE MISTO &#8212; ${nShipments} fornitori, ${nShipments} spedizioni separate al cliente</td></tr></table>`
            : "";

          const shipName = esc([order.customer_first, order.customer_last].filter(Boolean).join(" "));
          const brandHeader = `<tr><td style="background:#111111;padding:22px 24px;" align="center"><span style="font:800 22px Arial,Helvetica,sans-serif;letter-spacing:7px;color:#f5f5f5;text-transform:uppercase;">FM&#160;DESIGN</span><span style="font:700 10px Arial,Helvetica,sans-serif;letter-spacing:3px;color:#111111;background:#c8a96e;padding:3px 7px;margin-left:6px;">SHOP</span></td></tr>`;
          const adminHtml = `<div style="margin:0;padding:24px 0;background:#b0b0b0;font-family:Arial,Helvetica,sans-serif;"><table width="600" cellpadding="0" cellspacing="0" role="presentation" align="center" style="border-collapse:collapse;width:600px;max-width:100%;margin:0 auto;background:#f5f5f5;">${brandHeader}<tr><td style="padding:20px 24px;border-bottom:3px solid #c8a96e;"><div style="font:700 12px Arial,Helvetica,sans-serif;letter-spacing:2px;color:#8a8a8a;text-transform:uppercase;">Nuovo ordine pagato</div><div style="font:800 26px Arial,Helvetica,sans-serif;color:#111111;margin-top:3px;letter-spacing:1px;">${esc(order.external_number)}</div><table cellpadding="0" cellspacing="0" role="presentation" style="border-collapse:collapse;margin-top:12px;"><tr><td style="font:400 13px Arial,Helvetica,sans-serif;color:#777;padding:2px 14px 2px 0;">Cliente</td><td style="font:600 13px Arial,Helvetica,sans-serif;color:#111;padding:2px 0;">${esc(order.customer_email)}</td></tr><tr><td style="font:400 13px Arial,Helvetica,sans-serif;color:#777;padding:2px 14px 2px 0;">Totale</td><td style="font:800 16px Arial,Helvetica,sans-serif;color:#111;padding:2px 0;">${eur(order.total_eur)} <span style="font:400 11px Arial,Helvetica,sans-serif;color:#999;">IVA incl.</span></td></tr><tr><td style="font:400 13px Arial,Helvetica,sans-serif;color:#777;padding:2px 14px 2px 0;">Documento</td><td style="font:600 13px Arial,Helvetica,sans-serif;color:#111;padding:2px 0;text-transform:capitalize;">${esc(docLabel)}</td></tr></table></td></tr>${fatturaBlock}<tr><td style="padding:20px 24px 4px;"><div style="font:700 11px Arial,Helvetica,sans-serif;letter-spacing:2px;color:#999;text-transform:uppercase;margin-bottom:12px;">Prodotti per fornitore</div>${mixBanner}${supplierCards}</td></tr><tr><td style="padding:8px 24px 18px;"><div style="font:700 11px Arial,Helvetica,sans-serif;letter-spacing:2px;color:#999;text-transform:uppercase;margin-bottom:6px;">Spedizione a</div><div style="font:400 13px Arial,Helvetica,sans-serif;color:#444;line-height:1.5;">${shipName ? shipName + "<br>" : ""}${esc(order.ship_street)}<br>${esc(order.ship_postcode)} ${esc(order.ship_city)} ${esc(order.ship_province)}<br>${esc(order.customer_email)}</div></td></tr><tr><td style="background:#111111;padding:14px 24px;font:400 12px Arial,Helvetica,sans-serif;color:#bbbbbb;line-height:1.5;">In allegato <strong style="color:#c8a96e;">${esc(order.external_number)}.xml</strong> da importare in Danea EasyFatt<br>Strumenti &#9656; Importa &#9656; Documenti, tracciato "EasyfattDocuments".</td></tr></table></div>`;

          await fetch("https://api.resend.com/emails", {
            method: "POST",
            headers: { "Authorization": `Bearer ${resendKey}`, "Content-Type": "application/json" },
            body: JSON.stringify({
              from: (Deno.env.get("SHOP_FROM") || "FM Design Shop <onboarding@resend.dev>"),
              to: [adminEmail],
              subject: `Nuovo ordine ${order.external_number} — ${order.total_eur} EUR${nShipments > 1 ? " (MISTO)" : ""}`,
              html: adminHtml,
              text: `Ordine PAGATO ${order.external_number}\nCliente: ${order.customer_email}\nTotale: ${order.total_eur} EUR\nDocumento: ${docLabel}\n${fatturaText}\nPRODOTTI PER FORNITORE:\n\n${sections}${mixNote}\n\nSpedizione a:\n${order.customer_first ?? ""} ${order.customer_last ?? ""}\n${order.ship_street ?? ""} ${order.ship_postcode ?? ""} ${order.ship_city ?? ""} ${order.ship_province ?? ""}\n\nIn allegato l'XML da importare in Danea EasyFatt (Strumenti > Importa > Documenti, tracciato "EasyfattDocuments").`,
              attachments: [{ filename: `${order.external_number}.xml`, content: xmlB64 }],
            }),
          }).catch((e) => console.error("Email admin fallita:", e));

          // ===== Email CLIENTE: conferma d'ordine (OGNI ordine) =====
          // Richiede un mittente verificato su Resend (SHOP_FROM). Senza, si salta
          // (onboarding@resend.dev puo' inviare solo al titolare, non ai clienti).
          const shopFrom = Deno.env.get("SHOP_FROM");
          if (shopFrom && order.customer_email) {
            const hi = order.customer_first ? " " + esc(order.customer_first) : "";
            // Righe prodotti (tutti insieme, SENZA distinzione per fornitore — il cliente non deve vederla)
            const custRows = items.map((i) =>
              `<tr><td style="padding:10px 0;border-bottom:1px solid #e6e3de;font:400 14px Arial,Helvetica,sans-serif;color:#111;"><strong>${esc(i.qty)}&#215;</strong> ${esc(i.name)}</td><td align="right" style="padding:10px 0;border-bottom:1px solid #e6e3de;font:700 14px Arial,Helvetica,sans-serif;color:#111;white-space:nowrap;vertical-align:top;">${eur(i.line_total_eur)}</td></tr>`
            ).join("");
            const subtotalRow = `<tr><td style="padding:3px 0;font:400 13px Arial,Helvetica,sans-serif;color:#777;">Subtotale</td><td align="right" style="padding:3px 0;font:400 13px Arial,Helvetica,sans-serif;color:#111;">${eur(order.subtotal_eur)}</td></tr>`;
            const shipRow = Number(order.shipping_eur) > 0
              ? `<tr><td style="padding:3px 0;font:400 13px Arial,Helvetica,sans-serif;color:#777;">Spedizione</td><td align="right" style="padding:3px 0;font:400 13px Arial,Helvetica,sans-serif;color:#111;">${eur(order.shipping_eur)}</td></tr>`
              : `<tr><td style="padding:3px 0;font:400 13px Arial,Helvetica,sans-serif;color:#777;">Spedizione</td><td align="right" style="padding:3px 0;font:600 13px Arial,Helvetica,sans-serif;color:#2e7d4f;">Gratuita</td></tr>`;
            const mixNoteHtml = nShipments > 1
              ? `<tr><td style="padding:4px 24px 0;"><table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="border-collapse:collapse;"><tr><td style="background:#f6ecd0;border:1px solid #e0c97a;padding:11px 15px;font:600 13px Arial,Helvetica,sans-serif;color:#7a5f30;line-height:1.5;">Il tuo ordine arriver&agrave; in <strong>${nShipments} spedizioni separate</strong> (magazzini diversi) &mdash; nessun costo aggiuntivo. Ti avviseremo a ogni partenza.</td></tr></table></td></tr>`
              : "";
            const invoiceNote = order.wants_invoice
              ? `<p style="font:400 12px Arial,Helvetica,sans-serif;color:#888;line-height:1.5;margin:14px 0 0;">Hai richiesto la <strong>fattura</strong>: te la invieremo dopo l'elaborazione dell'ordine.</p>`
              : "";
            const customerHtml = `<div style="margin:0;padding:24px 0;background:#b0b0b0;font-family:Arial,Helvetica,sans-serif;"><table width="600" cellpadding="0" cellspacing="0" role="presentation" align="center" style="border-collapse:collapse;width:600px;max-width:100%;margin:0 auto;background:#f5f5f5;">${brandHeader}<tr><td style="padding:26px 24px 8px;"><div style="font:800 21px Arial,Helvetica,sans-serif;color:#111;letter-spacing:.5px;">Grazie per il tuo ordine${hi}!</div><div style="font:700 13px Arial,Helvetica,sans-serif;color:#c8a96e;letter-spacing:1px;margin-top:4px;">${esc(order.external_number)}</div><p style="font:400 14px Arial,Helvetica,sans-serif;color:#444;line-height:1.6;margin:14px 0 0;">Abbiamo ricevuto il tuo pagamento. Ecco il riepilogo del tuo ordine:</p></td></tr>${mixNoteHtml}<tr><td style="padding:12px 24px 4px;"><table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="border-collapse:collapse;">${custRows}</table><table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="border-collapse:collapse;margin-top:12px;">${subtotalRow}${shipRow}<tr><td style="padding:8px 0 0;border-top:2px solid #111;font:800 15px Arial,Helvetica,sans-serif;color:#111;">Totale</td><td align="right" style="padding:8px 0 0;border-top:2px solid #111;font:800 18px Arial,Helvetica,sans-serif;color:#111;">${eur(order.total_eur)}</td></tr><tr><td></td><td align="right" style="font:400 11px Arial,Helvetica,sans-serif;color:#999;padding-top:2px;">IVA inclusa</td></tr></table>${invoiceNote}</td></tr><tr><td style="padding:16px 24px 20px;"><div style="font:700 11px Arial,Helvetica,sans-serif;letter-spacing:2px;color:#999;text-transform:uppercase;margin-bottom:6px;">Spedizione a</div><div style="font:400 13px Arial,Helvetica,sans-serif;color:#444;line-height:1.5;">${shipName ? shipName + "<br>" : ""}${esc(order.ship_street)}<br>${esc(order.ship_postcode)} ${esc(order.ship_city)} ${esc(order.ship_province)}</div></td></tr><tr><td style="background:#111111;padding:16px 24px;" align="center"><div style="font:700 11px Arial,Helvetica,sans-serif;letter-spacing:3px;color:#c8a96e;text-transform:uppercase;">FM Design</div><div style="font:400 11px Arial,Helvetica,sans-serif;color:#999;margin-top:6px;">Per assistenza, rispondi a questa email.</div></td></tr></table></div>`;
            const custText = `Ciao${order.customer_first ? " " + order.customer_first : ""},\n\ngrazie per il tuo ordine ${order.external_number}! Abbiamo ricevuto il pagamento.\n\nRIEPILOGO:\n${items.map((i) => `  ${i.qty}x ${i.name} — ${Number(i.line_total_eur).toFixed(2)} EUR`).join("\n")}\n\nSubtotale: ${Number(order.subtotal_eur).toFixed(2)} EUR\nSpedizione: ${Number(order.shipping_eur) > 0 ? Number(order.shipping_eur).toFixed(2) + " EUR" : "Gratuita"}\nTotale: ${Number(order.total_eur).toFixed(2)} EUR (IVA inclusa)\n${nShipments > 1 ? `\nIl tuo ordine arrivera' in ${nShipments} spedizioni separate (magazzini diversi), senza costi aggiuntivi. Ti avviseremo a ogni partenza.\n` : ""}\nSpedizione a:\n${order.customer_first ?? ""} ${order.customer_last ?? ""}\n${order.ship_street ?? ""} ${order.ship_postcode ?? ""} ${order.ship_city ?? ""} ${order.ship_province ?? ""}\n${order.wants_invoice ? "\nFattura richiesta: te la invieremo dopo l'elaborazione.\n" : ""}\nPer assistenza, rispondi a questa email.\n\nGrazie,\nFM Design`;
            await fetch("https://api.resend.com/emails", {
              method: "POST",
              headers: { "Authorization": `Bearer ${resendKey}`, "Content-Type": "application/json" },
              body: JSON.stringify({
                from: shopFrom,
                to: [order.customer_email],
                subject: `Conferma ordine ${order.external_number} — FM Design`,
                html: customerHtml,
                text: custText,
              }),
            }).catch((e) => console.error("Email cliente fallita:", e));
          }
        }

        // ===== Inoltro automatico: SOLO articoli ActiveShop (Weelko e altri = ordine manuale) =====
        if (Deno.env.get("SUBMIT_AUTO") === "true") {
          const activeItems = groups.get("activeshop") ?? [];
          if (activeItems.length) {
            try {
              const { placeDropshipOrder } = await import("../_shared/activeshop.ts");
              const res = await placeDropshipOrder({
                lines: activeItems.map((i) => ({ sku: i.sku, qty: i.qty })),
                shipping: {
                  firstname: order.customer_first ?? "Cliente",
                  lastname: order.customer_last ?? order.external_number,
                  street: [order.ship_street ?? ""], city: order.ship_city ?? "",
                  postcode: order.ship_postcode ?? "", country_id: order.ship_country ?? "IT",
                  telephone: order.customer_phone ?? "0000000000", email: order.customer_email,
                },
                externalNumber: order.external_number,
                notificationEmail: order.customer_email,
                currency: "EUR",
                // Metodo con cui FM paga ActiveShop (lo stesso degli ordini manuali).
                // Default "banktransfer" (bonifico / in conto); override col secret ACTIVESHOP_PAY_METHOD.
                supplierPaymentMethod: Deno.env.get("ACTIVESHOP_PAY_METHOD") || "banktransfer",
              });
              // "submitted_to_supplier" solo se TUTTO l'ordine e' ActiveShop; se misto resta "paid"
              // (il Weelko va ancora ordinato a mano).
              const fullyActive = nShipments === 1 && supplierKeys[0] === "activeshop";
              await supa.from("orders").update({
                status: fullyActive ? "submitted_to_supplier" : "paid",
                activeshop_order_id: res.orderId,
                submitted_at: new Date().toISOString(),
              }).eq("id", orderId);
            } catch (e) {
              console.error("Invio ActiveShop fallito (ordine resta 'paid'):", e);
            }
          }
        }
      }
    }
  }

  return new Response("ok", { status: 200 });
});
