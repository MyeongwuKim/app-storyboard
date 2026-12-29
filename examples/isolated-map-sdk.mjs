/**
 * 로컬 Vite 테스트 서버에서 지정한 SDK 로더 한 개만 교체한다.
 * 외부 스크립트, 타일, 실제 GPS를 사용하지 않고 앱의 경계·마커와 리스너를 재생한다.
 */
export function isolatedMapSdk({ loader, position, failure = false }) {
  if (!loader?.startsWith("/") || !Number.isFinite(position?.latitude) || !Number.isFinite(position?.longitude) ||
      Math.abs(position.latitude) > 85 || Math.abs(position.longitude) > 180) throw new Error("Invalid test map settings.");
  const coords = JSON.stringify({ latitude: position.latitude, longitude: position.longitude });
  return {
    name: "storyboard-isolated-map",
    apply: "serve",
    enforce: "pre",
    config() { return { define: { "import.meta.env.VITE_NCP_MAPS_KEY_ID": JSON.stringify("storyboard-map") } }; },
    load(id) {
      if (id.split("?")[0] !== loader) return;
      // 앱이 SDK를 import한 시점에만 테스트 위치를 설치한다. HTML이나 일반 버튼의 이벤트는 건드리지 않는다.
      return `
        (${installTestPosition})(${coords});
        export const getNaverMapAuthOrigin = () => location.origin;
        export const getNaverMapAuthHref = () => location.href;
        export async function loadNaverMapSdk() {
          if (location.hostname !== "127.0.0.1") throw new Error("The map fixture is loopback only.");
          if (${Boolean(failure)}) {
            document.body.dataset.storyboardSimulation = "map gps";
            throw new Error("Test map unavailable.");
          }
          window.naver ??= { maps: (${createMapApi})(${coords}) };
        }
      `;
    },
  };
}

function installTestPosition(coords) {
  if (location.hostname !== "127.0.0.1") return;
  Object.defineProperty(navigator, "geolocation", { value: {
    getCurrentPosition(done) {
      queueMicrotask(() => done({ coords: { ...coords, accuracy: 16 }, timestamp: Date.now() }));
    },
  } });
}

/** 앱이 생성하는 지도 객체와 이벤트만 지원한다. 마커 HTML이나 외부 이미지 주소는 실행하지 않는다. */
function createMapApi(gps) {
  const listeners = new WeakMap();
  const Event = {
    addListener(target, type, handler) {
      if (!listeners.has(target)) listeners.set(target, new Set());
      const item = { target, type, handler };
      listeners.get(target).add(item);
      if (type === "click" && target instanceof Marker) target.update();
      return item;
    },
    once(target, type, handler) {
      const item = Event.addListener(target, type, value => { Event.removeListener(item); handler(value); });
      return item;
    },
    removeListener(item) {
      listeners.get(item.target)?.delete(item);
      if (item.target instanceof Marker) item.target.update();
    },
    trigger(target, type, value) {
      if (type === "resize") target.draw();
      for (const item of [...(listeners.get(target) ?? [])]) if (item.type === type) item.handler(value);
    },
  };
  class Point {
    constructor(x, y) { this.x = x; this.y = y; }
  }
  // 메르카토르 좌표계의 정규화된 좌표. 경계·마커와 클릭 좌표에 같은 변환을 적용한다.
  class LatLng extends Point {
    constructor(lat, lng) {
      super((180 + lng) / 360, .5 - Math.asinh(Math.tan(lat * Math.PI / 180)) / (2 * Math.PI));
      this.lat = () => lat;
      this.lng = () => lng;
    }
  }
  class LatLngBounds {
    constructor(...points) {
      this.left = this.top = Infinity;
      this.right = this.bottom = -Infinity;
      points.forEach(p => this.extend(p));
    }
    extend({ x, y }) {
      this.left = Math.min(this.left, x);
      this.top = Math.min(this.top, y);
      this.right = Math.max(this.right, x);
      this.bottom = Math.max(this.bottom, y);
      return this;
    }
  }
  class MapView {
    constructor(container, { center, zoom = 10 }) {
      this.overlays = new Set();
      this.center = center;
      this.zoom = zoom;
      this.layer = document.createElement("div");
      this.layer.style.cssText = "position:relative;width:100%;height:100%;overflow:hidden;isolation:isolate;background:#ebf4f6";
      this.canvas = document.createElement("canvas");
      this.canvas.dataset.storyboardSimulation = "map gps";
      this.label = document.createElement("span");
      this.label.style.cssText = "position:absolute;bottom:16px;right:76px;background:#143144e8;color:white;font:600 11px sans-serif;border-radius:6px;padding:5px 8px;pointer-events:none";
      this.layer.append(this.canvas, this.label);
      container.replaceChildren(this.layer);
      this.canvas.onclick = event => {
        const x = this.center.x + (event.offsetX - this.canvas.width / 2) / this.scale;
        const y = this.center.y + (event.offsetY - this.canvas.height / 2) / this.scale;
        Event.trigger(this, "click", { coord: new LatLng(Math.atan(Math.sinh((.5 - y) * 2 * Math.PI)) * 180 / Math.PI, x * 360 - 180) });
      };
      this.draw();
      queueMicrotask(() => {
        Event.trigger(this, "init");
        Event.trigger(this, "tilesloaded");
      });
    }
    destroy() { this.layer.remove(); this.overlays.clear(); listeners.delete(this); }
    get scale() { return 256 * 2 ** this.zoom; }
    getZoom() { return this.zoom; }
    setZoom(zoom) { this.zoom = zoom; this.draw(); }
    setCenter(center) { this.center = center; this.draw(); }
    panTo(center) { this.setCenter(center); }
    getProjection() { return { fromCoordToOffset: point => this.project(point) }; }
    project({ x, y }) {
      return new Point((x - this.center.x) * this.scale + this.canvas.width / 2,
        (y - this.center.y) * this.scale + this.canvas.height / 2);
    }
    fitBounds(bounds, { top = 0, left = 0, right = 0, bottom = 0 } = {}) {
      const width = Math.max(1, this.layer.clientWidth - left - right);
      const height = Math.max(1, this.layer.clientHeight - top - bottom);
      if (!Number.isFinite(bounds.left)) return;
      this.zoom = Math.min(16, Math.log2(Math.min(width / (bounds.right - bounds.left), height / (bounds.bottom - bounds.top)) / 256));
      this.center = new Point((bounds.left + bounds.right + (right - left) / this.scale) / 2,
        (bounds.top + bounds.bottom + (bottom - top) / this.scale) / 2);
      this.draw();
    }
    schedule() {
      if (!this.pending) this.pending = requestAnimationFrame(() => { this.pending = null; this.draw(); });
    }
    draw() {
      const canvas = this.canvas;
      canvas.width = this.layer.clientWidth;
      canvas.height = this.layer.clientHeight;
      const ctx = canvas.getContext("2d");
      const here = this.project(new LatLng(gps.latitude, gps.longitude));
      const focused = Math.abs(here.x - canvas.width / 2) < .5 && Math.abs(here.y - canvas.height / 2) < .5;
      canvas.dataset.state = focused ? "position" : "area";
      this.label.textContent = (document.documentElement.lang === "en" ? "Simulated map · GPS" : "모의 지도 · GPS") + "  ×" + this.zoom.toFixed(1);
      for (const item of [...this.overlays].sort((a, b) => (a.zIndex ?? 0) - (b.zIndex ?? 0))) item.draw(ctx);
      Event.trigger(this, "idle");
    }
  }
  class Overlay {
    constructor({ map, ...options }) { Object.assign(this, options); this.setMap(map); }
    setMap(map) {
      this.map?.overlays.delete(this);
      this.map?.schedule();
      this.map = map;
      this.node?.remove();
      if (map) {
        map.overlays.add(this);
        map.schedule();
      }
    }
    draw(ctx) {
      ctx.beginPath();
      if (this.center) {
        const p = this.map.project(this.center);
        ctx.arc(p.x, p.y, this.radius * this.map.scale / 40075017 / Math.cos(this.center.lat() * Math.PI / 180), 0, 2 * Math.PI);
      } else {
        for (const path of this.paths ?? [this.path]) {
          path.forEach((point, i) => {
            const p = this.map.project(point);
            if (i === 0) ctx.moveTo(p.x, p.y);
            else ctx.lineTo(p.x, p.y);
          });
          if (this.paths) ctx.closePath();
        }
      }
      ctx.fillStyle = this.fillColor ?? "#fff";
      ctx.globalAlpha = this.fillOpacity ?? 0;
      ctx.fill("evenodd");
      ctx.strokeStyle = this.strokeColor ?? "#157575";
      ctx.globalAlpha = this.strokeOpacity ?? 1;
      ctx.lineWidth = this.strokeWeight ?? 2;
      ctx.stroke();
    }
  }
  class Marker extends Overlay {
    getPosition() { return this.position; }
    setPosition(position) { this.position = position; this.update(); }
    update() {
      if (!this.map) return;
      const clickable = [...(listeners.get(this) ?? [])].some(item => item.type === "click");
      if (!this.node || clickable !== (this.node.tagName === "BUTTON")) {
        this.node?.remove();
        this.node = document.createElement(clickable ? "button" : "span");
        this.node.style.cssText = "position:absolute;transform:translate(-50%,-50%);border:3px solid white;border-radius:50%;box-shadow:0 2px 6px #102a4350";
        this.node.title = this.title ?? "";
        if (clickable) {
          this.node.type = "button";
          this.node.style.cssText += ";background:#107970;width:32px;height:32px;cursor:pointer;color:white";
          this.node.textContent = "●";
          this.node.setAttribute("aria-label", this.title ?? "Marker");
          this.node.onclick = () => Event.trigger(this, "click", { coord: this.position });
        } else {
          this.node.style.cssText += ";background:#3279d8;width:16px;height:16px;pointer-events:none";
        }
      }
      if (this.node.parentNode !== this.map.layer) this.map.layer.append(this.node);
      const p = this.map.project(this.position);
      this.node.style.left = p.x + "px";
      this.node.style.top = p.y + "px";
    }
    draw() { this.update(); }
  }
  return { Map: MapView, Event, Point, Marker, LatLng, LatLngBounds, Polygon: Overlay, Circle: Overlay, Polyline: Overlay,
    MapTypeId: { NORMAL: "normal" }, jsContentLoaded: true };
}
