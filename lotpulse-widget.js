// ════════════════════════════════════════════════════════════════════════════
// lotpulse-widget.js — production widget loader
// ════════════════════════════════════════════════════════════════════════════
// This is the script that goes in Google Tag Manager. It:
//   1. Detects the VIN on a vehicle detail page (VDP)
//   2. Calls the LotPulse API for that VIN's watcher count + deal intel
//   3. Injects the "Watch this car" widget into the page
//   4. Handles the phone capture + consent and posts the watch
//   5. Emits ASC-compliant analytics events to the dealer's own GA4 (dataLayer)
//
// It is fully self-contained: all styles are scoped inside a shadow DOM so the
// host dealer site's CSS can never collide with ours (and ours can't leak out).
// Nothing here depends on the host page's framework.
//
// CONFIG: the dealer's public key and the API base are baked in at the bottom.
// ════════════════════════════════════════════════════════════════════════════

(function () {
  "use strict";

  // Guard against double-injection (GTM can fire twice on some sites).
  if (window.__lotpulseLoaded) return;
  window.__lotpulseLoaded = true;

  var CONFIG = window.__lotpulseConfig || {};
  var API = (CONFIG.apiBase || "").replace(/\/$/, "");
  var KEY = CONFIG.publicKey || "";
  var ANCHOR_SELECTOR = CONFIG.anchorSelector || null; // optional override

  if (!API || !KEY) {
    console.warn("[LotPulse] missing apiBase or publicKey; widget not loaded");
    return;
  }

  // ══════════════════════════════════════════════════════════════════════════
  // ANALYTICS — ASC-compliant events pushed to the DEALER's own dataLayer
  // ══════════════════════════════════════════════════════════════════════════
  // Events follow the Automotive Standards Council (ASC) parameter spec, so a
  // dealer or agency already consuming ASC events from other vendors (Dealer
  // Inspire, Impel, CDK...) can read ours with no custom setup. Every event
  // carries event_owner + product_name so LotPulse traffic is filterable in a
  // property shared by a dozen vendors.
  //
  // WHY dataLayer AND NOT Measurement Protocol from here: MP requires an API
  // secret, and anything in this file is public on a dealer's website. Pushing
  // to the dealer's existing dataLayer needs no credential at all and lands in
  // THEIR property — which is where an agency actually wants it. LotPulse's own
  // copy of these events comes from the server side, not from here.
  //
  // NOTE ON event_owner: the ASC spec publishes a fixed vendor list and
  // "lotpulse" is not on it yet. GA4 accepts the value fine; getting listed is
  // an ASC membership step, not a code change.
  //
  // This funnel is the thing LotPulse has never been able to see: today the
  // product only knows about people who COMPLETED a watch. widget_view and
  // watch_abandoned are what distinguish "nobody sees the widget" from "lots of
  // people see it and bail at the phone field" — two problems with completely
  // different fixes.
  function lpEvent(eventName, params) {
    try {
      window.dataLayer = window.dataLayer || [];
      var payload = {
        event: eventName,
        event_owner: "lotpulse",     // ASC: company sending the events
        product_name: "VinWatch",    // ASC: the widget/tool generating the event (LotPulse platform)
      };
      for (var k in params) {
        if (params.hasOwnProperty(k) && params[k] !== null && params[k] !== undefined && params[k] !== "") {
          payload[k] = params[k];
        }
      }
      window.dataLayer.push(payload);
      console.log("[LotPulse] event: " + eventName, payload);
    } catch (e) {
      // Analytics must NEVER break the widget. Swallow and move on.
      console.warn("[LotPulse] event push failed (widget unaffected):", e);
    }
  }

  // ASC page_type — mapped list; "item" = a single item (VDP),
  // "itemlist" = a listing/search-results page (SRP).
  function ascPageType(mode) {
    return mode === "srp" ? "itemlist" : "item";
  }

  // Pull the Google Click ID off the landing URL if present, else from the
  // _gcl_aw cookie Google Ads sets. This is what a future offline-conversion
  // upload would need to tie a watch back to the ad click that produced it.
  // Captured now so the data starts accumulating; storage is a separate step.
  function getGclid() {
    try {
      var m = window.location.search.match(/[?&]gclid=([^&#]+)/);
      if (m) return decodeURIComponent(m[1]);
      var c = document.cookie.match(/(?:^|;\s*)_gcl_aw=([^;]+)/);
      if (c) {
        // _gcl_aw looks like "GCL.1699999999.<gclid>"
        var parts = decodeURIComponent(c[1]).split(".");
        if (parts.length >= 3) return parts.slice(2).join(".");
      }
    } catch (e) { /* ignore */ }
    return null;
  }

  // GA4's client id, read from the _ga cookie ("GA1.1.<cid1>.<cid2>").
  // Lets a LotPulse watch be stitched to the visitor's wider session on the
  // dealer's site rather than floating as an orphan event.
  function getClientId() {
    try {
      var c = document.cookie.match(/(?:^|;\s*)_ga=([^;]+)/);
      if (c) {
        var p = decodeURIComponent(c[1]).split(".");
        if (p.length >= 4) return p[2] + "." + p[3];
      }
    } catch (e) { /* ignore */ }
    return null;
  }

  // The VinPop tag's anonymous visitor id (localStorage "lp_eng".vid on this
  // same dealer domain), if VinPop runs here. Sent with a watch so the
  // dashboard's "Live now" viewer can show this shopper by name on THIS
  // rooftop. Null when VinPop isn't installed or storage is blocked.
  function getVinpopVid() {
    try {
      var raw = window.localStorage.getItem("lp_eng");
      var vid = raw && (JSON.parse(raw) || {}).vid;
      return /^[A-Za-z0-9_-]{8,40}$/.test(vid || "") ? vid : null;
    } catch (e) { return null; }
  }

  // ── VIN detection ──────────────────────────────────────────────────────────
  // Try the most reliable sources in order. A VIN is 17 alphanumeric chars,
  // excluding I/O/Q. We look in: JSON-LD vehicle schema, common data attributes,
  // meta tags, then a last-resort page-text regex.
  function findVin() {
    // 1. JSON-LD structured data (Dealer Inspire emits Vehicle schema)
    var scripts = document.querySelectorAll('script[type="application/ld+json"]');
    for (var i = 0; i < scripts.length; i++) {
      try {
        var data = JSON.parse(scripts[i].textContent);
        var vin = scanJsonLdForVin(data);
        if (vin) return vin;
      } catch (e) { /* ignore malformed blocks */ }
    }
    // 1b. AutoWall: no Vehicle JSON-LD, no VIN in the URL (?vehicleId=17402),
    // and every [data-vin] on the VDP belongs to a vendor (Capital One,
    // DealerImagePro's autowall.js). The platform's own VIN is the
    // "VIN: <vin>" line in the .vehicle-snapshot list — read that first.
    var awSnap = document.querySelector(".vehicle-snapshot");
    if (awSnap) {
      var am = (awSnap.textContent || "").match(/VIN:\s*([A-HJ-NPR-Z0-9]{17})/i);
      var av = am ? cleanVin(am[1]) : null;
      if (av) return av;
    }
    // 2. Data attributes commonly present on VDPs. Dealer.com exposes the VIN
    // as a hidden <input name="vin" value="..."> rather than a data attribute,
    // and its VDP URLs carry an item-id hash instead of the VIN — so without
    // this the DDC path leans entirely on JSON-LD.
    var attrSel = "[data-vin],[data-vehicle-vin],[itemprop='vehicleIdentificationNumber'],input[name='vin']";
    var el = document.querySelector(attrSel);
    if (el) {
      var v = el.getAttribute("data-vin") ||
              el.getAttribute("data-vehicle-vin") ||
              el.getAttribute("content") ||
              el.getAttribute("value") ||
              el.textContent;
      v = cleanVin(v);
      if (v) return v;
    }
    // 3. Meta tags
    var meta = document.querySelector("meta[name='vin'],meta[property='vehicle:vin']");
    if (meta) {
      var mv = cleanVin(meta.getAttribute("content"));
      if (mv) return mv;
    }
    // 4. Last resort: a clean 17-char VIN token in the URL
    var urlMatch = window.location.href.match(/\b([A-HJ-NPR-Z0-9]{17})\b/);
    if (urlMatch) return urlMatch[1].toUpperCase();
    return null;
  }

  function scanJsonLdForVin(node) {
    if (!node || typeof node !== "object") return null;
    if (Array.isArray(node)) {
      for (var i = 0; i < node.length; i++) {
        var r = scanJsonLdForVin(node[i]);
        if (r) return r;
      }
      return null;
    }
    if (node.vehicleIdentificationNumber) {
      return cleanVin(node.vehicleIdentificationNumber);
    }
    for (var k in node) {
      if (typeof node[k] === "object") {
        var found = scanJsonLdForVin(node[k]);
        if (found) return found;
      }
    }
    return null;
  }

  function cleanVin(raw) {
    if (!raw) return null;
    var v = String(raw).toUpperCase().replace(/[^A-HJ-NPR-Z0-9]/g, "");
    return v.length === 17 ? v : null;
  }

  // Collect EVERY distinct VIN in the page's JSON-LD. A single Vehicle schema
  // means a VDP; an ItemList with many vehicles means a LISTING page — even
  // when the per-card markup doesn't match any pattern we know. This is the
  // platform-independent tiebreaker: Dealer.com SRPs carry no per-card VIN
  // attributes at all, so the card scan finds ~nothing, VDP mode kicked in,
  // and the widget mounted for whatever vehicle happened to be FIRST in the
  // JSON-LD — a watch card for a random car the shopper never opened.
  function findAllJsonLdVins() {
    var seen = {};
    var out = [];
    function walk(node) {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) { for (var i = 0; i < node.length; i++) walk(node[i]); return; }
      if (node.vehicleIdentificationNumber) {
        var v = cleanVin(node.vehicleIdentificationNumber);
        if (v && !seen[v]) { seen[v] = true; out.push(v); }
      }
      for (var k in node) { if (typeof node[k] === "object") walk(node[k]); }
    }
    var scripts = document.querySelectorAll('script[type="application/ld+json"]');
    for (var s = 0; s < scripts.length; s++) {
      try { walk(JSON.parse(scripts[s].textContent)); } catch (e) { /* ignore */ }
    }
    return out;
  }

  // ── API calls ──────────────────────────────────────────────────────────────
  function apiGet(path) {
    return fetch(API + path, { headers: { "x-lotpulse-key": KEY } })
      .then(function (r) { return r.json(); });
  }
  function apiPost(path, body) {
    return fetch(API + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-lotpulse-key": KEY },
      body: JSON.stringify(body),
    }).then(function (r) { return r.json().then(function (j) { return { ok: r.ok, json: j }; }); });
  }

  // ── Coordination with the promo popup (promo-popup.js, separate GTM tag) ──
  // The promo popup must never stack on top of this widget. Two signals, both
  // write-only from here and wrapped so they can never break the widget:
  //   • sessionStorage "lp_watched_<VIN>" — set after a SUCCESSFUL watch, so
  //     the promo won't fire on a car this shopper already watched.
  //   • window.__lotpulseSheetOpen — true while a watch sheet is open, so the
  //     promo waits instead of covering a form the shopper is filling in.
  function markWatched(vin) {
    try { if (vin) window.sessionStorage.setItem("lp_watched_" + vin, "1"); } catch (e) { /* ignore */ }
  }
  function markSheetOpen(isOpen) {
    try { window.__lotpulseSheetOpen = !!isOpen; } catch (e) { /* ignore */ }
  }

  // ── Build the widget UI inside a shadow root ───────────────────────────────
  var VDP_ROOT = null; // kept so a late-arriving demand fetch can update counts

  // Walk up from an element looking for a scroll-capped ancestor: a container
  // with overflow-y auto/scroll AND a bounded height (a max-height cap, or
  // content already taller than its box). Anything mounted inside one of
  // these can sit below the container's INTERNAL fold — rendered perfectly,
  // logged as mounted, and invisible unless the shopper scrolls the little
  // box. Confirmed real on Herndon Chevrolet's Dealer Inspire theme, where
  // #vdp-sidebar-wrapper caps the sticky right rail at
  // max-height: calc(100vh - 454px) with internal scroll — a layout Big O's
  // DI theme doesn't use, which is why this never surfaced there.
  function scrollTrapAncestor(el) {
    var node = el;
    for (var i = 0; i < 12 && node && node !== document.body && node !== document.documentElement; i++) {
      var cs = window.getComputedStyle(node);
      var oy = cs.overflowY;
      if (oy === "auto" || oy === "scroll") {
        var capped = cs.maxHeight !== "none" || node.scrollHeight > node.clientHeight + 4;
        if (capped) return node;
      }
      node = node.parentElement;
    }
    return null;
  }

  // True if some ancestor of el turns position:fixed into "fixed to ME" instead
  // of "fixed to the screen". Any transform / filter / perspective, a
  // will-change naming one of them, paint/layout containment, or a CSS
  // container does this. Confirmed on AutoWall (Long Honda of Albany, Oct
  // 2026): Slideout.js gives #all-content `will-change: transform`, so our
  // closed sheet (translateY(105%) below the "viewport") sat just below the
  // footer — scroll to the bottom and there's the form, never clicked.
  function fixedTrapAncestor(el) {
    for (var n = el.parentElement; n && n !== document.documentElement; n = n.parentElement) {
      var cs = window.getComputedStyle(n);
      var wc = cs.willChange || "";
      var contain = cs.contain || "none";
      if ((cs.transform && cs.transform !== "none")
        || (cs.filter && cs.filter !== "none")
        || (cs.perspective && cs.perspective !== "none")
        || (cs.backdropFilter && cs.backdropFilter !== "none")
        || /transform|perspective|filter/.test(wc)
        || /paint|layout|strict|content/.test(contain)
        || (cs.containerType && cs.containerType !== "normal")) {
        return n;
      }
    }
    return null;
  }

  // If the card is mounted inside a fixed-trap ancestor, move the scrim and
  // sheet into their own shadow host on <body> so they're fixed to the screen
  // again. Returns the lookup object wireWidget() should use: it only ever
  // calls getElementById, so this searches the card's root, then the portal.
  // No trap (DI, DDC) → returns the root unchanged; behaviour identical.
  function sheetRootFor(host, root) {
    var trap = fixedTrapAncestor(host);
    if (!trap) return root;
    var scrim = root.getElementById("lp-scrim");
    var sheet = root.getElementById("lp-sheet");
    var style = root.querySelector("style");
    if (!scrim || !sheet || !document.body) return root;
    var ph = document.createElement("div");
    ph.id = "lotpulse-sheet-host";
    document.body.appendChild(ph);
    var pr = ph.attachShadow ? ph.attachShadow({ mode: "open" }) : ph;
    if (style) pr.appendChild(style.cloneNode(true));
    var font = document.createElement("style");
    font.textContent = ':host{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}';
    pr.appendChild(font);
    pr.appendChild(scrim);
    pr.appendChild(sheet);
    console.log("[LotPulse] widget sits inside <" + trap.tagName.toLowerCase()
      + (trap.id ? "#" + trap.id : "") + "> which captures position:fixed — "
      + "moved the watch sheet to <body> so it stays pinned to the screen");
    function byId(r, id) { return r.getElementById ? r.getElementById(id) : r.querySelector("#" + id); }
    return { getElementById: function (id) { return byId(root, id) || byId(pr, id); } };
  }

  // Third-party gallery widgets can wipe the column we mounted into. Confirmed
  // on Ford of Harvey (Dealer Inspire, Oct 2026): Netlook's vHTell photo
  // viewer replaces EVERY child of .vdp-gallery-wrap ~3.5s after load. Mount
  // before it and the card vanishes; mount after it and the card survives --
  // a pure timing race. So if the host ever leaves the document, put the SAME
  // node back (its shadow root, listeners and hydrated numbers come with it)
  // at whatever pickAnchor() says now. Capped so we can never get into a
  // tug-of-war with a script that keeps removing us.
  // `place` (optional) re-inserts the host itself and returns true; used by the
  // scroll-trap escape path, whose spot is "after the hero section", not an anchor.
  function keepMounted(host, place) {
    if (typeof MutationObserver === "undefined" || !document.body) return;
    var reattached = 0, pending = null, obs;
    function reattach() {
      pending = null;
      if (host.isConnected) return;
      if (reattached >= 8) {
        obs.disconnect();
        console.warn("[LotPulse] widget keeps being removed by another script; gave up re-attaching after 8 tries");
        return;
      }
      if (place) {
        if (!place()) return;
        reattached++;
        console.log("[LotPulse] widget was removed by another script; re-attached in place");
        return;
      }
      var a = pickAnchor();
      if (!a || !a.el || !a.el.parentNode) return; // anchor not back yet; next mutation retries
      if (a.position === "append") a.el.appendChild(host);
      else if (a.position === "prepend") a.el.insertBefore(host, a.el.firstChild);
      else if (a.position === "before") a.el.parentNode.insertBefore(host, a.el);
      else a.el.parentNode.insertBefore(host, a.el.nextSibling);
      reattached++;
      console.log("[LotPulse] widget was removed by another script; re-attached ("
        + (a.el.className || a.el.tagName) + ", " + (a.position || "after") + ")");
    }
    obs = new MutationObserver(function () {
      if (!host.isConnected && !pending) pending = setTimeout(reattach, 50);
    });
    obs.observe(document.body, { childList: true, subtree: true });
  }

  function mountWidget(vin, demand) {
    var host = document.createElement("div");
    host.id = "lotpulse-widget-host";
    host.style.cssText = "display:block;margin:16px 0;";

    var anchor = pickAnchor();
    if (!anchor || !anchor.el || !anchor.el.parentNode) return;

    // Preferred path: mount directly inside the photo column, in normal flow,
    // beneath the gallery. Alignment and width come from the column itself —
    // nothing is measured, so a still-loading hero image or a later reflow
    // can't knock it out of place. This deliberately bypasses the scroll-trap
    // escape logic below, which exists only for the case where the anchor is
    // trapped inside the sticky price rail; the gallery column is neither
    // sticky nor scroll-capped, so none of that applies.
    if (anchor.underGallery) {
      host.style.cssText = "display:block;width:100%;margin:16px 0 0;clear:both;";
      if (anchor.position === "after") {
        // AutoWall: the gallery is a ROW inside the column, not the column
        // itself, so we sit after it as a sibling rather than inside it.
        anchor.el.parentNode.insertBefore(host, anchor.el.nextSibling);
      } else {
        anchor.el.appendChild(host);
      }
      if (anchor.autowall) {
        // Desktop and mobile galleries live in DIFFERENT columns. Crossing the
        // 768px breakpoint (rotation, window drag) hides the copy we mounted
        // next to — follow whichever one is visible now.
        var awReloc = null;
        window.addEventListener("resize", function () {
          clearTimeout(awReloc);
          awReloc = setTimeout(function () {
            var a = autoWallGalleryAnchor();
            if (a && a.el.parentNode && a.el.nextSibling !== host) {
              a.el.parentNode.insertBefore(host, a.el.nextSibling);
              console.log("[LotPulse] AutoWall breakpoint change — moved widget under the "
                + (a.el.parentNode.classList.contains("col-md-7") ? "desktop" : "mobile") + " gallery");
            }
          }, 200);
        });
      }
      var rootG = host.attachShadow ? host.attachShadow({ mode: "open" }) : host;
      rootG.innerHTML = widgetHtml(demand);
      VDP_ROOT = rootG;
      wireWidget(sheetRootFor(host, rootG), vin, demand);
      emitWidgetView(vin, demand, "vdp");
      keepMounted(host);

      // Wide vs. vertical is decided by the LIVE rendered width of the host,
      // re-evaluated continuously — never measured just once at mount. A
      // single synchronous read right after append can catch the column
      // mid-layout, before Dealer Inspire's two-column flex has settled it to
      // its full ~770px; that's exactly why the first attempt stayed vertical
      // even though the column ends up well over the 760px threshold. A
      // ResizeObserver removes the timing bet entirely: it fires on the
      // initial observe AND on every later reflow/resize, so the card flips to
      // wide the moment the column reaches full width and flips back if the
      // window is dragged below the breakpoint.
      //
      // The wide layout is a 3-column flex row (header | stats+tach | CTA)
      // with ~540px of fixed side columns, so 760px is the floor where it
      // fits without cramping. Below that (tablet/mobile) the vertical card
      // stays, collapsing to full width on its own under 520px.
      var applyWide = function () {
        var card = rootG.querySelector(".card");
        if (!card) return;
        var w = host.getBoundingClientRect().width;
        var wantWide = w >= 600;
        var wantCompact = wantWide && w < 760;
        var isWide = card.classList.contains("wide");
        if (wantWide && card.classList.contains("compact") !== wantCompact) {
          card.classList.toggle("compact", wantCompact);
          if (isWide) console.log("[LotPulse] gallery mount \u2192 " + (wantCompact ? "compact " : "")
            + "WIDE layout (" + Math.round(w) + "px)");
        }
        if (wantWide && !isWide) {
          card.classList.add("wide");
          card.style.width = "100%";
          card.style.maxWidth = "none";
          console.log("[LotPulse] gallery mount \u2192 " + (wantCompact ? "compact " : "")
            + "WIDE layout, spanning the full photo column (" + Math.round(w) + "px)");
        } else if (!wantWide && isWide) {
          card.classList.remove("wide", "compact");
          card.style.width = "";
          card.style.maxWidth = "";
          console.log("[LotPulse] gallery mount \u2192 vertical card ("
            + Math.round(w) + "px, below the 600px wide threshold)");
        }
      };
      applyWide();
      if (typeof ResizeObserver !== "undefined") {
        // Observing the host (whose width tracks the column) picks up the
        // column settling to full width after our synchronous mount. Toggling
        // the card class changes the host's HEIGHT, not its width, so this
        // can't thrash between states — one extra benign fire, then it rests.
        try { new ResizeObserver(applyWide).observe(host); } catch (e) { /* ignore */ }
      } else {
        // No ResizeObserver (very old browsers): fall back to window resize
        // plus a couple of deferred re-checks to catch late layout settling.
        window.addEventListener("resize", applyWide);
        setTimeout(applyWide, 600);
        setTimeout(applyWide, 1600);
      }
      return;
    }

    // If the chosen anchor lives inside a scroll-capped container, do NOT
    // mount inside it — the widget would be buried below the container's
    // internal fold. And do NOT mount as a sibling inside the sticky wrapper
    // either: confirmed on Herndon's DI theme that the sticky engine actively
    // sizes/positions the children it owns, and an uninvited sibling falls
    // out of the rail's managed layout (rendered 1260px wide, colliding with
    // page text). The only safe escape is PAST the whole sticky apparatus:
    // climb from the scroll container to its enclosing <section> (vdp-hero on
    // DI — gallery + rail together) and mount after that, in normal document
    // flow, centered. Overlap-proof: normal flow pushes what follows down.
    // An explicit anchorSelector from config bypasses this escape entirely.
    if (!anchor.explicit) {
      var trap = scrollTrapAncestor(anchor.el);
      if (trap && trap.parentNode) {
        var flowTarget = trap;
        var climb = trap.parentElement;
        for (var ci = 0; ci < 6 && climb && climb !== document.body; ci++) {
          flowTarget = climb;
          if (climb.tagName === "SECTION") break;
          climb = climb.parentElement;
        }
        if (flowTarget && flowTarget.parentNode) {
          console.log("[LotPulse] anchor sits inside a scroll-capped container ("
            + (trap.id || trap.className || trap.tagName)
            + ") — escaping past the sticky apparatus, mounting after <"
            + flowTarget.tagName.toLowerCase()
            + (flowTarget.className ? " class=\"" + flowTarget.className + "\"" : "")
            + "> in normal flow");
          // The rail column's left edge = the anchor's left edge (the anchor
          // is a CTA slot inside the rail). Measure it BEFORE mounting, then
          // size the band to fill the gallery column and stop short of the
          // rail — a hard-coded width spills under the rail's overlay.
          var anchorRect = anchor.el.getBoundingClientRect();
          host.style.cssText = "display:flex;justify-content:flex-start;margin:20px 12px;pointer-events:none;";
          flowTarget.parentNode.insertBefore(host, flowTarget.nextSibling);
          // The sticky rail is absolutely positioned, so the hero section's
          // height doesn't include it — on themes where the rail is TALLER
          // than the gallery (Herndon), the rail overhangs the hero's bottom
          // edge and our band slides up underneath it. Measure the actual
          // rendered overlap and push the band below it. Themes with no
          // overhang (Heyward) measure zero and stay put.
          var trapRect = trap.getBoundingClientRect();
          var hostRect = host.getBoundingClientRect();
          if (trapRect.bottom > hostRect.top) {
            var push = Math.round(trapRect.bottom - hostRect.top) + 24;
            host.style.marginTop = push + "px";
            console.log("[LotPulse] sticky rail overhangs the hero by ~"
              + (push - 24) + "px — pushing the widget band below it");
          }
          var root0 = host.attachShadow ? host.attachShadow({ mode: "open" }) : host;
          root0.innerHTML = widgetHtml(demand);
          // Available width = from the band's left edge to the rail column's
          // left edge, minus breathing room. Wide layout only if that leaves
          // real room; otherwise keep the vertical card, left-aligned under
          // the gallery. If the measurement is degenerate (hidden anchor),
          // skip the constraint rather than trusting a bad number.
          var hostRect0 = host.getBoundingClientRect();
          // The escaped host spans the hero's full-bleed width, so "left of
          // host" is the PAGE edge, not the gallery's. Anchor the card's left
          // edge to the gallery column itself when it's findable; fall back
          // to a small inset otherwise.
          var leftEdge = hostRect0.left + 12;
          var galleryEl = document.querySelector(".vdp-gallery-wrap");
          if (galleryEl) {
            var gr = galleryEl.getBoundingClientRect();
            if (gr.width > 200) leftEdge = gr.left;
          }
          var availW = Math.floor(anchorRect.left - leftEdge - 24);
          var cardEl0 = root0.querySelector(".card");
          if (cardEl0) {
            cardEl0.style.marginLeft = Math.max(0, Math.round(leftEdge - hostRect0.left)) + "px";
          }
          if (cardEl0 && availW >= 760) {
            cardEl0.classList.add("wide");
            cardEl0.style.maxWidth = availW + "px";
            console.log("[LotPulse] wide band — horizontal layout, " + availW
              + "px wide, left edge at " + Math.round(leftEdge)
              + "px (" + (galleryEl ? "gallery-aligned" : "host-inset") + "), stops short of the rail");
          } else if (cardEl0 && availW >= 320) {
            console.log("[LotPulse] band width " + availW
              + "px — keeping vertical card, gallery-aligned, clear of the rail");
          }
          VDP_ROOT = root0;
          wireWidget(sheetRootFor(host, root0), vin, demand);
          emitWidgetView(vin, demand, "vdp");
          keepMounted(host, function () {
            if (!flowTarget.isConnected || !flowTarget.parentNode) return false;
            flowTarget.parentNode.insertBefore(host, flowTarget.nextSibling);
            return true;
          });
          return;
        }
      }
    }

    if (anchor.position === "before") {
      anchor.el.parentNode.insertBefore(host, anchor.el);
    } else if (anchor.position === "prepend") {
      anchor.el.insertBefore(host, anchor.el.firstChild);
    } else if (anchor.position === "append") {
      anchor.el.appendChild(host);
    } else {
      // default: after the anchor element
      anchor.el.parentNode.insertBefore(host, anchor.el.nextSibling);
    }

    var root = host.attachShadow ? host.attachShadow({ mode: "open" }) : host;
    root.innerHTML = widgetHtml(demand);
    VDP_ROOT = root;

    wireWidget(sheetRootFor(host, root), vin, demand);
    emitWidgetView(vin, demand, "vdp");
    keepMounted(host);
  }

  // Fired once per mounted widget — the impression LotPulse has never had.
  // Without this there's no denominator: 8 watches could be a 4% conversion
  // rate on 200 views or a 67% rate on 12. Those need opposite responses.
  function emitWidgetView(vin, demand, mode) {
    lpEvent("lp_widget_view", {
      item_id: vin,
      item_condition: (demand && demand.condition) || null,
      page_type: ascPageType(mode),
      element_type: "item_details",
      element_subtype: "cta_button",
      element_text: "Watch this car",
      event_action: "view",
      page_location: window.location.href,
    });
  }

  // Update the mounted widget's numbers when demand data arrives after mount.
  // (The widget mounts immediately with zeros so a slow or cold API never
  // leaves the page blank; this fills the real values in when they land.)
  function hydrateDemand(demand) {
    if (!VDP_ROOT) return;
    var w = (demand && demand.watchers) || 0;
    var wn = VDP_ROOT.getElementById("lp-wn");
    var wn2 = VDP_ROOT.getElementById("lp-wn2");
    if (wn) wn.textContent = w;
    if (wn2) wn2.textContent = w;
    var segs = VDP_ROOT.querySelectorAll(".seg");
    for (var i = 0; i < segs.length; i++) {
      segs[i].className = i < w ? (i >= 5 ? "seg on hi" : "seg on") : "seg";
    }
    if (demand && demand.daysOnLot != null) {
      var cell = VDP_ROOT.getElementById("lp-days-cell");
      var num = VDP_ROOT.getElementById("lp-days");
      if (num) num.textContent = demand.daysOnLot;
      if (cell) cell.style.display = "";
    }
  }

  // Where to drop the widget. Priority order:
  //   1. Explicit anchorSelector from config (always wins if it matches)
  //   2. Dealer Inspire's purpose-built custom-HTML CTA slots (the right rail)
  //   3. The price-box CTA container itself
  //   4. Generic price element, then H1 — last-resort fallbacks
  // We also choose whether to insert BEFORE or AFTER the anchor via data flag.
  function pickAnchor() {
    if (ANCHOR_SELECTOR) {
      var custom = document.querySelector(ANCHOR_SELECTOR);
      if (custom) return { el: custom, position: CONFIG.anchorPosition || "after", explicit: true };
    }
    // AutoWall: under the photo gallery, same convention as DI/DDC.
    var aw = autoWallGalleryAnchor();
    if (aw) return aw;
    // ── Preferred VDP placement: directly beneath the photo gallery ──────────
    // Two confirmed platforms expose a photo COLUMN we can flow beneath:
    //   Dealer Inspire: .vdp-gallery-wrap (flex item, flex-basis ~66.67%)
    //   Dealer.com:     [data-name='vdp-vehicle-gallery-container-1']
    //                   (Bootstrap col-md-8 → ~66.67%; confirmed identical on
    //                    MAGC and KIMA. Its sibling sidebar rail is a col-md-4
    //                    that is position:absolute on desktop, so the rail
    //                    floats over the right third and never shares
    //                    horizontal space with this column.)
    // Both are ~2/3-width block columns. Mounting the widget as the column's
    // LAST CHILD puts it directly under the photos, at the column's exact left
    // edge and full width, in NORMAL DOCUMENT FLOW — no pixel measurement, no
    // margin-left shim, correct at every breakpoint. The mount branch in
    // mountWidget() is platform-agnostic, so both platforms feed the same code.
    //
    // On DDC we deliberately target the STABLE page-section wrapper
    // (data-name=...), NOT the inner React root (#vehicle-gallery1-app-root):
    // React owns and re-reconciles the app-root's children and could wipe an
    // injected node, whereas the page-section is static server-rendered HTML.
    //
    // This is deliberately structural. The prior DI approach anchored to the
    // sticky price rail, escaped past the hero, and MEASURED the gallery rect
    // at mount time to push a band into alignment — which read wrong while the
    // hero <img> was still lazy-loading and drifted on reflow. Flowing inside
    // the column removes the measurement entirely.
    //
    // GUARD: only claim this anchor if the column won't CLIP a child flowing
    // below the photo. Both confirmed columns have visible overflow; a clipped,
    // fixed-height column would hide us, so we defer to the legacy placement
    // rather than mount somewhere invisible. Checked at runtime, not assumed.
    var galleryCol = document.querySelector(
      ".vdp-gallery-wrap, [data-name='vdp-vehicle-gallery-container-1']");
    if (galleryCol) {
      var gcs = window.getComputedStyle(galleryCol);
      var galleryClips = (gcs.overflow === "hidden" || gcs.overflowY === "hidden");
      if (!galleryClips) {
        return { el: galleryCol, position: "append", underGallery: true };
      }
      console.log("[LotPulse] gallery column present but clips overflow ("
        + gcs.overflow + "/" + gcs.overflowY + ") — not mounting inside it; "
        + "falling through to legacy placement");
    }
    // Dealer Inspire: dedicated injection slots in the pricing CTA stack.
    var diSlots = [
      "[data-testid='vehicle-cta-4']",
      "[data-testid='vehicle-cta-3']",
      "[data-testid='vehicle-cta-2']",
      "[data-testid='vehicle-cta-1']",
      ".vdp-price-box__cta",
      ".vdp-price-box"
    ];
    for (var i = 0; i < diSlots.length; i++) {
      var slot = document.querySelector(diSlots[i]);
      if (slot) return { el: slot, position: "after" };
    }
    // Dealer.com (DDC): the VDP right rail is assembled from data-name'd page
    // sections. Confirmed identical on two live DDC rooftops (Mall of Georgia
    // CDJR and Kia Mall of Georgia). Mounting BEFORE the CTA stack rather than
    // after it: "Estimate financing" expands an inline Capital One calculator
    // (credit range, sliders, Check availability, disclosures) INSIDE that
    // same container on MAGC — mounting after it buried the widget below the
    // whole calculator there, while Kia (calculator not expanded on load)
    // looked fine with the same anchor. Anchoring above the price breakdown
    // avoids depending on how much a given store's CTA block expands to.
    // Slot directly into the DDC CTA button stack itself, between the 2nd
    // button (KBB Value Your Trade) and 3rd (Estimate financing / Capital
    // One) — confirmed via the .price-btn children of .vehicle-ctas
    // (indexed cst-btn-0/1/2...) on a live DDC rooftop. :scope keeps this to
    // DIRECT children only, so it can't grab a nested button by accident.
    var ddcCtas = document.querySelector("[data-name='vdp-vehicle-ctas-container-1'] .vehicle-ctas");
    if (ddcCtas) {
      var priceBtns = ddcCtas.querySelectorAll(":scope > [class*='price-btn']");
      if (priceBtns.length >= 1) {
        // Second button if there are 2+ (MAGC: lands between KBB and Capital
        // One, confirmed correct there) — otherwise the only one there is
        // (Kia: .vehicle-ctas holds just the eprice/"Request More Info"
        // button; lands right after it, before the async trade-in/financing
        // widgets). Anchoring inside .vehicle-ctas at all sidesteps a real
        // race: KBB's widget is a separate, ASYNC-rendered div elsewhere on
        // the page, so timing decided whether it existed yet when we looked
        // — sometimes yes, sometimes no, which is exactly why placement kept
        // flipping between rounds. .vehicle-ctas and its price-btn children
        // are server-rendered and always present, so there's no race here.
        var idx = Math.min(1, priceBtns.length - 1);
        return { el: priceBtns[idx], position: "after", explicit: true };
      }
    }
    // Fallback for the (so far unseen) case where .vehicle-ctas exists but
    // holds zero price-btn children — anchor to the KBB widget directly if
    // it's already rendered. div[...] excludes the same-named loader script.
    var kbbWidget = document.querySelector("div[data-web-api-id='kbb-leaddriver']");
    if (kbbWidget) {
      var kbbStackItem = kbbWidget.closest(".mb-3") || kbbWidget;
      return { el: kbbStackItem, position: "before", explicit: true };
    }
    var ddcSlots = [
      { sel: "[data-name='vdp-detailed-pricing-container-1']", position: "before" },
      { sel: "[data-name='vdp-vehicle-ctas-container-1']", position: "before" },
      { sel: "[data-name='vdp-sidebar-container-1']", position: "prepend" }
    ];
    for (var d = 0; d < ddcSlots.length; d++) {
      var ddcEl = document.querySelector(ddcSlots[d].sel);
      if (ddcEl) return { el: ddcEl, position: ddcSlots[d].position };
    }
    // Generic fallbacks (other platforms / unknown layouts).
    var price = document.querySelector("[itemprop='price'],[data-price]");
    if (price) return { el: price, position: "after" };
    var h1 = document.querySelector("h1");
    return { el: h1 || document.body.firstElementChild, position: "after" };
  }

  // AutoWall VDP (confirmed on Long Honda of Albany, Oct 2026). The page is a
  // Bootstrap .col-md-7 (photos + features) / .col-md-5 (price rail) split,
  // and the gallery is rendered TWICE:
  //   desktop: .col-md-7 > .row.d-none.d-md-block.d-print-none
  //   mobile:  .col-md-5 > .row.d-sm-block.d-md-none   (the price column is
  //            order-first on mobile, so photos → widget → pricing)
  // We mount AFTER whichever copy is actually showing, in normal flow. With no
  // explicit anchor the generic fallback grabbed the H1 and parked the card in
  // the dead space at the top-left of the page.
  function autoWallGalleryAnchor() {
    // Gate on an AutoWall signature so these generic Bootstrap selectors can
    // never claim a DI or DDC page.
    var isAW = /^\/gs-vehicle\//.test(window.location.pathname) || !!document.querySelector(".vehicle-snapshot");
    if (!isAW) return null;
    var desk = document.querySelector(".col-md-7 > .row.d-none.d-md-block.d-print-none");
    var mob = document.querySelector(".col-md-5 > .row.d-sm-block.d-md-none");
    if (!desk && !mob) return null;
    var el = (desk && isVisible(desk)) ? desk : (mob && isVisible(mob)) ? mob : (desk || mob);
    return { el: el, position: "after", underGallery: true, autowall: true };
  }

  function dollars(cents) {
    if (cents == null) return "";
    return "$" + (cents / 100).toLocaleString("en-US", { maximumFractionDigits: 0 });
  }

  function widgetHtml(demand) {
    var watchers = (demand && demand.watchers) || 0;
    var days = (demand && demand.daysOnLot != null) ? demand.daysOnLot : null;
    var tach = "";
    for (var i = 0; i < 14; i++) {
      var cls = i < watchers ? (i >= 5 ? "seg on hi" : "seg on") : "seg";
      // stagger the fill animation per segment
      tach += '<i class="' + cls + '" style="--d:' + (i * 38) + 'ms"></i>';
    }
    var intelDays =
      '<div class="cell" id="lp-days-cell"' + (days == null ? ' style="display:none"' : '') + '>'
      + '<div class="num" id="lp-days">' + (days != null ? days : "") + '</div>'
      + '<div class="lbl">Days listed</div></div>';

    return ''
    + '<style>'
    + ':host,*{box-sizing:border-box}'
    + '.card{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;'
    +   'pointer-events:auto;'
    +   'background:#fff;border:1px solid #E6E9EE;border-radius:18px;overflow:hidden;'
    +   'box-shadow:0 1px 2px rgba(20,24,29,.04),0 12px 32px rgba(31,79,224,.10);max-width:520px;'
    +   'animation:lpRise .5s cubic-bezier(.2,.7,.2,1) both}'
    + '@keyframes lpRise{from{opacity:0;transform:translateY(10px)}to{opacity:1;transform:none}}'
    // trust header strip
    + '.hd{display:flex;align-items:center;gap:8px;padding:13px 16px;'
    +   'background:linear-gradient(180deg,#F5F8FF,#fff);border-bottom:1px solid #EDF1F7}'
    + '.hd .spark{width:26px;height:26px;border-radius:8px;background:#1F4FE0;flex-shrink:0;'
    +   'display:flex;align-items:center;justify-content:center}'
    + '.hd .hdt{font-weight:700;font-size:14.5px;color:#14181D;letter-spacing:-.01em}'
    + '.hd .hds{font-size:11.5px;color:#5C6670;margin-top:1px}'
    + '.intel{display:flex;border-bottom:1px solid #EDF1F7}'
    + '.cell{flex:1;padding:13px 8px;text-align:center}'
    + '.cell + .cell{border-left:1px solid #EDF1F7}'
    + '.num{font-weight:800;font-size:23px;line-height:1;color:#14181D;letter-spacing:-.02em}'
    + '.num.hot{color:#1F4FE0}'
    + '.lbl{font-size:10px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:#5C6670;margin-top:5px}'
    + '.tachrow{display:flex;align-items:center;gap:12px;padding:16px 16px 6px}'
    + '.tach{display:flex;gap:3px;flex:1}'
    + '.seg{height:10px;flex:1;border-radius:3px;background:#EAEDF2;transform:scaleY(.6);'
    +   'animation:lpSeg .4s ease both;animation-delay:var(--d,0ms)}'
    + '@keyframes lpSeg{to{transform:scaleY(1)}}'
    + '.seg.on{background:#F5A300}.seg.on.hi{background:#1F4FE0}'
    + '.wc{display:flex;align-items:baseline;gap:6px;white-space:nowrap}'
    + '.wc .n{font-weight:800;font-size:25px;color:#1F4FE0;letter-spacing:-.02em}'
    + '.wc .t{font-size:11px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;color:#5C6670}'
    + '.note{padding:2px 16px 0;font-size:13px;color:#5C6670;font-weight:500}'
    + '.cta{padding:14px 16px 16px}'
    + '.btn{width:100%;border:0;cursor:pointer;background:#1F4FE0;color:#fff;border-radius:13px;'
    +   'padding:17px;font-size:17px;font-weight:700;font-family:inherit;letter-spacing:-.01em;'
    +   'display:flex;align-items:center;justify-content:center;gap:10px;'
    +   'box-shadow:0 4px 14px rgba(31,79,224,.32);transition:transform .12s,box-shadow .15s,background .15s}'
    + '.btn:hover{background:#1740B8;box-shadow:0 6px 20px rgba(31,79,224,.4)}'
    + '.btn:active{transform:translateY(1px) scale(.995)}'
    + '.btn:disabled{background:#C7D3EE;cursor:not-allowed;box-shadow:none}'
    + '.btn:disabled:hover{background:#C7D3EE}'
    // Explicit, unchecked-by-default consent checkbox (carrier requirement).
    // The real <input> is fully hidden (not just restyled) and a plain <span>
    // draws the visible box — appearance:none on a native checkbox isn't
    // reliably honored in every browser (privacy-hardened engines especially),
    // so this avoids depending on that entirely.
    + '.consent{display:flex;align-items:flex-start;gap:10px;margin:2px 0 12px;cursor:pointer;position:relative}'
    + '.consent input[type=checkbox]{position:absolute;left:0;top:0;width:23px;height:23px;'
    +   'margin:0;opacity:0;cursor:pointer;z-index:2}'
    + '.consent .cbx{width:23px;height:23px;flex-shrink:0;border:2.5px solid #8A93A3;border-radius:6px;'
    +   'background:#fff;box-shadow:0 1px 2px rgba(20,24,29,.08);position:relative;'
    +   'transition:background .12s,border-color .12s}'
    + '.consent input[type=checkbox]:checked + .cbx{background:#1F4FE0;border-color:#1F4FE0}'
    + '.consent input[type=checkbox]:checked + .cbx::after{content:"";position:absolute;left:6px;top:2px;'
    +   'width:6px;height:10px;border:solid #fff;border-width:0 2px 2px 0;transform:rotate(45deg)}'
    + '.consent label{font-size:12.5px;line-height:1.4;color:#3A434D;cursor:pointer}'
    + '.btn.watching{background:#1E8E5A;box-shadow:0 4px 14px rgba(30,142,90,.3)}'
    // reassurance row under button — the no-pressure promise, made loud
    + '.promise{display:flex;align-items:center;justify-content:center;gap:14px;margin-top:11px;flex-wrap:wrap}'
    + '.promise span{display:inline-flex;align-items:center;gap:5px;font-size:12px;color:#3A434D;font-weight:600}'
    + '.promise svg{flex-shrink:0;color:#1E8E5A}'
    + '.sub{margin-top:9px;text-align:center;font-size:12px;color:#5C6670;display:none}'
    + '.brand{border-top:1px solid #EDF1F7;padding:9px 16px;text-align:center;'
    +   'font-size:10px;letter-spacing:.12em;text-transform:uppercase;color:#AEB6BF;font-weight:600}'
    // ── Wide mode ─────────────────────────────────────────────────────────────
    // Applied when the widget lands in a full-width escaped band (scroll-trap
    // themes) with room to breathe: the same elements reflow horizontally —
    // header left, stats + tach middle, CTA right — so the band is filled
    // instead of hosting a lonely vertical card. Activated at mount time when
    // the host is >= 760px wide; narrower hosts keep the vertical card.
    + '.card.wide{max-width:1100px;width:100%;display:flex;align-items:stretch}'
    + '.wide .hd{flex:0 0 240px;border-bottom:0;border-right:1px solid #EDF1F7;'
    +   'flex-direction:column;align-items:flex-start;justify-content:center;gap:10px;padding:18px;'
    +   'background:linear-gradient(135deg,#F5F8FF,#fff)}'
    + '.wide .mid{flex:1;display:flex;flex-direction:column;justify-content:center;min-width:0}'
    + '.wide .intel{border-bottom:1px solid #EDF1F7}'
    + '.wide .tachrow{padding:12px 16px 4px}'
    + '.wide .note{padding:0 16px 12px}'
    + '.wide .cta{flex:0 0 300px;display:flex;flex-direction:column;justify-content:center;'
    +   'border-left:1px solid #EDF1F7;padding:16px}'
    + '.wide .brand{display:none}'
    // Compact wide (600-759px hosts, e.g. AutoWall's 635px photo column): same
    // three-column row with narrower side columns, so the middle stats keep
    // ~245px, the width they get on a full 787px DI column.
    + '.wide.compact .hd{flex-basis:170px;padding:16px 14px}'
    + '.wide.compact .cta{flex-basis:220px;padding:14px}'
    + '.wide.compact .btn{font-size:15.5px;padding:15px 12px;gap:8px}'
    + '.wide.compact .promise{gap:4px 10px}'
    + '.wide-only{display:none}'
    + '.wide .wide-only{display:block;margin-top:10px;text-align:center;'
    +   'font-size:9.5px;letter-spacing:.12em;text-transform:uppercase;color:#AEB6BF;font-weight:600}'
    // sheet
    + '.scrim{position:fixed;inset:0;background:rgba(13,18,28,.5);opacity:0;pointer-events:none;'
    +   'transition:opacity .22s;z-index:2147483646}'
    + '.scrim.open{opacity:1;pointer-events:auto}'
    // Cap the sheet at the viewport and let it scroll internally. Adding the
    // fourth perk and the longer (legally load-bearing) consent text pushed the
    // sheet taller than a phone screen, which buried "Start watching" below the
    // fold — a shopper had to scroll inside the sheet to find the submit. The
    // content can't shrink, so the container has to behave: dvh tracks mobile
    // browser chrome correctly (vh does not), and the safe-area inset keeps the
    // button clear of the iOS home indicator.
    + '.sheet{position:fixed;left:0;right:0;bottom:0;z-index:2147483647;max-width:520px;margin:0 auto;pointer-events:auto;'
    +   'background:#fff;border-radius:24px 24px 0 0;padding:10px 22px 26px;'
    +   'max-height:92vh;max-height:92dvh;overflow-y:auto;-webkit-overflow-scrolling:touch;'
    +   'padding-bottom:calc(26px + env(safe-area-inset-bottom,0px));'
    +   'transform:translateY(105%);transition:transform .3s cubic-bezier(.32,.72,.2,1);'
    +   'box-shadow:0 -16px 56px rgba(13,18,28,.22);font-family:inherit}'
    + '.sheet.open{transform:translateY(0)}'
    + '.grab{width:40px;height:4px;border-radius:2px;background:#E4E7E4;margin:0 auto 18px}'
    + '.sheet h3{font-size:21px;font-weight:800;color:#14181D;margin:0 0 5px;letter-spacing:-.02em;line-height:1.15}'
    + '.sheet .psub{font-size:13.5px;color:#5C6670;margin:0 0 12px;line-height:1.4}'
    + '.perks{list-style:none;margin:0 0 12px;padding:0}'
    + '.perks li{display:flex;gap:10px;align-items:center;font-size:13.5px;line-height:1.35;color:#2A323A;padding:4px 0}'
    + '.perks .pk{width:30px;height:30px;border-radius:9px;flex-shrink:0;display:flex;align-items:center;'
    +   'justify-content:center;background:#EAF1FF;color:#1F4FE0}'
    + '.field{display:flex;align-items:center;gap:10px;border:1.5px solid #E4E7E4;border-radius:13px;'
    +   'padding:15px 15px;margin-bottom:12px;transition:border-color .15s,box-shadow .15s}'
    + '.field:focus-within{border-color:#1F4FE0;box-shadow:0 0 0 4px rgba(31,79,224,.12)}'
    + '.field .cc{font-weight:700;color:#5C6670;font-size:15px}'
    + '.field input{border:0;outline:0;flex:1;font-family:inherit;font-size:17px;font-weight:600;'
    +   'color:#14181D;background:transparent;min-width:0}'
    + '.fine{font-size:10.5px;line-height:1.5;color:#9AA29C;margin-top:12px}'
    + '.err{color:#DE3730;font-size:13px;font-weight:600;margin-bottom:10px;display:none}'
    // Post-submit confirmation panel. Replaces the form once a watch is saved.
    // Its real job is for shoppers who DECLINED texts: without this they hand
    // over a phone number and get nothing back at all. The link is the one
    // channel that needs no consent.
    + '.done{display:none;text-align:center;padding:6px 0 2px}'
    + '.done .tick{width:52px;height:52px;border-radius:50%;background:#EAF6EF;color:#1E8E5A;'
    +   'display:flex;align-items:center;justify-content:center;margin:0 auto 14px}'
    + '.done h4{font-size:19px;font-weight:800;color:#14181D;margin:0 0 6px;letter-spacing:-.01em}'
    + '.done p{font-size:13.5px;color:#5C6670;margin:0 0 16px;line-height:1.45}'
    + '.mdbox{background:#F5F8FF;border:1px solid #D6E2FF;border-radius:13px;padding:14px;text-align:left}'
    + '.mdbox .lbl{font-size:10.5px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;'
    +   'color:#1F4FE0;margin-bottom:7px}'
    + '.mdbox .url{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px;'
    +   'color:#3A434D;word-break:break-all;line-height:1.45;margin-bottom:11px}'
    + '.mdbtns{display:flex;gap:8px}'
    + '.mdbtns a,.mdbtns button{flex:1;border:0;cursor:pointer;font-family:inherit;font-size:13.5px;'
    +   'font-weight:700;padding:11px;border-radius:10px;text-align:center;text-decoration:none;'
    +   'transition:background .14s}'
    + '.mdbtns a{background:#1F4FE0;color:#fff}'
    + '.mdbtns a:hover{background:#1740B8}'
    + '.mdbtns button{background:#fff;color:#1F4FE0;border:1px solid #C7D4F8}'
    + '.mdbtns button:hover{background:#EAF1FF}'
    // Optional first name, asked AFTER the watch is saved so it can't cost a
    // conversion. Hidden unless showDone() decides to ask (see wireNameStep).
    + '.nmbox{display:none;background:#fff;border:1px solid #E4E7E4;border-radius:13px;padding:13px 14px;'
    +   'text-align:left;margin:0 0 12px}'
    + '.nmbox .nmq{font-size:13.5px;color:#2A323A;line-height:1.4;margin:0 0 9px}'
    + '.nmrow{display:flex;gap:8px}'
    + '.nmrow input{flex:1;min-width:0;border:1.5px solid #E4E7E4;border-radius:10px;padding:10px 12px;'
    +   'font-family:inherit;font-size:16px;font-weight:600;color:#14181D;background:#fff;outline:0;'
    +   'transition:border-color .15s,box-shadow .15s}'
    + '.nmrow input:focus{border-color:#1F4FE0;box-shadow:0 0 0 4px rgba(31,79,224,.12)}'
    + '.nmrow button{border:0;cursor:pointer;font-family:inherit;font-size:13.5px;font-weight:700;'
    +   'padding:0 16px;border-radius:10px;background:#1F4FE0;color:#fff;transition:background .14s}'
    + '.nmrow button:hover{background:#1740B8}'
    + '.nmrow button:disabled{background:#C7D3EE;cursor:default}'
    + '.nmbox .nmerr{display:none;color:#DE3730;font-size:12.5px;font-weight:600;margin-top:7px}'
    + '.nmbox .nmskip{font-size:11.5px;color:#9AA29C;margin-top:7px}'
    + '.nmbox.saved{text-align:center;color:#1E8E5A;font-size:13.5px;font-weight:700}'
    + '</style>'
    + '<div class="card">'
    +   '<div class="hd"><div class="spark">'
    +     '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><polyline points="2 13 6 13 9 5 14 19 17 13 22 13"/></svg>'
    +   '</div><div><div class="hdt">Track this price</div><div class="hds">No forms. No pressure. Just a text.</div></div></div>'
    +   '<div class="mid">'
    +   '<div class="intel">'
    +     '<div class="cell"><div class="num hot" id="lp-wn">' + watchers + '</div><div class="lbl">Watching now</div></div>'
    +     intelDays
    +   '</div>'
    +   '<div class="tachrow"><div class="tach">' + tach + '</div>'
    +     '<div class="wc"><span class="n" id="lp-wn2">' + watchers + '</span><span class="t">watching</span></div></div>'
    // "the moment" implied real-time; alerts actually follow the dealer's
    // inventory-feed sync cadence. The shorter line is the accurate one.
    +   '<div class="note">Get a text when the price drops.</div>'
    +   '</div>'
    +   '<div class="cta">'
    +     '<button class="btn" id="lp-btn">'
    +       '<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>'
    +       '<span id="lp-lbl">Watch this car</span>'
    +     '</button>'
    +     '<div class="promise" id="lp-promise">'
    +       '<span><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>No forms</span>'
    +       '<span><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>No pressure</span>'
    +       '<span><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>Cancel anytime</span>'
    +     '</div>'
    +     '<div class="sub" id="lp-sub"></div>'
    +     '<div class="wide-only">Powered by LotPulse</div>'
    +   '</div>'
    +   '<div class="brand">Powered by LotPulse</div>'
    + '</div>'
    + '<div class="scrim" id="lp-scrim"></div>'
    + '<div class="sheet" id="lp-sheet" role="dialog" aria-modal="true">'
    +   '<div class="grab"></div>'
    +   '<h3>Get a text when this price drops</h3>'
    +   '<p class="psub">No forms to fill out. Just your number \u2014 and check the box below if you want the text alerts when the price drops.</p>'
    +   '<ul class="perks">'
    +     '<li><span class="pk"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg></span>Price drops — you hear first, before the listing updates</li>'
    +     '<li><span class="pk"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z"/></svg></span>Demand alerts — know when others start watching</li>'
    +     '<li><span class="pk"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg></span>Sold notice — never chase a car that\'s already gone</li>'
    +     '<li><span class="pk"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14M12 5l7 7-7 7"/></svg></span>New arrivals — when another one like it lands on the lot</li>'
    +   '</ul>'
    +   '<div class="err" id="lp-err"></div>'
    +   '<div class="field"><span class="cc">+1</span>'
    +     '<input type="tel" inputmode="tel" placeholder="(555) 555-0134" id="lp-phone" autocomplete="tel" name="tel"></div>'
    +   '<div class="consent" id="lp-consent-row">'
    +     '<input type="checkbox" id="lp-consent">'
    +     '<span class="cbx" aria-hidden="true"></span>'
    +     '<label for="lp-consent" id="lp-consent-label"></label>'
    +   '</div>'
    +   '<button class="btn" id="lp-confirm">'
    +     '<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>'
    +     '<span id="lp-confirm-lbl">Watch without texts</span></button>'
    +   '<div class="fine" id="lp-fine"></div>'
    +   '<div class="fine" style="margin-top:4px">'
    +     '<a href="https://lotpulse.io/privacy.html" target="_blank" rel="noopener" style="color:inherit;text-decoration:underline">Privacy Policy</a>'
    +     ' &nbsp;·&nbsp; '
    +     '<a href="https://lotpulse.io/terms.html" target="_blank" rel="noopener" style="color:inherit;text-decoration:underline">SMS Terms</a>'
    +   '</div>'
    +   '<div class="done" id="lp-done">'
    +     '<div class="tick"><svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg></div>'
    +     '<h4 id="lp-done-h">You\'re watching this car</h4>'
    +     '<p id="lp-done-p"></p>'
    +     '<div class="nmbox" id="lp-nm">'
    +       '<div class="nmq">Add your first name to personalize your car list. The dealer will see it too.</div>'
    +       '<div class="nmrow">'
    +         '<input type="text" id="lp-nm-in" maxlength="30" placeholder="First name (optional)" '
    +           'autocomplete="given-name" name="given-name" enterkeyhint="done" aria-label="First name (optional)">'
    +         '<button type="button" id="lp-nm-save">Save</button>'
    +       '</div>'
    +       '<div class="nmerr" id="lp-nm-err"></div>'
    +       '<div class="nmskip" id="lp-nm-skip"></div>'
    +     '</div>'
    +     '<div class="mdbox">'
    +       '<div class="lbl">Your car list</div>'
    +       '<div class="url" id="lp-md-url"></div>'
    +       '<div class="mdbtns">'
    +         '<a id="lp-md-open" href="#" target="_blank" rel="noopener">Open my list</a>'
    +         '<button type="button" id="lp-md-copy">Copy link</button>'
    +       '</div>'
    +     '</div>'
    +   '</div>'
    + '</div>';
  }

  function wireWidget(root, vin, demand) {
    var btn = root.getElementById("lp-btn");
    var sheet = root.getElementById("lp-sheet");
    var scrim = root.getElementById("lp-scrim");
    var phone = root.getElementById("lp-phone");
    var confirm = root.getElementById("lp-confirm");
    var err = root.getElementById("lp-err");
    var fine = root.getElementById("lp-fine");
    var consent = root.getElementById("lp-consent");
    var consentLabel = root.getElementById("lp-consent-label");
    var watching = false;
    // Tracks whether the CURRENT sheet session ended in a submit. Reset on
    // every open; set true on a successful watch. Read by closeSheet() to
    // decide whether the close is an ABANDON or just the sheet tidying itself
    // away after success — without it, every successful watch would also fire
    // an abandon event and the funnel numbers would be nonsense.
    var submittedThisSession = false;

    // Watching this car and consenting to texts are two SEPARATE, genuinely
    // optional choices — the button below is NEVER gated by this checkbox.
    // (A2P/carrier review requires this: bundling "use the feature" with
    // "agree to be texted" is forced consent, error 30923.) Unchecked by
    // default either way, per the earlier 30925 requirement.
    //
    // SCOPE NOTE — read before editing: this text defines the OUTER LIMIT of
    // what may ever be sent to this watcher. "Similar vehicles" is deliberately
    // pinned to SAME MAKE AND MODEL, because vague wording ("similar inventory")
    // would let a Wrangler watcher be texted about a Gladiator and reasonably
    // feel misled. If the arrival-matching logic is ever widened, this sentence
    // must be widened FIRST — never the other way around.
    //
    // Watchers who opted in under EARLIER, narrower wording are not covered by
    // this text; arrival alerts may only go to watchers who consented after
    // this copy shipped.
    consentLabel.textContent =
      "Optional: text me when the price drops on this vehicle, and when "
      + "similar vehicles (same make and model) arrive. I agree to receive automated "
      + "marketing text messages about this vehicle and similar inventory from this "
      + "dealer at the number above. Consent is not a condition of purchase.";
    fine.textContent = "Msg & data rates may apply. Msg frequency varies. Reply STOP to opt out, HELP for help.";

    // The submit button states the OUTCOME of the checkbox as it stands right
    // now. This exists because the checkbox sits between the phone field and a
    // big blue button and was losing to momentum: shoppers entered a number,
    // tapped submit, and ended up with a watch and NO alerts — while the sheet
    // headline had just promised "get a text when this price drops." They
    // weren't declining, they were skimming.
    //
    // Naming the outcome on the button converts a missed checkbox into an
    // informed choice at the exact moment of decision. Critically this does NOT
    // gate anything — the button stays fully enabled either way, which is the
    // A2P forced-consent requirement (error 30923). It only tells the truth
    // about what is about to happen.
    function syncConfirmLabel() {
      var lbl = root.getElementById("lp-confirm-lbl");
      if (lbl) lbl.textContent = consent.checked ? "Start watching" : "Watch without texts";
    }
    consent.addEventListener("change", syncConfirmLabel);

    function openSheet() {
      sheet.classList.add("open"); scrim.classList.add("open");
      markSheetOpen(true);
      // Reset every time the sheet opens — never silently pre-checked, and
      // never left disabled from a previous in-flight submission.
      consent.checked = false;
      confirm.disabled = false;
      submittedThisSession = false;
      syncConfirmLabel();
      lpEvent("lp_watch_intent", {
        item_id: vin,
        item_condition: (demand && demand.condition) || null,
        page_type: ascPageType("vdp"),
        element_type: "item_details",
        element_subtype: "cta_button",
        element_text: "Watch this car",
        event_action: "click",
        event_action_result: "popup",
        flow_name: "alert",
        flow_outcome: "start",
        page_location: window.location.href,
      });
      setTimeout(function () { phone.focus(); }, 280);
    }
    function closeSheet() {
      var wasOpen = sheet.classList.contains("open");
      sheet.classList.remove("open"); scrim.classList.remove("open");
      markSheetOpen(false);
      // The signal LotPulse has never had: someone wanted this car enough to
      // open the form, then left without giving a number. VIN is included so
      // a pattern on a specific vehicle is visible; nothing identifying is —
      // this person deliberately did not give us their info.
      //
      // `watching` is checked as well as submittedThisSession: the success
      // panel now stays open inside the sheet, so dismissing the sheet AFTER a
      // successful watch would otherwise be miscounted as an abandon and would
      // corrupt the funnel this event exists to measure.
      if (wasOpen && !submittedThisSession && !watching) {
        lpEvent("lp_watch_abandoned", {
          item_id: vin,
          item_condition: (demand && demand.condition) || null,
          page_type: ascPageType("vdp"),
          element_type: "form",
          event_action: "click",
          event_action_result: "close",
          flow_name: "alert",
          flow_outcome: "close",
          page_location: window.location.href,
        });
      }
    }

    // Swap the sheet's form for the success panel. Everything above the panel is
    // hidden rather than removed, so nothing has to be re-rendered if the
    // shopper reopens the sheet later.
    function showDone(smsEnabled, mydriveUrl, hasName) {
      var sel = ["h3", ".psub", ".perks", ".field", ".consent", "#lp-confirm", "#lp-fine"];
      sel.forEach(function (q) {
        var el = sheet.querySelector(q);
        if (el) el.style.display = "none";
      });
      var doneEl = root.getElementById("lp-done");
      var h = root.getElementById("lp-done-h");
      var pEl = root.getElementById("lp-done-p");
      if (h) h.textContent = smsEnabled ? "You're all set" : "You're watching this car";
      if (pEl) {
        pEl.textContent = smsEnabled
          ? "We'll text you the moment this price drops. Reply STOP anytime."
          : "No texts will be sent. Bookmark your list below to check back on this car.";
      }
      var box = sheet.querySelector(".mdbox");
      if (mydriveUrl) {
        var urlEl = root.getElementById("lp-md-url");
        var openEl = root.getElementById("lp-md-open");
        // Displayed and COPIED URL stays clean — the shopper is going to
        // bookmark this, and campaign params on a personal link are noise.
        // Only the tap-through is tagged, so MyDrive's own analytics can tell
        // how many people actually open their list from this panel.
        if (urlEl) urlEl.textContent = mydriveUrl.replace(/^https?:\/\//, "");
        var taggedUrl = mydriveUrl
          + (mydriveUrl.indexOf("?") === -1 ? "?" : "&")
          + "utm_source=lotpulse&utm_medium=widget&utm_campaign=watch_confirm";
        if (openEl) openEl.setAttribute("href", taggedUrl);
        var copyBtn = root.getElementById("lp-md-copy");
        if (copyBtn) {
          copyBtn.addEventListener("click", function () {
            var done = function () { copyBtn.textContent = "Copied"; };
            try {
              if (navigator.clipboard && navigator.clipboard.writeText) {
                navigator.clipboard.writeText(mydriveUrl).then(done, function () {});
              } else {
                // Older mobile browsers: select the text so a long-press copy works.
                var r = document.createRange();
                r.selectNodeContents(root.getElementById("lp-md-url"));
                var selc = window.getSelection(); selc.removeAllRanges(); selc.addRange(r);
                done();
              }
            } catch (e) { /* leave the label alone if copy isn't available */ }
          });
        }
      } else if (box) {
        // No token (patch not run) — hide the box rather than show an empty one.
        box.style.display = "none";
      }
      if (doneEl) doneEl.style.display = "block";
      wireNameStep(smsEnabled, mydriveUrl, hasName);
    }

    // Optional first name, asked only AFTER the watch is saved, so it can never
    // cost a conversion. Shown only when there's a MyDrive token to tie it to
    // and the shopper has no name on file yet. The API cleans the name (format
    // + profanity) and silently drops anything it rejects; this side only
    // blocks an empty Save. Wired once per sheet: a reopened sheet keeps
    // whatever state the box was left in.
    var nameWired = false;
    function wireNameStep(smsEnabled, mydriveUrl, hasName) {
      var box = root.getElementById("lp-nm");
      if (!box || nameWired) return;
      var m = mydriveUrl && /[?&]t=([0-9a-f]{32})/i.exec(mydriveUrl);
      if (!m || hasName) return;
      nameWired = true;
      var token = m[1];
      var input = root.getElementById("lp-nm-in");
      var save = root.getElementById("lp-nm-save");
      var nmErr = root.getElementById("lp-nm-err");
      var skip = root.getElementById("lp-nm-skip");
      skip.textContent = smsEnabled
        ? "Skip it anytime. Your alerts are already on."
        : "Skip it anytime. You're already watching this car.";
      box.style.display = "block";

      function submitName() {
        var v = (input.value || "").replace(/\s+/g, " ").trim();
        if (!v) {
          nmErr.textContent = "Enter a first name, or just skip it.";
          nmErr.style.display = "block";
          return;
        }
        save.disabled = true;
        apiPost("/v1/watch/name", { token: token, firstName: v }).then(function (res) {
          if (!res.ok) {
            save.disabled = false;
            nmErr.textContent = "Couldn't save that. Try again.";
            nmErr.style.display = "block";
            return;
          }
          // Same message whether the API kept or dropped the name, on purpose.
          box.className = "nmbox saved";
          box.textContent = "Saved. Your car list is personalized.";
          lpEvent("lp_name_added", {
            element_type: "form",
            form_type: "alert",
            event_action: "click",
            event_action_result: "complete",
            page_type: ascPageType("vdp"),
            page_location: window.location.href,
          });
        }).catch(function () {
          save.disabled = false;
          nmErr.textContent = "Network error. Try again.";
          nmErr.style.display = "block";
        });
      }

      input.addEventListener("input", function () { nmErr.style.display = "none"; });
      input.addEventListener("keydown", function (e) {
        if (e.key === "Enter") { e.preventDefault(); submitName(); }
      });
      save.addEventListener("click", submitName);
    }

    btn.addEventListener("click", function () { if (!watching) openSheet(); });
    scrim.addEventListener("click", closeSheet);

    phone.addEventListener("input", function (e) {
      var d = e.target.value.replace(/\D/g, "").slice(0, 10);
      var out = d;
      if (d.length > 6) out = "(" + d.slice(0, 3) + ") " + d.slice(3, 6) + "-" + d.slice(6);
      else if (d.length > 3) out = "(" + d.slice(0, 3) + ") " + d.slice(3);
      e.target.value = out;
    });

    confirm.addEventListener("click", function () {
      err.style.display = "none";
      var raw = phone.value.replace(/\D/g, "");
      if (raw.length !== 10) {
        err.textContent = "Enter a valid 10-digit mobile number.";
        err.style.display = "block";
        return;
      }
      var smsConsent = consent.checked;
      confirm.disabled = true;
      // gclid/clientId ride along so a watch can later be tied to the ad click
      // and the visitor's session. Harmless extra fields if the API ignores them.
      apiPost("/v1/watch", {
        vin: vin, phone: raw, smsConsent: smsConsent,
        gclid: getGclid(), clientId: getClientId(), vid: getVinpopVid(),
      }).then(function (res) {
        confirm.disabled = false;
        if (!res.ok) {
          err.textContent = (res.json && res.json.error) || "Something went wrong. Try again.";
          err.style.display = "block";
          return;
        }
        watching = true;
        submittedThisSession = true;
        markWatched(vin);
        lpEvent("lp_watch_created", {
          item_id: vin,
          item_condition: (demand && demand.condition) || null,
          page_type: ascPageType("vdp"),
          element_type: "form",
          form_type: "alert",
          event_action: "click",
          event_action_result: "complete",
          flow_name: "alert",
          flow_outcome: "submit",
          sms_consent: !!(res.json && res.json.smsEnabled),
          page_location: window.location.href,
        });
        // Show the confirmation panel IN the sheet rather than closing it. The
        // sheet used to just vanish, which for a no-consent shopper meant they
        // handed over a phone number and saw nothing at all. Now everyone gets
        // their private list link; for the no-texts case it is the only thing
        // they get, and it is the whole reason MyDrive exists.
        var smsEnabled = !!(res.json && res.json.smsEnabled);
        var mdUrl = (res.json && res.json.mydriveUrl) || null;
        showDone(smsEnabled, mdUrl, !!(res.json && res.json.hasName));
        root.getElementById("lp-lbl").textContent = smsEnabled ? "Watching — we'll text you" : "Watching this car";
        btn.classList.add("watching");
        var promiseEl = root.getElementById("lp-promise");
        if (promiseEl) promiseEl.style.display = "none";
        var subEl = root.getElementById("lp-sub");
        if (subEl) {
          subEl.style.display = "block";
          subEl.textContent = smsEnabled
            ? "You're all set. Reply STOP anytime."
            : "You're all set — no texts will be sent.";
        }
        var n = (res.json && res.json.watchers) != null ? res.json.watchers : (demand.watchers + 1);
        root.getElementById("lp-wn").textContent = n;
        root.getElementById("lp-wn2").textContent = n;
      }).catch(function () {
        confirm.disabled = false;
        err.textContent = "Network error. Try again.";
        err.style.display = "block";
      });
    });
  }

  // ════════════════════════════════════════════════════════════════════════
  // SRP (search-results / inventory-listing) mode
  // ════════════════════════════════════════════════════════════════════════
  // Activates ONLY when boot() finds no single VDP-style VIN. Renders a small
  // "Watch" icon over each vehicle card instead of the full VDP widget, and
  // every icon shares ONE bottom sheet (rather than one sheet per card) so a
  // 30-listing page doesn't end up with 30 duplicate sheets in the DOM.
  //
  // HONEST CAVEAT: this is a v1 written without having inspected a real Big O
  // search-results page yet (same situation the VDP widget was in before we
  // saw an actual price-box layout — and that took two rounds to place
  // correctly). It anchors only to vehicles exposed via data-vin-style
  // attributes per card, because that's the only signal that also gives us a
  // DOM element to attach near. If the real SRP turns out to expose VINs only
  // via a JSON-LD ItemList with no per-card attribute, this needs a follow-up
  // pass once we see the actual markup — same as VDP's anchor logic did.
  // ════════════════════════════════════════════════════════════════════════

  // True if walking up from el reaches a <div class="hit"> ancestor — the
  // real card boundary. Used below to prefer well-anchored discoveries.
  function hasHitAncestor(el) {
    var node = el;
    for (var i = 0; i < 8 && node; i++) {
      if (node.classList && node.classList.contains("hit")) return true;
      node = node.parentElement;
    }
    return false;
  }

  function findAllVins() {
    var out = [], indexOf = {}; // vin -> index in out[]

    // Some Big O pages emit the SAME vin twice: once on a sibling wrapper
    // (data-vehicle-vin, NOT inside .hit — a bad anchor) and once as plain
    // text properly nested inside .hit (a good anchor). Whichever method
    // below runs first must not "lock in" a bad anchor and block the good
    // one from ever overriding it — so dedup by quality, not by arrival order.
    function consider(vin, el, mapped) {
      if (!vin) return;
      var verified = hasHitAncestor(el);
      if (indexOf.hasOwnProperty(vin)) {
        var idx = indexOf[vin];
        if (verified && !out[idx].verified) out[idx] = { vin: vin, el: el, verified: true };
        return;
      }
      indexOf[vin] = out.length;
      out.push({ vin: vin, el: el, verified: verified, mapped: !!mapped });
    }

    // Method 1: grid-view template — VIN sits in a real attribute.
    var els = document.querySelectorAll("[data-vin],[data-vehicle-vin],[itemprop='vehicleIdentificationNumber']");
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      var raw = el.getAttribute("data-vin") || el.getAttribute("data-vehicle-vin") ||
                el.getAttribute("content") || el.textContent;
      consider(cleanVin(raw), el);
    }
    // Method 2: Dealer Inspire's list-view template (confirmed on a real Big
    // O mobile page) prints "VIN: <vin>" as plain text inside
    // [data-testid='vin-number'] instead of an attribute. No attribute to
    // read here — pull the VIN out of the text itself.
    var vinTextEls = document.querySelectorAll("[data-testid='vin-number']");
    for (var k = 0; k < vinTextEls.length; k++) {
      var m = (vinTextEls[k].textContent || "").match(/\b([A-HJ-NPR-Z0-9]{17})\b/);
      consider(m ? cleanVin(m[1]) : null, vinTextEls[k]);
    }
    // Method 3: Dealer.com cards with NO per-card VIN element.
    // On DDC the only per-card VIN is the Capital One financing button's
    // data-vin (confirmed by Elements inspection, Aug 2026). KIMA's NEW SRP
    // cards don't render that Capital One block at all (new cards show OEM
    // incentives instead), so Methods 1-2 find nothing and no button mounts.
    // Map cards back to VINs through page-level data instead:
    //   (a) a link in the card whose path matches a JSON-LD vehicle's url
    //   (b) a card [data-uuid] matching DDC.dataLayer.vehicles[].uuid
    // Both are no-ops when the signal is absent, so DI and used DDC cards are
    // untouched (and consider() still prefers any real data-vin it finds).
    var maps = vinMapsFromPageData();
    if (maps.byPath) {
      var links = document.querySelectorAll("a[href]");
      for (var a = 0; a < links.length; a++) {
        var p = normPath(links[a].getAttribute("href"));
        if (p && maps.byPath[p] && inRealCard(links[a])) consider(maps.byPath[p], links[a], true);
      }
    }
    if (maps.byUuid) {
      var uu = document.querySelectorAll("[data-uuid]");
      for (var u = 0; u < uu.length; u++) {
        var id = uu[u].getAttribute("data-uuid");
        if (id && maps.byUuid[id] && inRealCard(uu[u])) consider(maps.byUuid[id], uu[u], true);
      }
    }
    return out;
  }

  // Method 3 only: the matched element must resolve to a card that owns a
  // native CTA stack. Without this, the FIRST matching link on the page wins
  // the VIN (e.g. a "recently viewed" strip above the grid) and the real
  // card link is discarded as a duplicate.
  function inRealCard(el) {
    try { return !!findCtaStack(findCardContainer(el)); } catch (e) { return false; }
  }

  function normPath(href) {
    if (!href) return null;
    try {
      var p = new URL(href, window.location.href).pathname.replace(/\/+$/, "").toLowerCase();
      return p.length > 1 ? p : null;
    } catch (e) { return null; }
  }

  // Page-level VIN maps for Method 3. Cached per call site is unnecessary:
  // this runs on the debounced scan only, and both sources are small.
  function vinMapsFromPageData() {
    var byPath = null, byUuid = null;
    function walk(node) {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) { for (var i = 0; i < node.length; i++) walk(node[i]); return; }
      if (node.vehicleIdentificationNumber) {
        var v = cleanVin(node.vehicleIdentificationNumber);
        var urls = [node.url, node["@id"], node.offers && node.offers.url];
        for (var j = 0; j < urls.length; j++) {
          var p = typeof urls[j] === "string" ? normPath(urls[j]) : null;
          if (v && p) { byPath = byPath || {}; byPath[p] = v; }
        }
      }
      for (var k in node) { if (typeof node[k] === "object") walk(node[k]); }
    }
    var scripts = document.querySelectorAll('script[type="application/ld+json"]');
    for (var s = 0; s < scripts.length; s++) {
      try { walk(JSON.parse(scripts[s].textContent)); } catch (e) { /* ignore */ }
    }
    try {
      var vs = window.DDC && window.DDC.dataLayer && window.DDC.dataLayer.vehicles;
      if (vs && vs.length) {
        for (var q = 0; q < vs.length; q++) {
          var vv = cleanVin(vs[q] && vs[q].vin), id = vs[q] && vs[q].uuid;
          if (vv && id) { byUuid = byUuid || {}; byUuid[id] = vv; }
        }
      }
    } catch (e) { /* ignore */ }
    return { byPath: byPath, byUuid: byUuid };
  }

  // Walk up from a VIN's source element to find the card boundary. Dealer
  // Inspire's listing template wraps each result in <div class="hit"> —
  // confirmed against a real Big O search-results page — so prefer that.
  // Other platforms won't have it, so fall back to the generic "nearest
  // ancestor with a photo" heuristic, same proxy logic as before.
  // How many DISTINCT vehicles does this subtree describe? Counting distinct
  // VINs (not VIN-bearing elements) matters because one card often carries the
  // same VIN twice — an attribute on a wrapper and the plain text inside.
  function distinctVinCount(root) {
    if (!root || !root.querySelectorAll) return 0;
    var els = root.querySelectorAll(
      "[data-vin],[data-vehicle-vin],[itemprop='vehicleIdentificationNumber'],[data-testid='vin-number']");
    var seen = {}, n = 0;
    for (var i = 0; i < els.length; i++) {
      var raw = els[i].getAttribute("data-vin") || els[i].getAttribute("data-vehicle-vin")
              || els[i].getAttribute("content") || els[i].textContent || "";
      var m = String(raw).toUpperCase().match(/[A-HJ-NPR-Z0-9]{17}/);
      if (m && !seen[m[0]]) { seen[m[0]] = true; n++; }
    }
    return n;
  }

  function findCardContainer(el) {
    var node = el;
    for (var i = 0; i < 8 && node; i++) {
      if (node.classList && node.classList.contains("hit")) return node;
      node = node.parentElement;
    }
    // Platform-independent boundary: climb while the ancestor still describes
    // exactly ONE vehicle, and stop the level before it starts swallowing
    // sibling cards. This replaced a "nearest ancestor containing an <img>"
    // heuristic that broke on Dealer.com, where promotional banners sit inside
    // the card region — the walk latched onto the banner and parked the watch
    // icon on ad creative instead of the vehicle.
    //
    // Second-order fix: a promo tile carries ZERO vins, so it never trips the
    // distinctVinCount>1 break — the climb happily grows past the true card
    // boundary and merges in the neighboring ad tile, which is exactly what
    // put the watch icon over promotional banner content on a live DDC SRP.
    // Once a level already contains the card's own CTA stack (DDC's
    // .vehicle-ctas, or DI's per-card markers), that level structurally IS
    // the card — stop there regardless of what 0-VIN siblings sit beyond it.
    var best = el, cur = el.parentElement;
    for (var j = 0; j < 10 && cur && cur !== document.body; j++) {
      if (distinctVinCount(cur) > 1) break;
      // A level holding TWO cards' CTA stacks has already swallowed a sibling
      // card. Matters for cards with zero VIN elements (KIMA new), where the
      // VIN-count break above can never fire.
      if (cur.querySelectorAll && cur.querySelectorAll(".vehicle-ctas, .hit-additional-ctas").length > 1) break;
      best = cur;
      if (cur.querySelector && cur.querySelector(
        ".vehicle-ctas, [data-testid^='vehicle-cta-'], .hit-additional-ctas")) break;
      cur = cur.parentElement;
    }
    return best;
  }

  // True if an element is genuinely rendered on screen right now — not just
  // present in the DOM. display:none, visibility:hidden, or a hidden
  // ancestor all fail this. Needed because some dealer templates keep a
  // SECOND, hidden copy of the CTA stack in the DOM (for a different
  // breakpoint), and a plain querySelector can't tell the two apart.
  function isVisible(el) {
    if (!el) return false;
    var cs = window.getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden") return false;
    return el.offsetWidth > 0 || el.offsetHeight > 0 || el.getClientRects().length > 0;
  }

  // Within a card, find its native CTA button stack if it has one — Dealer
  // Inspire's is `.hit-additional-ctas`, holding "Get Your Lowest Price" /
  // "View Details" as full-width stacked buttons. Joining that stack with a
  // matching button looks native and stays compact; falling back to a
  // floating icon (below) is for templates with no such stack.
  //
  // IMPORTANT: a card can contain MORE THAN ONE element matching this
  // selector (e.g. a hidden duplicate for another breakpoint) — picking the
  // first match blindly can land our button in a container that's never
  // actually shown, which mounts cleanly with zero errors and is still
  // invisible. So this checks every match and returns the first VISIBLE one.
  function findCtaStack(cardEl) {
    // Dealer.com: confirmed via live DOM inspection that SRP cards carry the
    // same .vehicle-ctas button stack as the VDP (price-btn children). Join
    // it the same way — a real full-width button matching the surrounding
    // CTAs beats the floating icon overlay below, which exists for platforms
    // with no recognizable native stack at all.
    var ddcStack = cardEl.querySelector(".vehicle-ctas");
    if (ddcStack && isVisible(ddcStack)) return ddcStack;
    // AutoWall (Long Honda of Albany, Oct 2026): every CTA on the card
    // (RunMyLease "Unlock Instant Price", TradePending payment/trade) is
    // injected by a third-party script AFTER .product-desc, at its own pace —
    // none of them exist in the server HTML. Appending to the end of
    // .product-desc (server-rendered: name, specs, empty tp_ slots) puts the
    // button directly under the specs and above the vendor CTAs, and nothing
    // that renders late can land above it and push it around.
    var awDesc = cardEl.querySelector(".product-box > .product-desc");
    if (awDesc && isVisible(awDesc)) return awDesc;
    var stacks = cardEl.querySelectorAll(".hit-additional-ctas");
    for (var i = 0; i < stacks.length; i++) {
      if (isVisible(stacks[i])) return stacks[i];
    }
    var ctaEls = cardEl.querySelectorAll("[data-testid^='vehicle-cta-']");
    for (var j = 0; j < ctaEls.length; j++) {
      var parent = ctaEls[j].parentElement;
      if (parent && isVisible(parent)) return parent;
    }
    return null; // nothing usable — caller falls back to the icon overlay
  }

  var srpSheetHost = null;
  var srpActiveVin = null;
  // Mirrors the VDP flag: set on a successful SRP watch so the shared sheet's
  // close() can tell "closed after success" from a genuine abandon.
  var srpSubmittedThisSession = false;

  function ensureSrpSheet() {
    if (srpSheetHost) return srpSheetHost;
    var host = document.createElement("div");
    host.id = "lotpulse-srp-sheet-host";
    document.body.appendChild(host);
    var root = host.attachShadow ? host.attachShadow({ mode: "open" }) : host;
    root.innerHTML = srpSheetHtml();
    wireSrpSheet(root, host);
    srpSheetHost = host;
    return host;
  }

  function srpSheetHtml() {
    // Same visual language and consent pattern as the VDP sheet — optional,
    // unchecked-by-default checkbox that never gates the submit button.
    return ''
      + '<style>'
      + ':host,*{box-sizing:border-box}'
      + '.scrim{position:fixed;inset:0;background:rgba(13,18,28,.5);opacity:0;pointer-events:none;'
      +   'transition:opacity .22s;z-index:2147483646}'
      + '.scrim.open{opacity:1;pointer-events:auto}'
      // Same viewport cap + internal scroll as the VDP sheet — see the note there.
      + '.sheet{position:fixed;left:0;right:0;bottom:0;z-index:2147483647;max-width:480px;margin:0 auto;'
      +   'background:#fff;border-radius:24px 24px 0 0;padding:10px 22px 26px;'
      +   'max-height:92vh;max-height:92dvh;overflow-y:auto;-webkit-overflow-scrolling:touch;'
      +   'padding-bottom:calc(26px + env(safe-area-inset-bottom,0px));'
      +   'transform:translateY(105%);transition:transform .3s cubic-bezier(.32,.72,.2,1);'
      +   'box-shadow:0 -16px 56px rgba(13,18,28,.22);'
      +   'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}'
      + '.sheet.open{transform:translateY(0)}'
      + '.grab{width:40px;height:4px;border-radius:2px;background:#E4E7E4;margin:0 auto 12px}'
      + 'h3{font-size:20px;font-weight:800;color:#14181D;margin:0 0 5px;letter-spacing:-.02em}'
      + '.psub{font-size:13.5px;color:#5C6670;margin:0 0 12px;line-height:1.4}'
      + '.perks{list-style:none;margin:0 0 12px;padding:0}'
      + '.perks li{display:flex;gap:10px;align-items:center;font-size:13.5px;line-height:1.35;color:#2A323A;padding:4px 0}'
      + '.perks .pk{width:30px;height:30px;border-radius:9px;flex-shrink:0;display:flex;align-items:center;'
      +   'justify-content:center;background:#EAF1FF;color:#1F4FE0}'
      + '.field{display:flex;align-items:center;gap:10px;border:1.5px solid #E4E7E4;border-radius:13px;'
      +   'padding:15px;margin-bottom:12px}'
      + '.field:focus-within{border-color:#1F4FE0;box-shadow:0 0 0 4px rgba(31,79,224,.12)}'
      + '.cc{font-weight:700;color:#5C6670;font-size:15px}'
      + 'input{border:0;outline:0;flex:1;font-family:inherit;font-size:17px;font-weight:600;'
      +   'color:#14181D;background:transparent;min-width:0}'
      + '.consent{display:flex;align-items:flex-start;gap:10px;margin:2px 0 12px;cursor:pointer;position:relative}'
      + '.consent input[type=checkbox]{position:absolute;left:0;top:0;width:23px;height:23px;'
      +   'margin:0;opacity:0;cursor:pointer;z-index:2}'
      + '.consent .cbx{width:23px;height:23px;flex-shrink:0;border:2.5px solid #8A93A3;border-radius:6px;'
      +   'background:#fff;box-shadow:0 1px 2px rgba(20,24,29,.08);position:relative}'
      + '.consent input[type=checkbox]:checked + .cbx{background:#1F4FE0;border-color:#1F4FE0}'
      + '.consent input[type=checkbox]:checked + .cbx::after{content:"";position:absolute;left:6px;top:2px;'
      +   'width:6px;height:10px;border:solid #fff;border-width:0 2px 2px 0;transform:rotate(45deg)}'
      + '.consent label{font-size:12.5px;line-height:1.4;color:#3A434D;cursor:pointer}'
      + '.btn{width:100%;border:0;cursor:pointer;background:#1F4FE0;color:#fff;border-radius:13px;'
      +   'padding:16px;font-size:16px;font-weight:700;font-family:inherit}'
      + '.btn:disabled{background:#C7D3EE;cursor:not-allowed}'
      + '.fine{font-size:10.5px;line-height:1.5;color:#9AA29C;margin-top:11px}'
      + '.err{color:#DE3730;font-size:13px;font-weight:600;margin-bottom:10px;display:none}'
      // Post-submit confirmation panel, same as the VDP sheet's. Before Nov 17
      // the SRP sheet just closed on submit, so a shopper who declined texts
      // handed over a number and got nothing back: no confirmation, no name
      // step, no MyDrive link.
      + '.done{display:none;text-align:center;padding:6px 0 2px}'
      + '.done .tick{width:52px;height:52px;border-radius:50%;background:#EAF6EF;color:#1E8E5A;'
      +   'display:flex;align-items:center;justify-content:center;margin:0 auto 14px}'
      + '.done h4{font-size:19px;font-weight:800;color:#14181D;margin:0 0 6px;letter-spacing:-.01em}'
      + '.done p{font-size:13.5px;color:#5C6670;margin:0 0 16px;line-height:1.45}'
      + '.mdbox{background:#F5F8FF;border:1px solid #D6E2FF;border-radius:13px;padding:14px;text-align:left}'
      + '.mdbox .lbl{font-size:10.5px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;'
      +   'color:#1F4FE0;margin-bottom:7px}'
      + '.mdbox .url{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px;'
      +   'color:#3A434D;word-break:break-all;line-height:1.45;margin-bottom:11px}'
      + '.mdbtns{display:flex;gap:8px}'
      + '.mdbtns a,.mdbtns button{flex:1;border:0;cursor:pointer;font-family:inherit;font-size:13.5px;'
      +   'font-weight:700;padding:11px;border-radius:10px;text-align:center;text-decoration:none;'
      +   'transition:background .14s}'
      + '.mdbtns a{background:#1F4FE0;color:#fff}'
      + '.mdbtns a:hover{background:#1740B8}'
      + '.mdbtns button{background:#fff;color:#1F4FE0;border:1px solid #C7D4F8}'
      + '.mdbtns button:hover{background:#EAF1FF}'
      + '.nmbox{display:none;background:#fff;border:1px solid #E4E7E4;border-radius:13px;padding:13px 14px;'
      +   'text-align:left;margin:0 0 12px}'
      + '.nmbox .nmq{font-size:13.5px;color:#2A323A;line-height:1.4;margin:0 0 9px}'
      + '.nmrow{display:flex;gap:8px}'
      + '.nmrow input{flex:1;min-width:0;border:1.5px solid #E4E7E4;border-radius:10px;padding:10px 12px;'
      +   'font-family:inherit;font-size:16px;font-weight:600;color:#14181D;background:#fff;outline:0;'
      +   'transition:border-color .15s,box-shadow .15s}'
      + '.nmrow input:focus{border-color:#1F4FE0;box-shadow:0 0 0 4px rgba(31,79,224,.12)}'
      + '.nmrow button{border:0;cursor:pointer;font-family:inherit;font-size:13.5px;font-weight:700;'
      +   'padding:0 16px;border-radius:10px;background:#1F4FE0;color:#fff;transition:background .14s}'
      + '.nmrow button:hover{background:#1740B8}'
      + '.nmrow button:disabled{background:#C7D3EE;cursor:default}'
      + '.nmbox .nmerr{display:none;color:#DE3730;font-size:12.5px;font-weight:600;margin-top:7px}'
      + '.nmbox .nmskip{font-size:11.5px;color:#9AA29C;margin-top:7px}'
      + '.nmbox.saved{text-align:center;color:#1E8E5A;font-size:13.5px;font-weight:700}'
      + '.donebtn{width:100%;margin-top:12px;border:1px solid #E4E7E4;background:#fff;color:#2A323A;'
      +   'border-radius:13px;padding:13px;font-size:15px;font-weight:700;font-family:inherit;cursor:pointer}'
      + '.donebtn:hover{background:#F6F7F6}'
      + '</style>'
      + '<div class="scrim" id="s-scrim"></div>'
      + '<div class="sheet" id="s-sheet" role="dialog" aria-modal="true">'
      +   '<div class="grab"></div>'
      +   '<div id="s-form">'
      +   '<h3>Get a text when this price drops</h3>'
      +   '<p class="psub">No forms to fill out. Just your number \u2014 and check the box below if you want the text alerts when the price drops.</p>'
      +   '<ul class="perks">'
      +     '<li><span class="pk"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg></span>Price drops — you hear first, before the listing updates</li>'
      +     '<li><span class="pk"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z"/></svg></span>Demand alerts — know when others start watching</li>'
      +     '<li><span class="pk"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg></span>Sold notice — never chase a car that\'s already gone</li>'
      +     '<li><span class="pk"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14M12 5l7 7-7 7"/></svg></span>New arrivals — when another one like it lands on the lot</li>'
      +   '</ul>'
      +   '<div class="err" id="s-err"></div>'
      +   '<div class="field"><span class="cc">+1</span>'
      +     '<input type="tel" inputmode="tel" placeholder="(555) 555-0134" id="s-phone" autocomplete="tel" name="tel"></div>'
      +   '<div class="consent"><input type="checkbox" id="s-consent">'
      +     '<span class="cbx" aria-hidden="true"></span>'
      +     '<label for="s-consent" id="s-consent-label"></label></div>'
      +   '<button class="btn" id="s-confirm"><span id="s-confirm-lbl">Watch without texts</span></button>'
      +   '<div class="fine" id="s-fine"></div>'
      +   '</div>'
      +   '<div class="done" id="s-done"></div>'
      +   '<div class="fine" style="margin-top:4px">'
      +     '<a href="https://lotpulse.io/privacy.html" target="_blank" rel="noopener" style="color:inherit;text-decoration:underline">Privacy Policy</a>'
      +     ' &nbsp;·&nbsp; '
      +     '<a href="https://lotpulse.io/terms.html" target="_blank" rel="noopener" style="color:inherit;text-decoration:underline">SMS Terms</a>'
      +   '</div>'
      + '</div>';
  }

  function wireSrpSheet(root, host) {
    var scrim = root.getElementById("s-scrim");
    var sheet = root.getElementById("s-sheet");
    var phone = root.getElementById("s-phone");
    var consent = root.getElementById("s-consent");
    var consentLabel = root.getElementById("s-consent-label");
    var confirm = root.getElementById("s-confirm");
    var err = root.getElementById("s-err");
    var fine = root.getElementById("s-fine");

    // Watching this car and consenting to texts are two SEPARATE, genuinely
    // optional choices — confirm is NEVER gated by this checkbox (A2P error
    // 30923, forced consent). Unchecked by default either way (30925).
    //
    // MUST STAY IDENTICAL to the VDP sheet's consent text — a shopper who opts
    // in from a listing page and one who opts in from a vehicle page are
    // agreeing to exactly the same thing. See the scope note on the VDP copy.
    consentLabel.textContent =
      "Optional: text me when the price drops on this vehicle, and when "
      + "similar vehicles (same make and model) arrive. I agree to receive automated "
      + "marketing text messages about this vehicle and similar inventory from this "
      + "dealer at the number above. Consent is not a condition of purchase.";
    fine.textContent = "Msg & data rates may apply. Msg frequency varies. Reply STOP to opt out, HELP for help.";

    // Mirrors the VDP sheet: the button names the outcome of the checkbox as it
    // currently stands, without ever gating submission. See the note there.
    function syncConfirmLabel() {
      var lbl = root.getElementById("s-confirm-lbl");
      if (lbl) lbl.textContent = consent.checked ? "Start watching" : "Watch without texts";
    }
    consent.addEventListener("change", syncConfirmLabel);

    var form = root.getElementById("s-form");
    var doneEl = root.getElementById("s-done");

    function open() {
      // The sheet is shared by every card, so each open starts back on the
      // form even if the last car's confirmation is still in it.
      form.style.display = "block";
      doneEl.style.display = "none";
      doneEl.innerHTML = "";
      sheet.classList.add("open"); scrim.classList.add("open");
      markSheetOpen(true);
      consent.checked = false;
      confirm.disabled = false;
      srpSubmittedThisSession = false;
      err.style.display = "none"; phone.value = "";
      syncConfirmLabel();
      lpEvent("lp_watch_intent", {
        item_id: srpActiveVin,
        page_type: ascPageType("srp"),
        element_type: "item_details",
        element_subtype: "cta_button",
        element_text: "Watch this car",
        event_action: "click",
        event_action_result: "popup",
        flow_name: "alert",
        flow_outcome: "start",
        page_location: window.location.href,
      });
      setTimeout(function () { phone.focus(); }, 280);
    }
    function close() {
      var wasOpen = sheet.classList.contains("open");
      sheet.classList.remove("open"); scrim.classList.remove("open");
      markSheetOpen(false);
      if (wasOpen && !srpSubmittedThisSession) {
        lpEvent("lp_watch_abandoned", {
          item_id: srpActiveVin,
          page_type: ascPageType("srp"),
          element_type: "form",
          event_action: "click",
          event_action_result: "close",
          flow_name: "alert",
          flow_outcome: "close",
          page_location: window.location.href,
        });
      }
    }
    host._lpOpen = open; // exposed so per-card icon clicks can trigger this shared sheet

    scrim.addEventListener("click", close);
    phone.addEventListener("input", function (e) {
      var d = e.target.value.replace(/\D/g, "").slice(0, 10);
      var out = d;
      if (d.length > 6) out = "(" + d.slice(0, 3) + ") " + d.slice(3, 6) + "-" + d.slice(6);
      else if (d.length > 3) out = "(" + d.slice(0, 3) + ") " + d.slice(3);
      e.target.value = out;
    });

    confirm.addEventListener("click", function () {
      err.style.display = "none";
      var raw = phone.value.replace(/\D/g, "");
      if (raw.length !== 10) {
        err.textContent = "Enter a valid 10-digit mobile number.";
        err.style.display = "block";
        return;
      }
      if (!srpActiveVin) return;
      var smsConsent = consent.checked;
      confirm.disabled = true;
      apiPost("/v1/watch", {
        vin: srpActiveVin, phone: raw, smsConsent: smsConsent,
        gclid: getGclid(), clientId: getClientId(), vid: getVinpopVid(),
      }).then(function (res) {
        // A rejected watch used to fall through here too: the sheet closed and
        // the card turned green as if it had worked. Mirror the VDP sheet.
        if (!res || !res.ok) {
          confirm.disabled = false;
          err.textContent = (res && res.json && res.json.error) || "Something went wrong. Try again.";
          err.style.display = "block";
          return;
        }
        srpSubmittedThisSession = true;
        markWatched(srpActiveVin);
        var smsEnabled = !!(res.json && res.json.smsEnabled);
        lpEvent("lp_watch_created", {
          item_id: srpActiveVin,
          page_type: ascPageType("srp"),
          element_type: "form",
          form_type: "alert",
          event_action: "click",
          event_action_result: "complete",
          flow_name: "alert",
          flow_outcome: "submit",
          sms_consent: smsEnabled,
          page_location: window.location.href,
        });
        showSrpDone(smsEnabled, (res.json && res.json.mydriveUrl) || null, !!(res.json && res.json.hasName));
        var el = document.querySelector('[data-lp-srp="' + srpActiveVin + '"]');
        if (el) {
          el.style.background = "#1E8E5A";
          if (el.getAttribute("data-lp-mode") === "button") {
            // .lp-srp-btn sets background/color/border with !important, so a
            // plain inline style never showed: the "watched" card stayed white.
            el.style.setProperty("background", "#1E8E5A", "important");
            el.style.setProperty("border-color", "#1E8E5A", "important");
            el.style.setProperty("color", "#fff", "important");
            el.style.setProperty("justify-content", "center", "important");
            el.textContent = smsEnabled ? "\u2713 Watching \u2014 We'll text you" : "\u2713 Watching this car";
            el.classList.remove("lp-stack");
            if (srpFitObserver) srpFitObserver.unobserve(el);
          } else {
            el.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#fff" '
              + 'stroke-width="3" stroke-linecap="round" stroke-linejoin="round">'
              + '<polyline points="20 6 9 17 4 12"/></svg>';
          }
        }
      }).catch(function () {
        confirm.disabled = false;
        err.textContent = "Network error. Try again.";
        err.style.display = "block";
      });
    });

    // Same confirmation as the VDP sheet: heading, MyDrive link, and the
    // optional first-name step. Rebuilt on every success (the sheet is shared
    // across cards), so no listeners or state leak from one car to the next.
    function showSrpDone(smsEnabled, mydriveUrl, hasName) {
      var m = mydriveUrl && /[?&]t=([0-9a-f]{32})/i.exec(mydriveUrl);
      var askName = !!(m && !hasName);
      doneEl.innerHTML = ''
        + '<div class="tick"><svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg></div>'
        + '<h4 id="s-done-h"></h4>'
        + '<p id="s-done-p"></p>'
        + '<div class="nmbox" id="s-nm">'
        +   '<div class="nmq">Add your first name to personalize your car list. The dealer will see it too.</div>'
        +   '<div class="nmrow">'
        +     '<input type="text" id="s-nm-in" maxlength="30" placeholder="First name (optional)" '
        +       'autocomplete="given-name" name="given-name" enterkeyhint="done" aria-label="First name (optional)">'
        +     '<button type="button" id="s-nm-save">Save</button>'
        +   '</div>'
        +   '<div class="nmerr" id="s-nm-err"></div>'
        +   '<div class="nmskip" id="s-nm-skip"></div>'
        + '</div>'
        + '<div class="mdbox" id="s-md">'
        +   '<div class="lbl">Your car list</div>'
        +   '<div class="url" id="s-md-url"></div>'
        +   '<div class="mdbtns">'
        +     '<a id="s-md-open" href="#" target="_blank" rel="noopener">Open my list</a>'
        +     '<button type="button" id="s-md-copy">Copy link</button>'
        +   '</div>'
        + '</div>'
        + '<button type="button" class="donebtn" id="s-done-close">Keep browsing</button>';
      root.getElementById("s-done-h").textContent = smsEnabled ? "You're all set" : "You're watching this car";
      root.getElementById("s-done-p").textContent = smsEnabled
        ? "We'll text you the moment this price drops. Reply STOP anytime."
        : "No texts will be sent. Bookmark your list below to check back on this car.";

      if (mydriveUrl) {
        var urlEl = root.getElementById("s-md-url");
        urlEl.textContent = mydriveUrl.replace(/^https?:\/\//, "");
        root.getElementById("s-md-open").setAttribute("href", mydriveUrl
          + (mydriveUrl.indexOf("?") === -1 ? "?" : "&")
          + "utm_source=lotpulse&utm_medium=widget&utm_campaign=watch_confirm");
        var copyBtn = root.getElementById("s-md-copy");
        copyBtn.addEventListener("click", function () {
          var done = function () { copyBtn.textContent = "Copied"; };
          try {
            if (navigator.clipboard && navigator.clipboard.writeText) {
              navigator.clipboard.writeText(mydriveUrl).then(done, function () {});
            } else {
              var r = document.createRange();
              r.selectNodeContents(urlEl);
              var selc = window.getSelection(); selc.removeAllRanges(); selc.addRange(r);
              done();
            }
          } catch (e) { /* leave the label alone if copy isn't available */ }
        });
      } else {
        root.getElementById("s-md").style.display = "none";
      }

      if (askName) {
        var token = m[1];
        var box = root.getElementById("s-nm");
        var input = root.getElementById("s-nm-in");
        var save = root.getElementById("s-nm-save");
        var nmErr = root.getElementById("s-nm-err");
        root.getElementById("s-nm-skip").textContent = smsEnabled
          ? "Skip it anytime. Your alerts are already on."
          : "Skip it anytime. You're already watching this car.";
        box.style.display = "block";
        var submitName = function () {
          var v = (input.value || "").replace(/\s+/g, " ").trim();
          if (!v) {
            nmErr.textContent = "Enter a first name, or just skip it.";
            nmErr.style.display = "block";
            return;
          }
          save.disabled = true;
          apiPost("/v1/watch/name", { token: token, firstName: v }).then(function (r) {
            if (!r.ok) {
              save.disabled = false;
              nmErr.textContent = "Couldn't save that. Try again.";
              nmErr.style.display = "block";
              return;
            }
            box.className = "nmbox saved";
            box.textContent = "Saved. Your car list is personalized.";
            lpEvent("lp_name_added", {
              element_type: "form",
              form_type: "alert",
              event_action: "click",
              event_action_result: "complete",
              page_type: ascPageType("srp"),
              page_location: window.location.href,
            });
          }).catch(function () {
            save.disabled = false;
            nmErr.textContent = "Network error. Try again.";
            nmErr.style.display = "block";
          });
        };
        input.addEventListener("input", function () { nmErr.style.display = "none"; });
        input.addEventListener("keydown", function (e) {
          if (e.key === "Enter") { e.preventDefault(); submitName(); }
        });
        save.addEventListener("click", submitName);
      }

      root.getElementById("s-done-close").addEventListener("click", close);
      form.style.display = "none";
      doneEl.style.display = "block";
      sheet.scrollTop = 0;
    }
  }

  // One <style> tag for the SRP button (pseudo-states and the dot's pulse
  // can't be done with inline styles). Prefixed + !important where dealer
  // themes commonly restyle generic <button>s.
  // Two-line layout, applied by CSS (container/media queries) and by
  // fitSrpButton() below. `pre` scopes it, e.g. ".lp-srp-btn.lp-stack".
  function srpStackCss(pre) {
    return pre + "{flex-direction:column!important;justify-content:center!important;gap:2px!important;padding:8px 10px!important}"
      + pre + " .lp-srp-r{font-size:12.5px;font-weight:600}"
      + pre + " .lp-srp-r svg{display:none}";
  }
  var SRP_STACK_CSS = srpStackCss(".lp-srp-btn");

  // The CSS queries above only work where the card is a size container
  // (AutoWall) or the whole window is tiny. Dealer Inspire grids can be
  // ~220px per card on a wide desktop (Hoover Toyota, Nov 30), where both
  // halves overlapped. So each button also measures itself: if the two halves
  // don't fit side by side, it gets .lp-stack. One shared ResizeObserver
  // re-checks on any size change (grid reflow, window resize, late fonts).
  var srpFitObserver = null;
  // Width the one-line layout needs, measured on a hidden off-screen copy of
  // the button that never gets .lp-stack. Measuring the live button instead
  // (Nov 30 version) flickered on Hoover (Dec 2): the stacked layout has less
  // padding and hides the chevron, so a stacked button measured as "fits",
  // un-stacked, measured as "doesn't fit", re-stacked, several times a second.
  // The copy's width doesn't depend on the live button's state, so it can't loop.
  var srpMeasurer = null;
  function srpRowWidth() {
    var src = document.querySelector(".lp-srp-btn .lp-srp-l");
    if (!src) return 0;
    if (!srpMeasurer || !srpMeasurer.isConnected) {
      srpMeasurer = document.createElement("button");
      srpMeasurer.type = "button";
      srpMeasurer.className = "lp-srp-btn";
      srpMeasurer.setAttribute("aria-hidden", "true");
      srpMeasurer.tabIndex = -1;
      srpMeasurer.innerHTML = src.parentNode.innerHTML;
      srpMeasurer.style.cssText = "position:absolute!important;left:-10000px!important;top:0!important;"
        + "visibility:hidden!important;pointer-events:none!important;width:max-content!important";
      document.body.appendChild(srpMeasurer);
    }
    return srpMeasurer.offsetWidth;
  }
  function fitSrpButton(btn, rowWidth) {
    var l = btn.querySelector(".lp-srp-l"), r = btn.querySelector(".lp-srp-r");
    if (!l || !r) { btn.classList.remove("lp-stack"); return; } // watched state: plain text
    var avail = btn.offsetWidth; // border-box; the same whether stacked or not
    if (avail <= 0) return; // not laid out yet (hidden card); the observer will call again
    var need = rowWidth || srpRowWidth();
    if (!need) return;
    btn.classList.toggle("lp-stack", need + 4 > avail); // 4 = breathing room
  }
  function watchSrpFit(btn) {
    fitSrpButton(btn);
    if (!window.ResizeObserver) return;
    if (!srpFitObserver) {
      srpFitObserver = new ResizeObserver(function (entries) {
        var w = srpRowWidth(); // once per batch, not per button
        for (var i = 0; i < entries.length; i++) fitSrpButton(entries[i].target, w);
      });
    }
    srpFitObserver.observe(btn);
  }

  function ensureSrpStyle() {
    if (document.getElementById("lp-srp-style")) return;
    var st = document.createElement("style");
    st.id = "lp-srp-style";
    st.textContent =
      ".lp-srp-btn{display:flex!important;align-items:center;justify-content:space-between;gap:10px;"
      + "width:100%;flex-shrink:0;flex-basis:auto;box-sizing:border-box;margin:10px 0!important;"
      + "padding:11px 14px!important;background:#fff!important;color:#1F4FE0!important;"
      + "border:2px solid #1F4FE0!important;border-radius:10px!important;cursor:pointer;text-transform:none!important;"
      + "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif!important;line-height:1.2!important;"
      + "letter-spacing:normal!important;box-shadow:none!important;transition:background .15s}"
      + ".lp-srp-btn:hover{background:#EEF3FF!important}"
      + ".lp-srp-btn:focus-visible{outline:3px solid #9DB5F5;outline-offset:2px}"
      + ".lp-srp-l{display:flex;align-items:center;gap:10px;font-size:15px;font-weight:600;min-width:0;white-space:nowrap}"
      + ".lp-srp-r{display:flex;align-items:center;gap:3px;font-size:12px;font-weight:500;color:#0C447C;white-space:nowrap}"
      + ".lp-srp-dot{width:9px;height:9px;border-radius:50%;background:#22C55E;flex-shrink:0;animation:lpSrpPulse 1.8s infinite}"
      + "@keyframes lpSrpPulse{0%{box-shadow:0 0 0 0 rgba(34,197,94,.55)}70%{box-shadow:0 0 0 8px rgba(34,197,94,0)}100%{box-shadow:0 0 0 0 rgba(34,197,94,0)}}"
      + "@media (prefers-reduced-motion:reduce){.lp-srp-dot{animation:none}}"
      // Narrow cards: instead of dropping the right half, stack the button on
      // two lines ("Watch this car" / "For price drops!") so every store
      // carries the same message. AutoWall's .product-desc declares
      // container-type:inline-size and its cards are only ~230px inside; the
      // container query catches that, the media query catches tiny phones.
      // Inert on any platform whose card isn't a size container.
      + "@media (max-width:300px){" + SRP_STACK_CSS + "}"
      + "@container (max-width:290px){" + SRP_STACK_CSS + "}"
      // Measured fallback for every other platform (see fitSrpButton).
      + srpStackCss(".lp-srp-btn.lp-stack");
    (document.head || document.documentElement).appendChild(st);
  }

  function mountSrpButton(vin, cardEl) {
    if (cardEl.querySelector('[data-lp-srp="' + vin + '"]')) return false; // already mounted

    var stack = findCtaStack(cardEl);
    var btn = document.createElement("button");
    btn.type = "button";
    btn.setAttribute("data-lp-srp", vin);

    if (stack) {
      // Join the card's own CTA button stack — same width/rhythm as "Get
      // Your Lowest Price" / "View Details", so it reads as part of the
      // page instead of a foreign overlay. This is the slim, compelling
      // version: one clear line, no extra height.
      btn.setAttribute("data-lp-mode", "button");
      btn.setAttribute("aria-label", "Watch this car for price drops");
      // Option A "live outline" (Oct 2026): every other block in a dealer CTA
      // stack is a solid fill, so a white outlined button with a live green
      // dot is what contrasts instead of blending in as one more slab.
      ensureSrpStyle();
      btn.className = "lp-srp-btn";
      btn.innerHTML =
        '<span class="lp-srp-l"><span class="lp-srp-dot" aria-hidden="true"></span>'
        + '<span>Watch this car</span></span>'
        + '<span class="lp-srp-r">For price drops! '
        + '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" '
        + 'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 6 15 12 9 18"></polyline></svg></span>';
      // This stack is sized by Dealer Inspire to fit exactly the 2 buttons
      // it ships with — confirmed by measuring it at ~95px tall, almost
      // exactly 2 buttons' worth. Adding a 3rd button without forcing the
      // container to grow gets silently clipped or squashed to nothing,
      // which is consistent with everything mounting correctly (per the
      // console logs) while staying invisible on screen.
      stack.style.height = "auto";
      stack.style.maxHeight = "none";
      stack.style.overflow = "visible";
      // DDC SRP cards order their CTAs as .price-btn.cst-btn-0 (the ePrice /
      // "Request More Info" image button), then cst-btn-1 (window sticker),
      // then async financing blocks (Capital One, Chase). Appending to the end
      // buries the watch button under the financing stack — and that block
      // renders late, so the button's position would also visibly jump.
      // Insert immediately AFTER cst-btn-0 instead: stable, server-rendered,
      // and directly beneath the primary CTA. Other platforms have no
      // cst-btn-0, so they append exactly as before.
      var eprice = stack.querySelector(":scope > .cst-btn-0, :scope > [class*='cst-btn-0']");
      if (eprice && eprice.parentNode === stack) {
        stack.insertBefore(btn, eprice.nextSibling);
      } else {
        stack.appendChild(btn);
      }
      watchSrpFit(btn);
    } else {
      // No native CTA stack on this template — fall back to a small
      // floating icon over the photo rather than guessing at button styling.
      btn.setAttribute("data-lp-mode", "icon");
      btn.setAttribute("title", "Watch this car \u2014 get a text if the price drops");
      btn.style.cssText =
        "position:absolute;top:10px;right:10px;z-index:50;width:38px;height:38px;border-radius:50%;"
        + "background:rgba(20,24,29,.78);display:flex;align-items:center;justify-content:center;"
        + "cursor:pointer;backdrop-filter:blur(4px);transition:transform .12s,background .15s;padding:0;";
      btn.innerHTML =
        '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2.4" '
        + 'stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/>'
        + '<circle cx="12" cy="12" r="3"/></svg>';
      btn.addEventListener("mouseenter", function () { btn.style.transform = "scale(1.08)"; });
      btn.addEventListener("mouseleave", function () { btn.style.transform = "scale(1)"; });
      var cs = window.getComputedStyle(cardEl);
      if (cs.position === "static") cardEl.style.position = "relative";
      cardEl.appendChild(btn);
    }

    btn.addEventListener("click", function (e) {
      e.preventDefault(); e.stopPropagation(); // don't follow the card's own link-through
      srpActiveVin = vin;
      var sheetHost = ensureSrpSheet();
      if (sheetHost._lpOpen) sheetHost._lpOpen();
    });
    return true;
  }

  // Reports the button's actual rendered state — removes the need to keep
  // guessing at CSS causes. Tells us in one line whether it's collapsed to
  // zero size, actively hidden via display/visibility/opacity, or visible
  // but clipped by a specific named ancestor with overflow:hidden.
  function reportGeometry(vin, btn) {
    var rect = btn.getBoundingClientRect();
    var cs = window.getComputedStyle(btn);
    var clipper = null;
    var node = btn.parentElement;
    for (var i = 0; i < 10 && node; i++) {
      var ncs = window.getComputedStyle(node);
      var nRect = node.getBoundingClientRect();
      var hidesOverflow = ncs.overflow === "hidden" || ncs.overflowY === "hidden";
      var ancestorBottom = nRect.top + nRect.height;
      var btnBottom = rect.top + rect.height;
      if (hidesOverflow && ancestorBottom < btnBottom - 1) {
        clipper = (node.className || node.tagName) + " (ancestor h=" + Math.round(nRect.height) + "px, overflow=" + ncs.overflow + ")";
        break;
      }
      node = node.parentElement;
    }
    console.log("[LotPulse] geometry for " + vin + ": "
      + "w=" + Math.round(rect.width) + " h=" + Math.round(rect.height)
      + " display=" + cs.display + " visibility=" + cs.visibility + " opacity=" + cs.opacity
      + (clipper ? " | CLIPPED BY: " + clipper : " | no clipping ancestor found in first 10 levels"));
  }

  function mountAllSrp(found) {
    found.forEach(function (entry) {
      var card = findCardContainer(entry.el);
      // Page-data matches (Method 3) only mount INTO a real card CTA stack —
      // never the floating-icon fallback — so a stray matching link outside
      // the results grid can't park a button somewhere arbitrary.
      if (entry.mapped && !findCtaStack(card)) return;
      var hadHit = card && card.classList && card.classList.contains("hit");
      var didMount = mountSrpButton(entry.vin, card);
      if (didMount) {
        console.log("[LotPulse] mounted on " + entry.vin
          + " (card boundary: " + (hadHit ? ".hit" : "generic-fallback") + ")");
        var mountedBtn = card.querySelector('[data-lp-srp="' + entry.vin + '"]');
        if (mountedBtn) reportGeometry(entry.vin, mountedBtn);
        emitWidgetView(entry.vin, null, "srp");
      }
    });
  }

  // Some listing grids render cards a beat after our first check (lazy
  // load), and a single VDP never needs this, so this is bounded — same
  // ~6s safety window as the VDP anchor-wait, not an indefinite observer.
  var srpWatchStarted = false;
  function watchSrpForLateCards() {
    if (srpWatchStarted) return;
    srpWatchStarted = true;

    // ── Why an OBSERVER and not a bounded poll ───────────────────────────────
    // The old version polled every 500ms and gave up after ~12s. That failed
    // badly on Dealer.com: a live KIMA SRP logged "0 vehicle element(s), 29
    // distinct VIN(s) in JSON-LD" at boot, yet querying [data-vin] after
    // scrolling returned 78 elements across 29 cards. DDC renders each card's
    // VIN-bearing block (the Capital One financing widget) only as the card
    // scrolls into view, so almost every card materialised long after the poll
    // window had closed — exactly one or two cards ever got a button.
    //
    // On an infinite-scroll listing there is no moment when "all cards" exist,
    // so any fixed deadline is wrong by construction. The observer stays alive
    // for the life of the page and picks up cards whenever they arrive.
    //
    // Cost control, since this runs on a 196-vehicle page:
    //   • Debounced — a burst of DOM mutations triggers ONE scan, not fifty.
    //   • mountSrpButton() returns immediately if the card already has a
    //     button, so re-scanning is cheap and idempotent.
    //   • The observer only watches childList/subtree, not attributes, so
    //     routine style and class churn doesn't wake it.
    var everFound = false;
    var pending = null;

    function scan() {
      pending = null;
      var found = findAllVins();
      if (found.length) { everFound = true; mountAllSrp(found); }
    }
    function scheduleScan() {
      if (pending) return;
      pending = setTimeout(scan, 250);
    }

    scan(); // immediate first pass

    if (typeof MutationObserver !== "undefined") {
      try {
        new MutationObserver(scheduleScan).observe(document.body, {
          childList: true, subtree: true,
        });
      } catch (e) {
        console.warn("[LotPulse] MutationObserver failed, falling back to polling:", e);
      }
    }

    // Belt-and-braces for anything the observer misses (some frameworks swap
    // whole subtrees in ways that can race a debounce). A handful of spaced
    // re-scans, then stop — the observer is the real mechanism.
    [1000, 2500, 5000, 10000].forEach(function (ms) { setTimeout(scan, ms); });

    setTimeout(function () {
      if (!everFound) {
        console.warn("[LotPulse] no vehicles found on this page after 10s. "
          + "Either this isn't an inventory page, or the VIN markup here doesn't "
          + "match any known pattern yet.");
      }
    }, 10500);
  }

  // ── Boot ────────────────────────────────────────────────────────────────────
  function boot() {
    // Check for a LISTING page (many vehicles) before a single VDP. A real
    // VDP only ever has one VIN-bearing element; a listing grid has many.
    // Checking multiplicity FIRST is the fix for a real bug: findVin()'s
    // single-result early-return was grabbing just the page's FIRST card and
    // mounting the full VDP widget into that one card's CTA slot on
    // search-results pages — because Dealer Inspire reuses the same
    // `vehicle-cta-N` naming on SRP cards that it uses on VDP price boxes.
    var initial = findAllVins();
    var ldVins = findAllJsonLdVins();
    console.log("[LotPulse] initial page scan: " + initial.length + " vehicle element(s), "
      + ldVins.length + " distinct VIN(s) in JSON-LD");
    if (initial.length >= 2 || ldVins.length >= 2) {
      console.log("[LotPulse] SRP mode active"
        + (initial.length < 2
          ? " (via JSON-LD multiplicity — cards not in the DOM yet; VDP mode suppressed so we can't mount a watch card for an arbitrary vehicle. Watching for cards to lazy-load.)"
          : ""));
      mountAllSrp(initial);
      watchSrpForLateCards();
      return;
    }

    var vin = findVin();
    if (vin) {
      console.log("[LotPulse] VDP mode active, vin=" + vin);
      // Mount IMMEDIATELY with placeholder counts — never gate rendering on
      // the API. A cold-starting or slow backend previously meant no widget
      // at all (only a console.warn), which is invisible to a normal visitor
      // and fatal to an A2P reviewer. Real numbers hydrate when the fetch
      // resolves; wireWidget shares this same object so it sees them too.
      var demand = { watchers: 0 };
      mountWhenAnchorReady(vin, demand);
      apiGet("/v1/vehicle/" + vin + "/demand").then(function (d) {
        if (d && typeof d === "object" && !d.error) {
          for (var k in d) demand[k] = d[k];
          hydrateDemand(demand);
          console.log("[LotPulse] demand hydrated: " + (demand.watchers || 0) + " watcher(s)");
        }
      }).catch(function (e) {
        console.warn("[LotPulse] demand fetch failed (widget still active):", e);
      });
      return;
    }

    // Neither matched yet — could be a slow-loading listing page whose cards
    // haven't rendered. Give it a bounded retry instead of giving up.
    console.log("[LotPulse] no VIN found yet — watching for late-loading cards");
    watchSrpForLateCards();
  }

  // Some Dealer Inspire pages build the right-rail CTA slots late. Rather than
  // mount once and give up, watch the DOM for up to ~6s and inject the moment
  // the anchor exists. This makes placement robust across new/used/slow pages.
  function mountWhenAnchorReady(vin, demand) {
    if (document.getElementById("lotpulse-widget-host")) return; // already mounted
    var anchor = pickAnchor();
    if (anchor && anchor.el && anchor.el.parentNode) {
      mountWidget(vin, demand);
      return;
    }
    var tries = 0;
    var obs = new MutationObserver(function () {
      if (document.getElementById("lotpulse-widget-host")) { obs.disconnect(); return; }
      var a = pickAnchor();
      if (a && a.el && a.el.parentNode) {
        obs.disconnect();
        mountWidget(vin, demand);
      }
    });
    obs.observe(document.body, { childList: true, subtree: true });
    // Safety stop after ~6s so we don't observe forever.
    var iv = setInterval(function () {
      tries++;
      if (document.getElementById("lotpulse-widget-host") || tries > 12) {
        clearInterval(iv); obs.disconnect();
      }
    }, 500);
  }

  // VDPs often render late (SPA-style). Wait for DOM, then give it a beat.
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", function () { setTimeout(boot, 400); });
  } else {
    setTimeout(boot, 400);
  }
})();
