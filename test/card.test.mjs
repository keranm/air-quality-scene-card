// Tests for dist/air-quality-scene-card.js. No dependencies: `node --test`.
//
// The card is a plain script (no exports), so each test run evaluates the real
// file in a fresh VM context with just enough DOM stubbed in, and picks the
// classes out of the stub customElements registry it defines them into.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const SRC = readFileSync(new URL("../dist/air-quality-scene-card.js", import.meta.url), "utf8");

/** Minimal stand-in for a DOM node: records innerHTML, hands out more stubs. */
const node = () => {
  const n = {
    innerHTML: "",
    textContent: "",
    scrollTop: 0,
    hidden: false,
    dataset: {},
    style: { setProperty() {}, getPropertyValue: () => "", removeProperty() {} },
    addEventListener() {},
    focus() {},
    querySelector: () => node(),
  };
  return n;
};

function load({ bundled = false } = {}) {
  const src = bundled ? SRC.replace("const BUNDLED = false;", "const BUNDLED = true;") : SRC;
  assert.notEqual(src, bundled ? SRC : null, "BUNDLED marker must exist exactly as the sync script expects");
  const registry = new Map([["home-assistant", class {}]]);
  const ctx = {
    HTMLElement: class {},
    customElements: {
      get: (t) => registry.get(t),
      define: (t, c) => {
        if (registry.has(t)) throw new Error(`${t} already defined`);
        registry.set(t, c);
      },
      whenDefined: () => Promise.resolve(),
    },
    window: { customCards: [] },
    document: { body: { style: node().style }, createElement: (t) => ({ tagName: t }) },
    console: { info() {} },
    setTimeout,
    Intl,
    Date,
  };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  return { registry, window: ctx.window };
}

const entity = (state, attributes = {}) => ({
  state: String(state),
  last_updated: "2026-12-21T00:00:00Z",
  attributes,
});

/** A card wired to a fake hass, with its DOM stubbed so _update and
 *  _renderOverlay can run. */
function makeCard(Card, config, states, entities = {}) {
  const card = new Card();
  card.setConfig(config);
  card._hass = { states, entities, locale: { language: "en" }, callWS: async () => ({}) };
  const root = node();
  const nodes = new Map();
  root.querySelector = (sel) => {
    if (!nodes.has(sel)) nodes.set(sel, node());
    return nodes.get(sel);
  };
  card.shadowRoot = root;
  return { card, nodes };
}

test("standalone build registers only the scene card tags", () => {
  const { registry, window } = load();
  assert.ok(registry.get("air-quality-scene-card"));
  assert.ok(registry.get("air-quality-scene-card-editor"));
  assert.equal(registry.get("airgradient-map-card"), undefined);
  assert.deepEqual(window.customCards.map((c) => c.type), ["air-quality-scene-card"]);
});

test("bundled build registers only the integration's tags", () => {
  const { registry, window } = load({ bundled: true });
  assert.equal(registry.get("air-quality-scene-card"), undefined);
  assert.ok(registry.get("airgradient-map-card"));
  assert.ok(registry.get("airgradient-map-card-editor"));
  assert.deepEqual(window.customCards.map((c) => c.type), ["airgradient-map-card"]);
});

test("both copies can load on one page without throwing", () => {
  const { registry } = load({ bundled: true });
  // Simulate the HACS copy evaluating second, into the same registry.
  const ctx = {
    HTMLElement: class {},
    customElements: { get: (t) => registry.get(t), define: (t, c) => registry.set(t, c), whenDefined: () => Promise.resolve() },
    window: { customCards: [] },
    document: {},
    console: { info() {} },
    setTimeout,
  };
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx);
  assert.ok(registry.get("air-quality-scene-card"));
  assert.ok(registry.get("airgradient-map-card"));
});

test("a hostile location name is escaped in the detail sheet", () => {
  const { registry } = load({ bundled: true });
  const evil = `<img src=x onerror="alert(1)">`;
  const { card, nodes } = makeCard(
    registry.get("airgradient-map-card"),
    { entity: "sensor.x_pm2_5" },
    { "sensor.x_pm2_5": entity(12, { device_class: "pm25", friendly_name: `${evil} PM2.5` }) }
  );
  card._renderOverlay(true);
  const html = nodes.get(".sheet-body").innerHTML;
  assert.ok(!html.includes("<img"), "raw markup from the name reached innerHTML");
  assert.ok(html.includes("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;"));
});

test("headline metric is inferred from device_class or entity_id", () => {
  const { registry } = load();
  const Card = registry.get("air-quality-scene-card");
  const metricFor = (id, attrs) => makeCard(Card, { entity: id }, { [id]: entity(1, attrs) }).card._metric().key;
  assert.equal(metricFor("sensor.a", { device_class: "carbon_dioxide" }), "co2");
  assert.equal(metricFor("sensor.a", { device_class: "pm10" }), "pm10");
  assert.equal(metricFor("sensor.kitchen_voc_index", {}), "voc");
  assert.equal(metricFor("sensor.kitchen_nox_index", {}), "nox");
  assert.equal(metricFor("sensor.anything", {}), "pm25");
});

test("chips discover siblings; a TVOC concentration is not the VOC index", () => {
  const { registry } = load();
  const states = {
    "sensor.k_pm2_5": entity(4, { device_class: "pm25" }),
    "sensor.k_temperature": entity(21.4, { device_class: "temperature" }),
    "sensor.k_voc_index": entity(100),
    "sensor.k_tvoc": entity(0.123, { device_class: "volatile_organic_compounds", unit_of_measurement: "mg/m³" }),
    "sensor.k_pm0_3_count": entity(360),
    "sensor.k_battery": entity(80, { device_class: "battery" }),
  };
  const entities = Object.fromEntries(Object.keys(states).map((id) => [id, { entity_id: id, device_id: "dev" }]));
  const { card, nodes } = makeCard(registry.get("air-quality-scene-card"), { entity: "sensor.k_pm2_5" }, states, entities);
  card._update();
  assert.equal(card._related.voc, "sensor.k_voc_index");
  assert.equal(card._related.tvoc, "sensor.k_tvoc");
  assert.equal(card._related.pm03, "sensor.k_pm0_3_count");
  const chips = nodes.get(".chips").innerHTML;
  assert.match(chips, /0\.123/, "mg/m³ readings keep three decimals");
  assert.doesNotMatch(chips, /battery/, "battery only shows when listed explicitly");
});

test("standard: who swaps the PM2.5 bands", () => {
  const { registry } = load();
  const Card = registry.get("air-quality-scene-card");
  const states = { "sensor.p": entity(20, { device_class: "pm25" }) };
  const epa = makeCard(Card, { entity: "sensor.p" }, states).card;
  const who = makeCard(Card, { entity: "sensor.p", standard: "who" }, states).card;
  assert.equal(epa._categoryFor(20).label, "Moderate");
  assert.equal(who._categoryFor(20).label, "Interim target 4");
  assert.equal(who._categoryFor(15).label, "Within WHO guideline");
});

test("setConfig rejects bad options", () => {
  const { registry } = load();
  const card = new (registry.get("air-quality-scene-card"))();
  assert.throws(() => card.setConfig({}), /entity/);
  assert.throws(() => card.setConfig({ entity: "sensor.a", metric: "ozone" }), /metric/);
  assert.throws(() => card.setConfig({ entity: "sensor.a", view: "round" }), /view/);
  assert.throws(() => card.setConfig({ entity: "sensor.a", standard: "eu" }), /standard/);
});

test("editor keeps YAML-only keys and never forces a metric", () => {
  const { registry } = load();
  const editor = new (registry.get("air-quality-scene-card-editor"))();
  editor._hass = { states: { "sensor.c": entity(600, { device_class: "carbon_dioxide" }) } };
  editor._config = {
    type: "custom:air-quality-scene-card",
    entity: "sensor.c",
    grid_options: { columns: 6 },
    visibility: [{ condition: "screen" }],
  };
  const out = editor._configFromForm({
    metric: "auto",
    entity: "sensor.c",
    view: "scene",
    standard: "epa",
    tap_mode: "details",
    chips_mode: "auto",
  });
  assert.equal(out.type, "custom:air-quality-scene-card");
  assert.deepEqual(out.grid_options, { columns: 6 });
  assert.deepEqual(out.visibility, [{ condition: "screen" }]);
  assert.equal("metric" in out, false);
  assert.equal("standard" in out, false, "standard only applies to PM2.5 / PM10");
});

test("map card editor defaults to its own type", () => {
  const { registry } = load({ bundled: true });
  const editor = new (registry.get("airgradient-map-card-editor"))();
  editor._hass = { states: {} };
  editor._config = undefined;
  assert.equal(editor._configFromForm({ entity: "sensor.x", chips_mode: "auto" }).type, "custom:airgradient-map-card");
});

test("map card picker prefers the integration's own PM2.5 sensor", () => {
  const { registry } = load({ bundled: true });
  const hass = {
    states: {
      "sensor.alpstuga_pm2_5": entity(3, { device_class: "pm25" }),
      "sensor.tinkair_pm2_5": entity(3, { device_class: "pm25" }),
    },
    entities: {
      "sensor.alpstuga_pm2_5": { platform: "matter" },
      "sensor.tinkair_pm2_5": { platform: "airgradient_public" },
    },
  };
  assert.equal(registry.get("airgradient-map-card").getStubConfig(hass).entity, "sensor.tinkair_pm2_5");
});
