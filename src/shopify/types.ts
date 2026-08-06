/** The payload Shopify POSTs to a carrier service callback URL. */
export interface CarrierRateRequest {
  rate: {
    origin: CarrierAddress;
    destination: CarrierAddress;
    items: CarrierItem[];
    currency: string;
    locale?: string;
  };
}

export interface CarrierAddress {
  country: string;
  postal_code: string | null;
  province: string | null;
  city: string | null;
  name?: string | null;
  address1?: string | null;
  address2?: string | null;
  address3?: string | null;
  phone?: string | null;
  company_name?: string | null;
  address_type?: string | null;
}

export interface CarrierItem {
  name: string;
  sku: string | null;
  quantity: number;
  grams: number;
  price: number;
  vendor: string | null;
  requires_shipping: boolean;
  taxable: boolean;
  fulfillment_service: string | null;
  properties: unknown;
  product_id: number | null;
  variant_id: number | null;
}

/** What Shopify expects back. Note total_price is a STRING of cents. */
export interface CarrierRate {
  service_name: string;
  service_code: string;
  total_price: string;
  description?: string;
  currency: string;
  min_delivery_date?: string;
  max_delivery_date?: string;
}

export interface CarrierRateResponse {
  rates: CarrierRate[];
}

/** Shopify wants "YYYY-MM-DD HH:MM:SS -0000", not bare ISO. */
export function toCarrierDate(isoDate: string): string {
  return `${isoDate} 00:00:00 -0000`;
}
