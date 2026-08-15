/** UPS domestic (US) service codes returned by the Rating API. */
export const UPS_SERVICE_NAMES: Record<string, string> = {
  "01": "UPS Next Day Air",
  "02": "UPS 2nd Day Air",
  "03": "UPS Ground",
  "07": "UPS Worldwide Express",
  "08": "UPS Worldwide Expedited",
  "11": "UPS Standard",
  "12": "UPS 3 Day Select",
  "13": "UPS Next Day Air Saver",
  "14": "UPS Next Day Air Early",
  "54": "UPS Worldwide Express Plus",
  "59": "UPS 2nd Day Air A.M.",
  "65": "UPS Worldwide Saver",
};

export function upsServiceName(code: string): string {
  return UPS_SERVICE_NAMES[code] ?? `UPS Service ${code}`;
}

/** Sensible defaults seeded on first run; the merchant edits these in the admin UI. */
export const DEFAULT_ENABLED_SERVICES = ["03", "12", "02", "01"];
