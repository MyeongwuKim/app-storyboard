import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright";

const fields = ["x", "y", "width", "height", "max"] as const;
const properties = [
  "display",
  "position",
  "box-sizing",
  "flex-direction",
  "justify-content",
  "align-items",
  "grid-template-columns",
  "gap",
  "padding",
  "margin",
  "font-family",
  "font-size",
  "font-weight",
  "line-height",
  "color",
  "background-color",
  "border",
  "border-radius",
  "box-shadow",
  "overflow-x",
  "overflow-y",
  "object-fit",
  "opacity",
  "fill",
  "stroke",
  "stroke-width",
];
type Size = { width: number; height: number };
type Measurement = Partial<Record<(typeof fields)[number] | "count", number>> & {
  styles?: Record<string, string>;
};
type Step = { board: string; expect: string; source?: string; sourceExpect?: string; value?: string };
type Probe = { id: string; board: string; source?: string; expected?: Measurement };

/** 원본은 독립 실행 HTML 또는 같은 조건에서 먼저 고정한 PNG와 DOM 측정값이다. */
export type BrowserCase = Size & {
  id: string;
  reference: string;
  viewer?: Size;
  device?: "mobile" | "desktop";
  page?: string;
  root?: string;
  elements: Probe[];
  steps?: Step[];
  excluded?: string[];
};

function validSize({ width, height }: Size) {
  return [width, height].every((v) => Number.isInteger(v) && v > 0 && v <= 4096) && width * height <= 8_000_000;
}

// 신뢰하는 독립 실행 HTML 한 개만 가상 주소로 제공한다. file://로 원본 디렉터리를 열지 않는다.
async function isolated(browser: Browser, size: Size, html: Buffer) {
  const context = await browser.newContext({
    viewport: size,
    offline: true,
    serviceWorkers: "block",
    acceptDownloads: false,
    timezoneId: "UTC",
    locale: "en-US",
    reducedMotion: "reduce",
    deviceScaleFactor: 1,
  });
  const address = "https://benchmark.invalid/";
  let blocked = 0,
    errors = 0;
  const page = await context.newPage();
  try {
    await context.route("**/*", (route) => {
      const request = route.request();
      if (request.url() === address && request.isNavigationRequest() && request.frame() === page.mainFrame()) {
        return route.fulfill({
          body: html,
          contentType: "text/html; charset=utf-8",
          headers: {
            "Content-Security-Policy":
              "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'",
          },
        });
      }
      blocked++;
      return route.abort();
    });
    page.on("pageerror", () => errors++);
    page.on("console", (msg) => {
      if (msg.type() === "error") errors++;
    });
    page.setDefaultTimeout(2500);
    await page.goto(address, { timeout: 15000 });
    return {
      page,
      check: () => {
        if (blocked || errors || context.pages().length !== 1)
          throw Error("Blocked resource, popup or browser error");
      },
    };
  } catch (error) {
    await context.close();
    throw error;
  }
}

async function runSteps(page: Page, steps: Step[], original: boolean) {
  const outcomes = [];
  for (const [index, step] of steps.entries()) {
    const control = original ? step.source : step.board;
    const target = original ? step.sourceExpect : step.expect;
    if (!control || !target) throw Error("Missing interaction evidence");
    const trigger = page.locator(control);
    const goal = page.locator(target);
    const before = await goal.isVisible();
    let status = "correct";
    if (before) status = "unverified";
    else if (!(await trigger.count())) status = "missing";
    else {
      try {
        if (step.value === undefined) await trigger.click();
        else await trigger.fill(step.value);
      } catch {
        status = "unavailable";
      }
      if (status === "correct") {
        try {
          await goal.waitFor({ state: "visible", timeout: 1200 });
        } catch {
          status = "wrong";
        }
      }
    }
    outcomes.push({ index, control, target, before, status });
    if (original && status !== "correct") throw Error("Reference action could not be confirmed");
    if (status !== "correct") {
      for (let i = index + 1; i < steps.length; i++) {
        outcomes.push({
          index: i,
          control: steps[i].board,
          target: steps[i].expect,
          before: null,
          status: "unverified",
        });
      }
      break;
    }
  }
  return outcomes;
}

// 캔버스 확대 비율을 제거해 원본 CSS px 좌표로 환산한다. 캡처용 위치 조정 전에 측정한다.
async function measure(page: Page, item: BrowserCase, original: boolean) {
  await page.mouse.move(-10, -10);
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  const root = page.locator(original ? "html" : (item.root ?? ".chosen .mount")).first();
  const result = await root.evaluate(
    (node: HTMLElement, { selectors, properties, original }) => {
      const box = node.getBoundingClientRect();
      const scale = original ? 1 : box.width / node.offsetWidth;
      if (!Number.isFinite(scale) || scale <= 0) throw Error("Unmeasurable viewport");
      const viewport = original
        ? { width: innerWidth, height: innerHeight }
        : { width: node.offsetWidth, height: node.offsetHeight };
      const rows = selectors.map((selector) => {
        const list = node.querySelectorAll(selector);
        const el = list[0];
        if (!el) return { count: 0, width: 0, height: 0 };
        const rect = el.getBoundingClientRect();
        const css = getComputedStyle(el);
        const styles = Object.fromEntries(properties.map((p) => [p, css.getPropertyValue(p)]));
        return {
          x: (rect.left - (original ? 0 : box.left)) / scale,
          y: (rect.top - (original ? 0 : box.top)) / scale,
          width: rect.width / scale,
          height: rect.height / scale,
          count: list.length,
          max: Math.max(0, el.scrollHeight - el.clientHeight),
          styles,
        };
      });
      return { viewport, rows };
    },
    {
      selectors: item.elements.map((el) => (original ? (el.source ?? el.board) : el.board)),
      properties: Array.from(
        new Set([...properties, ...item.elements.flatMap((e) => Object.keys(e.expected?.styles ?? {}))]),
      ),
      original,
    },
  );
  if (!validSize(result.viewport)) throw Error("Invalid frame dimensions");
  if (original) {
    const png = await page.screenshot({ animations: "disabled", scale: "css" });
    return { ...result, png };
  }
  // 실제 캔버스 변환을 건드리면 뷰어 ResizeObserver가 재배치한다. 촬영용 복제본만 고정한다.
  await root.evaluate(async (node: HTMLElement) => {
    const copy = node.cloneNode(true) as HTMLElement;
    const style = getComputedStyle(node);
    Object.assign(copy.style, {
      position: "fixed",
      left: "0",
      top: "0",
      margin: "0",
      transform: "none",
      zIndex: "2147483647",
      width: style.width,
      height: style.height,
      overflow: style.overflow,
      scrollbarWidth: style.scrollbarWidth,
    });
    document.body.append(copy);
    const originals = [node, ...node.querySelectorAll("*")];
    [copy, ...copy.querySelectorAll("*")].forEach((el, i) => {
      el.scrollTop = originals[i].scrollTop;
      el.scrollLeft = originals[i].scrollLeft;
    });
    await Promise.all(Array.from(copy.querySelectorAll("img"), (image) => image.decode().catch(() => {})));
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const rect = copy.getBoundingClientRect();
    if (
      Math.abs(rect.x) > 0.5 ||
      Math.abs(rect.y) > 0.5 ||
      Math.abs(rect.width - node.offsetWidth) > 0.5 ||
      Math.abs(rect.height - node.offsetHeight) > 0.5
    )
      throw Error("Frame cannot be captured at native scale");
  });
  const session = await page.context().newCDPSession(page);
  const shot = await session.send("Page.captureScreenshot", {
    captureBeyondViewport: true,
    clip: { x: 0, y: 0, ...result.viewport, scale: 1 },
  });
  const png = Buffer.from(shot.data, "base64");
  return { ...result, png };
}

function scoreRows(
  probes: Probe[],
  expected: Measurement[],
  actual: Measurement[],
  metrics: Record<string, number>,
) {
  const details = probes.map(({ id }, i) => {
    const ref = expected[i],
      row = actual[i];
    const differences: string[] = [];
    if (
      !ref ||
      (!fields.some((f) => Number.isFinite(ref[f])) &&
        ref.count === undefined &&
        !Object.keys(ref.styles ?? {}).length)
    )
      return { id, actual: row, status: "unverified", differences };
    const hidden = ref.count === 0 || ref.width === 0 || ref.height === 0;
    const invisible = row.count === 0 || row.width === 0 || row.height === 0;
    if (hidden !== invisible) {
      const reason = hidden ? "unexpected" : "missing";
      differences.push(reason);
      metrics[reason]++;
    } else if (!hidden) {
      const fieldsChanged = fields.filter((f) => ref[f] !== undefined && Math.abs(ref[f]! - row[f]!) > 1);
      const styleChanges = Object.keys(ref.styles ?? {}).filter((k) => ref.styles![k] !== row.styles?.[k]);
      if (fieldsChanged.length) metrics.geometry++;
      if (styleChanges.length) metrics.style++;
      differences.push(...fieldsChanged, ...styleChanges);
    }
    if (ref.count !== undefined && ref.count !== row.count) {
      differences.push("count");
      metrics.count++;
    }
    return { id, expected: ref, actual: row, differences, status: differences.length ? "different" : "equal" };
  });
  return details;
}

// 신뢰하는 빈 페이지의 Canvas로 PNG를 비교한다. 서로 다른 크기의 이미지는 리사이즈하지 않는다.
async function pixels(browser: Browser, a: Buffer, b: Buffer) {
  const page = await browser.newPage({ offline: true });
  try {
    return await page.evaluate(
      async ([a, b]) => {
        const [left, right] = await Promise.all(
          [a, b].map(async (bytes) => {
            const image = new Image();
            image.src = "data:image/png;base64," + bytes;
            await image.decode();
            return image;
          }),
        );
        const { width, height } = left;
        if (width !== right.width || height !== right.height) throw Error("PNG dimensions disagree");
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
        function read(image: HTMLImageElement) {
          ctx!.clearRect(0, 0, width, height);
          ctx!.drawImage(image, 0, 0);
          return ctx!.getImageData(0, 0, width, height);
        }
        const raw = read(left).data,
          diff = read(right);
        let changed = 0;
        for (let i = 0; i < raw.length; i += 4) {
          let mismatch = false;
          for (let k = 0; k < 4; k++) if (Math.abs(raw[i + k] - diff.data[i + k]) > 12) mismatch = true;
          if (mismatch) changed++;
          const grey = 160 + Math.round(raw[i + 1] / 3);
          diff.data[i] = mismatch ? 225 : grey;
          diff.data[i + 1] = mismatch ? 0 : grey;
          diff.data[i + 2] = mismatch ? 60 : grey;
          diff.data[i + 3] = 255;
        }
        ctx.putImageData(diff, 0, 0);
        return { changed, ratio: changed / (width * height), image: canvas.toDataURL().split(",")[1] };
      },
      [a.toString("base64"), b.toString("base64")],
    );
  } finally {
    await page.close();
  }
}

async function runCase(browser: Browser, board: Buffer, item: BrowserCase, output: string, index: number) {
  const size = { width: item.width, height: item.height };
  if (!validSize(size) || (item.viewer && !validSize(item.viewer))) throw Error("Invalid viewport");
  const reference = await readFile(item.reference);
  const steps = item.steps ?? [];
  const images: string[] = [];
  async function save(label: string, bytes: Buffer) {
    const file = `sample-${index}-${label}.png`;
    await writeFile(join(output, file), bytes);
    images.push(file);
  }
  let expected: Measurement[];
  if (/\.html?$/i.test(item.reference)) {
    const source = await isolated(browser, size, reference);
    try {
      await runSteps(source.page, steps, true);
      const snapshot = await measure(source.page, item, true);
      source.check();
      expected = snapshot.rows;
      await save("reference", snapshot.png);
    } finally {
      await source.page.close();
    }
  } else {
    if (
      !/\.png$/i.test(item.reference) ||
      !reference.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) ||
      reference.readUInt32BE(16) !== size.width ||
      reference.readUInt32BE(20) !== size.height
    )
      throw Error("Reference PNG does not match device");
    expected = item.elements.map((el) => el.expected ?? {});
    await save("reference", reference);
  }
  const view = await isolated(browser, item.viewer ?? { width: 1440, height: 900 }, board);
  const { page } = view;
  try {
    if (item.page || (!item.root && (await page.locator("#board").isVisible())))
      await page.locator("#board").click();
    if (item.page) {
      const button = page.locator("#pages [data-page=" + JSON.stringify(item.page) + "]").first();
      if (
        (await page.locator("#menu").isVisible()) &&
        !(await button.evaluate((el) => {
          const r = el.getBoundingClientRect();
          return r.right > 0 && r.left < innerWidth;
        }))
      )
        await page.locator("#menu").click();
      await button.click();
      if ((await button.getAttribute("aria-current")) !== "page") throw Error("Page did not activate");
    }
    const menu = page.locator("#device");
    if (item.device && (await menu.isVisible())) await menu.selectOption(item.device);
    const selectedDevice = (await menu.isVisible()) ? await menu.inputValue() : null;
    const actions = await runSteps(page, steps, false);
    const snapshot = await measure(page, item, false);
    view.check();
    await save("board", snapshot.png);
    const metrics: Record<string, number> = {
      viewport: Number(snapshot.viewport.width !== size.width || snapshot.viewport.height !== size.height),
      geometry: 0,
      style: 0,
      count: 0,
      missing: 0,
      unexpected: 0,
      actionErrors: actions.filter((a) => a.status === "wrong").length,
      actionMissing: actions.filter((a) => a.status === "missing").length,
      actionUnverified: actions.filter((a) => ["unverified", "unavailable"].includes(a.status)).length,
    };
    const elements = scoreRows(item.elements, expected, snapshot.rows, metrics);
    const exclusions = [...(item.excluded ?? [])];
    const unverified = elements.filter((e) => e.status === "unverified");
    if (unverified.length) {
      metrics.elementsUnverified = unverified.length;
      exclusions.push("Missing reference measurements: " + unverified.map((e) => e.id).join(", "));
    }
    if (metrics.viewport) exclusions.push("No pixel comparison across different viewport sizes");
    else {
      const diff = await pixels(browser, await readFile(join(output, images[0])), snapshot.png);
      metrics.pixelRatio = diff.ratio;
      await save("diff", Buffer.from(diff.image, "base64"));
    }
    return {
      id: item.id,
      status: "measured" as const,
      metrics,
      images,
      elements,
      actions,
      referenceMode: /\.png$/i.test(item.reference) ? "recorded" : "live-html",
      browser: browser.version(),
      viewer: page.viewportSize(),
      selectedDevice,
      viewport: snapshot.viewport,
      expectedViewport: size,
      excluded: exclusions,
    };
  } finally {
    await page.close();
  }
}

/** 각 경우를 독립 컨텍스트에서 평가한다. 실행 불가한 표본도 원인과 함께 유지한다. */
export async function compareBrowser(boardHtml: string, cases: BrowserCase[], output: string) {
  if (!cases.length) return [];
  const board = await readFile(boardHtml);
  const browser = await chromium.launch();
  try {
    const results = [];
    for (const [index, item] of cases.entries()) {
      try {
        results.push(await runCase(browser, board, item, output, index));
      } catch (error) {
        const reason = error instanceof Error ? error.message.split("\n")[0] : "Capture failed";
        results.push({
          id: item.id,
          status: "unverified" as const,
          reason,
          metrics: {} as Record<string, number>,
          images: [] as string[],
        });
      } finally {
        for (const context of browser.contexts()) await context.close().catch(() => {});
      }
    }
    return results;
  } finally {
    await browser.close();
  }
}
