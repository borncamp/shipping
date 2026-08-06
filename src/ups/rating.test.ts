import { describe, expect, it } from "vitest";
import { buildRateRequest, parseRateResponse } from "./rating.js";

const ORIGIN = {
  name: "Nursery",
  addressLines: ["100 Grove Rd"],
  city: "Portland",
  stateProvinceCode: "OR",
  postalCode: "97201",
  countryCode: "US",
};

const DESTINATION = {
  addressLines: ["55 Elm St", ""],
  city: "Austin",
  stateProvinceCode: "TX",
  postalCode: "78701",
  countryCode: "US",
  residential: true,
};

function build(packages: Array<{ lengthIn: number; widthIn: number; heightIn: number; weightLb: number }>) {
  return buildRateRequest({
    shipper: ORIGIN,
    shipFrom: ORIGIN,
    shipTo: DESTINATION,
    packages,
    customerClassification: "01",
  }) as any;
}

describe("buildRateRequest", () => {
  it("sends every box as one Package entry in a single request", () => {
    const request = build([
      { lengthIn: 95, widthIn: 6, heightIn: 6, weightLb: 12 },
      { lengthIn: 30, widthIn: 8, heightIn: 8, weightLb: 4 },
    ]);

    const shipment = request.RateRequest.Shipment;
    expect(shipment.Package).toHaveLength(2);
    expect(shipment.NumOfPieces).toBe("2");
    expect(request.RateRequest.Request.RequestOption).toBe("Shoptimeintransit");
  });

  it("rounds dimensions up and weights to one decimal", () => {
    const pkg = build([{ lengthIn: 94.2, widthIn: 5.1, heightIn: 6, weightLb: 12.34 }])
      .RateRequest.Shipment.Package[0];

    expect(pkg.Dimensions.Length).toBe("95");
    expect(pkg.Dimensions.Width).toBe("6");
    expect(pkg.PackageWeight.Weight).toBe("12.3");
  });

  it("never sends a zero-weight package", () => {
    const pkg = build([{ lengthIn: 10, widthIn: 10, heightIn: 10, weightLb: 0 }])
      .RateRequest.Shipment.Package[0];

    expect(pkg.PackageWeight.Weight).toBe("0.1");
  });

  it("sets the residential indicator only when residential", () => {
    const residential = build([{ lengthIn: 10, widthIn: 10, heightIn: 10, weightLb: 1 }]);
    expect(
      residential.RateRequest.Shipment.ShipTo.Address,
    ).toHaveProperty("ResidentialAddressIndicator");

    const commercial = buildRateRequest({
      shipper: ORIGIN,
      shipFrom: ORIGIN,
      shipTo: { ...DESTINATION, residential: false },
      packages: [{ lengthIn: 10, widthIn: 10, heightIn: 10, weightLb: 1 }],
      customerClassification: "01",
    }) as any;
    expect(
      commercial.RateRequest.Shipment.ShipTo.Address,
    ).not.toHaveProperty("ResidentialAddressIndicator");
  });

  it("drops empty address lines and requests time in transit", () => {
    const shipment = build([{ lengthIn: 10, widthIn: 10, heightIn: 10, weightLb: 1 }])
      .RateRequest.Shipment;

    expect(shipment.ShipTo.Address.AddressLine).toEqual(["55 Elm St"]);
    expect(shipment.DeliveryTimeInformation.PackageBillType).toBe("03");
  });
});

describe("parseRateResponse", () => {
  const response = {
    RateResponse: {
      RatedShipment: [
        {
          Service: { Code: "03" },
          TotalCharges: { CurrencyCode: "USD", MonetaryValue: "42.19" },
          TimeInTransit: {
            ServiceSummary: {
              EstimatedArrival: { Arrival: { Date: "20260212" }, BusinessDaysInTransit: "4" },
            },
          },
        },
        {
          Service: { Code: "02" },
          TotalCharges: { CurrencyCode: "USD", MonetaryValue: "118.60" },
          TimeInTransit: {
            ServiceSummary: [
              {
                EstimatedArrival: { Arrival: { Date: "20260210" }, BusinessDaysInTransit: "2" },
              },
            ],
          },
        },
      ],
    },
  };

  it("extracts service codes, totals and delivery estimates", () => {
    const rates = parseRateResponse(response);

    expect(rates).toHaveLength(2);
    expect(rates[0]).toMatchObject({
      serviceCode: "03",
      serviceName: "UPS Ground",
      totalCharges: 42.19,
      currency: "USD",
      businessDaysInTransit: 4,
      estimatedArrival: "2026-02-12",
    });
  });

  it("sorts cheapest first", () => {
    const rates = parseRateResponse(response);
    expect(rates.map((r) => r.serviceCode)).toEqual(["03", "02"]);
  });

  it("tolerates a single object instead of an array", () => {
    const rates = parseRateResponse({
      RateResponse: {
        RatedShipment: {
          Service: { Code: "03" },
          TotalCharges: { CurrencyCode: "USD", MonetaryValue: "10.00" },
        },
      },
    });

    expect(rates).toHaveLength(1);
    expect(rates[0]!.totalCharges).toBe(10);
  });

  it("skips entries with no usable price and returns [] for an empty response", () => {
    const rates = parseRateResponse({
      RateResponse: {
        RatedShipment: [
          { Service: { Code: "03" }, TotalCharges: { MonetaryValue: "not-a-number" } },
          { TotalCharges: { MonetaryValue: "10.00" } },
        ],
      },
    });

    expect(rates).toEqual([]);
    expect(parseRateResponse({})).toEqual([]);
  });

  it("omits the arrival date when UPS gives no time-in-transit block", () => {
    const rates = parseRateResponse({
      RateResponse: {
        RatedShipment: [
          { Service: { Code: "03" }, TotalCharges: { MonetaryValue: "10.00" } },
        ],
      },
    });

    expect(rates[0]!.estimatedArrival).toBeUndefined();
    expect(rates[0]!.businessDaysInTransit).toBeUndefined();
  });
});
