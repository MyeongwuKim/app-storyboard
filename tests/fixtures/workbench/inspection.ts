function summarizeBerth(id: string) {
  return "Inspection recorded for berth " + id;
}

function inspectBerth(id: string) {
  return summarizeBerth(id);
}

export function recordInspection(id: string) {
  return inspectBerth(id);
}
