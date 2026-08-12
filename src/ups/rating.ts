import { RATING_VERSION, upsHost, type UpsEnv } from "./hosts.js";
import { upsServiceName } from "./services.js";

export interface UpsAddress {
  name?: string;
  addressLines: string[];
  city: string;
  stateProvinceCode: string;
  postalCode: string;
  countryCode: string;
  residential?: boolean;
}

export interface UpsPackage {
  lengthIn: number;
  widthIn: number;
  heightIn: number;
  weightLb: number;
}

export interface UpsRate {
  serviceCode: string;
  serviceName: string;
  /** Total for the whole shipment, all packages, in the returned currency. */
  totalCharges: number;
  currency: string;
  businessDaysInTransit?: number;
  /** ISO date (YYYY-MM-DD) when UPS estimates arrival. */
  estimatedArrival?: string;
}

export interface RateRequestInput {
  shipper: UpsAddress;
  shipFrom: UpsAddress;
  shipTo: UpsAddress;
  packages: UpsPackage[];
  /** '01' Daily, '04' Retail, '00' rates associated with a shipper number. */
  customerClassification: string;
  /** Only meaningful with customerClassification '00'. */
  shipperNumber?: string;
}

/**
 * Build the RateRequest body for `Shoptimeintransit`, which returns every
 * available service plus delivery estimates in a single call.
 *
 * All packages go in one request -- UPS returns a per-service total covering the
 * whole shipment, which is exactly what checkout needs.
 */
export function buildRateRequest(input: RateRequestInput): unknown {
  return {
    RateRequest: {
      Request: {
        RequestOption: "Shoptimeintransit",
        TransactionReference: { CustomerContext: "shopify-checkout-rate" },
      },
      CustomerClassification: { Code: input.customerClassification },
      Shipment: {
        Shipper: {
          Name: input.shipper.name ?? "Shipper",
          ...(input.shipperNumber ? { ShipperNumber: input.shipperNumber } : {}),
          Address: upsAddress(input.shipper),
        },
        ShipFrom: {
          Name: input.shipFrom.name ?? "Shipper",
          Address: upsAddress(input.shipFrom),
        },
        ShipTo: {
          Name: input.shipTo.name ?? "Recipient",
          Address: upsAddress(input.shipTo),
        },
        NumOfPieces: String(input.packages.length),
        Package: input.packages.map(upsPackage),
        // 03 = non-document. Required for time-in-transit estimates.
        DeliveryTimeInformation: { PackageBillType: "03" },
      },
    },
  };
}

function upsAddress(address: UpsAddress): Record<string, unknown> {
  return {
    AddressLine: address.addressLines.filter(Boolean).slice(0, 3),
    City: address.city,
    StateProvinceCode: address.stateProvinceCode,
    PostalCode: address.postalCode,
    CountryCode: address.countryCode,
    // UPS treats the mere presence of this key as true, so omit it when false.
    ...(address.residential ? { ResidentialAddressIndicator: "" } : {}),
  };
}

function upsPackage(pkg: UpsPackage): Record<string, unknown> {
  return {
    PackagingType: { Code: "02", Description: "Package" },
    Dimensions: {
      UnitOfMeasurement: { Code: "IN", Description: "Inches" },
      Length: String(Math.max(1, Math.ceil(pkg.lengthIn))),
      Width: String(Math.max(1, Math.ceil(pkg.widthIn))),
      Height: String(Math.max(1, Math.ceil(pkg.heightIn))),
    },
    PackageWeight: {
      UnitOfMeasurement: { Code: "LBS", Description: "Pounds" },
      // UPS rejects zero-weight packages.
      Weight: Math.max(0.1, Math.round(pkg.weightLb * 10) / 10).toFixed(1),
    },
  };
}

export class UpsError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = "UpsError";
  }
}

export async function fetchUpsRates(
  env: UpsEnv,
  token: string,
  request: unknown,
  timeoutMs = 6000,
): Promise<UpsRate[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(
      `${upsHost(env)}/api/rating/${RATING_VERSION}/Shoptimeintransit`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          transId: crypto.randomUUID().replace(/-/g, ""),
          transactionSrc: "shopify-shipping-calc",
        },
        body: JSON.stringify(request),
        signal: controller.signal,
      },
    );

    const text = await response.text();
    if (!response.ok) {
      const detail = extractUpsError(text);
      throw new UpsError(
        `UPS rating failed (${response.status}): ${detail}${envHint(env, response.status, detail)}`,
        response.status,
      );
    }
    return parseRateResponse(JSON.parse(text));
  } catch (error) {
    if (error instanceof UpsError) throw error;
    if (error instanceof Error && error.name === "AbortError") {
      throw new UpsError(`UPS rating timed out after ${timeoutMs}ms`);
    }
    throw new UpsError(`UPS rating failed: ${(error as Error).message}`);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Authenticating successfully and then being rejected by Rating is an
 * entitlement problem, not a credentials problem: OAuth and Rating are separate
 * products on a UPS app, so a token can be perfectly valid and still carry no
 * permission to rate. UPS reports this as a bare "250002 Invalid Authentication
 * Information", which points at neither.
 */
function envHint(env: UpsEnv, status: number, detail: string): string {
  if (status !== 401 && status !== 403 && !detail.includes("250002")) return "";

  let hint =
    " — the token was accepted but is not authorized to rate. Check that the" +
    " Rating API is added to your app at developer.ups.com/apps; newly added" +
    " products take several minutes to take effect.";

  if (env === "cie") {
    hint +=
      " CIE also needs CIE-specific credentials — a standard developer.ups.com" +
      " app is production-only, so try switching the UPS environment to" +
      " Production in Settings.";
  }
  return hint;
}

function extractUpsError(body: string): string {
  try {
    const parsed = JSON.parse(body) as {
      response?: { errors?: Array<{ code?: string; message?: string }> };
    };
    const errors = parsed.response?.errors;
    if (errors?.length) {
      return errors.map((e) => `${e.code ?? "?"}: ${e.message ?? ""}`).join("; ");
    }
  } catch {
    // fall through to the raw body
  }
  return body.slice(0, 500);
}

/**
 * UPS switched to always-arrays in v2409, but older shapes and single-object
 * responses still show up in the wild, so normalise defensively.
 */
export function parseRateResponse(payload: unknown): UpsRate[] {
  const root = payload as {
    RateResponse?: { RatedShipment?: unknown };
  };
  const shipments = toArray(root.RateResponse?.RatedShipment);

  const rates: UpsRate[] = [];
  for (const raw of shipments) {
    const shipment = raw as Record<string, any>;
    const serviceCode = String(shipment.Service?.Code ?? "").trim();
    if (!serviceCode) continue;

    const total = Number(shipment.TotalCharges?.MonetaryValue);
    if (!Number.isFinite(total)) continue;

    const summary = toArray(shipment.TimeInTransit?.ServiceSummary)[0] as
      | Record<string, any>
      | undefined;
    const arrival = summary?.EstimatedArrival;

    rates.push({
      serviceCode,
      serviceName: upsServiceName(serviceCode),
      totalCharges: total,
      currency: String(shipment.TotalCharges?.CurrencyCode ?? "USD"),
      businessDaysInTransit: arrival?.BusinessDaysInTransit
        ? Number(arrival.BusinessDaysInTransit)
        : undefined,
      estimatedArrival: parseUpsDate(arrival?.Arrival?.Date),
    });
  }

  // Cheapest first; stable for equal prices.
  rates.sort((a, b) => a.totalCharges - b.totalCharges || a.serviceCode.localeCompare(b.serviceCode));
  return rates;
}

function toArray(value: unknown): unknown[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

/** UPS returns dates as YYYYMMDD. */
function parseUpsDate(value: unknown): string | undefined {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!/^\d{8}$/.test(raw)) return undefined;
  return `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`;
}
