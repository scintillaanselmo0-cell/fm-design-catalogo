/**
 * stripe-webhook — riceve gli eventi Stripe.
 * Su 'checkout.session.completed': segna l'ordine PAGATO, genera l'XML EasyFatt,
 * invia l'email di conferma. L'invio ad ActiveShop resta MANUALE (vedi submit-to-supplier)
 * finché SUBMIT_AUTO non è "true" (default: spento, per sicurezza — niente ordini reali nei test).
 *
 * Secret:
 *   STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET
 *   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY   (automatici)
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
          await fetch("https://api.resend.com/emails", {
            method: "POST",
            headers: { "Authorization": `Bearer ${resendKey}`, "Content-Type": "application/json" },
            body: JSON.stringify({
              from: "FM Design Shop <onboarding@resend.dev>",
              to: [adminEmail],
              subject: `Nuovo ordine ${order.external_number} — ${order.total_eur} EUR${nShipments > 1 ? " (MISTO)" : ""}`,
              text: `Ordine PAGATO ${order.external_number}\nCliente: ${order.customer_email}\nTotale: ${order.total_eur} EUR\nDocumento: ${docLabel}\n\nPRODOTTI PER FORNITORE:\n\n${sections}${mixNote}\n\nSpedizione a:\n${order.customer_first ?? ""} ${order.customer_last ?? ""}\n${order.ship_street ?? ""} ${order.ship_postcode ?? ""} ${order.ship_city ?? ""} ${order.ship_province ?? ""}\n\nIn allegato l'XML da importare in Danea EasyFatt (Strumenti > Importa > Documenti, tracciato "EasyfattDocuments").`,
              attachments: [{ filename: `${order.external_number}.xml`, content: xmlB64 }],
            }),
          }).catch((e) => console.error("Email admin fallita:", e));

          // ===== Email CLIENTE: avviso spedizioni separate (solo ordine MISTO) =====
          // Richiede un mittente verificato su Resend (SHOP_FROM). Senza, si salta
          // (onboarding@resend.dev puo' inviare solo al titolare, non ai clienti).
          const shopFrom = Deno.env.get("SHOP_FROM");
          if (shopFrom && nShipments > 1 && order.customer_email) {
            await fetch("https://api.resend.com/emails", {
              method: "POST",
              headers: { "Authorization": `Bearer ${resendKey}`, "Content-Type": "application/json" },
              body: JSON.stringify({
                from: shopFrom,
                to: [order.customer_email],
                subject: `Il tuo ordine ${order.external_number} — spedizioni separate`,
                text: `Ciao${order.customer_first ? " " + order.customer_first : ""},\n\ngrazie per il tuo ordine ${order.external_number}!\n\nI prodotti che hai acquistato partono da magazzini diversi, quindi arriveranno in ${nShipments} spedizioni separate. Nessun costo aggiuntivo per te: e' solo una questione di logistica.\n\nTi avviseremo appena ogni spedizione parte.\n\nGrazie,\nFM Design`,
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
