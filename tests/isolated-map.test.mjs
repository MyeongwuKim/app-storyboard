import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { isolatedMapSdk } from "../examples/isolated-map-sdk.mjs";

test("isolated SDK renders application markers, dispatches real clicks and avoids network and device location", async () => {
  const plugin = isolatedMapSdk({ loader: "/web/src/map.ts", position: { latitude: 37.7, longitude: 128.9 } });
  assert.equal(plugin.apply, "serve");
  assert.equal(plugin.load("/web/src/other-map.ts"), undefined);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const requests = [];
    await page.route("**/*", route => {
      requests.push(route.request().url());
      return route.fulfill({ contentType: "text/html", body: '<div id="map" style="width:390px;height:600px"></div>' });
    });
    await page.goto("http://127.0.0.1:4190");
    await page.addScriptTag({ type: "module", content: plugin.load("/web/src/map.ts") + `
      await loadNaverMapSdk();
      const { Map, Event, Marker, LatLng, LatLngBounds } = window.naver.maps;
      const map = new Map(document.querySelector("#map"), { zoom: 8, center: new LatLng(37, 128) });
      const marker = new Marker({ map, position: new LatLng(37.75, 128.95), title: "테스트 장소",
        icon: { content: '<img src="https://example.invalid/image">' } });
      Event.once(marker, "click", () => {
        document.body.dataset.clicked = "yes";
        marker.setMap(null);
      });
      map.fitBounds(new LatLngBounds(new LatLng(37.4, 128), new LatLng(38, 129)));
      navigator.geolocation.getCurrentPosition(p => document.body.dataset.position = p.coords.latitude);
    ` });
    await page.waitForSelector('canvas[data-storyboard-simulation="map gps"]', { timeout: 3000 });
    await page.waitForSelector('body[data-position="37.7"]', { timeout: 3000 });
    await page.getByRole("button", { name: "테스트 장소" }).click({ timeout: 2000 });
    assert.equal(await page.locator("body").getAttribute("data-clicked"), "yes");
    assert.equal(await page.getByRole("button").count(), 0);
    assert.deepEqual(requests, ["http://127.0.0.1:4190/"]);
  } finally {
    await browser.close();
  }
});

test("map and detail use the same read-only place and failures require the app error without a canvas", async () => {
  const { mapPlace, mapReadMocks, mapReadiness } = await import("../examples/masil-map-fixtures.mjs");
  const reads = mapReadMocks("test-only");
  assert.ok(reads.every(read => read.url.startsWith("/tour-api/")));
  const list = reads.find(read => read.url.includes("/areaBasedList2?") && read.url.endsWith("contentTypeId=12"));
  const [row] = list.json.response.body.items.item;
  const detail = reads.find(read => read.url.includes("/detailCommon2?"));
  assert.equal(new URL(detail.url, "http://127.0.0.1").searchParams.get("contentId"), row.contentid);
  assert.deepEqual(detail.json.response.body.items.item, [row]);
  assert.deepEqual(row, mapPlace);
  assert.ok(mapReadiness(true).visible.some(selector => selector.includes("지도를 불러오지 못했어요")));
  assert.ok(mapReadiness(true).hidden.some(selector => selector.includes("canvas")));
  assert.ok(mapReadiness(false).visible.some(selector => selector.includes("canvas")));
});
