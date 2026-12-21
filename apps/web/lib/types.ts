export type { InvoiceDto, InvoiceStatus } from '@inv/shared';

export interface Me {
  user: { id: string; email: string };
  business: {
    id: string;
    name: string;
    gstin: string | null;
    stateCode: string;
    address: string | null;
    phone: string | null;
    invoicePrefix: string;
    defaultGstRateBp: number;
    defaultDueDays: number;
    upiId: string | null;
    planCode: 'free' | 'pro';
  };
}

export interface Customer {
  id: string;
  name: string;
  phone: string | null;
  email: string | null;
  gstin: string | null;
  stateCode: string | null;
  address: string | null;
}

export interface Item {
  id: string;
  name: string;
  hsn: string | null;
  unitPricePaise: number;
  gstRateBp: number;
  unit: string | null;
}
